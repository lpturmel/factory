// Run state on disk: $FACTORY_HOME/runs/<project>/<run-id>/{run.md, events.jsonl, <outputs>, screenshots/<output>/<image>}.
// run.md front matter is the run (RunDoc); its body is the human log, one `- HH:MM:SS text` line per event.
import { appendFile, lstat, mkdir, readdir, readFile, stat } from "node:fs/promises";
import { join, resolve, sep } from "node:path";
import type { LaneStatus, RunEvent, RunScreenshot, RunState, RunSummary, TaskKind } from "../../src/shared/model.ts";
import { parseRunner } from "../../src/shared/model.ts";
import { nowIso, readMdOrNull, updateMd, writeMd } from "../core/md.ts";
import { SLUG } from "../core/paths.ts";

/** A run id is a single path segment: never `.`, `..`, a dot-folder or a separator. */
export const RUN_ID = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

/** Screenshots: `screenshots/<output stem>/<image>` in the worktree's out dir and in the run folder. */
export const SHOTS_DIR = "screenshots";
export const SHOT_FILE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}\.(png|jpe?g|webp|gif)$/i;
export const MAX_SHOT_BYTES = 8 * 1024 * 1024;
export const MAX_SHOTS_PER_OUTPUT = 40;

/** The image type from the file's first bytes (never from its name); null when it isn't PNG, JPEG, WebP or GIF. */
export function imageType(b: Uint8Array): string | null {
  const at = (i: number, ...xs: number[]) => xs.every((x, k) => b[i + k] === x);
  if (at(0, 0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a)) return "image/png";
  if (at(0, 0xff, 0xd8, 0xff)) return "image/jpeg";
  if (at(0, 0x52, 0x49, 0x46, 0x46) && at(8, 0x57, 0x45, 0x42, 0x50)) return "image/webp";
  if (at(0, 0x47, 0x49, 0x46, 0x38)) return "image/gif";
  return null;
}

export interface HistoryEntry {
  step: string;
  iteration: number;
  verdict: string | null;
  output: string | null;
  state: "done" | "failed" | "skipped" | "invalid";
  at: string;
  /** Script steps with on_fail: HEAD and the worktree's content id (git tree) the script ran on. */
  head?: string | null;
  content?: string | null;
}

export interface Pending { step: string; session: string | null; message: string | null }

export interface RunDoc {
  id: string;
  project: string;
  task: string;
  title: string;
  kind: TaskKind;
  state: RunState;
  runner: string;
  runner_override: string | null;
  host: string;
  step: string | null;
  iteration: number;
  max_iterations: number;
  checks: { passed: number; total: number } | null;
  branch: string | null;
  worktree: string | null;
  base_branch: string | null;
  /** What the run branched from and diffs against: `origin/<base>` for PR merge modes (fetched), else the local base. */
  base_ref?: string | null;
  sessions: Record<string, string>;
  waiting_on: { secrets?: string[]; human?: string } | null;
  pr: { number: number; url: string } | null;
  started_at: string;
  updated_at: string;
  finished_at: string | null;
  note: string;
  token: string;
  phase: "preflight" | "steps" | "merge" | "finished";
  history: HistoryEntry[];
  scores: { n: number; passed: number; total: number }[];
  secrets: { name: string; scope: string; when: "preflight" | "mid-run" }[];
  /** Secret names the preflight agent asked for (injected with the declared ones). */
  agent_secrets: string[];
  /** The preflight agent turn already ran (it is not repeated after a grant). */
  agent_secrets_checked: boolean;
  /** A human step the human approved; the loop moves past it. */
  approved: string | null;
  /** Latest verification output (its `## Checks` is the run's checklist). */
  checklist_file: string | null;
  /** A harness session to resume (with a message) before anything else at `step`. */
  pending: Pending | null;
  /** The harness turn in flight, if any. */
  active: { step: string; session: string | null; iteration: number } | null;
  /** The review lanes of the review step in flight (or last run), for one iteration; session ids to resume them. */
  lanes?: { step: string; iteration: number; /** HEAD when the lanes started: settled lanes are kept only while it stays. */ head?: string | null; items: (LaneStatus & { session: string | null })[] } | null;
  /** Spawns per output file (an agent gets two tries to write it). */
  attempts: Record<string, number>;
  feedback: number;
  cost_usd: number;
  tokens: number;
  budget_usd: number | null;
}

export class RunStore {
  private dirs = new Map<string, string>();   // run id → folder
  private seqs = new Map<string, number>();

  constructor(private root: string) {}

  dir(project: string, id: string): string {
    if (!SLUG.test(project) || !RUN_ID.test(id)) throw new Error(`bad run path ${project}/${id}`);
    const d = join(this.root, project, id);
    this.dirs.set(id, d);
    return d;
  }

  async find(id: string): Promise<string | null> {
    if (!RUN_ID.test(id)) return null;   // before the cache: nothing outside the runs root is ever served
    const known = this.dirs.get(id);
    if (known) return known;
    for (const p of await this.projects()) {
      const d = join(this.root, p, id);
      try { if ((await stat(join(d, "run.md"))).isFile()) { this.dirs.set(id, d); return d; } } catch { /* not here */ }
    }
    return null;
  }

  async projects(): Promise<string[]> {
    try { return (await readdir(this.root, { withFileTypes: true })).filter((d) => d.isDirectory() && SLUG.test(d.name)).map((d) => d.name).sort(); } catch { return []; }
  }

  /** Run ids of one project (a slug; anything else has no runs) or of all of them. */
  async ids(project?: string): Promise<string[]> {
    if (project !== undefined && !SLUG.test(project)) return [];
    const out: string[] = [];
    for (const p of project ? [project] : await this.projects()) {
      let names: string[] = [];
      try { names = (await readdir(join(this.root, p), { withFileTypes: true })).filter((d) => d.isDirectory() && RUN_ID.test(d.name)).map((d) => d.name); } catch { continue; }
      for (const n of names) { this.dirs.set(n, join(this.root, p, n)); out.push(n); }
    }
    return out;
  }

  async read(id: string): Promise<{ doc: RunDoc; body: string } | null> {
    const d = await this.find(id);
    if (!d) return null;
    const md = await readMdOrNull<RunDoc>(join(d, "run.md"));
    return md ? { doc: withDefaults(md.data), body: md.body } : null;
  }

  async create(doc: RunDoc, log: string): Promise<void> {
    const d = this.dir(doc.project, doc.id);
    await mkdir(d, { recursive: true });
    await writeMd(join(d, "run.md"), doc as unknown as Record<string, unknown>, logLine(log));
  }

  /** Read-modify-write of run.md; `log` appends a body line. */
  async update(id: string, fn: (doc: RunDoc) => void, log?: string): Promise<RunDoc> {
    const d = await this.find(id);
    if (!d) throw new Error(`no run ${id}`);
    const out = await updateMd<Record<string, unknown>>(join(d, "run.md"), (md) => {
      const doc = withDefaults(md.data as unknown as RunDoc);
      fn(doc);
      doc.updated_at = nowIso();
      const body = log ? md.body.replace(/\s*$/, "\n") + logLine(log) : md.body;
      return { data: doc as unknown as Record<string, unknown>, body: body.replace(/^\n+/, "") };
    });
    return out.data as unknown as RunDoc;
  }

  /** Appends are serialized per run so seq numbers stay strictly increasing. */
  appendEvent(id: string, ev: Omit<RunEvent, "seq">): Promise<RunEvent> {
    const prev = this.chains.get(id) ?? Promise.resolve();
    const next = prev.catch(() => {}).then(() => this.doAppend(id, ev));
    this.chains.set(id, next);
    void next.finally(() => { if (this.chains.get(id) === next) this.chains.delete(id); }).catch(() => {});
    return next;
  }
  private chains = new Map<string, Promise<unknown>>();

  private async doAppend(id: string, ev: Omit<RunEvent, "seq">): Promise<RunEvent> {
    const d = await this.find(id);
    if (!d) throw new Error(`no run ${id}`);
    let seq = this.seqs.get(id);
    if (seq === undefined) seq = (await this.events(id)).reduce((m, e) => Math.max(m, e.seq), 0);
    const full: RunEvent = { seq: seq + 1, ...ev };
    this.seqs.set(id, full.seq);
    await appendFile(join(d, "events.jsonl"), JSON.stringify(full) + "\n", "utf8");
    return full;
  }

  async events(id: string, after = 0): Promise<RunEvent[]> {
    const d = await this.find(id);
    if (!d) return [];
    let text = "";
    try { text = await readFile(join(d, "events.jsonl"), "utf8"); } catch { return []; }
    const out: RunEvent[] = [];
    for (const l of text.split("\n")) {
      if (!l.trim()) continue;
      try { const e = JSON.parse(l) as RunEvent; if (e.seq > after) out.push(e); } catch { /* torn line */ }
    }
    return out;
  }

  async files(id: string): Promise<{ name: string; size: number; mtime: string }[]> {
    const d = await this.find(id);
    if (!d) return [];
    const out: { name: string; size: number; mtime: string }[] = [];
    let names: string[] = [];
    try { names = await readdir(d); } catch { return []; }
    for (const n of names.sort()) {
      if (n === "run.md" || n === "events.jsonl" || n.startsWith(".")) continue;
      try {
        const st = await stat(join(d, n));
        if (st.isFile()) out.push({ name: n, size: st.size, mtime: st.mtime.toISOString().replace(/\.\d{3}Z$/, "Z") });
      } catch { /* raced */ }
    }
    return out;
  }

  /** One kept screenshot's bytes and type (sniffed, never from the name); null when missing or not an image. */
  async screenshot(id: string, stem: string, name: string): Promise<{ bytes: Uint8Array<ArrayBuffer>; type: string } | null> {
    const d = await this.find(id);
    if (!d || !RUN_ID.test(stem) || !SHOT_FILE.test(name)) return null;
    const file = join(d, SHOTS_DIR, stem, name);
    try {
      const st = await lstat(file);
      if (!st.isFile() || st.size > MAX_SHOT_BYTES) return null;
      const bytes = new Uint8Array(await readFile(file));
      const type = imageType(bytes);
      return type ? { bytes, type } : null;
    } catch { return null; }
  }

  /** Every kept screenshot, by output file then name. */
  async screenshots(id: string): Promise<RunScreenshot[]> {
    const d = await this.find(id);
    if (!d) return [];
    const root = join(d, SHOTS_DIR);
    const out: RunScreenshot[] = [];
    let stems: string[] = [];
    try { stems = await readdir(root); } catch { return []; }
    for (const stem of stems.sort()) {
      if (!RUN_ID.test(stem)) continue;
      let names: string[] = [];
      try { names = await readdir(join(root, stem)); } catch { continue; }
      for (const n of names.sort()) {
        if (!SHOT_FILE.test(n)) continue;
        try {
          const st = await lstat(join(root, stem, n));
          if (st.isFile()) out.push({ output: `${stem}.md`, name: n, size: st.size, mtime: st.mtime.toISOString().replace(/\.\d{3}Z$/, "Z") });
        } catch { /* raced */ }
      }
    }
    return out;
  }
}

/** `name` inside run folder `dir`, or null when it would land anywhere else. */
export function insideRun(dir: string, name: string): string | null {
  const full = resolve(dir, name);
  return full.startsWith(resolve(dir) + sep) && !full.slice(resolve(dir).length + 1).includes(sep) ? full : null;
}

function logLine(text: string): string {
  const t = new Date().toISOString().slice(11, 19);
  return `- ${t} ${text.replace(/\s*\n\s*/g, " ").trim()}\n`;
}

export function withDefaults(d: RunDoc): RunDoc {
  d.sessions ??= {};
  d.history ??= [];
  d.scores ??= [];
  d.secrets ??= [];
  d.agent_secrets ??= [];
  d.agent_secrets_checked ??= false;
  d.approved ??= null;
  d.checklist_file ??= null;
  d.attempts ??= {};
  d.pending ??= null;
  d.active ??= null;
  d.lanes ??= null;
  d.feedback ??= 0;
  d.cost_usd ??= 0;
  d.tokens ??= 0;
  d.waiting_on ??= null;
  d.pr ??= null;
  d.checks ??= null;
  d.note ??= "";
  d.phase ??= "preflight";
  d.iteration ??= 1;
  d.budget_usd ??= null;
  return d;
}

export function summarize(d: RunDoc): RunSummary {
  return {
    id: d.id,
    project: d.project,
    task: d.task,
    title: d.title ?? d.task,
    kind: d.kind,
    state: d.state,
    runner: parseRunner(d.runner) ?? { harness: "claude-code", model: "default", effort: "high" },
    host: d.host,
    step: d.step,
    iteration: d.iteration,
    max_iterations: d.max_iterations,
    checks: d.checks,
    waiting_on: d.waiting_on,
    pr: d.pr,
    started_at: d.started_at,
    updated_at: d.updated_at,
    finished_at: d.finished_at,
    note: d.note,
    cost: { usd: d.cost_usd || null, tokens: d.tokens || null },
  };
}
