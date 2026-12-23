import type { WatchdogRunView } from "@ftd/shared";
import { Hono } from "hono";
import { runWatchdog, listRuns } from "../cron/watchdog.js";
import type { Env } from "../db/index.js";
import { requireAdmin } from "../lib/auth.js";

/** Watchdog routes: run a sweep on demand and browse past runs. */
const watchdog = new Hono<{ Bindings: Env }>();

/** POST /api/watchdog/run - same engine as the cron, recorded with trigger "manual". */
watchdog.post("/run", requireAdmin, async (c) => {
  const run = await runWatchdog(c.env, { trigger: "manual" });
  return c.json({ ok: true, data: run });
});

/** GET /api/watchdog/runs?limit=20 */
watchdog.get("/runs", requireAdmin, async (c) => {
  const requested = Number(c.req.query("limit") ?? 20);
  const runs: WatchdogRunView[] = await listRuns(c.env, Number.isFinite(requested) ? requested : 20);
  return c.json({ ok: true, data: { runs } });
});

export default watchdog;
