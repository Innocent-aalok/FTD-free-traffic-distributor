import { useEffect, useState } from "react";
import type {
  ProviderConnectionView,
  ShieldApplyResult,
  ShieldRuleSelection,
  ShieldStatus,
  ShieldZoneOption,
  ShieldZoneView,
} from "@ftd/shared";
import { formatAgo, formatDateTime } from "../lib/utils";
import { useSession } from "../lib/session";
import { Badge, Button, Callout, Card, CardTitle, Input, JsonBlock, Label, Select, Toggle } from "./ui";

/**
 * Auto-Shield panel: pick a Cloudflare connection and zone, choose the free
 * protections, preview the exact Cloudflare requests (dry run) and activate
 * them. Applied zones show the last result per rule and can be re-checked
 * against the live zone settings.
 */

const RULES: { key: keyof ShieldRuleSelection; id: string; label: string; description: string }[] = [
  {
    key: "botFight",
    id: "bot_fight",
    label: "Bot Fight Mode",
    description: "Blocks known automated scrapers and bots at the edge before they reach your host.",
  },
  {
    key: "hotlink",
    id: "hotlink",
    label: "Hotlink Protection",
    description: "Stops other sites from embedding your images and files, so only your pages use your bandwidth.",
  },
  {
    key: "rateLimit",
    id: "rate_limit",
    label: "Rate Limiting Rule",
    description: "Blocks a visitor IP that sends too many requests under the path prefix (Free plan: 10 s window, per IP).",
  },
  {
    key: "edgeCache",
    id: "edge_cache",
    label: "Edge Caching Rule",
    description: "Caches GET responses under the path prefix at Cloudflare's edge, so repeat hits never reach your host.",
  },
];

const ruleLabel = (id: string) => RULES.find((rule) => rule.id === id)?.label ?? id;

const STATUS_TONE: Record<string, "green" | "red" | "amber" | "default"> = {
  applied: "green",
  already_active: "green",
  skipped: "default",
  error: "red",
};

function ResultBadge({ status }: { status: string }) {
  return (
    <Badge tone={STATUS_TONE[status] ?? "default"}>{status === "already_active" ? "already active" : status}</Badge>
  );
}

function ChangeBadge({ change }: { change: string }) {
  const label =
    change === "create" ? "will create" : change === "update" ? "will update" : change === "noop" ? "no change" : "blocked";
  return <Badge tone={change === "noop" ? "default" : change === "blocked" ? "red" : "amber"}>{label}</Badge>;
}

function StateBadge({ state }: { state: "on" | "off" | "unknown" }) {
  return (
    <Badge tone={state === "on" ? "green" : state === "off" ? "red" : "default"}>
      {state === "unknown" ? "unknown" : state}
    </Badge>
  );
}

type Busy = "preview" | "apply" | "status" | null;

export function ShieldPanel() {
  const { client } = useSession();
  const [connections, setConnections] = useState<ProviderConnectionView[]>([]);
  const [connectionId, setConnectionId] = useState("");
  const [zones, setZones] = useState<ShieldZoneOption[]>([]);
  const [zoneError, setZoneError] = useState<string | null>(null);
  const [zoneId, setZoneId] = useState("");
  const [manualZone, setManualZone] = useState(false);
  const [rules, setRules] = useState<ShieldRuleSelection>({
    botFight: true,
    hotlink: true,
    rateLimit: true,
    edgeCache: true,
  });
  const [rateLimitPathPrefix, setRateLimitPathPrefix] = useState("/api");
  const [rateLimitRequestsPerPeriod, setRateLimitRequestsPerPeriod] = useState(50);
  const [cachePathPrefix, setCachePathPrefix] = useState("/api");
  const [cacheTtlSeconds, setCacheTtlSeconds] = useState(300);
  const [configured, setConfigured] = useState<ShieldZoneView[]>([]);
  const [result, setResult] = useState<ShieldApplyResult | null>(null);
  const [status, setStatus] = useState<ShieldStatus | null>(null);
  const [untrackNote, setUntrackNote] = useState<string | null>(null);
  const [busyZone, setBusyZone] = useState<string | null>(null);
  const [busy, setBusy] = useState<Busy>(null);
  const [error, setError] = useState<string | null>(null);

  async function loadConfigured() {
    const res = await client.get<{ zones: ShieldZoneView[] }>("/shield");
    if (res.ok && res.data) setConfigured(res.data.zones);
  }

  useEffect(() => {
    client.get<{ connections: ProviderConnectionView[] }>("/connections").then((res) => {
      if (!res.data) return;
      const cloudflare = res.data.connections.filter((c) => c.providerId === "cloudflare_pages");
      setConnections(cloudflare);
      setConnectionId((current) => current || cloudflare[0]?.id || "");
    });
    void loadConfigured();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [client]);

  // the zone picker lists what the stored token can see; a token without Zone:Read falls back to a typed zone id
  useEffect(() => {
    setZones([]);
    setZoneError(null);
    if (!connectionId) return;
    client
      .get<{ zones: ShieldZoneOption[] }>(`/shield/zones?connectionId=${encodeURIComponent(connectionId)}`)
      .then((res) => {
        if (res.ok && res.data) {
          setZones(res.data.zones);
          setZoneId((current) => (res.data!.zones.some((z) => z.id === current) ? current : (res.data!.zones[0]?.id ?? "")));
        } else {
          setZoneError(res.error ?? "Could not list zones");
          setManualZone(true);
        }
      });
  }, [client, connectionId]);

  function applyInput(dryRun: boolean) {
    return {
      connectionId,
      zoneId,
      rules,
      rateLimitPathPrefix,
      rateLimitRequestsPerPeriod,
      cachePathPrefix,
      cacheTtlSeconds,
      dryRun,
    };
  }

  async function run(dryRun: boolean) {
    setError(null);
    if (!connectionId || !zoneId) {
      setError("Choose a Cloudflare connection and a zone first.");
      return;
    }
    if (!Object.values(rules).some(Boolean)) {
      setError("Select at least one protection.");
      return;
    }
    if (rules.rateLimit && !rateLimitPathPrefix.startsWith("/")) {
      setError("The rate limit path prefix must start with / (for example /api).");
      return;
    }
    if (rules.edgeCache && !cachePathPrefix.startsWith("/")) {
      setError("The cache path prefix must start with / (for example /api).");
      return;
    }
    setBusy(dryRun ? "preview" : "apply");
    const res = await client.post<ShieldApplyResult>("/shield/apply", applyInput(dryRun));
    if (res.ok && res.data) {
      setResult(res.data);
      if (!dryRun) await loadConfigured();
    } else {
      setError(res.error ?? "Auto-Shield failed");
    }
    setBusy(null);
  }

  async function checkStatus() {
    setError(null);
    if (!connectionId || !zoneId) {
      setError("Choose a Cloudflare connection and a zone first.");
      return;
    }
    setBusy("status");
    const res = await client.get<ShieldStatus>(
      `/shield/status?connectionId=${encodeURIComponent(connectionId)}&zoneId=${encodeURIComponent(zoneId)}`,
    );
    if (res.ok && res.data) setStatus(res.data);
    else setError(res.error ?? "Could not read the zone status");
    setBusy(null);
  }

  /** Loads a protected zone into the form, with the settings of its last apply. */
  function pick(zone: ShieldZoneView) {
    setConnectionId(zone.connectionId);
    setZoneId(zone.zoneId);
    setManualZone(true);
    setRules({ ...zone.rules });
    setRateLimitPathPrefix(zone.rateLimitPathPrefix);
    setRateLimitRequestsPerPeriod(zone.rateLimitRequestsPerPeriod);
    setCachePathPrefix(zone.cachePathPrefix);
    setCacheTtlSeconds(zone.cacheTtlSeconds);
    setStatus(null);
  }

  /** Untracks one zone (deletes the stored configuration only; Cloudflare rules stay active). */
  async function untrack(zone: ShieldZoneView) {
    setBusyZone(zone.id);
    const res = await client.delete<{ untracked: number; note: string }>(
      `/shield/zones/${encodeURIComponent(zone.zoneId)}?connectionId=${encodeURIComponent(zone.connectionId)}`,
    );
    if (res.ok) {
      setUntrackNote(res.data?.note ?? null);
      await loadConfigured();
    } else {
      setError(res.error ?? "Could not untrack the zone");
    }
    setBusyZone(null);
  }

  const zoneKnown = zones.some((z) => z.id === zoneId);
  const zoneName = result?.zoneName ?? zones.find((z) => z.id === zoneId)?.name ?? configured.find((z) => z.zoneId === zoneId)?.zoneName;

  return (
    <div className="space-y-6">
      <Card>
        <div className="mb-1 flex flex-wrap items-center justify-between gap-2">
          <h2 className="text-base font-semibold tracking-tight">Auto-Shield</h2>
          <Badge tone="green">zero cost</Badge>
        </div>
        <p className="mb-4 max-w-3xl text-sm text-zinc-400">
          Applies four free Cloudflare protections to one zone using your own encrypted API token. Preview
          shows the exact requests before anything changes; every applied rule is written to the audit log.
        </p>

        <div className="grid gap-6 lg:grid-cols-2">
          <div className="space-y-4">
            <div>
              <Label htmlFor="shield-connection">Cloudflare connection</Label>
              <Select
                id="shield-connection"
                value={connectionId}
                onChange={(e) => setConnectionId(e.target.value)}
              >
                <option value="">Select a connection…</option>
                {connections.map((c) => (
                  <option key={c.id} value={c.id}>
                    {c.label} {c.enabled ? "" : "(paused)"}
                  </option>
                ))}
              </Select>
              {connections.length === 0 && (
                <p className="mt-1 text-xs text-amber-300">
                  No Cloudflare connection yet. Add a Cloudflare Pages provider (account id + API token) on
                  the Overview tab.
                </p>
              )}
            </div>

            <div>
              <div className="mb-1.5 flex items-center justify-between">
                <Label htmlFor="shield-zone" className="mb-0">
                  Zone
                </Label>
                <button
                  type="button"
                  onClick={() => setManualZone((m) => !m)}
                  className="text-xs text-zinc-400 underline hover:text-zinc-200"
                >
                  {manualZone ? "pick from list" : "enter zone ID manually"}
                </button>
              </div>
              {manualZone ? (
                <Input
                  id="shield-zone"
                  value={zoneId}
                  onChange={(e) => setZoneId(e.target.value.trim())}
                  placeholder="Zone ID (32 hex characters)"
                />
              ) : (
                <Select id="shield-zone" value={zoneId} onChange={(e) => setZoneId(e.target.value)}>
                  <option value="">Select a zone…</option>
                  {!zoneKnown && zoneId && <option value={zoneId}>{zoneId}</option>}
                  {zones.map((z) => (
                    <option key={z.id} value={z.id}>
                      {z.name} {z.status !== "active" ? `(${z.status})` : ""}
                    </option>
                  ))}
                </Select>
              )}
              {zoneError && (
                <p className="mt-1 text-xs text-amber-300">
                  {zoneError} Enter the zone ID from the Cloudflare dashboard instead.
                </p>
              )}
              {zoneName && <p className="mt-1 text-xs text-zinc-500">Zone: {zoneName}</p>}
            </div>

            <div>
              <Label>Protections</Label>
              <div className="divide-y divide-zinc-800/60 rounded-lg border border-zinc-800">
                {RULES.map((rule) => (
                  <div key={rule.key} className="flex items-start gap-3 px-3 py-2.5">
                    <Toggle
                      checked={rules[rule.key]}
                      onChange={(next) => setRules((r) => ({ ...r, [rule.key]: next }))}
                      label={rule.label}
                    />
                    <div className="min-w-0">
                      <div className="text-sm font-medium">{rule.label}</div>
                      <div className="text-xs text-zinc-500">{rule.description}</div>
                    </div>
                  </div>
                ))}
              </div>
            </div>

            <details className="rounded-lg border border-zinc-800 px-3 py-2">
              <summary className="cursor-pointer text-sm text-zinc-300">Rule settings</summary>
              <div className="mt-3 grid gap-3 sm:grid-cols-2">
                <div>
                  <Label htmlFor="rl-prefix">Rate limit path prefix</Label>
                  <Input
                    id="rl-prefix"
                    value={rateLimitPathPrefix}
                    onChange={(e) => setRateLimitPathPrefix(e.target.value.trim())}
                    placeholder="/api"
                  />
                </div>
                <div>
                  <Label htmlFor="rl-requests">Requests per 10 s per IP</Label>
                  <Input
                    id="rl-requests"
                    type="number"
                    min={1}
                    max={10000}
                    value={rateLimitRequestsPerPeriod}
                    onChange={(e) => setRateLimitRequestsPerPeriod(Number(e.target.value))}
                  />
                </div>
                <div>
                  <Label htmlFor="cache-prefix">Cache path prefix</Label>
                  <Input
                    id="cache-prefix"
                    value={cachePathPrefix}
                    onChange={(e) => setCachePathPrefix(e.target.value.trim())}
                    placeholder="/api"
                  />
                </div>
                <div>
                  <Label htmlFor="cache-ttl">Edge cache TTL (seconds)</Label>
                  <Input
                    id="cache-ttl"
                    type="number"
                    min={60}
                    max={31536000}
                    value={cacheTtlSeconds}
                    onChange={(e) => setCacheTtlSeconds(Number(e.target.value))}
                  />
                </div>
              </div>
            </details>

            {error && <Callout tone="red">{error}</Callout>}

            <div className="flex flex-wrap gap-2">
              <Button variant="outline" onClick={() => run(true)} disabled={busy !== null}>
                {busy === "preview" ? "Previewing…" : "Preview (dry run)"}
              </Button>
              <Button onClick={() => run(false)} disabled={busy !== null}>
                {busy === "apply" ? "Activating…" : "Activate Auto-Shield"}
              </Button>
              <Button variant="ghost" onClick={checkStatus} disabled={busy !== null}>
                {busy === "status" ? "Checking…" : "Check live status"}
              </Button>
            </div>
          </div>

          <div className="space-y-4">
            {result && (
              <Card className="bg-zinc-950/60">
                <CardTitle className="mb-3">
                  {result.dryRun ? "Preview — nothing has been changed on the zone" : "Apply result"}
                  {result.zoneName ? ` · ${result.zoneName}` : ""}
                </CardTitle>
                {result.warnings.length > 0 && (
                  <Callout tone="amber" title="Warnings">
                    <ul className="list-disc space-y-1 pl-4">
                      {result.warnings.map((w) => (
                        <li key={w}>{w}</li>
                      ))}
                    </ul>
                  </Callout>
                )}
                {result.dryRun ? (
                  <div className="space-y-3">
                    {result.plan.map((step) => (
                      <div key={step.rule} className="rounded-lg border border-zinc-800 p-3">
                        <div className="mb-1.5 flex flex-wrap items-center gap-2">
                          <span className="text-sm font-medium">{step.label}</span>
                          <ChangeBadge change={step.change} />
                        </div>
                        {step.request ? (
                          <>
                            <div className="font-mono text-xs text-zinc-400">
                              {step.request.method} {step.request.url.replace("https://api.cloudflare.com/client/v4", "")}
                            </div>
                            {step.request.body !== undefined && <JsonBlock value={step.request.body} />}
                          </>
                        ) : (
                          <p className="text-xs text-zinc-500">
                            No request is sent: the current state of this rule could not be read.
                          </p>
                        )}
                      </div>
                    ))}
                  </div>
                ) : (
                  <div className="space-y-2">
                    {result.results.map((r) => (
                      <div key={r.rule} className="flex flex-wrap items-start gap-2 rounded-lg border border-zinc-800 p-2.5">
                        <span className="text-sm font-medium">{r.label}</span>
                        <ResultBadge status={r.status} />
                        <span className="w-full text-xs text-zinc-400">{r.detail}</span>
                      </div>
                    ))}
                  </div>
                )}
              </Card>
            )}

            {status && (
              <Card className="bg-zinc-950/60">
                <CardTitle className="mb-3">Live zone status{status.zoneName ? ` · ${status.zoneName}` : ""}</CardTitle>
                <div className="space-y-2">
                  {status.rules.map((r) => (
                    <div key={r.rule} className="flex flex-wrap items-start gap-2 text-sm">
                      <span className="min-w-[150px] font-medium">{r.label}</span>
                      <StateBadge state={r.state} />
                      <span className="w-full text-xs text-zinc-400">{r.detail}</span>
                    </div>
                  ))}
                </div>
                <p className="mt-3 text-xs text-zinc-500">
                  Last applied {formatAgo(status.lastAppliedAt)}
                  {status.lastAppliedAt ? ` (${formatDateTime(status.lastAppliedAt)})` : ""}
                  {status.configured
                    ? ` · rate limit ${status.configured.rateLimitRequestsPerPeriod} req / 10 s under ${status.configured.rateLimitPathPrefix} · cache ${status.configured.cachePathPrefix} for ${status.configured.cacheTtlSeconds} s`
                    : ""}
                </p>
              </Card>
            )}

            {!result && !status && (
              <p className="py-8 text-center text-sm text-zinc-500">
                Choose a zone and press Preview to see the exact Cloudflare requests.
              </p>
            )}
          </div>
        </div>
      </Card>

      <Card>
        <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
          <h2 className="text-base font-semibold tracking-tight">Protected zones</h2>
          <Button size="sm" variant="outline" onClick={() => void loadConfigured()}>
            Refresh
          </Button>
        </div>
        {untrackNote && (
          <Callout tone="amber" className="mb-3">
            {untrackNote}
          </Callout>
        )}
        {configured.length === 0 ? (
          <p className="py-8 text-center text-sm text-zinc-500">Auto-Shield has not been activated for any zone yet.</p>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full min-w-[640px] text-left text-sm">
              <thead>
                <tr className="border-b border-zinc-800 text-xs text-zinc-500">
                  <th className="pb-2 pr-4 font-medium">Zone</th>
                  <th className="pb-2 pr-4 font-medium">Protections</th>
                  <th className="pb-2 pr-4 font-medium">Last result</th>
                  <th className="pb-2 pr-4 font-medium">Last applied</th>
                  <th className="pb-2 font-medium" />
                </tr>
              </thead>
              <tbody>
                {configured.map((zone) => (
                  <tr key={zone.id} className="border-b border-zinc-800/60 last:border-0">
                    <td className="py-3 pr-4">
                      {/* the id is the only name until the zone read succeeds */}
                      {zone.zoneName ? (
                        <>
                          <div className="font-medium">{zone.zoneName}</div>
                          <div className="font-mono text-xs text-zinc-500">{zone.zoneId}</div>
                        </>
                      ) : (
                        <div className="font-mono text-xs">{zone.zoneId}</div>
                      )}
                    </td>
                    <td className="py-3 pr-4">
                      <div className="flex flex-wrap gap-1">
                        {RULES.filter((rule) => zone.rules[rule.key]).map((rule) => (
                          <Badge key={rule.key}>{rule.label}</Badge>
                        ))}
                      </div>
                    </td>
                    <td className="py-3 pr-4">
                      <div className="flex flex-wrap gap-1">
                        {zone.lastResults.map((r) => (
                          <span key={r.rule} title={r.detail}>
                            <ResultBadge status={r.status} />
                          </span>
                        ))}
                      </div>
                    </td>
                    <td className="py-3 pr-4 text-xs text-zinc-400">{formatAgo(zone.lastAppliedAt)}</td>
                    <td className="py-3 text-right">
                      <div className="flex justify-end gap-2">
                        <Button size="sm" variant="outline" onClick={() => pick(zone)}>
                          Load &amp; check
                        </Button>
                        <Button
                          size="sm"
                          variant="destructive"
                          onClick={() => untrack(zone)}
                          disabled={busyZone === zone.id}
                          title="Remove the stored configuration for this zone (Cloudflare rules stay active)"
                        >
                          {busyZone === zone.id ? "…" : "Untrack"}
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
    </div>
  );
}
