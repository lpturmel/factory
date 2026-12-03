// HostConn implementations: `local` (Bun.spawn + node fs) and `ssh` (everything over `ssh -o BatchMode=yes`).
import { lstat, mkdir, readFile, readdir, rm, stat, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import type { ExecOptions, ExecResult, HostConn, Proc } from "../core/services.ts";
import type { Host } from "../../src/shared/model.ts";
import { runProc, shq, spawnProc } from "./proc.ts";

export function localConn(host: Host): HostConn {
  return {
    host,
    exec: (argv, opts) => runProc(argv, opts),
    spawn: (argv, opts) => spawnProc(argv, opts),
    async readFile(path) {
      try { return await readFile(path, "utf8"); } catch (e) {
        if ((e as NodeJS.ErrnoException).code === "ENOENT" || (e as NodeJS.ErrnoException).code === "EISDIR") return null;
        throw e;
      }
    },
    readBytes: (path, maxBytes) => readLocalBytes(path, maxBytes),
    async writeFile(path, text) {
      await mkdir(dirname(path), { recursive: true });
      await writeFile(path, text, "utf8");
    },
    async exists(path) { try { await stat(path); return true; } catch { return false; } },
    async listDir(path) { try { return (await readdir(path)).sort(); } catch { return []; } },
    async remove(path) { await rm(path, { recursive: true, force: true }); },
    serverUrl: (port) => `http://127.0.0.1:${port}`,
  };
}

/** A regular file's bytes, or null: missing, a symlink or anything else that isn't a regular file, or over `maxBytes`. */
export async function readLocalBytes(path: string, maxBytes: number): Promise<Uint8Array<ArrayBuffer> | null> {
  try {
    const st = await lstat(path);
    if (!st.isFile() || st.size > maxBytes) return null;
    const b = await readFile(path);
    return b.length > maxBytes ? null : new Uint8Array(b);
  } catch { return null; }
}

/** Directories prepended to PATH on ssh hosts: the factory CLI plus where harness CLIs usually live. */
export const REMOTE_PATH = "$HOME/.factory-cli:$HOME/.local/bin:$HOME/.bun/bin:/opt/homebrew/bin:/usr/local/bin:$PATH";
export const REMOTE_CLI_DIR = "~/.factory-cli";

/** The POSIX script that runs argv on the remote host. PATH in `env` is ignored: REMOTE_PATH wins. */
export function remoteScript(argv: string[], opts: ExecOptions = {}): string {
  const parts: string[] = [`export PATH="${REMOTE_PATH}"`];
  for (const [k, v] of Object.entries(opts.env ?? {})) {
    if (k === "PATH" || !/^[A-Za-z_][A-Za-z0-9_]*$/.test(k)) continue;
    parts.push(`export ${k}=${shq(v)}`);
  }
  if (opts.cwd) parts.push(`cd ${shq(opts.cwd)}`);
  parts.push(`exec ${argv.map(shq).join(" ")}`);
  return parts.join(" && ") + "\n";
}

/**
 * What ssh is given: the remote command string and what goes on its stdin.
 *
 * ssh hands the command string to the user's login shell, which may be fish, zsh, csh…, so the string
 * holds only characters that mean the same in all of them (no quotes inside quotes, no backslashes):
 * - no env: `sh -c '…'` that decodes the base64 of the POSIX script and evals it. Stdin stays free.
 * - env: `sh -s`, with the script (exports included) on stdin, so values never reach any argv
 *   (local or remote `ps`). A caller can't also pass stdin then.
 */
export function remoteInvocation(argv: string[], opts: ExecOptions = {}): { cmd: string; stdin: string | undefined } {
  const script = remoteScript(argv, opts);
  if (Object.keys(opts.env ?? {}).length) {
    if (opts.stdin !== undefined) throw new Error("ssh exec: env and stdin can't be combined (the env travels on stdin)");
    return { cmd: "sh -s", stdin: script.replace(/\n$/, " </dev/null\n") };
  }
  const b64 = Buffer.from(script, "utf8").toString("base64");
  // `base64 -d` on GNU/busybox/recent macOS; `-D` on older macOS.
  const cmd = `sh -c 'b=${b64}; s=$(echo "$b" | base64 -d 2>/dev/null || echo "$b" | base64 -D) || exit 127; eval "$s"'`;
  return { cmd, stdin: opts.stdin };
}

/** A target ssh will not mistake for an option (no leading dash, no whitespace or quotes). */
export const SSH_TARGET = /^[A-Za-z0-9_.@%+:\[\]-]+$/;

export function sshArgs(host: Host, cmd: string, extra: string[] = []): string[] {
  const target = host.ssh ?? "";
  if (!SSH_TARGET.test(target) || target.startsWith("-")) throw new Error(`host ${host.name}: bad ssh target ${JSON.stringify(target)}`);
  return ["ssh", "-o", "BatchMode=yes", "-o", "ConnectTimeout=15", ...(host.port ? ["-p", String(host.port)] : []), ...extra, target, "--", cmd];
}

/** `agentPort` is the server's agent port: the reverse tunnel and serverUrl use it. */
export function sshConn(host: Host, agentPort: () => number): HostConn {
  const exec = (argv: string[], opts: ExecOptions = {}): Promise<ExecResult> => {
    const inv = remoteInvocation(argv, opts);
    return runProc(sshArgs(host, inv.cmd), { stdin: inv.stdin, timeoutMs: opts.timeoutMs });
  };
  const sh = (script: string, args: string[], opts: ExecOptions = {}) => exec(["sh", "-c", script, "sh", ...args], opts);
  return {
    host,
    exec,
    spawn(argv, opts = {}): Proc {
      const p = agentPort();
      const inv = remoteInvocation(argv, opts);
      // The tunnel forwards the agent port only (never the UI API).
      // ExitOnForwardFailure=no: a second run on the same host reuses the first run's tunnel.
      return spawnProc(sshArgs(host, inv.cmd, ["-o", "ExitOnForwardFailure=no", "-R", `${p}:127.0.0.1:${p}`]), {
        stdin: inv.stdin, timeoutMs: opts.timeoutMs,
      });
    },
    async readFile(path) {
      const r = await sh('test -f "$1" || exit 3; cat "$1"', [path]);
      if (r.code === 3) return null;
      if (r.code !== 0) throw new Error(`ssh ${host.name}: cat ${path}: ${r.stderr.trim() || "exit " + r.code}`);
      return r.stdout.length ? r.stdout + "\n" : "";
    },
    async readBytes(path, maxBytes) {
      // base64 keeps the bytes intact through a text pipe; -h: a symlink is never followed.
      const r = await sh('test -f "$1" && ! test -h "$1" || exit 3; n=$(wc -c < "$1" | tr -d " ") || exit 3; [ "$n" -le "$2" ] || exit 4; base64 < "$1"', [path, String(maxBytes)]);
      if (r.code !== 0) return null;
      const b = Buffer.from(r.stdout.replace(/\s+/g, ""), "base64");
      return b.length > maxBytes ? null : new Uint8Array(b);
    },
    async writeFile(path, text) {
      const r = await sh('mkdir -p "$(dirname "$1")" && cat > "$1"', [path], { stdin: text });
      if (r.code !== 0) throw new Error(`ssh ${host.name}: write ${path}: ${r.stderr.trim() || "exit " + r.code}`);
    },
    async exists(path) { return (await sh('test -e "$1"', [path])).code === 0; },
    async listDir(path) {
      const r = await sh('test -d "$1" || exit 0; ls -1A "$1"', [path]);
      return r.code === 0 ? r.stdout.split("\n").filter(Boolean).sort() : [];
    },
    async remove(path) {
      const r = await sh('rm -rf -- "$1"', [path]);
      if (r.code !== 0) throw new Error(`ssh ${host.name}: rm ${path}: ${r.stderr.trim()}`);
    },
    serverUrl: (p) => `http://127.0.0.1:${p}`,
  };
}
