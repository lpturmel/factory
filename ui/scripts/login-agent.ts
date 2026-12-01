// Runs the factory app when you log in (macOS LaunchAgent).
//
//   bun run login:install     build the app, write the LaunchAgent, (re)start it
//   bun run login:status      is it loaded and answering?
//   bun run login:uninstall   stop it and remove the LaunchAgent
//
// The agent runs `bun server/main.ts` from this folder, which serves the built app
// and the API on $FACTORY_HOST:$FACTORY_PORT (default 0.0.0.0:4317, answering only loopback and
// Tailscale peers, so http://<tailscale-ip>:4317 works from your tailnet). It restarts
// if it crashes. It also keeps itself current: about once a minute it fetches this checkout's
// upstream and, after a merge, fast-forwards, rebuilds and restarts (server/update/index.ts).
// It leaves the checkout alone while it has uncommitted changes or local commits, and waits for
// running runs to finish. Install with FACTORY_AUTO_UPDATE=0 to turn that off.
// FACTORY_HOME, FACTORY_PORT, FACTORY_AGENT_PORT, FACTORY_HOST and FACTORY_ALLOWED_HOSTS, if set when
// you install, are baked into the agent.
// (Agents reach the server on FACTORY_AGENT_PORT, default FACTORY_PORT + 1.)
// The working directory is "/" on purpose: under launchd, a process whose cwd is inside
// the project folder blocked forever in getcwd() at startup. The server uses absolute paths.

import { existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { homedir, platform, userInfo } from "node:os";
import { join } from "node:path";

const LABEL = "dev.factory.dashboard";
const root = join(import.meta.dir, "..");
const plistPath = join(homedir(), "Library", "LaunchAgents", `${LABEL}.plist`);
const logPath = join(homedir(), "Library", "Logs", "factory-dashboard.log");
const port = process.env.FACTORY_PORT ?? "4317";
const domain = `gui/${userInfo().uid}`;
const url = `http://127.0.0.1:${port}/`;

const esc = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

function plist(): string {
  // launchd starts with a bare PATH, but the server spawns harness CLIs (claude lives in
  // ~/.local/bin, codex and gh in Homebrew), git and python3. Keep the usual install dirs first,
  // then whatever else was on PATH when you installed, so a CLI found in your shell is found here.
  const dirs = [
    join(homedir(), ".bun", "bin"), join(homedir(), ".local", "bin"), "/opt/homebrew/bin", "/usr/local/bin",
    ...(process.env.PATH ?? "").split(":"), "/usr/bin", "/bin", "/usr/sbin", "/sbin",
  ].filter((d) => d.startsWith("/"));
  const env: Record<string, string> = {
    FACTORY_PORT: port,
    FACTORY_AUTO_UPDATE: process.env.FACTORY_AUTO_UPDATE === "0" ? "0" : "1",
    PATH: [...new Set(dirs)].join(":"),
  };
  if (process.env.FACTORY_HOME) env.FACTORY_HOME = process.env.FACTORY_HOME;
  if (process.env.FACTORY_AGENT_PORT) env.FACTORY_AGENT_PORT = process.env.FACTORY_AGENT_PORT;
  if (process.env.FACTORY_HOST) env.FACTORY_HOST = process.env.FACTORY_HOST;
  if (process.env.FACTORY_ALLOWED_HOSTS) env.FACTORY_ALLOWED_HOSTS = process.env.FACTORY_ALLOWED_HOSTS;
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>${LABEL}</string>
  <key>ProgramArguments</key>
  <array>
    <string>${esc(process.execPath)}</string>
    <string>${esc(join(root, "server", "main.ts"))}</string>
  </array>
  <key>WorkingDirectory</key><string>/</string>
  <key>EnvironmentVariables</key>
  <dict>
${Object.entries(env).map(([k, v]) => `    <key>${k}</key><string>${esc(v)}</string>`).join("\n")}
  </dict>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><dict><key>SuccessfulExit</key><false/></dict>
  <key>ThrottleInterval</key><integer>10</integer>
  <key>StandardOutPath</key><string>${esc(logPath)}</string>
  <key>StandardErrorPath</key><string>${esc(logPath)}</string>
</dict>
</plist>
`;
}

function launchctl(...args: string[]): { code: number; out: string } {
  const p = Bun.spawnSync(["launchctl", ...args], { stdout: "pipe", stderr: "pipe" });
  return { code: p.exitCode ?? 1, out: p.stdout.toString() + p.stderr.toString() };
}

async function answering(tries = 30): Promise<boolean> {
  for (let i = 0; i < tries; i++) {
    try { if ((await fetch(url)).ok) return true; } catch { /* not up yet */ }
    await Bun.sleep(200);
  }
  return false;
}

async function install(): Promise<void> {
  console.log("Building the app…");
  const build = Bun.spawnSync(["bun", "run", "build"], { cwd: root, stdout: "inherit", stderr: "inherit" });
  if (build.exitCode !== 0) throw new Error("build failed");

  mkdirSync(join(homedir(), "Library", "LaunchAgents"), { recursive: true });
  mkdirSync(join(homedir(), "Library", "Logs"), { recursive: true });
  launchctl("bootout", `${domain}/${LABEL}`); // fine if it wasn't loaded
  writeFileSync(plistPath, plist());
  // bootout returns before launchd has fully unloaded the old job, and a bootstrap in
  // that window fails ("Input/output error"). Retry for a few seconds.
  let boot = launchctl("bootstrap", domain, plistPath);
  for (let i = 0; boot.code !== 0 && i < 10; i++) {
    await Bun.sleep(500);
    boot = launchctl("bootstrap", domain, plistPath);
  }
  if (boot.code !== 0) throw new Error(`launchctl bootstrap failed: ${boot.out.trim()}`);
  launchctl("kickstart", "-k", `${domain}/${LABEL}`);

  if (await answering()) console.log(`Installed. The factory starts at login and is running now: ${url}`);
  else console.log(`Installed, but ${url} isn't answering yet. Check ${logPath}`);
  console.log(`LaunchAgent: ${plistPath}\nLog: ${logPath}`);
}

async function status(): Promise<void> {
  const p = launchctl("print", `${domain}/${LABEL}`);
  if (p.code !== 0) { console.log("Not installed (no LaunchAgent loaded). Run: bun run login:install"); return; }
  const state = /state = (\S+)/.exec(p.out)?.[1] ?? "unknown";
  const pid = /pid = (\d+)/.exec(p.out)?.[1];
  console.log(`LaunchAgent ${LABEL}: ${state}${pid ? ` (pid ${pid})` : ""}`);
  console.log(`${url}: ${(await answering(3)) ? "answering" : "not answering"}`);
  console.log(`Log: ${logPath}`);
}

function uninstall(): void {
  launchctl("bootout", `${domain}/${LABEL}`);
  if (existsSync(plistPath)) rmSync(plistPath);
  console.log(`Removed. The factory no longer starts at login. (Log kept at ${logPath})`);
}

if (platform() !== "darwin") {
  console.error("Login start is set up with a macOS LaunchAgent; this machine isn't macOS.");
  process.exit(1);
}

const cmd = process.argv[2];
if (cmd === "install") await install();
else if (cmd === "uninstall") uninstall();
else if (cmd === "status") await status();
else { console.error("usage: bun scripts/login-agent.ts install|status|uninstall"); process.exit(1); }
