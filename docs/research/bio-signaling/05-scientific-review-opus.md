# 05 — Independent Scientific Peer Review (Round 1)

**Reviewer:** `critic` (independent scientific critic, read-only)
**Artifacts under review:**
- [`04-neurosymbolic-bio-graph-spec.md`](./04-neurosymbolic-bio-graph-spec.md) (525 lines, 118 refs)
- [`bio_constellation_graph.json`](./bio_constellation_graph.json) (46 nodes, 135 edges, 7 scenarios, 5 lifespan stages)
- Spot-checked: [`01-metabolic-circadian.md`](./01-metabolic-circadian.md), [`02-stress-social-sapolsky.md`](./02-stress-social-sapolsky.md), [`03-plasticity-memory-lifespan.md`](./03-plasticity-memory-lifespan.md), `src/rl/bio-meta.ts`, `src/types.ts`, `training/v2/ladybug_memory.py`, `data/targets.json`

**FINAL VERDICT (Round 3): ✅ APPROVED.** All 3 Major, 9 Moderate and 14 Minor items from Round 1, and the Round-2 residual R1, have been resolved and independently re-verified (see §8–§9).

*Round-1 verdict (historical): MAJOR REVISION REQUIRED (3 Major, 9 Moderate, 14 Minor).*

---

## 0. Summary assessment

This is a strong and unusually careful synthesis. The four textbook myths named in the brief are handled correctly. Dopamine is modelled as tonic "wanting" plus phasic RPE driving D1/D2 plasticity, with β-endorphin carrying "liking". Testosterone follows the Challenge Hypothesis and is gated by cortisol. Oxytocin depends on context (in-group buffering vs. out-group parochialism). Cortisol has separate acute (inverted-U) and chronic (allostatic) regimes. The split between molecular t½ and functional τ_eff is exemplary, and so is the separation of `avp_osmotic` from `avp_social`. The RPE is computed from `bioDelta.dDrive − PolicyRule.ema_d_drive`, which keeps the learning signal score-blind.

The weaknesses are of three kinds:
1. **Leakage of held-out targets:** the design quotes sealed target bands and hard-codes behavioural multipliers that line up with them.
2. **The JSON is not a stable, faithful, executable copy of the spec:** a JSON-driven simulator (which is exactly what the visualizer will build) is linearly unstable, and the JSON's coefficients disagree with the spec's equations.
3. **"Structural analogy" is really attribute-prototype matching.**

Several smaller biological errors also need fixing: the sign of the pineal noradrenergic input, the missing circadian oscillator, the merged striatum/hippocampus node, a misread chimpanzee myelination citation, and where out-group oxytocin is routed.

---

## 1. Neurobiological & Sapolsky fidelity

| Check | Verdict | Notes |
| :--- | :---: | :--- |
| Dopamine ≠ pleasure (RPE + incentive salience, D1/D2) | ✅ Pass | Node text, equations (§5.1) and the "liking" split are all correct. Minor: report `da_tonic` and `da_phasic` separately in readouts. As written, the Ripe-Fruit scenario shows DA 0.78 even when the animal is sated, which only makes sense as a phasic signal. |
| Testosterone (Challenge Hypothesis, not "aggression = T") | ✅ Pass (with caveat Mo9) | Saturating winner effect, loser effect and the cortisol brake are good. The Dual-Hormone interaction is small in meta-analysis (r ≈ −0.06; Dekkers et al., 2019). "Generous sharing/policing" comes from human data (Eisenegger et al., 2010) and should be flagged as such. |
| Oxytocin (context-dependent, not "love hormone") | ⚠️ Partial (Mo3) | In-group buffering is right. But out-group OT feeds `status_competition_drive`, whose actions include within-group `contest`. Biologically, intergroup threat **raises in-group cohesion** (Samuni et al., 2017). It does not raise within-group dominance contests. |
| Cortisol: acute inverted-U vs. chronic allostatic load | ⚠️ Partial (Mo1, M2) | The acute/chronic split is right. Missing: the **diurnal rhythm and dawn peak/CAR** (the node text mentions a CAR, but no edge or term implements it). This matters because chimpanzee ageing is specifically a **flattened diurnal slope** (Emery Thompson et al., 2020). The chronic loop can also lock in (M2). |
| Metabolic / osmotic / circadian signs & timescales | ⚠️ Partial (Mo1, Mo2) | Insulin, ghrelin, leptin, CCK/GLP-1, orexin and the osmotic signs are correct and the timescales are excellent. Errors: **NE → −melatonin** (wrong sign at the pineal), **no SCN Process-C oscillator**, **no wake-driven input to adenosine**, and AVP double-counted as a cause of thirst (minor). |

## 2. Citation integrity

All 118 references in §8 are real publications, and I spot-checked the attributions for the key claims. No fabricated references were found. Issues:
- **Misread evidence (Moderate, Mo7):** Miller et al. (2012, *PNAS*) is cited for an adolescent PFC/limbic gap in chimpanzees. Its actual finding is that chimpanzee neocortical myelination reaches **adult-like levels around sexual maturity**, whereas human myelination continues long past late adolescence. The paper therefore argues for a **smaller** PFC maturation gap in chimpanzees than in humans. The chimpanzee-specific evidence is Rosati, Emery Thompson, Atencia & Buckholtz (2023, *J Exp Psychol Gen*): adolescent chimpanzees are **more risk-seeking** but **not** more impulsive on intertemporal choice, and they show more emotional reactivity.
- **Wrong citation for an edge (Moderate, part of Mo2):** `adrenaline_ne −→ melatonin` cites Saper et al. (2005), which does not support it. Sympathetic NE from the superior cervical ganglion is the **stimulatory** night-time drive of pineal melatonin synthesis via β1/α1 receptors (Reiter, 1991, *Endocrine Reviews*).
- **Minor misattributions:** `dlpfc_vmpfc −→ cortisol_acute` cites Sapolsky, Krey & McEwen (1986), which is about **hippocampal** feedback; for mPFC feedback cite Diorio, Viau & Meaney (1993, *J Neurosci*). `social_bonding_cue +→ serotonin` cites Raleigh et al. (1991), which shows the opposite direction (5-HT → affiliation and dominance acquisition). Pontzer et al. (2021) has the wrong author order and volume/issue: it is Pontzer, Brown, Wood, Raichlen … *Curr Biol* 31(8):1804–1810.e5.
- **Evidence tiers (Moderate, Mo9):** several edges rest on human intranasal-OT studies (De Dreu 2010; Kirsch 2005), which have known replication and methods problems (Walum, Waldman & Young, 2016, *Biol Psychiatry*). Others rest on rodent mechanism (Huber 2005; Oyegbile & Marler 2005 in California mice) or on human-only Dual-Hormone data. The JSON should carry an `evidence_tier` per edge (`primate_field` / `primate_lab` / `rodent_mechanistic` / `human` / `modeling_assumption`). It should also say plainly that the coefficients are modelling assumptions and not "verified" quantities.

## 3. Systems dynamics & control stability (independent numerical audit)

I built the signed weighted adjacency matrix of all L2+L3 edges in `bio_constellation_graph.json` and linearized the stated leaky-integrator form, `dx/dt = (F(x) − x)/τ` with `F ≈ b + W·x`. A fixed point is locally stable only if every eigenvalue of W has real part < 1.

| Subsystem | max Re(λ(W)) | Interpretation |
| :--- | :---: | :--- |
| All L2+L3 (including GR self-loop −0.55) | **1.035** | **Unstable**: drifts until it saturates at the clip bounds. |
| Stress core {cortisol, amygdala, dlPFC, allostatic_load} | **1.000** | Marginal: no restoring force. |
| Fast core {cortisol, amygdala, dlPFC} | 0.793 | Stable. The slow allostatic loop is what tips the system over. |

Strongest positive loops (product of weights): cortisol→amygdala→cortisol **0.275**; cortisol→allostatic→cortisol **0.227**; dlPFC⊣amygdala⊣dlPFC **0.220**; cortisol→allostatic→amygdala→cortisol 0.161; cortisol⊣dlPFC⊣cortisol 0.158. Together they outweigh the single GR self-loop. Scenario 7's saturated values (Cort 1.00, A_load 0.88) are consistent with this **latch-up attractor**, and nothing shows that the system recovers once the stressor is removed. Biologically, hysteresis is realistic but recovery is real too: Sapolsky's baboons normalized when the hierarchy changed. → **M2**.

Other dynamics findings:
- **The spec and the JSON disagree on coefficients** (→ M2). The allostatic threshold is 0.45 (§3.2), 0.50 (§3.1 table) and 0.55 (JSON condition). The insulin-resistance cap is 55% (`S_ins ≥ 0.45`) in the spec but 40% in JSON `stability_guarantees`. GR feedback is divisive `1+γ_GR` in the spec but a −0.55 self-edge in the JSON. amygdala→cortisol is 0.38 vs 0.55; threat→cortisol 0.78 vs 0.65; adenosine→cortisol 0.22 vs 0.35. SHY is `0.90+0.10·inertia·conf` in the spec but a per-stage `shy_retention` of 0.90–0.98 in the JSON.
- **"Provable stability" overclaims** (→ Mo8). The convex-combination argument proves only **boundedness** (forward invariance of [0,1]). It does not rule out multistability or oscillation. With large ChimpBench steps (`dtH` can reach hours) and α→1, exponential-Euler on a **coupled** system becomes the fixed-point iteration x←F(x), which can oscillate with period 2. Some bistability is intended (the VLPO flip-flop and the PFC–amygdala seesaw) and should be stated as such.
- **Graph gaps that a JSON-driven simulator would expose:** `adenosine` has no input except sleep clearance, so it never accumulates. `prolactin` has no inputs. No hippocampus→HPA brake exists.

## 4. LTP/LTD, synaptic tagging & hierarchical memory/analogy

What works well: the dichotomous D1/D2 rules with soft ceilings; extinction as a separate inhibitory trace (`w_ext`) with stress-induced renewal through `PFC_eff`; synaptic tagging and capture (STC) with a 1.5 h tag and ±2.5 h capture window, which is consistent with Frey & Morris (1997) and Redondo & Morris (2011); the backward-compatible Cypher schema.

Problems:
- **M3: the analogy is not structural.** φ_rel is a 5-D vector of **unary attributes** (reliability, empty ratio, hazard score, trust, threat), scored by cosine/RBF similarity to a centroid. In Gentner's (1983) taxonomy, attribute overlap without shared relational structure is "mere appearance" or literal similarity. Structure-mapping requires a one-to-one, role-consistent alignment of **relations** with systematicity. TEM (Whittington et al., 2020) likewise factorizes *relational structure* away from sensory identity. The `depleted_seasonal_crown` archetype also just reproduces the existing `empty_revisit_hours = 18.0` rule in `ladybug_memory.py`.
- **Mo4: merged `striatum_hippocampus`.** Merging the two prevents the best-established effect of stress on memory: stress shifts control from hippocampal "cognitive" memory to dorsal-striatal habit memory (Schwabe & Wolf, 2013, *TiCS*). That shift is one of the Arnsten/Sapolsky points the brief requires. The merge also leaves out the classic hippocampal GR brake on the HPA axis (Jacobson & Sapolsky, 1991).
- **Mo5: no aversive teaching signal for near-misses.** D2/NoGo LTP is driven by negative δ, but δ comes from homeostatic drive change. A viper near-miss with no injury gives δ≈0 and so produces no avoidance learning. Pavlovian threat learning uses the threat cue itself as the US (amygdala), not a DA RPE. This bears directly on v10's 68.4% snake avoidance.
- **Mo6: SHY causes absolute forgetting.** Nightly ×0.90 shrinks an unused rule to 0.9^30 ≈ 4% in a month; even the maximum protection (≈0.965) leaves 34%. SHY (Tononi & Cirelli, 2014) renormalizes **net waking potentiation** so that relative strengths are preserved. It does not exponentially erase long-term traces. Rare but lethal hazard memories (snake, leopard, border ambush) are among the most persistent memories biology keeps.
- Minor: PRP generation `P ∝ N·C` is monotonic, contradicting the inverted-U for hippocampal capture. D1-Go LTP is gated by `G_hipp` (hippocampal ACh·BDNF) when it should use a striatal gate. Lonsdorf (2006) maternal observational learning is cited, but no social-learning channel exists. Tse's "2.5×" factor should be labelled a hyperparameter.

## 5. Lifespan plasticity

What works well: juvenile high BDNF and maternal scaffolding; lactating mothers' prolactin/OT, energetic draw and protective vigilance (with lower basal HPA); elder humanlike glucocorticoid ageing (Emery Thompson et al., 2020); Rosati et al. (2020) social selectivity.

Problems:
- **Mo7 (adolescent):** see §2. Split *risk-seeking/novelty* (raise `d1_go_gain` and `novelty_explore`, as supported by Rosati 2023) from *impulse control* (raise `pfc_control_w` from 0.55 to about 0.65–0.70, since chimpanzee intertemporal choice is already adult-like). Add the adolescent emotional-reactivity term to `amyg_gain`. Adolescence must also be **sex-specific**: in chimpanzees, adolescent **females disperse** (Stumpf et al., 2009; Kahlenberg et al., 2008) while males stay in their natal community and start challenging females, then males.
- **M1 (all stages):** `forage_range_scale` multipliers (0.65 / 1.25 / 1.00 / 0.68 / 0.78) hard-code a behavioural outcome that should *emerge* from energetics, infant-carrying cost, vigilance and party choice. They also coincide with held-out target bands (see §6).
- Minor: ageing is double-counted. The stage `bdnf_ceiling` of 0.42 is multiplied by (1−0.55·A) with an elder baseline A of 0.45, giving BDNF_eff ≈ 0.32. The −0.40·A term in `w_pfc` stacks on the stage `pfc_control_w`. This risks making elders *amygdala-biased*, which contradicts the more positive, selective and less aggressive profile in Rosati et al. (2020). Please report an elder calm-baseline run. Juvenile range scaling is meaningless because juveniles travel with their mothers.

## 6. ChimpBench grounding & score-blindness

What works well: all L1 sources exist in `BioDecisionMeta` and `types.ts` (`hindFill`, `sleepPressure`, `clock`, `affiliation`, `acute`, `arousal`, `daylight`, `stage`, `lactating`, `swelling`, `allies`, focal `rankOrder`/`isAlpha`). No component reads `candidate.score` or `candidate.reason`. `src/sim/` is untouched. The LadybugDB extensions map cleanly onto `observe_outcome`, `consolidate_sleep` and `fuse_probabilities`.

**M1: held-out target leakage.** Per `data/targets.json`, `T-RNG-5`, `T-FOOD-4`, `T-SOC-3` and `T-SOC-12` have `role: "held-out"`. The spec motivates its design with them (Exec Summary point 4; §4.2; §6, where lactating `range_scale 0.68` is linked to `T-RNG-5`). §7 Phase D quotes their exact acceptance bands (`T-RNG-5` 0.30–0.75, `T-FOOD-4` 4–15). The lactating `forage_range_scale = 0.68` sits inside the sealed `T-RNG-5` band, and the JSON lactating scenario also mentions `T-RNG-5`. Under the AUTORESEARCH-MAP protocol, the 104–112 held-out targets must stay unread until the one-shot final evaluation. (`T-ACT-2` and `T-PTY-1` are `fitted` and fine to mention in a dev context.)

---

## 7. Numbered revision list (sent to `@synthesizer`)

### MAJOR
- **M1 — Remove held-out leakage and target-shaped multipliers.** (a) Delete every held-out target ID and band (`T-RNG-5`, `T-FOOD-4`, `T-SOC-3`, `T-SOC-12`, and any other `role: held-out`) from `04` and the JSON. Phase D may say only "evaluated once on the sealed set". (b) Remove `forage_range_scale` from all stages and let range emerge from `metabolic_water_draw`, infant-carry/vigilance cost and drive arbitration. If any range prior is kept, give it a provenance from literature that is not among the target's own sources. (c) Add a one-line provenance note for every lifespan parameter.
- **M2 — Make the JSON a stable, faithful, executable copy of the spec.** (a) Use one source of truth: add a per-node `update_rule` (the F_i expression and its coefficients) to the JSON, and reconcile every mismatch listed in §3: allostatic threshold, IR cap, GR form, amygdala/threat/adenosine→cortisol weights, and SHY/`shy_retention`. (b) Restore stability. Lower the weights in the cortisol↔allostatic loop (e.g. A→cortisol 0.35→≤0.15 or cortisol→A 0.65→≤0.40), add a hippocampal GR brake edge (Mo4), and/or add explicit recovery edges (social buffering and sleep → −allostatic_load), so that the linearized max Re(λ) is ≤ 0.85 including all brakes. (c) Commit a verification script (e.g. `docs/research/bio-signaling/verify_constellation.py`) that reproduces the §3.3 table **from the JSON alone** and adds three tests: (i) chronic subordination for 14 d followed by stressor removal, where allostatic_load must fall below 0.30 and cortisol must return to baseline within ≤ 30 d; (ii) an acute viper *transient* (a 0.25 h pulse) that returns to baseline within ~3 h, reported as peak plus recovery and not as a 24 h clamped steady state; (iii) a ±0.1 perturbation-recovery test at each scenario's fixed point.
- **M3 — Make the analogy genuinely relational or rename it honestly.** Either (a) represent each Schema as a small typed **relational graph** with role variables, for example `(X)-[OUTRANKS]->(SELF)`, `(X)-[ALLIED_WITH]->(Y)`, `(SELF)-[LOST_TO]->(X)`, `(P)-[EN_ROUTE_TO]->(WATER)`, `(P)-[ADJACENT]->(BORDER)`, `(P)-[EMPTY_AFTER_VISIT_BY]->(PARTY)`. Transfer would then require a role-consistent one-to-one mapping (a maximum common relational subgraph with a systematicity bonus, as in SME; Falkenhainer, Forbus & Gentner, 1989) stored as LadybugDB relation tables. Include at least one worked example that attribute similarity *cannot* solve, such as "rival A's ally B" mapped to "rival C's ally D". Or (b) relabel §5.2 and the JSON as "feature-prototype schema generalization (CLS neocortical statistics)" and drop the Gentner/TEM claims.

### MODERATE
- **Mo1 — Circadian architecture.** Add a `scn_clock` (Process C) oscillator node: a 24 h endogenous phase entrained by `circadian_light`, wake-promoting in diurnal primates (Edgar, Dement & Fuller, 1993). Split it from the VLPO sleep switch. Wire `scn_clock` → +cortisol (dawn peak/CAR), → melatonin timing gate, → dusk `sfo_ovlt` (Gizowski 2016 is about SCN clock neurons, not the sleep state), and → −VLPO by day. Add an L1 `sleep_pressure` sensor (`sleepDebt`/`sleepPressure`) or a wake-duration edge → +adenosine (Porkka-Heiskanen 1997), so that Process S accumulates in the graph. Give `prolactin` an input (lactation/nursing context).
- **Mo2 — Melatonin sign.** Remove or replace `adrenaline_ne −→ melatonin` (−0.30·T_threat in F_mel). Pineal NE is *stimulatory* (Reiter, 1991). Threat already blocks sleep through `adrenaline_ne −→ scn_vlpo_sleep`.
- **Mo3 — Route out-group oxytocin correctly.** Change `oxytocin(out-group) → +status_competition_drive` to target in-group cohesion and coalition defense (e.g. `affiliation_grooming_drive` via `keep_with_party`, plus a conditional `confront_strangers` only with enough allies). Add OT(out-group) ⊣ within-group `contest`. Keep `avp_social` as the territorial/agonistic route.
- **Mo4 — Split `striatum_hippocampus`** into `hippocampus` (episodic/spatial; inverted-U; impaired by chronic load; GR brake → −cortisol, Jacobson & Sapolsky 1991) and `dorsal_striatum` (D1/D2 habit; *enhanced* by acute and chronic stress; Schwabe & Wolf 2013). The PFC–amygdala arbitration should also tilt control toward striatal habit under stress.
- **Mo5 — Aversive teaching signal.** Define `δ_aversive = max(−δ_t, κ_threat·acute_threat_cue·G_amyg)` for NoGo LTP and hazard tagging, so that threat percepts without injury still teach avoidance. This is score-blind and preserves v10's snake and stranger behaviour.
- **Mo6 — SHY without erasure.** Apply proportional downscaling to the **net waking increment** (`w ← w_consolidated + ρ·Δw_today`) or to all weights but with a floor for traces with high capture/threat (e.g. `capture ≥ 0.6` or `hazard_tag ≠ ""`). Reconcile with per-stage `shy_retention`. Show that a single viper-corridor memory keeps at least 50% of its strength after 30 nights.
- **Mo7 — Adolescent biology.** Fix the Miller (2012) interpretation and add Rosati et al. (2023). Separate risk-seeking from impulse control as in §5. Add sex-specific adolescent modifiers (female dispersal/emigration vs. male philopatry and dominance onset).
- **Mo8 — State the stability claim honestly and integrate safely.** Rename "Provable Control-Theoretic Stability" to "bounded (forward-invariant) dynamics". Add sub-stepping (`dt_sub ≤ min(0.05 h, τ_min/2)`) inside each `bioDelta.dtH`. List the bistable switches that are intended.
- **Mo9 — Evidence tiers.** Add `evidence_tier` to every edge and node. Flag human intranasal-OT (Walum et al., 2016), Dual-Hormone (Dekkers et al., 2019, small effect), and rodent-only edges. State that coefficients are modelling assumptions.

### MINOR
1. Ageing double-counting (bdnf_ceiling × allostatic; `w_pfc` −0.40·A) → pick one channel and report an elder calm-baseline w_pfc/w_amyg.
2. `avp_osmotic → sfo_ovlt` double-counts osmolality. AVP does not cause thirst; Ang II is driven by **volume** (hypovolemia, injury blood loss). Split or relabel.
3. PRP `P ∝ N·C` → make it the amygdalar PRP source explicitly, or apply the hippocampal inverted-U.
4. Gate D1-Go LTP with a striatal gate, not `G_hipp`.
5. Add a maternal/ally observational-learning channel or drop the Lonsdorf (2006) claim.
6. Recategorize `allostatic_load` as `state_integrator` (it is a construct, not a hormone).
7. dlPFC→cortisol citation → Diorio, Viau & Meaney (1993).
8. Raleigh (1991) direction (5-HT → affiliation/dominance) → fix the edge citation.
9. Pontzer et al. (2021) bibliographic details → Pontzer, Brown, Wood, Raichlen … *Curr Biol* 31(8):1804–1810.e5.
10. Report `da_tonic` and `da_phasic` separately (scenario table and `BioStateSnapshot` should add `da_phasic`).
11. The §3.3 caption "strictly bounded in [0,1]" conflicts with G_amyg = 1.05 (a gain, not a state) → clarify.
12. "8 brakes" vs 7 table rows → reconcile.
13. Optional: orexin should receive a stress/threat input; glucocorticoid → appetite/NPY.
14. Unverified performance claim in Phase B ("sub-0.1 ms per chimp") → mark as a target, not a fact.

---

## 8. Round-2 verification log (independent re-audit)

**What I re-ran myself:**
- My own linearized loop audit (`scratch/audit_graph.py`) on the revised JSON (50 nodes, 159 edges).
- `python3 verify_constellation.py` (exit 0, all assertions PASS).
- A read-through of the revised §3–§7 and §8, plus grep checks for leakage.

| Item | Status | Independent evidence |
| :--- | :---: | :--- |
| **M1** Held-out leakage & range multipliers | ✅ Resolved | `T-RNG-5`, `T-FOOD-4`, `T-SOC-3`, `T-SOC-12` and `forage_range_scale` are absent from both files. Phase D now says only "evaluate once on the untouched sealed set"; dev diagnostics use only the `fitted` `T-ACT-2`/`T-PTY-1`. Ranging now emerges from `metabolic_water_draw`, `carry_locomotor_cost_mult`, prolactin and vigilance. A provenance column was added. |
| **M2** Stability + single source of truth | ✅ Resolved on stability; ⚠️ R1 open on documentation | **My audit:** L2+L3 max Re(λ) = **0.667** (was 1.035). Stress core {cort, amyg, PFC, A, hipp, str} = **0.607**. The strongest positive loop is now NE⊣VLPO⊣NE at 0.135, which is the *intended* flip-flop. Coefficients are reconciled. Every L2 node has inputs. The verifier executes from the JSON and passes: 14 d chronic stress then recovery (A 0.63→0.28 and cortisol back to baseline in 5 d); a 0.25 h viper pulse that recovers within 3 h; ±0.1 perturbation recovery. **Remaining gap (R1):** the *formulas* of the 24 edge `gate` types, the 8 `update_rule.kind` types and the derived readouts (G_hipp, G_str, G_amyg, δ_aversive) exist only in the Python, not in the JSON. |
| **M3** Relational analogy | ✅ Resolved | Typed role/relation schema (`Schema`, `SchemaRole`, `SCHEMA_REL`, `REL_LINK_*`) with an injective, type-consistent SME mapping that includes order-2 relations. The worked example "rival C's ally D" (S = 1.00) vs. the attribute-identical E (S = 0.40) is exactly a case attribute similarity cannot separate. |
| **Mo1** Circadian | ✅ | Separate `scn_clock` oscillator and `vlpo_sleep_switch`; dawn cortisol/CAR, flattened in elders via `diurnal_cortisol_slope` (matching Emery Thompson 2020); dusk OVLT driven by the SCN; `sleep_wake_load → adenosine`; `reproductive_care_cue → prolactin`. |
| **Mo2** Melatonin sign | ✅ | NE⊣melatonin removed; Reiter (1991) cited; melatonin is driven only by light and SCN. |
| **Mo3** Out-group OT | ✅ | OT_out now drives cohesion (+affiliation) and suppresses within-group contest (−status). |
| **Mo4** Hippocampus / striatum split | ✅ | Hippocampus (inverted-U, chronic-impaired, GR brake −0.28) vs. dorsal striatum (stress-enhanced). Scenario 7 shows Hipp 0.60 < Str 0.98, the "thinking → doing" shift. |
| **Mo5** Aversive teaching signal | ✅ | δ_aversive = 0.54 on a zero-injury viper near-miss. |
| **Mo6** Non-erasing SHY | ✅ | Downscaling now applies to the increment, with a hazard floor; 86% retained after 30 nights; noise pruned. |
| **Mo7** Adolescence | ✅ | Miller (2012) now read correctly; Rosati et al. (2023) added; `pfc_control_w` = 0.68; sex-specific female dispersal (Stumpf 2009; Kahlenberg 2008). |
| **Mo8** Honest stability claim + sub-stepping | ✅ | Claim restated as "bounded dynamics"; dt_sub ≤ 0.035 h; two intended bistable switches listed. |
| **Mo9** Evidence tiers | ✅ | `evidence_tier` on 50/50 nodes and 159/159 edges (77 rodent_mechanistic, 25 primate_field, 20 primate_lab, 24 human, 13 modeling_assumption). A modelling disclaimer is added, with Walum (2016) and Dekkers (2019) caveats. |
| Minors 1–14 | ✅ | Verified: elder calm PFC 0.66 ≫ AMYG 0.05 (no ageing double-count); P_hipp/P_amyg split; D1 gated by `G_str`; Lonsdorf channel; `state_integrator`; Diorio (1993), Raleigh (1984), Pontzer (2021) fixed; `da_tonic`/`da_phasic` split; latency stated as a target. |

**Round-2 residual (one item, small):**
- **R1:** Add to `bio_constellation_graph.json` a `gate_definitions` object (all 24 gates), an `update_rule_kinds` object (all 8 kinds, e.g. `scn_oscillator` = 0.45·(0.50+0.38·cos(2π(h−peak)/24)) + 0.55·Σ, `ach_sleep_switch`, `bdnf_trophic`, `schema_crystallized`, `insulin_ir`, `bistable_sigmoid`, `stage_scaled_clip`, `linear_clipped`) and a `derived_readouts` object (G_hipp, G_str, G_amyg, δ_aversive, inverted-U forms). Each needs an exact formula string identical to `verify_constellation.py`. Then fix the verifier docstring, which currently claims "no hardcoded parallel equations". Without this, the visualizer cannot reproduce the dynamics from the JSON alone, and M2(a)'s single-source-of-truth requirement is only partly met.

**Non-blocking notes (no action required):**
- Lactating OT saturates at 1.00 even at calm baseline, leaving no headroom for nursing or grooming surges; consider a lower gain.
- Scenario 7 saturates cortisol (1.00) and PFC (0.10 floor). This is acceptable because recovery is demonstrated.
- Recovery from chronic stress in 5 d is quick compared with field timescales (weeks).
- The verifier initializes `testosterone_male` for every stage, ignoring females.
- The perturbation residual for L2+L3 after 168 h (0.0275) reflects the slow 72 h/168 h integrators, which is expected.

---

## 9. Round-3 verification & final verdict

- **R1 resolved:** `bio_constellation_graph.json` now has top-level `gate_definitions` (24/24 gates used by edges, each with a JS-ready `formula`, `params` and `description`), `update_rule_kinds` (9/9 kinds used by nodes) and `derived_readouts` (`da_tonic`, `da_phasic`, `G_hipp`, `G_str`, `G_amyg`, `delta_aversive`, `P_hipp`, `P_amyg`). I checked that no gate or kind is undefined. I spot-checked `inverted_u_pfc` (NE* = 0.35, k = 4.5, cortisol² brake 0.55), `dawn_car` (peak 07:30, σ = 2.5 h × `diurnal_cortisol_slope`), `gr_self_feedback` (erosion ≤ 45%), `challenge_win_loss` ((1−T)·{+1, −0.6}), `scn_oscillator` and `G_amyg`; each matches the Python and the spec. The verifier docstring is now accurate.
- **Optional polish confirmed:** calm lactating OT is 0.89 (headroom restored); midday-heat lactating OT is 0.79; testosterone is initialized by sex.
- **Final independent re-runs:** my audit gives max Re(λ) = 0.667 for L2+L3 and 0.607 for the stress core. The only positive loop above 0.1 is the intended NE⊣VLPO flip-flop. Leakage tokens: 0. `verify_constellation.py` exits 0 with every test passing: integrity/coverage/leakage; eigenvalues; 0.25 h viper transient (peak NE 0.85, AMYG 0.86 > PFC 0.43, δ_aversive 0.54; full recovery within 3 h); 14 d chronic stress followed by recovery in 5 d (A 0.29, cortisol 0.19); ±0.1 perturbation (all-layer residual 0.0095); 30-night SHY retention of 86%; SME analogy D = 1.00 vs E = 0.40.

**Scientific sign-off.** The constellation now:
1. models dopamine as wanting plus RPE (never pleasure), testosterone under the Challenge Hypothesis with honest Dual-Hormone caveats, oxytocin as context-dependent and parochial, and cortisol with acute inverted-U, chronic allostatic and diurnal/ageing components;
2. has correct metabolic, osmotic and two-process circadian signs and timescales;
3. is locally stable and recoverable, with only the intended bistable switches;
4. implements a coherent Episode → Entity → relational SME Schema → PolicyRule hierarchy with STC, D1/D2, aversive teaching, extinction/renewal and non-erasing SHY;
5. uses biologically defensible, sex-aware lifespan stages with provenance;
6. stays strictly score-blind, with zero held-out target leakage.

All coefficients are explicitly labelled as calibrated modelling assumptions and graded by evidence tier. **APPROVED for visualization and for the Phase A–D migration.**


---

## 10. Addendum: Review of `06-prior-art-neurosymbolic-bio.md` and `07-LEARNING-AND-AUTORESEARCH-GUIDE.md`

### 06: prior-art accuracy (Round 1 → resolved)
- **Citation check:** all references are real. One author list was wrong: Lones et al. (2014) is actually Lones, Fuente, Turner, Caves, Stepney, Smith & Tyrrell. **Fixed.**
- **Missing prior art that bears on the novelty claims:** Evers et al. (2014, EMO-model, *PLoS ONE*); Hemelrijk (1999, DomWorld, *Proc R Soc B*); Tadros et al. (2022, sleep-like replay, *Nat Commun*); Clopath et al. (2008, computational STC, *PLoS Comput Biol*); Moerland, Broekens & Jonker (2018, emotion in RL, *Machine Learning*). **All five added**, and the claim "unprecedented in computational ethology" was removed.
- **Implementation status:** the v11 row and the executive summary now say that v9/v10 are implemented, while v11 is specified and verified in isolation, with integration pending v11a–d. **Fixed.**
- **Overgeneralizations softened:** Keramati & Gutkin, Juechems & Summerfield, the active-inference dimensionality claim, and the Krichmar robot descriptions. **Fixed.**

### 07: ASD-STE100 readability, biological accuracy, guardrails (Round 1 → resolved)
- **Readability:** short, active sentences with plain analogies; the glossary now has 26 terms, including SWS and REM.
- **No myths reintroduced:** dopamine = wanting + RPE (not pleasure); testosterone = status amplifier; oxytocin = parochial and context-dependent; allostatic load = a wear counter, not a hormone; adolescence described in chimpanzee-specific terms.
- **Fixed:**
  - the v11 tense and novelty wording (now matches 06);
  - eigenvalue check described as a local linearized check, not a proof;
  - adenosine clearance by enzymes and reuptake kept separate from glymphatic waste clearance (Xie 2013, mice), in 07, the JSON and 04;
  - model numbers separated from biology (5-day recovery is a model result; real recovery takes weeks; "costly rematch");
  - SHY hazard floor marked as our modelling addition.
- **Playbook grounding checked against code:** `DEV_SEEDS`, `SEALED_SEEDS_7D`, `ref_weights()`, `eval-threats`, `eval-sealed` and the Ridge critic all exist in `training/v2/`. The only target IDs mentioned are the fitted `T-ACT-2` and `T-PTY-1`.
- **Leakage guard strengthened:** `verify_constellation.py` now rejects every `T-[A-Z]+-\d+` token outside the fitted allowlist, across the JSON, 04, 06 and 07.

**Verdict for 06 and 07: ✅ APPROVED.**

---

## 11. Addendum: Review of `bio_circuitry_decision_demo.html` (live circuitry → decision demo)

**Round 1 fixes:**
1. **Viper memory inverted the NoGo meaning.** It wrote w_nogo onto *escape* and then counted that w_nogo *in favour of* escape. Now the NoGo goes on the approach action (the fig trail, tagged as a hazard), and escape gets an avoidance Go from negative reinforcement. ✅
2. **Extinction targeted the wrong memory.** Grooming built extinction on the viper trace. Now grooming builds it on the social-caution trace, and a separate safe revisit of the trail builds it on the trail hazard (Quirk & Mueller 2008). ✅
3. **Border encounters ignored party size.** Out-group oxytocin now favours confronting strangers only when 3 or more males are present. Small parties (≤2 males) retreat (Wilson et al. 2001). ✅
4. **Two unjustified weight changes removed:** losing to a rival no longer suppresses intergroup defense, and an empty fig tree no longer boosts leaf-eating without a learning signal. ✅
5. **Sleep downscaling now uses the approved increment rule for every memory, and consolidation runs at dawn.** ✅

**Verified:** the demo embeds the v11.1.0 JSON and its sub-stepped ODE, and matches the calm baseline. All 9 events shift the decision in the biologically correct direction (including small-party border → escape and nursing-mother border → escape). There are no held-out target IDs; `candidate.score` appears only inside the embedded score-blindness statement.

**Non-blocking note:** the ≥60% floor on protected memories also applies to `w_go`, so the night can partly undo an empty-fig LTD on the fig tree. Ideally the floor would cover only hazard NoGo traces.

**Verdict: ✅ APPROVED.**
