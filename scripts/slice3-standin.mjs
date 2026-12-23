#!/usr/bin/env node
/**
 * Slice 3 verification stand-in (port 8790).
 *
 * Emulates just enough of the real APIs for a live `wrangler dev` run:
 * - Supabase Storage:  POST /storage/v1/object/upload/sign/{bucket}/{path}
 *                      -> { url, token } (the official OpenAPI shape)
 * - Resend:            POST /emails  -> always 429 (quota hit: failover trigger)
 * - Brevo:             POST /v3/smtp/email -> 201 { messageId }
 * - Mailjet:           POST /v3.1/send -> 200 { Messages: [...] }
 * Every request line is logged so the verify script can prove which adapter
 * was contacted with which auth header.
 */
import http from "node:http";

const PORT = Number(process.argv[2] ?? 8790);
const log = [];

http
  .createServer((req, res) => {
    const chunks = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      const body = Buffer.concat(chunks).toString("utf8");
      const entry = { method: req.method, url: req.url, auth: req.headers.authorization ?? req.headers["api-key"] ?? "" };
      log.push(entry);
      console.log(`${req.method} ${req.url} auth=${entry.auth ? "present" : "absent"}`);

      const json = (status, payload) => {
        res.writeHead(status, { "content-type": "application/json" });
        res.end(JSON.stringify(payload));
      };

      if (req.method === "POST" && req.url.startsWith("/storage/v1/object/upload/sign/")) {
        const path = req.url.replace(/^\/storage\/v1\/object\/upload\/sign\//, "");
        return json(200, {
          url: `/storage/v1/object/upload/sign/${path}?token=demo-sign-token`,
          token: "demo-sign-token",
        });
      }
      if (req.method === "POST" && req.url === "/emails") return json(429, { message: "Rate limit exceeded (stand-in)" });
      if (req.method === "POST" && req.url === "/v3/smtp/email") return json(201, { messageId: "<stand-in-brevo@relay>" });
      if (req.method === "POST" && req.url === "/v3.1/send") {
        return json(200, { Messages: [{ Status: "success", To: [{ Email: "x", MessageID: 424242 }] }] });
      }
      json(404, { message: `stand-in has no route for ${req.method} ${req.url}` });
    });
  })
  .listen(PORT, "127.0.0.1", () => console.log(`slice3 stand-in on http://127.0.0.1:${PORT}`));
