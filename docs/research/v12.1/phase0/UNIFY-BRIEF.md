# Unify brief: resolve the merge of web-d1-only-replay into unify-main

Repo: /Volumes/Drive/chimpbench/MGOGO, branch `unify-main`, mid-merge. History so far:
1. Branch started from GitHub `origin/main` 5436fb23 (Wave 1 next-gen WebGPU graphics, Kibale CC0 environment, post chain, creature layer on WebGPU).
2. Merged `v12.1-phase0` cleanly (v12 neurosymbolic research + v12.1 Phase 0: 'd1-v12' provider, shared decision runtime `src/rl/decision-runtime.ts` used by vec-env/sealed-field/closed-loop-threats/decision.ts, newborn guard, fail-closed, train/serve parity, probes, ladder).
3. Now merging `web-d1-only-replay` (commit 2bbc2770, read its message with `git show --stat 2bbc2770`): live web app refactored to d1-Omni-2B + LadybugDB v11, deterministic Saved D1 Replay (`src/providers/replay.ts`, bundled replay JSON), first-load Local D1 probe, Replay vs Setup onboarding card, `src/ui/d1-setup.ts`, HUD mode pill, Ladybug memory & probabilities in the Mind inspector, removal of the browser/worker providers.

13 files conflict (`git diff --name-only --diff-filter=U`).

The user's goal: ONE main that unifies the graphics work and the research work. Resolve so that all three survive:
- Graphics from origin/main: keep every render/asset/WebGPU change exactly; do not alter render code beyond what a conflict strictly requires.
- The web app from web-d1-only-replay: d1-only live app, saved replay, onboarding/setup UI, HUD pill, Mind inspector memory display, fail-closed lockstep, staleness re-ask.
- The research from v12.1-phase0: the 'd1-v12' provider and `server/d1-v12.ts`, the shared decision runtime in `src/decision.ts` (decisionPacket/decisionBioMeta/settleDecision/newborn guard/fail-closed/fenced resets/de-duplicated retries), the Bio-State & Symbolic Memory card. `tests/v12-framework.test.ts`, `tests/v12-1-*.test.ts` (especially train/serve parity in v12-1-runtime) must stay green.
- Where both sides added providers or UI options, keep both (the d1 path from the web branch and 'd1-v12' as selectable providers); do not redesign or remove either. Where the web branch removed the browser/worker providers, keep them removed unless a research test needs them (then say so).

Rules: follow `/Volumes/Drive/chimpbench/council-2026-12-15/phase0/WORKER-BRIEF.md` (frozen paths, protocol hash 215ed6ab282a57de, toolchain with `fnm exec --using=22.22.3 --`, no new behaviour). Leave no conflict markers. Do NOT commit, abort the merge, checkout, reset or stash; the coordinator commits.

Verify: `npx tsc --noEmit`, `pnpm build`, the full `pnpm test` (loopback-socket tests may fail in your sandbox; list them), and the Python suites: training/v2/test_v12_framework.py test_v11_framework.py test_v8_ladybug.py test_v2_trainer.py test_v12_1_*.py, plus any Python tests the web branch added (e.g. server/replay tests). Python: /Volumes/Drive/chimpbench/MGOGO/training/v2/.venv/bin/python -m unittest ...

Final message: per file, how you resolved it (one line); test results; anything you could not reconcile or any judgement call the user should know about.
