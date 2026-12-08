const http = require("http");
const https = require("https");
const zlib = require("zlib");
const { URL } = require("url");

const PORT = Number(process.env.PORT) || 3099;
const HOST = "0.0.0.0";
const REDIRECT_CODES = new Set([301, 302, 303, 307, 308]);

function setCorsHeaders(res) {
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Access-Control-Allow-Methods", "GET, POST, PUT, PATCH, DELETE, OPTIONS");
  res.setHeader("Access-Control-Allow-Headers", "*");
}

function sanitizeResponseHeaders(headers, stripEncoding = false) {
  const blockedHeaders = new Set([
    "x-frame-options",
    "content-security-policy",
    "content-security-policy-report-only",
    "cross-origin-opener-policy",
    "cross-origin-embedder-policy",
    "cross-origin-resource-policy",
    "frame-options",
    "access-control-allow-origin",
    "access-control-allow-methods",
    "access-control-allow-headers",
    "content-length",
    "transfer-encoding",
    "connection",
    "location"
  ]);

  if (stripEncoding) {
    blockedHeaders.add("content-encoding");
  }

  const cleanHeaders = {};
  for (const [key, value] of Object.entries(headers || {})) {
    const lowerKey = key.toLowerCase();
    if (!blockedHeaders.has(lowerKey) && value !== undefined) {
      cleanHeaders[key] = value;
    }
  }
  return cleanHeaders;
}

function getProxySelfOrigin(req) {
  const proto = req.headers["x-forwarded-proto"] || "https";
  const host = req.headers["x-forwarded-host"] || req.headers.host || `${HOST}:${PORT}`;
  return `${proto}://${host}`;
}

function toProxiedUrl(rawLink, baseUrl, selfOrigin) {
  if (!rawLink) return rawLink;
  const trimmed = rawLink.trim();
  if (
    !trimmed ||
    trimmed.startsWith("#") ||
    trimmed.startsWith("javascript:") ||
    trimmed.startsWith("data:") ||
    trimmed.startsWith("mailto:") ||
    trimmed.startsWith("blob:")
  ) {
    return rawLink;
  }
  try {
    const resolved = new URL(trimmed, baseUrl).toString();
    if (!/^https?:\/\//i.test(resolved)) return rawLink;
    return `${selfOrigin}/?url=${encodeURIComponent(resolved)}`;
  } catch {
    return rawLink;
  }
}

function rewriteHtmlLinks(html, baseUrl, selfOrigin) {
  const attrRe = /(\b(?:href|src|action)\s*=\s*)(["'])(.*?)\2/gi;
  let rewritten = html.replace(attrRe, (match, prefix, quote, linkVal) => {
    const proxied = toProxiedUrl(linkVal, baseUrl, selfOrigin);
    return `${prefix}${quote}${proxied}${quote}`;
  });

  if (!/<base\b/i.test(rewritten)) {
    const baseTag = `<base href="${baseUrl.replace(/"/g, "&quot;")}">`;
    if (/<head\b[^>]*>/i.test(rewritten)) {
      rewritten = rewritten.replace(/<head\b[^>]*>/i, (m) => `${m}\n${baseTag}`);
    } else {
      rewritten = `${baseTag}\n${rewritten}`;
    }
  }

  return rewritten;
}

function decompressBuffer(buffer, encoding, callback) {
  const enc = String(encoding || "").toLowerCase().trim();
  if (!enc || enc === "identity") return callback(null, buffer);
  if (enc.includes("br") && typeof zlib.brotliDecompress === "function") {
    return zlib.brotliDecompress(buffer, callback);
  }
  if (enc.includes("gzip")) {
    return zlib.gunzip(buffer, callback);
  }
  if (enc.includes("deflate")) {
    return zlib.inflate(buffer, callback);
  }
  callback(null, buffer);
}

function forwardRequest(targetUrlString, req, res) {
  let targetUrl;
  try {
    targetUrl = new URL(targetUrlString);
  } catch (err) {
    res.writeHead(400, { "Content-Type": "application/json; charset=utf-8" });
    res.end(JSON.stringify({ error: "Invalid target URL", details: err.message }));
    return;
  }

  if (!["http:", "https:"].includes(targetUrl.protocol)) {
    res.writeHead(400, { "Content-Type": "application/json; charset=utf-8" });
    res.end(JSON.stringify({ error: "Only HTTP and HTTPS protocols are allowed" }));
    return;
  }

  const client = targetUrl.protocol === "https:" ? https : http;
  const selfOrigin = getProxySelfOrigin(req);

  const forwardHeaders = { ...req.headers };
  forwardHeaders.host = targetUrl.host;
  forwardHeaders.referer = targetUrl.origin + "/";
  delete forwardHeaders.origin;
  delete forwardHeaders["content-length"];

  const options = {
    protocol: targetUrl.protocol,
    hostname: targetUrl.hostname,
    port: targetUrl.port || (targetUrl.protocol === "https:" ? 443 : 80),
    path: `${targetUrl.pathname}${targetUrl.search}`,
    method: req.method,
    headers: forwardHeaders
  };

  const proxyReq = client.request(options, (proxyRes) => {
    const statusCode = proxyRes.statusCode || 200;
    setCorsHeaders(res);

    const contentType = String(proxyRes.headers["content-type"] || "").toLowerCase();
    const encoding = proxyRes.headers["content-encoding"];

    if (contentType.includes("text/html")) {
      const cleanHeaders = sanitizeResponseHeaders(proxyRes.headers, true);
      if (REDIRECT_CODES.has(statusCode) && proxyRes.headers.location) {
        try {
          const resolvedLocation = new URL(proxyRes.headers.location, targetUrl).toString();
          cleanHeaders["Location"] = `${selfOrigin}/?url=${encodeURIComponent(resolvedLocation)}`;
        } catch {}
      }

      const chunks = [];
      proxyRes.on("data", (chunk) => chunks.push(chunk));
      proxyRes.on("end", () => {
        const rawBuf = Buffer.concat(chunks);
        decompressBuffer(rawBuf, encoding, (err, decodedBuf) => {
          const htmlText = (err ? rawBuf : decodedBuf).toString("utf8");
          const modifiedHtml = rewriteHtmlLinks(htmlText, targetUrl.toString(), selfOrigin);
          res.writeHead(statusCode, cleanHeaders);
          res.end(modifiedHtml);
        });
      });
      return;
    }

    const cleanHeaders = sanitizeResponseHeaders(proxyRes.headers, false);
    if (REDIRECT_CODES.has(statusCode) && proxyRes.headers.location) {
      try {
        const resolvedLocation = new URL(proxyRes.headers.location, targetUrl).toString();
        cleanHeaders["Location"] = `${selfOrigin}/?url=${encodeURIComponent(resolvedLocation)}`;
      } catch {}
    }

    res.writeHead(statusCode, cleanHeaders);
    proxyRes.pipe(res);
  });

  proxyReq.on("error", (err) => {
    setCorsHeaders(res);
    if (!res.headersSent) {
      res.writeHead(502, { "Content-Type": "application/json; charset=utf-8" });
    }
    res.end(JSON.stringify({ error: "Upstream request failed", details: err.message }));
  });

  if (["POST", "PUT", "PATCH", "DELETE"].includes(req.method)) {
    req.pipe(proxyReq);
  } else {
    proxyReq.end();
  }
}

const server = http.createServer((req, res) => {
  setCorsHeaders(res);

  if (req.method === "OPTIONS") {
    res.writeHead(204);
    res.end();
    return;
  }

  const reqUrl = new URL(req.url, `http://${req.headers.host || "localhost"}`);

  if (reqUrl.pathname === "/health") {
    res.writeHead(200, { "Content-Type": "text/plain; charset=utf-8" });
    res.end("OK");
    return;
  }

  const target = reqUrl.searchParams.get("url");
  if (!target) {
    res.writeHead(200, { "Content-Type": "application/json; charset=utf-8" });
    res.end(
      JSON.stringify({
        service: "Zozen Proxy",
        status: "running",
        usage: "/?url=https://example.com"
      })
    );
    return;
  }

  forwardRequest(target, req, res);
});

server.listen(PORT, HOST, () => {
  console.log(`Zozen Proxy running at http://${HOST}:${PORT}`);
});