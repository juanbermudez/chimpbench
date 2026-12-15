# ASTRA — Round 1 independent audit

**Recommendation: hold GPU spending and the sealed exam.** The existing critic leaks across validation folds, newborns can receive uncounted rules decisions, and training and serving use different sleep histories. All three affect the scientific interpretation of the proposed campaign.

Evidence below uses repository-relative filenames, with `scratch-astra/` relative to the council directory. CPU probes used Node 22.22.3 and the specified Python environment. No repository edits or GPU spending.

## 1. Verdicts on claims 1–6

1. **PARTLY.** Most implementation defects exist. The reported prevalence and several causal interpretations are unverified. Detailed findings follow.
2. **PARTLY.** The bulk algebra holds conditionally. Identical proportional emptying is subject to hindgut capacity. The proposed buffer normalization is a hypothesis (`energy.ts:584–590`, `reward.ts:127–140`).
3. **WRONG.** The scalar cancellation is correct, but double robustness, guaranteed variance reduction and comparable R² gains do not follow (`d1_rl.py:1268–1271,1455–1488,1680–1706`, `endor_rl.py:207–218`).
4. **CONFIRMED.** Preserve both `eat_here` kinds and insert the aligned `null` social entry. Rebuild all parallel arrays atomically (`facts.ts:30–32`, `legal.ts:274–304,317–328`).
5. **PARTLY.** Self-subtraction applies at **15 years**, not 12. The proposed weighting remains unvalidated (`hierarchy.ts:16`, `perception.ts:112,137–138`, `vec-env.ts:576`).
6. **PARTLY.** Zero-shot context fruit was 45.8%. No base threat result found. RL causation remains unverified. Snake has no direct physiological kick. Playback onset adds \(0.2(1-s)\), with subsequent state-dependent decay (`v11_campaign.log:30,93–96`, `interventions.ts:53–75`, `endocrine.ts:78–91,113–115`).

### Claim 1 breakdown

| Finding | Verdict and evidence |
|---|---|
| Dead weights and stale fallback | **CONFIRMED** — `tired/heat` leave inherited `sleep=2.2, thermal=1`. Python retains the 0.50 deadband and 1.25 threshold versus TS 1.26 (`autoresearch_v12.py:236–260`, `d1_rl.py:659–665,795–796`). |
| Sleep affiliation and hidden interoception | **CONFIRMED** — affiliation accrues continuously, stress/affiliation below 20% disappear from body text (`vec-env.ts:579,600`, `packet-v2.ts:69–73`). Prevalence unverified. |
| S1 aliasing and S2 truncation | **PARTLY** — independently measured 13,924/19,583 mixed menus (71.1%) and 2,955/37,953 missing rate strings (7.8%) under a different mock policy. The 91.2%/14.8% figures remain unverified (`packet-v2.ts:122–127,162–176,284–295`, `scratch-astra/fold.out:1–4`). |
| Threat memory | **CONFIRMED** — 200 m parser, first-choice return before hazard write, >0.5 h extinction delay versus 0.25 h episodes (`ladybug_memory.py:222–241,1182–1207,1589–1599`, `d1_rl.py:1861–1864`). Total playback exclusion unverified. |
| Peer and SME-4 | **PARTLY** — focal grooming excluded and companion IDs absent. Patrol leaders can still be chimp targets. SME accepts trust instead of mutual grooming (`bio-meta.ts:268,574–577`, `candidates.ts:1514–1518`, `ladybug_memory.py:1008–1016,1096–1113,1504–1507,1569`). |
| Multi-target tags | **CONFIRMED** — concrete entity tags suppressed by design, preventing arbitrary representative attribution (`ladybug_memory.py:1902–1908,1962`). |
| Meat and milk | **CONFIRMED** — generic shares count as meat. Milk contributes 5.405 kcal/g to pooled gut density, legitimately for physiology but confounding diet comparisons (`execution.ts:813–824`, `telemetry-v12.ts:343–348,383–395`, `params.gen.ts:267`, `energy.ts:132–139,802`). |
| Endpoints and truth | **CONFIRMED** — 24 h ends at 06:30, deficits are endpoint samples. Artifact magnitude unverified. All 26 truth readouts omitted (`state.ts:11`, `vec-env.ts:399,913–915,936–937`, `sealed-field.ts:393–433`, `truth-rows.ts:307–422`). |

**Additional defects.** Maternal separation reads unseen relatives' actual coordinates (`reward.ts:304–334`). Memory survival counts any surviving clause, with zero attempts receiving 1.0 (`ladybug_memory.py:2251–2265,2410–2414`). Smoke explicitly uses two sealed seeds (`autoresearch_v12.py:478–481,954–962`). Fusion promotion reads threat scores (`autoresearch_v12.py:880–890`). Training seed sequences restart every stage (`d1_rl.py:1594–1597`).

## 2. Attack the premise

**The roadmap mistakes short-horizon predictability for improved long-horizon credit assignment.**

I collected 28,549 mock-policy transitions across five training worlds, 1.5 days, memory off. Changing only world zero's realized stress integrals changed **all 19,699** of its S1 option predictions, maximum absolute change 0.642 at six hours and 0.878 at 1.25 hours (`scratch-astra/fold.py:14–30`, `fold.out:5–11`).

V uses grouped CV, but Q trains on other folds' residuals whose V fits include the evaluation world. Global residual standardization adds another dependency (`d1_rl.py:1235–1271,1450–1478`).

I repeated fitting with nested world exclusion and training-only scaling. Mean S1 R² across five worlds was:

| Predictor | Evaluation target | R² |
|---|---|---:|
| Slow | Slow | .0434 |
| Fast | Fast | .1450 |
| Fast | Slow | .0159 |
| Equal prediction blend | Slow | .0371 |

The fast predictor lost on the slow target in **5/5 worlds** (`scratch-astra/nested.py:8–34`, `nested.out:1–6`). This is a mock-policy counterexample. The original 16,281-transition result remains unverified.

Moreover, exponential MPO tilting and clipped importance/PPO ratios invalidate exact cancellation. With uniform binary probabilities, zero true advantage, scaled Q = \((1,-1)\) and η=1, first-logit ascent is \(0.380797-0.5=-0.119203\) despite zero intended update (`scratch-astra/algebra.py:1–5`, `d1_omni_backend.py:494–503`). No universal \(1-R^2\) guarantee exists.

## 3. Phase 0 — $0 CPU specification

Ordered mandatory gates. These are proposed acceptance tests, not claims that fixes already passed.

1. **Firewall and runtime.** Replace smoke sealed seeds with dedicated ≥1001 fixtures. Remove threat-dependent promotion, require complete finite viability records, allocate globally distinct training seeds. Pin Node 22.22.3. My two-worker import passed there and failed on 22.19.0 (`scratch-astra/pool.out:1–4`). Gate 100 randomized Tier-C substitutions produce identical promotion decisions, zero seed collisions, frozen hash `215ed6ab282a57de`, zero frozen diff.

2. **Population ownership.** Fail closed on invalid requests instead of executing rules (`vec-env.ts:743–757,865–867`, `sealed-field.ts:263–277`, `closed-loop-threats.ts:359–374`). Newborns start under rules and decide immediately before membership synchronization (`generation.ts:101`, `reproduction.ts:173–175`, `tick.ts:45–68`, `vec-env.ts:810–811`). My forced birth intercepted this with fallback count zero. A consumer-owned collection insertion guard assigned model control before append and passed the fixture (`scratch-astra/birth.out:2–4`, `guard.mts:9–15`, `guard.out:3`). Gate 100 births including restores, zero `rulesTap`/dice calls in controlled worlds.

3. **Train/serve parity.** Share tick accumulation, initial snapshots, decision settlement and keyed sampling across all adapters. Browser, sealed and threat paths omit bout integrals (`decision.ts:598–606`, `sealed-field.ts:227`, `closed-loop-threats.ts:323`). A four-hour awake nest fixture yielded allostatic load .48754 versus .46962 (`scratch-astra/algebra.out:2–3`, `bio_memory.py:361–391`). Fence reset generations and deduplicate retries (`decision.ts:573–578,599–600`, `serve_d1_v12.py:230–245`). Gate 1,000 replayed decisions spanning dawn, identical augmented packets, graph mutations and actions, zero duplicate writes.

4. **Conserved costs.** Reject unknown weight keys. Preserve effective sleep/thermal weights initially. Day-gate affiliation consistently. Replace unseen-relative distances with local evidence. Set bulk threshold 1.25 without deadband. For \(B=[dm-gut/\rho]_+/cap_F\), full-rate fig input contributes −0.06496 g-equivalent/min before clipping. Drupe shielding ratios are 5.90 versus 10.73 at 1.18 (`energy.ts:105–139,763–768,782–786`, `params.gen.ts:256–269,592–598`). Test normalized buffer separately, including its flat gradient below −0.225 days. Gate 10,000 matched states, nonnegative costs, TS/Python error ≤.001 after serialization, zero unseen-location sensitivity.

5. **Menus and memory.** Implement shared split, symmetric group summaries, rate-first rendering, compact continuous body cues, locally observed peer events deduplicated by bout. Separate audible attention from spatial hazard attribution. Write first exposure independently of outcome settlement. Gate 50 permutations/menu, zero lost legal targets or rates, ≥95% memory survival over 1,000 stressed packets, actual tokenizer ≤256, zero forbidden state fields. Test 300/800 m calls, witnessed grooming and delayed safe revisits.

6. **Critic and reporting.** Nest V, bootstrap, scaling and Q activation inside outer world folds. Require outcome-perturbation prediction drift <\(10^{-8}\), ≥5 worlds, \(|init\_corr|\le.05\). Disable Q unless common-target validation improves. Add truth probes and event-typed sharing, require identical observer/world hashes with diagnostics enabled or disabled. Run both framework suites and corrected smoke under 60 seconds.

**Cut** fusion, stress escalation, action-conditioned repair rewards, accelerated aging and automatic fast-Q blending.

## 4. Micro + macro evaluation harness

**Individual, 1.5–7 days.** Reserve diagnostic seeds 301–310. Clone matched decision histories, perturb one locally plausible state or memory input while holding legal menus fixed. Compare joint S1×S2 action probabilities, conditional log odds and realized outcomes. Test hunger/gut density, hydration, heat, sleep, affiliation, stress, reproductive state, rank/conflict and coalition visibility. Include memory-off, shuffled-owner and irrelevant-memory controls. Measure productive-tree revisits, dusk-to-breakfast alignment, grooming reciprocity, ally/rival discrimination, hazard renewal/extinction and maternal observation transfer.

Report paired world-bootstrap intervals and opportunity counts. Separate immediate decision sensitivity from subsequent ecological divergence. Threat fixtures currently start from rules-generated parties (`closed-loop-threats.ts:196–219`). Add identical perturbations and sham controls to policy-generated histories. Report the ten non-dev threat seeds separately.

**Collective, 7–30 days.** Compare full versus memory-off seven-day worlds, extending full-policy worlds continuously to day 30. Measure party-size distributions by sex, ≥3-male duration and coordination, hierarchy steepness and directed pant-grunts, aggression/repair networks, recruitment versus border silence, patrol initiation/completion, encounters and lethal events, hunting participation/captures/meat transfers, mating skew/guarding/consortships, swollen-day feeding, lactating range and mother-infant transfer. Report exposure-normalized rates, censoring and zero opportunities. Cluster inference by world.

**Track E.** Surface END `{2,3,8,9}`, ENE `{1,2,3,7,8}`, RHY `{1–6,8–10}`, INF `{1,2,3,5,6}`, SOC `{14–16}`. Follow `bench-run.ts:132–133,158–177,207`, including milk subtraction and isolated hooks. Preserve insufficient and excluded statuses. I count **37** explicit `NEEDS_YEAR` entries, not 41 (`e-bench.ts:107–116,175–190`).

**Years.** Checkpoint natural-time worlds every 30 days with simulator, observers, graph, plasticity, pending bouts and RNG state. Require exact resumed replay. Distill only teacher distributions on separate training worlds. Independently validate seven-day overlap, per-stage mean total variation ≤.05, rare-context ≤.10, and paired behavioral equivalence with preregistered margins. Student years support surrogate claims only. Measure seasonal food/range, growth, age/sex/cause mortality, fertility, censored birth intervals and stability across independent cohorts after separate burn-in. Life tables require decades (`field-bundle.ts:57–66`). Accelerated ledger demography is explicitly invalid (`energy.ts:607–609`).

## 5. Runpod ladder — maximum $18.26

Secure RTX 4090 planning rate $0.913/h (`V12-AUTORESEARCH-RESULTS.md:7`). Historical 5×1.5-day training took 33.4–34.5 minutes excluding dev, which took up to 11.6 minutes (`v12-1a-night-nesting-optfeat21/history.jsonl:1–2`, `ledger.jsonl:5`, `d1_rl.py:1735–1741`). The roadmap's 21-minute estimate is unverified. Its phase ranges sum to 9–11 hours, $8.22–10.04.

| Phase | Maximum minutes × $0.913/60 | Cost |
|---|---:|---:|
| Base and incumbent parity, DEV6, threats, startup | 90 | $1.37 |
| Clean-start, four 5×1.5-day iterations with dev | 4×55 | $3.35 |
| Two single-axis iterations with dev | 2×55 | $1.67 |
| Frozen diagnostic 30 days, paired seven-day ablation and probes | 600 | $9.13 |
| One-shot sealed, startup and export reserve | 180 | $2.74 |
| **Total** | **1,200** | **$18.26** |

Direct ten-world projections are 85×30/7 = 364 minutes and 85×365/420 = **73.87 GPU-hours/year, $67.44**. Reforecast from measured throughput. Stop optional diagnostics before consuming reserve. Balance cushion $1.63.

Run only after all CPU gates pass. Preserve the incumbent during clean-start adaptation. Promote only viable fitted DEV6 improvements, retain best adapter, rollback regressions exceeding .002. Require zero deaths/fallbacks/waiting, ≤256 tokens, survival ≥.90 and \(|init\_corr|\le.05\). Freeze only after beating −.3892 by ≥.01 on matched evaluation and ≥4/6 paired wins. Lock adapter, code, seeds, sampler and configuration permanently. No diagnostic-dependent selection. Run sealed once, 10×7 days, zero burn-in, with atomic durable output.

## 6. Open disagreements / risks

- Coalition-weighted vigilance may manufacture aggregation without cooperation. Test as one isolated axis.
- A higher fitted score cannot establish ecological validity. Macro diagnostics must remain independent even when disappointing.
- The birth guard needs lifecycle and serialization validation. Without it, population-wide autonomy remains unsupported.
- Exact browser parity, actual tokenizer compliance, clean-start superiority and multiyear teacher fidelity remain unverified.