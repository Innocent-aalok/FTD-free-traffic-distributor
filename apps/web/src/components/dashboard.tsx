import { useEffect, useState } from "react";
import type { OverviewStats, ProviderConnectionView, ProviderSpec } from "@ftd/shared";
import { Badge, Button, Card, CardTitle, CardValue, TierBadge } from "./ui";
import { useSession } from "../lib/session";

/** Overview cards: counts per category plus recent control-plane activity. */
export function OverviewCards() {
  const { client } = useSession();
  const [stats, setStats] = useState<OverviewStats | null>(null);

  useEffect(() => {
    let cancelled = false;
    client.get<OverviewStats>("/overview").then((res) => {
      if (!cancelled && res.data) setStats(res.data);
    });
    return () => {
      cancelled = true;
    };
  }, [client]);

  if (!stats) {
    return <p className="text-sm text-zinc-500">Loading overview…</p>;
  }

  const totalProviders = stats.providersByCategory.reduce((acc, c) => acc + c.total, 0);
  const cards: { label: string; value: string | number; hint: string }[] = [
    { label: "Providers connected", value: totalProviders, hint: "across all categories" },
    { label: "Failover groups", value: stats.failoverGroups, hint: "multi-host DNS switching" },
    { label: "Auto-Shield zones", value: stats.shieldedZones, hint: "free Cloudflare protections" },
    { label: "Keep-alive projects", value: stats.keepaliveTargets, hint: "Supabase pings" },
    { label: "Usage events (24h)", value: stats.usageEvents24h, hint: "quota observations" },
    { label: "Watchdog runs (24h)", value: stats.watchdogRuns24h, hint: "15-minute cron sweeps" },
  ];

  return (
    <div className="grid grid-cols-2 gap-3 sm:gap-4 lg:grid-cols-3">
      {cards.map((c) => (
        <Card key={c.label} className="group relative overflow-hidden">
          <CardTitle>{c.label}</CardTitle>
          <CardValue className="text-2xl sm:text-3xl">{c.value}</CardValue>
          <p className="mt-1 text-xs text-zinc-500">{c.hint}</p>
        </Card>
      ))}
    </div>
  );
}

/** Stored provider connections with masked credentials. */
export function ConnectionsTable({ onAdd }: { onAdd: () => void }) {
  const { client } = useSession();
  const [connections, setConnections] = useState<ProviderConnectionView[]>([]);
  const [busy, setBusy] = useState<string | null>(null);

  async function refresh() {
    const res = await client.get<{ connections: ProviderConnectionView[] }>("/connections");
    if (res.data) setConnections(res.data.connections);
  }

  useEffect(() => {
    void refresh();
  }, []);

  async function remove(id: string) {
    setBusy(id);
    await client.delete(`/connections/${id}`);
    await refresh();
    setBusy(null);
  }

  async function toggle(conn: ProviderConnectionView) {
    setBusy(conn.id);
    await client.patch(`/connections/${conn.id}`, { enabled: !conn.enabled });
    await refresh();
    setBusy(null);
  }

  return (
    <Card>
      <div className="mb-4 flex items-center justify-between">
          <div><h2 className="text-base font-semibold tracking-tight">Managed providers</h2><p className="mt-1 text-xs text-zinc-500">Your connected traffic destinations and their current state.</p></div>
        <Button size="sm" onClick={onAdd}>
          Add provider
        </Button>
      </div>
      {connections.length === 0 ? (
        <p className="py-8 text-center text-sm text-zinc-500">
          No providers connected yet. Add one to start distributing traffic.
        </p>
      ) : (
        <div className="overflow-x-auto">
          <table className="w-full min-w-[560px] text-left text-sm">
            <thead>
              <tr className="border-b border-zinc-800 text-xs text-zinc-500">
                <th className="pb-2 pr-4 font-medium">Provider</th>
                <th className="pb-2 pr-4 font-medium">Tier</th>
                <th className="pb-2 pr-4 font-medium">Status</th>
                <th className="pb-2 pr-4 font-medium">Free tier</th>
                <th className="pb-2 font-medium" />
              </tr>
            </thead>
            <tbody>
              {connections.map((c) => (
                <tr key={c.id} className="border-b border-zinc-800/60 last:border-0">
                  <td className="py-3 pr-4">
                    <div className="font-medium">{c.label}</div>
                    <div className="text-xs text-zinc-500">{c.category}</div>
                  </td>
                  <td className="py-3 pr-4">
                    <TierBadge tier={c.tier} warning={c.warning} />
                  </td>
                  <td className="py-3 pr-4">
                    <Badge tone={c.status === "connected" ? "green" : "red"}>{c.status}</Badge>
                  </td>
                  <td className="max-w-[220px] py-3 pr-4 text-xs text-zinc-400">{c.freeTierSummary}</td>
                  <td className="py-3">
                    <div className="flex justify-end gap-2">
                      <Button size="sm" variant="outline" onClick={() => toggle(c)} disabled={busy === c.id}>
                        {c.enabled ? "Pause" : "Enable"}
                      </Button>
                      <Button size="sm" variant="destructive" onClick={() => remove(c.id)} disabled={busy === c.id}>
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
  );
}

/** The "Add provider" flow: catalog cards with credential form + commercial-safe badges. */
export function AddProviderDialog({ onClose, onSaved }: { onClose: () => void; onSaved: () => void }) {
  const { client } = useSession();
  const [catalog, setCatalog] = useState<ProviderSpec[]>([]);
  const [selected, setSelected] = useState<ProviderSpec | null>(null);
  const [values, setValues] = useState<Record<string, string>>({});
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    client.get<{ providers: ProviderSpec[] }>("/providers").then((res) => {
      if (res.data) setCatalog(res.data.providers);
    });
  }, [client]);

  async function save() {
    if (!selected) return;
    setSaving(true);
    setError(null);
    const res = await client.post("/connections", {
      providerId: selected.id,
      credentials: values,
    });
    if (res.ok) {
      onSaved();
      onClose();
    } else {
      setError(res.error ?? "Failed to save");
    }
    setSaving(false);
  }

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/70 p-4">
      <div className="max-h-[85vh] w-full max-w-2xl overflow-y-auto rounded-xl border border-zinc-800 bg-zinc-900 p-6">
        <div className="mb-4 flex items-start justify-between">
          <div>
            <h2 className="text-base font-semibold tracking-tight">Add a provider</h2>
            <p className="text-xs text-zinc-500">
              Credentials are sealed with AES-256-GCM before they touch the database.
            </p>
          </div>
          <Button variant="ghost" size="sm" onClick={onClose}>
            Close
          </Button>
        </div>

        {!selected && (
          <div className="grid gap-3 sm:grid-cols-2">
            {catalog.map((p) => (
              <button
                key={p.id}
                onClick={() => {
                  setSelected(p);
                  setValues({});
                }}
                className="rounded-lg border border-zinc-800 bg-zinc-950/60 p-4 text-left transition-colors hover:border-zinc-600"
              >
                <div className="mb-1 flex items-center gap-2">
                  <span className="text-sm font-medium">{p.label}</span>
                  <TierBadge tier={p.tier} warning={p.warning} />
                </div>
                <div className="text-xs text-zinc-500">{p.category}</div>
                <div className="mt-2 text-xs text-zinc-400">{p.freeTierSummary}</div>
                {p.warning && (
                  <div className="mt-1 text-xs text-amber-300/90" title={p.warning}>
                    Warning: {p.warning}
                  </div>
                )}
              </button>
            ))}
          </div>
        )}

        {selected && (
          <div>
            <button
              onClick={() => setSelected(null)}
              className="mb-4 text-xs text-zinc-400 underline hover:text-zinc-200"
            >
              ← back to catalog
            </button>
            <h3 className="mb-1 text-sm font-medium">{selected.label}</h3>
            <p className="mb-4 text-xs text-zinc-500">{selected.freeTierSummary}</p>
            <div className="space-y-3">
              {selected.fields.map((f) => (
                <div key={f.name}>
                  <label className="mb-1.5 block text-xs font-medium text-zinc-400">
                    {f.label}
                    {f.secret && <span className="ml-1 text-zinc-600">(secret, encrypted)</span>}
                  </label>
                  <input
                    type={f.secret ? "password" : "text"}
                    placeholder={f.placeholder ?? ""}
                    value={values[f.name] ?? ""}
                    onChange={(e) => setValues((v) => ({ ...v, [f.name]: e.target.value }))}
                    className="w-full rounded-md border border-zinc-700 bg-zinc-950 px-3 py-2 text-sm outline-none focus:border-zinc-500"
                  />
                </div>
              ))}
            </div>
            {error && <p className="mt-3 text-sm text-red-400">{error}</p>}
            <div className="mt-5 flex justify-end gap-2">
              <Button variant="outline" onClick={onClose}>
                Cancel
              </Button>
              <Button onClick={save} disabled={saving}>
                {saving ? "Saving…" : "Save & seal credentials"}
              </Button>
            </div>
          </div>
        )}
      </div>
    </div>
  );
}
