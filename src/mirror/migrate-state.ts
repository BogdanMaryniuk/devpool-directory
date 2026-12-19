import { createHash } from "node:crypto";
import { canonicalIssueUrl, isTargetMirrorReference } from "./identity";

type JsonObject = Record<string, any>;

function record(value: unknown, name: string): JsonObject {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error(`migration-blocked: ${name} must be an object`);
  return value as JsonObject;
}

function reference(number: unknown, url: unknown, name: string) {
  const canonical = canonicalIssueUrl(url);
  if (!Number.isSafeInteger(number) || Number(number) <= 0 || !canonical || !canonical.endsWith(`/issues/${number}`)) {
    throw new Error(`migration-blocked: malformed ${name}; manual review required`);
  }
  return { number: Number(number), url: String(url) };
}

/** Only detach foreign directory IDs. Partner datasets and local references are retained. */
export function planDirectoryStateMigration(input: {
  owner: string; repo: string; branch: string; baseSha: string;
  index: unknown; mirrorState: unknown;
}) {
  if (!/^[a-f0-9]{40}$/.test(input.baseSha)) throw new Error("migration-blocked: invalid storage baseline");
  const target = { owner: input.owner, repo: input.repo };
  const index = structuredClone(record(input.index, "index.json"));
  const mirrorState = structuredClone(record(input.mirrorState, "mirror-state.json"));
  const detached: { file: string; key: string; number: number; url: string }[] = [];
  for (const key of Object.keys(index).sort()) {
    const value = record(index[key], `index entry ${key}`);
    const ref = reference(value.number, value.url, `index entry ${key}`);
    const detachedEntry = { file: "index.json", key, ...ref };
    if (!isTargetMirrorReference(ref, target)) {
      detached.push(detachedEntry);
      delete index[key];
    }
  }
  for (const key of Object.keys(mirrorState).sort()) {
    const value = record(mirrorState[key], `mirror state entry ${key}`);
    if (value.directory_issue_number === undefined && value.directory_issue_url === undefined) continue;
    const ref = reference(value.directory_issue_number, value.directory_issue_url, `mirror state entry ${key}`);
    const detachedEntry = { file: "mirror-state.json", key, ...ref };
    if (!isTargetMirrorReference(ref, target)) {
      detached.push(detachedEntry);
      delete value.directory_issue_number;
      delete value.directory_issue_url;
    }
  }
  const changes = detached.length ? [
    { path: "index.json", content: JSON.stringify(index) },
    { path: "mirror-state.json", content: JSON.stringify(mirrorState) },
  ] : [];
  const plan = {
    schemaVersion: 1,
    operation: "detach-foreign-directory-references",
    target: `${input.owner}/${input.repo}`,
    branch: input.branch,
    baseSha: input.baseSha,
    detached,
    preservedMirrorStateEntries: Object.keys(mirrorState).length,
    preservedLocalIndexEntries: Object.keys(index).length,
    changedFiles: changes.map(c => ({ path: c.path, sha256: createHash("sha256").update(c.content).digest("hex") })),
  };
  const planSha256 = createHash("sha256").update(JSON.stringify(plan)).digest("hex");
  return { plan, planSha256, changes, index, mirrorState };
}
