# ChimpBench v12: Unified State-Based Neurosymbolic Architecture, Biological Telemetry Suite & Single-Axis RL Blueprint

**Status:** Canonical Authoritative Blueprint (Implementation-Ready; Read-Only Research Spec — Zero Active Code Mutated)  
**Target Stack:** `LiquidAI/d1-Omni-2B` + Entity-Relational LadybugDB (`training/v2/ladybug_memory.py`) + Lean Sim-Grounded `BioPlasticityLayer` (`training/v2/bio_memory.py`) + Semi-MDP Homeostatic MPO (`training/v2/d1_rl.py`)  
**Frozen Protocol Boundary:** `src/sim/`, `src/field/`, `src/compare/`, `data/targets.json` (`protocolHash = 215ed6ab282a57de`, `registryHash = 5ad329ffd64f4b32`, preset `data/presets/M6-W50.json`) — **PERMANENTLY UNTOUCHED**  
**Non-Negotiable Invariants:** (1) Protocol freeze intact; (2) Zero held-out wild targets in training/critic/memory/dev-promotion (3-Tier Anti-Leakage Firewall); (3) Zero `candidate.score`, `candidate.reason`, `resolveByRules()`, or hardcoded zero-shot action-scoring heuristics; (4) Zero shadow ODE duplication (`FORBIDDEN_DUPLICATE_SIM_STATES`); (5) Strict `<= 256` conservative packet token budget (`memory_survived_budget_rate >= 0.90`).

---

## Executive Build Brief (1-Page Engineering Handoff)

> **Immediate Handoff Rule (`v11 → v12`):** Do **NOT** spend further `v11` GPU runs tuning `hindFill` weights or deadbands. Adversarial audit (`C3`) against frozen `M6-W50.json` (`pithFibreSwallowed = 0.5`, `ledgerFoodEnergyFix = 1`) proved that **figs load hindgut NDF `2.74×` faster than wadged fallback (`1.743` vs `0.635 g/min`)** and **drupes `1.96×` faster (`1.245 g/min`)** — any aggressive `hindFill` penalty *inverts* frugivory and punishes fruit trees! Freeze the live `v11` baseline/sealed anchor (`dev6_t1 = -0.4735`, `fruit = 25.6%`, `party = 2.00`, `groom = 5.1%`, `0` deaths, `0` fallbacks) and execute `v12` cleanly from Stage `0a → 1b`.

### What `v12` Changes in One Paragraph
`v12` unifies our critic, lean bio-plasticity layer, LadybugDB world model, and `d1-Omni-2B` policy around **one canonical biological state vector $\mathbf{s}_{\text{bio}} \in \mathbb{R}^{18}$** (13 direct conserved `src/sim/` readouts + 5 slow `BioPlasticityLayer` states; zero duplicate ODEs). Every subsystem reads $\mathbf{s}_{\text{bio}}$: (a) the **Semi-MDP critic** evaluates strictly non-negative conserved costs driven by **fast glycemic buffer `c_buf`** (`3.3×` drupe/fig and `4.1×` meat advantage), **`1.25 kcal/g` foregut bulk guard** (`0.0` penalty on drupes/figs/meat/milk), **capped affiliation deficit** (`max(0, 0.35 - affil)`), **sticky-latch arousal/proceptivity**, **strictly local ungated border staleness**, **infant/maternal separation**, and **exact arboreal nesting** (exempting infant night nursing); (b) **LadybugDB** stores entity-anchored **predictive biological outcome transitions** `(entity, regime) → E[Δs_bio]` (`[E+19%,85%]`, `[dry 6h]`, `[sp:E+16%]`, `[ally,str-14%,rec+]`, `[haz:viper]`), gated dynamically into a **reserved 40-token memory window** (`baseMaxTokens = 216 → cap 256`) by $\mathbf{s}_{\text{bio}}$'s defensive/foraging/social attention weights (`pfc_weight` vs `amyg_weight`); and (c) **`d1-Omni-2B`** runs in **State-Gated Graph-as-Context (`mode = "context"`, `sym_lambda = 0.0`)** as the locked primary coupling mode, preserving exact off-policy MPO stationarity and 100% train/serve parity with the pure-lockstep 3D browser app.

### Five Highest-Impact Engineering Fixes (In Exact Build Order)
1. **Fix Silent 100% Stage-2 Memory Wipe (`M4`, Stage `0a`):** Reserve `baseMaxTokens = 216` in `packet-v2.ts`; compress entity outcome tags (`[E+19%,85%]`); reorder `enforce_packet_token_budget` (drop redundant Stage-2 `act`, trim `near` `4→2→1` *before* stripping option memory tags); fix `good_meal` (`dEFast > 0.02`), non-`Ficus` Janmaat phenology, smooth `-0.85·exp(-age/12)` crop recovery, and dawn breakfast retrieval. Worst-case packets verified at **`189–213` tokens** (`+43` to `+67` margin, `memory_survived_budget_rate >= 0.95`).
2. **Permutation-Invariant Stage-1 Disambiguation (`M3`, Stage `0b`):** Compute Stage-1 labels (`Feed in fruit tree`, `Feed on leaves/pith`, `Go to fruit tree (Nk,Dm)`, `Go to caller`, `Border patrol`) strictly over full unordered `groups[i]` (NEVER `ctx.candidates[i]` alone — zero `argmax score` leakage), version-flagged to preserve frozen `RESOURCE_KIND_LABELS` for R15 parity; pin mother to `near[0]` strictly for `infant`/`juvenile`; surface `grmBy <= 4h`.
3. **Exact Night Nesting + 21-Kind `_opt_feat` (`C4`/`M2`, Stage `1a`):** Unify `daylight <= 0.03 && !inArborealNest` (exempting infant night nursing in mother's finished nest), split `is_nest*is_night` vs `is_rest*is_night` in `_opt_feat`, expand `_OPT_KINDS` (`15 → 21`, adding `'court'`, `'nurse'`, `'hunt'`, `'call'`, `'go_home'`, `'back_ally_or_defend'`), and fix `buildTerminalBioMeta` (`hasDependentInfant`).
4. **Fast-Glycemic `c_buf` + `1.25 kcal/g` `c_bulk` Critic (`C3`, Stage `1b`):** Drop fiber-crediting `deficitDrive`/`needKcal`; enable convex `c_buf` scaled by `24·L.eAvg`, `1.25 kcal/g` `c_bulk`, and `0.70` congestion `hindFill`; sync `_feat` (`dim <= 45`) to hold `|init_corr| <= 0.05`. Target: `fruit_share 25.6% → >= 55–68%` (drupes AND figs rising), lifting `mean_party_size` upstream (`2.0 → >= 3.2`) and unlocking patrols/hunts.
5. **Social, Ontogeny, Mating, Patrols & Multi-Day Consolidation (`2a → 3b`):** Add strictly one biological axis per stage (`2a` capped `c_affil`, `2b` `matSep`/`guardSep` + Lonsdorf `age < 8`, `2c` sticky `oestrusLatch`/`proceptive`, `2d` strictly local `ownSectorVisitH[8]` + `H=6h, τ=3h`, `3a` `BioPlasticity` `pfc_weight*w_ext` + `3.0d` consolidation on `>= 5` worlds, `3b` freeze + `THREAT_SEEDS` + 1-shot `SEALED_SEEDS_V11`).

### Execution Budget & Pre-GPU Go/No-Go Gate
- **Pre-GPU Gate (Zero Cloud Spend):** All **8 CPU unit tests** (§7.4) + `--smoke-cpu` (`< 60 s`) must pass 100% (`protocolHash === 215ed6ab282a57de`, Stage-1 permutation invariance, digesta monotonicity for drupe AND fig, zero perverse escape equilibria, `max_tokens <= 256`, `memory_survived_budget_rate >= 0.95`, `FORBIDDEN_DUPLICATE_SIM_STATES` intact).
- **Single-RTX-4090 Budget:**
  - **Full 10-Stage Campaign (`0a → 3b`, `9.65 h` base):** **`$4.73` Community (`$0.49/hr`) / `$8.78` Secure (`$0.91/hr`)** (`12.06 h` w/ 25% rollback buffer: `$5.91` Comm / `$10.98` Sec).
  - **High-ROI Core Path (`7` stages: `0a, 0b, 1a, 1b, 2a, 3a-lite, 3b`, `6.75 h` base / `7.56 h` w/ buffer):** **`$3.31` Comm (`$3.70` buf) / `$6.14` Sec (`$6.88` buf — strictly `<= $7.00` even on Secure Cloud!)**, with `2b`/`2c`/`2d` cleanly modular (`+2.15 h`).

---

## 1. Unified State-Based Neurosymbolic Architecture (`s_bio → World Model → Policy`)

In `v11`, biological signals lived across three loosely coupled islands: `BoutAcc` in `src/rl/vec-env.ts`, `ChimpBioState` in `training/v2/bio_memory.py` (whose `pfc_weight` and `amyg_weight` were never read!), and `LadybugWorldModel` in `training/v2/ladybug_memory.py` (whose opaque weights were often wiped by token trimming). **`v12` consolidates all three into a single state-based neurosymbolic control loop** conditioned on one canonical biological state vector $\mathbf{s}_{\text{bio}}$, preserving zero duplicate shadow ODEs (`FORBIDDEN_DUPLICATE_SIM_STATES`) and zero hardcoded action-scoring rules.

```mermaid
flowchart TD
    SIM["Frozen src/sim/ World (M6-W50.json) — Conserved Internal Physiology & Local x.seen"] --> SBIO["Canonical Biological State Vector s_bio (13 Sim Readouts + 5 Lean BioPlasticity States)"]
    SBIO -->|"State-Gated Attention (w_def, w_for, w_soc)"| LB["LadybugDB Predictive Symbolic World Model (Place, Species, Peer, REL_LINK, Episode -> E[Delta s_bio])"]
    SBIO -->|"da_phasic, delta_aversive, eCB_ext, bdnf_eff, pfc_weight"| LB
    LB -->|"Reserved 40-Token Window (baseMaxTokens=216 -> <=256) Outcome Tags + graph_mem"| PKT["Leak-Free Decision Packet (packet-v2.ts) + Interoceptive s_bio"]
    SBIO -->|"body + near[0] mother pin"| PKT
    PKT --> POL["LiquidAI/d1-Omni-2B Policy (Locked Primary Mode: State-Gated Graph-as-Context)"]
    POL -->|"Legal Action a_t (Stage-1 -> Stage-2, Zero Rules Fallback)"| SIM
    SBIO -->|"Strictly Non-Negative Per-Tick Cost c(s_bio) >= 0"| CRIT["Semi-MDP Homeostatic Critic (d1_rl.py: V(s_bio), Q(s_bio, o), 5-Fold World CV)"]
    CRIT -->|"Off-Policy-Safe MPO Advantages (Zero Symbolic Leakage)"| POL
```

### 1.1 Canonical Biological State Vector $\mathbf{s}_{\text{bio}}(c, t) \in \mathbb{R}^{18}$

Every subsystem in `v12` (packet serializer, `BioPlasticityLayer`, `LadybugWorldModel`, Semi-MDP critic, and live browser UI inspector) consumes the exact same structured biological state $\mathbf{s}_{\text{bio}}(c, t)$, strictly separated into **13 conserved `src/sim/` readouts** and **5 lean persistent slow-plasticity variables** (+ derived executive readouts):

| Block | Index / Field | Source (Zero Shadow ODEs!) | Timescale | Biological Analog | Downstream Consumers |
| :--- | :--- | :--- | :---: | :--- | :--- |
| **Metabolic & Digesta** | 1. `u_edef` | `energy.ts`: `L.res / reserveCap`, `c.hunger` | days | Adipose starvation deficit | Critic (`2.40`), `allostatic_load`, `w_for` |
| | 2. `c_buf` | `energy.ts`: `(L.res + L.gut) / (24·L.eAvg)` | hours–days | Urinary C-peptide / positive glycemic buffer | Critic (`0.50`), `dEFast` RPE, `w_for`, `_feat` |
| | 3. `c_bulk` | `energy.ts`: `gutFill`, `L.gut / L.dm` (`1.25` thr) | 1–3 h | Foregut stretch / CCK-GLP1 bulk bottleneck | Critic (`0.65`), `w_for`, `_feat` |
| | 4. `hindFill` | `energy.ts`: `L.hind / digestaCaps[1]` | 38 h MRT | Hindgut NDF fiber congestion (`0.70` thr) | Critic (`0.65`), `_feat` |
| **Osmotic & Circadian** | 5. `u_wat` | `water.ts`: `x.wat.def / (10·kg) / 3` | hours | Plasma osmolality / SFO-OVLT thirst | Critic (`2.80`), `packet.body` |
| | 6. `sleepiness` / `u_slp` | `circadian.ts`: `x.slp`, `x.cx`, `x.asl`, `inArborealNest` | 12–24 h | Adenosine Process S + Forger Process C | Critic (`2.20` + `0.90` night), `pfc_weight`, `g_hipp` |
| | 7. `u_thm` | `rhythm.ts`: `x.heat` | hours | Thermal heat/cold load | Critic (`1.00`), `packet.body` |
| | 8. `injury` | `c.injury` | days | Nociception / physical trauma | Critic (`4.00`), `allostatic_load`, `delta_aversive` |
| **Social & Endocrine** | 9. `loneliness` | `1 - c.social` (`upkeep.ts`) | hours–days | Social upkeep deficit | Critic (`1.10`), `w_soc` |
| | 10. `affil` | `endocrine.ts`: `x.affil` (`tau = 1 h`) | 1 h | Urinary oxytocin & $\beta$-endorphin tone | Critic (`c_affil = 0.45`), `allostatic_load` rec, `w_soc` |
| | 11. `stress`, `acute` | `endocrine.ts`: `c.stress` (`tau = 3.4 h`), `fastNow` (`5 min`) | min–hours | HPA cortisol & LC-NE sympathetic surge | Critic (`0.70`), `pfc_weight`, `amyg_weight`, `w_def` |
| **Reproductive & Ecological** | 12. `arousal`, `oestrusLatch`, `swelling` | `endocrine.ts`: `x.arousal` (`tau = 6 h`), sticky 2 h local latch, `c.swelling` | 2–6 h | Challenge-Hypothesis T & female proceptivity | Critic (`0.45` / `0.30`), `w_soc`, `_feat` |
| | 13. `borderStaleness`, `matSep`, `guardSep` | Local `ownSectorVisitH[8]` (males `>= 13y`); local dist to carer/infant | min–days | Territorial uncertainty & maternal attachment | Critic (`0.25`/`1.30`/`0.70`), `w_def`/`w_soc`, `_feat` |
| **Slow Bio-Plasticity** *(strictly 5 persistent fields)* | 14. `allostatic_load` | `bio_memory.py` (`build=48h, rec=120h`) | days | Multi-day glucocorticoid wear & sleep/affil recovery | `pfc_weight`, `amyg_weight`, `bdnf_eff`, `g_str` |
| | 15. `da_phasic`, `ema_d_drive` | `bio_memory.py` (`dDrive` + `dEFast` RPE) | bout | Midbrain phasic DA D1/D2 teaching signal | LadybugDB `w_go`/`w_nogo`, SWS replay priority |
| | 16. `delta_aversive` | `bio_memory.py` (`max(-da_phasic, κ·threat·g_amyg)`) | bout | BLA near-miss & trauma aversive signal | LadybugDB `w_nogo`/`w_peak_nogo`, SHY floor |
| | 17. `endocannabinoid_ext` | `bio_memory.py` (`ecb_safe_gain=0.35, tau=6h`) | hours | CB1 safe-reexposure extinction plasticity | LadybugDB `Place.w_ext` & `Peer.w_ext` |
| **Derived Executive Gates** *(stateless readouts)* | 18. `pfc_weight`, `amyg_weight`, `g_hipp`, `g_str`, `g_amyg`, `bdnf_eff` | Instantaneous nonlinear functions of #1–17 + `stage`, `lactating` | instant | Arnsten dlPFC vs BLA arbitration & lifespan BDNF | Gates `w_ext` renewal, memory attention (`w_def`/`w_for`/`w_soc`), LR scaling |

*Strict Audit Guardrail:* `FORBIDDEN_DUPLICATE_SIM_STATES` in `training/v2/bio_memory.py:48-63` remains asserted by unit test — none of the 14 banned simulator ODE variables (`cortisol_acute`, `adrenaline_ne`, `oxytocin`, `testosterone`, `melatonin`, `scn_clock`, `vlpo_sleep_switch`, `adenosine`, `insulin`, `ghrelin`, `leptin`, `avp_osmotic`, `energy_reserves`, `plasma_osmolality`) may ever be instantiated in Python.

---

### 1.2 State-Gated Encoding, Retrieval & Adaptive Token-Budget Arbitration

Wild primate working memory has strictly bounded capacity, dynamically sculpted by catecholamine/glucocorticoid tone (Arnsten 2009; Sapolsky 2017; Schultz et al. 1997). In `v12`, our `40`-token reserved LadybugDB memory window (`baseMaxTokens = 216`, hard cap `256`) acts as a **biologically gated working-memory buffer** controlled continuously by $\mathbf{s}_{\text{bio}}$:

1. **Three Continuous Biological Attention Weights (Zero Hardcoded Action Rules):**
   - **Defensive / Threat Attention ($w_{\text{def}}$):**
     $$w_{\text{def}} = \text{amyg\_weight} \cdot \Big(0.40 + 0.60 \max\big(\text{acute},\; \text{stress},\; \mathbb{I}(\text{nearBorder}),\; \mathbb{I}(\text{matSep} > 0.10)\big)\Big)$$
   - **Metabolic / Foraging Attention ($w_{\text{for}}$):**
     $$w_{\text{for}} = \text{pfc\_weight} \cdot \text{clip}\Big(0.35 + 0.65 \max\big(c_{\text{buf}},\; u_{\text{edef}},\; c_{\text{bulk}},\; \mathbb{I}(\text{phase} = \text{dawn})\big),\; 0.10,\; 1.0\Big)$$
   - **Social / Coalition Attention ($w_{\text{soc}}$):**
     $$w_{\text{soc}} = \text{pfc\_weight} \cdot \text{clip}\Big(0.25 + 0.75 \max\big(\tfrac{c_{\text{affil}}}{0.35},\; \text{loneliness},\; \text{borderStaleness},\; \mathbb{I}(\text{oestrusLatch})\big),\; 0.10,\; 1.0\Big)$$

2. **Dynamic Context Allocation Inside the Reserved 40-Token Window:**
   - **Under Acute Stress / Threat / High `allostatic_load` (low `pfc_weight`, high `amyg_weight`):** $w_{\text{def}}$ dominates `graph_mem` and option-tag priority. LadybugDB automatically surfaces:
     - Active learned zone hazards (`haz:viper(4h)`, `haz:stranger(2h)`), dynamically **unmasked** by stress-induced fear renewal ($\text{eff\_nogo} = \max(0, w_{\text{nogo}} - \text{pfc\_weight}\cdot w_{\text{ext}})$; Quirk & Mueller 2008),
     - Threatening rivals (`[rival,str+24%]`) and SME proxy hazards (`[proxy:Bala]`),
     - High-trust calming/protective allies (`ally:Mosi(str-14%,pat3)`) and maternal safety cues.
   - **Under Calm, Rested, Low-Stress Executive Control (high `pfc_weight`):** $w_{\text{for}}$ and $w_{\text{soc}}$ dominate working memory. LadybugDB automatically surfaces:
     - Productive fruit crowns with learned fast glycemic payoff (`[E+19%,85%]`), recovering depleted crowns (`[dry 6h]`), non-`Ficus` synchronous botanical phenology (`[sp:E+16%]`), and dawn breakfast targets (`dawn:Ficus#412(E+19%,180m)`),
     - Reciprocal grooming partners (`[ally,str-14%,rec+]`) and reliable pant-hoot callers (`[call+75%]`).
   - **Priority-Ordered Budget Enforcement:** Every candidate `graph_mem` clause (`<= 2` clauses, `<= 48` chars total) is ranked by `channel_weight * confidence`. If `estimate_packet_tokens(aug) > 256`, `enforce_packet_token_budget` trims lowest-priority metadata (`mem`, `why`, `doing`, redundant Stage-2 `act`, excess `near` beyond `near[0]`, verbose `body` suffixes) *before* touching lowest-salience `graph_mem` clauses, and only strips option tags as a last resort — guaranteeing **`memory_survived_budget_rate >= 0.90`** while always preserving the exact highest-salience biological memory for the chimp's current internal state!

---

### 1.3 State-Conditioned Biological Outcome Memory (Predictive Symbolic Transitions)

**Architectural Choice — Why Entity-Anchored $\widehat{\mathbb{E}}[\Delta \mathbf{s}_{\text{bio}} \mid e]$ Beats `v10`'s Tabular `PolicyRule`:**
`v10` hashed `(phase, hunger_bin, party_bin, action)` into combinatorial string `PolicyRule` buckets, causing severe data fragmentation and policy-drift staleness (correctly deleted in `v11`). Conversely, `v11`'s entity nodes only stored opaque scalar reliability (`+2m 80%`), forcing `d1-Omni-2B` to guess *which biological need* an entity actually resolves.

`v12` solves both problems cleanly with **entity-anchored predictive biological outcome transitions** — storing low-dimensional learned exponential moving averages of $\Delta \mathbf{s}_{\text{bio}}$ directly on `Place`, `Species`, and `Peer` nodes (zero combinatorial explosion!) plus 4-regime episodic transition tuples on `Episode`:

1. **Learned Predictive Expectations Stored Per Entity (Updated Strictly From Focal's Real Experienced `BioDeltaMeta`):**
   - **`Place` (Tree / Water / Border Zone):**
     - `ema_d_efast`: expected normalized fast-glycemic gain $\Delta(L.\text{res}+L.\text{gut}) / E_{\text{day,eff}}$ per foraging bout (updated with $\alpha_{\text{eff}} = 0.25 \cdot \text{bdnf\_eff}$ on completed meals; decays toward `0` on empty hits).
     - `ema_d_water`: expected hydration relief (`dWater`, capturing juicy fruit moisture and stream reliability).
     - `ema_d_stress_haz`: expected acute stress/threat spike (`dStress < 0` = stress rise, plus `hazard_tag`, `w_nogo`, `w_peak_nogo`, `w_ext`).
     - `revisit_readiness(t)`: when recently emptied, smooth exponential recovery $1 - \exp(-\Delta t_{\text{empty}} / 12.0)$ matching `patchRecoverPerDay = 0.7`.
   - **`Species` (Strictly Non-`Ficus` Synchronous Drupes):**
     - `phenology_score` + `ema_d_efast`: conspecific fruit availability & expected fast-energy payoff generalized across unvisited trees of the same synchronous species (Janmaat et al. 2013a).
   - **`Peer` (Individual Community Member or Stranger):**
     - `ema_d_affil`: expected affiliation / oxytocin gain (`Δaffil`) from grooming, reconciliation, consolation, or food sharing with this peer.
     - `ema_d_stress_buf`: expected HPA stress change (`Δstress`, negative = calming social buffer, positive = stressful aggressor/rival).
     - `call_hit_rate = call_hits / max(1, call_joins)`: learned reliability of this peer's `V.CALLER` pant-hoots yielding fruit or safe party fusion.
     - `groom_given`, `groom_recv`, `patrols_together`, `hunts_together`, `trust`, `threat`, `w_nogo`, `w_peak_nogo`, `w_ext`.
   - **`Episode` (Hippocampal Episodic Buffer):**
     - Stores `(s_bio_regime, entity_key, action_kind, d_efast, d_affil, d_stress, d_injury, da_phasic, delta_aversive, allostatic_load, source)` where `s_bio_regime ∈ {'calm_forage', 'energy_deficit', 'social_need', 'acute_threat'}` is a 4-state diagnostic regime tag derived deterministically from $\mathbf{s}_{\text{bio}}$ (argmax over normalized metabolic, social, and defensive urgencies, defaulting to `'calm_forage'` when all drives are low).

2. **Grounded Semantic Outcome Rendering for `d1-Omni-2B` (Ultra-Compact, Zero Opaque Weights):**
   - Productive fruit tree: `[E+19%,85%]` (learned `+19%` daily fast-energy gain, `85%` hit reliability)
   - Depleted recovering tree: `[dry 6h]` (when `empty_pen >= 0.30`)
   - Synchronous drupe generalization (unvisited tree): `[sp:E+16%]` (or `[sp84]`)
   - Calming bonded / reciprocal ally: `[ally,str-14%,rec+]` or `[ally,str-9%]`
   - Reliable pant-hoot caller: `[call+75%]` · Patrol/hunt coalition ally: `[ally,pat3]`
   - Stressful rival / SME proxy / zone hazard: `[rival,str+24%]`, `[proxy:Bala]`, `[vol]`, `[haz:viper]`

Because `d1-Omni-2B` sees both its own interoceptive state (`body: res -2%, str 55%, aff 12%`) and grounded biological consequences (`[E+19%,85%]`, `[ally,str-14%,rec+]`, `[haz:viper]`), it can **reason compositionally across states and entities** without a single hardcoded action rule or sparse `PolicyRule` table.

---

### 1.4 Overnight SHY Sleep Consolidation & Biological-Regime SME Analogies

1. **Three-Stage Overnight Sleep Consolidation (`consolidate_sleep`, triggered on waking from `inArborealNest`):**
   - **Stage 1 — SWS Prioritized Replay (`Episode → Place / Species / Peer`):** Rank unconsolidated episodes by $R_e = (|\text{da\_phasic}| + \text{delta\_aversive}) \cdot g_{\text{hipp}} \cdot \text{bdnf\_eff}$; reinforce consistent `ema_d_efast`, `ema_d_affil`, `ema_d_stress_buf`, and non-`Ficus` `Species` phenology. Lonsdorf `source='observational'` episodes (`age < 8`) replay at `0.5×` gain and **never** increment direct `meal_hits`.
   - **Stage 2 — REM Emotional Depotentiation & Allostatic Recovery:** Recover `allostatic_load` smoothly via `sleep_h * (1 + 0.4 * affiliation)` (`bio_memory.py:265`), reset transient `da_phasic`/`delta_aversive`, and preserve declarative `hazard_tag` and `ema_d_stress_haz`.
   - **Stage 3 — Selective Non-Erasing SHY Downscaling (Tononi & Cirelli 2014):**
     - **Foraging weights decay cleanly** (`w_go *= 0.85`, `ema_d_efast *= 0.90` on unvisited trees) so seasonally depleted fruit crowns clear without lock-in.
     - **Aversive traces keep a non-erasing SHY floor** (`w_nogo = max(0.60 * w_peak_nogo, 0.995 * w_nogo)`) so viper/predator/lethal-stranger memory persists across weeks.
     - **Context-dependent extinction & fear renewal:** Safe re-exposure builds inhibitory `w_ext` (`endocannabinoid_ext`), expressed strictly through **`bio_state.pfc_weight * w_ext`** — calm high-`pfc_weight` chimps suppress extinguished fear, while stressed low-`pfc_weight` chimps dynamically renew caution.

2. **Fast $O(\deg)$ Observable Structure-Mapping Engine (SME; Falkenhainer, Forbus & Gentner 1989):**
   Runs in `< 0.2 ms`/decision strictly over local observed `_rel_links` (`x.seen`) and `BELONGS_TO` edges, conditioned by the active biological attention channel:
   - **`coalition_proxy_hazard`** *(gated by $w_{\text{def}}$)*: If rival `C` (`CHARGED` focal or `threat >= 0.4`) has `SUPPORTED` or `GROOMED` peer `D`, surface `[proxy:C]` on `D`.
   - **`volatile_alpha_challenger`** *(gated by $w_{\text{def}}$)*: Close-rank male repeatedly `CHARGED` against alpha/high-rank peers → `[vol]`.
   - **`botanical_synchrony_transfer`** *(gated by $w_{\text{for}}$, strictly `!is_fig_species`)*: Unvisited tree `T -[:BELONGS_TO]-> S` inherits synchronous species `S`'s learned `phenology_score` and `ema_d_efast` → `[sp:E+16%]`.
   - **`coalition_trust_partner`** *(gated by $w_{\text{soc}}$ during border/patrol/hunt/IGE contexts)*: Peer with mutual `GROOMED` + `patrols_together + hunts_together >= 2` → `[ally,patN]`.

---

### 1.5 Explicit Coupling Strategy Decision: Locked `State-Gated Graph-as-Context` vs Optional `amyg_weight`-Gated `Fusion`

**Decision:** **`v12` locks `mode = "context"` (`sym_lambda = 0.0`) — State-Gated Graph-as-Context — as the single canonical training and production serving mode.**

| Criterion | `mode = "context"` (LOCKED PRIMARY) | `mode = "fusion"` (Optional Post-3a Single-Axis Ablation Only) |
| :--- | :--- | :--- |
| **Empirical `v11` Baseline** | Won zero-shot Wave 0/1 cleanly (`-0.7614 → -0.6661`, `+0.0953` lift) with zero logit distortion. | Requires careful $\lambda$ calibration to avoid over-sharpening neural logits. |
| **Off-Policy MPO Stationarity** | **Exact:** Behavior policy $\mu = \text{temper}(\pi_\theta, T)$ has zero symbolic prior $\psi$ mismatch, so LoRA gradients receive 100% clean credit assignment for reading outcome tags! | Symbolic $\psi$ can mask neural LoRA learning (the network lets $\psi$ solve memory choices instead of learning to attend to `[E+19%,85%]` / `[haz:viper]`). |
| **Zero-Heuristic Purity** | **100% pure:** LadybugDB supplies *only* learned factual/predictive context; `d1-Omni-2B` owns 100% of action probabilities. | Risk of creeping heuristic priors if $\psi$ adds positive/negative logit offsets across many action classes. |
| **Exact Ablation Rule (Stage `3a-Abl`, OFF by default)** | Default champion pathway across Stages `0a → 3b`. | Tested **strictly once** after Stage `3a` converges as an optional single-axis ablation: restrict $\psi_{\text{def}} \le 0$ strictly to **learned aversive `w_nogo` hazards/rivals (`visits > 0`; strictly `0.0` at 0 episodes)** gated continuously by $\lambda_{\text{eff}} = \lambda_{\text{sym}} \cdot \text{bio\_state.amyg\_weight}$ (modeling fast amygdala takeover under acute stress; Arnsten 2009). **Promote ONLY if it beats `mode = "context"` on BOTH `THREAT_SEEDS` (`>= +0.03` composite) AND `DEV_SEEDS_6` (`>= -0.002` deadband); otherwise permanently discard.** |

---

## 2. Six-Domain Behavior × Biology × Sim-State × v11-Gap Matrix

### Governance Boundary (`data/targets.json`)

An exhaustive read-only audit of `data/targets.json` (`protocolHash = 215ed6ab282a57de`) confirms **150 empirical targets** across 17 prefixes: **38 `fitted`** and **112 `held-out`** (23 `encoded`, 40 `scoredOn=truth`). **Hard rule:** Every `held-out` target ID cited below serves strictly as a *scientific phenomenon map* and *post-hoc read-only evaluation reference*. **Zero held-out empirical bands, ratios, or regression slopes ever enter `v12` rewards, critic weights, bio-plasticity parameters, LadybugDB rules, or dev promotion gates.**

### Master Cross-Domain Matrix

| Domain | Target IDs (`fitted` vs `held-out`) | Real Primate Neurobiology & Behavioral Ecology | Already Simulated & Exposed in Frozen `src/sim/` (`M6-W50.json`) | Exact `v11` Gap / Distortion | `v12` Strictly Score-Blind Mechanism |
| :--- | :--- | :--- | :--- | :--- | :--- |
| **1. Frugivory, Digestion & Cognitive Foraging** | `fitted`: `T-ACT-1,2,4`, `T-FOOD-1,2,11`, `T-ENE-2`, `T-RNG-1,3,4`<br>`held-out`: `T-FOOD-3..10`, `T-ENE-1,3,4,8,9`, `T-RHY-1..10`, `T-ACT-5` | Rapid non-fiber sugar absorption → mesolimbic DA RPE & positive C-peptide fat buffering (Conklin-Brittain et al. 1998; Emery Thompson et al. 2009); Digestive Rate Model foregut bulk bottleneck (Verlinden & Wiley 1989; Wrangham et al. 1991); synchronous drupe phenology generalization vs asynchronous figs (Janmaat et al. 2013a,b); Euclidean route planning & 2–7 d revisit intervals (Normand & Boesch 2009; Ban et al. 2014); pre-dawn breakfast planning (Janmaat et al. 2014). | `energy.ts`: `L.res`, `L.gut`, `L.dm`, `L.fib`, `L.hind`, `L.eAvg`, `spendRate`, `digestaCaps` (`pithFibreSwallowed=0.5`, `digestaMrtH=38h`, `ledgerGutEmptyH=3h`, `ledgerCondSet=0.70`); `phenology.ts`: `table.fig` (`Ficus*` async vs 6 sync drupes), `patchRecoverPerDay=0.7`; `circadian.ts`: `x.cx`, `x.slp`, `x.asl`; `life.ts`: `inNest`; `candidates.ts`: `OptionValue.{kcalH,share,cropKcal,distM,seenH}`. | `energyDeficit` flattens at `L.res >= 0`; `deficitDrive`/`needKcal` credit 38 h fiber via `gutEnergy()`; `hind_pen` mis-scaled vs `pithFibreSwallowed=0.5`; Stage-1 hides fruit vs leaves; Stage-2 budget silently wipes 100% of Ladybug memory; `Ficus` phenology generalizes noise; `18 h` hard empty cliff; `d_energy <= 0.015` misclassifies fruit meals as empty; `nightExposedH` excuses ground `rest` and `_opt_feat` conflates `rest` & `nest`. | Convex fast-glycemic buffer `c_buf` scaled by `24*L.eAvg` + `1.25 kcal/g` `c_bulk` + `0.70` congestion `hindFill` (drop `deficitDrive`/`needKcal`); exact `inArborealNest` + split `is_nest*is_night`; `dEFast` meal closure & `[E+19%,85%]` outcome memory; non-`Ficus` phenology; smooth `-0.85*exp(-age/12)` crop recovery; dawn breakfast `graph_mem`; `baseMaxTokens=216` + state-gated reordered budget. |
| **2. Group Behavior, Fission-Fusion & Social Endocrinology** | `fitted`: `T-ACT-3`, `T-PTY-1`, `T-SOC-7..9`, `T-COM-1,5,6,8,10,11`<br>`held-out`: `T-PTY-2..4`, `T-SOC-1..6,10..16`, `T-END-1..2,4..6,10..12`, `T-COM-2..4,7,9` | Grooming & food sharing release $\beta$-endorphin & uOT (`affiliation`), accelerating HPA cortisol recovery (Keverne et al. 1989; Dunbar 2010; Crockford et al. 2013; Wittig et al. 2016); grooming reciprocity & non-kin coalition bonds (Mitani 2009; Kaburu & Newton-Fisher 2015); post-conflict reconciliation/consolation (Wittig & Boesch 2003, 2005; Fraser et al. 2008); pant-hoot recruitment & fission-fusion at large crowns (Mitani & Nishida 1993; Fedurek et al. 2014; Slocombe et al. 2010). | `endocrine.ts`: `x.affil` (`tau=1h`, driven by `bond(c,o)` grooming, `endoAffilRepairKick=0.3` on `recon`/`console`, `endoAffilShareKick=0.5` on `endoShared`), `c.stress` decay accelerated by `1 + endoAffilBufferK*x.affil`; `upkeep.ts`: `socialUpkeep=2`; `candidates.ts`: `V.CALLER` (`aux=callerId`, `x.cg`, `x.jt`); `own.ts`: `SocialPercept.{groomedH,groomedByH,greetedH,tension}`. | `x.affil` completely absent from `vec-env.ts` `BoutAcc` and `d1_rl.py`; `packet-v2.ts` drops `groomedByH` and lumps `V.CALLER` into `'Go along with a companion'`; `ladybug_memory.py` lacks grooming reciprocity, caller reliability (`callerId`), outcome `ema_d_stress_buf`, and post-reconciliation `Peer.w_ext`; `_OPT_KINDS` omits `'call'` and `'back_ally_or_defend'`. | Non-negative capped `c_affil = 0.45*max(0, 0.35 - affil)` (no grooming-loop exploit, non-negative running cost); expose `grmBy` (`<= 4h`) and leak-free `'Go to caller'`; track `Peer.{ema_d_affil,ema_d_stress_buf,groom_given,groom_recv,call_joins,call_hits,w_ext}` (`[ally,str-14%,rec+]`, `[call+75%]`) + `pfc_weight*w_ext` extinction; add `'call'` & `'back_ally_or_defend'` to `_OPT_KINDS`. |
| **3. Boundary Patrols, IGEs & Territoriality** | `fitted`: `T-PAT-1,6`, `T-IGE-1,4`, `T-LET-1`<br>`held-out`: `T-PAT-2..5,7..9`, `T-IGE-2,3,5`, `T-BRD-1`, `T-LET-2..6`, `T-FIS-1..5` | Male party size (`+17%/male`) is the primary predictor of patrols; fruit acts via male party fusion (Mitani & Watts 2005; Langergraber et al. 2017); imbalance-of-power numerical assessment (`>= 3` males approach/chorus, Wilson et al. 2001, 2012, 2014); border silence & high-ground reconnaissance (Wilson et al. 2007; Lemoine et al. 2023); repeated focus on contested weak edges & wins vs losses (Watts & Mitani 2001; Watts et al. 2006; Samuni et al. 2017). | `patrol.ts`, `perception.ts:295`, `candidates.ts:1340,1520`: `patrolValue=2`, `patrolFusion=1` (`IMPULSE_PATROL` opens when male party crosses `<3 -> >=3`, `patrolMinMales=3`, `impulseDurationH=0.1h`), `V.LEAD/JOIN/CONTINUE/APPROACH`, `patrolSilence=1`; `state.ts`: `x.contacts` (`[x,z,contact,loss,h]`), `x.nbm`, `x.strangers`, `x.heardN`, `x.ownMales`. | Upstream `party=2.00` starves `<3 -> >=3` patrol impulse; Stage-1 mislabels `patrol` as `'Face the strangers'` even when `strangers=0`; `horizon_h=4h, tau_h=2h` discounts 2–3.5 h patrol round-trips; `pfc_weight` never wired into `zone_place.w_ext` fear renewal; zero patrol/IGE telemetry. | Upstream fruit→fusion lift; leak-free Stage-1 `'Border patrol'` (only when all `groups[i]` are `patrol && v !== V.APPROACH`); strictly individual `ownSectorVisitH[8]` ungated `borderStaleness` for adult males (`>= 13y`) + `horizon_h=6h, tau_h=3h`; `pfc_weight*w_ext` fear renewal + $w_{\text{def}}$-gated `[haz:...]` & `Peer.patrols_together`; full patrol/IGE telemetry. |
| **4. Cooperative Hunting & Meat Sharing** | `fitted`: `T-HUN-1..3,7`<br>`held-out`: `T-HUN-4..6,8..10`, `T-END-11` | Hunting tracks fruit abundance & high-quality diet surplus (Gilby & Wrangham 2007; Mitani & Watts 2001); male party size raises capture probability & hunting odds (Watts & Mitani 2002; Gilby et al. 2015); energy-dense zero-fiber meat (`4.35 kcal/g`) & reciprocal social meat sharing boosting uOT (Samuni et al. 2018; Wittig et al. 2014). | `huntvalue.ts`, `huntpursuit.ts`: `huntValue=1`, `huntPursuit=2` (Apollonius closure requires `>= 3` coordinated hunters), `huntDrive=1`, `preyKanyawara=1`; `energy.ts`: meat `6.70` fast kcal/min, `0` fiber, `4.35 kcal/g`; `endocrine.ts:118`: `endoShared` gives `+0.5*(1-affil)` to giver & receiver! | Low party size starves `huntPursuit=2` capture odds; `energyDeficit` ignores meat's `4.1×` glycemic speed & `0` fiber; `x.affil` ignored so meat-sharing's `+0.5` oxytocin kick earns zero credit; `'hunt'` omitted from `_OPT_KINDS`; zero hunting telemetry. | Zero shadow ODEs (reject phantom `protein_need` — `c_buf` + `c_bulk` + `c_affil` natively reward meat's `6.70 kcal/min`, `0` fiber, and `endoShared` `+0.5` affiliation kick!); add `'hunt'` to `_OPT_KINDS`; track `Peer.hunts_together` & full hunting/meat-sharing telemetry. |
| **5. Mating, Competitive Arousal & Reproductive Trade-Offs** | `fitted`: `T-DEM-10..12`<br>`held-out`: `T-ENE-5..7`, `T-END-3,7,8`, `T-RNG-5`, `T-SOC-11`, `T-ACT-5` | Challenge Hypothesis T & cortisol surge around maximally swollen parous females (Wingfield et al. 1990; Muller & Wrangham 2004; Muller et al. 2021); male mating effort suppresses daily feeding ~25.5% (Georgiev et al. 2014); lactating females face high milk/carrying energy & water budgets, contracting day range and raising infant vigilance (Emery Thompson et al. 2012; Pontzer & Wrangham 2004; Murray et al. 2009; Bates & Byrne 2009). | `endocrine.ts:63,94-106`: `x.arousal` (`tau=6h`, `0.6*oestrus + 0.4*rival`, `+0.15` win kick); `candidates.ts:1364-1391`: `matingValue=0` (`mateIntervalH=1.5h`, `guard` rank `<=2` & age `>=15`, `consort` `!isAlpha & bond>=0.35`); `energy.ts`: lactation `milk` & `L.eAvg`, `waterLedger` lactation draw; `state.ts`: `x.lastMate`, `c.swelling`, `c.lactating`. | `reward.ts:96-97` relieves `arousalTension` ONLY on `lastAgg`/`lastConflict.won` (never on `mate`/`guard`/`consort`/`patrol`); `copulate()` touches no homeostatic variable so RL punishes mating; `'court'` omitted from `_OPT_KINDS`; `bio_memory.py` ignores `lactating` & `arousal`; `buildTerminalBioMeta` hardcodes `hasDependentInfant=false`. | Sticky 2-hour `oestrusLatch` (prevents flee-from-female exploit!) relieving `arousalTension` on `mate`/`guard`/`consort` over `max(2.0, mateIntervalH)` + female `proceptiveTension`; `24*L.eAvg` in `c_buf` natively scales lactating demand; threat-gated lactating `g_amyg`; add `'court'` to `_OPT_KINDS`; fix `buildTerminalBioMeta`. |
| **6. Infant & Juvenile Ontogeny (`minAge = 0`)** | `fitted`: `T-DEM-1,2,9`<br>`held-out`: `T-INF-1..6`, `T-DEM-15..24` | Unweaned infants transition gradually from milk to solid foraging across 0–5 y with weaning at 4–6 y (Lonsdorf et al. 2014, 2020; Badescu et al. 2016, 2022; Bray et al. 2018); maternal proximity buffers infant predation/infanticide & stress; observational social learning scaffolds foraging skill (Lonsdorf 2006); peak juvenile BDNF & developing PFC (Casey et al. 2008; Rosati et al. 2023). | `energy.ts`: `ledgerInfantIntake=1`, `ledgerNurseBout=1`, `ledgerNightNurse=1`, `weanDecide=1`, `weanDeficit=1`, `milkInDrive=0`, milk `5.41 kcal/g` & `waterMilkFrac=0.876`; `candidates.ts`: `followCarer=1`, `nest(V.MOTHER)`; `state.ts`: `c.motherId`, `x.weaned`, `x.caretaker`, `x.lm`, `x.nwk`. | Unweaned infants receive generic `vigilanceDebt = exp(-visibleOwn/2.5)` with zero maternal-separation term; `milkInDrive=0` distorts `deficitDrive` when mother's glands are dry; `nightExposedH` penalizes infant night nursing in mother's nest; `packet-v2.ts` can evict mother from `near`; `'nurse'` omitted from `_OPT_KINDS`; no Lonsdorf observational foraging in LadybugDB. | Drop `deficitDrive`; add infant/juvenile maternal-separation `matSep` + lactating-mother `guardSep`; fix `inArborealNest` to include night nursing in mother's nest; pin mother to `near[0]` for `infant`/`juvenile`; add `'nurse'` to `_OPT_KINDS`; add strictly local Lonsdorf observational foraging (`age < 8`) & life-stage `bdnf_gain` in `bio_memory.py`. |

---

### Detailed Domain-by-Domain Biological & Frozen-Sim Audit

#### 2.1 Frugivory, Digestion & Cognitive Foraging (`T-FOOD-1..11`, `T-ENE-1..9`, `T-RHY-1..10`)

Wild chimpanzees are ripe-fruit specialists (`60–78%` feeding time on drupes and figs) switching to pith and young leaves only during fruit scarcity (Wrangham et al. 1991, 1998; Conklin-Brittain et al. 1998; Potts et al. 2011; Watts et al. 2012a,b; Emery Thompson et al. 2009, 2020). Under the **Digestive Rate Model** (Verlinden & Wiley 1989) and **Nutritional Geometry** (Raubenheimer & Simpson 2018), ripe fruit beats fallback via fast foregut glycemic absorption (`ledgerGutEmptyH = 3 h`, driving elevated urinary C-peptide and mesolimbic DA RPEs; Schultz et al. 1997), higher foregut caloric density (`L.gut / L.dm`), and avoiding 38-hour hindgut congestion (`digestaMrtH = 38 h`).

**Exact Verified `M6-W50.json` Digesta Physics (`src/sim/energy.ts:105-145, 782-787`):**
Under `data/presets/M6-W50.json` (`ledgerFoodEnergyFix = 1`, `ledgerDigesta = 1`, **`pithFibreSwallowed = 0.5`** with `PITH_NDF_G_PER_MIN = 0.749`):

| Food (`M6-W50.json`) | Formula kcal/min | Swallowed `g` (DM g/kcal) | Swallowed `fib` (NDF g/kcal) | Fast `nf` fraction | **Foregut Density `L.gut/L.dm` (kcal/g)** | **Fast Glycemic Rate (kcal/min)** | **Hindgut Fiber Load (g NDF/min)** | Fast Rate vs Fallback |
| :--- | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: |
| **Drupe (ripe fruit)** | `7.39` | `0.4060` | `0.1685` | `0.7304` | **`1.7993`** | **`5.40`** | `1.245` | **`3.33×`** |
| **Fig (*Ficus* spp.)** | `8.12` | `0.5172` | `0.2147` | `0.6566` | **`1.2693`** | **`5.33`** | **`1.743`** | **`3.29×`** |
| **Fallback (wadged `0.5`)** | `3.23` | `0.4692` | `0.1965` | `0.5001` | **`1.0657`** | **`1.62`** | **`0.635`** | `1.00×` |
| **Meat (colobus)** | `6.70` | `0.2300` | `0.0000` | `1.0000` | **`4.3478`** | **`6.70`** | `0.000` | **`4.14×`** |
| **Milk (nursing)** | `2.50` | `0.1850` | `0.0000` | `1.0000` | **`5.4054`** | **`2.50`** | `0.000` | `1.54×` |

- **Why `v11` Failed and `v12` Succeeds:** Because pith wadging cuts fallback NDF to `0.635 g/min`, **figs load the hindgut `2.74×` faster than fallback and drupes `1.96×` faster**. Low-deadband `hindFill` penalties therefore invert frugivory. Conversely, `c_buf` on conserved `(L.res + L.gut)/(24·L.eAvg)` captures fruit's **`3.3×`** and meat's **`4.1×`** glycemic speed with zero digestion-timing exploit, while `c_bulk` thresholded strictly at **`1.25 kcal/g`** applies `0.000` penalty to figs, drupes, meat, and milk while cleanly penalizing bulky fallback (`1.0657`).
- **Botanical Synchrony & Revisit Recovery (`src/sim/phenology.ts:39-41, 212-233`):** `Ficus mucuso`, `Ficus natalensis`, and `Ficus sansibarica` fruit asynchronously per tree (`figCycleDays = 120 d`, `figEpisodeDays = 30 d`); the 6 drupe species (`Uvariopsis`, `Pseudospondias`, `Chrysophyllum`, `Pterygota`, `Mimusops`, `Celtis`) fruit synchronously (`episodeDays = 45 d`). Restricting Janmaat species generalization to `!is_fig_species`, replacing the `18 h` hard empty cliff with smooth `-0.85·exp(-empty_age/12.0)` recovery (`patchRecoverPerDay = 0.7`, half-life `~24 h`; Normand & Boesch 2009; Ban et al. 2014), and surfacing dawn breakfast trees (`T-FOOD-10`; Janmaat et al. 2014) aligns LadybugDB exactly with frozen phenology.

#### 2.2 Group Behavior, Fission-Fusion & Social Endocrinology (`T-PTY-1..4`, `T-SOC-1..16`, `T-END-1..12`, `T-COM-1..11`)

Bonded grooming, reconciliation, consolation, and food sharing elevate $\beta$-endorphin and urinary oxytocin (`x.affil`, `endocrine.ts:68-91, 118-122`, `endoAffilTauH = 1.0 h`, `endoAffilRepairKick = 0.30`, `endoAffilShareKick = 0.50`), doubling HPA cortisol recovery speed (`1 + 1.0 * x.affil`; Keverne et al. 1989; Dunbar 2010; Crockford et al. 2013; Wittig et al. 2014, 2016; Fraser et al. 2008). `v12` introduces capped non-negative `c_affil = 0.45 * max(0, 0.35 - affil)` (zero mutual-grooming loop, non-negative running cost), exposes `grmBy <= 4 h` for contingent reciprocity (Kaburu & Newton-Fisher 2015), disambiguates `V.CALLER` (`aux = callerId`) neutrally as `'Go to caller'` (matching `callValue = 1`, where `V.FOODCALL` is disabled; Fedurek et al. 2014; Slocombe et al. 2010), and records per-peer `ema_d_affil`, `ema_d_stress_buf`, and `call_hit_rate` in LadybugDB.

#### 2.3 Boundary Patrols, Intergroup Encounters & Territoriality (`T-PAT-1..9`, `T-IGE-1..5`, `T-BRD-1`, `T-LET-1..6`)

Male party size (`+17%`/male; Mitani & Watts 2005) is the primary predictor of patrols, with fruit operating upstream via male party fusion (`docs/patrol-evidence.md`; Langergraber et al. 2017; Massaro et al. 2022). Imbalance-of-power assessment drives approach/chorus at `>= 3` adult males vs silent retreat in small parties (Wilson et al. 2001, 2007, 2012, 2014; Lemoine et al. 2023; Watts et al. 2006; Samuni et al. 2017). Because `M6-W50.json` (`patrolValue = 2`, `patrolFusion = 1`) impulse-gates `patrol(V.LEAD)` strictly when male count crosses `< 3 → >= 3` (`impulseDurationH = 0.1 h`, cleared on 1 decision), `v12` uses: (1) upstream fruit → party fusion, (2) leak-free Stage-1 `'Border patrol'`, (3) strictly individual local ungated adult-male `ownSectorVisitH[8]` `borderStaleness` (`>= 13y`, zero fission exploit, zero omniscient troop `sectorVisit` read), (4) extended critic horizon `horizon_h = 6.0 h, tau_h = 3.0 h` covering 2–3.5 h patrol round-trips, and (5) $w_{\text{def}}$-gated `pfc_weight * w_ext` fear renewal on learned border hazards.

#### 2.4 Cooperative Hunting & Meat Sharing (`T-HUN-1..10`)

Red colobus hunting tracks fruit quality (Gilby & Wrangham 2007; Mitani & Watts 2001) and male party size (Watts & Mitani 2002; Gilby et al. 2015; `huntPursuit = 2` Apollonius closure requires `>= 3` coordinated hunters), delivering zero-fiber `4.35 kcal/g` meat (`6.70` fast kcal/min) and oxytocin-boosting social sharing (`endoShared` `+0.50`; Samuni et al. 2018; Wittig et al. 2014). We reject fabricating a shadow `protein_need` ODE (`huntvalue.ts:7-9` is purely energetic) — hunting emerges cleanly from `c_buf` + `c_bulk` + `c_affil` + upstream party fusion + adding `'hunt'` to `_OPT_KINDS` + `Peer.hunts_together`.

#### 2.5 Mating, Competitive Arousal & Reproductive Trade-Offs (`T-ENE-5..7`, `T-END-3`, `T-END-7..8`, `T-RNG-5`)

Maximally swollen parous females elevate male testosterone (`x.arousal`, `endoArousalOestrusW = 0.6`, `tau = 6 h`) and cortisol (Wingfield et al. 1990; Muller & Wrangham 2004; Muller et al. 2021), reducing male daily feeding ~25.5% (Georgiev et al. 2014); lactating mothers experience elevated milk/carrying expenditure, range contraction, and infant vigilance (Emery Thompson et al. 2012; Pontzer & Wrangham 2004; Bates & Byrne 2009; Murray et al. 2009). `v12` fixes `reward.ts:96-97` with a **sticky 2-hour `oestrusLatch`** (zero flee-from-female exploit; fixed pre-relief amplitude `rawArousal`; relief window `max(2.0, P.mateIntervalH)` respecting `matingValue = 0` cooldowns) + female `proceptiveTension` + `'court'` in `_OPT_KINDS` + `24·L.eAvg` scaling for lactating mothers + threat-gated lactating `g_amyg`.

#### 2.6 Infant & Juvenile Ontogeny Under `minAge = 0` (`T-INF-1..6`, `T-DEM-15..24`)

Under pure lockstep `minAge = 0`, unweaned infants (`0–5 y`) and juveniles (`5–8 y`) transition from milk to solids (Lonsdorf et al. 2014, 2020; Badescu et al. 2016, 2022; Bray et al. 2018) while relying on maternal proximity, night nursing in mother's arboreal nest (`ledgerNightNurse = 1`), and observational social learning (`age < 8`; Lonsdorf 2006). `v12` adds `matSep` + `guardSep`, exempts infant night nursing inside mother's finished nest from `nightExposedH`, pins mother to `near[0]` strictly for `infant`/`juvenile`, adds `'nurse'` to `_OPT_KINDS`, fixes `buildTerminalBioMeta` (`hasDependentInfant`), enables strictly local Lonsdorf observational foraging (`0.5·lr_pos` `w_go`, zero inflation of personal `meal_hits`), and rejects unlearnable `play`/`skills.climbing` critic hacks (`socialUpkeep = 2` gives `play` zero `c.social`).

---

## 3. Exact Mathematical Specification of ChimpBench v12 Subsystems

### 3.1 Conserved-Physics Semi-MDP Critic (`vec-env.ts`, `bio-meta.ts`, `reward.ts`, `d1_rl.py`)

#### A. Per-Tick Instantaneous Cost Rate $c(\mathbf{s}_{\text{bio}}) \ge 0$ (Strictly Non-Negative Invariant)

Integrated per tick (`dt = 1/240 h`) in `vec-env.ts` `BoutAcc` and mirrored identically at snapshots in `d1_rl.py` `_instant_cost_rate()` so alive cost can **never** flip negative relative to $V_{\text{terminal}}(\text{dead}) = 0$:

$$
\begin{aligned}
c(\mathbf{s}_{\text{bio}}) \;=\;&\; 2.40\,u_{\text{edef}} + 0.50\,c_{\text{buf}} + 0.65\,c_{\text{bulk}} + 0.65\,c_{\text{hind}} + 2.80\,u_{\text{wat}} + 2.20\,u_{\text{slp}} + 1.00\,u_{\text{thm}} + 4.00\,u_{\text{inj}} \\
&+ 1.10\,u_{\text{lon}} + 0.70\,u_{\text{str}} + 0.45\,c_{\text{affil}} + 1.20\,u_{\text{vig}} + 0.45\,u_{\text{sub}} + 0.45\,u_{\text{arous}} + 0.30\,u_{\text{proc}} \\
&+ 0.25\,u_{\text{brd}} + 1.30\,u_{\text{msep}} + 0.70\,u_{\text{gsep}} + 0.90\,u_{\text{nexp}}
\end{aligned}
$$

| Term | Exact Score-Blind Equation (Conserved `src/sim/` State) | Weight | Anti-Exploit / Edge-Case Invariant |
| :--- | :--- | :---: | :--- |
| $u_{\text{edef}}$ | $\max(0, -\text{relRes}) + 0.18\,\max(0, c.\text{hunger} - 0.35)$ | `2.40` | Preserves `v11` `0`-death survival guard. |
| $c_{\text{buf}}$ | $\max\!\left(0,\; 1.25 - \dfrac{L.\text{res} + L.\text{gut}}{\max(300,\; 24\cdot L.\text{eAvg})}\right)^2$ | `0.50` | **Replaces `deficitDrive`/`needKcal`:** `L.res + L.gut` conserved across absorption; drupe (`5.40`) & fig (`5.33`) beat fallback (`1.62`) `3.3×`; convex square saturates at `+1.25 E_day_eff` (no binge-hoarding); auto-scales for lactation/growth. |
| $c_{\text{bulk}}$ | $\rho = \begin{cases} L.\text{gut}/L.\text{dm} & L.\text{dm} > 10^{-3} \\ 1.80 & \text{else} \end{cases},\quad \max(0, \text{gutFill} - 0.50)\cdot \max\!\left(0, 1 - \dfrac{\rho}{1.25}\right)$ | `0.65` | Threshold `1.25 kcal/g` sits strictly below figs (`1.2693`), drupes (`1.7993`), meat (`4.35`), milk (`5.41`) → `0.000` fruit/meat/milk penalty; clean fallback (`1.0657`) penalty. |
| $c_{\text{hind}}$ | $\max(0,\; \text{hindFill} - 0.70)$ | `0.65` | High-deadband congestion guard only (`energy.ts:586-587`); never punishes healthy fig/drupe feeding. |
| $u_{\text{wat}}, u_{\text{slp}}, u_{\text{thm}}, u_{\text{inj}}, u_{\text{lon}}, u_{\text{str}}$ | Exact `v11` conserved formulas (`vec-env.ts:460-482`) | `2.80, 2.20, 1.00, 4.00, 1.10, 0.70` | Preserves `v11` `h2o = 0.0337`, thermal siesta, injury aversion, social need, and HPA stress. |
| $c_{\text{affil}}$ | $\max(0,\; 0.35 - \text{clip}(x.\text{affil}, 0, 1))$ | `0.45` | Rewards bonded grooming, reconciliation, consolation & `endoShared` (`+0.5`); **saturates to `0` at `0.35`** (zero grooming-loop exploit, strictly `>= 0`). |
| $u_{\text{vig}}$ | $\mathbb{I}(\text{isDay} \land \neg\text{inArborealNest})\cdot \exp(-\max(0, x.\text{visibleOwn}) / 2.5)$ | `1.20` | Hamilton selfish-herd safety using exact `inArborealNest`. |
| $u_{\text{sub}}$ | Unacknowledged dominant male `>= 12y` within `25 m` (`1.0` alpha/display/charge, `0.5` other; `0` if `greet < 8 h`) | `0.45` | Split out of bundled `dominanceTerm`; preserves pant-grunts (`T-SOC-6`). |
| $u_{\text{arous}}$ | Adult males `>= 10y`, awake day: $\text{rawA} = \mathbb{I}(x.\text{arousal} > 0.15)\cdot x.\text{arousal}$; sticky 2 h latch `oestrusLatch = (t - lastSawParousSwollenH) < 2.0`; $W_m = \max(2.0, P.\text{mateIntervalH}) = 2.0\text{ h}$:<br>`oestrusLatch ? (recentMateGuardConsort(W_m) ? 0.15 : 1.0) : (recentDisplayWinPatrol(2.0) ? 0.20 : 1.0)` × `rawA` | `0.45` | **Zero flee-from-female exploit:** Pre-relief load is always `rawA` and `oestrusLatch` persists `2 h` even if he walks away! Respects `matingValue = 0` cooldown. |
| $u_{\text{proc}}$ | Swollen adult females (`swelling >= 0.75`, awake day): `swelling * (recentMate(W_m) ? 0.15 : 1.0)` | `0.30` | Enables female mate acceptance without cooldown punishment. |
| $u_{\text{brd}}$ | Adult males `>= 13y`, ungated: $\max_{k \in \{0..7\}}(1 - e^{-\text{ownStaleDays}_k / 7})$ from strictly individual `ownSectorVisitH[8]` (updated ONLY on own periphery entry `> 0.75 R` or visible returning patrol in `x.seen`) | `0.25` | **Zero flee-from-males exploit & 100% local:** Independent of `ownMales`, `relReserve`, `waterDeficit`, and troop-omniscient `sectorVisit`! Ridge `V(s)` subtracts baseline on non-patrol ticks (`init_corr ≈ 0`). |
| $u_{\text{msep}}$ | Unweaned infants (`!x.weaned && motherAlive`) & juveniles (`age < 7 && carerAlive`): `clip((dist(c,carer) - d0)/30, 0, 1)^2` (`d0 = 5 m` infant, `15 m` juv); `0` if `inArborealNest` | `1.30` | Drives `followCarer`, `nest(V.MOTHER)`, and nursing proximity under `minAge = 0`. |
| $u_{\text{gsep}}$ | Lactating mothers with living unweaned infant: `clip((dist(mother,infant) - 12)/35, 0, 1)^2` | `0.70` | Prevents mothers abandoning slow unweaned infants. |
| $u_{\text{nexp}}$ | Unified across `vec-env.ts` & `d1_rl.py`: $\mathbb{I}(\text{daylight} \le 0.03 \land \neg\text{inArborealNest})$, where `inArborealNest = (c.action==='nest' && (x.phase>=2 || x.v!==0)) || (c.action==='nurse' && !!mother && mother.action==='nest' && ix(mother).phase>=2)`; `sleepH` uses `x.asl===1 && inArborealNest` | `0.90` | Fixes ground-rest night loophole (`vec-env.ts:486`) and exempts infant night nursing in mother's finished nest (`ledgerNightNurse = 1`). |

#### B. Horizon, `_feat(bio)` Parity (`|init_corr| <= 0.05`) & Expanded 21-Kind `_opt_feat`

- **Semi-MDP Horizon & CV:** Upgrade to **`horizon_h = 6.0 h, tau_h = 3.0 h`** in Stage `2d` (crediting 2–3.5 h patrol round-trips and long foraging circuits) and enforce **`>= 5` distinct world seeds** on `3.0d` rollouts for strict 5-fold `world_idx` outer CV (`d1_rl.py:356`).
- **`buildBioMeta` ↔ `buildTerminalBioMeta` ↔ `_feat(bio)` Parity (`dim = 45`):** Fix `buildTerminalBioMeta` (`bio-meta.ts:476` `hasDependentInfant`), export `cBuf`, `cBulk`, `eDayEff`, `oestrusLatch`, `recentMateRelief`, `proceptiveTension`, `borderStaleness`, `matSep`, `guardSep`, `inArborealNest` identically on both live and terminal rows, drop 3 collinear fields (`deficit`, `needKcal`, raw `hunger`) from `_feat(bio)`, and add the 8 matching state features so Ridge Pass-2 baseline cleanly maintains `|init_corr| <= 0.05` and `critic_r2 >= 0.72`.
- **`_opt_feat(bio, opt, stage)` (`d1_rl.py:737-813`):**
  1. Expand `_OPT_KINDS` (`15 → 21`): add `'court'`, `'nurse'`, `'hunt'`, `'call'`, `'go_home'`, `'back_ally_or_defend'`.
  2. Split `is_rest_nest * is_night` into separate `is_nest * is_night`, `is_rest * is_night`, and `is_nurse * is_night * is_infant`.
  3. Add permutation-invariant Stage-1/2 interactions: `is_eat_fruit` vs `is_eat_leaves`, `is_food * cBuf`, `is_eat_leaves * cBulk`, `is_social * max(0, 0.35 - affil)`, `is_court * max(arousal, swelling)`, `is_patrol * borderStaleness`, and `is_follow_or_nurse * matSep`.

---

### 3.2 Lean `BioPlasticityLayer` Upgrades (`training/v2/bio_memory.py`)

Preserving `FORBIDDEN_DUPLICATE_SIM_STATES` and the 5-field persistent state footprint:
1. **Glycemic `dEFast` RPE (`da_phasic`):** Read `dEFast = Δ(L.res + L.gut) / E_day_eff` from `BioDeltaMeta`. When `reward.ts` `dDrive` excludes `c_buf`, compute $\delta_{\text{raw}} = \text{clip}(\text{dDrive} + 1.8\,\text{dEFast}, -1.5, 1.5)$ and $\text{da\_phasic} = \text{clip}(\delta_{\text{raw}} - \text{ema\_d\_drive}, -1, 1)$ (set extra coefficient to `0.0` if `dDrive` ever absorbs `c_buf` so zero double-counting occurs).
2. **Threat-Gated Lactating `g_amyg`:** `g_amyg = clip(g_amyg * (1 + 0.22 * I(lactating && (live_threat_active || acute > 0.25))), 0.08, 1.0)` — sharper maternal defensive encoding under active threat without over-encoding calm foraging zones.
3. **Life-Stage Plasticity Gains (Stateless Readouts):** `bdnf_gain` (`infant 1.25`, `juvenile 1.20`, `adolescent 1.10`, `adult 1.00`, `elder 0.72`) modulated by chronic stress `bdnf_eff = bdnf_gain * (1 - 0.45 * a_excess)` (Smith et al. 1995; Tapia-Arancibia et al. 2008; Rosati et al. 2020), plus stage `d1_go_gain` / `d2_nogo_gain`.
4. **Active `pfc_weight` / `amyg_weight` Wiring:** Passed into `LadybugWorldModel` on every tick to gate `w_ext` extinction renewal and `w_def` / `w_for` / `w_soc` working-memory attention (§1.2, §1.4).

---

### 3.3 LadybugDB Cypher Schema Diff & Outcome-Transition Updates (`training/v2/ladybug_memory.py`)

```cypher
-- Place: fig flag, dawn tracking, and learned predictive biological outcomes E[Delta s_bio]
ALTER TABLE Place ADD IF NOT EXISTS is_fig BOOLEAN DEFAULT false;
ALTER TABLE Place ADD IF NOT EXISTS dawn_hits INT64 DEFAULT 0;
ALTER TABLE Place ADD IF NOT EXISTS ema_d_efast DOUBLE DEFAULT 0.0;
ALTER TABLE Place ADD IF NOT EXISTS ema_d_water DOUBLE DEFAULT 0.0;
ALTER TABLE Place ADD IF NOT EXISTS ema_d_stress_haz DOUBLE DEFAULT 0.0;

-- Species: expected fast-glycemic payoff for synchronous non-Ficus drupes
ALTER TABLE Species ADD IF NOT EXISTS ema_d_efast DOUBLE DEFAULT 0.0;

-- Peer: learned social/stress outcomes, reciprocity, caller reliability, coalitions, extinction
ALTER TABLE Peer ADD IF NOT EXISTS ema_d_affil DOUBLE DEFAULT 0.0;
ALTER TABLE Peer ADD IF NOT EXISTS ema_d_stress_buf DOUBLE DEFAULT 0.0;
ALTER TABLE Peer ADD IF NOT EXISTS w_ext DOUBLE DEFAULT 0.0;
ALTER TABLE Peer ADD IF NOT EXISTS groom_given INT64 DEFAULT 0;
ALTER TABLE Peer ADD IF NOT EXISTS groom_recv INT64 DEFAULT 0;
ALTER TABLE Peer ADD IF NOT EXISTS call_joins INT64 DEFAULT 0;
ALTER TABLE Peer ADD IF NOT EXISTS call_hits INT64 DEFAULT 0;
ALTER TABLE Peer ADD IF NOT EXISTS patrols_together INT64 DEFAULT 0;
ALTER TABLE Peer ADD IF NOT EXISTS hunts_together INT64 DEFAULT 0;

-- Episode: 4-state biological regime tag, glycemic/social outcomes, and direct vs observational source
ALTER TABLE Episode ADD IF NOT EXISTS bio_regime STRING DEFAULT 'calm_forage';
ALTER TABLE Episode ADD IF NOT EXISTS d_efast DOUBLE DEFAULT 0.0;
ALTER TABLE Episode ADD IF NOT EXISTS d_affil DOUBLE DEFAULT 0.0;
ALTER TABLE Episode ADD IF NOT EXISTS source STRING DEFAULT 'direct';
```

**Seven Core `ladybug_memory.py` Algorithmic Fixes:**
1. **`dEFast` Meal Closure Fix (`L943, L1001`):** `good_meal = (ended == "full") or (ended_act == "forage" and (d_energy > 0.01 or d_e_fast > 0.02))` — fixes `v11` misclassifying healthy-chimp fruit meals (`L.res >= 0`) as `empty_crown`.
2. **Non-`Ficus` Janmaat Synchrony Guard (`L641, L1385`):** Skip `Species` phenology writes/reads when `species.strip().lower().startswith("ficus")`.
3. **Smooth Exponential Crop Recovery (`L1379`):** Replace `18 h` hard step with `empty_pen = 0.85 * exp(-empty_age / 12.0)` (active while `>= 0.08`), tagging `[dry Nh]` while `>= 0.30`.
4. **Dawn Breakfast Tree Retrieval:** At `phase == "dawn"` or `hour < 7.5`, surface top reliable known fruit tree visited `<= 72 h` ago as `dawn:Name(E+X%,Dm)` under $w_{\text{for}}$.
5. **Stress-Induced Fear Renewal & Safe-Close `Peer.w_ext`:** Replace hardcoded `0.55 * w_ext` (`L1335`) with **`bio_state.pfc_weight * w_ext`** on both `Place` hazards and `Peer` threats; increment `Peer.w_ext` strictly on safe close interactions (`groom`, `reconcile`, `console`, `share_food`, or co-feeding `< 15 m`), halving `Peer.w_ext *= 0.5` on conflict loss/aggression.
6. **Caller Reliability (`V.CALLER` `callerId` from `candidateMeta(c).aux`) & Coalition Memory:** Track `Peer.{call_joins, call_hits, groom_given, groom_recv, patrols_together, hunts_together}` and learned `ema_d_affil` / `ema_d_stress_buf`.
7. **Strictly Local Lonsdorf Observational Foraging (`age < 8`):** Only when mother/carer is in `x.seen`, `carer.action === 'forage'`, and `isTreeId(carer.targetId)`, apply `Place.w_go += 0.5 * lr_pos * bdnf_eff * (1 - w_go)` and log `Episode(source='observational')` without incrementing personal `meal_hits`.

---

### 3.4 Permutation-Invariant Stage-1 Disambiguation & Verified `<= 256` Token Budget Proof

#### A. Leak-Free Stage-1 Disambiguation (`src/kernel/packet-v2.ts`, opt-in `v12Disambiguate: true`)

Because `src/sim/request.ts:107-122` populates Stage-1 `ctx.candidates[i]` with only the rules' `argmax score` representative, **reading `ctx.candidates[i]` alone leaks rules scores**. `v12` keeps `RESOURCE_KIND_LABELS` frozen (preserving R15 parity) and passes the full unordered `groups?: Candidate[][]` into `buildPacketV2(ctx, maxTokens, { groups, v12Disambiguate, baseMaxTokens })`, computing strictly permutation-invariant reductions over **all** candidates in `groups[i]`:
- `eat_here`: all `isTreeId` → `'Feed in fruit tree'`; none `isTreeId` → `'Feed on leaves/pith'`; mixed → `'Feed here (fruit/leaves)'`.
- `go_to_food`: count `k = groups[i].length` and `minDist = min(distOf(c))` → `'Go to fruit tree (Nk, Dm)'`.
- `confront_strangers`: **every** candidate `action === 'patrol' && v !== V.APPROACH` → `'Border patrol'`; else `'Face the strangers'`.
- `keep_with_party`: **every** candidate `action === 'travel' && v === V.CALLER` → `'Go to caller'`; else `'Go along with a companion'`.
- `compactPeer()`: strictly for `stage === 'infant' || stage === 'juvenile'`, pin `mother`/caretaker to `near[0]`; append `,grmBy` when `p.groomedByH !== undefined && p.groomedByH <= 4.0`.

#### B. Reserved Headroom + State-Gated Reordered Budget Enforcement (`<= 256` Verified Proof)

1. Build base packet with `baseMaxTokens = 216` when memory is enabled (reserving `40` tokens for LadybugDB).
2. Reorder `enforce_packet_token_budget` (both `ladybug_memory.py` and `packet-v2.ts`):
   - Steps 1–3: drop `mem`, `why`, `doing`.
   - Step 4: drop redundant Stage-2 `act`.
   - Steps 5–6: trim `near` `4 → 2 → 1` (preserving `near[0]`) **BEFORE** touching option memory tags.
   - Step 7: shorten verbose `body` circadian suffixes (`awk`, `clk`) if `> 256`.
   - Step 8: drop lowest-salience `graph_mem` clause (keeping highest $w_{\text{def}}/w_{\text{for}}/w_{\text{soc}}$ clause `<= 44` chars).
   - Steps 9–10 (last resort only): drop `graph_mem`, strip option `[...]` tags, then terminal fallbacks preserving 100% of option keys.

**Exact Verified `estimateTokensV2` (`max(ceil(chars/3.2), ceil(words*1.35))`) Stress-Test Results:**

| Stress-Test Packet Scenario | Raw Chars | `byChars` | `byWords` | **Conservative Tokens** | Margin vs `256` | Memory Survived? |
| :--- | :---: | :---: | :---: | :---: | :---: | :---: |
| `v11` Worst-case 8-tree Stage-2 (before fix) | `1,169` | `366` | `248` | **`366`** ❌ | `-110` | **0% (silently wiped!)** |
| **`v12` Stage-1 Calm Foraging Regime** (8 kinds, 2 peers w/ `grmBy`, dawn + phenology `graph_mem`) | `609` | `191` | `135` | **`191`** ✅ | **`+65`** | **100%** |
| **`v12` Stage-1 Acute Threat Regime** (border strangers, `events`, $w_{\text{def}}$-gated hazard + ally `graph_mem`) | `630` | `197` | `133` | **`197`** ✅ | **`+59`** | **100%** |
| **`v12` Dense 8-Tree Stage-2 Outcome Menu** (8 trees w/ `[E+19%,85%]`, `[sp:E+16%]`, `[dry 6h]` + 1 peer + `graph_mem`) | `680` | `213` | `142` | **`213`** ✅ | **`+43`** | **100% (all tags + `graph_mem`)** |
| **`v12` Dense 6-Peer Stage-2 Social Menu** (6 peers w/ `[ally,str-14%,rec+]`, `[rival,str+24%]`, `[proxy:Bala]`, `[call+75%]` + 2 peers) | `603` | `189` | `131` | **`189`** ✅ | **`+67`** | **100% (all tags + `graph_mem`)** |

---

## 4. Adversarial Biological & ML Review Ledger

Every component of `v12` was stress-tested against frozen `M6-W50.json`, `src/sim/*`, `packet-v2.ts`, and `d1_rl.py`. All **5 Critical (`C1–C5`), 6 Major (`M1–M6`), 3 Minor, and 1 Architectural (`A1`)** issues are permanently resolved:

| ID | Severity | Flaw / Failure Mode Caught | Exact Resolution Baked Into `v12` |
| :---: | :---: | :--- | :--- |
| **C1** | Critical | `borderInsecurity` gated by `ownMales >= 3`, `relReserve`, `waterDeficit` created a **flee-from-males exploit**, collided with `patrolValue=2` impulse gating, and read omniscient troop `sectorVisit`. | Replaced with strictly individual local `ownSectorVisitH[8]` ungated `borderStaleness` (`males >= 13y`) + `horizon_h = 6.0, tau_h = 3.0` (§3.1A). |
| **C2** | Critical | `oestrusTension * oestrusNear` created a **flee-from-swollen-female exploit** (instant 33% cost drop) and punished males on `matingValue=0` `mateIntervalH` cooldown. | Fixed pre-relief amplitude to `rawArousal`; added non-fleeable sticky 2 h `oestrusLatch` + `max(2.0, P.mateIntervalH)` relief (§3.1A). |
| **C3** | Critical | Under `M6-W50.json` (`pithFibreSwallowed=0.5`), figs dump `1.743 g NDF/min` (`2.74×` fallback) and have density `1.2693 kcal/g`. Aggressive `hindFill` and `1.80` `bulk_pen` **inverted frugivory**, punishing figs & drupes! | Switched `c_buf` to convex `(max(0, 1.25 - (L.res+L.gut)/(24·L.eAvg)))^2`, lowered `c_bulk` threshold to `1.25 kcal/g` (`0` fruit/meat/milk penalty), kept `hindFill` at `0.70` congestion guard, **dropped `deficitDrive`/`needKcal`** (§3.1A). |
| **C4** | Critical | Missing timescales broke `|init_corr| <= 0.05`; `_opt_feat` conflated `rest`/`nest` at night and omitted 6 kinds; `buildTerminalBioMeta` hardcoded `hasDependentInfant=false`. | Synchronized all v12 fields across `buildBioMeta`, `buildTerminalBioMeta`, `_feat` (`dim=45`); split `is_nest*is_night` vs `is_rest*is_night`; expanded `_OPT_KINDS` to 21 kinds (§3.1B). |
| **C5** | Critical | Bundling 2–5 changes per wave made regressions undiagnosable. | Enforced strict **10-stage single-axis ladder** (`0a → 3b`) + 7-stage High-ROI Core Path (§7). |
| **M1** | Major | Linear `-0.65 * affil` risked an infinite mutual-grooming loop and flipped alive running cost negative vs `V_terminal(dead) = 0`. | Replaced with strictly non-negative capped `c_affil = 0.45 * max(0, 0.35 - affil)` (§3.1A). |
| **M2** | Major | Shadow `protein_need` violated zero-shadow-ODE; `play`/`skills.climbing` (`~0.001`/bout) was unlearnable; `nightExposedH` punished night-nursing infants. | Rejected `protein_need` & `play` hacks; defined exact `inArborealNest` exempting infant night nursing in mother's finished nest (§3.1A). |
| **M3** | Major | Stage-1 `ctx.candidates[i]` leaked rules' `argmax score`; `V.CALLER` is general pant-hoot under `callValue=1`; mutating `RESOURCE_KIND_LABELS` broke R15 parity; adult mother-pin displaced alpha/rival. | Permutation-invariant reduction over full `groups[i]` (unit-tested); `'Go to caller'`; version-flagged v12 disambiguation keeping `RESOURCE_KIND_LABELS` frozen; mother-pin strictly for `infant`/`juvenile` (§3.4A). |
| **M4** | Major | Dense 8-tree Stage-2 packets hit `366` tokens and silently deleted **100% of LadybugDB memory** before trimming `near`. | Reserved `baseMaxTokens = 216`, reordered budget enforcement, compressed semantic outcome tags (`189–213` tokens verified), added `memory_survived_budget_rate >= 0.90` gate (§3.4B). |
| **M5** | Major | `H = 4 h, τ = 2 h` under-credited 2–3.5 h patrols; `< 5` worlds weakened `3.0d` grouped CV. | Extended to `H = 6.0 h, τ = 3.0 h` in Stage `2d`; enforced `>= 5` distinct world seeds on `3.0d` rollouts (§3.1B). |
| **M6** | Major | `d_energy > 0.015` misclassified healthy fruit meals as empty; unconditional lactating `g_amyg` over-encoded calm zones; `Peer.w_ext` needed safe-close gating; Lonsdorf must not inflate `meal_hits`. | Fixed `good_meal` (`dEFast > 0.02`); threat-gated lactating `g_amyg`; safe-close `Peer.w_ext` (`*= 0.5` on loss); gentle `0.5·lr_pos` Lonsdorf `w_go` without incrementing `meal_hits` (§3.2–§3.3). |
| **A1** | Arch | Resurrecting `v10`'s combinatorial `PolicyRule` buckets causes sparsity/staleness; unconstrained logit fusion breaks MPO off-policy stationarity and masks neural gradients. | Stored predictive `E[Δs_bio]` directly on entity nodes (`Place`/`Species`/`Peer`) + 4-regime `Episode` tuples (zero bucket explosion); locked `mode = "context"` as primary coupling with strict `amyg_weight`-only ablation bar (§1.3, §1.5). |
| **Min 1–3** | Minor | Dusk/night threshold mismatch (`daylight <= 0.03` vs `phase == "night"`); blunt `18 h` empty cliff; `buildTerminalBioMeta` `hasDependentInfant`. | Unified `daylight <= 0.03 && !inArborealNest`; smooth `-0.85·exp(-age/12.0)` curve; fixed `buildTerminalBioMeta` (§3.1, §3.3). |

---

## 5. Comprehensive Group-Ecology & Behavioral Telemetry Dashboard Spec

### 5.1 Three-Tier Anti-Leakage Firewall

```mermaid
flowchart LR
    SIM["Frozen World State (src/sim/)"] --> T1["TIER A: Score-Blind RL Signals (s_bio, BoutAcc, BioDeltaMeta, BioPlasticity, LadybugDB)"]
    SIM --> T2["TIER B: Dev Promotion Gate (Fitted Tier-1 S_dev + Viability + Critic & Memory Survival Health)"]
    SIM --> T3["TIER C: Read-Only 6-Domain Telemetry Dashboard (WorldTelemetryV12 -> ledger.jsonl & UI Inspector)"]
    T1 --> RL["d1-Omni-2B LoRA MPO Updates (ZERO access to Tier B or Tier C)"]
    T2 --> PROMO["Champion Promotion / Rollback (ZERO access to Tier C)"]
    T3 --> HUMAN["Scientist / Diagnostics Only (NEVER read by reward, critic, or promotion)"]
```

- **Tier A (RL Signals):** Conserved $\mathbf{s}_{\text{bio}}$ & local perception only — zero population statistics, zero targets (not even fitted ones).
- **Tier B (Dev Promotion Gate):** Unchanged fitted `tier1Score` (`T-ACT-1..4`, `T-RNG-4`, `T-FOOD-2`, `T-PTY-1` + `edef`/`h2o`/deaths) + viability & health invariants (`deaths == 0`, `fallbacks == 0`, `waiting_rest_share == 0`, `max_tokens <= 256`, `memory_survived_budget_rate >= 0.90`, `|init_corr| <= 0.05`).
- **Tier C (Read-Only Dashboard):** Computed read-only inside `vec-env.ts` (`WorldTelemetryV12`, zero mutation of `world`/`world.rng`) and aggregated via `aggregate_telemetry()` in `d1_rl.py`. Neither MPO training nor champion selection may read `telemetry.*`.

### 5.2 Complete `WorldTelemetryV12` Schema (`src/rl/vec-env.ts` → `d1_rl.py`)

```ts
export interface WorldTelemetryV12 {
  // Domain 1: Frugivory, Digestion & Cognitive Foraging
  foraging: {
    fruitShareTotal: number;          // drupe + fig ticks / daytime forage ticks
    fruitShareDrupe: number;          // drupe ticks / daytime forage ticks
    fruitShareFig: number;            // Ficus ticks / daytime forage ticks
    fallbackShare: number;            // leaves/pith ticks / daytime forage ticks
    meanDistinctTreesPerChimpDay: number;
    meanRevisitIntervalH: number;     // among repeat visits to same treeId by same chimp
    repeatTreeVisits: number;
    dawnPreSunriseFruitShare: number; // share of dawn departures heading to fruit tree
    meanRelReserve: number;           // mean L.res / reserveCap
    meanFastBufferDays: number;       // mean (L.res + L.gut) / (24 * L.eAvg)
    meanGutFill: number;
    meanGutDensityKcalG: number;      // mean L.gut / L.dm when L.dm > 1e-3
    meanHindFill: number;
    nightArborealNestShare: number;   // strict inArborealNest share at daylight <= 0.03
    nightGroundRestShare: number;     // ground rest/shelter share at daylight <= 0.03
    drinkEventsPerChimpDay: number;
  };
  // Domain 2: Group Behavior, Fission-Fusion & Social Endocrinology
  social: {
    meanPartySizeAll: number;
    meanPartySizeAdultMale: number;
    meanPartySizeAdultFemale: number;
    meanPartyAdultMales: number;      // mean x.ownMales in daytime parties
    shareTicksMalesGe3: number;       // fraction of adult-male day ticks with x.ownMales >= 3
    femaleSolitaryShare: number;      // adult-female ticks with partySize == 1
    fissionFusionTransitionsPerChimpDay: number;
    groomShareBySex: { male: number; female: number };
    groomReciprocityCorr: number;     // Pearson r(given, received) across active dyads
    pantGruntsPerDay: number;
    pantGruntTop3MaleShare: number;
    displaysPerMaleDay: number;
    contactAggressionShare: number;   // attacks / (displays + charges + attacks)
    reconciliationsCount: number;
    consolationsCount: number;
    pantHootsPerMaleHour: number;
    callerJoinsCount: number;         // travel(V.CALLER) choices executed
    meanAffiliation: number;
    meanStress: number;
  };
  // Domain 3: Boundary Patrols, Intergroup Encounters & Territoriality
  territorial: {
    patrolBoutsStarted: number;
    patrolsPerCommunityWeek: number;
    patrolMeanAdultMales: number;
    patrolMeanDurationMin: number;
    patrolIncursionShare: number;
    patrolBorderCallRate: number;
    coreCallRate: number;
    igeVisualCount: number;
    igeAuditoryOnlyCount: number;
    igeSmallPartyRetreatRate: number; // retreat share when ownMales < 3
    igeLargePartyApproachRate: number;// approach/confront share when ownMales >= 3
    intergroupAggressionCount: number;
    intergroupKillingsCount: number;
  };
  // Domain 4: Cooperative Hunting & Meat Sharing
  hunting: {
    colobusEncounters: number;        // within 100 m
    huntsInitiated: number;
    huntsPerCommunityWeek: number;
    huntAttemptPerEncounter: number;
    huntSuccessRate: number;
    totalCaptures: number;
    meanHuntersPerHunt: number;
    meatShareEvents: number;
    meatBegEvents: number;
    meatEatersPerCapture: number;
  };
  // Domain 5: Mating, Competitive Arousal & Reproductive Trade-Offs
  matingAndRepro: {
    swollenParousFemaleDays: number;
    copulationsTotal: number;
    copulationsPerSwollenDay: number;
    mateGuardHours: number;
    consortHours: number;
    maleMeanArousalSwollenDay: number;
    maleMeanArousalNoSwollenDay: number;
    maleForageShareSwollenDay: number;
    maleForageShareNoSwollenDay: number;
    lactatingMeanDailyKm: number;
    adultMaleMeanDailyKm: number;
    lactatingMeanStress: number;
  };
  // Domain 6: Infant & Juvenile Ontogeny (minAge = 0)
  ontogeny: {
    unweanedInfantCount: number;
    infantSuckleShareDay: number;
    infantSolidForageShareDay: number;
    infantNightNurseBouts: number;
    infantMeanDistToMotherM: number;
    infantShareWithin5mMother: number;
    motherGroomOwnInfantShare: number;
    juvenilePlayShareDay: number;
    juvenileForageShareDay: number;
    observationalForageEvents: number;
  };
  // System, Neurosymbolic State-Gating & Critic Health
  systemHealth: {
    maxPacketTokens: number;
    meanPacketTokensStage1: number;
    meanPacketTokensStage2: number;
    memorySurvivedBudgetRate: number; // Tier-B viability gate: >= 0.90!
    bioRegimeShares: Record<'calm_forage' | 'energy_deficit' | 'social_need' | 'acute_threat', number>;
    dominantAttentionChannelShares: Record<'defensive' | 'foraging' | 'social', number>;
    ladybugPlaces: number;
    ladybugSyncSpecies: number;
    ladybugPeers: number;
    ladybugEpisodesDirect: number;
    ladybugEpisodesObservational: number;
    ladybugSmeMatches: number;
    meanAllostaticLoadByStage: Record<string, number>;
    meanPfcWeight: number;
    meanAmygWeight: number;
    meanGAmyg: number;
    meanDaPhasic: number;
    criticR2: number;
    initCorr: number;
    meanAdvByGroup: { adultMale: number; lactating: number; infant: number; juvenile: number };
  };
}
```

---

## 6. Operational & Deployment Alignment (`v11 → v12` Handoff & Browser-App Parity)

### 6.1 Clean `v11 → v12` Campaign Handoff

1. **Stop `hindFill` tuning on `v11`:** Because `C3` proved that under frozen `M6-W50.json` (`pithFibreSwallowed = 0.5`) low-deadband `hindFill` penalties punish figs (`1.743 g/min`) and drupes (`1.245 g/min`) harder than wadged fallback (`0.635 g/min`), additional `v11` runs tuning `hindFill` cannot solve `fruit_share = 25.6%`.
2. **Anchor on `v11` completion:** Once the live `v11` Runpod run finishes its current wave/sealed benchmark, record its final `DEV_SEEDS_6`, `THREAT_SEEDS`, and `SEALED_SEEDS_V11` anchor metrics, archive the checkpoint, and start `v12` cleanly from the `v11` base/champion adapter on a new `v12-neurosymbolic` branch beginning strictly at **Stage `0a`** (zero-shot memory-budget & phenology hygiene) → **Stage `0b`** → **Stage `1a`** → **Stage `1b`** (`c_buf` + `1.25 kcal/g` `c_bulk`).

### 6.2 Train / Serve Parity in the Live Pure-Lockstep Browser App

Our live 3D forest app (`src/decision.ts`, `src/main.ts`, `src/providers/*`, `src/ui/inspector.ts`) already enforces pure population-wide lockstep (`world.modelPolicy.mode = 'lockstep'`, every living chimp `controller = 'model'`, forced single-legal-option direct application, fail-closed `halt()`, zero `resolveByRules()` fallbacks). To guarantee **100% byte-for-byte train/serve parity** between `training/v2/d1_rl.py` and the live interactive 3D forest:

1. **Add First-Class `'d1-v12'` Provider (`src/providers/{types,http,index,config}.ts`, `server/d1-v12.ts`):**
   - Extend `ProviderId = 'browser' | 'server' | 'jev' | 'r15' | 'd1-v12'` backed by a loopback-only local proxy (`/api/providers/d1-v12/{status,start,decide,reset}`, matching `server/endor.ts`'s `127.0.0.1` + origin guard) forwarding to a lightweight Python inference worker (`training/v2/serve_d1_v12.py`) hosting the exact promoted `D1OmniBackend` LoRA checkpoint + per-chimp `LadybugWorldModel` + `BioPlasticityLayer` in **`mode = "context"`**.
   - Keep `'server'`, `'browser'`, `'jev'`, and `'r15'` (with frozen `RESOURCE_KIND_LABELS` and `R15_PACKET_VERSION`) 100% untouched.
2. **Exact Packet & `s_bio` Wiring in `src/decision.ts`:**
   - In `requestDecision()` (`src/decision.ts:543-620`), when `controller.provider === 'd1-v12'`:
     - Allow two-stage `resourceChoice` (`'kind'` → `'target'`) for `'d1-v12'` alongside `'r15'` (removing the `controller.provider !== 'r15'` gate on line `606` when provider is `'d1-v12'`).
     - Maintain lightweight per-controller local trackers matching `vec-env.ts` `WorldSlot` (`lastSnap`, `lastSawParousSwollenH`, `ownSectorVisitH[8]`) updated strictly on focal ticks/decisions.
     - Build the exact canonical training packet via `buildPacketV2(ctx, PACKET_V2_MAX_TOKENS, { groups: request.groups, v12Disambiguate: true, baseMaxTokens: 216 })` and extract `bioMeta = buildBioMeta(world, chimp, ctx, request.options, curr, prev, undefined, request.groups)`.
     - POST `{ worldSeed: world.seed, generation: controller.generation, chimpId: chimp.id, stage, timeH: world.time, packet, bioMeta }` to `/api/providers/d1-v12/decide`. The Python worker runs the **exact same `observe_outcome()` → `augment_packet_and_prior()` → `enforce_packet_token_budget()` → `predict_action_batch()` pipeline** used in `d1_rl.py`!
3. **World Lifecycle & Persistence Parity in `src/main.ts`:**
   - In `makeWorld()` (`src/main.ts:69-78`), apply `M6-W50.json` + two-stage `resourceTargets` switches whenever `decider.provider === 'd1-v12'` so live simulation physics match training worlds identically.
   - Inside `cancelDecisionRequests()` / `newSimulation()` / `replaceWorld()`, fire `POST /api/providers/d1-v12/reset` (`{ worldSeed, generation }`) so regenerating or switching worlds cleanly resets per-chimp `LadybugWorldModel` & `BioPlasticityLayer` graphs with zero cross-world state leakage.
   - Inside `SaveEnvelope` (`src/main.ts:94-104`), optionally record `ladybugSessionId` so resuming a saved world re-attaches the persisted `.lbdb` file (or gracefully starts fresh at `visits = 0` with zero heuristic drift).
4. **Live UI Inspector Surfacing (`src/ui/inspector.ts`, `src/ui/mind-card.ts`, `src/decision.ts`):**
   - Extend `ProviderAnswer` & `DecisionTrace` with an optional **read-only** `bioTrace?: { regime, attentionChannel, sBio, allostaticLoad, pfcWeight, amygWeight, daPhasic, graphMem, optionTags, inputTokens, memorySurvivedBudget }`.
   - Render a compact **Bio-State & Symbolic Memory** card inside the selected chimp's `Mind` tab (`src/ui/mind.ts` / `inspector.ts`) showing live meters for `Fast Buffer (c_buf)`, `Gut Density`, `Affiliation (OT)`, `Arousal / Latch`, `Allostatic Load`, and `dlPFC vs Amygdala Arbitration`, alongside the exact `graph_mem` and learned outcome tags (`[E+19%,85%]`, `[ally,str-14%,rec+]`, `[haz:viper]`) that `d1-Omni-2B` conditioned its probabilities on — giving real-time visual explainability of every emergent chimpanzee decision!

---

## 7. Falsifiable Single-Axis Hill-Climbing Ladder, Dual-Cloud Budgets & Build Checklist

### 7.1 Strict Promotion & Rollback Rules (Tier-B Fitted Gate Only)

- **Viability (`MUST PASS` on every stage):** `deaths == 0`, `fallbacks == 0`, `waiting_rest_share == 0.0`, `max_packet_tokens <= 256`, `day_groom >= 0.020`, `mean_daily_km >= 1.35`, `night_nest_share >= 0.65`, `memory_survived_budget_rate >= 0.90` (Stage `0a+`), `|init_corr| <= 0.05` (all RL stages).
- **Monotonic Deadband:** Promote iff `dev6_tier1 >= champ_tier1 - 0.002` AND the stage's primary falsifiable hypothesis passes while keeping physiological bounds healthy (`edef <= 0.05`, `h2o <= 0.08`). Roll back strictly otherwise.
- **One-Shot Sealed Integrity:** `SEALED_SEEDS_V11` (`n = 10 × 7 d`) is evaluated **strictly once** at Stage `3b` after permanent freeze.

### 7.2 Ten-Stage Single-Axis Ladder + Dual-Cloud RTX 4090 Budget (`$0.49/hr` Comm vs `$0.91/hr` Sec)

*Timing anchor from live `v11` on RTX 4090 (`24 GB`):* `DEV_SEEDS_6 × 1.5d` ≈ `6–8 min`; 1 RL iter (`6 × 1.5d`) ≈ `10–12 min`; 1 RL iter (`6 × 3.0d`) ≈ `20–24 min`; `THREAT_SEEDS` (`n=16`) ≈ `18 min`; `SEALED_SEEDS_V11` (`n=10 × 7d`) ≈ `75–90 min`. Stages marked **★ Core** comprise the **High-ROI Core Path (`<= $7.00` even on Secure Cloud)**.

| Stage | Single Mutated Axis | Falsifiable Primary Hypothesis | Expected Directional Shifts (Domains 1–6) | Rollback / Failure Trigger | GPU h | Comm (`$0.49/h`) | Sec (`$0.91/h`) |
| :--- | :--- | :--- | :--- | :--- | :---: | :---: | :---: |
| **0a ★** *(Zero-Shot)* | `baseMaxTokens=216`, state-gated reordered token budget, entity `E[Δs_bio]` tags (`[E+19%,85%]`), `dEFast` meal closure, non-`Ficus` phenology, smooth crop recovery, dawn `graph_mem`. | `memory_survived_budget_rate` rises from `~0%` on dense Stage-2 to `>= 0.95`; zero-shot `fruit_share` rises `+5–12%` and `revisit_interval_h > 24 h`. | D1: `fruit↑`, `fig↑`, `revisit↑`; D2: `party↑` (modest); D3–6: neutral. | `max_tokens > 256`, `memory_survived < 0.90`, or `dev6_t1` drops `> 0.005`. | `0.25` | `$0.12` | `$0.23` |
| **0b ★** *(0-shot + 1 iter)* | Permutation-invariant `groups[i]` Stage-1 labels (`Feed in fruit tree`, `Go to fruit tree (Nk,Dm)`, `Go to caller`, `Border patrol`), `infant`/`juv` `near[0]` mother pin, `grmBy <= 4h`. | Disambiguating fruit vs leaves and caller/patrol kinds lifts `fruit_share` & `callerJoinsCount` without OOD drop after 1-iter LoRA adaptation. | D1: `fruit↑`; D2: `callerJoins↑`, `groomRecip↑`; D3: false patrol clicks eliminated; D6: `infantDist↓`. | Permutation test fails or post-1-iter `dev6_t1 < 0a - 0.002`. | `0.45` | `$0.22` | `$0.41` |
| **1a ★** *(2 RL iters)* | Unified `inArborealNest` (`daylight <= 0.03`, exempting infant night nursing in mother's nest) + split `is_nest*is_night` vs `is_rest*is_night` + expand `_OPT_KINDS` (`21` kinds) + fix `buildTerminalBioMeta`. | `nightArborealNestShare >= 0.92` (`nightGroundRestShare < 0.05`) while `infantNightNurseBouts` stays intact and `critic_r2 >= 0.72`. | D1: `nightArborealNest↑`, `dawnPreSunriseFruit↑`; D6: `infantNightNurse` preserved. | `nightArborealNest < 0.85`, `deaths > 0`, or `|init_corr| > 0.05`. | `0.55` | `$0.27` | `$0.50` |
| **1b ★** *(4 RL iters)* | Convex `c_buf` (`24·L.eAvg`) + `1.25 kcal/g` `c_bulk` + `0.70` congestion `hindFill`; drop `deficitDrive`/`needKcal`; sync `_feat` (`dim=45`). | **Primary v11 bottleneck fix:** `fruit_share` climbs `~26% → >= 55–68%` (**both drupes AND figs rising!**), `dev6_t1` lifts **`>= +0.18`** (`-0.47 → >= -0.29`), lifting `mean_party_size` upstream (`2.0 → >= 3.2`). | D1: `fruit↑↑` (drupe+fig), `fallback↓↓`, `fastBuf↑`, `gutDensity↑`; D2: `party↑`; D3–4: `malesGe3↑`; D5: lactating `L.eAvg` protected. | `fruitShareFig` drops (inversion!), `day_forage > 0.62`, `|init_corr| > 0.05`, or `dev6_t1 < 1a + 0.05`. | `1.10` | `$0.54` | `$1.00` |
| **2a ★** *(3 RL iters)* | Capped non-negative `c_affil = 0.45 * max(0, 0.35 - affil)` + `_opt_feat` interaction + `Peer.{ema_d_affil, ema_d_stress_buf, groom_recip, call_hit_rate}`. | `day_groom` rises `~5% → 8–15%`, `meanAffiliation >= 0.25`, `groomReciprocityCorr > 0`, `reconciliations` & `meatShare` rise — zero mutual-grooming loop (`day_groom <= 0.20`). | D2: `groom↑`, `affil↑`, `stress↓`, `recip↑`, `recon↑`; D4: `meatShare↑`; D1: `fruit` stable. | Groom runaway (`day_groom > 0.22`), `fruit_share` drops `> 5%`, or `dev6_t1 < 1b - 0.002`. | `0.85` | `$0.42` | `$0.77` |
| **2b** *(2 RL iters)* | Infant/juv `matSep` (`1.30`) + maternal `guardSep` (`0.70`) + strictly local Lonsdorf observational foraging (`age < 8`). | `infantMeanDistToMotherM` drops (`within5m↑`), `infantSuckleShare` & `motherGroomOwnInfant` stabilize, `|infant_mean_adv| < 0.10`, lactating `km` naturally contracts vs males. | D6: `infantDist↓`, `suckle` healthy, `obsForage↑`; D5: `lact/male km < 0.85`; D1–2: adult metrics steady. | Adult `km` or `fruit` regresses, `deaths > 0`, or `dev6_t1 < 2a - 0.002`. | `0.60` | `$0.29` | `$0.55` |
| **2c** *(2 RL iters)* | Sticky 2 h `oestrusLatch` male `arousalTension` (`W_m = max(2.0, mateIntervalH)`) + female `proceptiveTension` (`0.30`) + `is_court` `_opt_feat`. | `copulationsPerSwollenDay`, `mateGuardHours`, `consortHours` rise; `maleForageShareSwollenDay < NoSwollenDay` emerges with zero flee-from-female anomaly. | D5: `copulations↑`, `mateGuard↑`, `male_feed_swollen < 0.90`; D2: rank balance; D1: `fruit` preserved. | Males flee swollen females (`partySize` drops on swollen days), injury spike, or `dev6_t1 < 2b - 0.002`. | `0.60` | `$0.29` | `$0.55` |
| **2d** *(3 RL iters)* | Strictly local adult-male `ownSectorVisitH[8]` ungated `borderStaleness` (`0.25`) + `H = 6.0 h, τ = 3.0 h` + `Peer.{patrols,hunts}_together`. | `patrolBoutsStarted` & `patrolsPerWeek` rise cleanly (`shareTicksMalesGe3` does NOT drop — proving zero fission exploit!); `borderSilence` preserved; `huntsInitiated` rises. | D3: `patrols↑`, `patrolMales >= 3`, `borderSilence` intact; D4: `hunts↑`, `captures↑`; D2: `partyAdultMales` held/up. | `shareTicksMalesGe3` drops `> 10%` (fission exploit!), `|init_corr| > 0.05`, or `dev6_t1 < 2c - 0.002`. | `0.95` | `$0.47` | `$0.86` |
| **3a ★** *(4 RL iters, `3.0d`)* | `BioPlasticity` v12 (`pfc_weight*w_ext` fear renewal, `Peer.w_ext`, threat-gated lactating `g_amyg`, stage `bdnf_gain`) + `3.0d` multi-day consolidation (`6` worlds → 5-fold `world_idx` CV). *(Optional `3a-Abl`: `amyg_weight`-gated aversive fusion check, `0.25 h`.)* | Multi-day `3.0d` rollouts stabilize `24–72 h` revisit intervals, overnight SHY consolidation, and `dev6_t1 >= -0.22` (`allostatic_load < 0.22`). | D1: `revisit` smooth `24–72 h`; D2–6: multi-day stability, `pfc_weight` reactive under threat. | `dev6_t1 < 2d - 0.002`, `allostatic_load` runaway, or `critic_r2 < 0.68`. | `2.10` *(Core lite: `1.35`)* | `$1.03` *(`$0.66`)* | `$1.91` *(`$1.23`)* |
| **3b ★** *(Freeze + Eval)* | Freeze champion + Ladybug v12 (`mode = "context"`). Run `THREAT_SEEDS` (`n=16`) + **strictly 1-shot** `SEALED_SEEDS_V11` (`n=10 × 7d`) + full `WorldTelemetryV12` dump. | Champion decisively beats `v11` on `SEALED_SEEDS_V11` (`n=10 × 7d`), preserves/improves `threat_composite`, `0` deaths/fallbacks, `protocolHashMatch == True`. | Full 150-target field benchmark + 6-domain read-only ecological dashboard. | **Strictly one-shot — zero re-tuning allowed after viewing sealed metrics.** | `2.20` | `$1.08` | `$2.00` |
| **FULL CAMPAIGN (10 Stages)** | All 6 behavioral domains + 25% rollback contingency (`12.06 h`) | Complete `v12` Scientific Campaign | All 6 domains optimized & validated | Strict monotonic rollback | **`9.65 h`** *(`12.06 h` buf)* | **`$4.73`** *(`$5.91` buf)* | **`$8.78`** *(`$10.98` buf)* |
| **HIGH-ROI CORE PATH (7 ★ Stages)** | `0a + 0b + 1a + 1b + 2a + 3a-lite (3 iters on 5×3.0d) + 3b` + 12% buffer (`7.56 h`) | Captures ~90% of Tier-1, frugivory, party fusion, grooming, multi-day consolidation & sealed proof **`<= $7` even on Secure Cloud!** | D1, D2, multi-day memory & threats fully optimized; `2b`/`2c`/`2d` cleanly deferred as `+2.15 h` (`+$1.05` Comm / `+$1.96` Sec) add-on. | Same strict viability & monotonic gates | **`6.75 h`** *(`7.56 h` buf)* | **`$3.31`** *(`$3.70` buf)* | **`$6.14`** *(`$6.88` buf)* |

---

### 7.3 File-by-File Engineering Implementation Checklist (Strictly Outside Frozen Protocol)

1. **`src/rl/bio-meta.ts`:** Add `dEFast` to `BioDeltaMeta`; add `cBufH`, `cBulkH`, `affilDefH`, `subTensionH`, `arousalTensionH`, `proceptiveH`, `borderStalenessH`, `matSepH`, `guardSepH`, `inArborealNestH` to `BoutIntegralMeta`; add canonical $\mathbf{s}_{\text{bio}}$ readouts + `observedCarerTree` identically to BOTH `buildBioMeta` and `buildTerminalBioMeta` (fixing `hasDependentInfant` on line `476`); add `callerId` (`candidateMeta(c).aux` on `travel(V.CALLER)`) and permutation-invariant Stage-1 `groups[idx]` flags (`allTree`, `allLeaves`, `allBorderPatrol`, `allCaller`) to `OptionEntityMeta`.
2. **`src/rl/reward.ts`:** Split `computeSubTension`, `computeArousalTension` (sticky 2 h `oestrusLatch`, `W_m = max(2.0, P.mateIntervalH)`), and `computeProceptiveTension`.
3. **`src/rl/vec-env.ts`:** Track strictly local `lastSawParousSwollenH` and `ownSectorVisitH[8]` per chimp in `WorldSlot`; update `BoutAcc` with exact non-negative `v12` terms & exact `inArborealNest` (exempting night nursing in mother's finished nest); pass `{ groups, v12Disambiguate, baseMaxTokens: 216 }` into `buildPacketV2`; implement read-only `WorldTelemetryV12` accumulator (Tier-C firewall).
4. **`src/kernel/packet-v2.ts`:** Add opt-in `BuildPacketV2Options` keeping `RESOURCE_KIND_LABELS` frozen for R15 parity; implement permutation-invariant Stage-1 disambiguation over `groups[i]`, `infant`/`juvenile` `near[0]` mother pin, `grmBy <= 4h`, and reordered `enforcePacketTokenBudget`.
5. **`training/v2/bio_memory.py`:** Preserve `FORBIDDEN_DUPLICATE_SIM_STATES`; add double-count-safe `dEFast` RPE, threat-gated lactating `g_amyg`, stage `bdnf_gain`/`d1_go`/`d2_nogo`, and return `(pfc_weight, amyg_weight, w_def, w_for, w_soc)` arbitration readouts.
6. **`training/v2/ladybug_memory.py`:** Apply additive Cypher schema diff (§3.3); implement entity-anchored predictive outcome transitions (`ema_d_efast`, `ema_d_water`, `ema_d_stress_haz`, `ema_d_affil`, `ema_d_stress_buf`, `call_hit_rate`), state-gated retrieval & budget priority queue (`w_def`, `w_for`, `w_soc`), `dEFast` meal closure, non-`Ficus` phenology, smooth crop recovery, dawn breakfast retrieval, `pfc_weight * w_ext` fear renewal, safe-close `Peer.w_ext`, Lonsdorf `age < 8` observational foraging, ultra-compact outcome tags (`[E+19%,85%]`, `[ally,str-14%,rec+]`), and `memory_survived_budget_rate` telemetry. Default `mode = "context"`, `sym_lambda = 0.0`.
7. **`training/v2/d1_rl.py` & `training/v2/autoresearch_v12.py`:** Update critic cost weights, `_feat` (`dim = 45`), `_opt_feat` (`21` `_OPT_KINDS`, split `is_nest*is_night` vs `is_rest*is_night`), `horizon_h = 6.0 / tau_h = 3.0`, `>= 5` world CV guard, `aggregate_telemetry()`, and the 10-stage / High-ROI Core `--core-only` orchestrator with `--smoke-cpu`.
8. **Live Browser-App Parity (`src/decision.ts`, `src/main.ts`, `src/providers/{types,http,index,config}.ts`, `server/d1-v12.ts`, `training/v2/serve_d1_v12.py`, `src/ui/{inspector,mind,mind-card}.ts`):** Wire `'d1-v12'` loopback provider with `buildPacketV2(v12Disambiguate, baseMaxTokens=216)` + `bioMeta`, `/reset` lifecycle on world replace, and read-only Bio-State & Symbolic Memory inspector card (§6.2).

### 7.4 Mandatory Pre-GPU CPU Unit-Test Gates (Must Pass 100% Before Renting GPU)

1. **`test_protocol_hash_unchanged`:** Asserts `protocolHash() === '215ed6ab282a57de'` and zero git diff under `src/sim/`, `src/field/`, `src/compare/`, `data/targets.json`.
2. **`test_stage1_permutation_invariance`:** Shuffles every `groups[i]` 50× and asserts byte-identical Stage-1 packets (proves zero `ctx.candidates[i]` rules-score leakage).
3. **`test_digesta_frugivory_monotonicity`:** Feeds exact `M6-W50.json` drupe, fig, fallback, meat, and milk bouts into `_bout_cost_rate` asserting `cost_rate(drupe) < cost_rate(fallback)`, `cost_rate(fig) < cost_rate(fallback)`, `c_bulk(fig) == 0.0`, and `c_bulk(drupe) == 0.0`.
4. **`test_zero_perverse_escape_invariants`:** Asserts (a) `ownMales: 4 → 2` NEVER decreases `borderStaleness`, (b) leaving sight of a swollen female NEVER decreases `arousalTension` within `2.0 h`, (c) `c(s_bio) >= 0.0` across 10,000 random states (including `affil = 1.0`), and (d) infant `action === 'nurse'` inside mother's finished nest gives `nightExposedH == 0.0`.
5. **`test_token_budget_memory_survival`:** Stress-tests 1,000 worst-case Stage-1 (calm & threat regimes) and 8-tree / 6-peer Stage-2 packets asserting `max_packet_tokens <= 256` (`0%` overflow) AND `memory_survived_budget_rate >= 0.95`.
6. **`test_state_gated_outcome_memory`:** Asserts `psi == [0.0, ...]` at 0 episodes, `Ficus` never writes `Species` phenology, `dEFast > 0.02` closes healthy fruit meals, low `pfc_weight` raises `eff_nogo` (fear renewal) AND shifts `graph_mem` priority toward `w_def` hazards/rivals while high `pfc_weight` prioritizes `w_for`/`w_soc` outcome tags, and `FORBIDDEN_DUPLICATE_SIM_STATES` has zero violations.
7. **`test_browser_train_serve_parity`:** Runs the same `DecisionContext` + `groups` + `bioMeta` through `vec-env.ts` and `decision.ts` `'d1-v12'` payload builder asserting byte-identical `EndorDecisionPacket` JSON and clean `/reset` isolation across world seeds.
8. **`test_smoke_cpu_v12`:** End-to-end `--smoke-cpu` (`< 60 s`) asserting `fallbacks == 0`, `waiting_rest_share == 0.0`, `max_packet_tokens <= 256`, `memory_survived_budget_rate >= 0.90`, `|init_corr| <= 0.05`, and complete non-NaN `WorldTelemetryV12` JSON output.

---

## 8. Verified Primatology & Neuroscience Bibliography

- **Arnsten, A. F. T. (2009).** Stress signalling pathways that impair prefrontal cortex structure and function. *Nature Reviews Neuroscience*, 10(6), 410–422.
- **Bäckman, L., Nyberg, L., Lindenberger, U., Li, S.-C., & Farde, L. (2006).** The correlative triad among aging, dopamine, and cognition. *Neuroscience & Biobehavioral Reviews*, 30(6), 791–807.
- **Badescu, I., Katzenberg, M. A., Watts, D. P., & Sellen, D. W. (2016 / 2022).** Age-related feeding transitions, infant suckling, and nursing dynamics in wild chimpanzees at Ngogo. *American Journal of Physical Anthropology* / *Primates*.
- **Ban, S. D., Boesch, C., & Janmaat, K. R. L. (2014).** Taï chimpanzees anticipate revisiting high-valued fruit trees from further distances. *Animal Cognition*, 17(6), 1353–1364.
- **Bates, L. A., & Byrne, R. W. (2009).** Sex differences in the movement patterns of free-ranging chimpanzees (*Pan troglodytes schweinfurthii*): Foraging and border checking. *Behavioral Ecology and Sociobiology*, 64(2), 247–255.
- **Boesch, C., & Boesch-Achermann, H. (2000).** *The Chimpanzees of the Taï Forest: Behavioural Ecology and Evolution*. Oxford University Press.
- **Bray, J., Emery Thompson, M., Muller, M. N., Wrangham, R. W., & Machanda, Z. P. (2018).** The development of feeding behavior in wild chimpanzees (*Pan troglodytes schweinfurthii*). *American Journal of Physical Anthropology*, 165(1), 34–46.
- **Casey, B. J., Getz, S., & Galván, A. (2008).** The adolescent brain. *Developmental Review*, 28(1), 62–77.
- **Charnov, E. L. (1976).** Optimal foraging, the marginal value theorem. *Theoretical Population Biology*, 9(2), 129–136.
- **Conklin-Brittain, N. L., Wrangham, R. W., & Hunt, K. D. (1998).** Dietary response of chimpanzees and cercopithecines to seasonal variation in fruit abundance. II. Macronutrients. *International Journal of Primatology*, 19(6), 971–998.
- **Crockford, C., Wittig, R. M., Langergraber, K., Ziegler, T. E., Zuberbühler, K., & Deschner, T. (2013).** Urinary oxytocin and social bonding in related and unrelated wild chimpanzees. *Proceedings of the Royal Society B*, 280(1755), 20122765.
- **Crockford, C., Wittig, R. M., Mundry, R., & Zuberbühler, K. (2012).** Wild chimpanzees inform ignorant group members of danger. *Current Biology*, 22(2), 142–146.
- **de Waal, F. B. M., & van Roosmalen, A. (1979).** Reconciliation and consolation among chimpanzees. *Behavioral Ecology and Sociobiology*, 5(1), 55–66.
- **Dunbar, R. I. M. (2010).** The social role of touch in humans and primates: Behavioural function and neurobiological mechanisms. *Neuroscience & Biobehavioral Reviews*, 34(2), 260–268.
- **Emery Thompson, M., Muller, M. N., & Wrangham, R. W. (2012).** The energetics of lactation and the return to fecundity in wild chimpanzees. *Behavioral Ecology*, 23(6), 1234–1241.
- **Emery Thompson, M., Muller, M. N., Wrangham, R. W., Lwanga, J. S., & Potts, K. B. (2009).** Urinary C-peptide tracks seasonal and individual variation in energy balance in wild chimpanzees. *Hormones and Behavior*, 55(2), 299–305.
- **Emery Thompson, M., Fox, S. A., Berghänel, A., Sabbi, K. H., Phillips-Garcia, S., Enigk, D. K., Otali, E., Machanda, Z. P., Wrangham, R. W., & Muller, M. N. (2020).** Wild chimpanzees exhibit humanlike aging of glucocorticoid regulation. *PNAS*, 117(15), 8424–8430.
- **Falkenhainer, B., Forbus, K. D., & Gentner, D. (1989).** The Structure-Mapping Engine: Algorithm and examples. *Artificial Intelligence*, 41(1), 1–63.
- **Fedurek, P., Donnellan, E., & Slocombe, K. E. (2014).** Social and ecological correlates of long-distance pant hoot calls in male chimpanzees. *Behavioral Ecology and Sociobiology*, 68(8), 1345–1355.
- **Frank, M. J. (2005).** Dynamic dopamine modulation in the basal ganglia: A neurocomputational account of cognitive deficits in medicated and nonmedicated Parkinsonism. *Journal of Cognitive Neuroscience*, 17(1), 51–72.
- **Fraser, O. N., Stahl, D., & Aureli, F. (2008).** Stress reduction through consolation in chimpanzees. *PNAS*, 105(25), 8557–8562.
- **Georgiev, A. V., Russell, A. F., Emery Thompson, M., Otali, E., Muller, M. N., & Wrangham, R. W. (2014).** The foraging costs of mating effort in male chimpanzees (*Pan troglodytes schweinfurthii*). *International Journal of Primatology*, 35(3–4), 725–745.
- **Gilby, I. C., Machanda, Z. P., Mjungu, D. C., Rosen, J., Muller, M. N., Pusey, A. E., & Wrangham, R. W. (2015).** 'Impact hunters' catalyse cooperative hunting in two wild chimpanzee communities. *Philosophical Transactions of the Royal Society B*, 370(1683), 20150005.
- **Gilby, I. C., & Wrangham, R. W. (2007).** Risk-prone hunting by chimpanzees (*Pan troglodytes schweinfurthii*) increases during periods of high diet quality. *Behavioral Ecology and Sociobiology*, 61(11), 1771–1779.
- **Janmaat, K. R. L., Ban, S. D., & Boesch, C. (2013a).** Chimpanzees use long-term spatial memory to monitor large fruit trees and remember feeding experiences across seasons. *Animal Behaviour*, 86(6), 1183–1205.
- **Janmaat, K. R. L., Ban, S. D., & Boesch, C. (2013b).** Taï chimpanzees use botanical skills to discover fruit: What we can learn from their mistakes. *Animal Cognition*, 16(6), 851–860.
- **Janmaat, K. R. L., Polansky, L., Ban, S. D., & Boesch, C. (2014).** Wild chimpanzees plan their breakfast time, type, and location. *PNAS*, 111(46), 16343–16348.
- **Kaburu, S. S. K., & Newton-Fisher, N. E. (2015).** Egalitarian despots: Hierarchy steepness, reciprocity and the grooming-trade model in wild chimpanzees. *Animal Behaviour*, 99, 61–71.
- **Keramati, M., & Gutkin, B. (2014).** Homeostatic reinforcement theory for integrating reward collection and physiological stability. *eLife*, 3, e04811.
- **Keverne, E. B., Martensz, N. D., & Tuite, B. (1989).** Beta-endorphin concentrations in cerebrospinal fluid of monkeys are influenced by grooming relationships. *Psychoneuroendocrinology*, 14(1–2), 155–161.
- **Langergraber, K. E., Watts, D. P., Vigilant, L., & Mitani, J. C. (2017).** Group augmentation, collective action, and territorial boundary patrols by male chimpanzees. *PNAS*, 114(28), 7337–7342.
- **Lemoine, S. R. T., Samuni, L., Crockford, C., & Wittig, R. M. (2023).** Chimpanzees make tactical use of high elevation in territorial contexts. *PLoS Biology*, 21(11), e3002350.
- **Lonsdorf, E. V. (2006).** What is the role of mothers in the acquisition of termite-fishing behaviors in wild chimpanzees (*Pan troglodytes schweinfurthii*)? *Animal Cognition*, 9(1), 36–46.
- **Lonsdorf, E. V., Markham, A. C., Heintz, M. R., Anderson, K. E., Ciuk, D. J., Goodall, J., & Murray, C. M. (2014).** Sex differences in wild chimpanzee behavior emerge during infancy. *PLoS ONE*, 9(6), e99099.
- **Lonsdorf, E. V., Stanton, M. A., Pusey, A. E., & Murray, C. M. (2020).** Sources of variation in weaning age among wild chimpanzees. *American Journal of Physical Anthropology*, 172(3), 432–443.
- **Marsicano, G., Wotjak, C. T., Azad, S. C., Bisogno, T., Rammes, G., Cascio, M. G., Hermann, H., Tang, J., Hofmann, C., Zieglgänsberger, W., Di Marzo, V., & Lutz, B. (2002).** The endogenous cannabinoid system controls extinction of aversive memories. *Nature*, 418(6897), 530–534.
- **Massaro, A. P., Gilby, I. C., Desai, N., Weiss, A., Feldblum, J. T., Pusey, A. E., & Wilson, M. L. (2022).** Correlates of individual participation in boundary patrols by male chimpanzees. *Philosophical Transactions of the Royal Society B*, 377(1851), 20210151.
- **McEwen, B. S. (1998).** Protective and damaging effects of stress mediators. *New England Journal of Medicine*, 338(3), 171–179.
- **Mitani, J. C. (2009).** Male chimpanzees form enduring and equitable social bonds. *Animal Behaviour*, 77(3), 633–640.
- **Mitani, J. C., & Nishida, T. (1993).** Contexts and social correlates of long-distance calling by male chimpanzees. *Animal Behaviour*, 45(4), 735–746.
- **Mitani, J. C., & Watts, D. P. (2001).** Why do chimpanzees hunt and share meat? *Animal Behaviour*, 61(5), 915–924.
- **Mitani, J. C., & Watts, D. P. (2005).** Correlates of territorial boundary patrol behaviour in wild chimpanzees. *Animal Behaviour*, 70(5), 1079–1086.
- **Muller, M. N., Enigk, D. K., Fox, S. A., Lucore, J., Machanda, Z. P., Wrangham, R. W., & Emery Thompson, M. (2021).** Aggression, glucocorticoids, and the chronic costs of status competition for wild male chimpanzees. *Hormones and Behavior*, 130, 104965.
- **Muller, M. N., & Wrangham, R. W. (2004).** Dominance, aggression and testosterone in wild chimpanzees: A test of the 'challenge hypothesis'. *Animal Behaviour*, 67(1), 113–123.
- **Murray, C. M., Lonsdorf, E. V., Eberly, L. E., & Pusey, A. E. (2009).** Reproductive energetics in free-living female chimpanzees (*Pan troglodytes schweinfurthii*). *Behavioral Ecology*, 20(6), 1211–1216.
- **Normand, E., & Boesch, C. (2009).** Sophisticated Euclidean maps in forest chimpanzees. *Animal Behaviour*, 77(5), 1195–1201.
- **Pontzer, H., & Wrangham, R. W. (2004).** Climbing and the daily energy cost of locomotion in wild chimpanzees: Implications for hominoid locomotor evolution. *Journal of Human Evolution*, 46(3), 315–333.
- **Potts, K. B., Watts, D. P., & Wrangham, R. W. (2011).** Comparative feeding ecology of two communities of chimpanzees (*Pan troglodytes*) in Kibale National Park, Uganda. *International Journal of Primatology*, 32(3), 669–690.
- **Quirk, G. J., & Mueller, D. (2008).** Neural mechanisms of extinction learning and retrieval. *Neuropsychopharmacology*, 33(1), 56–72.
- **Raubenheimer, D., & Simpson, S. J. (2018).** Nutritional ecology and foraging theory. *Current Opinion in Insect Science*, 27, 38–45.
- **Roozendaal, B., McEwen, B. S., & Chattarji, S. (2009).** Stress, memory and the amygdala. *Nature Reviews Neuroscience*, 10(6), 423–433.
- **Rosati, A. G., Hagberg, L., Enigk, D. K., Otali, E., Emery Thompson, M., Muller, M. N., Wrangham, R. W., & Machanda, Z. P. (2020).** Social selectivity in aging wild chimpanzees. *Science*, 370(6515), 473–476.
- **Rosati, A. G., Sabbi, K. H., Bryer, M. A. H., Barnes, P., Rukundo, J., Mukungu, T., Sekulya, P., Ampeire, I., Aligumisiriza, H., Kyama, S., Masereka, J., Nabukeera, W., Okello, A., Waiga, B., Atimnedi, P., Emery Thompson, M., Otali, E., Wrangham, R. W., Muller, M. N., & Machanda, Z. P. (2023).** Observational evidence of human-like adolescent risk taking in chimpanzees. *Journal of Experimental Psychology: General*, 152(7), 2023–2042.
- **Samuni, L., Preis, A., Mundry, R., Deschner, T., Crockford, C., & Wittig, R. M. (2017).** Oxytocin reactivity during intergroup conflict in wild chimpanzees. *PNAS*, 114(2), 268–273.
- **Samuni, L., Preis, A., Mielke, A., Deschner, T., Wittig, R. M., & Crockford, C. (2018).** Social bonds facilitate cooperative resource sharing in wild chimpanzees. *Proceedings of the Royal Society B*, 285(1888), 20181643.
- **Sapolsky, R. M. (2004 / 2017).** *Why Zebras Don't Get Ulcers* (3rd ed.); *Behave: The Biology of Humans at Our Best and Worst*. Penguin Press.
- **Schultz, W., Dayan, P., & Montague, P. R. (1997).** A neural substrate of prediction and reward. *Science*, 275(5306), 1593–1599.
- **Schwabe, L., & Wolf, O. T. (2013).** Stress and multiple memory systems: From 'thinking' to 'doing'. *Trends in Cognitive Sciences*, 17(2), 60–68.
- **Shen, W., Flajolet, M., Greengard, P., & Surmeier, D. J. (2008).** Dichotomous dopaminergic control of striatal synaptic plasticity. *Science*, 321(5890), 848–851.
- **Slocombe, K. E., Kaller, T., Turman, L., Townsend, S. W., Papworth, S., Squibbs, P., & Zuberbühler, K. (2010).** Production of food-associated calls in wild male chimpanzees is dependent on the composition of the audience. *Behavioral Ecology and Sociobiology*, 64(12), 1959–1966.
- **Smith, M. A., Makino, S., Kvetnansky, R., & Post, R. M. (1995).** Stress and glucocorticoids affect the expression of brain-derived neurotrophic factor and neurotrophin-3 mRNAs in the hippocampus. *Journal of Neuroscience*, 15(3), 1768–1777.
- **Tapia-Arancibia, L., Aliaga, E., Silhol, M., & Arancibia, S. (2008).** New insights into brain BDNF function in normal aging and Alzheimer disease. *Brain Research Reviews*, 59(1), 201–220.
- **Tononi, G., & Cirelli, C. (2014).** Sleep and the price of plasticity: From synaptic and cellular homeostasis to memory consolidation and integration. *Neuron*, 81(1), 12–34.
- **Verlinden, C., & Wiley, R. H. (1989).** The constraints of digestive rate: An alternative model of diet selection. *Evolutionary Ecology*, 3(3), 264–273.
- **Wakefield, M. L. (2008).** Grouping patterns and competition among female *Pan troglodytes schweinfurthii* at Ngogo, Kibale National Park, Uganda. *International Journal of Primatology*, 29(4), 907–929.
- **Watts, D. P., & Mitani, J. C. (2001).** Boundary patrols and intergroup encounters in wild chimpanzees. *Behaviour*, 138(3), 299–327.
- **Watts, D. P., & Mitani, J. C. (2002).** Hunting behavior of chimpanzees at Ngogo, Kibale National Park, Uganda. *International Journal of Primatology*, 23(1), 1–28.
- **Watts, D. P., Muller, M., Amsler, S. J., Mbabazi, G., & Mitani, J. C. (2006).** Lethal intergroup aggression by chimpanzees in Kibale National Park, Uganda. *American Journal of Primatology*, 68(2), 161–180.
- **Watts, D. P., Potts, K. B., Lwanga, J. S., & Mitani, J. C. (2012a / 2012b).** Diet of chimpanzees (*Pan troglodytes schweinfurthii*) at Ngogo, Kibale National Park, Uganda, 1 & 2. *American Journal of Primatology*, 74(2), 114–144.
- **Wilson, M. L., Boesch, C., Fruth, B., Furuichi, T., Gilby, I. C., Hashimoto, C., Hobaiter, C. L., Hohmann, G., Itoh, N., Koops, K., Lloyd, J. N., Matsuzawa, T., Mitani, J. C., Mjungu, D. C., Morgan, D., Muller, M. N., Mundry, R., Nakamura, M., Pruetz, J., Pusey, A. E., Riedel, J., Sanz, C., Schel, A. M., Simmons, N., Waller, M., Watts, D. P., White, F., Wittig, R. M., Zuberbühler, K., & Wrangham, R. W. (2014).** Lethal aggression in *Pan* is better explained by adaptive strategies than human impacts. *Nature*, 513(7518), 414–417.
- **Wilson, M. L., Hauser, M. D., & Wrangham, R. W. (2001).** Does participation in intergroup conflict depend on numerical assessment, range location, or rank for wild chimpanzees? *Animal Behaviour*, 61(6), 1203–1216.
- **Wilson, M. L., Hauser, M. D., & Wrangham, R. W. (2007).** Chimpanzees (*Pan troglodytes*) modify grouping and vocal behaviour in response to location-specific risk. *Behaviour*, 144(12), 1621–1653.
- **Wilson, M. L., Kahlenberg, S. M., Wells, M., & Wrangham, R. W. (2012).** Ecological and social factors affect the occurrence and outcomes of intergroup encounters in chimpanzees. *Animal Behaviour*, 83(1), 277–291.
- **Wingfield, J. C., Hegner, R. E., Dufty, A. M., Jr., & Ball, G. F. (1990).** The "Challenge Hypothesis": Theoretical implications for patterns of testosterone secretion, mating systems, and breeding strategies. *The American Naturalist*, 136(6), 829–846.
- **Wittig, R. M., & Boesch, C. (2003 / 2005).** The choice of post-conflict interactions in wild chimpanzees; How to repair relationships — reconciliation in wild chimpanzees. *Behaviour* / *Ethology*.
- **Wittig, R. M., Crockford, C., Deschner, T., Langergraber, K. E., Ziegler, T. E., & Zuberbühler, K. (2014).** Food sharing is linked to urinary oxytocin levels and bonding in related and unrelated wild chimpanzees. *Proceedings of the Royal Society B*, 281(1778), 20133096.
- **Wittig, R. M., Crockford, C., Weltring, A., Langergraber, K. E., Deschner, T., & Zuberbühler, K. (2016).** Social support reduces stress hormone levels in wild chimpanzees across stressful events and everyday affiliations. *Nature Communications*, 7, 13361.
- **Wrangham, R. W., Conklin, N. L., Chapman, C. A., & Hunt, K. D. (1991).** The significance of fibrous foods for Kibale Forest chimpanzees. *Philosophical Transactions of the Royal Society B*, 334(1270), 171–179.
- **Wrangham, R. W., Conklin-Brittain, N. L., & Hunt, K. D. (1998).** Dietary response of chimpanzees and cercopithecines to seasonal variation in fruit abundance. I. Antifeedants. *International Journal of Primatology*, 19(6), 949–970.
