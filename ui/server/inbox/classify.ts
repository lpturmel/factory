// Pure: a GitHub notification plus the PR/issue details gh returned → the parts of an InboxItem
// GitHub decides (kind, author, thread, text). Local state (unread, done, project, run) is the service's job.
import type { InboxItem, InboxKind } from "../../src/shared/model.ts";

export interface GhNotification {
  id: string;
  unread: boolean;
  reason: string;
  updated_at: string;
  subject: { title: string; url: string | null; latest_comment_url: string | null; type: string };
  repository: { full_name: string; html_url?: string };
}
interface GhUser { login: string }
export interface GhSubject { number?: number; title?: string; user?: GhUser | null; body?: string | null; html_url?: string; created_at?: string }
export interface GhReview { id: number; user: GhUser | null; state: string; body: string | null; submitted_at: string | null; html_url: string }
export interface GhReviewComment {
  id: number; user: GhUser | null; body: string | null; path?: string | null; line?: number | null; original_line?: number | null;
  created_at: string; html_url: string; pull_request_review_id?: number | null;
}
export interface GhComment { id: number; user: GhUser | null; body: string | null; created_at: string; html_url: string }

export interface Details {
  subject: GhSubject | null;
  reviews: GhReview[];
  reviewComments: GhReviewComment[];
  comments: GhComment[];
}
export const NO_DETAILS: Details = { subject: null, reviews: [], reviewComments: [], comments: [] };

export type Classified = Pick<InboxItem, "kind" | "repo" | "ref" | "url" | "author" | "title" | "excerpt" | "body" | "thread"> & {
  number: number | null;
};

type Msg = InboxItem["thread"][number] & { url: string; rank: number; reviewId: number | null; state: string | null };

const TEXT_MAX = 4000;
const THREAD_MAX = 6;
const clip = (s: string | null | undefined, n = TEXT_MAX) => {
  const t = (s ?? "").replace(/\r\n/g, "\n").trim();
  return t.length > n ? t.slice(0, n - 1).trimEnd() + "…" : t;
};
export const excerptOf = (s: string, n = 200) => {
  const t = s.replace(/<!--[\s\S]*?-->/g, " ").replace(/\s+/g, " ").trim();
  return t.length > n ? t.slice(0, n - 1).trimEnd() + "…" : t;
};

/** `https://api.github.com/repos/o/r/pulls/4` → `https://github.com/o/r/pull/4`. */
export function apiToHtml(url: string | null, repo: string): string {
  const m = url ? /^https:\/\/api\.github\.com\/repos\/([^/]+\/[^/]+)\/(pulls|issues|commits|releases)\/([^/?#]+)$/.exec(url) : null;
  if (!m) return `https://github.com/${repo}`;
  if (m[2] === "releases") return `https://github.com/${m[1]}/releases`;
  return `https://github.com/${m[1]}/${m[2] === "pulls" ? "pull" : m[2] === "commits" ? "commit" : "issues"}/${m[3]}`;
}

export function numberOf(n: GhNotification): number | null {
  const m = n.subject.url ? /\/(?:pulls|issues)\/(\d+)$/.exec(n.subject.url) : null;
  return m ? Number(m[1]) : null;
}

function refOf(n: GhNotification, num: number | null): string {
  switch (n.subject.type) {
    case "PullRequest": return num ? `PR #${num}` : "PR";
    case "Issue": return num ? `#${num}` : "Issue";
    case "CheckSuite": case "WorkflowRun": return "CI";
    default: return n.subject.type;
  }
}

const REVIEW_WHAT: Record<string, string> = { CHANGES_REQUESTED: "requested changes", APPROVED: "approved", COMMENTED: "reviewed", DISMISSED: "review dismissed" };

/** Every message of the conversation, oldest first. */
function messages(d: Details): Msg[] {
  const out: Msg[] = [];
  const s = d.subject;
  if (s?.user && s.created_at) {
    out.push({ author: s.user.login, what: "opened", at: s.created_at, file: null, text: clip(s.body), url: s.html_url ?? "", rank: 0, reviewId: null, state: null });
  }
  for (const c of d.comments) {
    out.push({ author: c.user?.login ?? "ghost", what: "commented", at: c.created_at, file: null, text: clip(c.body), url: c.html_url, rank: 1, reviewId: null, state: null });
  }
  for (const c of d.reviewComments) {
    const line = c.line ?? c.original_line ?? null;
    out.push({
      author: c.user?.login ?? "ghost", what: "commented", at: c.created_at,
      file: c.path ? (line ? `${c.path}:${line}` : c.path) : null,
      text: clip(c.body), url: c.html_url, rank: 1, reviewId: c.pull_request_review_id ?? null, state: null,
    });
  }
  for (const r of d.reviews) {
    if (!r.submitted_at || r.state === "PENDING") continue;
    // A plain COMMENTED review with no body is just the envelope of its inline comments.
    if (r.state === "COMMENTED" && !(r.body ?? "").trim()) continue;
    out.push({
      author: r.user?.login ?? "ghost", what: REVIEW_WHAT[r.state] ?? r.state.toLowerCase(), at: r.submitted_at, file: null,
      text: clip(r.body), url: r.html_url, rank: 2, reviewId: r.id, state: r.state,
    });
  }
  return out.sort((a, b) => a.at.localeCompare(b.at) || a.rank - b.rank);
}

export function classify(n: GhNotification, d: Details, viewer: string | null): Classified {
  const repo = n.repository.full_name;
  const num = numberOf(n);
  const ref = refOf(n, num);
  const title = n.subject.title;
  const all = messages(d);
  const others = all.filter((m) => !viewer || m.author.toLowerCase() !== viewer.toLowerCase());
  // The newest thing someone else said decides the kind; without one, the newest thing at all.
  const primary = others.at(-1) ?? null;
  const fallbackUrl = d.subject?.html_url ?? (n.subject.type === "CheckSuite" || n.subject.type === "WorkflowRun"
    ? `https://github.com/${repo}/actions` : apiToHtml(n.subject.url, repo));

  let kind: InboxKind;
  if (n.reason === "ci_activity" || n.subject.type === "CheckSuite" || n.subject.type === "WorkflowRun") kind = "ci";
  else if (n.reason === "mention" || n.reason === "team_mention") kind = "mention";
  else if (n.subject.type === "Issue") kind = primary && primary.what !== "opened" ? "comment" : "issue";
  else if (n.subject.type === "PullRequest" && primary) {
    kind = primary.state === "CHANGES_REQUESTED" ? "review" : primary.state === "APPROVED" ? "approved" : primary.what === "opened" ? "other" : "comment";
  } else kind = "other";

  let body = primary?.text ?? "";
  if (primary?.reviewId != null && primary.rank === 2) {
    const inline = all.filter((m) => m.rank === 1 && m.reviewId === primary.reviewId && m.file);
    const parts = inline.map((m) => `${m.file}: ${m.text}`);
    body = [body, ...parts].filter(Boolean).join("\n\n");
  }
  if (!body && kind !== "ci") body = clip(d.subject?.body);

  const author = primary?.author ?? d.subject?.user?.login ?? (kind === "ci" ? "github-actions" : "");
  const thread = all.slice(-THREAD_MAX).map(({ author, what, at, file, text }) => ({ author, what, at, file, text }));
  return { kind, repo, ref, url: primary?.url || fallbackUrl, author, title, excerpt: excerptOf(body || title), body, thread, number: num };
}
