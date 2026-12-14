# ChimpBench v11: Neurosymbolic Biological Signaling Emulator & Hierarchical LadybugDB Memory/Analogy Graph

**Document ID:** `04-neurosymbolic-bio-graph-spec.md` (Revision 2 — Post-Scientific-Audit Single-Source-of-Truth Release)  
**Companion Machine-Readable Spec:** [`bio_constellation_graph.json`](./bio_constellation_graph.json) (`50` nodes across `7` categories, `159` directed signed/conditional edges with `evidence_tier`, `24` executable `gate_definitions`, `9` `update_rule_kinds`, `8` `derived_readouts`, `7` ecological scenarios, `5` primate lifespan stages, `4` LadybugDB memory tiers)  
**Executable Verification Suite:** [`verify_constellation.py`](./verify_constellation.py) (loads all nodes, edges, `gate_definitions`, `update_rule_kinds`, and `derived_readouts` parameters directly from `bio_constellation_graph.json` to reproduce every eigenvalue, scenario table, transient pulse, chronic recovery, perturbation test, SHY retention check, and SME analogy test)  
**Upstream Literature Pillars:** [`01-metabolic-circadian.md`](./01-metabolic-circadian.md), [`02-stress-social-sapolsky.md`](./02-stress-social-sapolsky.md), [`03-plasticity-memory-lifespan.md`](./03-plasticity-memory-lifespan.md), [`05-scientific-review-opus.md`](./05-scientific-review-opus.md)  
**Grounded Codebase Interfaces:** [`src/rl/reward.ts`](../../../src/rl/reward.ts), [`src/rl/bio-meta.ts`](../../../src/rl/bio-meta.ts), [`src/types.ts`](../../../src/types.ts), [`training/v2/ladybug_memory.py`](../../../training/v2/ladybug_memory.py), [`docs/V9-V10-AUTORESEARCH-RESULTS.md`](../../V9-V10-AUTORESEARCH-RESULTS.md)

---

## Executive Summary & Architectural Invariants

ChimpBench v9 and v10 demonstrated that pairing `d1-Omni-2B` with a score-blind embedded LadybugDB world model (`Place`, `Peer`, `Episode`, `PolicyRule`), overnight sleep consolidation, wild fat-reserve/gut-ceiling homeostatic signals, and selective threat-gated fusion dramatically improved survival and dev/live-threat performance (`-0.1161` Dev Tier-1, `68.4%` snake safety, `100%` small-party retreat, `92.3%` large-party confrontation, `0` deaths).

Four biological and architectural bottlenecks remain in v10:
1. **Static Scalar Plasticity & Missing Near-Miss Avoidance:** `ladybug_memory.py` uses fixed scalar learning rates (`lr_pos = 0.22`, `lr_neg = 0.42`) and a single signed `PolicyRule.weight` driven solely by homeostatic drive deltas (`dDrive`). A zero-injury viper near-miss yields $\delta_t \approx 0$ without an explicit Pavlovian threat signal, and obsolete threat traces lack prefrontal/endocannabinoid extinction vs. stress-induced renewal.
2. **Entity-Bound Memory Without True Structural Analogy:** Knowledge about specific trees, corridors, or rivals does not generalize across relational roles (e.g., inferring coalition-retaliation risk toward an unfamiliar ally of a dominant rival) without direct trial-and-error.
3. **Binary Arbitration & Merged Memory Systems:** `mode="threat_fusion"` toggles abruptly between $\lambda = 0$ and $\lambda_{\text{threat}}$, and v10 does not model the stress-induced shift from reflective `dlPFC`/`hippocampus` relational planning to reflexive `amygdala`/`dorsal_striatum` habit execution (Arnsten, 2009; Schwabe & Wolf, 2013).
4. **Uniform Lifespan Physiology:** Juveniles, adolescents, prime adults, lactating mothers, and elders currently share identical plasticity ceilings, metabolic/carrying burdens, diurnal glucocorticoid profiles, and social-selectivity dynamics.

**ChimpBench v11** addresses all four gaps via a **4-Layer Coupled Biological Signaling Emulator & Hierarchical LadybugDB Memory/Analogy Graph**, governed by four strict invariants:

- **Invariant 1 — Strict Score-Blindness & Zero Held-Out Leakage:** Every L1 sensor, L2 signal, L3 circuit/drive, and L4 memory plasticity rule reads strictly conserved body states, physiological drive deltas (`bioDelta`), environmental percepts, and entity IDs from `BioDecisionMeta` (`src/rl/bio-meta.ts`) and `BodyPercept` (`src/types.ts`). No component EVER reads `candidate.score`, `candidate.reason`, or held-out evaluation targets; no behavioral range multipliers are hard-coded; and `src/sim/` remains untouched (`protocolHashMatch = true`).
- **Invariant 2 — Anti-Reductionist Neurobiological Fidelity & Transparent Evidence Tiers:**
  - **Dopamine $\neq$ Pleasure:** Explicitly separates tonic incentive salience **`da_tonic`** ("wanting") from instantaneous phasic Reward Prediction Error **`da_phasic`** ($\delta_t \in [-1, 1]$) gating striatal D1-Go / D2-NoGo plasticity; consummatory hedonic **"liking"** is carried by **$\beta$-endorphin ($\mu$-opioid)** and endocannabinoids (Schultz et al., 1997; Berridge & Robinson, 1998; Frank, 2005; Shen et al., 2008).
  - **Testosterone $\neq$ Blind Aggression:** Modeled via the **Challenge Hypothesis** (Muller & Wrangham, 2004; Wingfield et al., 1990) with saturated Winner/Loser shifts and cortisol HPG suppression (`-0.42`), while transparently flagging that human Dual-Hormone behavioral moderation shows a small meta-analytic effect ($r \approx -0.06$; Dekkers et al., 2019) and prosocial bargaining effects derive from human studies (Eisenegger et al., 2010).
  - **Oxytocin $\neq$ Universal Love:** Wild chimpanzee field endocrinology demonstrates urinary OT surges during *both* bonded ally grooming (Crockford et al., 2013; Wittig et al., 2016) and intergroup border conflicts (Samuni et al., 2017). Out-group OT boosts **in-group cohesion/solidarity** and **suppresses within-group contest** (rather than promoting within-group dominance fighting), while human intranasal-OT literature carries Walum, Waldman & Young (2016) methodological caveats.
  - **Evidence Tiers & Modeling Assumptions:** Every node and edge in `bio_constellation_graph.json` carries an explicit `evidence_tier` (`primate_field` | `primate_lab` | `rodent_mechanistic` | `human` | `modeling_assumption`). **All numerical edge weights, biases, thresholds, and lifespan parameter magnitudes are calibrated modeling assumptions** preserving empirical directionality and dynamical stability—not directly measured biochemical constants.
- **Invariant 3 — Single Source of Truth:** Every dynamic node in `bio_constellation_graph.json` specifies an executable `update_rule` directly referencing the exact `weight` of every incoming edge in `edges`. Every number in this document is reproduced directly from `bio_constellation_graph.json` alone by [`verify_constellation.py`](./verify_constellation.py).
- **Invariant 4 — Bounded (Forward-Invariant) Dynamics & Linearized Local Stability:** All 50 node states remain forward-invariant in $[0, 1]$ via sub-stepped exponential-Euler integration (`dt_sub <= min(0.05 h, tau_min / 2) = 0.035 h`), with linearized $\max \text{Re}(\lambda(W)) = 0.6674 \le 0.85$ across all L2+L3+L4 and `0.6068` on the 5-node stress core, reversible 14-day chronic stress recovery (`5 d <= 30 d`), clean `0.25 h` viper transient recovery (`<= 3 h`), and verified `±0.1` perturbation recovery.

---

## 1. System-Thinking Architecture: Four Coupled Layers Across Sapolsky's Timescales

```mermaid
flowchart LR
    subgraph L1["Layer 1: Score-Blind Sensors (10 Nodes)"]
        S_MET["energy_reserves, gut_fill,<br/>plasma_osmolality, circadian_light,<br/>sleep_wake_load"]
        S_SOC["acute_threat_cue, social_bonding_cue,<br/>hierarchy_challenge_cue, novelty_rpe_cue,<br/>reproductive_care_cue"]
    end

    subgraph L2["Layer 2: Endocrine, State-Integrator & Neuromodulator Constellation (21 Nodes)"]
        H_MET["Metabolic & Circadian<br/>insulin, ghrelin, leptin, cck_glp1,<br/>avp_osmotic, melatonin, orexin, adenosine"]
        H_STR["Stress, Social & Status<br/>adrenaline_ne, cortisol_acute, allostatic_load [state_integrator],<br/>oxytocin, avp_social, beta_endorphin, testosterone, serotonin, prolactin"]
        H_PLA["Plasticity Gates<br/>dopamine (da_tonic + da_phasic),<br/>acetylcholine, endocannabinoid, bdnf"]
    end

    subgraph L3["Layer 3: Brain-Circuit Arbitration (8) & Emergent Drives (7)"]
        C_HOM["Homeostatic & Circadian Circuits<br/>arc_hypothalamus, sfo_ovlt_thirst,<br/>scn_clock (Process C), vlpo_sleep_switch"]
        C_ARB["Cognitive vs. Habit Arbitration<br/>dlpfc_vmpfc <-> amygdala_bla_cea<br/>hippocampus (maps + GR) vs. dorsal_striatum (habits)"]
        D_OUT["7 Emergent Drives<br/>Hunger, Thirst, Sleep/Nest, Fear,<br/>Affiliation/Cohesion, Status/Territorial, Exploration"]
    end

    subgraph L4["Layer 4: Hierarchical LadybugDB Memory & SME Analogy Graph (4 Tiers)"]
        M1["L4.1 Episode & BioStateSnapshot<br/>(STC Tag + P_hipp/P_amyg + Observational)"]
        M2["L4.2 Entity & REL_LINK Graph<br/>(Place, Peer + Typed Binary Relations)"]
        M3["L4.3 Typed Relational Schema & SME<br/>(SchemaRole, SchemaRel, 1-to-1 Alignment)"]
        M4["L4.4 PolicyRule Priors<br/>(w_go, w_nogo, w_ext + Non-Erasing SHY)"]
    end

    L1 --> L2
    H_MET <--> H_STR
    H_STR <--> H_PLA
    H_MET <--> H_PLA
    L2 --> C_HOM
    L2 --> C_ARB
    C_HOM --> D_OUT
    C_ARB --> D_OUT
    C_ARB -->|"High-ACh Encoding + BLA P_amyg"| M1
    M1 -->|"Direct/Obs + Reconsolidation"| M2
    M2 -->|"SWS Replay (Low ACh)"| M3
    M3 -->|"Role-Consistent SME Transfer"| M2
    C_ARB -->|"G_str + delta_aversive"| M4
    M2 --> M4
    M3 -->|"SCHEMA_RULE"| M4
    C_HOM -.->|"Overnight SWS/REM/SHY + Glymphatic Reset"| M3
    M4 -.->|"Continuous Bio-Gated Fusion psi_graph"| D_OUT
```

### 1.1 Sapolsky's Multi-Timescale Decision Fusion Ladder

Following Sapolsky (*Behave*, 2017; *Why Zebras Don't Get Ulcers*, 2004), each decision at $t = 0$ integrates five timescales:

| Sapolsky Horizon | JSON Tag | Active Substrates | Role at Decision Instant $t = 0$ |
| :--- | :---: | :--- | :--- |
| **1 Second Before** | `1s` | `dlpfc_vmpfc`, `amygdala_bla_cea`, `hippocampus`, `dorsal_striatum`, `adrenaline_ne`, `da_phasic`, `sfo_ovlt_thirst` | Fast competition between reflective relational evaluation (`dlpfc_vmpfc` + `hippocampus`) and reflexive defensive/habitual execution (`amygdala_bla_cea` + `dorsal_striatum`); fast sensory resets (fruit sighting AgRP dip, drinking quench). |
| **Minutes Before** | `mins` | `insulin`, `cck_glp1`, `avp_osmotic`, `oxytocin`, `beta_endorphin`, `avp_social`, `orexin`, `acetylcholine`, `endocannabinoid` | Gut-ceiling meal termination, C-tactile grooming calm & analgesia, in-group CeL→CeM fear damping or out-group party cohesion, eCB extinction. |
| **Hours Before** | `hrs` | `scn_clock`, `ghrelin`, `melatonin`, `adenosine`, `cortisol_acute`, `testosterone`, `serotonin`, `vlpo_sleep_switch` | Process C diurnal wake/CAR & dusk anticipatory thirst, Process S sleep buildup, Challenge-Hypothesis androgen dynamics, overnight SWS/REM/SHY consolidation. |
| **Days to Weeks** | `days` | `leptin`, `allostatic_load`, `bdnf`, `prolactin`, `mem_schema_analogy` | Adipose reserve tracking, Type 1/2 chronic stress wear (and multi-day recovery once safe), hippocampal CA3 vs. BLA/striatal remodeling, maternal care, crystallized relational schemas. |
| **Lifespan** | `lifespan` | `juvenile`, `adolescent` (sex-specific), `prime_adult`, `lactating_mother`, `elder` | Juvenile peak BDNF/observational scaffolding, chimpanzee-specific adolescent risk vs. near-adult control & female dispersal, lactational draw/carry cost, elder flattened CAR & Rosati social selectivity. |

---

## 2. Layer 1: Score-Blind Interoceptive & Environmental Sensors (10 Nodes)

All 10 Layer 1 sensors map strictly onto score-blind fields in `src/rl/bio-meta.ts` and `src/types.ts` (`BodyPercept`, `Chimp`, `Environment`):

| Sensor Node ID | Evidence Tier | ChimpBench Source Fields | Physiological Role |
| :--- | :---: | :--- | :--- |
| `energy_reserves` | `primate_field` | `relReserve`, `energyDeficit`, `hunger`, `bioDelta.dEnergy`, `cropKcal` | Fast blood glucose counter-regulation (`insulin` vs. glucagon/catecholamines) + multi-day adipose reserves (Schwartz et al., 2000; Wrangham, 1977; Keramati & Gutkin, 2014). |
| `gut_fill` | `primate_lab` | `gutFill`, `BodyPercept.hindFill`, `eat_fruit` vs `eat_leaves` | Captures Wrangham's gut-ceiling bottleneck: bulky fibrous THV fallback leaves saturate `gut_fill` $\to$ `cck_glp1` before `energy_reserves` recover (Milton & Demment, 1988; Wrangham et al., 1991). |
| `plasma_osmolality` | `primate_field` | `waterDeficit`, `waterDeficitPct`, `thermalDebt`, `injury`, `bioDelta.dWater` | Hyperosmolality + evaporative heat + injury volume loss + lactational fluid turnover; lowered by drinking AND preformed fruit water (~70–85% wet mass; Bourque, 2008; Pontzer et al., 2021). |
| `circadian_light` | `rodent_mechanistic` | `Environment.daylight`, `hour`, `phase` (`dawn\|day\|dusk\|night`) | Retinal melanopsin ipRGC light entraining `scn_clock` and acutely suppressing pineal `melatonin` (Berson et al., 2002; Lewy et al., 1980). |
| `sleep_wake_load` | `rodent_mechanistic` | `sleepDebt`, `BodyPercept.sleepPressure` (`slp`), `1 - awakeH/14` | Cumulative waking duration & synaptic ATP turnover driving Process S `adenosine` accumulation (`+0.72`) and cleared by `vlpo_sleep_switch` (`-0.80`; Borbély, 1982; Porkka-Heiskanen et al., 1997). |
| `acute_threat_cue` | `primate_field` | `stimuli` (viper/predator/stranger), `injury`, `nearBorder`, `strangersSeen/Heard`, `vigilanceDebt` | Immediately drives SAM/LC-NE (`+0.85`), BLA (`+0.55`), acute cortisol (`+0.55`), `orexin` (`+0.22`), out-group `avp_social` (`+0.52`), out-group cohesive `oxytocin` (`+0.42`), and near-miss aversive learning. |
| `social_bonding_cue` | `primate_field` | `partySize`, `1 - loneliness`, `BodyPercept.affiliation`, `allies`, `groom`/`make_up`/`share_food` | C-tactile grooming touch, consolation/reconciliation, and everyday ally proximity driving `oxytocin`, `beta_endorphin`, `serotonin` (Raleigh et al., 1984), and safe-reunion `endocannabinoid`. |
| `hierarchy_challenge_cue` | `primate_field` | `dominanceTerm`, `recentAggression`, `lastConflict`, `rankOrder`, `isAlpha`, `swelling` | Encodes non-monotonic dominance stress (isolated subordinate AND taxed alpha vs. low beta; Sapolsky, 2005; Gesquiere et al., 2011) and Challenge-Hypothesis rank/mating contests (Muller & Wrangham, 2004). |
| `novelty_rpe_cue` | `primate_lab` | `bioDelta.dDrive - PolicyRule.ema_d_drive`, `Place.visits == 0`, reliability mismatch | Strictly score-blind drive-reduction surprise $\delta_t \in [-1, 1]$ and hippocampal CA1 novelty mismatch (Schultz et al., 1997; Lisman & Grace, 2005). |
| `reproductive_care_cue` | `primate_field` | `Chimp.lactating`, `action == nurse`, dependent infant proximity, `pregnancy` | Direct physiological input to pituitary `prolactin` (`+0.82`) and maternal `oxytocin` (`+0.12`; Rilling & Young, 2014; Bridges, 2015). |

---

## 3. Layer 2: The 21-Node Endocrine, State-Integrator & Neuromodulator Constellation

### 3.1 Canonical Signal Registry (Single Source of Truth with `bio_constellation_graph.json`)

Molecular plasma half-lives are separated from functional behavioral timescales ($\tau_{\text{eff}} = t_{1/2,\text{eff}} / \ln 2$) to prevent numerical stiffness while honoring biological timescale hierarchy. `allostatic_load` is explicitly categorized as `state_integrator` (a cumulative physiological construct, not a secreted hormone):

| Canonical ID | Category | Evidence Tier | Molecular $t_{1/2}$ / Functional $t_{1/2,\text{eff}}$ | Key Executable Couplings (Exact JSON Weights) | Core Citations |
| :--- | :--- | :---: | :--- | :--- | :--- |
| `insulin` | `hormone` | `primate_field` | `3–5 min` / `0.75 h` | `+0.68` `energy_reserves`, `+0.25` `cck_glp1`, `-0.32` `adrenaline_ne`; sensitivity $S_{\text{ins}} = \max(0.45, 1 - 0.40 A_{\text{ex}} - 0.15\text{Ad})$ (combined IR cap $\le 55\%$) | Schwartz et al. (2000); Rizza et al. (1982); Emery Thompson et al. (2009) |
| `ghrelin` | `hormone` | `rodent_mechanistic` | `10–30 min` / `1.50 h` | `-0.52` `energy_reserves`, `-0.45` `gut_fill`; drives `+0.55` `arc_hypothalamus`, `+0.35` `orexin`, `+0.28` `dopamine` | Kojima et al. (1999); Cummings et al. (2001); Abizaid et al. (2006) |
| `leptin` | `hormone` | `rodent_mechanistic` | `25–90 min` / `36.0 h` | `+0.80` `energy_reserves` minus lactational draw; drives `-0.42` `arc_hypothalamus`, `-0.30` `orexin`, `-0.24` `dopamine` | Zhang et al. (1994); Morton et al. (2006) |
| `cck_glp1` | `hormone` | `rodent_mechanistic` | `1–4 min` / `0.60 h` | `+0.85` `gut_fill`; drives `-0.55` `arc_hypothalamus` (gut-ceiling brake), `+0.25` `insulin` | Gibbs et al. (1973a,b); Drucker (2018); Milton & Demment (1988) |
| `avp_osmotic` | `hormone` | `rodent_mechanistic` | `10–20 min` / `0.75 h` | `+0.80` `plasma_osmolality` + lactational draw; drives `-0.45` `plasma_osmolality` (renal V2), `+0.30` `sfo_ovlt_thirst` (**hypovolemic Ang II volume pathway**, NOT ADH double-counting), `+0.18` `cortisol_acute` (severe $>0.35$) | Bourque (2008); Fitzsimons (1998) |
| `melatonin` | `hormone` | `primate_lab` | `30–60 min` / `0.75 h` | `-0.60` `circadian_light`, `-0.35` `scn_clock` (scaled by `melatonin_amp`); **NO `adrenaline_ne -→ melatonin` edge** (pineal SCG-NE is stimulatory at night; Reiter, 1991). Drives `+0.55` `vlpo_sleep_switch`, `-0.22` `scn_clock` | Lewy et al. (1980); Reiter (1991); Arendt (2005) |
| `cortisol_acute` | `hormone` | `primate_field` | `60–90 min` / `1.25 h` | `+0.55` `acute_threat_cue`, `+0.42` non-monotonic rank, `+0.35` energy deficit (`<0.55`), `+0.30` `amygdala_bla_cea`, `+0.22` `scn_clock` (**dawn CAR**), `+0.20` `adenosine`, `+0.18` severe `avp_osmotic`, `+0.12` excess `allostatic_load`; braked by **`-0.35` GR self-loop**, **`-0.28` `hippocampus`**, **`-0.22` `dlpfc_vmpfc`**, `-0.26` in-group `oxytocin`, `-0.22` `beta_endorphin`, `-0.18` `endocannabinoid`/`prolactin`/`vlpo_sleep_switch` | Sapolsky et al. (2000); Jacobson & Sapolsky (1991); Diorio et al. (1993); Wittig et al. (2016); Emery Thompson et al. (2020) |
| `allostatic_load` | `state_integrator` | `primate_field` | `3–14 days` / `72.0 h` | `+0.55` excess `cortisol_acute > 0.38`; actively cleared by `-0.22` `vlpo_sleep_switch`, `-0.18` in-group `oxytocin`, `-0.12` `beta_endorphin`. Excess load drives `-0.45` `bdnf`, `-0.75` `hippocampus`, `+0.25` `dorsal_striatum`, `-0.22` `dlpfc_vmpfc`, `+0.22` `amygdala_bla_cea`, `-0.32` `serotonin`, `+0.12` `cortisol_acute` | McEwen (1998); McEwen & Wingfield (2003); Sapolsky et al. (1986); Smith et al. (1995) |
| `oxytocin` | `hormone` | `primate_field` | `20–60 min` / `0.65 h` | `+0.58` in-group `social_bonding_cue`, `+0.42` out-group `acute_threat_cue`, `+0.12` `reproductive_care_cue`, `+0.12` `prolactin` (leaving physiological headroom in calm lactating baseline). **In-group:** `-0.28` `amygdala_bla_cea`, `-0.26` `cortisol_acute`, `-0.18` `allostatic_load`, `+0.52` `affiliation_grooming_drive`. **Out-group:** `+0.52` in-group cohesion (`affiliation_grooming_drive`) & **`-0.25` within-group `status_competition_drive`** (caveat: Walum et al., 2016 on human intranasal OT) | Crockford et al. (2013); Wittig et al. (2016); Samuni et al. (2017); Huber et al. (2005); Walum et al. (2016) |
| `testosterone` | `hormone` | `primate_field` | `4–12 h` / `6.0 h` | `~0.38` Challenge/Win-Loss `(1-T)`, `-0.42` `cortisol_acute`; drives `~0.65` `status_competition_drive` (Dual-Hormone gate `(1 - 0.55 C)(1 - 0.30 A_ex)`; human meta-analytic caveat $r \approx -0.06$, Dekkers et al., 2019), `+0.40` `avp_social`, `~0.18` `dopamine` | Wingfield et al. (1990); Muller & Wrangham (2004); Oyegbile & Marler (2005); Dekkers et al. (2019) |
| `prolactin` | `hormone` | `rodent_mechanistic` | `Hours–days` / `12.0 h` | `+0.82` `reproductive_care_cue`; drives `+0.12` `oxytocin`, `+0.25` `fear_vigilance_drive`, `-0.32` `exploration_curiosity_drive`, `-0.18` non-threat `cortisol_acute` | Rilling & Young (2014); Bridges (2015); Murray et al. (2009) |
| `orexin` | `neuromodulator` | `rodent_mechanistic` | `s–min` / `0.50 h` | `+0.42` `scn_clock`, `+0.35` `ghrelin`, `+0.22` `acute_threat_cue`, `-0.30` `leptin`, `-0.40` `adenosine`; drives `+0.30` `adrenaline_ne`, `+0.22` `dopamine`/`acetylcholine`, `-0.45` `vlpo_sleep_switch` | Yamanaka et al. (2003); Saper et al. (2005); Sakurai (2007); Carter et al. (2012) |
| `adenosine` | `neuromodulator` | `rodent_mechanistic` | `<10 s` / `4.0 h` | `+0.72` `sleep_wake_load`, `-0.75` `vlpo_sleep_switch` (enzymatic/reuptake sleep clearance; LC-NE silence separately drives ~60% interstitial glymphatic waste clearance in mice, Xie et al., 2013); drives `+0.65` `vlpo_sleep_switch`, `-0.40` `orexin`, `-0.24` `dlpfc_vmpfc`, `+0.20` `cortisol_acute`, `+0.16` `amygdala_bla_cea`, `-0.18` `serotonin` | Borbély (1982); Porkka-Heiskanen et al. (1997); Huang et al. (2011); Xie et al. (2013); Krause et al. (2017) |
| `adrenaline_ne` | `neuromodulator` | `primate_lab` | `5–15 min` / `0.08 h` | `+0.85` `acute_threat_cue`, `+0.30` `orexin`, `-0.30` `vlpo_sleep_switch`, `-0.20` `beta_endorphin`; drives `~0.45` `dlpfc_vmpfc` (inverted-U peak `0.35`), `+0.52` `amygdala_bla_cea`, `+0.22` `dorsal_striatum`, `-0.45` `vlpo_sleep_switch`, `+0.40` `energy_reserves`, `-0.32` `insulin` | Aston-Jones & Cohen (2005); Arnsten (2009); McGaugh (2004); Saper et al. (2005) |
| `dopamine` | `neuromodulator` | `primate_lab` | `0.5–5 s` phasic / `0.50 h` tonic | Node tracks **`da_tonic`** (`+0.28` `ghrelin`, `+0.22` `orexin`/`novelty_rpe_cue`, `+0.18` `testosterone`, `-0.24` `leptin`, `-0.20` `insulin`); **`da_phasic` ($\delta_t \in [-1,1]$)** computed separately for striatal D1/D2 LTP/LTD | Schultz et al. (1997); Berridge & Robinson (1998); Frank (2005); Shen et al. (2008); Lisman & Grace (2005) |
| `serotonin` | `neuromodulator` | `primate_lab` | `1–6 h` / `3.0 h` | `+0.22` `social_bonding_cue` (Raleigh et al., 1984), `-0.32` excess `allostatic_load`, `-0.18` `adenosine`; drives `+0.28` `dlpfc_vmpfc`, `+0.20` `affiliation_grooming_drive` (Raleigh et al., 1991), `-0.26` `status_competition_drive` (Mehlman et al., 1994) | Raleigh et al. (1984, 1991); Mehlman et al. (1994) |
| `beta_endorphin` | `neuromodulator` | `primate_lab` | `30–60 min` / `0.75 h` | `+0.72` `social_bonding_cue`; drives `+0.44` `affiliation_grooming_drive` ("liking"), `-0.22` `cortisol_acute`, `-0.20` `adrenaline_ne`, `-0.12` `allostatic_load` | Keverne et al. (1989); Dunbar (2010); Fraser et al. (2008) |
| `avp_social` | `neuromodulator` | `rodent_mechanistic` | `30–90 min` / `1.0 h` | `+0.52` out-group `acute_threat_cue`, `+0.40` `testosterone`, `+0.20` `hierarchy_challenge_cue`; drives `+0.30` `amygdala_bla_cea` (CeM), `+0.42` `status_competition_drive` | Young & Wang (2004); Huber et al. (2005) |
| `acetylcholine` | `neuromodulator` | `rodent_mechanistic` | `s–min` / `0.25 h` | `+0.30` `circadian_light`, `+0.26` `novelty_rpe_cue`, `+0.22` `orexin`, `~-0.65` `vlpo_sleep_switch` (`0.10` SWS / `0.75` REM); drives `+0.40` `hippocampus` waking encoding | Hasselmo (2006); Diekelmann & Born (2010) |
| `endocannabinoid` | `neuromodulator` | `rodent_mechanistic` | `5–15 min` / `0.25 h` | `+0.52` safe re-exposure/reconciliation `social_bonding_cue`; drives `+0.25` `dorsal_striatum`, `+0.25` `mem_policy_rule` (`w_ext`), `+0.15` `bdnf`, `-0.18` `cortisol_acute` | Marsicano et al. (2002); Castillo et al. (2012); Quirk & Mueller (2008) |
| `bdnf` | `neuromodulator` | `rodent_mechanistic` | `12–48 h` / `24.0 h` | Stage `bdnf_ceiling` + `0.10` `novelty_rpe_cue` + `0.15` `endocannabinoid` `- 0.45` excess `allostatic_load` (no aging double-count); drives `+0.42` `hippocampus` & PRP pool | Park & Poo (2013); Tapia-Arancibia et al. (2008); Smith et al. (1995) |

---

### 3.2 Bounded (Forward-Invariant) Dynamics, Sub-Stepping & Linearized Local Stability Analysis

Every dynamic node $x_i \in [0, 1]$ integrates over ChimpBench step duration $\Delta t = \text{bioDelta.dtH}$ using **sub-stepped exponential-Euler integration**:
$$n_{\text{sub}} = \left\lceil \frac{\Delta t}{\Delta t_{\text{sub,max}}} \right\rceil, \qquad \Delta t_{\text{sub}} = \frac{\Delta t}{n_{\text{sub}}} \le \min\!\left(0.05\text{ h},\; \frac{\tau_{\min}}{2}\right) = 0.035\text{ h}$$
$$x_i(t + \Delta t_{\text{sub}}) = \text{clip}_{[0, 1]}\!\left(x_i(t) + \left(1 - e^{-\Delta t_{\text{sub}} / \tau_i}\right)\big(F_i(\mathbf{x}, \mathbf{u}, \text{stage}, \text{ctx}) - x_i(t)\big)\right)$$
where every target $F_i \in [0, 1]$ is computed strictly from the node's `update_rule` and incoming edge `weight` values in `bio_constellation_graph.json`.

- **Honest Stability Claim:** The convex exponential-Euler update establishes **bounded (forward-invariant) dynamics** on $[0, 1]^{50}$ (not an unconditional global Lyapunov proof across arbitrary nonlinearities). Sub-stepping at $\Delta t_{\text{sub}} \le 0.035\text{ h}$ eliminates period-2 coupled fixed-point oscillations on long `bioDelta.dtH` intervals.
- **Intended Bistable / Hysteretic Switches:** Two switches are *intentionally* high-gain/mutually inhibitory: (1) `vlpo_sleep_switch` (Saper wake↔sleep flip-flop, sigmoid $k = 5.5$) preventing half-asleep twilight states, and (2) `dlpfc_vmpfc ↔ amygdala_bla_cea` (Arnsten reflective↔reflexive seesaw) enabling rapid emergency takeover while cleanly recovering once acute stressors end.
- **Linearized Local Stability Audit (Directly from `bio_constellation_graph.json` Edges):**
  - All L2+L3 (`36` dynamic nodes): **`max Re(λ(W)) = 0.6674`** ($\le 0.85$ PASS)
  - All L2+L3+L4 (`40` dynamic nodes): **`max Re(λ(W)) = 0.6674`** ($\le 0.85$ PASS)
  - 5-Node Stress Core (`cortisol_acute`, `amygdala_bla_cea`, `dlpfc_vmpfc`, `allostatic_load`, `hippocampus`): **`max Re(λ(W)) = 0.6068`** ($\le 0.85$ PASS)
  - 4-Node Stress Core (`cortisol_acute`, `amygdala_bla_cea`, `dlpfc_vmpfc`, `allostatic_load`): **`max Re(λ(W)) = 0.5870`** ($\le 0.85$ PASS)

#### The 8 Structural Stability Guarantees (1-to-1 with `bio_constellation_graph.json`)

| # | Stability Guarantee | Exact Biological & Mathematical Mechanism |
| :---: | :--- | :--- |
| **1** | **Sub-Stepped Boundedness** | Sub-stepped exponential-Euler ($\Delta t_{\text{sub}} \le 0.035\text{ h} < \tau_{\min}/2$) keeps all 50 states in $[0, 1]$ without period-2 coupled oscillation. |
| **2** | **Glycemic Push-Pull Clamp** | `energy_reserves` $\xrightarrow{+0.68}$ `insulin` $\xrightarrow{-0.45}$ `energy_reserves` (combined IR capped $\le 55\%$: $\le 40\%$ allostatic + $\le 15\%$ adenosine, $S_{\text{ins}} \ge 0.45$) paired with low-glucose glucagon/catecholamine mobilization. |
| **3** | **Dual-Timescale Satiety Brake** | Fast `gut_fill` $\xrightarrow{+0.85}$ `cck_glp1` $\xrightarrow{-0.55}$ `arc_hypothalamus` + slow `energy_reserves` $\xrightarrow{+0.80}$ `leptin` $\xrightarrow{-0.42}$ `arc_hypothalamus` + Chen sensory ripe-fruit AgRP dip (`-0.16`). |
| **4** | **Anticipatory Thirst Quench** | Drinking injects immediate MnPO-GLP1R GABA quench ($\tau = 0.25\text{ h}$) onto `sfo_ovlt_thirst` before `15–30 min` gut absorption, preventing polydipsia oscillation. |
| **5** | **Triple-Tier HPA & Allostatic Recovery** | Pituitary/PVN GR self-edge (`-0.35`, eroded $\le 45\%$) + `hippocampus` GR brake (`-0.28`; Jacobson & Sapolsky, 1991) + `dlpfc_vmpfc` restraint (`-0.22`; Diorio et al., 1993) + `vlpo_sleep_switch` (`-0.22`) and ally OT/opioid (`-0.18`/`-0.12`) recovery brakes on `allostatic_load`. |
| **6** | **Bounded Stress–Sleep Coupling** | `cortisol_acute` $\xrightarrow{-0.22}$ `vlpo_sleep_switch` is strictly weaker than combined `adenosine` (`+0.65`) + `melatonin` (`+0.55`), preventing chronic insomnia lock-in. |
| **7** | **Saturated Winner Effect & Cortisol Brake** | Post-victory T gain scales by $(1 - T)$, HPG is inhibited by `cortisol_acute` (`-0.42`), and status drive uses modest Dual-Hormone moderation $(1 - 0.55\,C)(1 - 0.30\,A_{\text{ex}})$. |
| **8** | **Non-Erasing SHY & LTP Ceilings** | Soft ceilings $(1 - w/2)$ bound $w_{\text{go}}, w_{\text{nogo}} \in [0, 2]$; nightly SHY applies $\rho = 0.90$ to net waking increments with high-capture/hazard floor $\ge 0.60\,w_{\text{peak}}$ (`86.0%` viper retention after 30 nights). |

---

### 3.3 Exact Verified Output Table (Reproduced Strictly from JSON by `verify_constellation.py`)

*Note: All 50 node states lie strictly in $[0, 1]$; `DA_pha` ($\delta_t \in [-1, 1]$), `G_hipp` ($\in [0, 1]$), `G_str` ($\in [0, 1.15]$), and `G_amyg` ($\in [0, 1.25]$) are derived plasticity error/gain readouts. Scenario 2 is executed as a realistic **0.25 h acute viper pulse** from calm morning baseline followed by 3.0 h recovery (not a 24 h clamped steady state). Scenario 7 is executed as **14 days (336 h) of chronic subordination** followed by diurnal safe-ally recovery.*

| Scenario | Stage | `NE` | `Cort` | `A_load` | `OT` | `T` | `DA_ton` | `DA_pha` | `BDNF` | `PFC` | `AMYG` | `Hipp` | `Str` | `VLPO` | `G_hipp` | `G_str` | `G_amyg` |
| :--- | :--- | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: |
| **1. Baseline Calm Foraging** | `prime_adult` | `0.15` | `0.21` | `0.19` | `0.56` | `0.34` | `0.52` | `+0.08` | `0.77` | **`0.69`** | `0.05` | **`0.94`** | `0.43` | `0.11` | `0.37` | `0.64` | `0.34` |
| **2a. Acute Viper (`0.25 h` peak)** | `prime_adult` | **`0.85`** | `0.26` | `0.20` | `0.55` | `0.36` | `0.56` | `+0.00` | `0.77` | `0.43` | **`0.86`** | `0.94` | **`0.56`** | `0.07` | `0.56` | `0.70` | **`0.69`** |
| **2b. Acute Viper (`+3.0 h` recov)** | `prime_adult` | `0.17` | `0.14` | `0.20` | `0.56` | `0.35` | `0.53` | `+0.08` | `0.77` | **`0.72`** | `0.05` | `0.94` | `0.42` | `0.08` | `0.37` | `0.63` | `0.34` |
| **3. Ripe Fruit Windfall & Sharing** | `prime_adult` | `0.04` | `0.10` | `0.13` | **`0.71`** | `0.38` | `0.40` | **`+0.85`** | **`0.84`** | **`0.68`** | `0.05` | `0.95` | `0.32` | `0.16` | `0.36` | `0.58` | `0.27` |
| **4. Dehydrated Midday Heat** | `lactating_mother` | `0.38` | `0.36` | `0.21` | **`0.79`** | `0.04` | `0.54` | `-0.30` | `0.75` | `0.57` | `0.29` | `0.95` | `0.62` | `0.04` | `0.52` | `0.74` | `0.46` |
| **5. Dominance Loss & Reconciliation** | `prime_adult` | `0.38` | `0.45` | `0.20` | **`0.68`** | **`0.04`** | `0.48` | **`-0.55`** | `0.84` | `0.54` | `0.43` | `0.95` | `0.77` | `0.08` | **`0.57`** | `0.81` | `0.48` |
| **6. Dusk Nesting & Sleep Replay** | `prime_adult` | **`0.04`** | **`0.10`** | `0.05` | `0.55` | `0.37` | `0.31` | `+0.00` | `0.76` | `0.70` | `0.05` | `0.66` | `0.26` | **`0.98`** | `0.05` | `0.56` | `0.27` |
| **7. Chronic Subordination (`14 d`)** | `prime_adult` | `0.55` | **`1.00`** | **`0.63`** | `0.26` | **`0.04`** | `0.56` | `-0.35` | **`0.56`** | **`0.10`** | **`0.95`** | **`0.60`** | **`0.98`** | `0.04` | **`0.21`** | **`0.99`** | **`0.81`** |

#### Additional Dynamic Stress-Test Results (`verify_constellation.py`)
- **Test (i) — 14-Day Chronic Subordination + Recovery:** After 14 days of unbuffered isolation/subordination (`A_load = 0.63`, `Cort = 1.00`, `PFC = 0.10 < AMYG = 0.95`, `Hipp = 0.60 < Str = 0.98`), removing the stressor under safe diurnal sleep/ally cycles restores `A_load = 0.29 < 0.30` and `Cort = 0.19` (calm baseline `0.21`) in **5 days ($\le 30\text{ d}$ PASS)**—mirroring Sapolsky's wild baboons normalizing after hierarchy turnover.
- **Test (ii) — 0.25 h Viper Transient + Near-Miss Avoidance:** At peak, `NE = 0.85`, `AMYG = 0.86 > PFC = 0.43`, and despite zero injury (`DA_pha = 0.00`), score-blind `delta_aversive = 0.54` drives immediate NoGo avoidance; within `3.0 h` post-clearance, `dNE = 0.007`, `dCort = 0.033`, and `PFC = 0.72 > AMYG = 0.05` (**PASS**).
- **Test (iii) — `±0.1` Perturbation Recovery:** Across all 6 steady-state scenarios (`+0.1` and `-0.1` perturbations on all 40 dynamic nodes), worst residual decays to **`0.00952 < 0.015`** (**PASS**).
- **Test (iv) — 30-Night SHY Retention:** Single viper-corridor memory retains **`86.0%`** (`>= 50%` PASS) after 30 unvisited nights, while low-capture noise decays to `0.139` (`< 0.15` pruned).
- **Test (v) — SME Relational Analogy:** `coalition_proxy_hazard` matches `rival C's ally D` with score **`1.00`** vs. attribute-identical `neutral E` at **`0.40`** (`< 0.70` PASS).

---

## 4. Layer 3: Separated Brain Circuits & Emergent Behavioral Drives

### 4.1 Key Circuit Architecture Upgrades
1. **Separated Circadian Pacemaker (`scn_clock`) vs. Sleep Switch (`vlpo_sleep_switch`):** `scn_clock` runs an endogenous 24 h Process C cosine entrained by `circadian_light` (Edgar, Dement & Fuller, 1993), independently driving dawn cortisol CAR (`+0.22`, flattened in elders; Emery Thompson et al., 2020), dusk OVLT anticipatory thirst (`+0.22`, 17:00–19:30; Gizowski et al., 2016), daytime `orexin` (`+0.42`), nocturnal `melatonin` gating (`-0.35`), and daytime `vlpo_sleep_switch` inhibition (`-0.55`).
2. **Separated `hippocampus` vs. `dorsal_striatum` (Schwabe & Wolf, 2013):**
   - **`hippocampus`** encodes episodic/relational maps under waking `acetylcholine` + `bdnf` + Yerkes–Dodson inverted-U acute arousal ($u^* = \sqrt{N\cdot C} = 0.45$), is **impaired** by chronic excess `allostatic_load` (`-0.75`), and provides the classic **hippocampal GR brake** onto `cortisol_acute` (`-0.28`; Jacobson & Sapolsky, 1991).
   - **`dorsal_striatum`** executes D1/D2 stimulus-response habits and is **enhanced** by acute cortisol (`+0.28`), `adrenaline_ne` (`+0.22`), BLA (`+0.28`), and chronic excess `allostatic_load` (`+0.25`)—reproducing the hallmark stress-induced shift from cognitive planning ("thinking") to cached habit ("doing") (`Hipp = 0.60 < Str = 0.98` in Scenario 7!).
3. **Why dlPFC Peaks Calmer ($N^* = 0.35$) Than Hippocampal Tagging ($u^* = 0.45$):** Prefrontal layer III working memory is exquisitely sensitive to HCN-channel opening under catecholamines (Arnsten, 2009), whereas moderate BLA $\beta$-adrenergic + glucocorticoid arousal peaks hippocampal memory stabilization slightly higher (Diamond et al., 2007; Roozendaal et al., 2009).

### 4.2 Mapping the 7 Emergent Drives to ChimpBench Action `Kind`s

| Emergent Drive (L3b) | Primary Circuit & Endocrine Drivers | ChimpBench Candidate `Kind`s (`src/decide/facts.ts`) |
| :--- | :--- | :--- |
| `hunger_foraging_drive` | `arc_hypothalamus` (`AgRP - POMC` + stress-recovery GC/NPY), `da_tonic` ("wanting"), `-0.18` `amygdala_bla_cea` | `go_to_food`, `eat_fruit` vs `eat_leaves` |
| `thirst_hydration_drive` | `sfo_ovlt_thirst` (`plasma_osmolality`, hypovolemic RAAS Ang II, dusk SCN AVP; MnPO drink quench) | `drink`, high-moisture ripe-fruit `go_to_food` |
| `sleep_nesting_drive` | `vlpo_sleep_switch` (`adenosine` + `melatonin` vs `scn_clock` + `orexin` + `adrenaline_ne`) | `nest` (arboreal dusk construction & overnight sleep) |
| `fear_vigilance_drive` | `amygdala_bla_cea` (`+0.78`), stress-enhanced `dorsal_striatum` (`+0.20`), maternal `prolactin` (`+0.25`) | `escape`, `alarm`, `avoid_strangers` (small party), `keep_with_party` |
| `affiliation_grooming_drive` | `oxytocin` (`+0.52`: **both** calm ally bonding AND out-group intergroup cohesion; Samuni et al., 2017), `beta_endorphin` (`+0.44`), `serotonin` (`+0.20`) | `groom`, `make_up`, `share_food`, `keep_with_party`, cohesive ally backup |
| `status_competition_drive` | Dual-Hormone `testosterone` (`~0.65`), territorial `avp_social` (`+0.42`); **inhibited by out-group `oxytocin` (`-0.25` suppressing within-group contest)** & `serotonin` (`-0.26`) | `confront_strangers` (large party $\ge 3\text{M}$ + cohesion), `contest`, `back_ally_or_defend`, `greet_or_appease` |
| `exploration_curiosity_drive` | `da_tonic` (`+0.46`), `orexin` (`+0.26`), `dlpfc_vmpfc` (`+0.20`); braked by `fear` (`-0.38`), `prolactin` (`-0.32`), and infant-carry locomotor cost (`carry_locomotor_cost_mult`) | `travel` to unvisited crowns, female adolescent `emigrate`, opportunistic foraging |

---

## 5. Layer 4: Upgraded Hierarchical LadybugDB Memory & Relational SME Analogy Graph

### 5.1 Score-Blind Neuromodulator-Gated Plasticity Rules

1. **Dichotomous Striatal D1/D2 Plasticity + Score-Blind Near-Miss Aversive Signal (Frank, 2005; Shen et al., 2008; Schwabe & Wolf, 2013):**
   $$\delta_t = \text{clip}_{[-1, 1]}\!\Big(k_{\text{rpe}} \cdot \big(\text{bioDelta.dDrive} - \text{PolicyRule.ema\_d\_drive}\big)\Big)$$
   $$\delta_{\text{aversive}} = \max\!\Big(-\delta_t,\; 0.85 \cdot \text{acute\_threat\_cue} \cdot G_{\text{amyg}}(t)\Big)$$
   Because $\delta_{\text{aversive}}$ responds directly to perceived threat cues gated by BLA arousal, a **zero-injury viper near-miss** ($\Delta D_t \approx 0, \delta_t \approx 0$) still produces strong Pavlovian/BLA avoidance learning (`delta_aversive = 0.54` in Test ii!).
   - **Positive RPE ($\delta_t > 0$ — Striatal `G_str`-gated D1-Go LTP + D2-NoGo LTD):**
     $$\Delta w_{\text{go}} = +\eta_{\text{D1}} \cdot \text{gain}_{\text{D1}}(\text{stage}) \cdot G_{\text{str}}(t) \cdot \delta_t \cdot \left(1 - \frac{w_{\text{go}}}{2}\right), \qquad \Delta w_{\text{nogo}} = -\eta_{\text{D2-ltd}} \cdot \delta_t \cdot w_{\text{nogo}}$$
   - **Negative RPE or Threat Near-Miss ($\delta_{\text{aversive}} > 0$ — BLA/D2-NoGo LTP + D1-Go LTD):**
     $$\Delta w_{\text{nogo}} = +\eta_{\text{D2}} \cdot \text{gain}_{\text{D2}}(\text{stage}) \cdot G_{\text{amyg}}(t) \cdot \delta_{\text{aversive}} \cdot \left(1 - \frac{w_{\text{nogo}}}{2}\right), \qquad \Delta w_{\text{go}} = -\eta_{\text{D1-ltd}} \cdot (-\delta_t)_+ \cdot w_{\text{go}}$$
   where $G_{\text{str}}(t) = \text{clip}_{[0, 1.15]}(0.45 + 0.35\,x_{\text{str}} + 0.20\,C_t)$, $G_{\text{hipp}}(t) = \text{ACh}_t\cdot\text{BDNF}_t\cdot f_{\text{invU}}(\sqrt{N_t C_t})\cdot(1 - 0.50\,A_{\text{ex}})$, and $G_{\text{amyg}}(t) = \text{clip}_{[0, 1.25]}(0.25 + 0.75\,N_t(0.55 + 0.45\,C_t) + 0.30\,A_{\text{ex}})$.

2. **Dual-Channel Synaptic Tagging & Capture (STC — Frey & Morris, 1997; Redondo & Morris, 2011):**
   To avoid contradicting the hippocampal inverted-U, PRP generation splits into **hippocampal inverted-U PRPs** vs. **amygdalar threat PRPs**:
   $$P_{\text{hipp}}(t) = \text{BDNF}_t \cdot \text{clip}\!\big(0.55\,\delta_t^+ + 0.45\,\text{Novelty}_t\big) \cdot f_{\text{invU}}\!\big(\sqrt{N_t C_t}\big), \qquad P_{\text{amyg}}(t) = \text{clip}\!\big(0.75\,N_t(0.55 + 0.45\,C_t)\cdot\text{acute\_threat\_cue}\big)$$
   Tagged waking episodes within $|t - t_e| \le 2.5\text{ h}$ capture $\max(P_{\text{hipp}}, P_{\text{amyg}})$ scaled by $T_e(t_e) e^{-|t-t_e|/1.5\text{h}}$.

3. **Maternal & Ally Observational Social Learning Channel (Lonsdorf, 2006):**
   When a visible `Peer` $P$ completes a salient foraging or alarm action in view, the observer writes an observational `Episode` (`source = 'observational'`) weighted by `obs_gain(stage) * rel_trust(P)` (where `rel_trust = 1.0` for `motherId`, else `Peer.trust`, and `obs_gain` peaks at `0.75` in `juvenile` and declines to `0.15` in `elder`).

4. **Endocannabinoid + vmPFC Extinction & Stress-Induced Fear Renewal (Marsicano et al., 2002; Quirk & Mueller, 2008):**
   $$\Delta w_{\text{ext}} = +\eta_{\text{ext}} \cdot \text{eCB}_t \cdot w_{\text{pfc}}(t) \cdot (w_{\text{nogo}} - w_{\text{ext}})_+, \qquad w_{\text{eff}}(t) = w_{\text{go}} - \max\!\Big(0,\; w_{\text{nogo}} - w_{\text{pfc}}(t) \cdot w_{\text{ext}}\Big)$$

---

### 5.2 True Relational Analogy via Structure-Mapping Engine (SME) in LadybugDB

Unlike unary attribute cosine similarity ("mere-appearance matching"; Gentner, 1983), ChimpBench v11 represents every Tier-3 `Schema` as a **typed relational motif graph** $S = (\mathcal{R}_{\text{roles}}, \mathcal{E}_1, \mathcal{E}_2)$ consisting of typed role variables, order-1 binary relations $\mathcal{E}_1$, and order-2 higher-order causal relations $\mathcal{E}_2$ (Falkenhainer, Forbus & Gentner, 1989; Whittington et al., 2020).

Given an egocentric subgraph $G_{\text{obs}}$ of `REL_LINK` edges around a candidate entity $X$, SME searches for a **type-consistent, 1-to-1 injective role mapping** $M: \mathcal{R}_{\text{roles}} \to \text{Entities}$ maximizing Gentner's systematicity-weighted alignment score:
$$S_{\text{SME}}(M) = \frac{|\text{matched } \mathcal{E}_1(M)| + 2 \cdot |\text{matched } \mathcal{E}_2(M)|}{|\mathcal{E}_1| + 2 \cdot |\mathcal{E}_2|}$$
When $S_{\text{SME}}(M) \ge 0.70$, the schema's action prior transfers onto $X$ weighted by $(1 - c_{\text{direct}}(X)) \cdot S_{\text{SME}}(M) \cdot c_S$.

#### Worked Example That Unary Attribute Similarity Cannot Solve (`coalition_proxy_hazard`)
- **Schema Motif (`coalition_proxy_hazard`):** Roles `{SELF: Chimp, RIVAL: Peer, PROXY: Peer}`; Order-1 relations `(RIVAL)-[OUTRANKS]->(SELF)`, `(SELF)-[LOST_CONFLICT_TO]->(RIVAL)`, `(RIVAL)-[ALLIED_WITH]->(PROXY)`; Order-2 causal relation `CAUSES_RETALIATION_RISK(AND(LOST_CONFLICT_TO(SELF, RIVAL), ALLIED_WITH(RIVAL, PROXY)), PROXY)` $\to$ `avoid_contest_or_appease(PROXY)`.
- **Observed World:** `SELF` previously lost a fight to dominant male `C` (`(C)-[OUTRANKS]->(SELF)`, `(SELF)-[LOST_CONFLICT_TO]->(C)`), and has observed `C` grooming/supporting mid-rank male `D` (`(C)-[ALLIED_WITH]->(D)`). `SELF` has **zero direct interactions** with `D` (`conflict_losses = 0, threat = 0, trust = 0`) and **zero direct interactions** with neutral male `E` (exact same unary attributes!).
- **Result (`verify_constellation.py` Test v):** Unary attribute similarity scores `D` and `E` identically (`0%` discrimination). SME finds the injective binding `{SELF -> SELF, RIVAL -> C, PROXY -> D}` matching all 3 order-1 relations AND the order-2 causal relation (**`S_SME(D) = 1.00`**), immediately transferring coalition-proxy caution onto `D`, while `E` fails `(C)-[ALLIED_WITH]->(E)` and the order-2 causal premise (**`S_SME(E) = 0.40 < 0.70`** threshold, no transfer)!

Four additional typed relational motifs (`ambush_corridor_route`, `contested_resource_depletion`, `triadic_buffer_network`, `volatile_alpha_challenger`) are stored in the identical LadybugDB schema (`bio_constellation_graph.json`).

### 5.3 Upgraded LadybugDB Cypher Schema (Backward-Compatible)

```cypher
-- Tier 1a: Endocrine snapshot (separating da_tonic & da_phasic)
CREATE NODE TABLE IF NOT EXISTS BioStateSnapshot(
    id STRING PRIMARY KEY, chimp_id INT64, time_h DOUBLE,
    adrenaline_ne DOUBLE, cortisol_acute DOUBLE, allostatic_load DOUBLE,
    da_tonic DOUBLE, da_phasic DOUBLE, delta_aversive DOUBLE,
    oxytocin DOUBLE, testosterone DOUBLE, serotonin DOUBLE, bdnf DOUBLE,
    w_pfc DOUBLE, w_amyg DOUBLE, hipp_act DOUBLE, str_act DOUBLE
);
-- Tier 1b: Existing Episode (+ source, synaptic_tag, capture_score, da_tonic, da_phasic, delta_aversive, emotional_charge)
-- Tier 2:  Existing Place & Peer + NEW typed binary relational links
CREATE REL TABLE IF NOT EXISTS REL_LINK_PP(FROM Peer TO Peer, rel_type STRING, weight DOUBLE, updated_h DOUBLE);
CREATE REL TABLE IF NOT EXISTS REL_LINK_PL(FROM Place TO Place, rel_type STRING, weight DOUBLE, updated_h DOUBLE);
CREATE REL TABLE IF NOT EXISTS REL_LINK_PLP(FROM Place TO Peer, rel_type STRING, weight DOUBLE, updated_h DOUBLE);

-- Tier 3: NEW Typed Relational SME Schema Tables
CREATE NODE TABLE IF NOT EXISTS Schema(
    key STRING PRIMARY KEY, chimp_id INT64, archetype STRING,
    instance_count INT64, confidence DOUBLE, preferred_action STRING,
    w_go DOUBLE, w_nogo DOUBLE, updated_h DOUBLE
);
CREATE NODE TABLE IF NOT EXISTS SchemaRole(key STRING PRIMARY KEY, schema_key STRING, role_name STRING, entity_type STRING);
CREATE REL TABLE IF NOT EXISTS SCHEMA_REL(FROM SchemaRole TO SchemaRole, rel_type STRING, rel_order INT64);
CREATE REL TABLE IF NOT EXISTS SCHEMA_RULE(FROM Schema TO PolicyRule, transfer_w DOUBLE);
CREATE REL TABLE IF NOT EXISTS EP_BIOSTATE(FROM Episode TO BioStateSnapshot);

-- Tier 4: Existing PolicyRule (+ w_go, w_nogo, w_ext, w_go_consolidated, w_nogo_consolidated, w_nogo_peak, max_capture, hazard_tag)
```

### 5.4 Three-Stage Non-Erasing Overnight Sleep Consolidation (`consolidate_sleep` v11)

Executed at dawn awakening after `vlpo_sleep_switch` sleep ($q_{\text{sleep}} = 1 - \text{sleepDebt}_{\text{post}}$):
1. **Stage 1 — SWS Prioritized SWR Replay & SME Schema Abstraction (Low ACh/NE; Diekelmann & Born, 2010; Wilson & McNaughton, 1994):** Replay unconsolidated episodes ranked by $R_e = \text{capture\_score}_e (0.5 + 0.5\,\text{salience}_e)$; assimilate schema-matching motifs at accelerated modeling hyperparameter rate $\alpha_{\text{tse}} = 2.5\times$ (inspired by Tse et al., 2007) and instantiate a new `Schema` once $\ge 3$ distinct entity tuples share a recurring `REL_LINK` motif.
2. **Stage 2 — REM Emotional Depotentiation (High ACh, Silent NE; Diekelmann & Born, 2010):** Attenuate raw $\text{emotional\_charge}_e \leftarrow (1 - 0.35\,q_{\text{sleep}})\,\text{emotional\_charge}_e$ while keeping declarative `hazard_tag` and relational schema facts intact.
3. **Stage 3 — Non-Erasing Increment-Based SHY Downscaling (Tononi & Cirelli, 2014):**
   Apply proportional downscaling ($\rho_{\text{eff}} = 0.90 + 0.10\cdot\text{schema\_inertia}(\text{stage})\cdot\text{confidence}$) strictly to the **net waking increment**, plus tiny baseline drift (`0.995`) strictly floored for high-capture (`capture >= 0.60`) or lethal-hazard (`hazard_tag != ""`) traces:
   $$w_{\text{after}} = \max\!\Big(\mathbb{I}_{\text{protected}}\cdot 0.60\,w_{\text{peak}},\;\; 0.995\cdot\big(w_{\text{cons}} + \rho_{\text{eff}}\cdot(w - w_{\text{cons}})\big)\Big)$$
   As verified in Test (iv), a single unvisited viper-corridor memory retains **`86.0%`** strength after 30 nights ($\ge 50\%$), while un-tagged low-capture waking noise decays below `0.15` and is pruned after 48 h!

### 5.5 Continuous Bio-Gated Neurosymbolic Policy Fusion

$$\pi(a \mid s) \propto p_{\text{neural}}\big(a \mid s, g_{\text{v11}}(s)\big) \cdot \exp\!\Big(\lambda_{\text{threat}}(t)\,\psi_{\text{threat}}(a \mid s) + \lambda_{\text{delib}}(t)\,\psi_{\text{entity+SME}}(a \mid s)\Big)$$
- $\lambda_{\text{threat}}(t) = \lambda_{\max,\text{thr}} \cdot \sigma\big(6\,(w_{\text{amyg}}(t) + 0.3\,x_{\text{str}}(t) - 0.60)\big)$ smoothly engages threat/habit fusion under acute BLA/striatal arousal and collapses toward `0` when calm.
- $\lambda_{\text{delib}}(t) = \lambda_{\max,\text{delib}} \cdot w_{\text{pfc}}(t) \cdot \text{schema\_inertia}(\text{stage})$ injects bounded SME relational priors when `dlpfc_vmpfc` is online, clipped to $|\psi_{\text{total}}| \le 1.4$.

---

## 6. Primate Lifespan Plasticity, Sex-Specific Adolescence & Parameter Provenance

All hard-coded behavioral range multipliers have been **removed**; daily ranging emerges purely from physiological `metabolic_water_draw`, `carry_locomotor_cost_mult`, `prolactin`, vigilance, and drives. Chronic `allostatic_load` penalties act on **excess load above stage baseline** ($A_{\text{ex}} = (A - A_{\text{base}}(\text{stage}))_+$) so elder aging is never double-counted.

| Lifespan Stage (`ChimpBench` Filter) | `bdnf_ceil` | `d1` / `d2` | `pfc_w` / `amyg_g` | `cort_b` / `A_b` / `GR_int` / `CAR_slp` | `mel_amp` / `met_draw` / `carry_cost` | `nov_exp` / `obs_gain` / `inertia` / `soc_sel` | Empirical Provenance Summary (All Magnitudes = Calibrated Modeling Assumptions) |
| :--- | :---: | :---: | :---: | :---: | :---: | :---: | :--- |
| **`juvenile`** (`infant\|juvenile`) | `0.95` | `1.15` / `0.85` | `0.52` / `0.85` | `0.16` / `0.06` / `1.00` / `1.00` | `1.05` / `1.15` / `1.00` | `1.15` / **`0.75`** / `0.15` / `0.80` | Peak BDNF (Park & Poo, 2013), maternal observational learning (Lonsdorf, 2006), maternal attachment (Rilling & Young, 2014). Travels with mother. |
| **`adolescent`** (`adolescent`; **sex-specific**) | `0.84` | **`1.32`** / `0.82` | **`0.68`** / **`1.22`** | `0.22` / `0.12` / `0.96` / `1.00` | `1.00` / `1.05` / `1.00` | **`1.40`** / `0.45` / `0.30` / `0.35` | **Smaller PFC gap than humans:** adult-like chimp myelination by sexual maturity (Miller et al., 2012) & adult-like intertemporal impulse control paired with elevated risk-seeking & emotional reactivity (Rosati et al., 2023). **Female:** natal dispersal + resident-male protection counterstrategy (Stumpf et al., 2009; Kahlenberg et al., 2008). **Male:** philopatric + pubertal dominance onset. |
| **`prime_adult`** (`adult`, `!lactating`) | `0.72` | `1.00` / `1.00` | **`0.88`** / `1.00` | `0.25` / `0.15` / `0.94` / `1.00` | `1.00` / `1.00` / `1.00` | `1.00` / `0.25` / `0.65` / `0.55` | Normalized mature anchor: myelinated PFC (Miller et al., 2012), balanced D1/D2 (Frank, 2005), Challenge-Hypothesis T (Muller & Wrangham, 2004). |
| **`lactating_mother`** (`adult\|elder`, `lactating`) | `0.70` | `0.90` / **`1.18`** | `0.84` / `1.12` | `0.26` / `0.18` / `0.92` / `0.95` | `0.95` / **`1.32`** / **`1.22`** | `0.60` / `0.25` / `0.72` / `0.75` | High prolactin (`0.85`) + oxytocin (`0.62`; Bridges, 2015); +32% energetic/water draw & infant-carrying locomotor cost (Murray et al., 2009; Pontzer et al., 2021) naturally restrict ranging with **zero hard-coded range multiplier**. |
| **`elder`** (`elder`, `!lactating`) | `0.52` | `0.78` / `0.75` | `0.84` / `0.92` | `0.38` / `0.34` / `0.76` / **`0.45`** | **`0.72`** / `1.00` / `1.05` | `0.52` / `0.15` / **`0.90`** / **`0.92`** | Flattened diurnal cortisol slope & elevated basal cortisol (Emery Thompson et al., 2020), lower BDNF/D2/melatonin (Tapia-Arancibia et al., 2008; Bäckman et al., 2006; Arendt, 2005), offset by crystallized schemas & positive mutual-ally social selectivity (Rosati et al., 2020). |

#### Verified Calm-Baseline Lifespan Comparison (`verify_constellation.py` — Confirming Calm Elder `PFC = 0.65 >> AMYG = 0.05` & Lactating OT Headroom `0.89`)

| Lifespan Stage | `BDNF` | `DA_ton` | `Cort` | `A_load` | `OT` | `PRL` | `PFC` | `AMYG` | `Explore` | `Schema` |
| :--- | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: |
| `juvenile` | **`1.00`** | `0.55` | `0.17` | `0.10` | `0.68` | `0.10` | `0.42` | `0.05` | `0.48` | `0.36` |
| `adolescent` | `0.89` | **`0.69`** | `0.22` | `0.16` | `0.59` | `0.10` | `0.52` | `0.10` | **`0.69`** | `0.44` |
| `prime_adult` | `0.77` | `0.52` | `0.21` | `0.19` | `0.56` | `0.10` | `0.69` | `0.05` | `0.47` | `0.60` |
| `lactating_mother` | `0.77` | `0.48` | `0.10` | `0.16` | **`0.89`** | **`0.80`** | `0.71` | `0.05` | **`0.09`** | `0.64` |
| `elder` | `0.58` | `0.39` | `0.27` | `0.35` | `0.61` | `0.10` | **`0.65`** | **`0.05`** | `0.21` | **`0.71`** |

---

## 7. Concrete Migration Path: ChimpBench v10 $\rightarrow$ v11

Zero edits to `src/sim/`, `src/field/`, `src/compare/`, or `data/targets.json` (`protocolHashMatch = true`):

### Phase A — Additive Score-Blind Metadata Extension (`src/rl/bio-meta.ts`)
1. Append already-computed factual `Chimp` and `BodyPercept` fields to `BioDecisionMeta` (all optional for backward compatibility): `stage`, `sex`, `age`, `lactating`, `swelling`, `isAlpha`, `rankOrder`, `hindFill`, `sleepPressure`, `clock`, `affiliation`, `acute`, `arousal`, `daylight`, `allyCountInParty`, and visible peer-action digests (for Lonsdorf observational learning and `REL_LINK` updates).
2. Add a unit test verifying `buildBioMeta()` never touches `candidate.score` or `candidate.reason`.

### Phase B — JSON-Driven Biological Signaling Module (`training/v2/bio_signaling.py`)
1. Port `JSONConstellationSimulator` directly from [`verify_constellation.py`](./verify_constellation.py) so production training consumes `bio_constellation_graph.json` directly as its single source of truth with sub-stepping (`dt_sub <= 0.035 h`).
2. **Engineering latency target:** `< 0.5 ms` per decision step per chimp via pre-indexed edge arrays in Python/NumPy (target to benchmark on rollout hardware, not an unmeasured claim). Optionally inject a brief, score-blind interoceptive string into `packet["state"]["bio_feel"]`.

### Phase C — Hierarchical LadybugDB v11 Upgrade (`training/v2/ladybug_memory.py`)
1. Add backward-compatible tables (`BioStateSnapshot`, `REL_LINK_*`, `Schema`, `SchemaRole`, `SCHEMA_REL`, `SCHEMA_RULE`) and columns on `Episode` / `PolicyRule`.
2. Upgrade `observe_outcome()` with `da_phasic`, score-blind `delta_aversive`, split `P_hipp`/`P_amyg` STC capture, `G_str`-gated D1/D2 updates, and Lonsdorf observational episodes.
3. Upgrade `consolidate_sleep()` to the 3-stage SWS (SWR + SME abstraction) $\to$ REM (`emotional_charge` depotentiation) $\to$ non-erasing increment-SHY pipeline.
4. Expose `mode="v11_bio_hierarchy"` in `LadybugMemoryConfig` with continuous PFC–Amygdala–Striatum gated fusion.

### Phase D — Controlled Dev Ablations & One-Shot Sealed Exam
Run controlled ablations on the v9/v10 champion adapter (preserving Champion-Anchored KL + v9.2 Ridge Critic):
1. **A1 (`+BioSignaling + Near-Miss Aversive + STC`):** Verify dev survival, threat reactivity (snake safety, small-party retreat, large-party confrontation), and fear extinction/renewal on dev rollouts.
2. **A2 (`+Typed Relational SME Schemas + Non-Erasing SHY`):** Verify zero-shot relational generalization (`coalition_proxy_hazard`, `ambush_corridor_route`, `contested_resource_depletion`) and multi-day foraging/party dynamics on dev splits (`T-ACT-2`, `T-PTY-1` fitted dev diagnostics).
3. **A3 (`+Full Lifespan & Sex-Specific Adolescent Modifiers`):** Select the best dev configuration strictly without inspecting held-out metrics, then **evaluate once on the untouched 7-day sealed evaluation set** (`protocolHashMatch = true`).

---

## 8. Unified Verified Academic References

1. Abizaid, A., Liu, Z.-W., Andrews, Z. B., Shanabrough, M., Borok, E., Elsworth, J. D., Roth, R. H., Sleeman, M. W., Picciotto, M. R., Tschöp, M. H., Gao, X.-B., & Horvath, T. L. (2006). Ghrelin modulates the activity and synaptic input organization of midbrain dopamine neurons while promoting appetite. *Journal of Clinical Investigation*, 116(12), 3229–3239.
2. Arendt, J. (2005). Melatonin: Characteristics, concerns, and prospects. *Journal of Biological Rhythms*, 20(4), 291–303.
3. Arnsten, A. F. T. (2009). Stress signalling pathways that impair prefrontal cortex structure and function. *Nature Reviews Neuroscience*, 10(6), 410–422.
4. Aston-Jones, G., & Cohen, J. D. (2005). An integrative theory of locus coeruleus-norepinephrine function: Adaptive gain and optimal performance. *Annual Review of Neuroscience*, 28, 403–450.
5. Augustine, V., Gokce, S. K., Lee, S., Wang, B., Davidson, T. J., Reimann, F., Gribble, F., Deisseroth, K., Lois, C., & Oka, Y. (2018). Hierarchical neural architecture underlying thirst regulation. *Nature*, 555(7695), 204–209.
6. Bäckman, L., Nyberg, L., Lindenberger, U., Li, S.-C., & Farde, L. (2006). The correlative triad among aging, dopamine, and cognition: Current status and future prospects. *Neuroscience & Biobehavioral Reviews*, 30(6), 791–807.
7. Behrens, T. E. J., Muller, T. H., Whittington, J. C. R., Mark, S., Baram, A. B., Stachenfeld, K. L., & Kurth-Nelson, Z. (2018). What Is a Cognitive Map? Organizing Knowledge for Flexible Behavior. *Neuron*, 100(2), 490–509.
8. Berridge, K. C., & Robinson, T. E. (1998). What is the role of dopamine in reward: Hedonic impact, reward learning, or incentive salience? *Brain Research Reviews*, 28(3), 309–369.
9. Berson, D. M., Dunn, F. A., & Takao, M. (2002). Phototransduction by retinal ganglion cells that set the circadian clock. *Science*, 295(5557), 1070–1073.
10. Borbély, A. A. (1982). A two process model of sleep regulation. *Human Neurobiology*, 1(3), 195–204.
11. Borbély, A. A., Daan, S., Wirz-Justice, A., & Deboer, T. (2016). The two-process model of sleep regulation: A reappraisal. *Journal of Sleep Research*, 25(2), 131–143.
12. Borgland, S. L., Taha, S. A., Sarti, F., Fields, H. L., & Bonci, A. (2006). Orexin A in the VTA is critical for the induction of synaptic plasticity and behavioral sensitization to cocaine. *Neuron*, 49(4), 589–601.
13. Bourque, C. W. (2008). Central mechanisms of osmosensation and systemic osmoregulation. *Nature Reviews Neuroscience*, 9(7), 519–531.
14. Bridges, R. S. (2015). Neuroendocrine regulation of maternal behavior. *Frontiers in Neuroendocrinology*, 36, 178–196.
15. Carter, M. E., Brill, J., Bonnavion, P., Huguenard, J. R., Huerta, R., & de Lecea, L. (2012). Mechanism for Hypocretin-mediated sleep-to-wake transitions. *PNAS*, 109(39), E2635–E2644.
16. Casey, B. J., Getz, S., & Galván, A. (2008). The adolescent brain. *Developmental Review*, 28(1), 62–77.
17. Castillo, P. E., Younts, T. J., Chávez, A. E., & Hashimotodani, Y. (2012). Endocannabinoid signaling and synaptic function. *Neuron*, 76(1), 70–81.
18. Chen, Y., Lin, Y.-C., Kuo, T.-W., & Knight, Z. A. (2015). Sensory detection of food rapidly modulates arcuate feeding circuits. *Cell*, 160(5), 829–841.
19. Crockford, C., Wittig, R. M., Langergraber, K., Ziegler, T. E., Zuberbühler, K., & Deschner, T. (2013). Urinary oxytocin and social bonding in related and unrelated wild chimpanzees. *Proceedings of the Royal Society B*, 280(1755), 20122765.
20. Crockford, C., Wittig, R. M., Mundry, R., & Zuberbühler, K. (2012). Wild chimpanzees inform ignorant group members of danger. *Current Biology*, 22(2), 142–146.
21. Cummings, D. E., Purnell, J. Q., Frayo, R. S., Schmidova, K., Wisse, B. E., & Weigle, D. S. (2001). A preprandial rise in plasma ghrelin levels suggests a role in meal initiation in humans. *Diabetes*, 50(8), 1714–1719.
22. De Dreu, C. K. W., Greer, L. L., Handgraaf, M. J. J., Shalvi, S., Van Kleef, G. A., Baas, M., Ten Velden, F. S., Van Dijk, E., & Feith, S. W. W. (2010). The neuropeptide oxytocin regulates parochial altruism in intergroup conflict among humans. *Science*, 328(5984), 1408–1411.
23. de Waal, F. B. M., & van Roosmalen, A. (1979). Reconciliation and consolation among chimpanzees. *Behavioral Ecology and Sociobiology*, 5(1), 55–66.
24. Dekkers, T. J., Agelink van Rentergem, J. A., Meijer, B., Popma, A., Wagemaker, E., & Huizenga, H. M. (2019). A meta-analytical evaluation of the dual-hormone hypothesis: Does cortisol moderate the relationship between testosterone and status, dominance, risk taking, aggression, and psychopathy? *Neuroscience & Biobehavioral Reviews*, 96, 250–271.
25. Diamond, D. M., Campbell, A. M., Park, C. R., Halonen, J., & Zoladz, P. R. (2007). The temporal dynamics model of emotional memory processing: A synthesis on the neurobiological basis of stress-induced amnesia, flashbulb and traumatic memories, and the Yerkes-Dodson law. *Neural Plasticity*, 2007, 60803.
26. Diekelmann, S., & Born, J. (2010). The memory function of sleep. *Nature Reviews Neuroscience*, 11(2), 114–126.
27. Diorio, D., Viau, V., & Meaney, M. J. (1993). The role of the medial prefrontal cortex (cingulate gyrus) in the regulation of hypothalamic-pituitary-adrenal responses to stress. *Journal of Neuroscience*, 13(9), 3839–3847.
28. Drucker, D. J. (2018). Mechanisms of action and therapeutic application of glucagon-like peptide-1. *Cell Metabolism*, 27(4), 740–756.
29. Dunbar, R. I. M. (2010). The social role of touch in humans and primates: Behavioural function and neurobiological mechanisms. *Neuroscience & Biobehavioral Reviews*, 34(2), 260–268.
30. Edgar, D. M., Dement, W. C., & Fuller, C. A. (1993). Effect of SCN lesions on sleep in squirrel monkeys: Evidence for opponent processes in sleep-wake regulation. *Journal of Neuroscience*, 13(3), 1065–1079.
31. Eisenegger, C., Naef, M., Snozzi, R., Heinrichs, M., & Fehr, E. (2010). Prejudice and truth about the effect of testosterone on human bargaining behaviour. *Nature*, 463(7279), 356–359.
32. Emery Thompson, M., Fox, S. A., Berghänel, A., Sabbi, K. H., Phillips-Garcia, S., Enigk, D. K., Otali, E., Machanda, Z. P., Wrangham, R. W., & Muller, M. N. (2020). Wild chimpanzees exhibit humanlike aging of glucocorticoid regulation. *PNAS*, 117(15), 8424–8430.
33. Emery Thompson, M., Muller, M. N., Wrangham, R. W., Lwanga, J. S., & Potts, K. B. (2009). Urinary C-peptide tracks seasonal and individual variation in energy balance in wild chimpanzees. *Hormones and Behavior*, 55(2), 299–305.
34. Falkenhainer, B., Forbus, K. D., & Gentner, D. (1989). The Structure-Mapping Engine: Algorithm and examples. *Artificial Intelligence*, 41(1), 1–63.
35. Fitzsimons, J. T. (1998). Angiotensin, thirst, and sodium appetite. *Physiological Reviews*, 78(3), 583–686.
36. Frank, M. J. (2005). Dynamic dopamine modulation in the basal ganglia: A neurocomputational account of cognitive deficits in medicated and nonmedicated Parkinsonism. *Journal of Cognitive Neuroscience*, 17(1), 51–72.
37. Fraser, O. N., Stahl, D., & Aureli, F. (2008). Stress reduction through consolation in chimpanzees. *PNAS*, 105(25), 8557–8562.
38. Frey, U., & Morris, R. G. M. (1997). Synaptic tagging and long-term potentiation. *Nature*, 385(6616), 533–536.
39. Gentner, D. (1983). Structure-mapping: A theoretical framework for analogy. *Cognitive Science*, 7(2), 155–170.
40. Gesquiere, L. R., Learn, N. H., Simao, M. C. M., Onyango, P. O., Alberts, S. C., & Altmann, J. (2011). Life at the top: Rank and stress in wild male baboons. *Science*, 333(6040), 357–360.
41. Gibbs, J., Young, R. C., & Smith, G. P. (1973a). Cholecystokinin decreases food intake in rats. *Journal of Comparative and Physiological Psychology*, 84(4), 488–495.
42. Gibbs, J., Young, R. C., & Smith, G. P. (1973b). Cholecystokinin elicits satiety in rats with open gastric fistulas. *Nature*, 245(5424), 323–325.
43. Gizowski, C., Zaelzer, C., & Bourque, C. W. (2016). Clock-driven vasopressin neurotransmission mediates anticipatory thirst prior to sleep. *Nature*, 537(7622), 685–688.
44. Hasselmo, M. E. (2006). The role of acetylcholine in learning and memory. *Current Opinion in Neurobiology*, 16(6), 710–715.
45. Huang, Z.-L., Urade, Y., & Hayaishi, O. (2011). The role of adenosine in the regulation of sleep. *Current Topics in Medicinal Chemistry*, 11(8), 1047–1057.
46. Huber, D., Veinante, P., & Stoop, R. (2005). Vasopressin and oxytocin excite distinct neuronal populations in the central amygdala. *Science*, 308(5719), 245–248.
47. Jacobson, L., & Sapolsky, R. (1991). The role of the hippocampus in feedback regulation of the hypothalamic-pituitary-adrenocortical axis. *Endocrine Reviews*, 12(2), 118–134.
48. Kahlenberg, S. M., Emery Thompson, M., Muller, M. N., & Wrangham, R. W. (2008). Immigration costs for female chimpanzees and male protection as an immigrant counterstrategy to intrasexual aggression. *Animal Behaviour*, 76(6), 1497–1509.
49. Keramati, M., & Gutkin, B. (2014). Homeostatic reinforcement learning for integrating reward collection and physiological stability. *eLife*, 3, e04811.
50. Keverne, E. B., Martensz, N. D., & Tuite, B. (1989). Beta-endorphin concentrations in cerebrospinal fluid of monkeys are influenced by grooming relationships. *Psychoneuroendocrinology*, 14(1–2), 155–161.
51. Kim, J. J., & Diamond, D. M. (2002). The stressed hippocampus, synaptic plasticity and lost memories. *Nature Reviews Neuroscience*, 3(6), 453–462.
52. Kirsch, P., Esslinger, C., Chen, Q., Mier, D., Lis, S., Siddhanti, S., Gruppe, H., Mattay, V. S., Gallhofer, B., & Meyer-Lindenberg, A. (2005). Oxytocin modulates neural circuitry for social cognition and fear in humans. *Journal of Neuroscience*, 25(49), 11489–11493.
53. Kojima, M., Hosoda, H., Date, Y., Nakazato, M., Matsuo, H., & Kangawa, K. (1999). Ghrelin is a growth-hormone-releasing acylated peptide from stomach. *Nature*, 402(6762), 656–660.
54. Krause, A. J., Simon, E. B., Mander, B. A., Greer, S. M., Saletin, J. M., Goldstein-Piekarski, A. N., & Walker, M. P. (2017). The sleep-deprived human brain. *Nature Reviews Neuroscience*, 18(7), 404–418.
55. Kumaran, D., Hassabis, D., & McClelland, J. L. (2016). What learning systems do intelligent agents need? Complementary learning systems theory updated. *Trends in Cognitive Sciences*, 20(7), 512–534.
56. Lambert, J. E. (1998). Primate digestion: Interactions among anatomy, physiology, and feeding ecology. *Evolutionary Anthropology*, 7(1), 8–20.
57. Leib, D. E., Zimmerman, C. A., Poormoghaddam, A., Huey, E. L., Ahn, J. S., Lin, Y.-C., Tan, C. L., Chen, Y., & Knight, Z. A. (2017). The forebrain thirst circuit drives drinking through negative reinforcement. *Neuron*, 96(6), 1272–1281.
58. Lewy, A. J., Wehr, T. A., Goodwin, F. K., Newsome, D. A., & Markey, S. P. (1980). Light suppresses melatonin secretion in humans. *Science*, 210(4475), 1267–1269.
59. Lisman, J. E., & Grace, A. A. (2005). The hippocampal-VTA loop: Controlling the entry of information into long-term memory. *Neuron*, 46(5), 703–713.
60. Lonsdorf, E. V. (2006). What is the role of mothers in the acquisition of termite-fishing behaviors in wild chimpanzees (*Pan troglodytes schweinfurthii*)? *Animal Cognition*, 9(1), 36–46.
61. Marsicano, G., Wotjak, C. T., Azad, S. C., Bisogno, T., Rammes, G., Cascio, M. G., Hermann, H., Tang, J., Hofmann, C., Zieglgänsberger, W., Di Marzo, V., & Lutz, B. (2002). The endogenous cannabinoid system controls extinction of aversive memories. *Nature*, 418(6897), 530–534.
62. Marshall, A. J., & Wrangham, R. W. (2007). Evolutionary consequences of fallback foods. *International Journal of Primatology*, 28(6), 1219–1235.
63. McClelland, J. L., McNaughton, B. L., & O'Reilly, R. C. (1995). Why there are complementary learning systems in the hippocampus and neocortex. *Psychological Review*, 102(3), 419–457.
64. McEwen, B. S. (1998). Protective and damaging effects of stress mediators. *New England Journal of Medicine*, 338(3), 171–179.
65. McEwen, B. S., & Wingfield, J. C. (2003). The concept of allostasis in biology and biomedicine. *Hormones and Behavior*, 43(1), 2–15.
66. McGaugh, J. L. (2004). The amygdala modulates the consolidation of memories of emotionally arousing experiences. *Annual Review of Neuroscience*, 27, 1–28.
67. Mehlman, P. T., Higley, J. D., Faucher, I., Lilly, A. A., Taub, D. M., Vickers, J., Suomi, S. J., & Linnoila, M. (1994). Low CSF 5-HIAA concentrations and severe aggression and impaired impulse control in nonhuman primates. *American Journal of Psychiatry*, 151(10), 1485–1491.
68. Mehta, P. H., & Josephs, R. A. (2010). Testosterone and cortisol jointly regulate dominance: Evidence for a dual-hormone hypothesis. *Hormones and Behavior*, 58(5), 898–906.
69. Miller, D. J., Duka, T., Stimpson, C. D., Schapiro, S. J., Baze, W. B., McArthur, M. J., Fobbs, A. J., Sousa, A. M. M., Sestan, N., Wildman, D. E., Lipovich, L., Kuzawa, C. W., Hof, P. R., & Sherwood, C. E. (2012). Prolonged myelination in human neocortical evolution. *PNAS*, 109(41), 16480–16485.
70. Milton, K., & Demment, M. W. (1988). Digestion and passage kinetics of chimpanzees fed high and low fiber diets and comparison with human data. *The Journal of Nutrition*, 118(9), 1082–1088.
71. Morton, G. J., Cummings, D. E., Baskin, D. G., Barsh, G. S., & Schwartz, M. W. (2006). Central nervous system control of food intake and body weight. *Nature*, 443(7109), 289–295.
72. Muller, M. N., & Wrangham, R. W. (2004). Dominance, aggression and testosterone in wild chimpanzees: A test of the 'challenge hypothesis'. *Animal Behaviour*, 67(1), 113–123.
73. Murray, C. M., Lonsdorf, E. V., Eberly, L. E., & Pusey, A. E. (2009). Reproductive energetics in free-living female chimpanzees (*Pan troglodytes schweinfurthii*). *Behavioral Ecology*, 20(6), 1211–1216.
74. Nader, K., Schafe, G. E., & Le Doux, J. E. (2000). Fear memories require protein synthesis in the amygdala for reconsolidation after retrieval. *Nature*, 406(6797), 722–726.
75. Oyegbile, T. O., & Marler, C. A. (2005). Winning fights elevates testosterone levels in California mice and enhances future ability to win fights. *Hormones and Behavior*, 48(3), 259–267.
76. Park, H., & Poo, M. M. (2013). Neurotrophin regulation of neural circuit development and function. *Nature Reviews Neuroscience*, 14(1), 7–23.
77. Pontzer, H., Brown, M. H., Wood, B. M., Raichlen, D. A., Mabulla, A. Z. P., Harris, J. A., Dunsworth, H., Hare, B., Walker, K., Luke, A., Dugas, L. R., Schoeller, D., Plange-Rhule, J., Bovet, P., Forrester, T. E., Emery Thompson, M., Shumaker, R. W., Rothman, J. M., Vogel, E., Sulistyo, F., Alavi, S., Prasetyo, D., Urlacher, S. S., & Ross, S. R. (2021). Evolution of water conservation in humans. *Current Biology*, 31(8), 1804–1810.e5.
78. Porkka-Heiskanen, T., Strecker, R. E., Thakkar, M., Bjorkum, A. A., Greene, R. W., & McCarley, R. W. (1997). Adenosine: A mediator of the sleep-inducing effects of prolonged wakefulness. *Science*, 276(5316), 1265–1268.
79. Quirk, G. J., & Mueller, D. (2008). Neural mechanisms of extinction learning and retrieval. *Neuropsychopharmacology*, 33(1), 56–72.
80. Raleigh, M. J., McGuire, M. T., Brammer, G. L., & Yuwiler, A. (1984). Social and environmental influences on blood serotonin concentrations in monkeys. *Archives of General Psychiatry*, 41(4), 405–410.
81. Raleigh, M. J., McGuire, M. T., Brammer, G. L., & Yuwiler, A. (1991). Serotonergic mechanisms promote dominance acquisition in adult male vervet monkeys. *Brain Research*, 559(2), 181–190.
82. Redondo, R. L., & Morris, R. G. M. (2011). Making memories last: The synaptic tagging and capture hypothesis. *Nature Reviews Neuroscience*, 12(1), 17–30.
83. Reiter, R. J. (1991). Pineal melatonin: Cell biology of its synthesis and of its physiological interactions. *Endocrine Reviews*, 12(2), 151–180.
84. Reppert, S. M., & Weaver, D. R. (2002). Coordination of circadian timing in mammals. *Nature*, 418(6901), 935–941.
85. Rilling, J. K., & Young, L. J. (2014). The biology of mammalian parenting and its effect on offspring social development. *Science*, 345(6198), 771–776.
86. Rizza, R. A., Mandarino, L. J., & Gerich, J. E. (1982). Cortisol-induced insulin resistance in man: Impaired suppression of glucose production and stimulation of glucose utilization due to a postreceptor defect of insulin action. *Journal of Clinical Endocrinology & Metabolism*, 54(1), 131–138.
87. Roozendaal, B., McEwen, B. S., & Chattarji, S. (2009). Stress, memory and the amygdala. *Nature Reviews Neuroscience*, 10(6), 423–433.
88. Rosati, A. G., Emery Thompson, M., Atencia, R., & Buckholtz, J. W. (2023). Distinct developmental trajectories for risky and impulsive decision-making in chimpanzees. *Journal of Experimental Psychology: General*, 152(6), 1551–1564.
89. Rosati, A. G., Hagberg, L., Enigk, D. K., Otali, E., Emery Thompson, M., Muller, M. N., Wrangham, R. W., & Machanda, Z. P. (2020). Social selectivity in aging wild chimpanzees. *Science*, 370(6515), 473–476.
90. Sakurai, T. (2007). The neural circuit of orexin (hypocretin): Maintaining sleep and wakefulness. *Nature Reviews Neuroscience*, 8(3), 171–181.
91. Samson, D. R., & Nunn, C. L. (2015). Sleep intensity and the evolution of human cognition. *Evolutionary Anthropology*, 24(6), 225–237.
92. Samuni, L., Preis, A., Mundry, R., Deschner, T., Crockford, C., & Wittig, R. M. (2017). Oxytocin reactivity during intergroup conflict in wild chimpanzees. *PNAS*, 114(2), 268–273.
93. Saper, C. B., Scammell, T. E., & Lu, J. (2005). Hypothalamic regulation of sleep and circadian rhythms. *Nature*, 437(7063), 1257–1263.
94. Sapolsky, R. M. (1989). Hypercortisolism among socially subordinate wild baboons originates at the CNS level. *Archives of General Psychiatry*, 46(11), 1047–1051.
95. Sapolsky, R. M. (2004). *Why Zebras Don't Get Ulcers* (3rd ed.). Henry Holt / Times Books.
96. Sapolsky, R. M. (2005). The influence of social hierarchy on primate health. *Science*, 308(5722), 648–652.
97. Sapolsky, R. M. (2017). *Behave: The Biology of Humans at Our Best and Worst*. Penguin Press.
98. Sapolsky, R. M., Krey, L. C., & McEwen, B. S. (1986). The neuroendocrinology of stress and aging: The glucocorticoid cascade hypothesis. *Endocrine Reviews*, 7(3), 284–301.
99. Sapolsky, R. M., & Ray, J. C. (1989). Styles of dominance and their endocrine correlates among wild olive baboons (*Papio anubis*). *American Journal of Primatology*, 18(1), 1–13.
100. Sapolsky, R. M., Romero, L. M., & Munck, A. U. (2000). How do glucocorticoids influence stress responses? Integrating permissive, suppressive, stimulatory, and preparative actions. *Endocrine Reviews*, 21(1), 55–89.
101. Schultz, W., Dayan, P., & Montague, P. R. (1997). A neural substrate of prediction and reward. *Science*, 275(5306), 1593–1599.
102. Schwabe, L., & Wolf, O. T. (2013). Stress and multiple memory systems: From 'thinking' to 'doing'. *Trends in Cognitive Sciences*, 17(2), 60–68.
103. Schwartz, M. W., Woods, S. C., Porte, D., Seeley, R. J., & Baskin, D. G. (2000). Central nervous system control of food intake. *Nature*, 404(6778), 661–671.
104. Shen, W., Flajolet, M., Greengard, P., & Surmeier, D. J. (2008). Dichotomous dopaminergic control of striatal synaptic plasticity. *Science*, 321(5890), 848–851.
105. Smith, M. A., Makino, S., Kvetnansky, R., & Post, R. M. (1995). Stress and glucocorticoids affect the expression of brain-derived neurotrophic factor and neurotrophin-3 mRNAs in the hippocampus. *Journal of Neuroscience*, 15(3), 1768–1777.
106. Spiegel, K., Leproult, R., & Van Cauter, E. (1999). Impact of sleep debt on metabolic and endocrine function. *The Lancet*, 354(9188), 1435–1439.
107. Sternson, S. M., & Eiselt, A.-K. (2017). Three pillars for the neural control of appetite. *Annual Review of Physiology*, 79, 401–423.
108. Stewart, F. A., & Pruetz, J. D. (2013). Do chimpanzee nests serve an anti-predatory function? *American Journal of Primatology*, 75(6), 593–604.
109. Stewart, F. A., Pruetz, J. D., & Hansell, M. H. (2007). Do chimpanzees build comfortable nests? *American Journal of Primatology*, 69(12), 930–939.
110. Stumpf, R. M., Emery Thompson, M., Muller, M. N., & Wrangham, R. W. (2009). The context of female dispersal in Kanyawara chimpanzees. *Behaviour*, 146(4–5), 629–656.
111. Tapia-Arancibia, L., Aliaga, E., Silhol, M., & Arancibia, S. (2008). New insights into brain BDNF function in normal aging and Alzheimer disease. *Brain Research Reviews*, 59(1), 201–220.
112. Tononi, G., & Cirelli, C. (2014). Sleep and the price of plasticity: From synaptic and cellular homeostasis to memory consolidation and integration. *Neuron*, 81(1), 12–34.
113. Tse, D., Langston, R. F., Kakeyama, M., Bethus, I., Spooner, P. A., Wood, E. R., Witter, M. P., & Morris, R. G. M. (2007). Schemas and memory consolidation. *Science*, 316(5821), 76–82.
114. Unger, R. H., & Cherrington, A. D. (2012). Glucagonocentric restructuring of diabetes: A pathophysiologic and therapeutic makeover. *Journal of Clinical Investigation*, 122(1), 4–12.
115. Walum, H., Waldman, I. D., & Young, L. J. (2016). Statistical and methodological considerations for the interpretation of intranasal oxytocin studies. *Biological Psychiatry*, 79(3), 251–257.
116. Wessling, E. G., Deschner, T., Mundry, R., Pruetz, J. D., Wittig, R. M., & Kühl, H. S. (2018a). Seasonal variation in physiology challenges the notion of chimpanzees (*Pan troglodytes verus*) as a forest-adapted species. *Frontiers in Ecology and Evolution*, 6, 60.
117. Wessling, E. G., Kühl, H. S., Mundry, R., Deschner, T., & Pruetz, J. D. (2018b). The costs of living at the edge: Seasonal stress in wild savanna-dwelling chimpanzees. *Journal of Human Evolution*, 121, 1–11.
118. Whittington, J. C. R., Muller, T. H., Mark, S., Chen, G., Barry, C., Burgess, N., & Behrens, T. E. J. (2020). The Tolman-Eichenbaum Machine: Unifying space and relational memory through generalization in the hippocampal formation. *Cell*, 183(5), 1249–1263.e23.
119. Wilson, M. A., & McNaughton, B. L. (1994). Reactivation of hippocampal ensemble memories during sleep. *Science*, 265(5172), 676–679.
120. Wingfield, J. C., Hegner, R. E., Dufty, A. M., Jr., & Ball, G. F. (1990). The "Challenge Hypothesis": Theoretical implications for patterns of testosterone secretion, mating systems, and breeding strategies. *The American Naturalist*, 136(6), 829–846.
121. Wittig, R. M., Crockford, C., Weltring, A., Langergraber, K. E., Deschner, T., & Zuberbühler, K. (2016). Social support reduces stress hormone levels in wild chimpanzees across stressful events and everyday affiliations. *Nature Communications*, 7, 13361.
122. Wrangham, R. W. (1977). Feeding behaviour of chimpanzees in Gombe National Park, Tanzania. In T. H. Clutton-Brock (Ed.), *Primate Ecology* (pp. 503–538). Academic Press.
123. Wrangham, R. W., Conklin, N. L., Chapman, C. A., & Hunt, K. D. (1991). The significance of fibrous foods for Kibale Forest chimpanzees. *Phil. Trans. R. Soc. B*, 334(1270), 171–179.
124. Xie, L., Kang, H., Xu, Q., Chen, M. J., Liao, Y., Thiyagarajan, M., O'Donnell, J., Christensen, D. J., Nicholson, C., Iliff, J. J., Takano, T., Deane, R., & Nedergaard, M. (2013). Sleep drives metabolite clearance from the adult brain. *Science*, 342(6156), 373–377.
125. Yamanaka, A., Beuckmann, C. T., Willie, J. T., Hara, J., Tsujino, N., Mieda, M., Tominaga, M., Yagami, K., Sugiyama, F., Goto, K., Yanagisawa, M., & Sakurai, T. (2003). Hypothalamic orexin neurons regulate arousal according to energy balance in mice. *Neuron*, 38(5), 701–713.
126. Yerkes, R. M., & Dodson, J. D. (1908). The relation of strength of stimulus to rapidity of habit-formation. *Journal of Comparative Neurology and Psychology*, 18(5), 459–482.
127. Young, L. J., & Wang, Z. (2004). The neurobiology of pair bonding. *Nature Neuroscience*, 7(10), 1048–1054.
128. Zhang, Y., Proenca, R., Maffei, M., Barone, M., Leopold, L., & Friedman, J. M. (1994). Positional cloning of the mouse obese gene and its human homologue. *Nature*, 372(6505), 425–432.
129. Zimmerman, C. A., Huey, E. L., Ahn, J. S., Beutler, L. R., Tan, C. L., Kosar, S., Bai, L., Chen, Y., Corpuz, T. V., Madisen, L., Zeng, H., & Knight, Z. A. (2019). A gut-to-brain signal of fluid osmolarity controls thirst satiation. *Nature*, 568(7750), 98–102.
130. Zimmerman, C. A., Lin, Y.-C., Leib, D. E., Guo, L., Huey, E. L., Daly, G. E., Chen, Y., & Knight, Z. A. (2016). Thirst neurons anticipate the homeostatic consequences of eating and drinking. *Nature*, 537(7622), 680–684.
