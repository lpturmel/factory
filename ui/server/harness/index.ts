// HarnessRegistry: one adapter per agent CLI (claude-code, codex, antigravity). Adapters are pure:
// they build argv and parse stdout lines; the engine runs them through a HostConn.
import type { HarnessId, HarnessInfo } from "../../src/shared/model.ts";
import { formatRunner, HARNESS_IDS, parseRunner } from "../../src/shared/model.ts";
import { notFound } from "../core/http.ts";
import type { Harness, HarnessRegistry, Register, Services } from "../core/services.ts";
import { antigravityHarness } from "./antigravity.ts";
import { claudeHarness } from "./claude.ts";
import { codexHarness } from "./codex.ts";

export { claudeHarness } from "./claude.ts";
export { codexHarness } from "./codex.ts";
export { antigravityHarness, readAntigravityConfig } from "./antigravity.ts";

const DETECT_TTL_MS = 60_000;

/** `overrides` replaces adapters (tests wire a fake harness this way). */
export function createHarnesses(s: Services, overrides: Partial<Record<HarnessId, Harness>> = {}): HarnessRegistry {
  const adapters: Record<HarnessId, Harness> = {
    "claude-code": overrides["claude-code"] ?? claudeHarness(),
    codex: overrides.codex ?? codexHarness(),
    antigravity: overrides.antigravity ?? antigravityHarness(s.paths.settings),
  };
  let cache: { at: number; list: HarnessInfo[] } | null = null;

  return {
    get(id) {
      const h = adapters[id];
      if (!h) throw notFound(`no harness ${id}`);
      return h;
    },
    ids: () => [...HARNESS_IDS],
    async list() {
      if (cache && Date.now() - cache.at < DETECT_TTL_MS) return cache.list;
      const conn = await s.hosts.connect("local");
      const list = await Promise.all(HARNESS_IDS.map(async (id) => {
        const h = adapters[id];
        const r = await conn.exec(h.versionCommand(), { timeoutMs: 15_000 }).catch(() => ({ code: 1 }));
        return h.info(r.code === 0);
      }));
      cache = { at: Date.now(), list };
      return list;
    },
    parseRunner: (x) => parseRunner(x),
    formatRunner: (r) => formatRunner(r),
  };
}

export const register: Register = (r, s) => {
  r.get("/api/harnesses", () => s.harnesses.list());
};
