import { analyzeSite, type ScanResult } from "@ftd/shared";
import { collectLocalFacts, isDirectory, isHttpTarget, type LocalFacts } from "../lib/local-facts.js";
import { color, printReport } from "../lib/report.js";

/**
 * `ftd scan <url-or-local-dir>`: runs the same checks as the dashboard's
 * scanner, either against a live URL (fetched like the API does) or against a
 * local project folder (files read directly - no GitHub needed).
 */

export const SCAN_TIMEOUT_MS = 10_000;

export async function scanLiveUrl(url: string): Promise<{ html: string; headers: Record<string, string> }> {
  const res = await fetch(url, {
    redirect: "follow",
    signal: AbortSignal.timeout(SCAN_TIMEOUT_MS),
    headers: { "user-agent": "FTD-CLI/1.0" },
  });
  if (!res.ok) {
    throw new Error(`fetching ${url} failed with HTTP ${res.status}`);
  }
  return { html: await res.text(), headers: Object.fromEntries(res.headers.entries()) };
}

/** Local-directory scan: files in, checklist out (no network). */
export function scanLocalDir(projectDir: string): { result: ScanResult; facts: LocalFacts } {
  const facts = collectLocalFacts(projectDir);
  const result = analyzeSite(
    {
      html: undefined,
      repo: { nextConfig: facts.nextConfig, workflows: facts.workflows, storageRefs: facts.storageRefs },
    },
    new Date().toISOString(),
  );
  result.repo = projectDir;
  return { result, facts };
}

/** Live-URL scan: page in, checklist out. */
export async function scanUrl(url: string): Promise<ScanResult> {
  const page = await scanLiveUrl(url);
  const result = analyzeSite({ url, html: page.html, headers: page.headers }, new Date().toISOString());
  result.url = url;
  return result;
}

export async function runScan(target: string): Promise<{ result: ScanResult; facts?: LocalFacts }> {
  if (isHttpTarget(target)) {
    return { result: await scanUrl(target) };
  }
  if (!isDirectory(target)) {
    throw new Error(`${target} is neither an http(s) URL nor a local directory`);
  }
  return scanLocalDir(target);
}

export async function handleScan(target: string): Promise<number> {
  try {
    const { result } = await runScan(target);
    const problems = printReport(result, target);
    return problems > 0 ? 1 : 0;
  } catch (err) {
    console.error(color.red(`scan failed: ${err instanceof Error ? err.message : String(err)}`));
    return 2;
  }
}
