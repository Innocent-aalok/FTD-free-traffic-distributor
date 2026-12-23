import { useCallback, useEffect, useState } from "react";
import type { EmailProviderView, ProviderConnectionView } from "@ftd/shared";
import { formatDateTime } from "../lib/utils";
import { useSession } from "../lib/session";
import { Badge, Button, Callout, Card, Input, Label, ProgressBar, Select, Toggle } from "./ui";

/**
 * Email Router: the daily fallback pool (Resend -> Brevo -> Mailjet). Sends go
 * to the first provider under its daily limit; a 429 or outage automatically
 * fails over to the next one. Includes a test-send form.
 */

const PROVIDER_LABELS: Record<string, string> = {
  resend: "Resend",
  brevo: "Brevo",
  mailjet: "Mailjet",
};

type SendResult = { provider: string; messageId: string; attempts: number };

export function EmailPanel() {
  const { client } = useSession();
  const [providers, setProviders] = useState<EmailProviderView[]>([]);
  const [connections, setConnections] = useState<ProviderConnectionView[]>([]);
  const [addConnectionId, setAddConnectionId] = useState("");
  const [test, setTest] = useState({ from: "", to: "", subject: "FTD test email", html: "<p>It works! Sent through the FTD email pool.</p>" });
  const [sending, setSending] = useState(false);
  const [sendResult, setSendResult] = useState<SendResult | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const refresh = useCallback(async () => {
    const res = await client.get<{ providers: EmailProviderView[] }>("/email/providers");
    if (res.ok && res.data) setProviders(res.data.providers);
    const conns = await client.get<{ connections: ProviderConnectionView[] }>("/connections");
    if (conns.ok && conns.data) setConnections(conns.data.connections.filter((c) => c.category === "email"));
  }, [client]);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  async function addProvider() {
    if (!addConnectionId) return;
    setBusy(true);
    const res = await client.post("/email/providers", { connectionId: addConnectionId });
    if (res.ok) {
      setAddConnectionId("");
      await refresh();
    } else {
      setError(res.error ?? "Failed to add the provider");
    }
    setBusy(false);
  }

  async function patch(provider: EmailProviderView, body: Record<string, unknown>) {
    await client.patch(`/email/providers/${provider.id}`, body);
    await refresh();
  }

  async function remove(provider: EmailProviderView) {
    await client.delete(`/email/providers/${provider.id}`);
    await refresh();
  }

  async function sendTest(e: React.FormEvent) {
    e.preventDefault();
    setSending(true);
    setError(null);
    setSendResult(null);
    const res = await client.post<SendResult>("/v1/email/send", test);
    if (res.ok && res.data) {
      setSendResult(res.data);
    } else {
      setError(res.error ?? "The email could not be sent");
    }
    setSending(false);
    await refresh();
  }

  const enabled = providers.filter((p) => p.enabled);
  const sentToday = enabled.reduce((acc, p) => acc + p.sentToday, 0);
  const dailyLimit = enabled.reduce((acc, p) => acc + p.dailyLimit, 0);
  const poolPct = dailyLimit > 0 ? Math.round((sentToday / dailyLimit) * 100) : null;

  return (
    <div className="space-y-6">
      <Card>
        <div className="mb-1 flex flex-wrap items-center justify-between gap-2">
          <h2 className="text-base font-semibold tracking-tight">Email Pool</h2>
          <Badge tone="green">failover on 429 / outage</Badge>
        </div>
        <p className="mb-4 max-w-3xl text-sm text-zinc-400">
          Combine the free daily quotas of several transactional email providers. Each send uses the highest-priority
          provider with quota left; rate limits and outages fail over automatically and are written to the audit log.
        </p>
        {providers.length > 0 ? (
          <div>
            <div className="mb-1 flex items-center justify-between text-sm">
              <span className="font-medium">Combined daily capacity</span>
              <span className="text-zinc-400">
                {sentToday} / {dailyLimit} emails sent today
              </span>
            </div>
            <ProgressBar value={poolPct} />
            <p className="mt-2 text-xs text-zinc-500">Counters reset at UTC midnight · last reset per provider shown on its card</p>
          </div>
        ) : (
          <p className="py-4 text-center text-sm text-zinc-500">
            {connections.length === 0
              ? "Connect an email provider (Resend, Brevo or Mailjet) on the Overview tab first."
              : "The pool is empty. Add a provider below."}
          </p>
        )}
      </Card>

      {providers.length > 0 && (
        <div className="grid gap-4 md:grid-cols-2 xl:grid-cols-3">
          {providers.map((provider) => {
            const pct = Math.round((provider.sentToday / provider.dailyLimit) * 100);
            return (
              <Card key={provider.id} className={provider.enabled ? "" : "opacity-60"}>
                <div className="mb-3 flex items-center justify-between gap-2">
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="text-sm font-medium">{PROVIDER_LABELS[provider.providerId]}</span>
                    <Badge>#{provider.priority}</Badge>
                    {!provider.enabled && <Badge tone="amber">disabled</Badge>}
                    {provider.sentToday >= provider.dailyLimit && <Badge tone="red">quota reached</Badge>}
                  </div>
                  <Toggle checked={provider.enabled} onChange={() => patch(provider, { enabled: !provider.enabled })} label="Enable provider" />
                </div>
                <div className="mb-1 flex items-center justify-between text-xs text-zinc-400">
                  <span>Today</span>
                  <span>
                    {provider.sentToday} / {provider.dailyLimit} emails
                  </span>
                </div>
                <ProgressBar value={pct} />
                <div className="mt-3 grid grid-cols-2 gap-2">
                  <div>
                    <Label htmlFor={`priority-${provider.id}`}>Priority</Label>
                    <Input
                      id={`priority-${provider.id}`}
                      type="number"
                      min={1}
                      value={provider.priority}
                      onChange={(e) => patch(provider, { priority: Number(e.target.value) })}
                    />
                  </div>
                  <div>
                    <Label htmlFor={`limit-${provider.id}`}>Daily limit</Label>
                    <Input
                      id={`limit-${provider.id}`}
                      type="number"
                      min={1}
                      value={provider.dailyLimit}
                      onChange={(e) => patch(provider, { dailyLimit: Number(e.target.value) })}
                    />
                  </div>
                </div>
                <p className="mt-2 text-xs text-zinc-500">Last reset: {formatDateTime(`${provider.lastResetDate}T00:00:00Z`)}</p>
                <div className="mt-3 flex justify-end">
                  <Button size="sm" variant="destructive" onClick={() => remove(provider)}>
                    Remove
                  </Button>
                </div>
              </Card>
            );
          })}
        </div>
      )}

      {connections.length > 0 && (
        <Card>
          <div className="flex flex-wrap items-end gap-3">
            <div className="min-w-[220px] flex-1">
              <Label htmlFor="email-add">Add an email provider to the pool</Label>
              <Select id="email-add" value={addConnectionId} onChange={(e) => setAddConnectionId(e.target.value)}>
                <option value="">Select an email connection…</option>
                {connections.map((c) => (
                  <option key={c.id} value={c.id}>
                    {c.label} ({c.providerId})
                  </option>
                ))}
              </Select>
            </div>
            <Button onClick={addProvider} disabled={busy || !addConnectionId}>
              Add to pool
            </Button>
          </div>
          <p className="mt-2 text-xs text-zinc-500">Daily limits default to the free tier: Resend 100/day, Brevo 300/day, Mailjet 200/day.</p>
        </Card>
      )}

      <Card>
        <h2 className="mb-1 text-base font-semibold tracking-tight">Send test email</h2>
        <p className="mb-4 text-sm text-zinc-400">
          Uses the runtime endpoint with the admin key (apps use their scoped <code>ftd_app_</code> key). The response
          shows which provider handled it and how many attempts it took.
        </p>
        <form onSubmit={sendTest} className="grid gap-3 sm:grid-cols-3">
          <div>
            <Label htmlFor="test-from">From</Label>
            <Input id="test-from" type="email" required value={test.from} onChange={(e) => setTest((t) => ({ ...t, from: e.target.value }))} placeholder="noreply@yourdomain.dev" />
          </div>
          <div>
            <Label htmlFor="test-to">To</Label>
            <Input id="test-to" type="email" required value={test.to} onChange={(e) => setTest((t) => ({ ...t, to: e.target.value }))} placeholder="you@example.com" />
          </div>
          <div>
            <Label htmlFor="test-subject">Subject</Label>
            <Input id="test-subject" required value={test.subject} onChange={(e) => setTest((t) => ({ ...t, subject: e.target.value }))} />
          </div>
          <div className="sm:col-span-3">
            <Button type="submit" disabled={sending}>
              {sending ? "Sending…" : "Send test email"}
            </Button>
          </div>
        </form>
        {sendResult && (
          <Callout tone="green" className="mt-3">
            Delivered via <strong>{sendResult.provider}</strong> after {sendResult.attempts} attempt(s) · message id{" "}
            <code className="break-all">{sendResult.messageId}</code>
          </Callout>
        )}
        {error && (
          <Callout tone="red" className="mt-3">
            {error}
          </Callout>
        )}
      </Card>
    </div>
  );
}
