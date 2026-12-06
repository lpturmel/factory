// Installs/manages Factory v4 as a macOS LaunchAgent that ALWAYS runs from `main`
// and automatically rebuilds & restarts whenever new commits merge into `main`.
//
//   bun run login:install     verify main, build UI, install & start LaunchAgent
//   bun run login:status      check LaunchAgent state and HTTP health
//   bun run login:uninstall   stop and remove LaunchAgent

import { existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { homedir, platform, userInfo } from "node:os";
import { join, resolve } from "node:path";

const LABEL = "dev.factory.dashboard";
const repoRoot = resolve(import.meta.dir, "..");
const plistPath = join(homedir(), "Library", "LaunchAgents", `${LABEL}.plist`);
const logPath = join(homedir(), "Library", "Logs", "factory-dashboard.log");
const port = process.env.FACTORY_PORT ?? "4317";
const host = process.env.FACTORY_HOST ?? "0.0.0.0";
const domain = `gui/${userInfo().uid}`;
const url = `http://${host === "0.0.0.0" ? "127.0.0.1" : host}:${port}/`;

const esc = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

function buildPlist(): string {
  const pathDirs = [
    join(homedir(), ".bun", "bin"),
    join(homedir(), ".local", "bin"),
    "/opt/homebrew/bin",
    "/usr/local/bin",
    ...(process.env.PATH ?? "").split(":"),
    "/usr/bin",
    "/bin",
    "/usr/sbin",
    "/sbin",
  ].filter((d) => d.startsWith("/"));

  const env: Record<string, string> = {
    FACTORY_PORT: port,
    FACTORY_HOST: host,
    FACTORY_REQUIRE_MAIN: "1",
    FACTORY_AUTO_UPDATE: process.env.FACTORY_AUTO_UPDATE === "0" ? "0" : "1",
    PATH: [...new Set(pathDirs)].join(":"),
  };
  if (process.env.FACTORY_HOME) env.FACTORY_HOME = process.env.FACTORY_HOME;
  if (process.env.FACTORY_ALLOWED_HOSTS) env.FACTORY_ALLOWED_HOSTS = process.env.FACTORY_ALLOWED_HOSTS;

  // WorkingDirectory is "/" on purpose: launchd jobs whose cwd is inside ~/dev2 can stall in getcwd().
  // Factory uses absolute paths derived from import.meta.dir.
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>${LABEL}</string>
  <key>ProgramArguments</key>
  <array>
    <string>${esc(process.execPath)}</string>
    <string>${esc(join(repoRoot, "server", "main.ts"))}</string>
  </array>
  <key>WorkingDirectory</key><string>/</string>
  <key>EnvironmentVariables</key>
  <dict>
${Object.entries(env)
  .map(([k, v]) => `    <key>${k}</key><string>${esc(v)}</string>`)
  .join("\n")}
  </dict>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><dict><key>SuccessfulExit</key><false/></dict>
  <key>ThrottleInterval</key><integer>5</integer>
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
    try {
      if ((await fetch(url)).ok) return true;
    } catch {
      // not up yet
    }
    await Bun.sleep(200);
  }
  return false;
}

async function install(): Promise<void> {
  // Enforce running from `main`
  const br = Bun.spawnSync(["git", "-C", repoRoot, "symbolic-ref", "--short", "-q", "HEAD"], { stdout: "pipe", stderr: "pipe" });
  const branch = br.stdout.toString().trim();
  if (branch !== "main") {
    console.error(`Refusing to install LaunchAgent from branch '${branch || "detached HEAD"}'. Switch to 'main' first.`);
    process.exit(1);
  }

  console.log("Building Factory v4 from main…");
  const build = Bun.spawnSync(["bun", "run", "build"], { cwd: repoRoot, stdout: "inherit", stderr: "inherit" });
  if (build.exitCode !== 0) throw new Error("build failed");

  mkdirSync(join(homedir(), "Library", "LaunchAgents"), { recursive: true });
  mkdirSync(join(homedir(), "Library", "Logs"), { recursive: true });
  launchctl("bootout", `${domain}/${LABEL}`);
  writeFileSync(plistPath, buildPlist(), "utf8");

  let boot = launchctl("bootstrap", domain, plistPath);
  for (let i = 0; boot.code !== 0 && i < 10; i++) {
    await Bun.sleep(500);
    boot = launchctl("bootstrap", domain, plistPath);
  }
  if (boot.code !== 0) throw new Error(`launchctl bootstrap failed: ${boot.out.trim()}`);
  launchctl("kickstart", "-k", `${domain}/${LABEL}`);

  if (await answering()) {
    console.log(`Installed & running from main: ${url}`);
  } else {
    console.log(`Installed, but ${url} is not answering yet. Check ${logPath}`);
  }
  console.log(`LaunchAgent: ${plistPath}\nLog: ${logPath}`);
}

async function status(): Promise<void> {
  const p = launchctl("print", `${domain}/${LABEL}`);
  if (p.code !== 0) {
    console.log("Not installed. Run: bun run login:install");
    return;
  }
  const state = /state = (\S+)/.exec(p.out)?.[1] ?? "unknown";
  const pid = /pid = (\d+)/.exec(p.out)?.[1];
  console.log(`LaunchAgent ${LABEL}: ${state}${pid ? ` (pid ${pid})` : ""}`);
  console.log(`${url}: ${(await answering(3)) ? "answering" : "not answering"}`);
  console.log(`Log: ${logPath}`);
}

function uninstall(): void {
  launchctl("bootout", `${domain}/${LABEL}`);
  if (existsSync(plistPath)) rmSync(plistPath);
  console.log(`Removed LaunchAgent ${LABEL}.`);
}

if (platform() !== "darwin") {
  console.error("LaunchAgent installation is macOS-only. Use `bun run start:watch` on other platforms.");
  process.exit(1);
}

const cmd = process.argv[2];
if (cmd === "install") await install();
else if (cmd === "status") await status();
else if (cmd === "uninstall") uninstall();
else {
  console.error("usage: bun scripts/login-agent.ts install|status|uninstall");
  process.exit(1);
}
