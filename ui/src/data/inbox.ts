// Pure inbox helpers: filters and kind labels.
import type { InboxItem, InboxKind } from "../shared/model.ts";

export type InboxFilter = "all" | "unread" | "reviews" | "comments" | "issues" | "mentions" | "ci" | "done";

export const INBOX_FILTERS: { key: InboxFilter; label: string }[] = [
  { key: "all", label: "All" },
  { key: "unread", label: "Unread" },
  { key: "reviews", label: "Reviews" },
  { key: "comments", label: "Comments" },
  { key: "issues", label: "Issues" },
  { key: "mentions", label: "Mentions" },
  { key: "ci", label: "CI" },
  { key: "done", label: "Done" },
];

const KINDS: Partial<Record<InboxFilter, InboxKind[]>> = {
  reviews: ["review", "approved"], comments: ["comment"], issues: ["issue"], mentions: ["mention"], ci: ["ci"],
};

/** Done items only show under "Done"; every other filter hides them. */
export function inboxMatches(i: InboxItem, f: InboxFilter): boolean {
  if (f === "done") return i.done;
  if (i.done) return false;
  if (f === "all") return true;
  if (f === "unread") return i.unread;
  return KINDS[f]?.includes(i.kind) ?? false;
}

export const sortInbox = (items: InboxItem[]): InboxItem[] => [...items].sort((a, b) => b.updated_at.localeCompare(a.updated_at));

export const INBOX_KIND: Record<InboxKind, { label: string; tone: "warn" | "ok" | "run" | "goal" | "attn" | "mute" }> = {
  review: { label: "Changes requested", tone: "warn" },
  approved: { label: "Approved", tone: "ok" },
  comment: { label: "Comment", tone: "run" },
  issue: { label: "New issue", tone: "goal" },
  mention: { label: "Mention", tone: "attn" },
  ci: { label: "CI", tone: "attn" },
  other: { label: "Notification", tone: "mute" },
};
