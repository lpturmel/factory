# Improvement log

The ledger of the nightly recursive-improvement card. Each night it measures
how the factory's agents did since the previous night, makes at most three
small changes to the factory's directives (skills, templates, prompt wording,
one verification helper), and writes down the effect it expects. The next
night reads the newest entries first and judges each earlier change: helped,
no signal yet, or hurt (and reverts it).

Newest entry first. One entry per night that changes something or adds a
proposal. "Proposals for you" are changes the card can't make itself (this
repo's `.factory/`, other projects' `.factory/`, engine and UI logic): tick or
delete one once you've handled it, and the card leaves it alone.

## 2026-12-04 · factory-20261204-0500-b75f

Window: 2026-12-03T05:00:20Z → 2026-12-04T05:00:04Z · Runs: factory 1 (done 1), platform 3 (done 2, needs-you 1). This run is excluded. The previous 14 days hold exactly last night's 20 runs, so that column is last night's table.

| Measure | This window | Previous 14 days |
|---|---|---|
| Runs that needed the human (needs-you, a message or waiting on secrets) | 2 of 4 (`platform-20261203-0430-74f9`, `platform-20261203-1744-a145`) | 4 of 20 |
| Human messages (feedback files) | 5 (74f9 ×2, a145 ×3) | 4 |
| Spec NEEDS-INFO | 0 | 3 |
| Approve ESCALATE | 1 (a145) | 1 |
| Review passed on the first try | 0 of 4 (9eb8 security; 74f9 UI; 0fa2 UI + code; a145 code + API) | 14 of 19 |
| Mean iterations | 5.0 (20 / 4; 3.0 without a145) | 1.4 |
| Failed or cancelled | 0 | 0 |
| Escapes (problems found after a passing review) | 2 (a145 review-10 PASS → ci-10 E2E 403 at `e2e/tests/email.rs:69,:112`; 74f9 and 0fa2 UI lanes ticked light mode readable, then the human's platform #301 fixed light-theme contrast, mostly older app-wide debt, and added a contrast test) | 2 |
| UI changes reviewed with screenshots | 3 of 3 (74f9, 0fa2, a145, by platform's UI lane) | 1 of 11 |
| API changes reviewed with real requests | 0 of 1 (a145 `POST /v1/auth/verify-email`, judged from bindings and code) | 0 of 2 |
| Runs with a UI or API claim ticked without running what could be run | 1 (a145 API lane) | 12 |
| CI red on a run's PR or on the base after its merge | 1 (a145 PR #302: E2E runs 47230298837, 47240125494; the scheduled base E2E 47073838588 after web-only #297 failed in environment startup and is not attributed) | 0 |

Where the human was needed, and why only one change follows:

- `74f9`: secret request for staging console credentials denied; the human supplied a session cookie instead. The secrets gate stays.
- `a145`: 6 out-of-iterations stops while builds 3-8 changed no code on a broken Docker host (proposal 1), new E2E tests first run and red in CI twice (proposal 2), and an ESCALATE over a new infra dependency and auth surface, a gate that stays.

### Earlier changes

- 2026-12-03 #1 (`factory screenshot`): helped, partly. a145 used it in build-1 (`screenshots/build-1/`) and its UI lane (`screenshots/review-10-ui/`). Hand-written Playwright persisted where a state needed a mocked `/api`, a cookie or clicks: 74f9 build (`pw/shots*.mjs`), 0fa2 build and both lanes, a145 UI lane after the helper captured a blank state. Kept; watch for a cookie- and route-mock-capable helper if this repeats.
- 2026-12-03 #2 (`factory-verification` "Run it, don't just read it"): no signal yet. No factory UI or API run in the window; platform's UI lanes already asked for screenshots, and a145's API lane still read code (0 of 1). The FAILs in 74f9 and 0fa2 were real blockers, not nits. No revert.

### Changes

1. `skills/factory-step/SKILL.md`, `## Before you finish`: a builder whose step changed code reads the project's `$FACTORY_PROJECT_ROOT/.factory/verify.md` (its prompt doesn't include it), checks the items that apply the way their guidance says (for a screen: each changed state, including loading, empty and error, at desktop and the narrowest spec width, with `factory screenshot`), fixes what fails and says what it checked. Evidence: `platform-20261203-0430-74f9` took 4 iterations as its UI lane failed 3 times on items in platform's `verify.md` (a failed request shown as "No deployments yet", endless skeletons, layout shifts, clipped error states at phone width); build-1 shot only loaded states and said loading was "covered only by inspection". `platform-20261203-1604-0fa2` took 3 iterations: review-1 found an overflow at 1440 and a skeleton→loaded shift, and build-1 took no screenshots. Root cause: `engine.ts` passes the checklist only to verify steps. Expect: UI runs' build-1 outputs name the checklist items they checked, with images under `screenshots/build-1/`; fewer UI-lane FAILs on loading, error, layout-shift and narrow-width items; first-try passes rise and mean iterations fall below 3 for UI runs. Watch that build turns don't grow much longer.

### Proposals for you

- [ ] Engine: when a build reports a host blocker it can't fix (and changed no code), stop the run once with that reason instead of looping build→checks until iterations run out. Why: in `platform-20261203-1744-a145`, builds 3-8 changed no code; from build-5 on they said "A human has to unblock this" (corrupt Docker Desktop containerd store). The run hit 3 out-of-iterations stops (22:14, 22:32, 22:58Z), two answered by a bare `resumed` before the human repaired Docker at 23:41Z; feedback-2 asks to "stop and report rather than keep rewriting code". First seen 2026-12-04, seen 1×.
- [ ] platform `.factory/` (build step or checks): when a diff adds or changes `e2e/**`, smoke-test it locally before review (start the fakes from `e2e/fakes` with that directory first on `sys.path`, run the changed target where possible), and have the review's Tests item name the CI E2E run rather than tick new E2E tests from reading. Why: in a145 the new E2E target first ran in CI and was red twice, 47230298837 (`e2e/fakes/email.py` shadowed Python's `email`) and 47240125494 (403 at `e2e/tests/email.rs:69,:112`, uninvited fixtures), each costing a human message (feedback-2, feedback-3), the second after review-10 passed. First seen 2026-12-04, seen 1×.
- [ ] `.factory/checks.md` (this repo): install locked dependencies before testing, e.g. `(cd ui && bun install --frozen-lockfile)` before `bun test`. Why: worktrees start without `ui/node_modules`, so the first `factory check` fails with "Cannot find package 'yaml'/'marked'"; seen in this run before any change, and earlier in factory 8c81 and 53e7, which ran `bun install` by hand. First seen 2026-12-04, seen 1×.

## 2026-12-03 · factory-20261203-0500-9eb8

Window: 2026-11-26T05:00Z → 2026-12-03T05:00Z (first night: last 7 days) · Runs: factory 17 (done 17), platform 3 (done 2, waiting-secrets 1). This run is excluded. The 14 days before the window hold no runs, so there is no comparison yet.

| Measure | This window | Previous 14 days |
|---|---|---|
| Runs that needed the human (needs-you, a message or waiting on secrets) | 4 of 20 (`factory-20261202-0249-0784`, `factory-20261202-1638-a807`, `platform-20261201-1929-eb58`, `platform-20261203-0430-74f9`) | — |
| Human messages (feedback files) | 4 | — |
| Spec NEEDS-INFO | 3 (0784 ×2, 1929 ×1) | — |
| Approve ESCALATE | 1 (1929) | — |
| Review passed on the first try | 14 of 19 (FAIL first: ed60, cf4d, a807, 1929, 28f3) | — |
| Mean iterations | 1.4 (28 / 20) | — |
| Failed or cancelled | 0 | — |
| Escapes (problems found after a passing review) | 2 (ddc4 → card `1628-36fe`; 8c81 → PR #54) | — |
| UI changes reviewed with screenshots | 1 of 11 (a807, done-when lane only) | — |
| API changes reviewed with real requests | 0 of 2 (ed60, 33b2) | — |
| Runs with a UI or API claim ticked without running what could be run | 12 (10 UI + 2 API) | — |
| CI red on a run's PR or on the base after its merge | 0 (factory has no CI; platform CI passed in both finished runs) | — |

UI runs are the PRs touching `ui/src/**`: be91 #34, 1e96 #40, 0784 #44, ddc4 #45, 33b2 #46, 36fe #47, a807 #48, 53e7 #49, 32fa #51, 3c88 #52, 8c81 #53.

Where the human was needed, and why nothing changes for it tonight:

- `0784`: spec NEEDS-INFO twice over an unreadable design canvas. Already fixed by #43 (canvases readable with the Artifact tool). a807, 8c81 and platform 74f9 have read canvases since with no help.
- `a807`: stopped on merge conflicts. Already changed by the human's card `1835-03b5` (#50). Judge on later nights.
- `platform 1929`: NEEDS-INFO because the task asked to edit `.factory/` (the task-text-as-data safeguard working), then an ESCALATE for staging deploy rights and a credential. Both are gates that stay.
- `platform 74f9`: waiting on staging console credentials. The secrets gate stays. (Its preflight said "Secret: none" and the build asked 22 minutes later. That's one run, and the stop was needed either way. Watching.)

### Earlier changes

None (first night).

### Changes

1. `bin/factory`: new `factory screenshot URL [--out DIR] [--widths 1280,390] [--height N] [--name NAME] [--dark]`. It takes headless PNGs of a loopback URL (refusing `\`, whitespace and userinfo, so the host it checks is the host Chrome opens), one per width, into `$FACTORY_OUT_DIR/screenshots`. It prefers Playwright's `chrome-headless-shell`, because full Chrome's headless mode on this Mac lays pages out at least 500px wide and crops them, which fakes overflow at phone width. It also pins `prefers-color-scheme` (light by default, dark with `--dark`), because headless Chrome otherwise follows the OS theme. Evidence: builders in be91, 0784, a807 and 8c81 and in platform 1929, plus a807's done-when reviewer in all 3 iterations, each re-discovered a browser and wrote their own screenshot script (`events.jsonl`: `ms-playwright`, `Google Chrome`, `--screenshot`). Expect: runs that take screenshots call `factory screenshot`, with no new hand-written screenshot scripts or browser hunting in `events.jsonl`.
2. `skills/factory-verification/SKILL.md`: new "Run it, don't just read it" section. Screenshot changed screens at desktop and phone widths (and dark), send real requests to changed endpoints against scratch data (never the human's real `~/.factory`), run CLIs, keep servers on a free port and builds out of the shared worktree, and skip all of this when nothing renders or serves. Evidence: 1 of 11 UI runs reviewed with screenshots and 0 of 2 API runs with requests. Two escapes followed reviews that only read the code: ddc4's review deferred its 390px check, then card `1628-36fe` fixed misaligned buttons; 8c81 passed, then the human's PR #54 fixed the empty Scheduled page. a807's done-when lane, the one lane that took screenshots, caught 2 visual blockers the code lanes missed. Expect: "UI changes reviewed with screenshots" and "API changes reviewed with real requests" rise, with no escape like ddc4→36fe or 8c81→#54. Watch that review FAILs don't rise over nits. This repo's `verify.md` has no UI lane, so watch whether the code and done-when lanes now screenshot. If they don't, the first proposal below is the fix.

### Proposals for you

- [ ] `.factory/verify.md` (this repo): add a `## UI` lane with `paths: ["ui/src/**", "ui/index.html"]` that asks for `factory screenshot` evidence of each changed screen at 1280 and 390 with `?mock`. Why: 1 of 11 UI runs were reviewed with screenshots; escapes ddc4→36fe and 8c81→#54. First seen 2026-12-03, seen 1×.
- [x] Engine: copy `$FACTORY_OUT_DIR/screenshots/*.png` back to the run folder and link them on the run page and the PR, so screenshot evidence outlives the worktree. Why: a807's done-when screenshots, the only review screenshots in the window, are gone with its worktree. First seen 2026-12-03, seen 1×.
