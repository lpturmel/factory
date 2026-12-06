import { localHost } from "../core/host.ts";

export interface GhIssue {
  number: number;
  title: string;
  body: string;
  url: string;
  state: string;
  author: string;
  updatedAt: string;
  labels: string[];
}

export async function hasGhCli(): Promise<boolean> {
  const res = await localHost.exec(["gh", "--version"]);
  return res.exitCode === 0;
}

export function parseGithubRepoInput(raw: string): string | null {
  const trimmed = raw.trim().replace(/\.git$/, "");
  // owner/repo
  if (/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(trimmed)) return trimmed;
  // https://github.com/owner/repo or git@github.com:owner/repo
  const httpsMatch = /github\.com[/:]([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)/.exec(trimmed);
  return httpsMatch ? httpsMatch[1] : null;
}

export async function cloneGithubRepo(repo: string, destPath: string): Promise<{ ok: boolean; error?: string }> {
  const res = await localHost.exec(["gh", "repo", "clone", repo, destPath]);
  if (res.exitCode === 0) return { ok: true };
  // Fallback to git clone over https
  const gitRes = await localHost.exec(["git", "clone", `https://github.com/${repo}.git`, destPath]);
  if (gitRes.exitCode === 0) return { ok: true };
  return { ok: false, error: (res.stderr || gitRes.stderr || "Failed to clone repository").trim() };
}

export async function checkGithubIssuesEnabled(repo: string): Promise<boolean> {
  const res = await localHost.exec(["gh", "repo", "view", repo, "--json", "hasIssuesEnabled", "-q", ".hasIssuesEnabled"]);
  return res.exitCode === 0 && res.stdout.trim() === "true";
}

export async function ensureGithubLabel(repo: string, label: string): Promise<{ ok: boolean; error?: string }> {
  const res = await localHost.exec([
    "gh",
    "label",
    "create",
    label,
    "--repo",
    repo,
    "--color",
    "10b981",
    "--description",
    "Tracked by Factory",
    "--force",
  ]);
  if (res.exitCode !== 0) {
    return { ok: false, error: res.stderr.trim() || "Failed to ensure GitHub label" };
  }
  return { ok: true };
}

export async function listGithubIssues(repo: string, label: string): Promise<GhIssue[]> {
  const res = await localHost.exec([
    "gh",
    "issue",
    "list",
    "--repo",
    repo,
    "--label",
    label,
    "--state",
    "all",
    "--limit",
    "100",
    "--json",
    "number,title,body,url,state,author,updatedAt,labels",
  ]);
  if (res.exitCode !== 0) {
    throw new Error(res.stderr.trim() || `gh issue list failed for ${repo}`);
  }
  const rows = JSON.parse(res.stdout || "[]") as Array<Record<string, any>>;
  return rows.map((r) => ({
    number: Number(r.number),
    title: String(r.title ?? ""),
    body: String(r.body ?? ""),
    url: String(r.url ?? ""),
    state: String(r.state ?? "OPEN").toUpperCase(),
    author: String(r.author?.login ?? ""),
    updatedAt: String(r.updatedAt ?? ""),
    labels: Array.isArray(r.labels) ? r.labels.map((l: any) => String(l?.name ?? "")) : [],
  }));
}

export async function createGithubIssue(
  repo: string,
  title: string,
  body: string,
  label: string,
): Promise<{ number: number; url: string }> {
  const res = await localHost.exec([
    "gh",
    "issue",
    "create",
    "--repo",
    repo,
    "--title",
    title,
    "--body",
    body || "Created from Factory.",
    "--label",
    label,
  ]);
  if (res.exitCode !== 0) {
    throw new Error(res.stderr.trim() || "Failed to create GitHub issue");
  }
  const url = res.stdout.trim().split(/\s+/).pop() ?? "";
  const numMatch = /\/issues\/(\d+)$/.exec(url);
  if (!numMatch) throw new Error(`Could not parse created issue URL: ${url}`);
  return { number: Number(numMatch[1]), url };
}

export async function closeGithubIssue(repo: string, issueNumber: number, comment?: string): Promise<void> {
  const argv = ["gh", "issue", "close", String(issueNumber), "--repo", repo];
  if (comment) argv.push("--comment", comment);
  await localHost.exec(argv);
}
