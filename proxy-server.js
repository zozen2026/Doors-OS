const http = require("http");
const https = require("https");
const { URL } = require("url");

const PORT = 3099;

const server = http.createServer((req, res) => {
  if (req.url === "/health") {
    res.writeHead(200, { "Content-Type": "text/plain" });
    return res.end("OK");
  }

  const reqUrl = new URL(req.url, `http://127.0.0.1:${PORT}`);
  const target = reqUrl.searchParams.get("url");

  if (!target) {
    res.writeHead(400, { "Content-Type": "text/plain; charset=utf-8" });
    return res.end("Missing url parameter");
  }

  let parsedTarget;
  try {
    parsedTarget = new URL(target);
  } catch {
    res.writeHead(400, { "Content-Type": "text/plain; charset=utf-8" });
    return res.end("Invalid URL");
  }

  const client = parsedTarget.protocol === "https:" ? https : http;

  const proxyReq = client.request(
    parsedTarget,
    {
      method: req.method,
      headers: {
        "User-Agent":
          "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36 Edg/131.0.0.0",
        "Accept-Language": "ar,en-US;q=0.9,en;q=0.8"
      }
    },
    (proxyRes) => {
      const headers = { ...proxyRes.headers };
      delete headers["x-frame-options"];
      delete headers["X-Frame-Options"];
      delete headers["content-security-policy"];
      delete headers["Content-Security-Policy"];
      delete headers["content-security-policy-report-only"];
      delete headers["Content-Security-Policy-Report-Only"];

      if (headers.location) {
        try {
          const redirectedUrl = new URL(headers.location, parsedTarget).toString();
          headers.location = `http://127.0.0.1:${PORT}/?url=${encodeURIComponent(redirectedUrl)}`;
        } catch {}
      }

      res.writeHead(proxyRes.statusCode || 200, headers);
      proxyRes.pipe(res);
    }
  );

  proxyReq.on("error", (err) => {
    res.writeHead(502, { "Content-Type": "text/plain; charset=utf-8" });
    res.end("Proxy Error: " + err.message);
  });

  req.pipe(proxyReq);
});

server.listen(PORT, "127.0.0.1", () => {
  console.log(`Zozen Proxy running at http://127.0.0.1:${PORT}`);
});