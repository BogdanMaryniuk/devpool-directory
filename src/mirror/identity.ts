// Identity strategies: either an index artifact or an identity label.
export type IdentityIndex = Record<string, { directory_issue_number: number; directory_issue_url: string }>;

export function findMirrorByNodeId(index: IdentityIndex, nodeId: string) {
  return index[nodeId] ?? null;
}

export type DirectoryTarget = { owner: string; repo: string };
export type MirrorReference = { number: number; url: string };

// Treat a repository name and issue number as one identity. A number copied
// from an upstream fork is never a reference to an issue in this directory.
export function canonicalIssueUrl(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const match = value.trim().match(/^https:\/\/(?:www\.)?github\.com\/([a-z\d][a-z\d-]*)\/([a-z\d_.-]+)\/issues\/([1-9]\d*)$/i);
  if (!match || match[2] === "." || match[2] === ".." || !Number.isSafeInteger(Number(match[3]))) return null;
  return `https://github.com/${match[1]}/${match[2]}/issues/${Number(match[3])}`;
}

export function sameIssueUrl(a: unknown, b: unknown): boolean {
  const left = canonicalIssueUrl(a);
  const right = canonicalIssueUrl(b);
  return left !== null && right !== null && left.toLowerCase() === right.toLowerCase();
}

export function isTargetMirrorReference(value: unknown, target: DirectoryTarget): value is MirrorReference {
  if (!value || typeof value !== "object") return false;
  const ref = value as Partial<MirrorReference>;
  if (!Number.isSafeInteger(ref.number) || Number(ref.number) <= 0) return false;
  return sameIssueUrl(ref.url, `https://github.com/${target.owner}/${target.repo}/issues/${ref.number}`);
}

