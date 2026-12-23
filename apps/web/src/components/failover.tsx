import { useEffect, useState } from "react";
import type {
  FailoverGroupView,
  FailoverProviderId,
  FailoverTargetView,
  ProviderConnectionView,
  ProviderSpec,
} from "@ftd/shared";
import { PROVIDERS } from "@ftd/shared";
import { formatAgo, formatDuration } from "../lib/utils";
import { useSession } from "../lib/session";
import { Badge, Button, Callout, Card, Input, Label, ProgressBar, Select, TierBadge, Toggle } from "./ui";

/**
 * DNS Failover panel: one card per failover group with the ordered hosting
 * targets (priority, commercial-safe badge, usage bar, health), the active
 * host, the cooldown state and the manual switch controls.
 */

const HOSTING: ProviderSpec[] = PROVIDERS.filter((p) => p.category === "hosting");
const GB = 1024 ** 3;

type Outcome = { tone: "default" | "green" | "amber" | "red"; title: string; text: string };

function DnsBadge({ status }: { status: FailoverGroupView["dnsRecord"]["status"] }) {
  const map: Record<typeof status, { tone: "green" | "amber" | "red" | "default"; label: string }> = {
    managed: { tone: "green", label: "DNS managed" },
    unmanaged: { tone: "amber", label: "record not managed" },
    missing: { tone: "red", label: "DNS record missing" },
    unknown: { tone: "default", label: "DNS not checked yet" },
  };
  return <Badge tone={map[status].tone}>{map[status].label}</Badge>;
}

function HealthBadge({ target }: { target: FailoverTargetView }) {
  const { status, latencyMs } = target.health;
  return (
    <span className="inline-flex items-center gap-2">
      <Badge tone={status === "up" ? "green" : status === "down" ? "red" : "default"}>
        {status === "up" ? "healthy" : status === "down" ? "down" : "not checked"}
      </Badge>
      {status === "up" && typeof latencyMs === "number" && <span className="text-xs text-zinc-500">{latencyMs} ms</span>}
    </span>
  );
}

function UsageCell({ target, group, onSave }: { target: FailoverTargetView; group: FailoverGroupView; onSave: (pct: number) => Promise<void> }) {
  const [editing, setEditing] = useState(false);
  const [value, setValue] = useState(String(target.usage.pct ?? ""));
  const [saving, setSaving] = useState(false);
  const { pct, source, note } = target.usage;
  const quotaGb = target.monthlyQuotaBytes ? Math.round(target.monthlyQuotaBytes / GB) : null;

  async function save() {
    const pctValue = Number(value);
    if (!Number.isFinite(pctValue) || pctValue < 0) return;
    setSaving(true);
    await onSave(pctValue);
    setSaving(false);
    setEditing(false);
  }

  return (
    <div className="min-w-[150px]">
      <ProgressBar value={pct} threshold={group.thresholdPercent} />
      <div className="mt-1 flex flex-wrap items-center gap-1 text-xs text-zinc-400">
        <span className={pct !== null && pct >= group.thresholdPercent ? "font-medium text-red-300" : ""}>
          {pct === null ? "no usage data" : `${pct}% of quota`}
        </span>
        {source === "api" && (
          <Badge tone="green" className="px-1.5 py-0">
            provider API
          </Badge>
        )}
        {source === "manual" && (
          <Badge className="px-1.5 py-0" title={note ?? undefined}>
            tracked manually
          </Badge>
        )}
        {source === "none" && quotaGb === null && (
          <span className="text-zinc-600" title={note ?? undefined}>
            unmetered
          </span>
        )}
      </div>
      {note && (
        <p className="mt-0.5 line-clamp-2 text-[11px] text-zinc-600" title={note}>
          {note}
        </p>
      )}
      {quotaGb !== null &&
        (editing ? (
          <div className="mt-1 flex items-center gap-1">
            <Input
              type="number"
              min={0}
              max={1000}
              value={value}
              onChange={(e) => setValue(e.target.value)}
              className="w-20 px-2 py-1 text-xs"
              aria-label={`Used percent for ${target.label}`}
            />
            <Button size="sm" onClick={save} disabled={saving}>
              {saving ? "…" : "Save"}
            </Button>
            <Button size="sm" variant="ghost" onClick={() => setEditing(false)}>
              Cancel
            </Button>
          </div>
        ) : (
          <button
            type="button"
            onClick={() => {
              setValue(String(pct ?? 0));
              setEditing(true);
            }}
            className="mt-0.5 text-[11px] text-zinc-500 underline hover:text-zinc-300"
          >
            Update usage ({quotaGb} GB quota)
          </button>
        ))}
    </div>
  );
}

function GroupCard({
  group,
  connections,
  onChanged,
  onDeleted,
}: {
  group: FailoverGroupView;
  /** every stored provider connection; null while the list is still loading */
  connections: ProviderConnectionView[] | null;
  onChanged: (group: FailoverGroupView) => void;
  onDeleted: (id: string) => void;
}) {
  const { client } = useSession();
  const [busy, setBusy] = useState<string | null>(null);
  const [outcome, setOutcome] = useState<Outcome | null>(null);
  const [createMissing, setCreateMissing] = useState(false);
  const [threshold, setThreshold] = useState(group.thresholdPercent);
  const [cooldown, setCooldown] = useState(group.cooldownMinutes);
  const [failureThreshold, setFailureThreshold] = useState(group.failureThreshold);
  // the Cloudflare connection of the group can be removed or disabled after the group was created
  const storedConnection = connections?.find((c) => c.id === group.connectionId) ?? null;
  const [connectionId, setConnectionId] = useState(storedConnection?.id ?? "");

  useEffect(() => {
    setThreshold(group.thresholdPercent);
    setCooldown(group.cooldownMinutes);
    setFailureThreshold(group.failureThreshold);
  }, [group.id, group.thresholdPercent, group.cooldownMinutes, group.failureThreshold]);

  useEffect(() => {
    setConnectionId(storedConnection?.id ?? "");
  }, [group.connectionId, storedConnection?.id]);

  const cloudflare = (connections ?? []).filter((c) => c.providerId === "cloudflare_pages");

  const active = group.targets.find((t) => t.isActive) ?? null;

  async function report(res: { ok: boolean; error?: string; code?: string }, ok: Outcome, next?: FailoverGroupView) {
    if (res.ok) {
      setOutcome(ok);
      if (next) onChanged(next);
    } else {
      const hint =
        res.code === "DNS_RECORD_MISSING"
          ? " The DNS record does not exist in the zone yet; tick “Create the DNS record if missing” and switch again."
          : res.code === "NO_ELIGIBLE_TARGET"
            ? " Every other host is over its quota, failing its health check or not commercial-safe."
            : "";
      setOutcome({ tone: "red", title: "Failed", text: `${res.error ?? "Request failed"}${hint}` });
    }
    setBusy(null);
  }

  async function check() {
    setBusy("check");
    setOutcome(null);
    const res = await client.post<{ evaluation: { action: string; detail: string }; group: FailoverGroupView }>(
      `/failover/${group.id}/check`,
      {},
    );
    const tone =
      res.data?.evaluation.action === "switched"
        ? "green"
        : res.data?.evaluation.action === "skipped"
          ? "amber"
          : res.data?.evaluation.action === "error"
            ? "red"
            : "default";
    await report(
      res,
      { tone, title: "Check result", text: res.data?.evaluation.detail ?? "" },
      res.data?.group,
    );
  }

  async function switchTo(targetId?: string) {
    setBusy(targetId ?? "switch");
    setOutcome(null);
    const res = await client.post<{
      group: FailoverGroupView;
      switchedTo: FailoverTargetView;
      warnings: string[];
    }>(`/failover/${group.id}/switch`, targetId ? { targetId } : { createRecordIfMissing: createMissing });
    const warnings = res.data?.warnings.length ? ` ${res.data.warnings.join(" ")}` : "";
    await report(
      res,
      { tone: "green", title: "Switched", text: `Traffic now goes to ${res.data?.switchedTo.label ?? "the new host"}.${warnings}` },
      res.data?.group,
    );
  }

  async function patch(body: Record<string, unknown>) {
    const res = await client.patch<FailoverGroupView>(`/failover/${group.id}`, body);
    if (res.ok && res.data) onChanged(res.data);
    else setOutcome({ tone: "red", title: "Failed", text: res.error ?? "Could not update the group" });
  }

  async function saveUsage(target: FailoverTargetView, pct: number) {
    const res = await client.patch<FailoverGroupView>(`/failover/${group.id}/targets/${target.id}`, { usedPct: pct });
    if (res.ok && res.data) onChanged(res.data);
    else setOutcome({ tone: "red", title: "Failed", text: res.error ?? "Could not update the usage" });
  }

  async function remove() {
    if (!window.confirm(`Stop managing ${group.recordName}? The DNS record itself is left untouched.`)) return;
    setBusy("delete");
    const res = await client.delete<{ id: string }>(`/failover/${group.id}`);
    if (res.ok) onDeleted(group.id);
    else {
      setOutcome({ tone: "red", title: "Failed", text: res.error ?? "Could not delete the group" });
      setBusy(null);
    }
  }

  const connectionLost = connections !== null && storedConnection === null;
  const connectionDisabled = storedConnection !== null && !storedConnection.enabled;
  // an empty selection keeps the stored connection, so the other settings stay savable while a new one is chosen
  const connectionChanged = connectionId !== "" && connectionId !== group.connectionId;
  const settingsDirty =
    threshold !== group.thresholdPercent ||
    cooldown !== group.cooldownMinutes ||
    failureThreshold !== group.failureThreshold ||
    connectionChanged;

  async function saveSettings() {
    const body: Record<string, unknown> = { thresholdPercent: threshold, cooldownMinutes: cooldown, failureThreshold: failureThreshold };
    if (connectionChanged) body.connectionId = connectionId; // the API validates the new connection before the group is re-pointed
    await patch(body);
  }

  return (
    <Card>
      <div className="mb-3 flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0">
          <h3 className="text-lg font-semibold tracking-tight">{group.domain}</h3>
          <p className="font-mono text-xs text-zinc-500">
            {group.recordName} → CNAME {group.dnsRecord.content ?? "(no record)"} {group.proxied && group.dnsRecord.status === "managed" ? "· proxied" : ""}
          </p>
          <div className="mt-2 flex flex-wrap items-center gap-1.5">
            <DnsBadge status={group.dnsRecord.status} />
            {connectionLost && <Badge tone="red">Cloudflare connection removed</Badge>}
            {connectionDisabled && <Badge tone="amber">Cloudflare connection disabled</Badge>}
            {group.cooldown.active ? (
              <Badge tone="amber">cooldown {formatDuration(group.cooldown.remainingMs)} left</Badge>
            ) : group.lastSwitchedAt ? (
              <Badge tone="green">ready to switch</Badge>
            ) : (
              <Badge>no switch yet</Badge>
            )}
            {!group.enabled && <Badge tone="red">paused</Badge>}
          </div>
        </div>
        <div className="flex items-center gap-2">
          <span className="text-xs text-zinc-500">Auto-switch {group.enabled ? "on" : "off"}</span>
          <Toggle checked={group.enabled} onChange={(next) => void patch({ enabled: next })} label="Enable automatic switching" />
          <Button size="sm" variant="destructive" onClick={remove} disabled={busy !== null}>
            {busy === "delete" ? "…" : "Delete"}
          </Button>
        </div>
      </div>

      <div className="mb-4 rounded-lg border border-zinc-800 bg-zinc-950/50 p-3">
        <div className="mb-3 flex items-center justify-between gap-3">
          <span className="text-xs font-medium text-zinc-400">Failover settings</span>
          <Button size="sm" variant="outline" disabled={!settingsDirty || busy !== null} onClick={() => void saveSettings()}>
            Save
          </Button>
        </div>
        {connectionLost && (
          <Callout tone="red" className="mb-3">
            The Cloudflare connection this group used has been removed. Choose another Cloudflare connection and save;
            until then the watchdog can neither check this group nor switch its DNS record.
          </Callout>
        )}
        {connectionDisabled && (
          <Callout tone="amber" className="mb-3">
            The Cloudflare connection of this group is disabled. Enable it again on the Overview tab or choose another
            connection here.
          </Callout>
        )}
        <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-5">
          <div>
            <Label htmlFor={`threshold-${group.id}`} className="text-[11px]">
              Switch threshold (% of monthly quota)
            </Label>
            <Input
              id={`threshold-${group.id}`}
              type="number"
              min={50}
              max={99}
              value={threshold}
              onChange={(e) => setThreshold(Number(e.target.value))}
              className="py-1.5"
            />
          </div>
          <div>
            <Label htmlFor={`cooldown-${group.id}`} className="text-[11px]">
              Cooldown after a switch (minutes)
            </Label>
            <Input
              id={`cooldown-${group.id}`}
              type="number"
              min={1}
              max={1440}
              value={cooldown}
              onChange={(e) => setCooldown(Number(e.target.value))}
              className="py-1.5"
            />
          </div>
          <div>
            <Label htmlFor={`failures-${group.id}`} className="text-[11px]">
              Failed health checks before failover
            </Label>
            <Input
              id={`failures-${group.id}`}
              type="number"
              min={1}
              max={10}
              value={failureThreshold}
              onChange={(e) => setFailureThreshold(Number(e.target.value))}
              className="py-1.5"
            />
          </div>
          <div>
            <span className="mb-1.5 block text-[11px] font-medium text-zinc-400">Commercial-safe hosts only</span>
            <div className="flex items-center gap-2 py-1.5">
              <Toggle
                checked={group.commercialSafeOnly}
                onChange={(next) => void patch({ commercialSafeOnly: next })}
                label="Only switch to commercial-safe hosts"
              />
            </div>
            <p className="text-[11px] text-zinc-500">skips non-commercial free tiers</p>
          </div>
          <div>
            <Label htmlFor={`connection-${group.id}`} className="text-[11px]">
              Cloudflare connection
            </Label>
            <Select
              id={`connection-${group.id}`}
              value={connectionId}
              onChange={(e) => setConnectionId(e.target.value)}
              aria-invalid={connectionLost}
            >
              <option value="">{storedConnection ? "Select…" : "Select a new connection…"}</option>
              {cloudflare.map((c) => (
                <option key={c.id} value={c.id}>
                  {c.label}
                  {c.enabled ? "" : " (disabled)"}
                </option>
              ))}
            </Select>
          </div>
        </div>
      </div>

      <div className="overflow-x-auto">
        <table className="w-full min-w-[760px] text-left text-sm">
          <thead>
            <tr className="border-b border-zinc-800 text-xs text-zinc-500">
              <th className="pb-2 pr-3 font-medium">#</th>
              <th className="pb-2 pr-3 font-medium">Host</th>
              <th className="pb-2 pr-3 font-medium">Usage this month</th>
              <th className="pb-2 pr-3 font-medium">Health</th>
              <th className="pb-2 pr-3 font-medium">Status</th>
              <th className="pb-2 font-medium" />
            </tr>
          </thead>
          <tbody>
            {group.targets.map((target) => (
              <tr key={target.id} className="border-b border-zinc-800/60 last:border-0">
                <td className="py-3 pr-3 align-top text-zinc-500">{target.priority}</td>
                <td className="py-3 pr-3 align-top">
                  <div className="font-medium">{target.label}</div>
                  <div className="font-mono text-xs text-zinc-500">{target.cnameTarget}</div>
                  <div className="mt-1">
                    <TierBadge tier={target.tier} />
                  </div>
                </td>
                <td className="py-3 pr-3 align-top">
                  <UsageCell target={target} group={group} onSave={(pct) => saveUsage(target, pct)} />
                </td>
                <td className="py-3 pr-3 align-top">
                  <HealthBadge target={target} />
                  <div className="mt-1 text-xs text-zinc-500">{formatAgo(target.health.checkedAt)}</div>
                  {target.health.error && <div className="text-xs text-red-300">{target.health.error}</div>}
                </td>
                <td className="py-3 pr-3 align-top">
                  {target.isActive && <Badge tone="green">active host</Badge>}
                  {!target.enabled && <Badge tone="red">disabled</Badge>}
                  <div className={target.eligible || target.isActive ? "mt-1 text-xs text-zinc-500" : "mt-1 text-xs text-amber-300"}>
                    {target.isActive
                      ? "receives the traffic"
                      : target.eligible
                        ? "eligible fallback"
                        : target.ineligibleReason ?? "not eligible"}
                  </div>
                </td>
                <td className="py-3 text-right align-top">
                  <Button size="sm" variant="outline" onClick={() => switchTo(target.id)} disabled={busy !== null || target.isActive}>
                    {busy === target.id ? "…" : "Switch here"}
                  </Button>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>

      <div className="mt-4 flex flex-wrap items-center gap-2 border-t border-zinc-800/60 pt-4">
        <Button size="sm" onClick={check} disabled={busy !== null}>
          {busy === "check" ? "Checking…" : "Check now"}
        </Button>
        <Button size="sm" variant="outline" onClick={() => switchTo()} disabled={busy !== null}>
          {busy === "switch" ? "Switching…" : "Switch to next healthy host"}
        </Button>
        <label className="flex items-center gap-1.5 text-xs text-zinc-400">
          <input type="checkbox" checked={createMissing} onChange={(e) => setCreateMissing(e.target.checked)} />
          create the DNS record if missing
        </label>
        <span className="ml-auto text-xs text-zinc-500">
          {group.lastSwitchedAt
            ? `Last switch ${formatAgo(group.lastSwitchedAt)}${group.lastSwitchReason ? ` · ${group.lastSwitchReason}` : ""}`
            : "The watchdog checks this group every 15 minutes"}
          {active ? ` · active: ${active.label}` : ""}
        </span>
      </div>

      {outcome && (
        <div className="mt-3">
          <Callout tone={outcome.tone} title={outcome.title}>
            {outcome.text}
          </Callout>
        </div>
      )}
    </Card>
  );
}

type DraftTarget = {
  providerId: FailoverProviderId;
  priority: number;
  cnameTarget: string;
  connectionId: string;
  quotaGb: string;
  usedPct: string;
};

function emptyTarget(providerId: FailoverProviderId, priority: number): DraftTarget {
  return { providerId, priority, cnameTarget: "", connectionId: "", quotaGb: providerId === "cloudflare_pages" ? "" : "100", usedPct: "" };
}

function CreateGroupDialog({
  connections,
  onClose,
  onCreated,
}: {
  connections: ProviderConnectionView[];
  onClose: () => void;
  onCreated: (group: FailoverGroupView) => void;
}) {
  const { client } = useSession();
  const cloudflare = connections.filter((c) => c.providerId === "cloudflare_pages");
  const [domain, setDomain] = useState("");
  const [zoneId, setZoneId] = useState("");
  const [recordName, setRecordName] = useState("");
  const [connectionId, setConnectionId] = useState(cloudflare[0]?.id ?? "");
  const [thresholdPercent, setThresholdPercent] = useState(85);
  const [commercialSafeOnly, setCommercialSafeOnly] = useState(true);
  const [cooldownMinutes, setCooldownMinutes] = useState(30);
  const [failureThreshold, setFailureThreshold] = useState(2);
  const [targets, setTargets] = useState<DraftTarget[]>([
    emptyTarget("cloudflare_pages", 1),
    emptyTarget("netlify", 2),
    emptyTarget("vercel", 3),
  ]);
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);

  function update(index: number, patch: Partial<DraftTarget>) {
    setTargets((list) => list.map((t, i) => (i === index ? { ...t, ...patch } : t)));
  }

  async function save() {
    setError(null);
    if (!domain.trim() || !zoneId.trim() || !recordName.trim()) {
      setError("Domain, zone ID and record name are required.");
      return;
    }
    if (!connectionId) {
      setError("Choose the Cloudflare connection that manages the zone.");
      return;
    }
    const filled = targets.filter((t) => t.cnameTarget.trim());
    if (filled.length < 2) {
      setError("Add at least two hosting targets (CNAME targets).");
      return;
    }
    setSaving(true);
    const res = await client.post<FailoverGroupView>("/failover", {
      domain: domain.trim(),
      zoneId: zoneId.trim(),
      recordName: recordName.trim(),
      connectionId,
      thresholdPercent,
      commercialSafeOnly,
      cooldownMinutes,
      failureThreshold,
      targets: filled.map((t) => ({
        providerId: t.providerId,
        priority: t.priority,
        cnameTarget: t.cnameTarget.trim(),
        connectionId: t.connectionId || undefined,
        monthlyQuotaBytes: t.quotaGb ? Math.round(Number(t.quotaGb) * GB) : undefined,
        usedPct: t.usedPct ? Number(t.usedPct) : undefined,
        enabled: true,
      })),
    });
    if (res.ok && res.data) onCreated(res.data);
    else {
      setError(res.error ?? "Could not create the group");
      setSaving(false);
    }
  }

  return (
    <div className="fixed inset-0 z-50 flex items-start justify-center overflow-y-auto bg-black/70 p-4 sm:items-center">
      <div className="w-full max-w-3xl rounded-xl border border-zinc-800 bg-zinc-900 p-5 sm:p-6">
        <div className="mb-4 flex items-start justify-between gap-3">
          <div>
            <h2 className="text-base font-semibold tracking-tight">Create a failover group</h2>
            <p className="text-xs text-zinc-500">
              One proxied CNAME record, several hosts behind it. When the active host reaches the threshold or
              fails its health checks, the watchdog repoints the record to the next healthy host.
            </p>
          </div>
          <Button variant="ghost" size="sm" onClick={onClose}>
            Close
          </Button>
        </div>

        <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
          <div>
            <Label htmlFor="fg-domain">Domain</Label>
            <Input id="fg-domain" value={domain} onChange={(e) => setDomain(e.target.value)} placeholder="www.example.com" />
          </div>
          <div>
            <Label htmlFor="fg-zone">Cloudflare zone ID</Label>
            <Input id="fg-zone" value={zoneId} onChange={(e) => setZoneId(e.target.value)} placeholder="32 hex characters" />
          </div>
          <div>
            <Label htmlFor="fg-connection">Cloudflare connection</Label>
            <Select id="fg-connection" value={connectionId} onChange={(e) => setConnectionId(e.target.value)}>
              <option value="">Select…</option>
              {cloudflare.map((c) => (
                <option key={c.id} value={c.id}>
                  {c.label}
                </option>
              ))}
            </Select>
          </div>
          <div>
            <Label htmlFor="fg-record">DNS record to manage</Label>
            <Input id="fg-record" value={recordName} onChange={(e) => setRecordName(e.target.value)} placeholder="www.example.com" />
          </div>
          <div>
            <Label htmlFor="fg-threshold">Switch threshold (%)</Label>
            <Input id="fg-threshold" type="number" min={50} max={99} value={thresholdPercent} onChange={(e) => setThresholdPercent(Number(e.target.value))} />
          </div>
          <div>
            <Label htmlFor="fg-cooldown">Cooldown (minutes)</Label>
            <Input id="fg-cooldown" type="number" min={1} max={1440} value={cooldownMinutes} onChange={(e) => setCooldownMinutes(Number(e.target.value))} />
          </div>
          <div>
            <Label htmlFor="fg-failures">Failed checks before failover</Label>
            <Input id="fg-failures" type="number" min={1} max={10} value={failureThreshold} onChange={(e) => setFailureThreshold(Number(e.target.value))} />
          </div>
          <div className="sm:col-span-2">
            <span className="mb-1.5 block text-xs font-medium text-zinc-400">Commercial-safe hosts only</span>
            <div className="flex items-center gap-2 py-2">
              <Toggle checked={commercialSafeOnly} onChange={setCommercialSafeOnly} label="Only switch to commercial-safe hosts" />
              <span className="text-xs text-zinc-500">never route traffic to a free tier that forbids commercial use (e.g. Vercel Hobby)</span>
            </div>
          </div>
        </div>

        <div className="mt-4">
          <span className="mb-1.5 block text-xs font-medium text-zinc-400">Hosting targets, in priority order</span>
          <div className="space-y-2">
            {targets.map((t, index) => (
              <div key={index} className="grid grid-cols-2 gap-2 rounded-lg border border-zinc-800 bg-zinc-950/60 p-2 sm:grid-cols-12 sm:items-end">
                <div className="col-span-2 sm:col-span-3">
                  <Label className="text-[11px]">Provider</Label>
                  <Select value={t.providerId} onChange={(e) => update(index, { providerId: e.target.value as FailoverProviderId, connectionId: "", quotaGb: e.target.value === "cloudflare_pages" ? "" : t.quotaGb || "100" })}>
                    {HOSTING.map((p) => (
                      <option key={p.id} value={p.id}>
                        {p.label}
                        {p.tier === "non_commercial" ? " (non-commercial)" : ""}
                      </option>
                    ))}
                  </Select>
                </div>
                <div className="sm:col-span-3">
                  <Label className="text-[11px]">CNAME target</Label>
                  <Input
                    value={t.cnameTarget}
                    onChange={(e) => update(index, { cnameTarget: e.target.value })}
                    placeholder={t.providerId === "cloudflare_pages" ? "my-site.pages.dev" : t.providerId === "netlify" ? "my-site.netlify.app" : "cname.vercel-dns.com"}
                  />
                </div>
                <div>
                  <Label className="text-[11px]">Priority</Label>
                  <Input type="number" min={1} max={50} value={t.priority} onChange={(e) => update(index, { priority: Number(e.target.value) })} />
                </div>
                <div className="sm:col-span-2">
                  <Label className="text-[11px]">Connection (optional)</Label>
                  <Select value={t.connectionId} onChange={(e) => update(index, { connectionId: e.target.value })}>
                    <option value="">none</option>
                    {connections
                      .filter((c) => c.providerId === t.providerId)
                      .map((c) => (
                        <option key={c.id} value={c.id}>
                          {c.label}
                        </option>
                      ))}
                  </Select>
                </div>
                <div>
                  <Label className="text-[11px]">Quota (GB)</Label>
                  <Input type="number" min={0} value={t.quotaGb} onChange={(e) => update(index, { quotaGb: e.target.value })} placeholder={t.providerId === "cloudflare_pages" ? "unmetered" : "100"} />
                </div>
                <div className="flex items-end gap-1">
                  <div className="flex-1">
                    <Label className="text-[11px]">Used %</Label>
                    <Input type="number" min={0} value={t.usedPct} onChange={(e) => update(index, { usedPct: e.target.value })} placeholder="0" />
                  </div>
                  <Button size="sm" variant="ghost" onClick={() => setTargets((list) => list.filter((_, i) => i !== index))} aria-label={`Remove target ${index + 1}`}>
                    Remove
                  </Button>
                </div>
              </div>
            ))}
          </div>
          <Button
            size="sm"
            variant="outline"
            className="mt-2"
            onClick={() => setTargets((list) => [...list, emptyTarget("cloudflare_pages", list.length + 1)])}
          >
            Add target
          </Button>
        </div>

        {error && <Callout tone="red" className="mt-3">{error}</Callout>}
        <p className="mt-3 text-xs text-zinc-600">
          Leave the CNAME target empty to skip a row. Without a connection the usage is tracked manually; Cloudflare
          Pages targets use the group’s connection to read the monthly build count.
        </p>
        <div className="mt-4 flex justify-end gap-2">
          <Button variant="outline" onClick={onClose}>
            Cancel
          </Button>
          <Button onClick={save} disabled={saving}>
            {saving ? "Creating…" : "Create group"}
          </Button>
        </div>
      </div>
    </div>
  );
}

export function FailoverPanel() {
  const { client } = useSession();
  const [groups, setGroups] = useState<FailoverGroupView[]>([]);
  const [connections, setConnections] = useState<ProviderConnectionView[] | null>(null);
  const [loaded, setLoaded] = useState(false);
  const [creating, setCreating] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function refresh() {
    const res = await client.get<{ groups: FailoverGroupView[] }>("/failover");
    if (res.ok && res.data) setGroups(res.data.groups);
    else setError(res.error ?? "Could not load the failover groups");
    setLoaded(true);
  }

  useEffect(() => {
    void refresh();
    client.get<{ connections: ProviderConnectionView[] }>("/connections").then((res) => {
      if (res.ok && res.data) setConnections(res.data.connections);
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [client]);

  function replace(group: FailoverGroupView) {
    setGroups((list) => list.map((g) => (g.id === group.id ? group : g)));
  }

  return (
    <div className="space-y-6">
      <Card>
        <div className="mb-3 flex flex-wrap items-center justify-between gap-3">
          <div>
            <h2 className="text-base font-semibold tracking-tight">DNS failover groups</h2>
            <p className="max-w-2xl text-sm text-zinc-400">
              Each group fronts several free hosts with one proxied Cloudflare CNAME. The watchdog polls usage and
              health every 15 minutes and repoints the record when the active host crosses its threshold or goes down.
            </p>
          </div>
          <div className="flex gap-2">
            <Button variant="outline" onClick={() => void refresh()}>
              Refresh
            </Button>
            <Button onClick={() => setCreating(true)}>Create group</Button>
          </div>
        </div>
        {error && <Callout tone="red">{error}</Callout>}
        {!loaded ? (
          <p className="text-sm text-zinc-500">Loading failover groups…</p>
        ) : groups.length === 0 ? (
          <div className="rounded-lg border border-dashed border-zinc-800 p-6 text-center text-sm text-zinc-500">
            No failover group yet. Create one to put Cloudflare Pages, Netlify and Vercel behind a single domain
            that switches automatically.
            <div className="mt-3">
              <Button variant="outline" onClick={() => setCreating(true)}>
                Create your first group
              </Button>
            </div>
          </div>
        ) : (
          <div className="space-y-4">
            {groups.map((group) => (
              <GroupCard
                key={group.id}
                group={group}
                connections={connections}
                onChanged={replace}
                onDeleted={(id) => setGroups((list) => list.filter((g) => g.id !== id))}
              />
            ))}
          </div>
        )}
      </Card>

      <p className="text-xs text-zinc-600">
        Usage sources: Cloudflare Pages reads the monthly build count from the Pages API (500 free builds);
        Netlify and Vercel expose no bandwidth endpoint, so their usage is the percentage you track here plus a
        health probe. Quota defaults: 100 GB per month for Netlify and Vercel.
      </p>

      {creating && (
        <CreateGroupDialog
          connections={connections ?? []}
          onClose={() => setCreating(false)}
          onCreated={(group) => {
            setGroups((list) => [group, ...list]);
            setCreating(false);
          }}
        />
      )}
    </div>
  );
}
