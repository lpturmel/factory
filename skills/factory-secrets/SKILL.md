---
name: factory-secrets
description: How to get an API key, token or other credential during a factory run. Ask early with `factory secret need NAME`, stop when told to (exit 75), use the secret only through its env var, and never echo, log or commit it.
---

# Secrets in a factory run

Secrets (API keys, tokens, ssh keys) reach you as **environment variables** of
your session, named in UPPER_SNAKE_CASE: `GITHUB_TOKEN`, `STRIPE_TEST_KEY`.
The human grants them per project in the factory app. You never see them in
files, and you never need to know their values.

## 1. Work out what you need, first

Before you start the work, read the task and the step instructions and list
every credential the job will touch: the services you will call, the
registries you will push to, the hosts you will ssh into. Check what you
already have:

```sh
factory secret has GITHUB_TOKEN    # exit 0: $GITHUB_TOKEN is set; exit 1: it is not
```

Reuse the name a project already uses (look in `.factory/project.md`, the
step's `secrets:` and the code's config) rather than inventing a new one.

## 2. Ask early, then stop

Ask for each missing secret **before** doing any work that depends on it, so
nothing is half done while you wait:

```sh
factory secret need STRIPE_TEST_KEY --why "run the payment integration tests against Stripe test mode"
```

Make `--why` one specific sentence: the human reads it when deciding.

| Exit | Meaning | What you do |
|---|---|---|
| 0 | `$NAME` is already set. | Carry on and use it. |
| 75 | A request is filed (or the grant is not in your env yet). | **Stop now.** End your turn with the single line `WAITING-FOR-SECRET NAME`. Do not keep working, retry, or guess a value. The factory resumes this same session with `$NAME` set once it is granted. |
| 77 | The human denied it. | Do not ask again. Finish without it if the task allows, or end your turn saying exactly what is blocked. |
| other | The CLI could not reach the factory or was misused; its message says why. | Report it in your output; do not work around it. |

Need several? Call `factory secret need` once per name, then stop once with a
`WAITING-FOR-SECRET` line per name.

## 3. Use it only through its env var

- Pass it by reference: `curl -H "Authorization: Bearer $GITHUB_TOKEN" ...`,
  `os.environ["STRIPE_TEST_KEY"]`, `process.env.STRIPE_TEST_KEY`.
- **Never** echo, print, log or `cat` a secret, never `env`/`printenv`/`set -x`
  in a shell that has it, and never paste it into a prompt, a step output, a
  commit message or a PR.
- **Never** write a value to a file that could be committed: no `.env`, no
  config, no test fixture, no script. If a tool insists on a file, write it
  outside the repo (for example under `$TMPDIR`), `chmod 600` it, and delete
  it when done.
- Code you write reads the secret from the environment at run time; tests that
  need it skip cleanly when it is absent.
- Logs are redacted (values show up as `‹NAME›`), but that is a safety net,
  not permission.

If you think a secret has leaked (printed, written to disk, committed), stop
and say so in your output so the human can rotate it.
