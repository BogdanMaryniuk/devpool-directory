import type { Octokit } from "@octokit/rest";
import { getOctokitDelete } from "../github/client";
import { requireWriteTarget, deleteIssueSafely } from "../github/safety";
import { canonicalIssueUrl, isTargetMirrorReference, sameIssueUrl, type DirectoryTarget, type MirrorReference } from "./identity";

export type IndexMap = Record<string, MirrorReference>;
export type MirrorCandidate = MirrorReference & { nodeId: string; title: string; body: string; labels: string[]; state: string; updatedAt?: string; authorLogin: string; authorType: string };
export type MirrorAction = {
  action: "discard-foreign-reference" | "discard-stale-reference" | "discard-mismatched-reference" | "reuse-local" | "create" | "update" | "delete-duplicate" | "delete-unpriced" | "defer-duplicate-deletion" | "defer-unpriced-deletion";
  partnerNodeId?: string;
  partnerUrl: string;
  previous?: MirrorReference;
  mirror?: MirrorReference;
};
type Audit = (action: MirrorAction) => void;
type PartnerIdentity = { node_id: string; html_url: string };

function expectedAppLogin(): string {
  const slug = process.env.APP_SLUG;
  if (!slug || !/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(slug)) throw new Error("write-blocked: a valid APP_SLUG is required");
  return `${slug}[bot]`;
}

function assertMirrorAuthor(candidate: MirrorCandidate): void {
  if (candidate.authorLogin !== expectedAppLogin() || candidate.authorType !== "Bot") {
    throw new Error("mirror-author-blocked: refusing to adopt or mutate an issue not authored by the configured App");
  }
}

function candidateFromIssue(issue: any, directory: DirectoryTarget): MirrorCandidate {
  const ref = { number: issue?.number, url: issue?.html_url };
  if (issue?.pull_request || !isTargetMirrorReference(ref, directory)) {
    throw new Error("mirror-identity-invalid: API response is not an issue in the intended directory");
  }
  return {
    ...ref,
    nodeId: String(issue.node_id || ""),
    title: String(issue.title || ""),
    body: String(issue.body || ""),
    labels: (issue.labels || []).map((label: any) => typeof label === "string" ? label : label.name).filter(Boolean),
    state: String(issue.state || ""),
    updatedAt: issue.updated_at,
    authorLogin: String(issue.user?.login ?? ""),
    authorType: String(issue.user?.type ?? "")
  };
}

export async function readMatchingMirror(octokit: Octokit, directory: DirectoryTarget, number: number, partnerUrl: string): Promise<MirrorCandidate | null> {
  let issue: any;
  try {
    const response = await octokit.rest.issues.get({ ...directory, issue_number: number });
    issue = response.data;
  } catch (error: any) {
    if ((error?.status ?? error?.response?.status) === 404) return null;
    throw error; // A denied or unavailable API never authorizes create/update/delete.
  }
  const candidate = candidateFromIssue(issue, directory);
  if (candidate.number !== number) throw new Error("mirror-number-changed: refusing an unexpected API redirect");
  if (!sameIssueUrl(candidate.body, partnerUrl)) return null;
  assertMirrorAuthor(candidate);
  return candidate;
}

// A complete repository listing establishes absence. Search results and a
// fixed recent-page window cannot safely establish that an older mirror is absent.
export async function listMatchingMirrors(octokit: Octokit, directory: DirectoryTarget, partnerUrl: string): Promise<MirrorCandidate[]> {
  if (!canonicalIssueUrl(partnerUrl)) throw new Error("invalid-partner-issue-url");
  const matches: MirrorCandidate[] = [];
  const seen = new Set<number>();
  for (let page = 1; ; page++) {
    const response = await octokit.rest.issues.listForRepo({ ...directory, state: "all", sort: "created", direction: "asc", per_page: 100, page });
    if (!Array.isArray(response.data)) throw new Error("mirror-list-invalid");
    let fresh = 0;
    for (const issue of response.data) {
      if (seen.has(issue.number)) continue;
      seen.add(issue.number);
      fresh++;
      if (!issue.pull_request && sameIssueUrl(issue.body, partnerUrl)) {
        const candidate = candidateFromIssue(issue, directory);
        assertMirrorAuthor(candidate);
        matches.push(candidate);
      }
    }
    if (response.data.length < 100) break;
    if (fresh === 0) throw new Error("mirror-list-pagination-stalled");
  }
  return matches.sort((a, b) => a.number - b.number);
}

export async function resolveMirrorReference(
  octokit: Octokit, directory: DirectoryTarget, partner: PartnerIdentity, index: IndexMap, onAction?: Audit
): Promise<MirrorCandidate | null> {
  const previous = index[partner.node_id];
  if (previous) {
    if (!isTargetMirrorReference(previous, directory)) {
      onAction?.({ action: "discard-foreign-reference", partnerNodeId: partner.node_id, partnerUrl: partner.html_url, previous });
    } else {
      let data: any;
      try {
        data = (await octokit.rest.issues.get({ ...directory, issue_number: previous.number })).data;
      } catch (error: any) {
        if ((error?.status ?? error?.response?.status) !== 404) throw error;
        onAction?.({ action: "discard-stale-reference", partnerNodeId: partner.node_id, partnerUrl: partner.html_url, previous });
      }
      if (data) {
        const candidate = candidateFromIssue(data, directory);
        if (candidate.number !== previous.number) throw new Error("mirror-number-changed");
        if (sameIssueUrl(candidate.body, partner.html_url)) {
          assertMirrorAuthor(candidate);
          return candidate;
        }
        onAction?.({ action: "discard-mismatched-reference", partnerNodeId: partner.node_id, partnerUrl: partner.html_url, previous });
      }
    }
    delete index[partner.node_id];
  }
  const matches = await listMatchingMirrors(octokit, directory, partner.html_url);
  const found = matches[0] ?? null;
  if (found) {
    index[partner.node_id] = { number: found.number, url: found.url };
    onAction?.({ action: "reuse-local", partnerNodeId: partner.node_id, partnerUrl: partner.html_url, mirror: index[partner.node_id] });
  }
  return found;
}

export async function deleteMatchingMirror(
  octokit: Octokit, deletionClient: Octokit, directory: DirectoryTarget, candidate: MirrorReference, partnerUrl: string, dryRun = false
): Promise<void> {
  if (dryRun || process.env.DRY_RUN === "true") return;
  requireWriteTarget(directory.owner, directory.repo);
  if (!isTargetMirrorReference(candidate, directory)) throw new Error("delete-blocked: foreign mirror reference");
  const current = await readMatchingMirror(octokit, directory, candidate.number, partnerUrl);
  if (!current || !current.nodeId) throw new Error("delete-blocked: mirror identity changed or cannot be verified");
  await deleteIssueSafely(deletionClient, { ...directory, number: current.number, nodeId: current.nodeId, expectedBody: current.body, expectedUpdatedAt: current.updatedAt });
}

export async function reconcileMirror(
  octokit: Octokit,
  directory: DirectoryTarget,
  partnerIssue: PartnerIdentity & { title: string; state: "open" | "closed"; labels: string[] },
  index: IndexMap,
  opts?: { dryRun?: boolean; onAction?: Audit; deletionClient?: Octokit }
): Promise<MirrorReference> {
  const dry = opts?.dryRun === true || process.env.DRY_RUN === "true" || !(opts?.dryRun === false || process.env.DRY_RUN === "false");
  if (!dry) {
    requireWriteTarget(directory.owner, directory.repo);
    expectedAppLogin();
  }
  const body = canonicalIssueUrl(partnerIssue.html_url);
  if (!body) throw new Error("invalid-partner-issue-url");
  const common = { ...directory, title: partnerIssue.title, body, labels: partnerIssue.labels };
  const existing = await resolveMirrorReference(octokit, directory, partnerIssue, index, opts?.onAction);
  if (existing) {
    const sameLabels = JSON.stringify([...existing.labels].sort()) === JSON.stringify([...partnerIssue.labels].sort());
    const changed = existing.title !== common.title || existing.body !== body || existing.state !== partnerIssue.state || !sameLabels;
    if (changed) {
      opts?.onAction?.({ action: "update", partnerNodeId: partnerIssue.node_id, partnerUrl: body, mirror: { number: existing.number, url: existing.url } });
      if (!dry) {
        requireWriteTarget(directory.owner, directory.repo);
        await octokit.rest.issues.update({ ...common, issue_number: existing.number, state: partnerIssue.state });
      }
    }
    const ref = { number: existing.number, url: existing.url };
    index[partnerIssue.node_id] = ref;
    return ref;
  }

  // A stale reference to a closed source must not create a new open mirror.
  if (partnerIssue.state !== "open") return { number: -1, url: "" };
  const createAction: MirrorAction = { action: "create", partnerNodeId: partnerIssue.node_id, partnerUrl: body };
  opts?.onAction?.(createAction);
  if (dry) return { number: -1, url: "" };
  requireWriteTarget(directory.owner, directory.repo);
  const created = candidateFromIssue((await octokit.rest.issues.create(common)).data, directory);
  assertMirrorAuthor(created);
  index[partnerIssue.node_id] = { number: created.number, url: created.url };
  createAction.mirror = index[partnerIssue.node_id];

  // The workflow serializes writers, but confirm the result in case an external
  // writer raced us. Delete only a freshly revalidated local duplicate.
  const matches = await listMatchingMirrors(octokit, directory, body);
  const all = new Map(matches.map((candidate) => [candidate.number, candidate]));
  all.set(created.number, created);
  const sorted = [...all.values()].sort((a, b) => a.number - b.number);
  const allowDeletions = process.env.ALLOW_MATRIX_DELETIONS === "true";
  for (const duplicate of sorted.slice(1)) {
    opts?.onAction?.({ action: allowDeletions ? "delete-duplicate" : "defer-duplicate-deletion", partnerNodeId: partnerIssue.node_id, partnerUrl: body, mirror: { number: duplicate.number, url: duplicate.url } });
    if (allowDeletions) await deleteMatchingMirror(octokit, opts?.deletionClient ?? getOctokitDelete(), directory, duplicate, body);
  }
  const kept = { number: sorted[0].number, url: sorted[0].url };
  index[partnerIssue.node_id] = kept;
  return kept;
}
