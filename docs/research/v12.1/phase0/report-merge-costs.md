Resolved and staged all five conflicts on `v12.1-phase0`. The merge commit is left to the coordinator.

- [bio-meta.ts](/Volumes/Drive/chimpbench/MGOGO/src/rl/bio-meta.ts) uses canonical local cost fields and preserves threat and peer memory metadata.
- [closed-loop-threats.ts](/Volumes/Drive/chimpbench/MGOGO/src/rl/closed-loop-threats.ts) reports both threat scores through the fail-closed decision runtime.
- [vec-env.ts](/Volumes/Drive/chimpbench/MGOGO/src/rl/vec-env.ts) averages energy and water deficits across ticks and uses the single accumulator in [decision-runtime.ts](/Volumes/Drive/chimpbench/MGOGO/src/rl/decision-runtime.ts).
- [autoresearch_v12.py](/Volumes/Drive/chimpbench/MGOGO/training/v2/autoresearch_v12.py) preserves paired DEV6 promotion and fixture seeds, enforces the 1.5-day production rollout minimum, and reports both threat scores outside promotion. Fusion promotion stays deleted.
- [d1_rl.py](/Volumes/Drive/chimpbench/MGOGO/training/v2/d1_rl.py) combines canonical bout costs and strict weight validation with the nested critic and training seed schedule.

The shared accumulator gates affiliation and loneliness by daylight and nest state, and removes maternal-separation fields. Sealed-field telemetry now initializes its meat counter from the rollout world. The packet test fixture supplies canonical cost fields.

**Verification:** Type checking and the build passed. The protocol hash is `215ed6ab282a57de`, with zero frozen-path changes. The full TypeScript suite had 1,497 passes, 3 skips, and 8 sandbox-blocked loopback tests. Yardstick and field metrics had 61 passes and 1 skip. Python had 48 passes and 1 sandbox-blocked loopback test. The CPU smoke test passed its 60-second gate.

Across 10,000 matched states, the maximum TS/Python cost difference was `1.07e-14`. The nested critic’s held-out prediction change was zero, with `|init_corr| = 0.0110`. The packet budget test used the conservative estimator because the d1 tokenizer was unavailable offline.