// Foreground supervisor: always runs Factory from `main` and automatically restarts
// whenever the self-updater finishes rebuilding after a merge into `main` (exit code 75).
import { resolve } from "node:path";
import { RESTART_EXIT_CODE } from "../server/update/index.ts";

const repoRoot = resolve(import.meta.dir, "..");
const serverEntry = resolve(repoRoot, "server/main.ts");

let child: ReturnType<typeof Bun.spawn> | null = null;
let stopping = false;

const stop = () => {
  stopping = true;
  try {
    child?.kill("SIGTERM");
  } catch {
    // ignore
  }
};
process.on("SIGINT", stop);
process.on("SIGTERM", stop);

while (!stopping) {
  child = Bun.spawn([process.execPath, serverEntry], {
    cwd: repoRoot,
    stdout: "inherit",
    stderr: "inherit",
    env: {
      ...process.env,
      FACTORY_REQUIRE_MAIN: "1",
      FACTORY_AUTO_UPDATE: "1",
    },
  });

  const code = await child.exited;
  child = null;

  if (stopping) break;
  if (code === RESTART_EXIT_CODE) {
    console.log("[factory:supervisor] Restarting Factory on updated main build…");
    continue;
  }
  process.exit(code);
}
