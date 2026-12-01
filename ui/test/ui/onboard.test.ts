import { describe, expect, test } from "bun:test";
import { canSubmit, isCurrent, type Inspected } from "../../src/data/onboard.ts";
import type { InspectResult } from "../../src/shared/model.ts";

/** What the server answers for a typed path: it expands `~` and drops a trailing `/`. */
function inspected(host: string, typed: string, normalized: string, problems: string[] = []): Inspected {
  const result: InspectResult = {
    host, path: normalized, exists: true, isGitRepo: true, defaultBranch: "main", repo: null, hasFactoryFolder: false,
    suggestedName: "api", suggestedChecks: [], harnesses: {}, willWrite: [], problems,
  };
  return { host, path: typed.trim(), result };
}

describe("add-project form", () => {
  test("submits when the server normalized the typed path", () => {
    // Regression: the form compared result.path with the typed path, so "~/…" or a trailing "/"
    // never matched, and "Add project" re-inspected and silently did nothing.
    const tilde = inspected("local", "~/dev/api", "/Users/me/dev/api");
    expect(canSubmit(tilde, "local", "~/dev/api")).toBe(true);
    expect(canSubmit(tilde, "local", "  ~/dev/api ")).toBe(true);
    const slash = inspected("local", "/srv/api/", "/srv/api");
    expect(canSubmit(slash, "local", "/srv/api/")).toBe(true);
  });

  test("submits a plain absolute path", () => {
    expect(canSubmit(inspected("local", "/srv/api", "/srv/api"), "local", "/srv/api")).toBe(true);
  });

  test("re-inspects when the path or host changed since", () => {
    const i = inspected("local", "/srv/api", "/srv/api");
    expect(isCurrent(i, "local", "/srv/web")).toBe(false);
    expect(isCurrent(i, "devbox", "/srv/api")).toBe(false);
    expect(canSubmit(i, "devbox", "/srv/api")).toBe(false);
    expect(canSubmit(null, "local", "/srv/api")).toBe(false);
  });

  test("never submits an inspection that found problems", () => {
    const bad = inspected("local", "~/dev/api", "/Users/me/dev/api", ["not a git repository"]);
    expect(isCurrent(bad, "local", "~/dev/api")).toBe(true);
    expect(canSubmit(bad, "local", "~/dev/api")).toBe(false);
  });
});
