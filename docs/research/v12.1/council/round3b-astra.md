**BLOCK**

- **§1 exit criteria** → Add `data/presets/M6-W50.json` and `scripts/lib/truth-rows.ts` to the zero-diff list. Both are explicitly frozen (`BRIEF.md:22`) and neither is covered by `protocolHash()` (`scripts/lib/protocol-hash.ts:41–52`).

- **§1 row 1 / §3 Tier-B viability** → “Reject missing or nonfinite required viability metrics. Require raw `waitingRestTicks == 0` in every world before aggregation or rounding.” The current gate silently accepts missing evidence and rounds positive waiting shares to zero (`training/v2/autoresearch_v12.py:81–97`, `src/rl/vec-env.ts:976`, `src/rl/sealed-field.ts:446`).

- **§3 start rule** → “Require ≥85% arboreal nesting, computed independently in Tier B using `isInArborealNest`, with positive nighttime exposure.” Existing `nightNestShare` counts ground rest and shelter as nesting. Reading the actual arboreal share from Tier-C telemetry would breach the firewall (`src/rl/vec-env.ts:538–539,939`, `src/rl/reward.ts:107–114`, `src/rl/telemetry-v12.ts:403–407`, `BRIEF.md:54`).

- **§2 long horizon / G4** → “Require `|slope| < SE(slope)` for each prespecified metric. Report this as a drift screen, without claiming stationarity.” The signed inequality accepts arbitrarily steep declines, and an imprecise slope cannot establish stationarity (`CONVERGED-PLAN.md:37,46`).

**Non-blocking notes**

- G5 still says “finalist rule passed.” Replace with “finalist rule applied” throughout (`CONVERGED-PLAN.md:57`).
- Specify which VAL worlds extend beyond 1.5 days for Level 2 (`CONVERGED-PLAN.md:35,45–46`).

The revised seed, menu, critic, checkpoint-hook and spending provisions otherwise pass my review. No repository writes or Runpod activity.