import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { fetchWithTimeout } from "./fetch-timeout.js";

export type Platform = "github" | "gitlab" | "forgejo" | "git";
export type Remote = { url: string; platform: Platform; api: string | null; project: string };
export const objectId = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/;
const component = /^[A-Za-z0-9_.-]+$/;

export function validPath(text: string): boolean {
  return text.length <= 512 && text.split("/").every(p => component.test(p) && p !== "." && p !== "..");
}

// Keep the transport URL intact. In particular, never send subgroup SCP paths
// through the owner/repo/subdirectory shorthand expansion used by import.
export function remote(url: string, platform?: Platform): Remote {
  if (typeof url !== "string" || url.length > 1024 || !/^(?:https:\/\/|ssh:\/\/|git@)/.test(url) || /[\s\\%?#]|\/\.{1,2}(?:\/|$)/.test(url)) throw Error("invalid-url");
  const scp = /^git@([a-z0-9.-]+):(.+)$/i.exec(url);
  if (scp && !validPath(scp[2]!)) throw Error("invalid-project");
  const parsed = new URL(scp ? "ssh://git@" + scp[1] + "/" + scp[2] : url);
  const ssh = parsed.protocol === "ssh:";
  if ((!ssh && parsed.protocol !== "https:") || parsed.password ||
      (parsed.username && !(ssh && parsed.username === "git")) ||
      !/^[a-z0-9][a-z0-9.-]*$/i.test(parsed.hostname)) throw Error("invalid-url");
  if (!ssh && url.slice(8).split("/")[0]?.includes("@")) throw Error("invalid-url");
  const project = parsed.pathname.slice(1).replace(/\/$/, "").replace(/\.git$/, "");
  if (!validPath(project) || !project.includes("/")) throw Error("invalid-project");
  const host = parsed.hostname;
  const provider = platform ?? (host === "github.com" ? "github" : host === "gitlab.com" ? "gitlab" : "git");
  if (!["github", "gitlab", "forgejo", "git"].includes(provider)) throw Error("invalid-platform");
  if (provider !== "git" && provider !== "gitlab" && project.split("/").length !== 2) throw Error("invalid-project");
  // SSH port is not the HTTPS API port.
  const origin = "https://" + (ssh ? host : parsed.host);
  const api = provider === "github" ?
    (origin === "https://github.com" ? "https://api.github.com" : origin + "/api/v3") + "/repos/" + project :
    provider === "gitlab" ? origin + "/api/v4/projects/" + encodeURIComponent(project) :
    provider === "forgejo" ? origin + "/api/v1/repos/" + project : null;
  return { url, platform: provider, api, project };
}

export function gitRef(value: string): string {
  if (value === "HEAD" || objectId.test(value)) return value;
  if (!validPath(value) || value.includes("..") || value.startsWith("-") ||
      value.split("/").some(p => p.startsWith(".") || p.endsWith(".") || p.endsWith(".lock")) ||
      (value.startsWith("refs/") && !/^refs\/(heads|tags)\/.+/.test(value))) throw Error("invalid-ref");
  return value.startsWith("refs/") ? value : "refs/heads/" + value;
}

export class ObservationError extends Error {}

async function metadata(endpoint: string) {
  const response = await fetchWithTimeout(endpoint, { redirect: "error", signal: AbortSignal.timeout(8000) }, { timeoutMs: 5000 });
  if (!response.ok) throw new ObservationError("api-http-" + response.status);
  return await response.json() as Record<string, unknown>;
}

export async function discoverParent(source: Remote) {
  if (!source.api) throw new ObservationError("platform-unknown");
  const data = await metadata(source.api);
  const gitlab = source.platform === "gitlab";
  const parent = (gitlab ? data.forked_from_project : data.parent) as Record<string, unknown> | undefined;
  if (!gitlab && data.fork === false && !parent) return null;
  if (!parent) throw new ObservationError("parent-unknown");
  const url = gitlab ? parent.http_url_to_repo ?? parent.web_url : parent.clone_url;
  if (typeof url !== "string" || !url.startsWith("https://")) throw new ObservationError("parent-url-unknown");
  const result = remote(url, source.platform);
  if (new URL(result.api!).origin !== new URL(source.api).origin || result.project === source.project) {
    throw new ObservationError("parent-origin-mismatch");
  }
  const ref = parent.default_branch;
  return { remote: result, ref: typeof ref === "string" && ref ? gitRef(ref) : "HEAD" };
}

const execute = promisify(execFile);
export async function readPointer(repo: Remote, ref: string): Promise<string> {
  if (objectId.test(ref)) {
    if (repo.platform !== "github") throw new ObservationError("commit-unverified");
    const data = await metadata(repo.api + "/commits/" + ref);
    if (data.sha !== ref) throw new ObservationError("commit-unverified");
    return ref;
  }
  // Only ask for advertised refs. Do not materialize a checkout or write FETCH_HEAD.
  const args = ["-c", "credential.interactive=false", "-c", "http.followRedirects=false",
    "ls-remote", "--", repo.url, ref];
  if (ref.startsWith("refs/tags/")) args.push(ref + "^{}");
  const { stdout } = await execute("git", args, {
    timeout: 8000, maxBuffer: 65536, encoding: "utf8",
    env: { ...process.env, GIT_TERMINAL_PROMPT: "0", GIT_OPTIONAL_LOCKS: "0",
      GIT_SSH_COMMAND: "ssh -o BatchMode=yes -o StrictHostKeyChecking=yes -o UpdateHostKeys=no" },
  });
  const refs = new Map(stdout.trim().split("\n").map(line => {
    const [id, key] = line.trim().split(/\s+/);
    return [key, id] as const;
  }));
  const id = refs.get(ref + "^{}") ?? refs.get(ref);
  if (!id || !objectId.test(id)) throw new ObservationError("ref-unavailable");
  return id;
}

// An unchanged subtree can survive a repository commit. Never substitute
// the repository SHA for a missing directory object.
export async function subtree(repo: Remote, commit: string, path: string): Promise<string> {
  if (repo.platform !== "github") throw new ObservationError("subtree-api-unavailable");
  const revision = await metadata(repo.api + "/git/commits/" + commit);
  const root = (revision.tree as { sha?: string } | undefined)?.sha;
  if (revision.sha !== commit || !root || !objectId.test(root)) throw new ObservationError("tree-unverified");
  const data = await metadata(repo.api + "/git/trees/" + root + "?recursive=1");
  if (data.sha !== root || data.truncated !== false || !Array.isArray(data.tree)) throw new ObservationError("tree-incomplete");
  const entry = data.tree.find(item => item?.type === "tree" && item.path === path);
  if (typeof entry?.sha !== "string" || !objectId.test(entry.sha)) throw new ObservationError("subtree-unavailable");
  return entry.sha as string;
}
