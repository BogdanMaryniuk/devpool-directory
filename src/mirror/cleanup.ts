import { createHash } from "node:crypto";

/** Cleanup only removes reviewed duplicate mirrors. Other maintenance is separate. */
export interface CleanupOptions {
  owner: string;
  repo: string;
  appSlug: string;
  dryRun: boolean;
  approvedPlanSha256?: string;
}

export interface PartnerReference {
  owner: string;
  repo: string;
  number: number;
  url: string;
}

export interface MirrorSnapshot {
  number: number;
  nodeId: string;
  url: string;
  body: string;
  author: string;
  updatedAt: string;
}

export interface CleanupGroup {
  partner: PartnerReference & {
    nodeId: string;
    state: "open" | "closed";
    labels: string[];
    updatedAt: string;
  };
  keep: MirrorSnapshot;
  deletes: MirrorSnapshot[];
}

export interface CleanupPlan {
  schemaVersion: 1;
  policy: "confirmed-app-duplicate-mirrors-only";
  repository: string;
  expectedAuthor: string;
  scanned: number;
  groups: CleanupGroup[];
  skipped: Array<{ numbers: number[]; reason: string; partnerUrl: string | null }>;
  unresolved: Array<{ numbers: number[]; reason: string; partnerUrl: string | null; status: number | null }>;
}

export interface CleanupReader {
  listDirectoryIssues(): Promise<unknown[]>;
  getPartnerIssue(partner: PartnerReference): Promise<unknown>;
  getDirectoryIssue(number: number): Promise<unknown>;
}

export interface CleanupDeleteTarget {
  owner: string;
  repo: string;
  number: number;
  nodeId: string;
  expectedBody: string;
  expectedUpdatedAt: string;
}

export interface CleanupEffects {
  savePlan?(plan: CleanupPlan, sha256: string): void | Promise<void>;
  assertCanDelete?(target: CleanupDeleteTarget): Promise<void>;
  deleteIssue?(target: CleanupDeleteTarget): Promise<void>;
}

type JsonObject = Record<string, unknown>;

function asObject(value: unknown): JsonObject | null {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? value as JsonObject : null;
}

function positiveInteger(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0;
}

function timestamp(value: unknown): value is string {
  return typeof value === "string" && value.length > 0 && Number.isFinite(Date.parse(value));
}

function statusCode(error: unknown): number | null {
  const value = asObject(error);
  const status = value?.status ?? asObject(value?.response)?.status;
  return typeof status === "number" ? status : null;
}

/** Deliberately excludes prose, www variants, whitespace, redirects and PR URLs. */
export function parseCanonicalPartnerUrl(text: unknown): PartnerReference | null {
  if (typeof text !== "string") return null;
  const match = text.match(/^https:\/\/github\.com\/([a-zA-Z0-9][a-zA-Z0-9-]*)\/([a-zA-Z0-9_.-]+)\/issues\/([1-9][0-9]*)$/);
  if (!match || match[0] !== text || match[2] === "." || match[2] === "..") return null;
  const number = Number(match[3]);
  if (!positiveInteger(number)) return null;
  return { owner: match[1], repo: match[2], number, url: text };
}

export function resolveCleanupOptions(env: Record<string, string | undefined>, argv: string[] = []): CleanupOptions {
  const [fallbackOwner, fallbackRepo] = (env.GITHUB_REPOSITORY || "").split("/");
  const owner = env.DIRECTORY_OWNER || fallbackOwner || "";
  const repo = env.DIRECTORY_REPO || fallbackRepo || "";
  if (!/^[a-zA-Z0-9][a-zA-Z0-9-]*$/.test(owner) || !/^[a-zA-Z0-9_.-]+$/.test(repo) || repo === "." || repo === "..") {
    throw new Error("cleanup-config: DIRECTORY_OWNER and DIRECTORY_REPO must identify one repository");
  }
  if (env.WRITE_TARGET_REPO !== `${owner}/${repo}`) {
    throw new Error("cleanup-config: exact WRITE_TARGET_REPO is required, including in preview mode");
  }
  const appSlug = env.APP_SLUG || "";
  if (!/^[a-z0-9][a-z0-9-]*$/.test(appSlug)) {
    throw new Error("cleanup-config: APP_SLUG must be the verified App slug without [bot]");
  }
  if (env.CLOSE_FALLBACK && env.CLOSE_FALLBACK !== "false") {
    throw new Error("cleanup-config: CLOSE_FALLBACK is prohibited for duplicate cleanup");
  }
  const rawDryRun = env.DRY_RUN ?? "true";
  if (rawDryRun !== "true" && rawDryRun !== "false") {
    throw new Error("cleanup-config: DRY_RUN must be true or false");
  }
  let approvedPlanSha256: string | undefined;
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] !== "--approve-plan" || approvedPlanSha256 !== undefined || argv[i + 1] === undefined) {
      throw new Error("cleanup-config: supported argument is --approve-plan <reviewed SHA256>");
    }
    approvedPlanSha256 = argv[++i].toLowerCase();
    if (approvedPlanSha256 && !/^[0-9a-f]{64}$/.test(approvedPlanSha256)) {
      throw new Error("cleanup-config: --approve-plan must be the SHA256 printed by a reviewed preview");
    }
  }
  const dryRun = rawDryRun !== "false";
  if (!dryRun && !approvedPlanSha256) {
    throw new Error("cleanup-config: live apply requires DRY_RUN=false and --approve-plan <reviewed SHA256>");
  }
  return { owner, repo, appSlug, dryRun, ...(approvedPlanSha256 ? { approvedPlanSha256 } : {}) };
}

function mirrorSnapshot(value: unknown, repository: string): MirrorSnapshot | null {
  const issue = asObject(value);
  if (!issue || issue.pull_request || !positiveInteger(issue.number) || typeof issue.node_id !== "string" || !issue.node_id || !timestamp(issue.updated_at)) return null;
  const url = `https://github.com/${repository}/issues/${issue.number}`;
  if (typeof issue.html_url !== "string" || issue.html_url.toLowerCase() !== url.toLowerCase() || typeof issue.body !== "string") return null;
  const author = asObject(issue.user)?.login;
  return {
    number: issue.number,
    nodeId: issue.node_id,
    url,
    body: issue.body,
    author: typeof author === "string" ? author : "",
    updatedAt: issue.updated_at,
  };
}

/** Only reads. Every failed partner read remains unresolved, including ambiguous 404. */
export async function buildCleanupPlan(options: CleanupOptions, reader: CleanupReader): Promise<CleanupPlan> {
  const repository = `${options.owner}/${options.repo}`;
  const plan: CleanupPlan = {
    schemaVersion: 1,
    policy: "confirmed-app-duplicate-mirrors-only",
    repository,
    expectedAuthor: `${options.appSlug}[bot]`,
    scanned: 0,
    groups: [],
    skipped: [],
    unresolved: [],
  };
  const skip = (numbers: number[], reason: string, partnerUrl: string | null = null) => {
    plan.skipped.push({ numbers, reason, partnerUrl });
  };
  const unresolved = (numbers: number[], reason: string, partnerUrl: string | null = null, status: number | null = null) => {
    plan.unresolved.push({ numbers, reason, partnerUrl, status });
  };
  let issues: unknown[];
  try {
    issues = await reader.listDirectoryIssues();
    if (!Array.isArray(issues)) throw new Error("invalid directory response");
  } catch (error) {
    unresolved([], "directory-read-failed", null, statusCode(error));
    return plan;
  }
  plan.scanned = issues.length;
  const byUrl = new Map<string, { partner: PartnerReference; mirrors: MirrorSnapshot[] }>();
  const seenNumbers = new Set<number>();
  const seenNodeIds = new Set<string>();
  for (const raw of issues) {
    const issue = asObject(raw);
    if (!issue || !positiveInteger(issue.number)) {
      unresolved([], "invalid-directory-entry");
      continue;
    }
    if (seenNumbers.has(issue.number)) {
      unresolved([issue.number], "repeated-directory-entry");
      continue;
    }
    seenNumbers.add(issue.number);
    if (issue.pull_request) {
      skip([issue.number], "pull-request");
      continue;
    }
    const partner = parseCanonicalPartnerUrl(issue.body);
    if (!partner) {
      skip([issue.number], "not-a-canonical-mirror");
      continue;
    }
    if (`${partner.owner}/${partner.repo}`.toLowerCase() === repository.toLowerCase()) {
      skip([issue.number], "directory-self-reference", partner.url);
      continue;
    }
    const mirror = mirrorSnapshot(issue, repository);
    if (!mirror || seenNodeIds.has(mirror.nodeId)) {
      unresolved([issue.number], "invalid-directory-identity", partner.url);
      continue;
    }
    seenNodeIds.add(mirror.nodeId);
    const group = byUrl.get(partner.url) ?? { partner, mirrors: [] };
    group.mirrors.push(mirror);
    byUrl.set(partner.url, group);
  }
  for (const url of [...byUrl.keys()].sort()) {
    const group = byUrl.get(url)!;
    const mirrors = group.mirrors.sort((a, b) => a.number - b.number);
    const numbers = mirrors.map((mirror) => mirror.number);
    let partner: JsonObject | null;
    try {
      partner = asObject(await reader.getPartnerIssue(group.partner));
    } catch (error) {
      unresolved(numbers, "partner-read-failed", url, statusCode(error));
      continue;
    }
    if (partner?.pull_request) {
      skip(numbers, "partner-is-a-pull-request", url);
      continue;
    }
    if (!partner || partner.number !== group.partner.number || partner.html_url !== url || typeof partner.node_id !== "string" || !partner.node_id || !timestamp(partner.updated_at) || (partner.state !== "open" && partner.state !== "closed") || !Array.isArray(partner.labels)) {
      unresolved(numbers, "invalid-partner-identity-or-metadata", url);
      continue;
    }
    const labels = partner.labels.map((label: unknown) => typeof label === "string" ? label : asObject(label)?.name);
    if (labels.some((label: unknown) => typeof label !== "string")) {
      unresolved(numbers, "invalid-partner-labels", url);
      continue;
    }
    if (!(labels as string[]).some((label) => /^Price:\s*/.test(label))) {
      skip(numbers, "unpriced-partner-preserved", url);
      continue;
    }
    if (mirrors.some((mirror) => mirror.author !== plan.expectedAuthor)) {
      skip(numbers, "unexpected-or-missing-author-preserved", url);
      continue;
    }
    if (mirrors.length < 2) {
      skip(numbers, "single-mirror-preserved", url);
      continue;
    }
    plan.groups.push({
      partner: { ...group.partner, nodeId: partner.node_id, state: partner.state, labels: (labels as string[]).sort(), updatedAt: partner.updated_at },
      keep: mirrors[0],
      deletes: mirrors.slice(1),
    });
  }
  const order = (a: { numbers: number[]; reason: string; partnerUrl: string | null }, b: { numbers: number[]; reason: string; partnerUrl: string | null }) =>
    (a.numbers[0] ?? 0) - (b.numbers[0] ?? 0) || a.reason.localeCompare(b.reason) || (a.partnerUrl ?? "").localeCompare(b.partnerUrl ?? "");
  plan.skipped.sort(order);
  plan.unresolved.sort(order);
  return plan;
}

function stableJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stableJson).join(",")}]`;
  const object = asObject(value);
  if (object) return `{${Object.keys(object).sort().map((key) => `${JSON.stringify(key)}:${stableJson(object[key])}`).join(",")}}`;
  return JSON.stringify(value);
}

export function cleanupPlanSha256(plan: CleanupPlan): string {
  return createHash("sha256").update(stableJson(plan)).digest("hex");
}

/** Always constructs a fresh plan; never trusts an uploaded plan as live truth. */
export async function runCleanup(options: CleanupOptions, reader: CleanupReader, effects: CleanupEffects = {}) {
  const plan = await buildCleanupPlan(options, reader);
  const planSha256 = cleanupPlanSha256(plan);
  await effects.savePlan?.(plan, planSha256);
  if (plan.unresolved.length) {
    throw new Error(`cleanup-blocked: ${plan.unresolved.length} unresolved read or identity checks; no mutations performed`);
  }
  const plannedDeletes = plan.groups.reduce((sum, group) => sum + group.deletes.length, 0);
  if (options.dryRun) return { dry: true, planSha256, plannedDeletes, deleted: 0, plan };
  if (!options.approvedPlanSha256 || options.approvedPlanSha256 !== planSha256) {
    throw new Error("cleanup-blocked: current plan differs from the approved SHA256; review a new preview, no mutations performed");
  }
  if (!effects.assertCanDelete || !effects.deleteIssue) {
    throw new Error("cleanup-blocked: verified deletion callbacks are required");
  }
  const target = (issue: MirrorSnapshot): CleanupDeleteTarget => ({
    owner: options.owner, repo: options.repo, number: issue.number, nodeId: issue.nodeId, expectedBody: issue.body, expectedUpdatedAt: issue.updatedAt,
  });
  // Check every keeper and every deletion capability before the first mutation.
  for (const group of plan.groups) {
    const current = mirrorSnapshot(await reader.getDirectoryIssue(group.keep.number), plan.repository);
    if (!current || stableJson(current) !== stableJson(group.keep)) {
      throw new Error(`cleanup-blocked: keeper #${group.keep.number} changed; review a new preview, no mutations performed`);
    }
  }
  for (const group of plan.groups) {
    for (const issue of group.deletes) await effects.assertCanDelete(target(issue));
  }
  let deleted = 0;
  for (const group of plan.groups) {
    for (const issue of group.deletes) {
      // The shared safety helper rechecks the exact issue/body/capability and
      // verifies deletion. Any failure stops; there is no close fallback.
      await effects.deleteIssue(target(issue));
      deleted++;
    }
  }
  return { dry: false, planSha256, plannedDeletes, deleted, plan };
}
