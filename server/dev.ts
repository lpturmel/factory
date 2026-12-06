export {};

// Dev runner: starts the Bun API server + Vite dev server side-by-side.
const serverProc = Bun.spawn(["bun", "--watch", "server/main.ts"], {
  stdout: "inherit",
  stderr: "inherit",
  env: { ...process.env },
});

const viteProc = Bun.spawn(["bunx", "vite"], {
  stdout: "inherit",
  stderr: "inherit",
  env: { ...process.env },
});

const shutdown = () => {
  try { serverProc.kill("SIGTERM"); } catch { /* ignore */ }
  try { viteProc.kill("SIGTERM"); } catch { /* ignore */ }
  process.exit(0);
};

process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);

await Promise.race([serverProc.exited, viteProc.exited]);
shutdown();
