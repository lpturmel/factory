import { describe, expect, test, beforeEach, afterEach } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseSecurityPassword } from "../server/secrets/backend.ts";
import { deleteSecret, listSecrets, redactSecrets, resolveProjectSecrets, upsertSecret } from "../server/secrets/store.ts";

describe("Secrets vault, grants, and redaction", () => {
  let tmp = "";
  let prevHome: string | undefined;
  let prevBackend: string | undefined;

  beforeEach(() => {
    tmp = mkdtempSync(join(tmpdir(), "factory-secrets-"));
    prevHome = process.env.FACTORY_HOME;
    prevBackend = process.env.FACTORY_SECRETS_BACKEND;
    process.env.FACTORY_HOME = join(tmp, "home");
    process.env.FACTORY_SECRETS_BACKEND = "file";
  });

  afterEach(() => {
    if (prevHome === undefined) delete process.env.FACTORY_HOME;
    else process.env.FACTORY_HOME = prevHome;
    if (prevBackend === undefined) delete process.env.FACTORY_SECRETS_BACKEND;
    else process.env.FACTORY_SECRETS_BACKEND = prevBackend;
    rmSync(tmp, { recursive: true, force: true });
  });

  test("parses macOS security password output (quoted and hex)", () => {
    expect(parseSecurityPassword('keychain: "login.keychain"\npassword: "my-secret-value"')).toBe("my-secret-value");
    expect(parseSecurityPassword('password: 0x68656c6c6f0a  "hello\\012"')).toBe("hello\n");
  });

  test("stores encrypted secret values, enforces project grants, and redacts logs", async () => {
    await upsertSecret({
      name: "STRIPE_TEST_KEY",
      value: "sk_test_super_secret_12345",
      grants: ["acme-web"],
      note: "staging key",
    });
    await upsertSecret({
      name: "GLOBAL_TOKEN",
      value: "ghp_global_token_99999",
      grants: ["*"],
    });

    const list = await listSecrets();
    expect(list.map((s) => s.name)).toEqual(["GLOBAL_TOKEN", "STRIPE_TEST_KEY"]);
    expect(list.every((s) => s.hasValue)).toBe(true);

    const acme = await resolveProjectSecrets("acme-web", "run-1");
    expect(acme.env.STRIPE_TEST_KEY).toBe("sk_test_super_secret_12345");
    expect(acme.env.GLOBAL_TOKEN).toBe("ghp_global_token_99999");

    const other = await resolveProjectSecrets("other-app", "run-2");
    expect(other.env.STRIPE_TEST_KEY).toBeUndefined();
    expect(other.env.GLOBAL_TOKEN).toBe("ghp_global_token_99999");

    const cleaned = redactSecrets("Using key sk_test_super_secret_12345 in curl", acme.values);
    expect(cleaned).toBe("Using key [REDACTED] in curl");

    expect(await deleteSecret("STRIPE_TEST_KEY")).toBe(true);
    expect((await listSecrets()).map((s) => s.name)).toEqual(["GLOBAL_TOKEN"]);
  });
});
