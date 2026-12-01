// The `gh` CLI as the inbox's only way to talk to GitHub. Injectable so tests run on fixtures.
export interface GhResult { code: number; stdout: string; stderr: string }
/** Runs `gh <args>`. Must resolve (never reject) with code 127 when gh is not installed. */
export type GhRunner = (args: string[]) => Promise<GhResult>;

export const defaultGh: GhRunner = async (args) => {
  try {
    const p = Bun.spawn(["gh", ...args], {
      stdout: "pipe", stderr: "pipe", stdin: "ignore",
      env: { ...process.env, GH_PROMPT_DISABLED: "1", NO_COLOR: "1", GH_NO_UPDATE_NOTIFIER: "1" },
    });
    const timer = setTimeout(() => p.kill(), 30_000);
    const [stdout, stderr, code] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited]);
    clearTimeout(timer);
    return { code, stdout, stderr };
  } catch (e) {
    const err = e as NodeJS.ErrnoException;
    return { code: 127, stdout: "", stderr: err.code === "ENOENT" ? "gh: command not found" : String(err.message ?? e) };
  }
};

export class GhError extends Error {
  constructor(message: string, readonly fatal: boolean) { super(message); }
}

/** A short, user-facing reason for a failed gh call. `fatal` means the whole sync can't proceed. */
export function ghFailure(r: GhResult): GhError {
  const err = r.stderr.trim();
  if (r.code === 127 || /command not found|executable file not found|ENOENT/i.test(err)) {
    return new GhError("GitHub CLI (gh) is not installed. Install it and run `gh auth login`.", true);
  }
  if (/gh auth login|not logged in|authentication|HTTP 401|Bad credentials/i.test(err)) {
    return new GhError("gh is not authenticated. Run `gh auth login`.", true);
  }
  const line = err.split(/\r?\n/).find((l) => l.trim()) ?? `exit ${r.code}`;
  return new GhError(`gh: ${line.slice(0, 200)}`, false);
}

/** `gh api --paginate` prints one JSON document per page back to back (`[...][...]`); split and parse them all. */
export function parseJsonStream(text: string): unknown[] {
  const out: unknown[] = [];
  let depth = 0, start = -1, inStr = false, esc = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (inStr) {
      if (esc) esc = false;
      else if (ch === "\\") esc = true;
      else if (ch === "\"") inStr = false;
      continue;
    }
    if (ch === "\"") { inStr = true; continue; }
    if (ch === "[" || ch === "{") { if (depth === 0) start = i; depth++; continue; }
    if (ch === "]" || ch === "}") {
      depth--;
      if (depth === 0 && start >= 0) { out.push(JSON.parse(text.slice(start, i + 1))); start = -1; }
    }
  }
  return out;
}

/** Calls `gh api` and returns the parsed body; paginated array endpoints are flattened. */
export async function ghApi<T>(gh: GhRunner, path: string, opts: { paginate?: boolean; method?: string } = {}): Promise<T> {
  const args = ["api"];
  if (opts.method) args.push("-X", opts.method);
  if (opts.paginate) args.push("--paginate");
  args.push(path);
  const r = await gh(args);
  if (r.code !== 0) throw ghFailure(r);
  if (!r.stdout.trim()) return (opts.paginate ? [] : null) as T;
  if (!opts.paginate) return JSON.parse(r.stdout) as T;
  const pages = parseJsonStream(r.stdout);
  return (pages.every(Array.isArray) ? pages.flat() : pages[0]) as T;
}
