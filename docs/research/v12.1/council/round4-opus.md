**AGREE**

I checked the plan's file references against the read-only repo, and they all hold:

- **Seed lists:** `RESERVED_SEEDS` is at `scripts/e-run.ts:113–120`. `DRIVE_REFUSED_SEEDS` is at `src/drive/world.ts:30`. `DEFAULT_THREAT_SEEDS` is at `src/rl/closed-loop-threats.ts:30` and `THREAT_SEEDS` at `training/v2/d1_rl.py:42`. Both hold DEV6 plus the 10 seeds of THREAT_CLEAN_10, so the in-place replacement is correct. `scripts/r7-card.ts:33` defines `DEV_SEEDS=[48,7]` and loads `M6-W50.json`, so including it in the seed scan is justified.
- **Named code:** `isInArborealNest` exists at `src/rl/reward.ts:107`, `waitingRestTicks` at `src/rl/vec-env.ts:254`, and `validateD1V12DecidePayload` at `server/d1-v12.ts:66`. `truth-rows.ts` and `checkpoint.ts` also exist.
- **Budget:** the minutes add to 878, which at $0.913/h is $13.36. The $17.00 guard plus the $2.74 reserve comes to $19.74, under $20.

One note, not a block: `autoresearch_v12.py` and `test_v11_framework.py` import `THREAT_SEEDS`, so their disjointness tests should still pass once the list is replaced.
