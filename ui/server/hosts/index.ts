// OWNER: engine agent. HostService (local + ssh). See core/services.ts.
import type { HostService, Register, Services } from "../core/services.ts";
const todo = (what: string) => () => { throw new Error(`hosts: ${what} not implemented`); };
export function createHosts(_s: Services): HostService {
  return {
    list: async () => [{ name: "local", kind: "local", label: "this Mac", status: "ok" }],
    get: async (name) => (name === "local" ? { name: "local", kind: "local", label: "this Mac", status: "ok" } : null),
    upsert: todo("upsert"), remove: todo("remove"), connect: todo("connect"), check: todo("check"),
  } as HostService;
}
export const register: Register = () => {};
