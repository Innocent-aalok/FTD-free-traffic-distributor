import { Hono } from "hono";
import { runWatchdog } from "./cron/watchdog.js";
import type { Env } from "./db/index.js";
import api from "./routes/api.js";

/**
 * FTD control plane worker.
 *
 * Layout:
 * - `/api/*`        Hono API (admin-key protected, D1-backed).
 * - everything else served from the static `assets` binding (apps/web build output)
 *   so the dashboard and the API deploy together on one Cloudflare Worker.
 * - `scheduled`     the watchdog cron (Cron Trigger, every 15 minutes): polls
 *                   failover targets, applies DNS failover rules and sends the
 *                   due Supabase keep-alive pings.
 */
const app = new Hono<{ Bindings: Env }>();

app.route("/api", api);

app.all("/api/*", (c) => c.json({ ok: false, error: "Not found", code: "NOT_FOUND" }, 404));

export default {
  fetch: app.fetch,
  scheduled: async (_controller: ScheduledController, env: Env, _ctx: ExecutionContext) => {
    try {
      const run = await runWatchdog(env, { trigger: "cron" });
      console.log(
        `[watchdog] ${run.trigger} sweep ${run.status}: ${run.providersChecked} targets polled, ${run.switches} switch(es), ${run.pings} ping(s), ${run.durationMs} ms`,
      );
    } catch (err) {
      // a failing sweep must never take the Worker down; the next cron run retries
      console.error("[watchdog] cron sweep failed:", err);
    }
  },
};
