import type { Octokit } from "@octokit/rest";
import { info } from "../util/log";
import { requireWriteTarget } from "../github/safety";

export type Change = { path: string; content: string };

export async function ensureBranch(octokit: Octokit, owner: string, repo: string, branch: string): Promise<string> {
  requireWriteTarget(owner, repo);
  try {
    const ref = await octokit.git.getRef({ owner, repo, ref: `heads/${branch}` });
    return ref.data.object.sha;
  } catch (error: any) {
    if ((error?.status ?? error?.response?.status) !== 404) throw error;
    if (process.env.DRY_RUN === "true") throw new Error("write-blocked: dry run cannot create a storage branch");
    const { data: main } = await octokit.repos.get({ owner, repo });
    const defaultBranch = main.default_branch;
    const { data: baseRef } = await octokit.git.getRef({ owner, repo, ref: `heads/${defaultBranch}` });
    const baseSha = baseRef.object.sha;
    await octokit.git.createRef({ owner, repo, ref: `refs/heads/${branch}`, sha: baseSha });
    info(`Created data branch ${branch} from ${defaultBranch}`);
    return baseSha;
  }
}

export async function commitChanges(
  octokit: Octokit,
  owner: string,
  repo: string,
  branch: string,
  message: string,
  changes: Change[],
  expectedBaseSha?: string
) {
  requireWriteTarget(owner, repo);
  if (process.env.DRY_RUN === "true") throw new Error("write-blocked: dry run cannot commit storage");
  if (changes.length === 0) return;

  const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
  const maxRetries = Number(process.env.COMMIT_RETRIES ?? 5);
  if (!Number.isSafeInteger(maxRetries) || maxRetries < 1 || maxRetries > 10) {
    throw new Error("invalid-COMMIT_RETRIES: expected an integer from 1 to 10");
  }

  for (let attempt = 1; attempt <= maxRetries; attempt++) {
    // Always fetch the latest ref just before creating the commit to minimize
    // the window for non-fast-forward updates.
    const { data: refData } = await octokit.git.getRef({ owner, repo, ref: `heads/${branch}` });
    const baseSha = refData.object.sha;
    if (expectedBaseSha !== undefined && baseSha !== expectedBaseSha) {
      throw new Error("storage-snapshot-changed: rebuild the plan before writing");
    }
    const { data: baseCommit } = await octokit.git.getCommit({ owner, repo, commit_sha: baseSha });

    const { data: tree } = await octokit.git.createTree({
      owner,
      repo,
      base_tree: baseCommit.tree.sha,
      tree: changes.map((c) => ({ path: c.path, mode: "100644", type: "blob", content: c.content }))
    });

    const { data: commit } = await octokit.git.createCommit({ owner, repo, message, tree: tree.sha, parents: [baseSha] });

    try {
      await octokit.git.updateRef({ owner, repo, ref: `heads/${branch}`, sha: commit.sha });
      return; // success
    } catch (e: any) {
      const status = e?.status ?? e?.response?.status;
      const isNonFastForward = status === 422 || /fast\s*forward/i.test(String(e?.message ?? ""));
      if (isNonFastForward && expectedBaseSha !== undefined) {
        throw new Error("storage-snapshot-changed: refusing to overwrite a newer aggregate", { cause: e });
      }
      if (isNonFastForward && attempt < maxRetries) {
        // Backoff with jitter then retry against the new tip
        const delay = Math.min(2000, 150 * attempt + Math.floor(Math.random() * 150));
        await sleep(delay);
        continue;
      }
      throw e;
    }
  }
}
