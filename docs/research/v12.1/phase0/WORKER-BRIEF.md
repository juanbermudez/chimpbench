# Phase 0 worker brief (shared by all lanes)

You implement one lane of Phase 0 of the ChimpBench v12.1 plan. The user approved the plan. CPU only; no GPU, no Runpod, no network installs.

## Read first
1. The approved plan: `/Volumes/Drive/chimpbench/council-2026-12-15/CONVERGED-PLAN.md` (section 1 table rows are the steps; each row's right column is the gate you must turn into an automated test).
2. Background evidence (file:line pointers for every defect): `/Volumes/Drive/chimpbench/council-2026-12-15/round1-{astra,carbon,opus}.md` and `round2-*.md`. Probes the council wrote live in `/Volumes/Drive/chimpbench/council-2026-12-15/scratch-*/`; reuse them.
3. Repo rules: `AGENTS.md` in your worktree.

## Where you work
Your own git worktree (given in your launch message). Edit only inside it. Do not run `git commit`, `git checkout`, `git stash`, `git reset` or any branch command; the coordinator reviews and commits. Never touch `/Volumes/Drive/chimpbench/MGOGO/.claude/worktrees/web-d1-only-replay`, `.env` or API keys.

## Hard rules
- NEVER modify `src/sim/`, `src/field/`, `src/compare/`, `data/targets.json`, `data/targets.e.json`, `data/targets.c8.json`, `data/presets/M6-W50.json`, `scripts/lib/truth-rows.ts`, or the 7 scripts hashed by `scripts/lib/protocol-hash.ts`. `protocolHash()` must stay `215ed6ab282a57de`. Anything that needs a sim change is done consumer-side (outside those paths) or reported back as blocked.
- Anti-leakage: the RL critic and memory read only local conserved `s_bio`; no `candidate.score`/`candidate.reason`, no target bands, no rules imitation. Tier-C telemetry and truth rows are never read by reward, critic or promotion. Never print or inspect per-target values of the 104 clean held-out targets.
- No new reward/cost term beyond what the plan row says. The plan explicitly CUTS: male coalitionary vigilance, `c_haz`, two-timescale Q blend, fusion ablation, stress-weight escalation, `c_repair`, stages 2b/2c/2d drives, physical `eat_here` split, intra-world batching. Do not add them.
- Keep other providers (`browser`, `server`, `jev`, `r15`) and `RESOURCE_KIND_LABELS` / `R15_PACKET_VERSION` byte-identical.
- Minimal, direct changes. No speculative abstractions, no drive-by refactors, no comments that narrate the change.

## Toolchain
- Node: prefix every node/pnpm/tsx command with `fnm exec --using=22.22.3 --` (shell default Node 24 breaks things; 22.19.0 breaks worker threads).
- TS tests: `fnm exec --using=22.22.3 -- pnpm test` (all), or `fnm exec --using=22.22.3 -- npx tsx --test tests/<file>.test.ts` (one file). Type check: `fnm exec --using=22.22.3 -- npx tsc --noEmit`.
- Python (no pytest; tests are `unittest`): `/Volumes/Drive/chimpbench/MGOGO/training/v2/.venv/bin/python -m unittest training/v2/<file>.py`. Set `CHIMPBENCH_NODE="$(fnm exec --using=22.22.3 -- which node)"` for TS↔Python bridge tests.
- Keep any single probe under ~10 minutes of CPU.

## Gates
Put each gate from your plan rows into an automated test: TypeScript in `tests/v12-1-<lane>.test.ts`, Python in `training/v2/test_v12_1_<lane>.py`. Use the exact numeric thresholds in the plan. If a threshold proves impossible for a reason the plan did not foresee, do not weaken it silently: stop that row, and explain with evidence in your report.

Before you finish, run: the full TS suite, `tsc --noEmit`, and the four Python framework files (`test_v12_framework.py test_v11_framework.py test_v8_ladybug.py test_v2_trainer.py`) plus your new tests. Existing tests that assert old (buggy) behaviour may be updated only where the plan row requires the change; list each such edit.

## Your final message (the report)
Plain markdown, at most ~600 words:
1. Per plan row: DONE / PARTIAL / BLOCKED, one line on what changed (files), and the gate test name with its measured number.
2. Full-suite results (pass/fail counts for TS, tsc, Python) and any pre-existing failures.
3. Existing tests you changed, and why.
4. Anything you could not do, with evidence, and anything another lane must know (shared files you touched outside your ownership).
