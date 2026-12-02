// OWNER: projects agent. ProjectService + TaskService. See core/services.ts and docs/architecture.md.
export { createProjects, type ProjectServiceImpl } from "./projects.ts";
export { createTasks } from "./tasks.ts";
export { register } from "./routes.ts";
export { createBacklog } from "./backlog.ts";
export { createScheduler, SCHEDULE_TICK_MS } from "./schedule.ts";
