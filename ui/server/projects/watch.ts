// Watches each local project's `.factory/` so hand edits reach the browser as bus events.
// ssh projects aren't watched; their changes show on the next fetch.
import { existsSync, watch, type FSWatcher } from "node:fs";
import type { Bus } from "../core/bus.ts";
import { SLUG } from "../core/paths.ts";

interface Entry { dir: string; watcher: FSWatcher; timer: ReturnType<typeof setTimeout> | null; files: Set<string> }

/** Paths under `.factory/` the app doesn't care about (run worktrees, step scratch, temp files). */
const IGNORED = /^(worktrees|run)(\/|$)|(^|\/)\.[^/]*\.tmp$|(^|\/)\.DS_Store$/;

export class Watchers {
  private map = new Map<string, Entry>();
  constructor(private bus: Bus, private debounceMs = 150) {}

  /** Starts (or keeps) a watcher on `dir` for `project`. A missing folder is skipped quietly. */
  ensure(project: string, dir: string): void {
    const cur = this.map.get(project);
    if (cur && cur.dir === dir) return;
    if (cur) this.close(project);
    if (!existsSync(dir)) return;
    let watcher: FSWatcher;
    try {
      watcher = watch(dir, { recursive: true, persistent: false }, (_ev, name) => this.touch(project, name == null ? null : String(name)));
    } catch { return; }
    watcher.on("error", () => { this.close(project); this.bus.emit({ type: "project", project }); });
    this.map.set(project, { dir, watcher, timer: null, files: new Set() });
  }

  /** Keeps exactly these projects watched. */
  sync(want: { project: string; dir: string }[]): void {
    const keep = new Set(want.map((w) => w.project));
    for (const p of [...this.map.keys()]) if (!keep.has(p)) this.close(p);
    for (const w of want) this.ensure(w.project, w.dir);
  }

  close(project: string): void {
    const e = this.map.get(project);
    if (!e) return;
    this.map.delete(project);
    if (e.timer) clearTimeout(e.timer);
    try { e.watcher.close(); } catch { /* already closed */ }
  }

  closeAll(): void { for (const p of [...this.map.keys()]) this.close(p); }

  watched(): string[] { return [...this.map.keys()]; }

  private touch(project: string, name: string | null): void {
    const e = this.map.get(project);
    if (!e) return;
    const rel = name?.split("\\").join("/") ?? "";
    if (rel && IGNORED.test(rel)) return;
    e.files.add(rel);
    if (e.timer) clearTimeout(e.timer);
    e.timer = setTimeout(() => this.flush(project), this.debounceMs);
  }

  private flush(project: string): void {
    const e = this.map.get(project);
    if (!e) return;
    e.timer = null;
    const files = [...e.files];
    e.files.clear();
    if (!existsSync(e.dir)) {
      // The folder went away (deleted or moved): stop watching; the next sync re-attaches if it returns.
      this.close(project);
      this.bus.emit({ type: "project", project });
      return;
    }
    let projectChanged = false;
    const tasks = new Set<string>();
    for (const f of files) {
      const m = /^backlog\/([^/]+)\.md$/.exec(f);
      if (m && SLUG.test(m[1])) tasks.add(m[1]);
      else projectChanged = true;
    }
    for (const t of tasks) this.bus.emit({ type: "task", project, task: t });
    // Card counts live on the project too, so a task change also refreshes the project.
    if (projectChanged || tasks.size) this.bus.emit({ type: "project", project });
  }
}
