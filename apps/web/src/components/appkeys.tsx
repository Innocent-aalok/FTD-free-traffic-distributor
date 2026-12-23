import { useCallback, useEffect, useState } from "react";
import type { AppKeyScope, AppKeyView } from "@ftd/shared";
import { formatAgo } from "../lib/utils";
import { useSession } from "../lib/session";
import { Badge, Button, Callout, Card, Input, Label } from "./ui";

/**
 * SDK & App Keys: create/revoke scoped `ftd_app_...` keys for apps using
 * ftd-sdk. The plaintext key is copied exactly once at creation; afterwards
 * only the prefix is shown.
 */

const SCOPES: { id: AppKeyScope; label: string; description: string }[] = [
  { id: "storage:write", label: "storage:write", description: "Presign direct uploads to the storage pool and confirm them" },
  { id: "email:send", label: "email:send", description: "Send emails through the fallback pool" },
];

const SNIPPET = (hubUrl: string, apiKey: string) => `import { createFtdClient } from "ftd-sdk";

const ftd = createFtdClient({
  hubUrl: "${hubUrl}",
  apiKey: "${apiKey}",
});

// Direct upload - bytes go straight to the provider, never through the hub.
// Raster images are compressed to WebP in the browser first.
const upload = await ftd.upload(file, { folder: "site" });
console.log(upload.publicUrl, upload.compressionSavedPercent);

// Email through the fallback pool (Resend -> Brevo -> Mailjet).
await ftd.sendEmail({ from: "noreply@yourapp.dev", to: "user@example.com", subject: "Welcome!" });`;

export function AppKeysPanel() {
  const { client } = useSession();
  const [keys, setKeys] = useState<AppKeyView[]>([]);
  const [creating, setCreating] = useState(false);
  const [name, setName] = useState("");
  const [scopes, setScopes] = useState<AppKeyScope[]>(["storage:write", "email:send"]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [freshKey, setFreshKey] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);

  const refresh = useCallback(async () => {
    const res = await client.get<{ keys: AppKeyView[] }>("/app-keys");
    if (res.ok && res.data) setKeys(res.data.keys);
  }, [client]);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  async function create() {
    if (!name.trim() || scopes.length === 0) {
      setError("Give the key a name and pick at least one scope.");
      return;
    }
    setBusy(true);
    setError(null);
    const res = await client.post<{ key: string }>("/app-keys", { name: name.trim(), scopes });
    if (res.ok && res.data) {
      setFreshKey(res.data.key);
      setCreating(false);
      setName("");
      await refresh();
    } else {
      setError(res.error ?? "Failed to create the key");
    }
    setBusy(false);
  }

  async function revoke(key: AppKeyView) {
    await client.delete(`/app-keys/${key.id}`);
    await refresh();
  }

  const hubUrl = typeof window !== "undefined" ? window.location.origin : "https://your-hub.example.com";

  async function copyKey() {
    if (!freshKey) return;
    try {
      await navigator.clipboard.writeText(freshKey);
      setCopied(true);
    } catch {
      // clipboard unavailable (http): the key stays selectable in the box
      setCopied(false);
    }
  }

  return (
    <div className="space-y-6">
      <Card>
        <div className="mb-1 flex flex-wrap items-center justify-between gap-2">
          <h2 className="text-base font-semibold tracking-tight">App API keys</h2>
          <Button size="sm" onClick={() => setCreating(true)}>
            Create key
          </Button>
        </div>
        <p className="mb-4 max-w-3xl text-sm text-zinc-400">
          Apps talk to the hub with a scoped key - never your admin key. Each key only works on the runtime endpoints
          its scopes cover; admin routes reject it with 403. Keys are stored as SHA-256 hashes.
        </p>

        {keys.length === 0 ? (
          <p className="py-6 text-center text-sm text-zinc-500">No app keys yet. Create one for each app that uses ftd-sdk.</p>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full min-w-[560px] text-left text-sm">
              <thead>
                <tr className="border-b border-zinc-800 text-xs text-zinc-500">
                  <th className="pb-2 pr-4 font-medium">Name</th>
                  <th className="pb-2 pr-4 font-medium">Key</th>
                  <th className="pb-2 pr-4 font-medium">Scopes</th>
                  <th className="pb-2 pr-4 font-medium">Last used</th>
                  <th className="pb-2 pr-4 font-medium">Status</th>
                  <th className="pb-2 font-medium" />
                </tr>
              </thead>
              <tbody>
                {keys.map((key) => (
                  <tr key={key.id} className="border-b border-zinc-800/60 last:border-0">
                    <td className="py-3 pr-4 font-medium">{key.name}</td>
                    <td className="py-3 pr-4 font-mono text-xs text-zinc-400">{key.keyPrefix}…</td>
                    <td className="py-3 pr-4">
                      <div className="flex flex-wrap gap-1">
                        {key.scopes.map((scope) => (
                          <Badge key={scope}>{scope}</Badge>
                        ))}
                      </div>
                    </td>
                    <td className="py-3 pr-4 text-xs text-zinc-400">{formatAgo(key.lastUsedAt)}</td>
                    <td className="py-3 pr-4">
                      {key.revokedAt ? <Badge tone="red">revoked</Badge> : <Badge tone="green">active</Badge>}
                    </td>
                    <td className="py-3 text-right">
                      {!key.revokedAt && (
                        <Button size="sm" variant="destructive" onClick={() => revoke(key)}>
                          Revoke
                        </Button>
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </Card>

      {creating && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/70 p-4">
          <div className="w-full max-w-md rounded-xl border border-zinc-800 bg-zinc-900 p-6">
            <div className="mb-4 flex items-start justify-between">
              <h2 className="text-base font-semibold tracking-tight">Create an app key</h2>
              <Button variant="ghost" size="sm" onClick={() => setCreating(false)}>
                Close
              </Button>
            </div>
            <div className="space-y-3">
              <div>
                <Label htmlFor="appkey-name">Name</Label>
                <Input id="appkey-name" value={name} onChange={(e) => setName(e.target.value)} placeholder="mobile app" />
              </div>
              <div>
                <Label>Scopes</Label>
                <div className="divide-y divide-zinc-800/60 rounded-lg border border-zinc-800">
                  {SCOPES.map((scope) => (
                    <label key={scope.id} className="flex cursor-pointer items-start gap-3 px-3 py-2.5">
                      <input
                        type="checkbox"
                        className="mt-1 accent-zinc-100"
                        checked={scopes.includes(scope.id)}
                        onChange={(e) =>
                          setScopes((current) => (e.target.checked ? [...current, scope.id] : current.filter((s) => s !== scope.id)))
                        }
                      />
                      <div>
                        <div className="text-sm font-medium">{scope.label}</div>
                        <div className="text-xs text-zinc-500">{scope.description}</div>
                      </div>
                    </label>
                  ))}
                </div>
              </div>
              {error && <Callout tone="red">{error}</Callout>}
              <div className="flex justify-end gap-2">
                <Button variant="outline" onClick={() => setCreating(false)}>
                  Cancel
                </Button>
                <Button onClick={create} disabled={busy}>
                  {busy ? "Creating…" : "Create key"}
                </Button>
              </div>
            </div>
          </div>
        </div>
      )}

      {freshKey && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/70 p-4">
          <div className="w-full max-w-lg rounded-xl border border-zinc-800 bg-zinc-900 p-6">
            <h2 className="text-base font-semibold tracking-tight">Copy your key now</h2>
            <Callout tone="amber" className="my-3">
              This is the only time the full key is shown. It is stored as a SHA-256 hash and cannot be retrieved later.
            </Callout>
            <pre className="overflow-x-auto rounded-md border border-zinc-700 bg-zinc-950 p-3 font-mono text-xs break-all whitespace-normal text-zinc-300 select-all">
              {freshKey}
            </pre>
            <div className="mt-4 flex justify-end gap-2">
              <Button variant="outline" onClick={copyKey}>
                {copied ? "Copied!" : "Copy key"}
              </Button>
              <Button onClick={() => setFreshKey(null)}>Done</Button>
            </div>
          </div>
        </div>
      )}

      <Card>
        <h2 className="mb-1 text-base font-semibold tracking-tight">Using ftd-sdk</h2>
        <p className="mb-3 text-sm text-zinc-400">
          Install the SDK (<code>pnpm add ftd-sdk</code>) and paste a freshly created key. The snippet is pre-filled
          with this hub's URL.
        </p>
        <pre className="overflow-x-auto rounded-lg border border-zinc-800 bg-zinc-950 p-3 text-[11px] leading-snug text-zinc-400">
          {SNIPPET(hubUrl, keys[0] ? `${keys[0].keyPrefix}…` : "ftd_app_xxxxxxxxxx…")}
        </pre>
      </Card>
    </div>
  );
}
