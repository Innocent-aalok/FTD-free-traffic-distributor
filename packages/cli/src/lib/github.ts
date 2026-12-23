import { Octokit } from "octokit";

/**
 * GitHub Auto-PR mode for `ftd fix --github owner/repo`.
 *
 * Flow (GitHub REST via octokit): read the base branch head, create the
 * `ftd/zero-cost-fixes` branch, commit every fix file with
 * createOrUpdateFileContents (base64), then open the pull request.
 */

export const FIX_BRANCH = "ftd/zero-cost-fixes";

export interface FixFile {
  path: string;
  content: string;
}

export interface PullRequestResult {
  branch: string;
  prUrl: string;
  prNumber: number;
  files: string[];
}

export function createOctokit(token: string, fetchImpl?: typeof fetch): Octokit {
  // a custom fetch keeps tests fully offline (octokit accepts it via request.fetch)
  return fetchImpl
    ? new Octokit({ auth: token, request: { fetch: fetchImpl } })
    : new Octokit({ auth: token });
}

/** Creates the branch (or reuses an existing one from an earlier run). */
export async function ensureFixBranch(octokit: Octokit, owner: string, repo: string, baseBranch: string): Promise<string> {
  const base = await octokit.rest.git.getRef({ owner, repo, ref: `heads/${baseBranch}` });
  const sha = base.data.object.sha;
  try {
    await octokit.rest.git.createRef({ owner, repo, ref: `refs/heads/${FIX_BRANCH}`, sha });
  } catch (err) {
    // 422 Unprocessable Entity = the branch already exists; reuse it
    if (!(err instanceof Error && "status" in err && (err as { status?: number }).status === 422)) {
      throw err;
    }
  }
  return FIX_BRANCH;
}

/** Commits the fix files and opens the pull request with a fix-by-fix explanation. */
export async function openZeroCostPullRequest(options: {
  octokit: Octokit;
  owner: string;
  repo: string;
  baseBranch?: string;
  files: FixFile[];
  prTitle?: string;
  prBody: string;
}): Promise<PullRequestResult> {
  const { octokit, owner, repo, files, prBody } = options;
  const baseBranch = options.baseBranch ?? "main";
  const branch = await ensureFixBranch(octokit, owner, repo, baseBranch);

  for (const file of files) {
    await octokit.rest.repos.createOrUpdateFileContents({
      owner,
      repo,
      path: file.path,
      message: `FTD: ${file.path} (zero-cost fixes)`,
      content: Buffer.from(file.content, "utf8").toString("base64"),
      branch,
    });
  }

  const pr = await octokit.rest.pulls.create({
    owner,
    repo,
    title: options.prTitle ?? "FTD: zero-cost fixes",
    head: branch,
    base: baseBranch,
    body: prBody,
  });
  return { branch, prUrl: pr.data.html_url, prNumber: pr.data.number, files: files.map((f) => f.path) };
}
