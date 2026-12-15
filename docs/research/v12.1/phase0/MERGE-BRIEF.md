# Merge brief: port the costs lane onto the integrated Phase 0 tree

Repo: /Volumes/Drive/chimpbench/MGOGO, branch v12.1-phase0, mid-merge of branch `p0-costs` (5 conflicted files: src/rl/bio-meta.ts, src/rl/closed-loop-threats.ts, src/rl/vec-env.ts, training/v2/autoresearch_v12.py, training/v2/d1_rl.py).

Context: four lanes implemented Phase 0 of `/Volumes/Drive/chimpbench/council-2026-12-15/CONVERGED-PLAN.md`. HEAD already contains the critic, packets and runtime lanes (all tests green). The runtime lane moved the bout-cost accumulator (BoutAcc, emptyBoutAcc, finalizeBoutAcc, the per-tick cost accumulation) out of src/rl/vec-env.ts into the new shared src/rl/decision-runtime.ts, used by vec-env, sealed-field, closed-loop-threats and decision.ts. The costs lane (`git show p0-costs`, lane report `/Volumes/Drive/chimpbench/council-2026-12-15/phase0/report-costs.md`) edited the accumulation in its OLD place.

Your job:
1. Resolve every conflict so that BOTH lanes' intent survives: keep the runtime lane's structure (shared decision-runtime.ts, newborn guard, fail-closed, blinding, checkpoints), the critic lane's seeds/promotion/viability/nested critic (fusion promotion stays deleted), the packets lane's packet/memory changes, and apply the costs lane's cost-formula and telemetry changes (day/nest gating of c_affil and lonelinessH, no maternal-separation or unseen-coordinate features, cBulk rho0 = 1.25 no deadband, monotone cBuf, unknown weight keys raise, sleep 2.20 / thermal 1.00 preserved, tick-averaged edef/wdef, rollouts >= 1.5 d, V.MEAT-only telemetry, party-level swelling, infants out of pooled gut density, pre-registered threat score alongside legacy). Port the costs lane's accumulator edits into src/rl/decision-runtime.ts so there is exactly one accumulator.
2. Follow `/Volumes/Drive/chimpbench/council-2026-12-15/phase0/WORKER-BRIEF.md` rules (frozen paths, toolchain, no new cost terms).
3. Leave no conflict markers. Do NOT run `git commit`, `git merge --abort`, checkout, reset or stash; the coordinator commits.
4. Run `fnm exec --using=22.22.3 -- npx tsc --noEmit`, the new lane tests (tests/v12-1-*.test.ts, training/v2/test_v12_1_*.py) and the v12/v11 framework tests (tests/v12-framework.test.ts, tests/v11-framework.test.ts, training/v2/test_v12_framework.py, training/v2/test_v11_framework.py). Loopback-socket tests may fail in your sandbox; report them, the coordinator reruns them outside.

Final message: files resolved and how (one line each), test results, anything you could not reconcile.
