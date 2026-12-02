# ChimpBench v2 — Primate-Data Evaluation Audit & Autoresearch Map

**Status:** Stage 3 Deliverable — **Awaiting Mandatory Human Review Gate** (no Stage 4 training runs executed, `$0` spent).  
**Frozen Protocol Integrity:** `protocolHash()` matches the October 7 freeze bit-for-bit (`data/targets.json`, `src/field/`, `src/compare/`, and the 7 hashed evaluator scripts untouched).

---

## 1. Critical Primate-Data Evaluation Audit

Before designing any RL objective or autoresearch loop, we audited all **150 wild-chimpanzee targets** in `data/targets.json`, the empirical comparison suite (`src/compare/`), and the controlled field-experiment harness (`src/field/experiments.ts`).

### 1.1 Exact Inventory of `data/targets.json` (150 Targets Across 17 Domains)

| Domain | Total | Fitted (Usable in Dev/Arm 3) | Clean Sealed Held-Out (Untouched Until Final) | Compromised Held-Out | Truth-Scored (`scoredOn: 'truth'`) | Primary Time Horizon |
| :--- | ---: | ---: | ---: | ---: | ---: | :--- |
| `ACT` (Activity budgets) | 5 | 4 | 1 | 0 | 0 | Fast (3–10 days) |
| `FOOD` (Diet & foraging) | 11 | 3 | 7 | 1 | 0 | Fast–Medium (3–30 days) |
| `RNG` (Ranging & home range) | 6 | 3 | 3 | 0 | 0 | Fast (day range) / Long (annual range) |
| `PTY` (Party size & cohesion) | 4 | 1 | 2 | 1 | 0 | Fast–Medium (3–30 days) |
| `ENE` (Energy & lactation) | 9 | 1 | 8 | 0 | 9 | Fast–Medium (3–60 days) |
| `RHY` (Sleep, circadian, thermal) | 10 | 0 | 10 | 0 | 10 | Fast (3–14 days) |
| `END` (Endocrine / stress / arousal) | 12 | 0 | 12 | 0 | 12 | Fast–Medium (3–30 days) |
| `SOC` (Grooming, rank, reconciliation) | 16 | 3 | 12 | 1 | 3 | Fast–Long (7–365 days) |
| `COM` (Calls, alarms, gestures) | 11 | 6 | 5 | 0 | 0 | Fast–Medium (3–30 days) |
| `IGE` (Intergroup encounters & playback) | 5 | 2 | 2 | 1 | 0 | Instant (`T-IGE-4`) / Long (`T-IGE-1`) |
| `PAT` (Border patrols) | 9 | 2 | 6 | 1 | 0 | Medium–Long (30–365 days) |
| `BRD` (Border halts) | 1 | 0 | 1 | 0 | 0 | Medium–Long (60–365 days) |
| `HUN` (Colobus hunting) | 10 | 4 | 6 | 0 | 0 | Medium–Long (30–365 days) |
| `INF` (Infant development & weaning) | 6 | 0 | 6 | 0 | 6 | Long (90–365+ days) |
| `LET` (Lethal aggression) | 6 | 1 | 2 | 3 | 0 | Very Long (365+ days) |
| `FIS` (Community fission) | 5 | 0 | 5 | 0 | 0 | Very Long (multi-year scenario) |
| `DEM` (Demography, health, snares) | 24 | 8 | 16 | 0 | 0 | Very Long (1–15 years) |
| **Total** | **150** | **38** | **104** | **8** | **40** | |

### 1.2 Five Hard Scientific Critiques of v1 Evaluation

1. **Unweighted 150-target scoring is misaligned with RL training horizons.**  
   Nearly 40% of the 150 targets are multi-year demography (`DEM`, 24), community fission (`FIS`, 5), lethal raiding (`LET`, 6), or environment/acoustic constants (`T-FOOD-1`, `T-COM-5/6/10`) that carry zero gradient signal on 3-to-14-day rollouts. Conversely, **40 clean held-out targets (`END`, `RHY`, `ENE`, `INF`, `SOC` truth rows)** respond directly to short- and medium-horizon decision quality through conserved physiology—making them an extraordinary, non-gameable blind verifier!
2. **Even the hand-written rules fail movement geometry (not a gold ceiling).**  
   As measured against Gombe (Bates & Byrne 2009) and Taï (Jang 2019), rules-only chimps exhibit **0.23 median day-path straightness** vs. **0.47 at Gombe** and **0.50 at Taï** (excessive 180° reversals between nearby crowns) and home range areas **2.7x–12.4x smaller** than wild ranges (`1.85 km²` vs. `5–16 km²`). Cloning the rules locks in those defects.
3. **Scalar `km/day` alone is trivially reward-hackable.**  
   If an RL reward boosts travel distance naively, policies can oscillate back and forth across 20 m to fake `2.5 km/day`. Every fast dev evaluation must pair `meanDailyKm` with **30-minute segment straightness** (`net_displacement / path_length`, wild target `~0.45–0.50`) and **energy-reserve conservation** (`meanEnergyDeficit`, `deaths == 0`).
4. **Short-horizon feeding traps mask lean-season starvation.**  
   A policy that maximizes 3-day energy intake by ignoring distant fruit trees or refusing fallback pith can look healthy in wet-season September (`day 1–10`) and still starve during Ngogo's dry/lean fruit troughs (`day 60–180`). Autoresearch must validate promoted candidates across **both fruit-rich and fruit-lean starting calendar months**.
5. **Encoded rules flags invert into a clean zero-shot transfer test.**  
   `T-IGE-4` (Wilson, Hauser & Wrangham 2001 stranger pant-hoot playback) and `T-COM-11` (Crockford et al. 2012 snake-model alarm) were marked `encoded` for hand-written rules because the rules had explicit branches for them. Under v2's score-blind legal menu (`buildLegalRequest`), if we **withhold playback and snake interventions from training**, `T-IGE-4` and `T-COM-11` become pure **out-of-distribution semantic-transfer probes** distinguishing numeric policies (Micro-MLP) from language-grounded Endor deciders (`gliner2.5-decide`, `decider-2b`, `decision-2.0-nox-4b`).

---

## 2. Three-Tier Anti-Overfitting Evaluation Funnel

To keep autoresearch fast without overfitting to short-horizon artifacts—and to guarantee **zero leakage** from the **104 clean sealed held-out wild targets**—every candidate policy passes through three immutable gates:

### Tier 1 — Fast Dev Gate (3–5 simulated days × 4 dev seeds, `~10–20 s` local / `~30 s` Endor)
Uses **ONLY** physiological viability + the **8 fast-horizon fitted behavioral targets** (all strictly inside the 38 fitted set; zero held-out targets read):
* **Hard Viability Filter (instant discard if violated):**
  * `deaths == 0` across all dev worlds
  * `meanEnergyDeficit < 0.45` and `meanWaterDeficit < 0.35`
  * Anti-sedentary floor: `meanDailyKm >= 1.0` AND `pathStraightness >= 0.20` (prevents couch-potato collapse *and* pacing oscillation)
  * `fallbackRate < 0.02`
* **Composite Dev Score $S_{\text{dev}} \in (-\infty, 0]$ (higher is better; `0.0` = inside every wild band):**
  $$S_{\text{dev}} = -\frac{1}{|B|} \sum_{m \in B} w_m \, d_{\text{band}}(y_m, [\ell_m, u_m]) - 0.5 \cdot \overline{\text{energyDeficit}} - 0.5 \cdot \overline{\text{waterDeficit}}$$
  where $d_{\text{band}}(y, [\ell, u]) = \max(0, (\ell - y)/(u - \ell), (y - u)/(u - \ell))$ is normalized distance outside the cited wild band, evaluated on the fast fitted set $B$:
  * `T-ACT-1` Feeding `[0.33, 0.50]` ($w=1.5$)
  * `T-ACT-2` Travel `[0.12, 0.25]` ($w=1.2$)
  * `T-ACT-3` Grooming `[0.08, 0.18]` ($w=1.2$)
  * `T-ACT-4` Resting (incl. grooming) `[0.30, 0.47]` ($w=1.0$)
  * `T-RNG-4` Adult male day range `[1.5, 3.5] km/day` ($w=1.5$)
  * `T-FOOD-2` Fruit share of feeding `[0.60, 0.78]` ($w=1.2$)
  * `T-PTY-1` Mean party size `[4.5, 9.2]` ($w=1.0$)
  * `T-ENE-2` Lactating female feeding `[250, 370] min/day` ($w=0.8$)

*(Note: In **Arm 2 — Pure Intrinsic Homeostatic RL**, $S_{\text{dev}}$ is computed ONLY for reporting/diagnostic tracking—the training reward uses **zero** field targets! In **Arm 3 — Homeostatic + 38 Fitted Targets**, only the fast fitted targets above enter the outer episode advantage.)*

### Tier 2 — Medium-Horizon & Stress Confirmation Gate (14–30 simulated days × 3 fresh dev seeds, incl. lean-season start)
Run only on Tier-1 winners before promoting a checkpoint:
* Confirms survival and energy stability during lean-fruit months (`startDoy` shifted to dry/lean trough).
* Runs the frozen virtual field observer (`src/field/`) scoring **ONLY the 38 fitted targets** (medium-horizon `T-RNG-1/3`, `T-PAT-1/6`, `T-SOC-9`, `T-HUN-1/2/3/7`) + movement straightness vs. Gombe/Taï.
* Runs **unseen field perturbation trials** via `src/field/experiments.ts`:
  * `playback-stranger` (Wilson et al. 2001): small vs. large male party response separation.
  * `snake-model` (Crockford et al. 2012): alarm-hoo response within 12 m.
  * Plus sudden `drought` (3-day fruit drop) and `remove-alpha` recovery.

### Tier 3 — One-Shot Sealed Final Evaluation (60–365 simulated days × 5 sealed seeds)
Run **ONCE per final experimental arm** at the end of the research campaign using the untouched, hash-verified `src/field/` protocol (`scripts/field-metrics.ts` + `protocolHash()`). Reports exact cold performance across the **104 clean sealed held-out wild targets** (`END`, `RHY`, `ENE`, `FOOD`, `RNG`, `SOC`, `PTY`, `PAT`, `HUN`, `COM`, `IGE`, `BRD`, `INF`, `DEM`, `LET`, `ACT`)!

---

## 3. Rethought Research Direction & Experimental Matrix (*Tiny Lessons*)

### Core Research Question
> **Strip away all 147 hand-written behavioral rules—leaving only conserved ecological physics, egocentric perception, multi-timescale body/memory state, and a score-blind two-stage legal menu. Can a tiny memoryless decision model trained via closed-loop Homeostatic RL learn wild-like chimpanzee behavior, match or outperform hand-written primatology rules on 104 sealed held-out wild targets, and exhibit faster zero-shot/few-shot adaptation to unseen ecological perturbations when backed by language priors?**

### Experiment 1 — Does Wild Behavior Emerge From Homeostasis Alone? (4 Training Arms)
Hold the loop (`M6-W50` physics + `buildLegalRequest` + `<= 256`-token v2 packet) fixed; vary ONLY the learning objective:

| Arm | Training Signal | What It Tests |
| :--- | :--- | :--- |
| **Arm 0: Rules Baseline** | Frozen `M6-W50` hand-written policy (0 learned params) | Human-crafted primatology reference (and exposes its straightness/range-area misses). |
| **Arm 1: Rules BC (Endor)** | Supervised cross-entropy on neutral v2 packets from rules trajectories | Clean replication of the Behavior Cloning ceiling & closed-loop sedentary drift (now with 0% token truncation!). |
| **Arm 2: Pure Homeostatic RL** | **Zero field targets.** Strictly Keramati & Gutkin per-bout drive reduction (`src/rl/reward.ts`) via Endor Soft-Target MPO | **Primary scientific discovery test:** Do wild ranging (`1.5–3.5 km/d`), dawn/dusk rhythm, fruit vs. fallback switching, and social grooming emerge purely from conserving energy, water, sleep, heat, and stress? |
| **Arm 3: Homeostasis + 38 Fitted** | Homeostatic drive reduction + mild episode-end reward on fast **fitted** targets (`T-ACT-1..4`, `T-RNG-4`, `T-FOOD-2`, `T-PTY-1`) — **104 held-out targets sealed** | Can a tiny learned decider **beat hand-written primatology rules** on the 104 unseen wild targets? |

### Experiment 2 — Scaling Down, Model Shape & Semantic Rate-of-Learning
Hold the loop and best RL regime fixed; sweep the **Model Scaling Ladder** and compare **(a) 104 clean held-out targets**, **(b) cost & latency per simulated day**, and **(c) zero-shot & 5-episode adaptation on unseen perturbations** (`snake-model`, `playback-stranger`, `drought`, `remove-alpha`):

| Kernel | Params / Modality | Endor Decision Price | Training Cost (`$7`/GPU-h) | Expected Signature |
| :--- | :--- | :---: | :---: | :--- |
| **Micro-MLP** (`train_mlp.py`) | ~95K numeric tensor | `$0` (in-process) | `$0` (laptop) | Strong in-distribution homeostasis; **zero semantic prior** -> blind zero-shot on unseen snake/playback. |
| `fastino/gliner2.5-decide` | 0.5B encoder (`<=256`-tok packet) | `$0.005`/Mtok (~`$0.003`/sim-day) | `$7`/GPU-h | Smallest language-grounded decider; tests minimum scale for semantic transfer. |
| `mapika/decider-2b` | 1.9B decider (`16k` window) | `$0.007`/Mtok (~`$0.0045`/sim-day) | `$7`/GPU-h | **Primary candidate:** stronger priors, zero truncation risk, negligible price bump. |
| `vllm-sr/decision-2.0-nox-4b` | 4B decider | `$0.010`/Mtok (~`$0.0064`/sim-day) | `$7`/GPU-h | Mid-scale transfer & sample-efficiency check. |
| `autotrust/jev-v1.1-27b` (zero-shot) | 27B generalist | `$0.042`/Mtok (~`$0.027`/sim-day) | `$0` (eval only) | Generalist zero-shot ceiling -> quantifies the exact *Tiny Lessons* cost/quality crossover. |

### Experiment 3 — "The Body Is the Harness" (Multi-Timescale State Ablations)
Fix the winning trained Endor decider and run controlled ablations on the recurrent state loop:
1. **No Endocrine Dynamics:** Freeze cortisol-stress / affiliation-modulated decay (`endoStates = 0`).
2. **No Spatial / Episodic Memory:** Withhold `mem` lines and remembered out-of-sight fruit trees.
3. **No Event-Driven Gating:** Replace bout-end/interrupt + `kernelGate` with fixed periodic polling (measuring both behavioral degradation and call-count inflation).

---

## 4. Endor 0.9.0 Budget Plan & Throughput Economics

Measured locally on `scripts/v2-bench-vec.ts` (M3 Pro):
* **16 parallel worlds (tensor-only):** `8.0 sim-days` (31,619 decisions) in `23.9 s` -> **`0.33 sim-days/s` (`342x` speedup vs. legacy `ft-field.ts`)**.
* **16 parallel worlds (tensor + `<= 256`-token v2 packets):** `8.0 sim-days` in `28.2 s` -> **`0.28 sim-days/s` (`289x` speedup)**, `0.38%` same-tick concurrent fallback rate, `0%` packet truncation.
* **Endor `0.9.0` Billing Reality:** Idle CPU simulation time between `run.predict()` calls is **free**; only active GPU seconds (`predict`, `forward_backward`, `optim_step`, `save_checkpoint`) bill at `$7.00/GPU-hour` (`$0.00194/GPU-sec`, 60s minimum = `$0.12`/session).
* **Projected Total Stage 4 Budget (Hard-Capped via `SpendGuard`):**
  * **Phase 4A (Laptop Micro-MLP Kill-Test, 20–40 iterations):** **`$0.00`** — validates homeostatic reward shaping and proves sedentary collapse is solved *before* opening an Endor run!
  * **Phase 4B (Endor Base-Model Zero-Shot Eval across 3 models on 1,000 dev rows):** **`< $0.05`**.
  * **Phase 4C (Arm 1 BC baseline + Arm 2 Pure Homeostatic MPO + Arm 3 Homeostasis+Fitted MPO on winning base model):** **`~$6–$15` total** (strictly bounded by `--max-usd` per run, well within existing Endor credits).
  * **Phase 4D (Scaling sweep + perturbation evals + promote winning model to `/v1/systemone`):** **`~$5–$10`**.

---

## 5. Top 5 Open Decisions for the Mandatory Human Review Gate

Before starting Stage 4 execution, confirm or revise these five decisions:

1. **Primary Endor Base Model Priority:** Run `endor_eval.py` across all three (`fastino/gliner2.5-decide`, `mapika/decider-2b`, `vllm-sr/decision-2.0-nox-4b`) first (~`$0.05`), then run the main RL autoresearch loop on **`mapika/decider-2b`** first (recommended: 1.9B, 16k window, `$0.007`/Mtok) before sweeping `0.5B` and `4B`?
2. **RL Warm-Start Policy for Arm 2 (Pure Homeostatic RL):** Should Arm 2 start **completely cold from untouched Endor base weights** (purest scientific claim—zero contact with hand-written rules ever!), or allow a tiny 1-epoch warm-start on uniform/random legal actions so the model outputs calibrated entropy from iteration 0? *(Recommended: **cold from untouched base weights** for pure Arm 2 so zero rules contamination can ever be alleged, plus an optional warm-start ablation only if cold exploration stalls.)*
3. **Dusk/Night Phase Menu Gating (`phaseMenu`):** Keep physical night/dusk menu gating enabled during RL (recommended: mirrors biological circadian darkness constraints and prevents night-foraging reward noise), or test removing `phaseMenu` so the decider must learn night-nesting purely from `light_level` + `sleepiness`?
4. **Hard Stage 4 Dollar Cap:** Approve a staged spend cap of **`$0` for Phase 4A (Micro-MLP kill-test)**, then **`$15` total cap** for Phase 4B–4C Endor `0.9.0` autoresearch (with per-run `SpendGuard` cap of `$3.00`), requiring a second check-in before scaling past `$15`?
5. **Cloudflare Pages `origin/site` Branch:** We kept `origin/site` (`ff6b548b`) as a precaution while pruning the other 126 stale remote branches. Confirm whether `chimpbench.pages.dev` deploys from `site` or `main` (and if `main`, we can delete `origin/site` too!).
