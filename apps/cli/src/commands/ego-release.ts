export const changelog = "https://lite.ego.app/changelog";
const numeric = /^\d{1,8}(?:\.\d{1,8}){3}$/;

function compare(a: string, b: string) {
  const right = b.split(".").map(Number);
  return a.split(".").map((part, i) => Number(part) - right[i]!).find(diff => diff !== 0) ?? 0;
}

// Public macOS changelog only. The repository tags version the Skill, not the App.
export function publishedMacVersion(page: string) {
  const mac = page.split('data-changelog-list="mac"')[1]?.split('data-changelog-list="')[0];
  if (!mac || !mac.includes('data-article-body="mac"')) return null;
  let latest: string | null = null;
  for (const [, slug, title] of mac.matchAll(/<section id="version-([\d-]+)"[^>]*>\s*<header[^>]*>\s*<h2[^>]*>([\s\S]*?)<\/h2>/g)) {
    const heading = title!.replace(/<[^>]*>/g, "").trim();
    const version = slug!.replaceAll("-", ".");
    if (!numeric.test(version) || !heading.startsWith("ego(lite) " + version)) return null;
    const label = heading.slice(("ego(lite) " + version).length).trim();
    if (label === "(Staged rollout)" || /^\((?:beta|preview|alpha|rc)\b/i.test(label)) continue;
    if (label) return null;
    if (!latest || compare(version, latest) > 0) latest = version;
  }
  return latest;
}

export async function releaseCheck(local: string | null, request = fetch) {
  const source = { url: changelog, channel: "macOS public changelog excluding staged releases" };
  const unknown = { ...source, latest: null, status: "unverified" };
  try {
    const response = await request(changelog, { redirect: "error", signal: AbortSignal.timeout(8000) });
    if (!response.ok || !response.headers.get("content-type")?.includes("text/html") || !response.body) {
      return { ...unknown, reason: "unavailable" };
    }
    const reader = response.body.getReader();
    const chunks: Buffer[] = [];
    let length = 0;
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      length += value.length;
      if (length > 3 * 1024 * 1024) {
        await reader.cancel();
        return { ...unknown, reason: "oversize" };
      }
      chunks.push(Buffer.from(value));
    }
    const latest = publishedMacVersion(Buffer.concat(chunks).toString("utf8"));
    if (!latest) return { ...unknown, reason: "no-confirmed-public-release" };
    if (!local || !numeric.test(local)) return { ...unknown, latest, reason: "unknown-local-version" };
    const order = compare(local, latest);
    return { ...source, latest, status: order < 0 ? "update-available" : order > 0 ? "local-newer" : "current" };
  } catch {
    return { ...unknown, reason: "unavailable" };
  }
}
