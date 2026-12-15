# Council Round 1: OPUS (behavioural biology, neuroendocrine, emergent dynamics)

Paths are relative to `MGOGO/@085abe08`. Nothing was written inside the repo. Scratch copy: `council-2026-12-15/scratch-opus/round1-opus.md`.

## 1. Verdicts

**Claim 1 (the ten bugs)**
- **Dead `tired`/`heat` keys: CONFIRMED.** Set at `autoresearch_v12.py:259-260`, but only `sleep`/`thermal` are read (`d1_rl.py:722-723,795-796`). 1b/2a actually ran with sleep=2.20, thermal=1.00.
- **cBulk fallback: PARTLY.** `d1_rl.py:659-666` (1.25, 0.50 deadband) differs from `reward.ts:139` (1.26, no deadband). It is unreachable in practice because `vec-env.ts:590-591` and `bio-meta.ts:472-474` always emit the values. Latent.
- **Nocturnal `c_affil`: PARTLY.** Ungated at `vec-env.ts:579`. But sim affiliation decays with τ=1 h (`endocrine.ts:72`), so the night charge is a near-constant: it adds V variance, not advantage bias. It also double-counts: the sim already buffers stress with affiliation (`endocrine.ts:90`), and loneliness is costed separately.
- **Interoceptive blindness: CONFIRMED, low impact** (`packet-v2.ts:70-71`). Mean affiliation is 0.039, so showing it would print a constant "aff 4%".
- **`eat_here` aliasing:** mechanism CONFIRMED (mixed label in `packet-v2.ts` `stage1LabelV12`; one group per kind at `legal.ts:274-278`). The 91.2% is unverified.
- **`brief` truncation:** the path exists (`packet-v2.ts:159-162`); the 14.8% is unverified.
- **Playback and hazard handling**
  - ≤200 m filter: **CONFIRMED** (`ladybug_memory.py:222-231`; the field speaker sits at 300 m with a 1,000 m radius, `params.gen.ts:2111`).
  - Tick-0 return: **CONFIRMED** (`:1204` returns before the hazard write at `:1598`).
  - 0.5 h eCB gate: **WRONG as a bug.** Episodes last 15 min (`closed-loop-threats.ts:178`). Extinction needs repeated safe exposures, not one sighting, so 0.20 h would be unrealistic.
- **Peer fields: PARTLY.** `groom_recv` is **live** (`ladybug_memory.py:1093-1123`, fed by `bio-meta.ts:295,328`). Partner `patrols/hunts_together` is dead: `coalitionPeerIds` is read at `:1567` but never emitted by TS. The only live increment (`:1504-1507`) credits the option target, which for `confront_strangers` is **the stranger**. SME-4 (`:1011-1013`, `coal_n≥2`) therefore effectively never fires for allies.
- **Stage-1 tag stripping: CONFIRMED** (`ladybug_memory.py:1904-1907`). Intentional to prevent leakage, but it leaves memory blind at the kind-level foraging decision.
- **Plant shares counted as meat: CONFIRMED** (`telemetry-v12.ts:342-345` counts every share; plant shares come from `candidates.ts:1438`). All 31 v12-2a "meat shares" were plant shares (0 hunts).
- **Milk gutDensity: PARTLY.** Milk is handled correctly by the digesta model (`energy.ts:763-767,801`); it only skews pooled telemetry.
- **1.0 d rollouts end at 06:30: CONFIRMED** (`state.ts:11`, `autoresearch_v12.py:325`).
- **26 truth rows missing: CONFIRMED.** `truth-rows.ts` lists 40 IDs, 14 in `NO_READOUT` (`:33-48`), leaving 26. `sealed-field.ts:1-24` never imports `truthStep`; `bench-run.ts` does. **25 of the 26 are held-out** (only T-ENE-2 is fitted).

**Claim 2 (cBulk/cBuf)**
- **ODE argument: CONFIRMED.** Gut energy and dry matter empty with the same `a` (`energy.ts:581-585`), so density is invariant and cBulk = max(0, dm − gut/ρ₀)/capF. Note the code uses 1.26, so figs (1.269) clear it by only 0.7%.
- **Normalised cBuf: PARTLY.** The 1.5 clip flattens the cost below fastBufDays −0.225, so starving animals lose the food gradient. The 0.45 d threshold has no physiological anchor.

**Claim 3 (DR ridge): PARTLY, mostly an artefact.**
- The identity is trivial algebra. The existing code is already a first-order-valid all-action control variate: out-of-fold Q with world folds (`d1_rl.py:833-844,1450-1483`), an MPO E-step linear in η·Q to first order (`endor_rl.py:144+`), and `pg_adv = adv − q[chosen]` (`d1_rl.py:1692`).
- 0.0097→0.1209 compares R² against **different targets** (1.25 h vs 6 h returns), so it is not a like-for-like gain.
- λ=0.5 puts half the weight on a 1.25 h objective, which is the opposite of "zero myopia".
- The probe data is not in the repo: unverified, and possibly off-policy.

**Claim 4 (`eat_here` split): CONFIRMED, but incomplete.** `legal.ts:319-321` indexes `groups`, `targetSocial` and `resourceKinds` in parallel, so a split must splice all of them plus `options`. Splicing `null` is correct because `eat_here` groups never contain chimp IDs (`legal.ts:279-283`).

**Claim 5 (male vigilance): WRONG biologically.** Male gregariousness tracks patch size, swollen females and intergroup risk. A tonic "males want males" cost erases those elasticities, and it is target shaping on T-PTY-1/3.

**Claim 6 (clean start):** **CONFIRMED** that base d1 was never run on THREAT_SEEDS (v12 `0a` `parent_id` = v11 champion). The snake gets no endocrine effect, and playback gets an action-invariant kick (`endocrine.ts:83`). **The inference is unproven:** base w0 had 45.8% fruit, but also 7.40 km/d and 60.8% nesting, and scored −0.6661 overall.

**New findings**
- **N1. The threat composite rewards the wrong behaviour.** Snake "safe" requires moving ≥8 m or fleeing, and it penalises alarm calling without moving (`closed-loop-threats.ts:510-512`). Crockford et al. 2012 (the cited source) describe alarm calling and monitoring. It carries 0.50 weight (`autoresearch_v12.py:115-120`).
- **N2. Demography with the energy ledger is invalid at `ageRate>1`** (`energy.ts:593-595`, `docs/simulation.md:391`).
- **N3. Every run is the same season.** `startDoy` is pinned to [271,271] (`params.gen.ts:1982`), while the fruit bands are annual.
- **N4. T-ENE-7's swollen flag is troop-level** (`telemetry-v12.ts:552`), not party-level.
- **N5. DEV6 has been reused for selection across ~10 steps,** so −0.3892 carries winner's-curse bias. Seeds 48 and 7 are also the sim's own calibration seeds (`e-bench.ts:36`).

## 2. Attack the premise

The roadmap adds one cost term per lagging target: vigilance for party size and patrols, `c_repair`, `mat_sep`, `border_staleness`, `proceptive`. Its table names held-out rows (T-PTY-3, T-SOC-10, T-RNG-5, T-ENE-7, T-INF-*, T-COM-2/3) as design targets, and one of its gates "protects T-RHY-10", which is a held-out truth row.

That cannot answer the council's question. Macro patterns engineered into `s_bio` are designed in, not emergent, and the held-out set stops being clean.

In Tinbergen terms, it turns *functions* (coalition safety, territory) into tonic *proximate* drives. Yet the real proximate levers (patch size, swelling, bonds, stranger calls) already exist in the sim.

The alternative: fix frugivory with a target-blind cost, then **pre-register the emergent prediction** that party size rises with fruit share and patch crop, and male parties grow when swollen females are present. If that coupling fails to appear, the loop fails the macro test, and that is itself the result. Judge success by **covariation, not by band hits**.

## 3. Phase 0 ($0 CPU), in order

**Subtract first**
1. Delete the dead keys and the Python fallbacks (make them raise). *Gate:* stage weight dicts ⊆ `V12_CRITIC_COST_WEIGHTS`; bio without `cBuf` raises.
2. **Cut:** male vigilance, the 0.20 h eCB gate, `exp(-d_snake)` (a stimulus-defined reward), the aff/str packet tags, the λ-blended Q. **Defer** `c_repair`, 2c and 2d until the §2 test has run.

**Fix measurement**

3. Telemetry: meat share counts `V.MEAT` only; party-level swelling for T-ENE-7; exclude infants from gut density. *Gate:* a world with plant shares only gives meatShare=0.
4. Truth rows into `sealed-field.ts`. Dev runs write T-ENE-2 only; the 25 held-out rows go to a **blinded file opened only after the sealed run**. *Gate:* exact equality with `bench-run.ts` on RULES, seed 1001.
5. Pre-register a re-specified threat metric (report the old one too):
   - Snake: alarm, or monitor at 2–15 m, and no feeding within 8 m.
   - Small-party playback: silent, no approach.
   - Large-party playback: approach or countercall.
   - *Gate:* unit tests on synthetic tracks.

**Fix wiring**

6. Hazard: write before the early return; tag the **caller's sector**, not the listener's zone; keep eCB at 0.5 h. *Gate:* a 300 m playback at tick 0 tags only the caller sector; a 4 m snake at tick 0 tags the zone.
7. Emit `coalitionPeerIds` and stop crediting strangers. *Gate:* a 3-male patrol gives `patrols_together=1` per partner and 0 for the stranger.
8. `eat_here` split (four-array splice) plus permutation-invariant Stage-1 memory summaries. *Gate:* 50× permutation identity; `legalTargetRequest(split,k).candidates==groups[k]`; ≤256 tokens on 1,000 worst cases; memory survival ≥0.95.
9. cBuf anchored at full foregut plus a non-negative reserve, with no flat cap; day-gate `c_affil` (its removal is tested as a G2 ablation). *Gates:* `dc/dbuf<0` on [−1, thr); c=0 above; `affilDefH=0` while nested.
10. Horizon ≥1.25 d (ends around midday); save transitions (npz) so critic work can continue on CPU. *Gate:* config assertion; file written in a smoke run.
11. Build the probe harness (§4) on the `standin` kernel (`scripts/lib/kernels.ts`). *Gate:* it recovers a planted effect with ≥95% power.

**Exit:** hash `215ed6ab282a57de`, all tests green, no frozen-path diff.

## 4. Evaluation harness

Training seeds ≥1001. Finalists are compared once on a **fresh validation set, seeds 5001–5010**.

**Level 1: causation (state → action)**

Packet do-interventions edit one field and hold everything else fixed. Thresholds are my judgement and should be pre-registered.

| Intervention | Pass threshold |
|---|---|
| Hunger (gut≤20%/res≤0 vs ≥80%/+10%) | ΔP(feed) ≥0.20 |
| Water deficit | ΔP(drink) ≥0.10 |
| Sleep pressure | ΔP(nest at dusk) ≥0.15 |
| Loneliness | ΔP(groom) ≥0.05 |
| ≥3 vs ≤1 males at a playback (Wilson 2001) | ΔP(approach/countercall) ≥0.15 |
| Irrelevant edit (±1 °C, name swap) | Each effect above must be ≥5× this one |

Closed-loop forks clone the world at 10:00 on day 2:
- Deprivation: ≥+15 min feeding in the next 3 h.
- Remove the top grooming partner: grooming search rises.
- Wipe the focal's Ladybug graph: revisit accuracy drops.

Memory ablations must separate Ladybug from the sim's own beliefs. Ladybug starts empty while the sim chimps carry `synthYears=20` of history, so 7-d runs measure memory *acquisition*. Also check infant diet overlap (mother > random female) and hazard re-exposure avoidance followed by decay.

**Level 2: elasticities**

Mixed models with a seed random effect; pass = correct sign with a 90% CI excluding 0.
- E1: party size ~ patch crop.
- E2: male party size with vs without a swollen female.
- E3: male mean party > female mean party.
- E4: P(patrol) and P(hunt | colobus) rise with male count.
- E5: PC-MC conciliatory tendency >0; pant-grunt directional consistency ≥0.9.
- E6: lactating female day range < male day range.
- E7: pant-hoot rate lower at the border than in the core.

Only elasticities with **no held-out counterpart** may act as gates.

**Long horizons**

| Option | Can claim | Cannot claim |
|---|---|---|
| 7 d d1 (sealed) | Within-week behaviour at DOY 271 | Seasonality, demography |
| 30 d × 4 seeds d1 | Stationarity (per-day slope <1 SE), memory budget, condition drift | Annual rows |
| CPU student (existing stand-in), DAgger-checked: d1 runs for 0.5 d from 12 monthly student checkpoints, per-decision KL <0.10 and TOST-equivalent 7-d metrics | Annual range and monthly party/fruit rows, **labelled as student results** | Anything about d1 itself |
| T-DEM | Mediators only: female energy balance, injury and infanticide exposure | Scored T-DEM rows (a few births or deaths per community-year is underpowered even at 10 seed-years; see N2) |
| Quantised serving | A 3–5× speed-up still costs ≥$13 per 10-seed year | Fits the budget |

## 5. ≤$20 ladder

Secure RTX 4090 at $0.913/h, at 1.21 min per world-day (85/70).

| Phase | Work | Arithmetic | Cost |
|---|---|---|---|
| G1 | Base + v12-2a: DEV6 1.5 d (18 world-days, 22 min), threats (~40 min, unverified), probes (10 min), setup (15 min) | 87 min | **$1.33** |
| G2 | 8 iterations × 21 min (unverified) + 4 dev evals × 11 min | 212 min | **$3.22** |
| G3 | 30 d stationarity: 120 world-days (also distillation data) | 145 min | **$2.21** |
| G4 | Validation: 3 finalists × 10 seeds × 1.5 d (54 min) + DAgger: 24 world-days (29 min) | 83 min | **$1.27** |
| G5 | Sealed run, holding a $2.50 reserve | 100 min | **$1.52** |
| **Total** | | | **≈$10.5**, ≈$9.4 contingency |

**Stop/go and rollback**
- **G1→G2:** clean-start only if base reaches fruit ≥40%, nesting ≥85% and ≤5 km/d; otherwise warm-start from v12-2a.
- **Promotion:** ≥5/6 seeds improve, or paired Δ >2 SE; otherwise roll back. Stop after 4 iterations with no promotion.
- **Abort** on deaths, fallbacks, >256 tokens, or memory survival <0.90.

**Sealed holdback.** Run once, and only when:
- one adapter is frozen and the analysis is committed by hash beforehand;
- Tier-B viability passes;
- DEV6 ≥ −0.3892, confirmed on validation seeds;
- the Level-1 probes and the 30-d stationarity check pass;
- at least $2 is available;
- it runs on Secure cloud with daily checkpoints into an unopened file.

Report the result whatever it shows.

## 6. Expected disagreements and risks

- **Vigilance and repair drives** will be defended as necessary for T-PTY and T-SOC. My position: they contaminate the held-out set.
- **"12.5×" Q** will be defended. My position: the comparison uses different targets.
- **Blinding truth rows on dev** slows iteration.
- **The new threat metric** breaks continuity with v11's 0.2207, so report both.
- **Student annual results** are not d1 results and must be labelled that way.
- **Risk:** party size may stay low after frugivory is fixed because of the sim's own ceiling (RULES reaches 3.33). That would be a finding about the frozen sim, not a licence to add drives.
