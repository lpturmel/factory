// Where the factory keeps its own state (docs/architecture.md "Factory home").
import { homedir } from "node:os";
import { join, resolve, sep } from "node:path";

export interface Paths {
  home: string;
  settings: string;
  hosts: string;
  projects: string;
  runs: string;
  secrets: string;
  secretRequests: string;
  inbox: string;
  /** This repo's root (skills/, templates/, bin/). */
  repo: string;
  skills: string;
  templates: string;
  cli: string;
}

export function makePaths(home = process.env.FACTORY_HOME ?? join(homedir(), ".factory")): Paths {
  const h = resolve(home);
  const repo = resolve(import.meta.dir, "..", "..", "..");
  return {
    home: h,
    settings: join(h, "settings.md"),
    hosts: join(h, "hosts"),
    projects: join(h, "projects"),
    runs: join(h, "runs"),
    secrets: join(h, "secrets"),
    secretRequests: join(h, "secrets", "requests"),
    inbox: join(h, "inbox"),
    repo,
    skills: join(repo, "skills"),
    templates: join(repo, "templates"),
    cli: join(repo, "bin", "factory"),
  };
}

export const tilde = (abs: string): string => {
  const h = homedir();
  return abs === h || abs.startsWith(h + sep) ? "~" + abs.slice(h.length) : abs;
};

/** Lower-case slug: [a-z0-9-], no leading/trailing dash, max 64. */
export const slugify = (s: string): string =>
  s.toLowerCase().normalize("NFKD").replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 64) || "item";

export const SLUG = /^[a-z0-9][a-z0-9-]{0,63}$/;
