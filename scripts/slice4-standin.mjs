#!/usr/bin/env node
/**
 * Slice 4 verification stand-in (port 8791).
 *
 * - GET /trap  -> a Vercel-hosted page full of traps (/_next/image, Supabase
 *                public storage, raw .png, Vercel headers, private cache)
 * - GET /clean -> a cached, commercial-safe page
 * - GET /repos/{owner}/{repo}/contents... -> GitHub API stand-in for the
 *                scanner's repo inspection (root listing, next.config.ts,
 *                .github/workflows)
 * Every request is logged so the verify script can assert which auth header
 * reached which endpoint.
 */
import http from "node:http";

const PORT = Number(process.argv[2] ?? 8791);
const TRAP_HTML = `<html>
  <img src="/_next/image?url=%2Fhero.jpg&w=1080" />
  <img src="https://abc123.supabase.co/storage/v1/object/public/media/banner.png" />
  <img src="https://cdn.example.com/logo.bmp" />
</html>`;

const NEXT_CONFIG_TS = "export default { images: { unoptimized: true } };\n";

http
  .createServer((req, res) => {
    const chunks = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      console.log(`${req.method} ${req.url} auth=${req.headers.authorization ?? req.headers["x-github-token"] ?? "absent"}`);
      const json = (status, payload, extraHeaders = {}) => {
        res.writeHead(status, { "content-type": "application/json", ...extraHeaders });
        res.end(JSON.stringify(payload));
      };

      if (req.url === "/trap") {
        return json(200, TRAP_HTML, {
          "content-type": "text/html",
          server: "Vercel",
          "x-vercel-id": "fra1::standin",
          "cache-control": "private, no-store",
        });
      }
      if (req.url === "/clean") {
        return json(200, '<html><img src="/hero.webp" /></html>', {
          "content-type": "text/html",
          server: "cloudflare",
          "cf-cache-status": "HIT",
          "cache-control": "public, max-age=3600",
        });
      }

      // GitHub API stand-in for repos acme/site
      if (req.url === "/repos/acme/site/contents/") {
        return json(200, [
          { name: "package.json", type: "file" },
          { name: "next.config.ts", type: "file" },
        ]);
      }
      if (req.url === "/repos/acme/site/contents/next.config.ts") {
        return json(200, { name: "next.config.ts", type: "file", encoding: "base64", content: Buffer.from(NEXT_CONFIG_TS).toString("base64") });
      }
      if (req.url === "/repos/acme/site/contents/.github/workflows") {
        return json(200, [
          { name: "deploy-vercel.yml", type: "file" },
          { name: "deploy-netlify.yml", type: "file" },
        ]);
      }
      if (req.url === "/repos/acme/empty/contents/") {
        return json(200, [{ name: "package.json", type: "file" }]);
      }
      if (req.url === "/repos/acme/empty/contents/.github/workflows") {
        return json(404, { message: "Not Found" });
      }
      json(404, { message: `stand-in has no route for ${req.method} ${req.url}` });
    });
  })
  .listen(PORT, "127.0.0.1", () => console.log(`slice4 stand-in on http://127.0.0.1:${PORT}`));
