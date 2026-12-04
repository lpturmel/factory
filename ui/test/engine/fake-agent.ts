// A fake harness CLI for engine tests. Prints canned Claude-style stream-json and does what the
// plan says for the current step (env FACTORY_STEP, or `<step>#<lane>` for a review lane): write the output file, commit, ask for a
// secret, run a shell command, sleep, or fail. Usage: bun fake-agent.ts <plan.json> [--resume <session>] [--read-only] -- <prompt>
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

export interface FakeAction {
  /** Output file content; {iteration} is replaced. Omitted = write nothing. */
  write?: string;
  /** Shorthand: write "## Summary\n\n- fake\n\n## Verdict\n\nVerdict: <v>\n". */
  verdict?: string;
  /** Extra markdown appended after the verdict (e.g. a ## Checks section). */
  extra?: string;
  /** Create a file and commit it in the worktree. */
  commit?: string;
  /** A shell command run in the cwd (after `commit`, before writing the output), e.g. to resolve a merge. */
  sh?: string;
  /** File a secret request for this name and stop (ending with `WAITING-FOR-SECRET NAME`), unless the env already has it. */
  needSecret?: string;
  /** With needSecret: write the output (`write`/`verdict`) before stopping, as an agent that saves a provisional review does. */
  writeFirst?: boolean;
  /** Print this text as an assistant message (secret values here test redaction). */
  say?: string;
  /** Print the value of this env var as assistant text. */
  echoEnv?: string;
  sleepMs?: number;
  exit?: number;
  /** Preflight answer text (read-only turns). */
  answer?: string;
}
export interface FakePlan { steps: Record<string, FakeAction[]>; preflight?: FakeAction[] }

const args = process.argv.slice(2);
const planPath = args[0];
const dir = dirname(planPath);
const dash = args.indexOf("--");
const prompt = dash >= 0 ? args.slice(dash + 1).join(" ") : "";
const ri = args.indexOf("--resume");
const resume = ri >= 0 && ri < (dash >= 0 ? dash : args.length) ? args[ri + 1] : null;
const readOnly = args.includes("--read-only");
const plan = JSON.parse(readFileSync(planPath, "utf8")) as FakePlan;
const lane = process.env.FACTORY_REVIEW_LANE;
const step = readOnly ? "preflight" : `${process.env.FACTORY_STEP ?? "unknown"}${lane ? `#${lane}` : ""}`;

// One state file per step key: review lanes run at the same time and must not race on a shared file.
const stateDir = join(dir, "state");
mkdirSync(stateDir, { recursive: true });
const stateFile = (kind: string) => join(stateDir, `${kind}-${encodeURIComponent(step)}`);
const n = existsSync(stateFile("count")) ? Number(readFileSync(stateFile("count"), "utf8")) : 0;
writeFileSync(stateFile("count"), String(n + 1));
const list = (step === "preflight" ? plan.preflight : plan.steps[step]) ?? [{}];
const act: FakeAction = list[Math.min(n, list.length - 1)] ?? {};

const session = resume ?? `sess-${step}-${n}-${Math.random().toString(36).slice(2, 8)}`;
appendFileSync(join(dir, "calls.jsonl"), JSON.stringify({
  step, call: n, resume, readOnly, session, prompt, cwd: process.cwd(),
  iteration: process.env.FACTORY_ITERATION ?? null,
  env: { FACTORY_RUN_ID: process.env.FACTORY_RUN_ID, FACTORY_RUN_TOKEN: process.env.FACTORY_RUN_TOKEN, FACTORY_OUT_DIR: process.env.FACTORY_OUT_DIR, FACTORY_SCREENSHOT_DIR: process.env.FACTORY_SCREENSHOT_DIR, FACTORY_URL: process.env.FACTORY_URL, FACTORY_PROJECT: process.env.FACTORY_PROJECT, FACTORY_PROJECT_ROOT: process.env.FACTORY_PROJECT_ROOT },
  secretEnv: act.needSecret ? process.env[act.needSecret] ?? null : null,
}) + "\n");

// A resumed turn gets only a message; remember each step's Write: path from its first prompt.
const known = existsSync(stateFile("writes")) ? readFileSync(stateFile("writes"), "utf8") : undefined;
const writes = /^Write: (.+)$/m.exec(prompt)?.[1] ?? known;
if (writes) writeFileSync(stateFile("writes"), writes);

const out = (o: unknown) => process.stdout.write(JSON.stringify(o) + "\n");
const say = (text: string) => out({ type: "assistant", message: { content: [{ type: "text", text }] } });

function writeOutput(): void {
  if (!writes || (act.write === undefined && !act.verdict)) return;
  const it = process.env.FACTORY_ITERATION ?? "1";
  const text = act.write !== undefined
    ? act.write.replace(/\{iteration\}/g, it)
    : `## Summary\n\n- fake ${step} iteration ${it}\n\n## Verdict\n\nVerdict: ${act.verdict}\n${act.extra ? "\n" + act.extra + "\n" : ""}`;
  mkdirSync(dirname(writes), { recursive: true });
  writeFileSync(writes, text);
}

out({ type: "system", subtype: "init", session_id: session, model: "fake" });
if (act.sleepMs) await Bun.sleep(act.sleepMs);
if (act.say) say(act.say);
if (act.echoEnv) say(`env ${act.echoEnv}=${process.env[act.echoEnv] ?? ""}`);
if (readOnly) {
  say(act.answer ?? "Secret: none");
} else {
  if (act.needSecret && !process.env[act.needSecret]) {
    const reqDir = join(dir, "secret-requests");
    mkdirSync(reqDir, { recursive: true });
    writeFileSync(join(reqDir, `${act.needSecret}.json`), JSON.stringify({ name: act.needSecret, run: process.env.FACTORY_RUN_ID }));
    if (act.writeFirst) writeOutput();
    say(`WAITING-FOR-SECRET ${act.needSecret}`);
    out({ type: "result", subtype: "success", session_id: session, total_cost_usd: 0.01, usage: { input_tokens: 5, output_tokens: 5 }, result: "waiting for secret" });
    process.exit(0);
  }
  if (act.commit) {
    writeFileSync(join(process.cwd(), act.commit), `made by ${step} call ${n}\n`);
    const git = (...a: string[]) => Bun.spawnSync(["git", ...a], { cwd: process.cwd() });
    git("add", "-A");
    git("-c", "user.email=fake@example.com", "-c", "user.name=fake", "commit", "-q", "-m", `fake: ${act.commit}`);
  }
  if (act.sh) {
    Bun.spawnSync(["sh", "-c", act.sh], {
      cwd: process.cwd(), stdout: "ignore", stderr: "ignore",
      env: { ...process.env, GIT_AUTHOR_NAME: "fake", GIT_AUTHOR_EMAIL: "fake@example.com", GIT_COMMITTER_NAME: "fake", GIT_COMMITTER_EMAIL: "fake@example.com" },
    });
  }
  writeOutput();
}
out({ type: "result", subtype: "success", session_id: session, total_cost_usd: 0.01, usage: { input_tokens: 10, output_tokens: 5 }, result: `${step} done` });
process.exit(act.exit ?? 0);
