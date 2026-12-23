import { useCallback, useEffect, useState } from "react";
import type { ScanHistoryView, ScanItemView, ScanResultView } from "@ftd/shared";
import { formatAgo } from "../lib/utils";
import { useSession } from "../lib/session";
import { Badge, Button, Callout, Card, Input, Label } from "./ui";

/**
 * Site Scanner: checks a live URL and/or a GitHub repo against the free-tier
 * traps, shows the actionable checklist with copyable fixes and the recent
 * scan history. The scanner engine lives in @ftd/shared; the API persists
 * every scan in site_scans.
 */

const SEVERITY_TONE: Record<string, "green" | "red" | "amber" | "default"> = {
  ok: "green",
  critical: "red",
  warning: "amber",
};

function scoreTone(score: number): "green" | "amber" | "red" {
  return score >= 80 ? "green" : score >= 50 ? "amber" : "red";
}

function ScanItemCard({ item }: { item: ScanItemView }) {
  const [copied, setCopied] = useState(false);
  async function copyFix() {
    try {
      await navigator.clipboard.writeText(item.fixSnippet);
      setCopied(true);
      setTimeout(() => setCopied(false), 2000);
    } catch {
      setCopied(false);
    }
  }
  return (
    <div className="rounded-lg border border-zinc-800 bg-zinc-950/60 p-4">
      <div className="mb-1.5 flex flex-wrap items-center gap-2">
        <Badge tone={SEVERITY_TONE[item.severity] ?? "default"}>
          {item.severity === "ok" ? "pass" : item.severity}
        </Badge>
        <span className="text-sm font-medium">{item.title}</span>
        {item.autoFixable && <Badge tone="amber">auto-fixable: ftd fix</Badge>}
      </div>
      <p className="text-sm text-zinc-400">{item.finding}</p>
      {item.severity !== "ok" && item.fixSnippet && (
        <div className="mt-2">
          <div className="mb-1 flex items-center justify-between">
            <span className="text-xs font-medium text-zinc-500">Fix</span>
            <Button size="sm" variant="ghost" onClick={copyFix}>
              {copied ? "Copied!" : "Copy fix"}
            </Button>
          </div>
          <pre className="overflow-x-auto rounded-md border border-zinc-800 bg-zinc-950 p-3 text-[11px] leading-snug text-zinc-400">
            {item.fixSnippet}
          </pre>
        </div>
      )}
    </div>
  );
}

export function ScannerPanel() {
  const { client } = useSession();
  const [url, setUrl] = useState("");
  const [repo, setRepo] = useState("");
  const [githubToken, setGithubToken] = useState("");
  const [result, setResult] = useState<ScanResultView | null>(null);
  const [history, setHistory] = useState<ScanHistoryView[]>([]);
  const [scanning, setScanning] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const refreshHistory = useCallback(async () => {
    const res = await client.get<{ scans: ScanHistoryView[] }>("/scanner/history");
    if (res.ok && res.data) setHistory(res.data.scans);
  }, [client]);

  useEffect(() => {
    void refreshHistory();
  }, [refreshHistory]);

  async function runScan(e: React.FormEvent) {
    e.preventDefault();
    if (!url.trim() && !repo.trim()) {
      setError("Enter a URL, a GitHub repo, or both.");
      return;
    }
    setScanning(true);
    setError(null);
    setResult(null);
    const payload: Record<string, string> = {};
    if (url.trim()) payload.url = url.trim();
    if (repo.trim()) payload.repo = repo.trim();
    if (githubToken.trim()) payload.githubToken = githubToken.trim();
    const res = await client.post<ScanResultView>("/scanner/scan", payload);
    if (res.ok && res.data) {
      setResult(res.data);
      await refreshHistory();
    } else {
      setError(res.error ?? "The scan failed");
    }
    setScanning(false);
  }

  function downloadScript() {
    if (!result?.supabaseToR2Script) return;
    const blob = new Blob([result.supabaseToR2Script], { type: "text/javascript" });
    const link = document.createElement("a");
    link.href = URL.createObjectURL(blob);
    link.download = "migrate-supabase-to-r2.mjs";
    link.click();
    URL.revokeObjectURL(link.href);
  }

  return (
    <div className="space-y-6">
      <Card>
        <h2 className="mb-1 text-base font-semibold tracking-tight">Scan a site or repo</h2>
        <p className="mb-4 max-w-3xl text-sm text-zinc-400">
          Finds the free-tier traps before they page you at the end of the month: the Vercel image-optimizer wall,
          Supabase Storage egress on hot-linked assets, missing edge caching, Vercel Hobby ToS risk, uncompressed
          media and repo deploy-workflow burnout. The GitHub token is used for the API call only, never stored.
        </p>
        <form onSubmit={runScan} className="grid gap-3 sm:grid-cols-3">
          <div>
            <Label htmlFor="scan-url">Live URL (optional)</Label>
            <Input id="scan-url" type="url" value={url} onChange={(e) => setUrl(e.target.value)} placeholder="https://your-site.dev" />
          </div>
          <div>
            <Label htmlFor="scan-repo">GitHub repo (optional)</Label>
            <Input id="scan-repo" value={repo} onChange={(e) => setRepo(e.target.value)} placeholder="owner/name" />
          </div>
          <div>
            <Label htmlFor="scan-token">GitHub token (optional, for private repos)</Label>
            <Input id="scan-token" type="password" value={githubToken} onChange={(e) => setGithubToken(e.target.value)} placeholder="ghp_…" />
          </div>
          <div className="sm:col-span-3">
            <Button type="submit" disabled={scanning}>
              {scanning ? "Scanning…" : "Run scan"}
            </Button>
          </div>
        </form>
        {error && (
          <Callout tone="red" className="mt-3">
            {error}
          </Callout>
        )}
      </Card>

      {result && (
        <Card>
          <div className="mb-4 flex flex-wrap items-center justify-between gap-3">
            <div className="flex items-center gap-3">
              <span className={`inline-flex size-12 items-center justify-center rounded-full text-lg font-semibold ${
                scoreTone(result.score) === "green" ? "bg-emerald-900/60 text-emerald-300" : scoreTone(result.score) === "amber" ? "bg-amber-900/60 text-amber-300" : "bg-red-900/60 text-red-300"
              }`}>
                {result.score}
              </span>
              <div>
                <div className="text-sm font-medium">Health score</div>
                <div className="text-xs text-zinc-500">
                  {result.url ? result.url : ""}
                  {result.url && result.repo ? " · " : ""}
                  {result.repo ? `repo ${result.repo}` : ""}
                </div>
              </div>
            </div>
            {result.supabaseToR2Script && (
              <Button size="sm" onClick={downloadScript}>
                Download Supabase-to-R2 script
              </Button>
            )}
          </div>
          <div className="space-y-3">
            {result.items.map((item) => (
              <ScanItemCard key={item.id} item={item} />
            ))}
          </div>
        </Card>
      )}

      <Card>
        <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
          <h2 className="text-base font-semibold tracking-tight">Recent scans</h2>
          <Button size="sm" variant="outline" onClick={() => void refreshHistory()}>
            Refresh
          </Button>
        </div>
        {history.length === 0 ? (
          <p className="py-6 text-center text-sm text-zinc-500">No scans yet.</p>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full min-w-[520px] text-left text-sm">
              <thead>
                <tr className="border-b border-zinc-800 text-xs text-zinc-500">
                  <th className="pb-2 pr-4 font-medium">Target</th>
                  <th className="pb-2 pr-4 font-medium">Score</th>
                  <th className="pb-2 pr-4 font-medium">Findings</th>
                  <th className="pb-2 pr-4 font-medium">Script</th>
                  <th className="pb-2 font-medium">When</th>
                </tr>
              </thead>
              <tbody>
                {history.map((scan) => (
                  <tr key={scan.id} className="border-b border-zinc-800/60 last:border-0">
                    <td className="py-2.5 pr-4 font-mono text-xs">{scan.url ?? scan.repo ?? "—"}</td>
                    <td className="py-2.5 pr-4">
                      <Badge tone={scoreTone(scan.score)}>{scan.score}</Badge>
                    </td>
                    <td className="py-2.5 pr-4 text-xs text-zinc-400">
                      {scan.criticalCount} critical · {scan.warningCount} warning
                    </td>
                    <td className="py-2.5 pr-4">{scan.hasR2Script ? <Badge tone="amber">R2 migration</Badge> : "—"}</td>
                    <td className="py-2.5 text-xs text-zinc-500">{formatAgo(scan.createdAt)}</td>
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
