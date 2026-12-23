import { useEffect, useState } from "react";
import type { KeepaliveTargetView, WatchdogRunView } from "@ftd/shared";
import { formatAgo, formatDateTime, formatDuration } from "../lib/utils";
import { useSession } from "../lib/session";
import { Badge, Button, Callout, Card, CardTitle, Input, Label, Toggle } from "./ui";

/**
 * DB Keep-Alive & Watchdog panel: Supabase projects kept awake by a ping every
 * `pingIntervalHours`, plus the history of the 15-minute watchdog sweeps and a
 * button that runs a sweep right away.
 */

const ACTION_TONE: Record<string, "green" | "amber" | "red" | "default"> = {
  switched: "green",
  pinged: "green",
  skipped: "amber",
  none: "default",
  error: "red",
};

function RunDetails({ run }: { run: WatchdogRunView }) {
  const { summary } = run;
  return (
    <div className="grid gap-4 rounded-lg border border-zinc-800 bg-zinc-950/60 p-3 md:grid-cols-2">
      <div>
        <div className="mb-1.5 text-xs font-medium text-zinc-400">Failover groups</div>
        {summary.groups.length === 0 ? (
          <p className="text-xs text-zinc-600">No enabled failover group.</p>
        ) : (
          <ul className="space-y-1.5">
            {summary.groups.map((g) => (
              <li key={g.groupId} className="text-xs">
                <span className="font-medium text-zinc-200">{g.domain}</span>{" "}
                <Badge tone={ACTION_TONE[g.action] ?? "default"}>{g.action}</Badge>
                <span className="mt-0.5 block text-zinc-400">{g.detail}</span>
              </li>
            ))}
          </ul>
        )}
      </div>
      <div>
        <div className="mb-1.5 text-xs font-medium text-zinc-400">Keep-alive pings</div>
        {summary.keepalive.length === 0 ? (
          <p className="text-xs text-zinc-600">No Supabase project registered.</p>
        ) : (
          <ul className="space-y-1.5">
            {summary.keepalive.map((k) => (
              <li key={k.id} className="text-xs">
                <span className="font-medium text-zinc-200">{k.label}</span>{" "}
                <Badge tone={ACTION_TONE[k.action] ?? "default"}>{k.action}</Badge>
                <span className="mt-0.5 block text-zinc-400">{k.detail}</span>
              </li>
            ))}
          </ul>
        )}
        {summary.errors.length > 0 && (
          <ul className="mt-2 space-y-1 text-xs text-red-300">
            {summary.errors.map((e) => (
              <li key={e}>Error: {e}</li>
            ))}
          </ul>
        )}
      </div>
    </div>
  );
}

function RunsTable({ runs }: { runs: WatchdogRunView[] }) {
  const [openId, setOpenId] = useState<number | null>(null);
  return (
    <div className="overflow-x-auto">
      <table className="w-full min-w-[640px] text-left text-sm">
        <thead>
          <tr className="border-b border-zinc-800 text-xs text-zinc-500">
            <th className="pb-2 pr-4 font-medium">Run</th>
            <th className="pb-2 pr-4 font-medium">Trigger</th>
            <th className="pb-2 pr-4 font-medium">Status</th>
            <th className="pb-2 pr-4 font-medium">Checked</th>
            <th className="pb-2 pr-4 font-medium">Switches</th>
            <th className="pb-2 pr-4 font-medium">Pings</th>
            <th className="pb-2 font-medium">Duration</th>
          </tr>
        </thead>
        <tbody>
          {runs.map((run) => (
            <RunRows key={run.id} run={run} open={openId === run.id} onToggle={() => setOpenId(openId === run.id ? null : run.id)} />
          ))}
        </tbody>
      </table>
    </div>
  );
}

function RunRows({ run, open, onToggle }: { run: WatchdogRunView; open: boolean; onToggle: () => void }) {
  return (
    <>
      <tr className={`border-b border-zinc-800/60 ${open ? "" : "hover:bg-zinc-900/60"}`}>
        <td className="py-2.5 pr-4">
          <button type="button" onClick={onToggle} className="text-left font-medium hover:underline">
            {formatDateTime(run.ranAt)}
            <span className="ml-1 text-xs font-normal text-zinc-500">({formatAgo(run.ranAt)})</span>
          </button>
        </td>
        <td className="py-2.5 pr-4">
          <Badge tone={run.trigger === "cron" ? "default" : "amber"}>{run.trigger === "cron" ? "cron · every 15 min" : "manual"}</Badge>
        </td>
        <td className="py-2.5 pr-4">
          <Badge tone={run.status === "ok" ? "green" : "red"}>{run.status}</Badge>
        </td>
        <td className="py-2.5 pr-4">{run.providersChecked}</td>
        <td className="py-2.5 pr-4">{run.switches}</td>
        <td className="py-2.5 pr-4">{run.pings}</td>
        <td className="py-2.5">{run.durationMs} ms</td>
      </tr>
      {open && (
        <tr className="border-b border-zinc-800/60">
          <td colSpan={7} className="py-3">
            <RunDetails run={run} />
          </td>
        </tr>
      )}
    </>
  );
}

function AddTargetDialog({ onClose, onAdded }: { onClose: () => void; onAdded: (target: KeepaliveTargetView) => void }) {
  const { client } = useSession();
  const [label, setLabel] = useState("");
  const [url, setUrl] = useState("");
  const [anonKey, setAnonKey] = useState("");
  const [pingPath, setPingPath] = useState("");
  const [pingIntervalHours, setPingIntervalHours] = useState(72);
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);

  async function save() {
    setError(null);
    if (!label.trim() || !url.trim()) {
      setError("A label and the project URL are required.");
      return;
    }
    setSaving(true);
    const res = await client.post<KeepaliveTargetView>("/keepalive", {
      label: label.trim(),
      url: url.trim(),
      anonKey: anonKey.trim() || undefined,
      pingPath: pingPath.trim() || undefined,
      pingIntervalHours,
    });
    if (res.ok && res.data) onAdded(res.data);
    else {
      setError(res.error ?? "Could not register the project");
      setSaving(false);
    }
  }

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/70 p-4">
      <div className="max-h-[85vh] w-full max-w-lg overflow-y-auto rounded-xl border border-zinc-800 bg-zinc-900 p-6">
        <div className="mb-4 flex items-start justify-between gap-3">
          <div>
            <h2 className="text-base font-semibold tracking-tight">Add a Supabase keep-alive target</h2>
            <p className="text-xs text-zinc-500">
              Supabase pauses free projects after 7 days of low activity. A ping every 72 hours keeps yours awake.
            </p>
          </div>
          <Button variant="ghost" size="sm" onClick={onClose}>
            Close
          </Button>
        </div>
        <div className="space-y-3">
          <div>
            <Label htmlFor="ka-label">Label</Label>
            <Input id="ka-label" value={label} onChange={(e) => setLabel(e.target.value)} placeholder="Blog database" />
          </div>
          <div>
            <Label htmlFor="ka-url">Project URL</Label>
            <Input id="ka-url" value={url} onChange={(e) => setUrl(e.target.value)} placeholder="https://xyzcompany.supabase.co" />
          </div>
          <div>
            <Label htmlFor="ka-key">Anon (publishable) key — optional</Label>
            <Input id="ka-key" type="password" value={anonKey} onChange={(e) => setAnonKey(e.target.value)} placeholder="eyJhbGciOi…" />
            <p className="mt-1 text-xs text-zinc-500">
              With a key the ping is an authenticated REST request that reaches the database (recommended). Without one it
              only calls the health endpoint. The key is sealed with AES-256-GCM before it is stored.
            </p>
          </div>
          <div className="grid gap-3 sm:grid-cols-2">
            <div>
              <Label htmlFor="ka-path">Ping path — optional</Label>
              <Input id="ka-path" value={pingPath} onChange={(e) => setPingPath(e.target.value)} placeholder="/rest/v1/" />
              <p className="mt-1 text-xs text-zinc-500">e.g. /rest/v1/notes?select=id&amp;limit=1 to query a real table</p>
            </div>
            <div>
              <Label htmlFor="ka-interval">Ping every (hours)</Label>
              <Input id="ka-interval" type="number" min={1} max={168} value={pingIntervalHours} onChange={(e) => setPingIntervalHours(Number(e.target.value))} />
            </div>
          </div>
          {error && <Callout tone="red">{error}</Callout>}
          <div className="flex justify-end gap-2">
            <Button variant="outline" onClick={onClose}>
              Cancel
            </Button>
            <Button onClick={save} disabled={saving}>
              {saving ? "Saving…" : "Add project"}
            </Button>
          </div>
        </div>
      </div>
    </div>
  );
}

export function WatchdogPanel() {
  const { client } = useSession();
  const [runs, setRuns] = useState<WatchdogRunView[]>([]);
  const [targets, setTargets] = useState<KeepaliveTargetView[]>([]);
  const [loaded, setLoaded] = useState(false);
  const [running, setRunning] = useState(false);
  const [lastRun, setLastRun] = useState<WatchdogRunView | null>(null);
  const [pinging, setPinging] = useState<string | null>(null);
  const [adding, setAdding] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function refreshRuns() {
    const res = await client.get<{ runs: WatchdogRunView[] }>("/watchdog/runs?limit=20");
    if (res.ok && res.data) setRuns(res.data.runs);
  }

  async function refreshTargets() {
    const res = await client.get<{ targets: KeepaliveTargetView[] }>("/keepalive");
    if (res.ok && res.data) setTargets(res.data.targets);
  }

  useEffect(() => {
    void refreshRuns().then(() => setLoaded(true));
    void refreshTargets();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [client]);

  async function runNow() {
    setRunning(true);
    setError(null);
    const res = await client.post<WatchdogRunView>("/watchdog/run", {});
    if (res.ok && res.data) {
      setLastRun(res.data);
      setRuns((list) => [res.data!, ...list.filter((run) => run.id !== res.data!.id)]);
      await refreshTargets();
    } else {
      setError(res.error ?? "The watchdog run failed");
    }
    setRunning(false);
  }

  async function pingNow(target: KeepaliveTargetView) {
    setPinging(target.id);
    const res = await client.post<{ target: KeepaliveTargetView }>(`/keepalive/${target.id}/ping`, {});
    if (res.ok && res.data) setTargets((list) => list.map((t) => (t.id === target.id ? res.data!.target : t)));
    else setError(res.error ?? `Ping to ${target.label} failed`);
    setPinging(null);
  }

  async function toggle(target: KeepaliveTargetView) {
    const res = await client.patch<KeepaliveTargetView>(`/keepalive/${target.id}`, { enabled: !target.enabled });
    if (res.ok && res.data) setTargets((list) => list.map((t) => (t.id === target.id ? res.data! : t)));
  }

  async function remove(target: KeepaliveTargetView) {
    if (!window.confirm(`Remove ${target.label} from keep-alive? The project may be paused after 7 idle days.`)) return;
    const res = await client.delete<{ id: string }>(`/keepalive/${target.id}`);
    if (res.ok) setTargets((list) => list.filter((t) => t.id !== target.id));
  }

  return (
    <div className="space-y-6">
      <Card>
        <div className="mb-3 flex flex-wrap items-center justify-between gap-3">
          <div>
            <h2 className="text-base font-semibold tracking-tight">Watchdog</h2>
            <p className="max-w-2xl text-sm text-zinc-400">
              Every 15 minutes the cron polls each failover group, applies the DNS failover rules and sends the
              keep-alive pings that are due. Each sweep is recorded below.
            </p>
          </div>
          <Button onClick={runNow} disabled={running}>
            {running ? "Running…" : "Run watchdog now"}
          </Button>
        </div>
        {error && <Callout tone="red">{error}</Callout>}
        {lastRun && (
          <Callout tone={lastRun.status === "ok" ? "green" : "red"} title={`Run ${lastRun.status} · ${formatDateTime(lastRun.ranAt)}`}>
            {lastRun.providersChecked} target{lastRun.providersChecked === 1 ? "" : "s"} polled · {lastRun.switches} DNS switch
            {lastRun.switches === 1 ? "" : "es"} · {lastRun.pings} ping{lastRun.pings === 1 ? "" : "s"} · {formatDuration(lastRun.durationMs)}
            {lastRun.summary.errors.length > 0 ? ` · ${lastRun.summary.errors.length} error(s)` : ""}
          </Callout>
        )}
        <CardTitle className="mb-2">Recent runs</CardTitle>
        {!loaded ? (
          <p className="text-sm text-zinc-500">Loading runs…</p>
        ) : runs.length === 0 ? (
          <p className="py-6 text-center text-sm text-zinc-500">
            No watchdog run recorded yet. Run it now or wait for the next cron sweep.
          </p>
        ) : (
          <RunsTable runs={runs} />
        )}
      </Card>

      <Card>
        <div className="mb-3 flex flex-wrap items-center justify-between gap-3">
          <div>
            <h2 className="text-base font-semibold tracking-tight">Supabase keep-alive</h2>
            <p className="max-w-2xl text-sm text-zinc-400">
              Free Supabase projects are paused after 7 days without activity. Each project below is pinged on its
              own schedule; a failed ping is retried after an hour.
            </p>
          </div>
          <Button variant="outline" onClick={() => setAdding(true)}>
            Add Supabase project
          </Button>
        </div>
        {targets.length === 0 ? (
          <p className="py-6 text-center text-sm text-zinc-500">No Supabase project registered for keep-alive.</p>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full min-w-[760px] text-left text-sm">
              <thead>
                <tr className="border-b border-zinc-800 text-xs text-zinc-500">
                  <th className="pb-2 pr-4 font-medium">Project</th>
                  <th className="pb-2 pr-4 font-medium">Ping</th>
                  <th className="pb-2 pr-4 font-medium">Status</th>
                  <th className="pb-2 pr-4 font-medium">Last ping</th>
                  <th className="pb-2 pr-4 font-medium">Next ping</th>
                  <th className="pb-2 font-medium" />
                </tr>
              </thead>
              <tbody>
                {targets.map((t) => (
                  <tr key={t.id} className="border-b border-zinc-800/60 last:border-0">
                    <td className="py-3 pr-4">
                      <div className="font-medium">{t.label}</div>
                      <div className="font-mono text-xs text-zinc-500">{t.url}</div>
                    </td>
                    <td className="py-3 pr-4">
                      <Badge tone={t.pingMode === "rest" ? "green" : "default"}>{t.pingMode === "rest" ? "REST ping" : "health ping"}</Badge>
                      <div className="mt-1 font-mono text-xs text-zinc-500">{t.pingPath}</div>
                      <div className="text-xs text-zinc-500">every {t.pingIntervalHours} h</div>
                    </td>
                    <td className="py-3 pr-4">
                      <Badge tone={t.status === "ok" ? "green" : t.status === "error" ? "red" : "default"}>
                        {t.status === "never" ? "never pinged" : t.status}
                      </Badge>
                      {!t.enabled && <Badge tone="red">paused</Badge>}
                      {t.lastError && <div className="mt-1 max-w-[240px] text-xs text-red-300">{t.lastError}</div>}
                      {t.status === "ok" && typeof t.lastLatencyMs === "number" && (
                        <div className="mt-1 text-xs text-zinc-500">{t.lastLatencyMs} ms</div>
                      )}
                    </td>
                    <td className="py-3 pr-4 text-xs text-zinc-400">
                      <span title={t.lastPingAt ? formatDateTime(t.lastPingAt) : undefined}>{formatAgo(t.lastPingAt)}</span>
                    </td>
                    <td className="py-3 pr-4 text-xs text-zinc-400">
                      {t.enabled ? (t.nextPingAt ? formatAgo(t.nextPingAt) : "on the next sweep") : "—"}
                    </td>
                    <td className="py-3">
                      <div className="flex justify-end gap-2">
                        <Button size="sm" variant="outline" onClick={() => pingNow(t)} disabled={pinging === t.id || !t.enabled}>
                          {pinging === t.id ? "…" : "Ping now"}
                        </Button>
                        <Toggle checked={t.enabled} onChange={() => toggle(t)} label={t.enabled ? `Pause pings to ${t.label}` : `Resume pings to ${t.label}`} />
                        <Button size="sm" variant="destructive" onClick={() => remove(t)}>
                          Remove
                        </Button>
                      </div>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </Card>

      {adding && (
        <AddTargetDialog
          onClose={() => setAdding(false)}
          onAdded={(target) => {
            setTargets((list) => [...list, target]);
            setAdding(false);
          }}
        />
      )}
    </div>
  );
}
