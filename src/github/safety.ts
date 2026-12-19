import process from "node:process";

export interface IssueTarget {
  owner: string;
  repo: string;
  number: number;
  nodeId: string;
  expectedBody?: string;
  expectedUpdatedAt?: string;
}

/** Require the explicit target even when a credential has broader access. */
export function requireWriteTarget(owner: string, repo: string): void {
  if (!/^[a-z\d][a-z\d-]*$/i.test(owner) || !/^[a-z\d_.-]+$/i.test(repo) || repo === "." || repo === "..") {
    throw new Error("write-blocked: invalid repository target");
  }
  const target = `${owner}/${repo}`;
  const enforced = process.env.WRITE_TARGET_REPO;
  if (!enforced || enforced.toLowerCase() !== target.toLowerCase()) {
    throw new Error(`write-blocked: WRITE_TARGET_REPO must explicitly equal ${target}`);
  }
}

function validateIssueTarget(target: IssueTarget): void {
  requireWriteTarget(target.owner, target.repo);
  if (!Number.isSafeInteger(target.number) || target.number <= 0 || !target.nodeId) {
    throw new Error("delete-blocked: invalid issue identity");
  }
}

async function graphQL(client: any, query: string, variables: Record<string, unknown>): Promise<any> {
  const response = await client.request("POST /graphql", { query, variables });
  const payload = response?.data;
  if (!payload || ("errors" in payload && (!Array.isArray(payload.errors) || payload.errors.length > 0))) {
    throw new Error("github-graphql-error: operation failed; no success inferred from HTTP status");
  }
  if (!payload.data || typeof payload.data !== "object" || Array.isArray(payload.data)) {
    throw new Error("github-graphql-error: response data is missing");
  }
  return payload.data;
}

/** Read-only capability check using the exact credential that will delete. */
export async function assertIssueCanDelete(client: any, target: IssueTarget): Promise<void> {
  validateIssueTarget(target);
  const data = await graphQL(client,
    "query($owner:String!,$repo:String!,$number:Int!){repository(owner:$owner,name:$repo){issue(number:$number){id number url body updatedAt viewerCanDelete}}}",
    { owner: target.owner, repo: target.repo, number: target.number }
  );
  const issue = data.repository?.issue;
  const expectedUrl = `https://github.com/${target.owner}/${target.repo}/issues/${target.number}`;
  if (!issue || issue.id !== target.nodeId || issue.number !== target.number ||
      typeof issue.url !== "string" || issue.url.toLowerCase() !== expectedUrl.toLowerCase()) {
    throw new Error("delete-blocked: issue does not match the reviewed target identity");
  }
  if (target.expectedBody !== undefined && issue.body !== target.expectedBody) {
    throw new Error("delete-blocked: issue body changed after review");
  }
  if (target.expectedUpdatedAt !== undefined && issue.updatedAt !== target.expectedUpdatedAt) {
    throw new Error("delete-blocked: issue changed after review");
  }
  if (issue.viewerCanDelete !== true) {
    throw new Error("delete-blocked: the actual deletion credential lacks viewerCanDelete");
  }
}

/** Hard-delete only after binding the node ID to the target and verify the result. */
export async function deleteIssueSafely(client: any, target: IssueTarget): Promise<void> {
  await assertIssueCanDelete(client, target);
  const data = await graphQL(client,
    "mutation($id:ID!){deleteIssue(input:{issueId:$id}){clientMutationId}}",
    { id: target.nodeId }
  );
  if (!data.deleteIssue || typeof data.deleteIssue !== "object" ||
      !Object.prototype.hasOwnProperty.call(data.deleteIssue, "clientMutationId")) {
    throw new Error("delete-unverified: GraphQL deleteIssue result is missing");
  }
  try {
    const response = await client.issues.get({ owner: target.owner, repo: target.repo, issue_number: target.number });
    if (response?.status === 404 || response?.status === 410) return;
  } catch (error: any) {
    const status = error?.status ?? error?.response?.status;
    if (status === 404 || status === 410) return;
    throw new Error("delete-unverified: follow-up read failed without confirming deletion", { cause: error });
  }
  throw new Error("delete-unverified: issue is still readable after the mutation");
}
