# Phase 0 log
- Baseline on 085abe08 (branch v12.1-phase0): TS 1489 pass / 0 fail / 3 skipped (208 s). Python 34/35; only failure test_smoke_cpu_v12 wall time 110.6 s > 60 s while TS suite + 4 workers ran concurrently (load). Re-time on idle machine before the Phase 0 exit.
- Lanes launched (GPT-6.2 Sol high via codex, worktrees .claude/worktrees/p0-{runtime,costs,packets,critic}).
- Lanes critic, packets, runtime, costs implemented, reviewed, committed on p0-* branches and merged into v12.1-phase0 (merge 16cee5d7). Merged suites: tsc clean; TS 1505 pass / 0 fail / 3 skipped; Python 49/49 OK; protocolHash 215ed6ab282a57de; zero frozen-path diff.
- Real d1-Omni-2B tokenizer (downloaded tokenizer only, /Volumes/Drive/chimpbench/local-cache/d1-tokenizer): worst-case packets 343 real tokens vs 256 estimator budget. 2B path has no truncation (only the 600M path uses max_length). Kept the estimator budget (unchanged since v11, the packets v11/v12 trained on) as the gate; real count reported. Deviation from plan row 5 wording, to be stated in the report.
- Launched probes lane (row 10) and ladder lane (G1-G6 runner with spend guard) on 16cee5d7.
- Probes lane (row 10) and ladder lane (G1-G6 runner) merged (dbfa12cb).
- PHASE 0 EXIT (dbfa12cb): tsc clean, pnpm build ok, TS 1507 pass / 0 fail / 3 skipped, Python 75/75 OK, protocolHash 215ed6ab282a57de, zero diff vs 085abe08 on every frozen path. Smoke test 28.1 s and 27.9 s on a quiet machine (81 s / 110 s earlier only under load; also failed on untouched baseline under load).
- Open, not blocking G1: student-year distillation + DAgger + TV/TOST workflow (needed only after G4); pod provisioning/sync for the ladder.
