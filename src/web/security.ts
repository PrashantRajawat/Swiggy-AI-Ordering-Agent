import { RequestHandler } from "express";

export function localRequestGuard(port: number): RequestHandler {
  const hosts = [`localhost:${port}`, `127.0.0.1:${port}`];
  return (req, res, next) => {
    // Apply response protections to rejected requests as well as successful ones.
    res.setHeader("Cache-Control", "no-store");
    res.setHeader("Referrer-Policy", "no-referrer");
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.setHeader("Content-Security-Policy", "default-src 'self'; script-src 'self'; style-src 'self'; connect-src 'self'; img-src 'self' data:; frame-ancestors 'none'; base-uri 'self'; form-action 'self'");
    if (!hosts.includes(req.headers.host ?? "")) {
      res.status(403).json({ error: "Open this app through localhost." }); return;
    }
    // OAuth redirects and links from another site are normal document
    // navigations. The callback separately verifies the browser cookie, state,
    // single-use PKCE session and authorization code before completing sign-in.
    // Do not extend this exception to API reads, writes, embeds or fetches.
    const documentNavigation = req.method === "GET"
      && (req.path === "/" || req.path === "/api/mcp/auth/callback")
      && req.headers["sec-fetch-mode"] === "navigate"
      && req.headers["sec-fetch-dest"] === "document";
    if (!documentNavigation) {
      if (req.headers["sec-fetch-site"] === "cross-site"
        || req.headers.origin && !hosts.some(host => req.headers.origin === `http://${host}`)) {
        res.status(403).json({ error: "Requests must come from this app." }); return;
      }
    }
    if (["POST", "PUT", "PATCH"].includes(req.method) && !req.is("application/json")) {
      res.status(415).json({ error: "Send application/json." }); return;
    }
    next();
  };
}
