/**
 * HTTP health probe for a hosting target: a plain GET that must answer 2xx/3xx
 * within the timeout. The body is discarded immediately so a large response
 * never holds the Worker open.
 */
export type ProbeOutcome = {
  ok: boolean;
  status: number | null;
  latencyMs: number;
  error: string | null;
};

const USER_AGENT = "FTD-Watchdog/1.0";

export async function probeTarget(url: string, timeoutMs = 8000): Promise<ProbeOutcome> {
  const started = Date.now();
  try {
    const response = await fetch(url, {
      method: "GET",
      redirect: "follow",
      headers: { "user-agent": USER_AGENT, accept: "*/*" },
      signal: AbortSignal.timeout(timeoutMs),
    });
    await response.body?.cancel();
    const ok = response.status >= 200 && response.status < 400;
    return { ok, status: response.status, latencyMs: Date.now() - started, error: ok ? null : `HTTP ${response.status}` };
  } catch (err) {
    const message =
      err instanceof Error && (err.name === "TimeoutError" || err.name === "AbortError")
        ? `no response within ${timeoutMs} ms`
        : err instanceof Error
          ? err.message
          : "probe failed";
    return { ok: false, status: null, latencyMs: Date.now() - started, error: message };
  }
}
