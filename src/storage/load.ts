import type { Octokit } from "@octokit/rest";

export async function loadArtifact<T = any>(
  octokit: Octokit,
  owner: string,
  repo: string,
  path: string,
  ref: string
): Promise<T | null> {
  let response;
  try {
    response = await octokit.repos.getContent({ owner, repo, path, ref });
  } catch (error: any) {
    if ((error?.status ?? error?.response?.status) === 404) return null;
    throw error;
  }
  if (Array.isArray(response.data)) throw new Error("storage-not-a-file: " + path);
  const file = response.data as unknown as { content?: string; encoding?: string; sha?: string };
  let content: string;
  if (file?.encoding === "base64" && typeof file.content === "string") {
    content = file.content;
  } else if (file?.encoding === "none" && typeof file.sha === "string") {
    // Contents omits bodies above 1 MB. A blob SHA binds this read to the
    // same immutable content; a failed blob read is not a missing artifact.
    const blob = await octokit.git.getBlob({ owner, repo, file_sha: file.sha });
    if (blob.data.encoding !== "base64" || typeof blob.data.content !== "string") throw new Error("storage-blob-unreadable: " + path);
    content = blob.data.content;
  } else {
    throw new Error("storage-content-unreadable: " + path);
  }
  const parsed = JSON.parse(Buffer.from(content, "base64").toString("utf8"));
  if (parsed === null) throw new Error("storage-content-null: " + path);
  return parsed as T;
}
