# Council Round 2: OPUS

Paths are relative to `MGOGO@085abe08`. I made no repo writes and spent no GPU. A copy of this report is at `scratch-opus/round2-opus.md`. "Probe" means another member's scratch output, which I re-read.

## Part A: Verification

| # | Verdict | Evidence |
|---|---|---|
| A1 newborns | **CONFIRMED** | Birth runs in `slowStep` (`tick.ts:45` → `life.ts:294` → `reproduction.ts:82`). The baby is `controller:'rules'` (`generation.ts:101`) with `nextDecision=world.time` (`reproduction.ts:173`). It is pushed before the snapshot (`tick.ts:48–50`), so it decides by rules in the same tick. `syncModelMembership` only runs afterwards (`vec-env.ts:810–811`). That is one uncounted rules decision per birth: trivial behaviourally, but it falsifies "0 rules". |
| A1 invalid requests | **PARTLY** | They do run rules (`vec-env.ts:743–746,865–867`). But `fallback()` increments `slot.fallbacks` (`:709–712`), and any fallback blocks promotion (`autoresearch_v12.py:83–84`). Counted, not silent. |
| A2 critic leak | **CONFIRMED** (structure); **PARTLY** (magnitude) | V for fold g trains on all other folds, including the evaluation world (`d1_rl.py:1235–1255`). Q for fold f trains on those advantages (`:1450–1476`), which are globally z-scored (`:1268–1271`). In Astra's nested run (`nested.out`), fast-vs-slow loses in 5/5 worlds and the blend in 4/5. That run used a mock policy with memory off. |
| A3 | **CONFIRMED** ×4; maternal separation **PARTLY** | Smoke runs `SEALED_SEEDS_V11[:2]` with a mock model (`:480,953–962`), which exposes worlds but not scores. Fusion promotion requires threat ≥ ctx+0.03 (`:882–886`). Training seeds depend only on `it` (`d1_rl.py:1595`), so every stage reuses 1001, 1008, … `boutIntegral` is `undefined` in `sealed-field.ts:227`, `closed-loop-threats.ts:323` and `decision.ts:603`, yet `bio_memory.py:361` uses it. Maternal separation reads true coordinates (`reward.ts:310–331`). But it is a privileged *cost* that the actor never sees, so it is legitimate, not a leak. |
| A4 batching | **PARTLY** | Batches of ≤1 chimp per world are confirmed (Astra's probe: mean 1.96, max 2, on 2 worlds). The 2.2× GPU speedup has not been measured. Batching is **not behaviour-equivalent**: once the earlier chimp's decision applies, 406/2,424 (16.7%) would-be-batched contexts change and 30 go version-stale. I did not test RNG order separately; the context changes alone break equivalence. |
| A5 overflow | **CONFIRMED** (mechanism) | Astra's independent count is 137/5,503 (2.5%), against Carbon's 197/5,503 (3.6%), so the rate depends on the policy. A duplicate kind fails the `'resource kinds'` check (`context-check.ts:167`; Astra's probe). |
| A6 | **CONFIRMED** ×3 | The off-by-one is in the *proposed* formula, not current code: current code uses `visibleOwn` (`reward.ts:398`), and `isAdultMale` means ≥15 (`hierarchy.ts:16`). `lon` is ungated (`vec-env.ts:577`; line 576 gates only `vig`), and the probe found 27 all-sleep bouts carrying 38.1 h of `lonelinessH`. `meatBegEvents` counts every beg, including plant begs (`telemetry-v12.ts:347`; `execution.ts:829`). |
| A7 (mine) | **CONFIRMED** | `closed-loop-threats.ts:510–513`; `params.gen.ts:1982`; `telemetry-v12.ts:552` (`troopHasSwollenParous`); `e-bench.ts:33–36`. |
| A8 | `ageRate` **CONFIRMED**; throughput **PARTLY**; GPU **WRONG** | `energy.ts:607–609` confirms the `ageRate` limit. The 841 decisions/s figure comes from 5 worlds × 0.75 d with a *mock* backend (`probe_critic_dr.py:27–57`). It was extrapolated ×527 to a year with no allowance for graph growth. The MicroMlp figure uses random weights, and no trained student or 395-d run exists. The v12 doc says the GPU was an **RTX 4090** at $0.913/h with disk (`V12-AUTORESEARCH-RESULTS.md:7`), not an RTX PRO 6000. |
| A9 | **37** (Astra is right) | 4+8+9+12+3+1 (`e-bench.ts:107–115`). Nothing in the code supports "41". |

**New:** `SEALED_SEEDS_V11` is already a *used* test set. v11's sealed scorecard was published (`V11-AUTORESEARCH-RESULTS.md:85+`, including 29.0% fruit on the sealed seeds), and v12 was designed after that.

## Part B: Positions on the disputes

**D1 Male vigilance: CUT from the reward. DEFER Astra's isolated arm until after the sealed run.** I concede that Carbon's off-by-one is real; fix it wherever `ownMales` is used. The existing solitary `vigilanceDebt` already supplies selfish-herd pressure. A male-specific term would be shaping toward T-PTY.

**D2 `c_haz`: CUT. Re-specify the threat score: YES, before any threat-driven decision, with the old score reported alongside.**
- I concede Carbon's point that metabolic RL will erode flight, because snakes in this frozen sim are harmless (0 injury, 0 endocrine kick).
- But rewarding distance from the probe stimulus, then scoring distance from that same stimulus, is teaching to the test.
- Snake fear in chimpanzees is prepared or socially learned, so it belongs in the **prior**. Treat it as KL retention, gated by **non-inferiority** against base on Carbon's `THREAT_SEEDS_CLEAN_10`.
- Also remove the fusion promotion that reads threat scores (A3).

**D3 Two-timescale Q: DEFER.**
- Nest V, scaling and Q inside outer world folds, and ship only the slow critic.
- Allow a blend only if it beats slow on the slow target in at least 4/5 held-out worlds.
- If a blend is ever used, Carbon's common-unit construction (blend raw rates, then z-score once) is the right one.

**D4 Sealed window: MODIFY.**
- **Window:** I concede to Carbon. Field teams rotate focal animals every 10 days (`field/config.ts:151`), so run **10 × 10 d with a day-7 slice**.
- **Integrity:** the smoke test and the 72-minute run are minor exposures. The decisive problem is that v11's sealed scores shaped v12's design.
- **Fresh set:** draw a new sealed set by commit-reveal. Seeds = SHA-256(adapter hash ‖ config hash ‖ analysis hash), mapped into [10,000, 99,999].
- **Continuity:** afterwards, run `SEALED_V11` × 7 d as a secondary readout labelled "reused".

**D5 Long horizon: pick Astra's fidelity gate.** Per-stage mean TV ≤ 0.05 and rare-context TV ≤ 0.10.
- Measure it on **student-visited states**: DAgger snapshots at 12 monthly checkpoints, with d1 re-run for 0.5 d at each.
- Report closed-loop 7-d TOST equivalence alongside.
- Reject Carbon's top-1 ≥ 88%: it ignores probabilities, and the sampled macro rows depend on them. I drop my own KL gate because it is unbounded and dominated by the tails.

What each source can claim:
- **(a) d1 runs, 30 d checkpointed:** stationarity, drift and memory growth around day-of-year 271–301.
- **(b) The student year:** annual range and monthly fruit/party figures, *as properties of the student*. The student must see the packet's memory content; otherwise it is testing a different animal.
- **(c) T-DEM:** no scored rows. Report mediators only (energy balance, injury and infanticide exposure). Births and deaths are mostly set by frozen life-history parameters, and 10 seed-years is underpowered.

**D6 Clean vs warm start.** Go clean only if base passes all of these on DEV6 × 1.5 d:
- zero deaths and zero fallbacks;
- night nesting ≥ 85%;
- day range ≤ 5 km;
- fruit ≥ 40%.

Otherwise warm-start from v12-2a. Either way, keep the incumbent adapter, as Astra proposes. Threats are left out of this rule (see D2).

**D7 Promotion, at two levels.**
- **Each iteration:** compare paired against the current best on DEV6. Promote at ≥ 5/6 seed wins or Δ > 2 SE; otherwise roll back. Stop after 4 iterations without a promotion.
- **Finalists:** use fresh seeds **5001–5010**, with the incumbent *re-run on the same seeds*, because −0.3892 carries winner's-curse bias. Require Δ ≥ 0.01 (Astra's margin) and a 90% paired-bootstrap CI above 0.
- 4/6 wins on its own gives a sign-test p of about 0.34, which is too weak.
- Seeds 301–310 stay as Astra's diagnostic and probe set, so probe-driven choices never touch finalist selection.

**D8 Truth rows: AGREE with Carbon; it is the same proposal as mine.** "Non-n/a count only, zero score reads" is blinding. Enforce it mechanically: consoles print only resolved counts plus T-ENE-2, and the values go to a sealed file.

**D9 Phase 3 objective: MODIFY.** Keep tier-1 for iterations: it is comparable with past runs, and a DEV6 × 10 d evaluation costs $1.11. Report fitted band distance on DEV6 × 10 d for finalists only, as a secondary readout.

**D10 Elasticities and no new cost terms: maintained, with two corrections.**
1. An elasticity counts as emerging from the policy only if it is linked to Level 1. Example: ΔP(join | swollen female in packet) > 0 under a do-intervention, *and* the elasticity's slope under the policy differs from RULES or base. Some couplings are built into the sim's mechanics.
2. Elasticity gates need opportunity counts and a power check (Astra's point). Starting every run on day 271 limits variance in crop size.

Consequence for the ladder: no 2c/2d drive phases. The money goes to validation, 30 d runs and a fresh sealed exam. Held-out band hits are reported, never optimised.

## Part C: Revised plan

**Phase 0 ($0 CPU), in order.** Exit condition: hash `215ed6ab282a57de`, all tests green, no diff to frozen paths. [R1] = kept from Round 1; [NEW] and [MOD] = changed since Round 1.

| # | Step | Gate |
|---|---|---|
| 0 | [NEW, from Astra] **Firewall.** Dedicated smoke seeds, no threat-based promotion, globally distinct training seeds, THREAT_CLEAN_10, commit-reveal sealed seeds. | Zero undeclared overlaps across train / DEV6 / threat / 301–310 / 5001–5010 / e-bench {48, 7, 21, 5, 11} / V11 / new sealed set. 100 randomised Tier-C substitutions give identical promotions. |
| 1 | [R1] **Subtract.** Dead keys raise an error; no Python fallbacks. Cut male vigilance, `c_haz`, the λ-blend and fusion. | Weight dicts ⊆ `V12_CRITIC_COST_WEIGHTS`. |
| 2 | [NEW, from Astra] **Newborn ownership.** Assign the controller before the baby is appended. | 100 forced births produce 0 rules decisions at `minAge=0`. |
| 3 | [NEW, from Astra] **Train/serve parity.** Pass `boutIntegral` on every path. | 1,000 replayed decisions: `bioMeta` identical, allostatic load Δ ≤ 1e-6. |
| 4 | [MOD, from Carbon] **Telemetry.** Count only `V.MEAT` for both shares and begs; party-level swelling; infants excluded from gut density. | A world with plant shares only gives meatShare = meatBeg = 0. |
| 5 | [MOD, from Carbon] **Day/nest gating.** Gate both `c_affil` and `lonelinessH`; anchor cBuf. | All-sleep `lonelinessH` = 0 (baseline 38.1 h); `dc/dbuf < 0` below threshold. |
| 6 | [R1] **Blinded truth rows.** | Exact equality with `bench-run.ts` on RULES, seed 1001. |
| 7 | [R1] **Threat re-spec**, pre-registered, with the old score alongside. | Unit tests on synthetic tracks. |
| 8 | [R1] **Hazard and peer wiring.** | A 300 m playback at tick 0 tags the caller's sector; a 3-male patrol gives `patrols_together` = 1 per ally and 0 for the stranger. |
| 9 | [MOD, conceding to Carbon] **No `eat_here` split.** Use a fractional `is_eat_fruit` feature instead; Stage 2 already picks the tree. | 0 menus over 8 options; 0 `decisionContextError`; feature > 0 on 100% of menus containing fruit. |
| 10 | [MOD, from Astra] **Nested-CV critic**, slow critic only. | Perturbing evaluation-world outcomes moves predictions by < 1e-8. |
| 11 | [R1] **Horizon ≥ 1.25 d** with transitions saved, plus the **probe harness**. | Planted effect recovered with ≥ 95% power. |
| — | **DEFER batching.** It is not behaviour-equivalent (16.7% of contexts change), and the budget does not need the speedup. | — |

**Evaluation harness**
- **Micro (Level 1):** do-interventions and closed-loop forks on seeds 301–310.
- **Macro (Level 2):** pre-registered elasticities on 5001–5010 and the sealed set, each linked to a Level-1 effect.
- **Long horizon:** d1 for 30 d × 4 seeds. The student year runs behind the TV gate and is labelled "student". No scored T-DEM rows.

**Ladder ≤ $20.** RTX 4090 at $0.913/h. [MOD] Costs are recomputed with the measured 40 min per training iteration and 1.21 min per world-day.

| Phase | Work | Minutes | Cost |
|---|---|---|---|
| G1 | Base and v12-2a on DEV6 × 1.5 d; clean threat seeds; probes; setup | 87 | $1.33 |
| G2 | 4 iterations × (40 min train + 12 min dev) | 208 | $3.17 |
| G3 | 3 finalists + incumbent on 5001–5010 × 1.5 d | 73 | $1.11 |
| G4 | 30 d × 4 seeds | 145 | $2.21 |
| G5 | DAgger snapshots | 29 | $0.44 |
| G6 | Fresh sealed set, 10 × 10 d | 136 | $2.07 |
| G7 | V11 continuity run × 7 d | 85 | $1.29 |
| **Total** | | | **$11.62** (≈ $8.40 contingency) |

**Gates and stop rules**
- **G1→G2:** the D6 rule.
- **G2:** the D7 iteration rule.
- **G3:** the D7 finalist rule, and the Level-1 probes must pass.
- **G4:** per-day slope of fruit share, party size and km/day under 1 SE; zero starvation deaths; packets ≤ 256 tokens; memory survival ≥ 0.90.
- **G6:** runs once, only after the adapter, code and analysis are committed by hash, and with at least $2 left. Report the result whatever it shows.
- **Abort** on any death, any fallback, or a hash mismatch.
