// HostConn implementations: `local` (Bun.spawn + node fs) and `ssh` (everything over `ssh -o BatchMode=yes`).
import { mkdir, readFile, readdir, rm, stat, writeFile } from "node:fs/promises";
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

/** Directories prepended to PATH on ssh hosts: the factory CLI plus where harness CLIs usually live. */
export const REMOTE_PATH = "$HOME/.factory-cli:$HOME/.local/bin:$HOME/.bun/bin:/opt/homebrew/bin:/usr/local/bin:$PATH";
export const REMOTE_CLI_DIR = "~/.factory-cli";

/** The one command string ssh hands to the remote shell. PATH in `env` is ignored: REMOTE_PATH wins. */
export function remoteCommand(argv: string[], opts: ExecOptions = {}): string {
  const parts: string[] = [`export PATH="${REMOTE_PATH}"`];
  for (const [k, v] of Object.entries(opts.env ?? {})) {
    if (k === "PATH" || !/^[A-Za-z_][A-Za-z0-9_]*$/.test(k)) continue;
    parts.push(`export ${k}=${shq(v)}`);
  }
  if (opts.cwd) parts.push(`cd ${shq(opts.cwd)}`);
  parts.push(`exec ${argv.map(shq).join(" ")}`);
  return parts.join(" && ");
}

/** A target ssh will not mistake for an option (no leading dash, no whitespace or quotes). */
export const SSH_TARGET = /^[A-Za-z0-9_.@%+:\[\]-]+$/;

export function sshArgs(host: Host, cmd: string, extra: string[] = []): string[] {
  const target = host.ssh ?? "";
  if (!SSH_TARGET.test(target) || target.startsWith("-")) throw new Error(`host ${host.name}: bad ssh target ${JSON.stringify(target)}`);
  return ["ssh", "-o", "BatchMode=yes", "-o", "ConnectTimeout=15", ...(host.port ? ["-p", String(host.port)] : []), ...extra, target, "--", cmd];
}

export function sshConn(host: Host, port: () => number): HostConn {
  const exec = (argv: string[], opts: ExecOptions = {}): Promise<ExecResult> =>
    runProc(sshArgs(host, remoteCommand(argv, opts)), { stdin: opts.stdin, timeoutMs: opts.timeoutMs });
  const sh = (script: string, args: string[], opts: ExecOptions = {}) => exec(["sh", "-c", script, "sh", ...args], opts);
  return {
    host,
    exec,
    spawn(argv, opts = {}): Proc {
      const p = port();
      // ExitOnForwardFailure=no: a second run on the same host reuses the first run's tunnel.
      return spawnProc(sshArgs(host, remoteCommand(argv, opts), ["-o", "ExitOnForwardFailure=no", "-R", `${p}:127.0.0.1:${p}`]), {
        stdin: opts.stdin, timeoutMs: opts.timeoutMs,
      });
    },
    async readFile(path) {
      const r = await sh('test -f "$1" || exit 3; cat "$1"', [path]);
      if (r.code === 3) return null;
      if (r.code !== 0) throw new Error(`ssh ${host.name}: cat ${path}: ${r.stderr.trim() || "exit " + r.code}`);
      return r.stdout.length ? r.stdout + "\n" : "";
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
