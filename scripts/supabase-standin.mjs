#!/usr/bin/env node
// Local stand-in used by scripts/verify-slice2.sh in place of a Supabase project
// and a healthy web host. It listens on 127.0.0.1 only and answers like this:
//   GET /                          -> 200  (a healthy site, for the DNS switcher's health probe)
//   GET /auth/v1/health            -> 200  (Supabase's unauthenticated health endpoint)
//   GET /rest/v1[/]  with apikey   -> 200  (PostgREST answers an authenticated request)
//   GET /rest/v1[/]  without key   -> 401
//   anything else                  -> 404
import { createServer } from "node:http";

const port = Number(process.argv[2] ?? 8799);

function reply(res, status, body) {
  res.writeHead(status, { "content-type": "application/json" });
  res.end(body);
}

createServer((req, res) => {
  const path = new URL(req.url ?? "/", "http://standin").pathname.replace(/\/$/, "") || "/";
  if (path === "/") return reply(res, 200, JSON.stringify({ status: "up", service: "ftd-standin" }));
  if (path === "/auth/v1/health") return reply(res, 200, JSON.stringify({ status: "ok" }));
  if (path === "/rest/v1") {
    if (!req.headers.apikey) return reply(res, 401, JSON.stringify({ message: "No API key found in request" }));
    return reply(res, 200, "[]");
  }
  return reply(res, 404, JSON.stringify({ message: `route ${path} does not exist` }));
}).listen(port, "127.0.0.1", () => {
  console.log(`stand-in listening on http://127.0.0.1:${port}`);
});
