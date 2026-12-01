// OWNER: inbox+usage agent. UsageService (per-harness limits). See core/services.ts.
import type { Register, Services, UsageService } from "../core/services.ts";
export function createUsage(_s: Services): UsageService {
  return { report: async () => ({ harnesses: [], byProject: [] }), refresh: async () => ({ harnesses: [], byProject: [] }), observe: () => {}, start: () => {}, stop: () => {} };
}
export const register: Register = () => {};
