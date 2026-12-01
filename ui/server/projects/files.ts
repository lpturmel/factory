// Parsers for the markdown a project owns under `.factory/`: steps, checks.md, and safe relative paths.
import { posix } from "node:path";
import type { Step } from "../../src/shared/model.ts";
import { parseRunner } from "../../src/shared/model.ts";
import { badRequest } from "../core/http.ts";
import { parseMd } from "../core/md.ts";
import { errMsg, SECRET_NAME, strOrNull, stringList } from "./util.ts";

/** Step files: "03-build.md". Anything else in steps/ is ignored. */
export const STEP_FILE = /^\d+-[^/]+\.md$/;

const KINDS: Step["kind"][] = ["agent", "script", "human"];
const WHENS: Step["when"][] = ["always", "task", "goal"];

/** One step file → Step. Never throws: a broken file comes back with defaults and an `error`. */
export function parseStep(file: string, text: string): Step {
  const name = file.replace(/^\d+-/, "").replace(/\.md$/, "");
  const step: Step = {
    file, name, kind: "agent", role: name, runner: "inherit", writes: null, verdict: [], on_fail: null,
    skills: [], secrets: [], when: "always", body: text, error: null, timeout_minutes: null,
  };
  let data: Record<string, unknown>;
  try {
    const doc = parseMd(text);
    data = doc.data;
    step.body = doc.body;
  } catch (e) {
    step.error = `front matter is not valid YAML: ${errMsg(e).split("\n")[0]}`;
    return step;
  }
  const problems: string[] = [];
  if (data.kind != null) {
    if (KINDS.includes(data.kind as Step["kind"])) step.kind = data.kind as Step["kind"];
    else problems.push(`kind: expected ${KINDS.join(", ")}, got ${JSON.stringify(data.kind)}`);
  }
  if (data.role != null && data.role !== "") step.role = String(data.role);
  if (data.runner != null && data.runner !== "" && data.runner !== "inherit") {
    const r = typeof data.runner === "string" ? parseRunner(data.runner) : null;
    if (r) step.runner = r;
    else problems.push(`runner: expected inherit or harness/model/effort, got ${JSON.stringify(data.runner)}`);
  }
  step.writes = strOrNull(data.writes);
  step.verdict = stringList(data.verdict);
  step.on_fail = strOrNull(data.on_fail);
  if (step.on_fail && !STEP_FILE.test(step.on_fail)) problems.push(`on_fail: ${JSON.stringify(step.on_fail)} is not a step file name (NN-name.md)`);
  step.skills = [...stringList(data.skill), ...stringList(data.skills)].filter((x, i, a) => a.indexOf(x) === i);
  step.secrets = stringList(data.secrets);
  const bad = step.secrets.filter((x) => !SECRET_NAME.test(x));
  if (bad.length) problems.push(`secrets: not secret names: ${bad.join(", ")}`);
  if (data.when != null && data.when !== "") {
    if (WHENS.includes(data.when as Step["when"])) step.when = data.when as Step["when"];
    else problems.push(`when: expected ${WHENS.join(", ")}, got ${JSON.stringify(data.when)}`);
  }
  if (data.timeout_minutes != null && data.timeout_minutes !== "") {
    const t = Number(data.timeout_minutes);
    if (Number.isInteger(t) && t >= 1 && t <= 24 * 60) step.timeout_minutes = t;
    else problems.push(`timeout_minutes: expected a whole number of minutes from 1 to 1440, got ${JSON.stringify(data.timeout_minutes)}`);
  }
  if (step.kind === "script" && !shBlock(step.body)) problems.push("script step has no ```sh block");
  if (problems.length) step.error = problems.join("; ");
  return step;
}

/** Lines of the first ```sh (or bash/shell) block; joins `\` continuations; drops blanks and comments. */
export function shBlock(text: string): string[] | null {
  const m = /^```(?:sh|bash|shell|zsh)[^\n]*\n([\s\S]*?)^```/m.exec(text);
  if (!m) return null;
  const out: string[] = [];
  let cont = "";
  for (const raw of m[1].split(/\r?\n/)) {
    const line = raw.trim();
    if (!cont && (!line || line.startsWith("#"))) continue;
    if (line.endsWith("\\")) { cont += line.slice(0, -1).trimEnd() + " "; continue; }
    out.push((cont + line).trim());
    cont = "";
  }
  if (cont.trim()) out.push(cont.trim());
  return out;
}

export function renderChecks(checks: string[]): string {
  const lines = checks.map((c) => c.trim()).filter(Boolean);
  return `# Checks\n\nThe commands that must pass before a change is done, run from the repo root.\n\n\`\`\`sh\n${lines.join("\n")}${lines.length ? "\n" : ""}\`\`\`\n`;
}

const REL = /^[a-z0-9][a-z0-9._/-]*\.md$/;

/** Validates `rel` (a path under `.factory/`) and returns its absolute path. 400 on anything suspicious. */
export function factoryPath(repo: string, rel: unknown): string {
  if (typeof rel !== "string" || !REL.test(rel) || rel.split("/").some((p) => p === ".." || p === "." || p === "")) {
    throw badRequest(`path: ${JSON.stringify(rel)} is not a .factory/ markdown path (lower-case, ends in .md, no ..)`);
  }
  if (/^(worktrees|run)\//.test(rel)) throw badRequest(`path: ${rel.split("/")[0]}/ belongs to runs and is not editable here`);
  const root = posix.join(repo, ".factory");
  const abs = posix.normalize(posix.join(root, rel));
  if (!abs.startsWith(root + "/")) throw badRequest(`path: ${JSON.stringify(rel)} escapes .factory/`);
  return abs;
}
