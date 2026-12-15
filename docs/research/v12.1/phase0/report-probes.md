**Row 10 — DONE.** The CPU gate recovered the planted **+0.20 feeding probability** with **99.8% power** across 400 paired contexts, 40 per seed. Both temperature shams and the name swap produced zero effect. The null rejection rate was **3.9%** at a nominal 5%, and the exact null test returned `p = 1.0`. [JSON report](/Volumes/Drive/chimpbench/MGOGO/.claude/worktrees/p0-probes/artifacts/v12-1-probes/probes-v12-1.json)

The report includes all five packet interventions, three memory controls, and paired world-bootstrap intervals. Playback supplied 16 scored contexts across six worlds. All fork arms ran from 10:00 to 13:00 on day 2 across all ten seeds. Replay tests reproduced the fork results from the same checkpoint and reproduced the full seed-302 report across fresh CLI processes. Real d1 verification is pending G1.

**Verification**

- All five probe Python tests passed, including `test_row_10_planted_effect_power_and_null`. The required framework run had 37 passes, one sandbox loopback error, and one existing smoke test over its 60-second limit.
- TypeScript had 1,498 passes, eight sandbox loopback failures, and four skips. Yardstick, field metrics, and both probe tests passed.
- Type checking and the production build passed using Vite’s runner config loader. The protocol hash matched `215ed6ab282a57de`. Changes are confined to four new lane files.