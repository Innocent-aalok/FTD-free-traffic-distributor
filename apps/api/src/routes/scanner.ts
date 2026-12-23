import { ScanRequestSchema } from "@ftd/shared";
import { Hono } from "hono";
import type { Env } from "../db/index.js";
import { requireAdmin } from "../lib/auth.js";
import { parseOrThrow } from "../lib/util.js";
import { scanHistory, scanAndRecord } from "../services/scanner.js";

/**
 * Site & repo scanner routes (admin-only). POST /scan fetches the page and/or
 * the GitHub repo, runs the checks and stores the result; GET /history lists
 * past scans newest-first.
 */
const scanner = new Hono<{ Bindings: Env }>();

/** POST /api/scanner/scan - inspect a live URL and/or a GitHub repo. */
scanner.post("/scan", requireAdmin, async (c) => {
  const input = parseOrThrow(ScanRequestSchema, await c.req.json().catch(() => null));
  const result = await scanAndRecord(c.env, input);
  return c.json({ ok: true, data: result }, 201);
});

/** GET /api/scanner/history - the latest scans (default 20, ?limit= up to 100). */
scanner.get("/history", requireAdmin, async (c) => {
  const limit = Math.min(100, Math.max(1, Number(c.req.query("limit") ?? 20) || 20));
  return c.json({ ok: true, data: { scans: await scanHistory(c.env, limit) } });
});

export default scanner;
