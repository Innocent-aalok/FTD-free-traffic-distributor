import { useCallback, useEffect, useState } from "react";
import type { ProviderConnectionView, StorageBucketView, StorageSummary } from "@ftd/shared";
import { formatBytes } from "../lib/utils";
import { useSession } from "../lib/session";
import { Badge, Button, Callout, Card, CardTitle, Input, Label, ProgressBar, Select, Toggle } from "./ui";

/**
 * Storage Hub: the multi-bucket pool. Files are uploaded DIRECTLY to the
 * provider via presigned URLs - FTD never touches the bytes (Zero Proxy Loop) -
 * so this tab only manages the registry, limits and tracked usage.
 */

const PROVIDER_LABELS: Record<string, string> = {
  cloudflare_r2: "Cloudflare R2",
  backblaze_b2: "Backblaze B2",
  cloudinary: "Cloudinary",
  supabase_storage: "Supabase Storage",
};

type DialogState =
  | { mode: "closed" }
  | { mode: "add" }
  | { mode: "edit"; bucket: StorageBucketView };

const emptyForm = {
  connectionId: "",
  label: "",
  priority: 1,
  publicBaseUrl: "",
  storageLimitGb: 10,
  egressLimitGb: 10,
  classALimit: 1000000,
  classBLimit: 10000000,
  thresholdPercent: 85,
  enabled: true,
  s3Region: "",
};

function Meter({ label, used, limit }: { label: string; used: number; limit: number | null }) {
  const pct = limit && limit > 0 ? Math.round((used / limit) * 100) : null;
  return (
    <div>
      <div className="mb-1 flex items-center justify-between text-xs text-zinc-400">
        <span>{label}</span>
        <span>
          {formatBytes(used)} {limit ? `/ ${formatBytes(limit)}` : "(no limit)"}
        </span>
      </div>
      <ProgressBar value={pct} />
    </div>
  );
}

export function StoragePanel() {
  const { client } = useSession();
  const [summary, setSummary] = useState<StorageSummary | null>(null);
  const [connections, setConnections] = useState<ProviderConnectionView[]>([]);
  const [dialog, setDialog] = useState<DialogState>({ mode: "closed" });
  const [form, setForm] = useState(emptyForm);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [corsCopied, setCorsCopied] = useState(false);

  async function copyText(text: string) {
    try {
      await navigator.clipboard.writeText(text);
      setCorsCopied(true);
      setTimeout(() => setCorsCopied(false), 2000);
    } catch {
      // clipboard unavailable (http): the JSON stays selectable in the box
      setCorsCopied(false);
    }
  }

  const refresh = useCallback(async () => {
    const res = await client.get<StorageSummary>("/storage/summary");
    if (res.ok && res.data) setSummary(res.data);
    const conns = await client.get<{ connections: ProviderConnectionView[] }>("/connections");
    if (conns.ok && conns.data) setConnections(conns.data.connections.filter((c) => c.category === "storage"));
  }, [client]);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  function openAdd() {
    setForm({
      ...emptyForm,
      connectionId: connections[0]?.id ?? "",
      // keep the pool order stable: new buckets go last
      priority: (summary?.buckets.reduce((max, b) => Math.max(max, b.priority), 0) ?? 0) + 1,
    });
    setError(null);
    setDialog({ mode: "add" });
  }

  function openEdit(bucket: StorageBucketView) {
    setForm({
      connectionId: bucket.connectionId,
      label: bucket.label ?? "",
      priority: bucket.priority,
      publicBaseUrl: bucket.publicBaseUrl ?? "",
      storageLimitGb: bucket.storageLimitBytes ? Math.round(bucket.storageLimitBytes / 1024 ** 3) : 0,
      egressLimitGb: bucket.egressLimitBytes ? Math.round(bucket.egressLimitBytes / 1024 ** 3) : 0,
      classALimit: bucket.classALimit ?? 0,
      classBLimit: bucket.classBLimit ?? 0,
      thresholdPercent: bucket.thresholdPercent,
      enabled: bucket.enabled,
      s3Region: bucket.s3Region ?? "",
    });
    setError(null);
    setDialog({ mode: "edit", bucket });
  }

  async function save() {
    if (!form.publicBaseUrl.trim()) {
      setError("A public base URL is required (the SDK returns it as the file's public URL).");
      return;
    }
    setBusy(true);
    setError(null);
    const payload = {
      connectionId: form.connectionId,
      label: form.label.trim() || undefined,
      priority: form.priority,
      publicBaseUrl: form.publicBaseUrl.trim(),
      storageLimitBytes: form.storageLimitGb > 0 ? Math.round(form.storageLimitGb * 1024 ** 3) : null,
      egressLimitBytes: form.egressLimitGb > 0 ? Math.round(form.egressLimitGb * 1024 ** 3) : null,
      classALimit: form.classALimit > 0 ? form.classALimit : null,
      classBLimit: form.classBLimit > 0 ? form.classBLimit : null,
      thresholdPercent: form.thresholdPercent,
      enabled: form.enabled,
      s3Region: form.s3Region.trim() || undefined,
    };
    const res =
      dialog.mode === "edit"
        ? await client.patch(`/storage/buckets/${dialog.bucket.id}`, payload)
        : await client.post("/storage/buckets", payload);
    if (res.ok) {
      setDialog({ mode: "closed" });
      await refresh();
    } else {
      setError(res.error ?? "Failed to save the bucket");
    }
    setBusy(false);
  }

  async function toggleEnabled(bucket: StorageBucketView) {
    await client.patch(`/storage/buckets/${bucket.id}`, { enabled: !bucket.enabled });
    await refresh();
  }

  async function remove(bucket: StorageBucketView) {
    await client.delete(`/storage/buckets/${bucket.id}`);
    await refresh();
  }

  const pool = summary?.pool;
  const poolStoragePct =
    pool && pool.storageLimitBytes !== null && pool.storageLimitBytes > 0
      ? Math.round((pool.storageUsedBytes / pool.storageLimitBytes) * 100)
      : null;
  const poolEgressPct =
    pool && pool.egressLimitBytes !== null && pool.egressLimitBytes > 0
      ? Math.round((pool.egressUsedBytes / pool.egressLimitBytes) * 100)
      : null;

  return (
    <div className="space-y-6">
      <Card>
        <div className="mb-1 flex flex-wrap items-center justify-between gap-2">
          <h2 className="text-base font-semibold tracking-tight">Storage Pool</h2>
          <div className="flex items-center gap-2">
            <Badge tone="green">zero egress on R2</Badge>
            <Button size="sm" onClick={openAdd} disabled={connections.length === 0}>
              Add bucket
            </Button>
          </div>
        </div>
        <p className="mb-4 max-w-3xl text-sm text-zinc-400">
          Files upload directly to the provider through short-lived presigned URLs - bytes never pass through FTD.
          The router picks the highest-priority bucket under its limits and switches to the next one when the
          threshold is reached.
        </p>

        {pool && pool.totalBuckets > 0 ? (
          <div className="space-y-4">
            <div>
              <div className="mb-1 flex items-center justify-between text-sm">
                <span className="font-medium">Combined storage</span>
                <span className="text-zinc-400">
                  {formatBytes(pool.storageUsedBytes)} / {pool.storageLimitBytes ? formatBytes(pool.storageLimitBytes) : "∞"} Used
                </span>
              </div>
              <ProgressBar value={poolStoragePct} />
            </div>
            <div>
              <div className="mb-1 flex items-center justify-between text-sm">
                <span className="font-medium">Combined egress</span>
                <span className="text-zinc-400">
                  {formatBytes(pool.egressUsedBytes)} {pool.egressLimitBytes ? `/ ${formatBytes(pool.egressLimitBytes)}` : "(no limit)"}
                </span>
              </div>
              <ProgressBar value={poolEgressPct} />
            </div>
            <p className="text-xs text-zinc-500">
              {pool.enabledBuckets} of {pool.totalBuckets} buckets enabled · Class A writes {pool.classAUsed}
              {pool.classALimit ? ` / ${pool.classALimit}` : ""} · Class B reads {pool.classBUsed}
              {pool.classBLimit ? ` / ${pool.classBLimit}` : ""}
            </p>
          </div>
        ) : (
          <p className="py-6 text-center text-sm text-zinc-500">
            {connections.length === 0
              ? "Connect a storage provider (Cloudflare R2, Backblaze B2, Cloudinary or Supabase Storage) on the Overview tab first."
              : "No buckets in the pool yet. Add one to start routing uploads."}
          </p>
        )}
      </Card>

      {summary && summary.buckets.length > 0 && (
        <div className="grid gap-4 md:grid-cols-2">
          {summary.buckets.map((bucket) => (
            <Card key={bucket.id} className={bucket.enabled ? "" : "opacity-60"}>
              <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
                <div>
                  <div className="flex items-center gap-2">
                    <span className="text-sm font-medium">{bucket.label ?? PROVIDER_LABELS[bucket.providerId]}</span>
                    <Badge>#{bucket.priority}</Badge>
                    {bucket.providerId === "cloudflare_r2" && <Badge tone="green">Zero-Egress</Badge>}
                    {!bucket.enabled && <Badge tone="amber">disabled</Badge>}
                  </div>
                  <div className="text-xs text-zinc-500">{PROVIDER_LABELS[bucket.providerId]}</div>
                </div>
                <div className="flex items-center gap-2">
                  <Toggle checked={bucket.enabled} onChange={() => toggleEnabled(bucket)} label="Enable bucket" />
                  <Button size="sm" variant="outline" onClick={() => openEdit(bucket)}>
                    Edit
                  </Button>
                  <Button size="sm" variant="destructive" onClick={() => remove(bucket)}>
                    Remove
                  </Button>
                </div>
              </div>
              <div className="space-y-2.5">
                <Meter label="Storage" used={bucket.storageUsedBytes} limit={bucket.storageLimitBytes} />
                <Meter label="Egress" used={bucket.egressUsedBytes} limit={bucket.egressLimitBytes} />
                <Meter label="Class A (writes)" used={bucket.classAUsed} limit={bucket.classALimit} />
                <Meter label="Class B (reads)" used={bucket.classBUsed} limit={bucket.classBLimit} />
              </div>
              <p className="mt-3 text-xs text-zinc-500">
                Switch threshold {bucket.thresholdPercent}%
                {bucket.publicBaseUrl ? ` · public: ${bucket.publicBaseUrl}` : ""}
                {bucket.s3Region ? ` · region: ${bucket.s3Region}` : ""}
              </p>
            </Card>
          ))}
        </div>
      )}

      {dialog.mode !== "closed" && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/70 p-4">
          <div className="max-h-[85vh] w-full max-w-lg overflow-y-auto rounded-xl border border-zinc-800 bg-zinc-900 p-6">
            <div className="mb-4 flex items-start justify-between">
              <h2 className="text-base font-semibold tracking-tight">
                {dialog.mode === "add" ? "Add a bucket to the pool" : "Edit bucket"}
              </h2>
              <Button variant="ghost" size="sm" onClick={() => setDialog({ mode: "closed" })}>
                Close
              </Button>
            </div>
            <div className="space-y-3">
              {dialog.mode === "add" && (
                <div>
                  <Label htmlFor="bucket-connection">Provider connection</Label>
                  <Select
                    id="bucket-connection"
                    value={form.connectionId}
                    onChange={(e) => setForm((f) => ({ ...f, connectionId: e.target.value }))}
                  >
                    <option value="">Select a storage connection…</option>
                    {connections.map((c) => (
                      <option key={c.id} value={c.id}>
                        {c.label} ({c.providerId})
                      </option>
                    ))}
                  </Select>
                </div>
              )}
              <div className="grid gap-3 sm:grid-cols-2">
                <div>
                  <Label htmlFor="bucket-label">Label (optional)</Label>
                  <Input id="bucket-label" value={form.label} onChange={(e) => setForm((f) => ({ ...f, label: e.target.value }))} placeholder="primary" />
                </div>
                <div>
                  <Label htmlFor="bucket-priority">Priority (1 = first)</Label>
                  <Input id="bucket-priority" type="number" min={1} value={form.priority} onChange={(e) => setForm((f) => ({ ...f, priority: Number(e.target.value) }))} />
                </div>
              </div>
              <div>
                <Label htmlFor="bucket-base">Public base URL</Label>
                <Input id="bucket-base" value={form.publicBaseUrl} onChange={(e) => setForm((f) => ({ ...f, publicBaseUrl: e.target.value }))} placeholder="https://cdn.example.com" />
              </div>
              <div className="grid gap-3 sm:grid-cols-2">
                <div>
                  <Label htmlFor="bucket-storage">Storage limit (GB/month, 0 = none)</Label>
                  <Input id="bucket-storage" type="number" min={0} value={form.storageLimitGb} onChange={(e) => setForm((f) => ({ ...f, storageLimitGb: Number(e.target.value) }))} />
                </div>
                <div>
                  <Label htmlFor="bucket-egress">Egress limit (GB/month, 0 = none)</Label>
                  <Input id="bucket-egress" type="number" min={0} value={form.egressLimitGb} onChange={(e) => setForm((f) => ({ ...f, egressLimitGb: Number(e.target.value) }))} />
                </div>
                <div>
                  <Label htmlFor="bucket-classa">Class A writes/month (0 = none)</Label>
                  <Input id="bucket-classa" type="number" min={0} value={form.classALimit} onChange={(e) => setForm((f) => ({ ...f, classALimit: Number(e.target.value) }))} />
                </div>
                <div>
                  <Label htmlFor="bucket-classb">Class B reads/month (0 = none)</Label>
                  <Input id="bucket-classb" type="number" min={0} value={form.classBLimit} onChange={(e) => setForm((f) => ({ ...f, classBLimit: Number(e.target.value) }))} />
                </div>
                <div>
                  <Label htmlFor="bucket-threshold">Switch threshold %</Label>
                  <Input id="bucket-threshold" type="number" min={1} max={100} value={form.thresholdPercent} onChange={(e) => setForm((f) => ({ ...f, thresholdPercent: Number(e.target.value) }))} />
                </div>
                <div>
                  <Label htmlFor="bucket-region">S3 region (Backblaze B2 only)</Label>
                  <Input id="bucket-region" value={form.s3Region} onChange={(e) => setForm((f) => ({ ...f, s3Region: e.target.value }))} placeholder="us-west-004" />
                </div>
              </div>
              <div className="flex items-center gap-2">
                <Toggle checked={form.enabled} onChange={(next) => setForm((f) => ({ ...f, enabled: next }))} label="Enabled" />
                <span className="text-sm text-zinc-400">Enabled (participates in routing)</span>
              </div>
              {error && <Callout tone="red">{error}</Callout>}
              <div className="flex justify-end gap-2 pt-1">
                <Button variant="outline" onClick={() => setDialog({ mode: "closed" })}>
                  Cancel
                </Button>
                <Button onClick={save} disabled={busy || (dialog.mode === "add" && !form.connectionId)}>
                  {busy ? "Saving…" : dialog.mode === "add" ? "Add bucket" : "Save changes"}
                </Button>
              </div>
            </div>
          </div>
        </div>
      )}

      <Card>
        <CardTitle>How routing works</CardTitle>
        <Callout className="mt-3">
          An upload goes to the first enabled bucket (by priority) that is under its threshold on storage, egress and
          Class A writes and still has room for the file. When Cloudflare R2 reaches the threshold, the next bucket
          (for example Backblaze B2 via the Bandwidth Alliance) takes over automatically.
        </Callout>
      </Card>

      <Card>
        <div className="mb-1 flex flex-wrap items-center justify-between gap-2">
          <CardTitle>Bucket CORS setup (required for browser uploads)</CardTitle>
          <Button size="sm" variant="outline" onClick={() => copyText(CORS_SNIPPET)}>
            {corsCopied ? "Copied!" : "Copy JSON"}
          </Button>
        </div>
        <p className="mb-3 text-sm text-zinc-400">
          @ftd/sdk PUTs bytes straight from the browser to R2/B2 (and POSTs to Cloudinary), so the bucket must allow
          your site's origin. Paste this rule into the bucket's CORS policy - R2: dashboard &rarr; R2 &rarr; bucket
          &rarr; Settings &rarr; CORS policy; B2: bucket Settings &rarr; CORS rules. Replace{" "}
          <code className="font-mono text-xs">https://your-site.example.com</code> with your origin.
        </p>
        <pre className="overflow-x-auto rounded-lg border border-zinc-800 bg-zinc-950 p-3 text-[11px] leading-snug text-zinc-400">
          {CORS_SNIPPET}
        </pre>
      </Card>
    </div>
  );
}

/** CORS rule for direct SigV4 PUT uploads from a browser (R2 / B2 S3-compatible). */
const CORS_SNIPPET = JSON.stringify(
  [
    {
      AllowedOrigins: ["https://your-site.example.com"],
      AllowedMethods: ["GET", "HEAD", "PUT"],
      AllowedHeaders: ["content-type", "content-length"],
      ExposeHeaders: ["etag"],
      MaxAgeSeconds: 3600,
    },
  ],
  null,
  2,
);
