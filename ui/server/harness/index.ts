// OWNER: engine agent. Harness adapters (claude-code, codex, antigravity). See core/services.ts.
import type { HarnessRegistry, Register, Services } from "../core/services.ts";
const todo = (what: string) => () => { throw new Error(`harness: ${what} not implemented`); };
export function createHarnesses(_s: Services): HarnessRegistry {
  return { get: todo("get"), ids: () => ["claude-code", "codex", "antigravity"], list: async () => [], parseRunner: () => null, formatRunner: (r) => `${r.harness}/${r.model}/${r.effort}` } as HarnessRegistry;
}
export const register: Register = () => {};
