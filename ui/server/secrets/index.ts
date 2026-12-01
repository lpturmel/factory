// OWNER: secrets agent. SecretService (keychain values, grants, requests, audit). See core/services.ts.
import type { Register, SecretService, Services } from "../core/services.ts";
const todo = (what: string) => () => { throw new Error(`secrets: ${what} not implemented`); };
export function createSecrets(_s: Services): SecretService {
  return { list: async () => [], upsert: todo("upsert"), remove: todo("remove"), requests: async () => [], request: todo("request"), grant: todo("grant"), deny: todo("deny"), status: async () => "missing", resolve: async () => ({}), redactor: async () => (t: string) => t, audit: async () => [] } as SecretService;
}
export const register: Register = () => {};
