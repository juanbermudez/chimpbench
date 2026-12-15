**Runtime rows 2, 3, and 9 are DONE.** The six new runtime tests passed. The full Phase 0 exit gate remains blocked by loopback permissions and the critic smoke threshold.

| Row | Gate result |
|---|---|
| **2 — Population ownership** | 100 forced births, including 50 after restore, produced zero rules or dice calls. All 100 invalid, empty, or unapplied requests were rejected with zero rules executions. |
| **3 — Train/serve parity** | 1,000 dawn-spanning decisions matched on packets, graph mutations, and actions. Allostatic-load difference stayed below `1e-9`, with zero duplicate writes. Stale requests were rejected after reset. |
| **9 — Blinding and checkpoints** | RULES seed 1001 matched `bench-run.ts` by hash on all 26 truth rows. All 104 clean held-out rows and the held-out summary were blinded. Checkpoints are scheduled every 30 simulated days. The shorter resume test matched uninterrupted world hashes, graph state, and plasticity across two worlds. |

**Verification.** The full TypeScript run had 1,483 passes, 9 failures, and 4 skips. Eight failures were sandbox loopback errors. The ninth asserted request-ID reuse after reset. I updated that existing test to require stale-reply rejection, and its file reran with 14 passes and 2 skips. `tsc`, the Vite runner build, and the frozen yardstick and field-metrics suites passed. The protocol hash is `215ed6ab282a57de`, with zero diff in protected paths.

The four Python frameworks had 33 passes and 2 failures. Loopback access was denied and the approval requests were rejected. I fixed the CPU mock’s pre-existing MPS cleanup crash in `autoresearch_v12.py`. The isolated smoke rerun completed in 39.3 seconds and failed the critic gate at `0.0538` against `0.05`.

**Integration.** The bout accumulator moved from `vec-env.ts` to `src/rl/decision-runtime.ts`. The costs lane should apply its formula edits there. `d1_rl.py` now shares the inference path with serving and coordinates graph checkpoints.