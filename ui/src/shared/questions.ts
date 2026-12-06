// Pure parser and formatter for an agent step's `## Questions` section. Shared by the engine,
// the mock backend and the Run screen. No Node or DOM imports.
import type { RunQuestion, RunQuestionOption } from "./model.ts";

/** One answer in the UI: a picked option index, "other" for a custom answer, or null when untouched. */
export interface QuestionAnswer {
  choice: number | "other" | null;
  custom: string;
}

const QUESTIONS_HEADING = /^(#{1,6})\s+(?:(?:open|clarifying)\s+)?questions?\s*$/i;
const PLACEHOLDER_LINE = /^(?:[-*+]\s+)?(?:none\.?|n\/a\.?|no questions\.?|\(none\)|—|-|<[^>]+>)$/i;
const INLINE_OPTS_LINE = /^(?:\*\*)?(?:options?|choices?)(?:\*\*)?\s*:\s*(.*)$/i;
const TRAILING_OPTS = /\s*\((?:options?|choices?)\s*:\s*([^)]+)\)\s*$/i;

/** Extracts the `## Questions` section, keeping deeper subheadings (`###`, `####`) inside it. */
function questionsSection(markdown: string): string {
  const lines = markdown.split(/\r?\n/);
  let level = 0;
  let start = -1;
  let inFence = false;
  for (let i = 0; i < lines.length; i++) {
    const l = lines[i];
    if (/^\s*```/.test(l)) { inFence = !inFence; continue; }
    if (inFence) continue;
    const m = QUESTIONS_HEADING.exec(l.trim());
    if (m) { level = m[1].length; start = i + 1; break; }
  }
  if (start < 0) return "";
  const out: string[] = [];
  inFence = false;
  for (const l of lines.slice(start)) {
    if (/^\s*```/.test(l)) { inFence = !inFence; out.push(l); continue; }
    if (!inFence) {
      const h = /^(#{1,6})\s+\S/.exec(l);
      if (h && h[1].length <= level) break;
    }
    out.push(l);
  }
  return out.join("\n").trim();
}

function stripOuterBold(s: string): string {
  const t = s.trim();
  const m = /^\*\*([^*]+)\*\*$/.exec(t);
  return m ? m[1].trim() : t;
}

function cleanQuestionTitle(s: string): string {
  let t = s.trim();
  // Whole-line bold: "**1. Question?**"
  const bold = /^\*\*([\s\S]+?)\*\*$/.exec(t);
  if (bold) t = bold[1].trim();
  // Bold prefix only: "**Question 1:** Foo", "**1.** Foo", "**Q1**: Foo"
  t = t.replace(/^\*\*\s*(?:question\s*\d+|q\d+|\d+)\s*[.):]?\s*\*\*\s*[.):]?\s*/i, "").trim();
  // Plain prefix: "1. **Foo**", "Q1: Foo", "Question 1: Foo"
  t = t.replace(/^(?:question\s*\d+|q\d+|\d+)\s*[.):]\s*/i, "").trim();
  return stripOuterBold(t);
}

/** Splits an option line into `{ label, description }`, handling `**Label:** desc`, `**Label** — desc`, `**Label**: desc` and `Label — desc`. */
export function parseOption(raw: string): RunQuestionOption {
  const text = raw.trim();
  const boldColonInside = /^\*\*([^*]+?):\*\*\s+(.+)$/.exec(text);
  if (boldColonInside) {
    return { label: boldColonInside[1].trim(), description: boldColonInside[2].trim() || null };
  }
  const boldDesc = /^\*\*([^*]+?)\*\*\s*(?:[—–:]|\s+-\s+)\s*(.+)$/.exec(text);
  if (boldDesc) {
    return { label: boldDesc[1].replace(/:$/, "").trim(), description: boldDesc[2].trim() || null };
  }
  const emDash = /^(.+?)\s+(?:—|–|--)\s+(.+)$/.exec(text);
  if (emDash) {
    return { label: stripOuterBold(emDash[1]).replace(/:$/, "").trim(), description: emDash[2].trim() || null };
  }
  const hyphen = /^(.{1,80}?)\s+-\s+(.+)$/.exec(text);
  if (hyphen) {
    return { label: stripOuterBold(hyphen[1]).replace(/:$/, "").trim(), description: hyphen[2].trim() || null };
  }
  return { label: stripOuterBold(text), description: null };
}

function splitInlineOptions(raw: string): RunQuestionOption[] {
  const sep = raw.includes("|") ? /\s*\|\s*/ : raw.includes(" / ") ? /\s+\/\s+/ : /\s*,\s*/;
  const parts = raw.split(sep).map((p) => p.trim()).filter(Boolean);
  return parts.length >= 2 ? parts.map((p) => parseOption(p)) : [];
}

function isPlaceholder(s: string): boolean {
  const t = s.trim();
  return !t || PLACEHOLDER_LINE.test(t);
}

/** Finalizes one parsed question: pulls out trailing `(Options: a, b, c)` if no bullet options were found. */
function finalizeQuestion(rawQuestion: string, contextLines: string[], options: RunQuestionOption[]): RunQuestion | null {
  let question = cleanQuestionTitle(rawQuestion);
  if (isPlaceholder(question)) return null;
  const opts = options.filter((o) => !isPlaceholder(o.label));
  if (!opts.length) {
    const trailing = TRAILING_OPTS.exec(question);
    if (trailing) {
      const parsed = splitInlineOptions(trailing[1]);
      if (parsed.length) {
        opts.push(...parsed);
        question = question.slice(0, trailing.index).trim();
      }
    }
  }
  const ctx = contextLines.map((l) => l.trim()).filter((l) => l && !isPlaceholder(l)).join("\n").trim();
  return { question, ...(ctx ? { context: ctx } : {}), options: opts };
}

/** Parses one block of body lines (context + option items) beneath a question title. */
function parseBody(title: string, bodyLines: string[]): RunQuestion | null {
  const context: string[] = [];
  const options: RunQuestionOption[] = [];
  const optRe = /^\s*(?:[-*+]|[a-zA-Z][.)]|\d+[.)])\s+(.+)$/;
  let inOptions = false;
  for (const raw of bodyLines) {
    const line = raw.trimEnd();
    if (!line.trim()) continue;
    const inline = INLINE_OPTS_LINE.exec(line.trim());
    if (inline) {
      const parsed = splitInlineOptions(inline[1].trim());
      if (parsed.length) { options.push(...parsed); inOptions = true; }
      continue;
    }
    const om = optRe.exec(line);
    if (om) {
      const opt = parseOption(om[1]);
      if (!isPlaceholder(opt.label)) { options.push(opt); inOptions = true; }
      continue;
    }
    if (inOptions && options.length && /^\s{2,}\S/.test(line)) {
      const last = options[options.length - 1];
      last.description = last.description ? `${last.description} ${line.trim()}` : line.trim();
    } else if (!inOptions) {
      context.push(line.trim());
    }
  }
  return finalizeQuestion(title, context, options);
}

const SUBHEAD_RE = /^#{2,6}\s+(.+)$/;
const NUMBERED_Q_RE = /^(?:\*\*\s*)?(?:(?:question\s*\d+|q\d+|\d+)\s*[.):]\s*(?:\*\*\s*)?|(?:question\s*\d+|q\d+)\s*\*\*\s*[.):]\s*)(.+)$/i;
const TOP_BULLET_RE = /^[-*+]\s+(.+)$/;

/**
 * Parses an agent output's `## Questions` section into structured questions with optional choices.
 * Supports subheadings (`### 1. ...`), numbered / `Q1:` / bold-numbered items with indented or
 * unindented option bullets, top-level bullet questions with indented sub-bullets, and single
 * paragraph questions followed by option bullets. Returns `[]` when absent or empty ("None").
 */
export function parseQuestions(markdown: string): RunQuestion[] {
  const body = questionsSection(markdown);
  if (!body || isPlaceholder(body)) return [];
  const lines = body.split(/\r?\n/);

  // 1. Subheadings (`### ...`) inside `## Questions`.
  if (lines.some((l) => SUBHEAD_RE.test(l.trim()))) {
    const blocks: { title: string; body: string[] }[] = [];
    for (const l of lines) {
      const m = SUBHEAD_RE.exec(l.trim());
      if (m) blocks.push({ title: m[1], body: [] });
      else if (blocks.length) blocks[blocks.length - 1].body.push(l);
    }
    return blocks.map((b) => parseBody(b.title, b.body)).filter((q): q is RunQuestion => q !== null);
  }

  // 2. Top-level numbered / Q1: / **1. ...** items.
  if (lines.some((l) => !/^\s{2,}/.test(l) && NUMBERED_Q_RE.test(l.trim()))) {
    const blocks: { title: string; body: string[] }[] = [];
    for (const l of lines) {
      const indented = /^\s{2,}/.test(l);
      if (!indented && NUMBERED_Q_RE.test(l.trim())) {
        blocks.push({ title: l.trim(), body: [] });
      } else if (blocks.length) {
        blocks[blocks.length - 1].body.push(l);
      }
    }
    return blocks.map((b) => parseBody(b.title, b.body)).filter((q): q is RunQuestion => q !== null);
  }

  // 3. Top-level bullet questions (e.g. `- Question?\n  - Option A\n  - Option B`) when the first non-empty line is a bullet.
  const firstNonEmpty = lines.find((l) => l.trim().length > 0) ?? "";
  if (TOP_BULLET_RE.test(firstNonEmpty)) {
    const blocks: { title: string; body: string[] }[] = [];
    for (const l of lines) {
      const m = TOP_BULLET_RE.exec(l);
      if (m) blocks.push({ title: m[1], body: [] });
      else if (blocks.length) blocks[blocks.length - 1].body.push(l);
    }
    return blocks.map((b) => parseBody(b.title, b.body)).filter((q): q is RunQuestion => q !== null);
  }

  // 4. Plain prose question(s) optionally followed by option bullets.
  const firstIdx = lines.findIndex((l) => l.trim().length > 0);
  if (firstIdx < 0) return [];
  const q = parseBody(lines[firstIdx], lines.slice(firstIdx + 1));
  return q ? [q] : [];
}

/** Creates an initial unanswered draft array for `questions`. */
export function emptyAnswers(questions: RunQuestion[]): QuestionAnswer[] {
  return questions.map((q) => ({ choice: q.options.length ? null : "other", custom: "" }));
}

/** The concrete answer text for one question, or null when not yet answered. */
export function resolvedAnswer(q: RunQuestion, a: QuestionAnswer | undefined): string | null {
  if (!a) return null;
  if (!q.options.length || a.choice === "other") {
    const t = a.custom.trim();
    return t ? t : null;
  }
  if (typeof a.choice === "number" && a.choice >= 0 && a.choice < q.options.length) {
    const opt = q.options[a.choice];
    return opt.description ? `${opt.label} — ${opt.description}` : opt.label;
  }
  return null;
}

/** Number of questions with a non-empty answer. */
export function answeredCount(questions: RunQuestion[], answers: QuestionAnswer[]): number {
  let n = 0;
  for (let i = 0; i < questions.length; i++) if (resolvedAnswer(questions[i], answers[i])) n++;
  return n;
}

/** Formats picked options and custom answers into a clear feedback message for the resumed agent. */
export function formatQuestionAnswers(questions: RunQuestion[], answers: QuestionAnswer[], extraNote = ""): string {
  const entries: { index: number; question: string; answer: string }[] = [];
  for (let i = 0; i < questions.length; i++) {
    const ans = resolvedAnswer(questions[i], answers[i]);
    if (ans) entries.push({ index: i + 1, question: questions[i].question, answer: ans });
  }
  const note = extraNote.trim();
  if (!entries.length) return note;
  const lines: string[] = [];
  if (questions.length === 1) {
    lines.push(`**Question:** ${entries[0].question}`, `**Answer:** ${entries[0].answer}`);
  } else {
    lines.push("Answers to your questions:", "");
    for (const e of entries) {
      lines.push(`${e.index}. **${e.question}**`, `   ${e.answer}`);
    }
    if (entries.length < questions.length) {
      lines.push("", "For any unanswered question above, pick the safest conservative default and proceed.");
    }
  }
  if (note) lines.push("", note);
  return lines.join("\n");
}
