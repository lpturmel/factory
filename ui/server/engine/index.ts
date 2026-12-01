// OWNER: engine agent. EngineService (preflight, worktrees, steps, goal loop, runs). See core/services.ts.
import type { EngineService, Register, Services } from "../core/services.ts";
const todo = (what: string) => () => { throw new Error(`engine: ${what} not implemented`); };
export function createEngine(_s: Services): EngineService {
  return { preflight: todo("preflight"), dispatch: todo("dispatch"), list: async () => [], get: async () => null, events: async () => [], readOutput: todo("readOutput"), pause: todo("pause"), resume: todo("resume"), cancel: todo("cancel"), approve: todo("approve"), reject: todo("reject"), message: todo("message"), onSecretsChanged: async () => {}, start: async () => {}, checklist: async () => [], runForToken: async () => null } as EngineService;
}
export const register: Register = () => {};
