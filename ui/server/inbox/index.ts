// OWNER: inbox+usage agent. InboxService (GitHub notifications via gh). See core/services.ts.
import type { InboxService, Register, Services } from "../core/services.ts";
const todo = (what: string) => () => { throw new Error(`inbox: ${what} not implemented`); };
export function createInbox(_s: Services): InboxService {
  return { list: async () => [], sync: todo("sync"), markRead: todo("markRead"), markDone: todo("markDone"), toTask: todo("toTask"), send: todo("send"), start: () => {}, stop: () => {} } as InboxService;
}
export const register: Register = () => {};
