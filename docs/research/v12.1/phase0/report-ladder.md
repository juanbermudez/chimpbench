Implemented the [G1–G6 ladder runner](/Volumes/Drive/chimpbench/MGOGO/.claude/worktrees/p0-ladder/training/v2/ladder_v12_1.py). All 21 [LADDER tests](/Volumes/Drive/chimpbench/MGOGO/.claude/worktrees/p0-ladder/training/v2/test_v12_1_ladder.py) passed in **90.7 seconds** on CPU, including all six phases with fixture seeds and a restart that reused completed G1 and G2 outputs.

| Phase | Result |
|---|---|
| G1 | **DONE.** Tested the exact start thresholds and verified that both Tier-C threat scores stay out of the decision. Two fixture episodes ran the 2.5-hour follow-up with both acute scores unchanged. GPU parity and live Level-1 probes remain unverified. |
| G2 | **DONE.** The dry run stopped after four iterations without promotion. A separate test exercised all six iterations, counted the two clean-start iterations within that limit, and retained three finalists. |
| G3 | **DONE.** Tested incumbent retention when either the +0.010 margin or the paired 90% bootstrap lower bound failed. |
| G4 | **PARTIAL.** Wired the 30-day direct runs, 7-day memory-off pairs, drift screen, and teacher transition export. A one-day fixture resumed with identical daily measurements and world hash. The student-year, DAgger, and TV/TOST workflow remains open. |
| G5 | **DONE.** Thirteen refusal tests covered the holdback checks and frozen-adapter provenance. The fixture exam wrote a blinded file and printed only completion status. |
| G6 | **DONE.** The fixture replication verified commit–reveal and required the completed G5 artifact. |

The spend guard stopped optional work at **$17.00** and protected the **$2.74** G5 reserve. Real pod deployment and sealed evaluation remain pending.

The protocol hash stayed `215ed6ab282a57de`. The yardstick and field-metrics suites had **61 passes and 1 skip**. The full TypeScript suite had **1,496 passes, 8 localhost permission failures, and 4 skips**. Type checking and the Vite build passed using Vite’s runner config loader. The existing Python frameworks had **33 passes and 2 failures**: a blocked loopback socket and the legacy smoke timing gate, which also timed out on untouched `HEAD`. Approval requests for localhost-enabled reruns were rejected.

Shared changes were limited to opt-in readouts and hooks in `vec-env.ts`, `closed-loop-threats.ts`, `sealed-field.ts`, and `d1_rl.py`. The worktree contains no changes to existing tests or frozen evaluator files.