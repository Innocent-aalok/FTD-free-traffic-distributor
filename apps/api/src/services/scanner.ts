import { analyzeSite, type ScanCheckInput, type ScanResult } from "@ftd/shared";
import type { Env } from "../db/index.js";
import { HttpError } from "../lib/auth.js";
import { nowIso } from "../lib/util.js";

/**
 * Site & repo scanner service.
 *
 * Fetches a live page (redirects followed, 10 s timeout) and, when a GitHub
 * repo is given, its `next.config.*` and `.github/workflows/` listing via the
 * GitHub REST API - then hands everything to the pure `analyzeSite` engine and
 * records the scan in `site_scans`. The GitHub API base can be overridden via
 * `FTD_SCANNER_GITHUB_URL` so tests and the verify script use a stand-in.
 */

export const SCAN_TIMEOUT_MS = 10_000;

type RepoFacts = NonNullable<ScanCheckInput["repo"]>;

async function fetchPage(url: string): Promise<{ html: string; headers: Record<string, string> }> {
  let res: Response;
  try {
    res = await fetch(url, {
      redirect: "follow",
      signal: AbortSignal.timeout(SCAN_TIMEOUT_MS),
      headers: { "user-agent": "FTD-Scanner/1.0 (+https://github.com/ftd)" },
    });
  } catch (err) {
    throw new HttpError(502, `could not fetch ${url}: ${err instanceof Error ? err.message : "network error"}`, "SCANNER_FETCH_FAILED");
  }
  if (!res.ok) {
    throw new HttpError(502, `fetching ${url} failed with HTTP ${res.status}`, "SCANNER_FETCH_FAILED");
  }
  const html = await res.text();
  return { html, headers: Object.fromEntries(res.headers.entries()) };
}

const NEXT_CONFIG_RE = /^next\.config\.(ts|mts|js|mjs)$/;

function decodeBase64(value: string): string {
  return new TextDecoder().decode(Uint8Array.from(atob(value), (c) => c.charCodeAt(0)));
}

interface GhContent {
  name: string;
  type: string;
  content?: string;
  encoding?: string;
}

async function fetchRepoFacts(env: Env, repo: string, githubToken?: string): Promise<RepoFacts> {
  const base = (env.FTD_SCANNER_GITHUB_URL ?? "https://api.github.com").replace(/\/$/, "");
  const headers: Record<string, string> = {
    accept: "application/vnd.github+json",
    "user-agent": "FTD-Scanner/1.0",
    "x-github-api-version": "2022-11-28",
  };
  if (githubToken) headers.authorization = `Bearer ${githubToken}`;

  async function gh(path: string): Promise<Response> {
    try {
      return await fetch(`${base}${path}`, { headers, signal: AbortSignal.timeout(SCAN_TIMEOUT_MS) });
    } catch (err) {
      throw new HttpError(502, `GitHub API request for ${path} failed: ${err instanceof Error ? err.message : "network error"}`, "GITHUB_API_FAILED");
    }
  }

  let nextConfig: string | null = null;
  const workflows: string[] = [];

  // root listing finds the next.config file whatever its extension is
  const root = await gh(`/repos/${repo}/contents/`);
  if (!root.ok) {
    throw new HttpError(502, `GitHub API returned HTTP ${root.status} for ${repo} (wrong token? private repo?)`, "GITHUB_API_FAILED");
  }
  const rootFiles = (await root.json()) as GhContent[];
  const configFile = rootFiles.find((f) => f.type === "file" && NEXT_CONFIG_RE.test(f.name));
  if (configFile) {
    const file = await gh(`/repos/${repo}/contents/${configFile.name}`);
    if (file.ok) {
      const data = (await file.json()) as GhContent;
      if (data.encoding === "base64" && data.content) {
        nextConfig = decodeBase64(data.content.replace(/\n/g, ""));
      }
    }
  }

  const wfDir = await gh(`/repos/${repo}/contents/.github/workflows`);
  if (wfDir.ok) {
    const files = (await wfDir.json()) as GhContent[];
    workflows.push(...files.filter((f) => f.type === "file" && /\.(yml|yaml)$/.test(f.name)).map((f) => f.name));
  }
  // 404 on the workflows dir simply means the repo has none
  return { nextConfig, workflows };
}

/** Runs the checks, persists the scan and returns the full result. */
export async function scanAndRecord(env: Env, input: { url?: string; repo?: string; githubToken?: string }): Promise<ScanResult> {
  let checkInput: ScanCheckInput = {};
  const scannedAt = nowIso();

  if (input.url) {
    const page = await fetchPage(input.url);
    checkInput = { ...checkInput, url: input.url, html: page.html, headers: page.headers };
  }
  if (input.repo) {
    const facts = await fetchRepoFacts(env, input.repo, input.githubToken);
    checkInput = { ...checkInput, repo: facts };
  }

  const result = analyzeSite(checkInput, scannedAt);
  result.repo = input.repo ?? null;

  const criticalCount = result.items.filter((i) => i.severity === "critical").length;
  await env.DB
    .prepare("INSERT INTO site_scans (url, repo, score, items, has_r2_script, created_at) VALUES (?, ?, ?, ?, ?, ?)")
    .bind(
      input.url ?? null,
      input.repo ?? null,
      result.score,
      JSON.stringify(result.items),
      result.supabaseToR2Script ? 1 : 0,
      scannedAt,
    )
    .run();
  await env.DB
    .prepare("INSERT INTO audit_log (action, detail, created_at) VALUES (?, ?, ?)")
    .bind(
      "scanner.scan",
      `scanned ${input.url ?? input.repo}: score ${result.score}/100, ${criticalCount} critical, ${result.items.filter((i) => i.severity === "warning").length} warning(s)`,
      scannedAt,
    )
    .run();
  return result;
}

export type ScanHistoryRow = {
  id: number;
  url: string | null;
  repo: string | null;
  score: number;
  items: string;
  has_r2_script: number;
  created_at: string;
};

export async function scanHistory(env: Env, limit = 20): Promise<Array<{ id: number; url: string | null; repo: string | null; score: number; criticalCount: number; warningCount: number; hasR2Script: boolean; createdAt: string }>> {
  const rows = await env.DB
    .prepare("SELECT id, url, repo, score, items, has_r2_script, created_at FROM site_scans ORDER BY id DESC LIMIT ?")
    .bind(limit)
    .all<ScanHistoryRow>();
  return (rows.results ?? []).map((row) => {
    let items: Array<{ severity: string }> = [];
    try {
      items = JSON.parse(row.items) as Array<{ severity: string }>;
    } catch {
      items = [];
    }
    return {
      id: row.id,
      url: row.url,
      repo: row.repo,
      score: row.score,
      criticalCount: items.filter((i) => i.severity === "critical").length,
      warningCount: items.filter((i) => i.severity === "warning").length,
      hasR2Script: row.has_r2_script === 1,
      createdAt: row.created_at,
    };
  });
}
