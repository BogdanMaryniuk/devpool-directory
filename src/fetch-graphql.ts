import type { Octokit } from "@octokit/rest";
import type { PartnerIssue, PartnerPullRequest } from "./artifacts/types";

async function sleep(ms: number) { return new Promise((r) => setTimeout(r, ms)); }

async function withBackoff<T>(fn: () => Promise<T>, attempt = 0): Promise<T> {
  try { return await fn(); } catch (e: any) {
    const status = e?.status ?? e?.response?.status;
    const reset = Number(e?.response?.headers?.["x-ratelimit-reset"]) || 0;
    const retryAfter = Number(e?.response?.headers?.["retry-after"]) || 0;
    const rateLimited = status === 429 || (status === 403 && (reset > 0 && e?.response?.headers?.["x-ratelimit-remaining"] === "0" || retryAfter > 0 || /rate limit/i.test(String(e?.message || ""))));
    if (rateLimited && attempt < 4) {
      const nowSec = Math.floor(Date.now() / 1000);
      const untilResetMs = reset > nowSec ? (reset - nowSec) * 1000 : 0;
      const base = Math.min(30000, 2000 * Math.pow(2, attempt));
      const wait = Math.max(base, retryAfter * 1000, untilResetMs);
      await sleep(Math.min(wait, 60000));
      return withBackoff(fn, attempt + 1);
    }
    throw e;
  } }

function connectionFromResponse(response: any, field: "issues" | "pullRequests") {
  const connection = response?.repository?.[field];
  if (response?.errors?.length || !connection || !Array.isArray(connection.nodes) || typeof connection.pageInfo?.hasNextPage !== "boolean") {
    throw new Error(`incomplete-graphql-response: ${field}`);
  }
  return connection;
}

export async function fetchIssuesForRepoGQL(octokit: Octokit, full: string, sinceISO?: string): Promise<PartnerIssue[]> {
  const [owner, repo] = full.split("/");
  const q = /* GraphQL */ `
    query RepoIssues($owner: String!, $name: String!, $since: DateTime, $after: String) {
      repository(owner: $owner, name: $name) {
        issues(first: 100, after: $after, orderBy: {field: UPDATED_AT, direction: DESC}, filterBy: {since: $since, states: [OPEN, CLOSED]}) {
          pageInfo { hasNextPage endCursor }
          nodes {
            id
            number
            title
            url
            body
            state
            stateReason
            createdAt
            updatedAt
            labels(first: 100) { nodes { name } }
            assignees(first: 10) { nodes { login } }
          }
        }
      }
    }
  `;

  const out: PartnerIssue[] = [];
  let after: string | undefined;
  const cursors = new Set<string>();
  const cutoff = sinceISO ? new Date(sinceISO).getTime() : undefined;
  if (cutoff !== undefined && !Number.isFinite(cutoff)) throw new Error("invalid-sync-watermark");

  while (true) {
    const res: any = await withBackoff(() => octokit.graphql(q, { owner, name: repo, since: sinceISO, after }));
    const conn = connectionFromResponse(res, "issues");
    const nodes: any[] = conn.nodes;
    let reachedCutoff = false;
    for (const n of nodes) {
      if (!n || !n.id || !Number.isSafeInteger(n.number) || !n.url || !Array.isArray(n.labels?.nodes) || !Array.isArray(n.assignees?.nodes)) {
        throw new Error("incomplete-graphql-issue");
      }
      // Early stop if ordered by updatedAt DESC and this node is older than cutoff
      if (cutoff !== undefined && n.updatedAt && new Date(n.updatedAt).getTime() < cutoff) {
        reachedCutoff = true;
        break;
      }
      out.push({
        owner,
        repo,
        number: n.number,
        node_id: n.id,
        title: n.title ?? "",
        url: n.url ?? "",
        body: n.body ?? "",
        labels: (n.labels?.nodes ?? []).map((l: any) => l?.name).filter(Boolean),
        assignees: (n.assignees?.nodes ?? []).map((a: any) => a?.login).filter(Boolean),
        state: n.state === "OPEN" ? "open" : "closed",
        state_reason: typeof n.stateReason === "string" ? n.stateReason.toLowerCase() : null,
        created_at: n.createdAt ?? new Date().toISOString(),
        updated_at: n.updatedAt ?? new Date().toISOString(),
      });
    }
    if (reachedCutoff || !conn.pageInfo.hasNextPage) break;
    const next = conn.pageInfo.endCursor;
    if (typeof next !== "string" || !next || cursors.has(next)) throw new Error("graphql-pagination-stalled: issues");
    cursors.add(next);
    after = next;
  }
  return out;
}

export async function fetchPRsForRepoGQL(octokit: Octokit, full: string, sinceISO?: string): Promise<PartnerPullRequest[]> {
  const [owner, repo] = full.split("/");
  const q = /* GraphQL */ `
    query RepoPRs($owner: String!, $name: String!, $after: String) {
      repository(owner: $owner, name: $name) {
        pullRequests(first: 100, after: $after, orderBy: { field: UPDATED_AT, direction: DESC }, states: [OPEN, MERGED, CLOSED]) {
          pageInfo { hasNextPage endCursor }
          nodes {
            number
            title
            url
            createdAt
            updatedAt
            state
          }
        }
      }
    }
  `;
  const out: PartnerPullRequest[] = [];
  let after: string | undefined;
  const cursors = new Set<string>();
  const cutoff = sinceISO ? new Date(sinceISO).getTime() : undefined;
  if (cutoff !== undefined && !Number.isFinite(cutoff)) throw new Error("invalid-sync-watermark");

  while (true) {
    const res: any = await withBackoff(() => octokit.graphql(q, { owner, name: repo, after }));
    const conn = connectionFromResponse(res, "pullRequests");
    const nodes: any[] = conn.nodes;
    let reachedCutoff = false;
    for (const n of nodes) {
      if (!n || !Number.isSafeInteger(n.number) || !n.url) throw new Error("incomplete-graphql-pull-request");
      if (cutoff !== undefined && n.updatedAt && new Date(n.updatedAt).getTime() < cutoff) { reachedCutoff = true; break; }
      out.push({
        owner,
        repo,
        number: n.number,
        state: n.state === "OPEN" ? "open" : "closed",
        url: n.url ?? "",
        title: n.title ?? "",
        created_at: n.createdAt ?? new Date().toISOString(),
        updated_at: n.updatedAt ?? new Date().toISOString(),
      });
    }
    if (reachedCutoff || !conn.pageInfo.hasNextPage) break;
    const next = conn.pageInfo.endCursor;
    if (typeof next !== "string" || !next || cursors.has(next)) throw new Error("graphql-pagination-stalled: pull requests");
    cursors.add(next);
    after = next;
  }
  return out;
}
