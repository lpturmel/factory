// OWNER: projects agent. ProjectService + TaskService. See core/services.ts.
import type { ProjectService, Register, Services, TaskService } from "../core/services.ts";
const todo = (what: string) => () => { throw new Error(`projects: ${what} not implemented`); };
export function createProjects(_s: Services): ProjectService {
  return { list: async () => [], get: async () => null, require: todo("require"), inspect: todo("inspect"), onboard: todo("onboard"), update: todo("update"), remove: todo("remove"), settings: todo("settings"), saveSettings: todo("saveSettings"), steps: todo("steps"), verifyChecklist: todo("verifyChecklist"), checks: todo("checks"), readFactoryFile: todo("readFactoryFile"), writeFactoryFile: todo("writeFactoryFile") } as ProjectService;
}
export function createTasks(_s: Services): TaskService {
  return { list: async () => [], get: async () => null, create: todo("create"), patch: todo("patch"), remove: todo("remove"), setRun: todo("setRun") } as TaskService;
}
export const register: Register = () => {};
