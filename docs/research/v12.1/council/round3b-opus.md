**BLOCK** (one small edit; I agree with everything else)

**Blocking edit**

- **Where:** §3, "Sealed holdback (G5)", the precondition list (CONVERGED-PLAN.md:57).
- **Change:** replace "finalist rule passed;" with "finalist rule applied (G3 complete; champion = passing finalist, else repaired v12-2a);".
- **Reason:** As written, the same paragraph says G5 runs "only when … finalist rule passed" and also that the finalist rule is "applied, not required to pass". If no finalist passes in G3 and someone reads the precondition literally, the sealed exam never runs. That undoes the Round 3 edit "G5 always runs on the champion", and whether the sealed exam runs becomes ambiguous.

**Checks that passed**

- **Seeds:** THREAT_CLEAN_10, PROBE 301–310, VAL 5001–5010, training 1001–4999, smoke ≥ 9001 and SEALED_SEEDS_V11 = [211…263] (`training/v2/d1_rl.py:46`) don't overlap with each other, with calibration {48,7,21,5,11}, or with retired {101,107,113}. The only overlap is DEV6 ∩ calibration = {48,7} (`d1_rl.py:40`), which the plan declares.
- **Menu gate:** `validateD1V12DecidePayload` is at `server/d1-v12.ts:66` as cited.
- **Hook bracketing:** the `hooksOn`/`hooksOff` pattern is in `scripts/lib/bench-run.ts` at about lines 132–180, and `scripts/lib/checkpoint.ts` exists.
- **Budget:** minutes add up to 878, and 878 × $0.913/60 = $13.36. G4 is 201 min = $3.06.

**Non-blocking notes**

1. **G5 reserve figure:** the reserve is "≥ $2.74 held for G5" (line 49) but the G5 precondition says "≥ $2 remains" (line 57). Use one number; $2.74 matches the $17 hard guard.
2. **Threat seed defaults:** `src/rl/closed-loop-threats.ts:30` (`DEFAULT_THREAT_SEEDS`) and `training/v2/d1_rl.py:42` (`THREAT_SEEDS`) still include all of DEV6. Step 1's gate should require these defaults to become THREAT_CLEAN_10, not just add a new constant, so that no code path falls back to the old list.
3. **Stage-1 DEV list:** `scripts/r7-card.ts:33` defines `DEV_SEEDS = [48, 7]`. Add it to the overlap scan so the declared {48,7} overlap is checked in every place that defines dev seeds.
