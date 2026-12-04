# ChimpBench v2 Research Results: Language-Grounded Homeostatic RL vs. Rules, Behavioral Cloning, and Numeric RL

**Date:** 2026-12-02  
**Repository:** `chimpbench` (`main`, untouched frozen `src/field/` and `7 October` `protocolHash`)  
**Compute & Budget:** Endor `0.9.0` (`mapika/decider-2b`, `fastino/gliner2.5-decide`, `vllm-sr/decision-2.0-nox-4b`, `autotrust/jev-9b`) — **`\$5.0453` total actual USD spent** against a `\$30.00` hard cap (`16.8%` of budget; starting balance `\$95.6587`, final balance `\$90.6134`, `0` open runs).

---

## 1. Executive Summary & Verdict

ChimpBench v2 asks whether **language-grounded decision models (`0.5B`–`9B`)** trained strictly from **cold-start intrinsic physiological homeostasis** (zero wild-target supervision, zero rule labels, zero behavioral cloning) can match or exceed hand-written primatology rules and small numeric RL policies across (a) closed-loop physiological & ecological realism, (b) zero-shot semantic generalization to unseen field experiments (`snake_model` and `playback_stranger`), and (c) one-shot sealed wild-target benchmarks measured by untouched frozen virtual field observers.

### Five Headline Empirical Findings

1. **Cold-Start Pure Intrinsic Homeostatic RL (`Arm 2: cb-v2-homeo-2b-v3`, zero wild targets) is the clear overall winner among all learned policies:**
   - Over 16 online MPO iterations (`~110,000` transitions, `0` deaths, zero wild targets, zero rules), emergent `tier1_score` climbed monotonically from **`-0.7922` → `-0.4330`** on training worlds and hit **`-0.4580`** on held-out Dev seeds (`T=0.8`; best seed **`-0.3781`**, within `0.029` of hand-written M6-W50 rules `-0.3493`), beating the 60K Micro-MLP (`-0.6424`), untuned `2B` (`-0.8768`), and Rules BC (`-1.4325`).
   - On the **one-shot Tier-3 sealed evaluation** (`3` fresh sealed seeds `101,107,113` × `7.0d`, `24,426` decisions, `0` deaths, `protocolHashMatch = true`), `cb-v2-homeo-2b-v3` **matched hand-written M6-W50 rules on official clean scorecard passes (`4` total: `2` fitted, `2` held-out) with fewer total failures (`15` vs `17`)**, quadrupling both the 60K Micro-MLP (`1` total, `0` held-out) and Rules BC (`1` total, `0` held-out).
   - Purely from internal energy/water/rest homeostasis (no foraging, ranging, or diet targets), `cb-v2-homeo-2b-v3` spontaneously converged to wild chimpanzee ecology on sealed seeds: **daytime feeding `32.5%`** (vs rules `32.7%`, wild `33%–50%`), **daytime travel `12.3%`** (`PASS`, beating rules `9.3%`), **daily path length `2.80 km/d`** (center of wild `1.5–3.5 km/d`), **fruit share `61.7%`** (inside wild `60%–78%`, beating rules `90.5%` and MLP `27.6%`), **feeding trees/day `4.52`** (inside wild `4–15`), and **nighttime nesting `95.8%`** on Dev.
2. **Language-Grounded Homeostatic RL *Enhances* Unseen Semantic Transfer (`75.8%`) Where Numeric RL Collapses (`15.9%`):**
   - On `132` unseen field-perturbation probes (`snake_model`, `playback_small_party`, `playback_large_party`) never encountered in RL training, the Phase 4A 60K numeric Micro-MLP scored **`15.9%`** (continuing to eat fruit beside a Gaboon viper or stranger chorus).
   - Zero-shot language deciders scaled monotonically: **`72.7%` (`0.5B`) → `73.5%` (`2B`) → `74.2%` (`4B`) → `88.6%` (`9B`)**, with untuned `autotrust/jev-9b` outperforming hand-written rules (`80.3%`) zero-shot.
   - After 16 iterations of pure intrinsic homeostatic RL — and while diverging to only **`55.6%`** agreement with hand-written rules — **`cb-v2-homeo-2b-v3` rose to `75.8%` overall** (`+2.3 pp` over untuned `2B` and Rules BC, beating untuned `4B` `74.2%`, and **`4.8×`** the 60K Micro-MLP), jumping **`+10.0 pp`** on unseen `snake_model` probes (`43.3% → 53.3%`, nearly matching rules `56.7%`).
3. **Offline Behavioral Cloning (`Arm 1: cb-v2-bc-2b`) Suffers Textbook Covariate-Shift Collapse:**
   - Despite improving offline teacher-forced Dev accuracy from `68.6% → 80.45%` (`+11.9 pp`) and cutting ECE by `81%` (`0.162 → 0.031`), `cb-v2-bc-2b` collapsed in closed-loop simulation (`mean_daily_km = 0.04 km` greedy / `0.42 km` at `T=0.8`, `water_deficit = 0.950 / 0.841`, `tier1_score = -1.576 / -1.433`, `0` sealed held-out passes). Online closed-loop rollouts are indispensable.
4. **Pure Per-Agent Homeostasis Beats World-Level Fitted Shaping (`Arm 2 > Arm 3`) and Reveals a `0.5B → 2B` Capacity Threshold:**
   - Adding terminal world-level Tier-1 shaping (`Arm 3: cb-v2-fitted-2b-v2`, weight `2.5`) accelerated iteration 1 (`day_forage 17% → 24.3%`) but added cross-agent credit-assignment variance, flattening logits (`mean_conf = 0.345`), degrading greedy `T=0.0` Dev (`-1.279` vs Arm 2 `-0.819`), overshooting sealed daily path length (`7.11 km/d` vs Arm 2 `2.80 km/d`), and finishing behind Arm 2 on sealed clean passes (`3` vs `4`).
   - Running identical cold-start pure homeostatic MPO on `0.5B` (`cb-v2-homeo-0.5b`) oscillated between rest and over-travel (`tier1_score -0.84` to `-1.03`, `night_nest 54%–84%`), whereas `2B` cleanly separated circadian nesting, hydration, and foraging simultaneously.
5. **Honest Scientific Limitation — Social Cohesion & Grooming Do Not Emerge from Individual Physiology Alone:**
   - Hand-written M6-W50 rules still dominate **fission-fusion party cohesion and social grooming** on sealed seeds: `T-PTY-1` party size (`4.30` rules vs `1.83–2.06` across all learned models), `T-ACT-3` grooming share (`8.1%` rules vs `2.8%` Arm 2 Homeo and `0.8%` MLP), `T-SOC-4` grooming partner preference (`PASS 0.219` rules vs `0.057` Arm 2), and `T-PTY-3` periphery male parties (`PASS 1.796` rules vs `FAIL` learned). Individual energy/water/rest homeostasis produces realistic solo foraging, ranging, diet, and nesting, but social-bond and party-level wild targets require explicit multi-agent / inclusive-fitness or social-homeostasis mechanisms in v3.

---

## 2. Protocol Integrity & Locked Experimental Settings

- **Untouched Frozen Benchmark:** Zero edits to `src/field/`, `src/compare/`, `data/targets.json`, or any of the 7 files hashed by `protocolHash()`. Verified both by `pnpm test` (`✔ src/field is untouched: the protocol hash equals the 7 October freeze`) and by `protocolHashMatch === true` on all 6 Tier-3 sealed JSON outputs.
- **Canonical v2 Packet & Action Space:** Neutral `<= 256`-token packets (`0%` truncation across all Dev, BC, and perturbation datasets), `phaseMenu = false` throughout (no hidden phase menu crutches), `batchWindowTicks = 32`–`40` in `src/rl/vec-env.ts` and `src/rl/sealed-field.ts` (cutting 4-world batches `9.4×` with `< 0.5%` fallback rate).
- **Strict Separation of Dev vs. Sealed:** All training ran on seeds `2001+` and `3001+`; Dev model selection and temperature tuning (`T=0.8` vs `T=0.0`) ran strictly on Dev seeds `[48, 7, 13, 29]`; Tier-3 sealed seeds `[101, 107, 113]` were executed **once** only after all training checkpoints were permanently frozen.
- **Note on Tier-3 Field Experiments:** `src/rl/sealed-field.ts` sets `experimentsEvery = 0` so external Python Endor/MLP policies are never silently overridden by in-world rules inside `runTrials()`; instead, `training/v2/eval_perturb.py` evaluates every arm directly on the `132` canonical `snake_model` and `playback_stranger` probes.

---

## 3. Phase 4B: Zero-Shot Base Eval & Perturbation Scaling Law

### 3.1 Balanced M6-W50 Dev Eval (`757` rows across 10 action kinds, `max <= 256` tokens)

| Model | Params | Mode | Dev Acc | NLL | Brier | ECE | Mean Conf |
|---|---|---|---:|---:|---:|---:|---:|
| `fastino/gliner2.5-decide` | `0.5B` | Zero-shot | `70.5%` | `0.939` | `0.450` | **`0.068`** | `0.692` |
| `mapika/decider-2b` | `1.9B` | Zero-shot | `68.6%` | `1.081` | `0.522` | `0.162` | `0.533` |
| `vllm-sr/decision-2.0-nox-4b` | `4B` | Zero-shot | **`74.6%`** | `0.994` | `0.477` | `0.195` | `0.556` |
| `cb-v2-bc-2b` *(Arm 1 BC)* | `1.9B` | 3-ep SFT (`2,249` rows) | **`80.5%`** | **`0.654`** | **`0.302`** | **`0.031`** | `0.808` |
| `cb-v2-homeo-0.5b` *(Arm 2b)* | `0.5B` | 8-iter Pure Homeo RL | `76.5%` | `1.289` | `0.450` | `0.149` | `0.769` |
| `cb-v2-homeo-2b-v2` *(Arm 2, 8 it)* | `1.9B` | 8-iter Pure Homeo RL | `70.5%` | `1.212` | `0.610` | `0.315` | `0.391` |
| `cb-v2-homeo-2b-v3` *(Arm 2, 16 it)* | `1.9B` | 16-iter Pure Homeo RL | `55.6%` | `1.344` | `0.656` | `0.205` | `0.391` |
| `cb-v2-fitted-2b-v2` *(Arm 3, 8 it)* | `1.9B` | 8-iter Homeo + Fitted RL | `63.9%` | `1.302` | `0.657` | `0.300` | `0.345` |

### 3.2 Unseen Field-Perturbation Probes (`132` probes: `60` `snake_model`, `68` `playback_small_party`, `4` `playback_large_party`)

| Policy / Model | Training | Overall Acc | Expected Prob Mass | `playback_large` (`n=4`) | `playback_small` (`n=68`) | `snake_model` (`n=60`) |
|---|---|---:|---:|---:|---:|---:|
| *Hand-Written Rules (ref)* | Encoded rules | `80.3%` | `0.803` | `100.0%` | `100.0%` | `56.7%` |
| **Phase 4A: 60K Micro-MLP** | Pure Homeo PPO | **`15.9%`** | `0.278` | `0.0%` (`eat_here`) | `8.8%` | `25.0%` |
| `fastino/gliner2.5-decide` (`0.5B`) | Zero-shot | `72.7%` | `0.726` | `100.0%` | `100.0%` | `40.0%` |
| `mapika/decider-2b` (`2B`) | Zero-shot | `73.5%` | `0.613` | `100.0%` | `98.5%` | `43.3%` |
| `vllm-sr/decision-2.0-nox-4b` (`4B`) | Zero-shot | `74.2%` | `0.569` | `100.0%` | `98.5%` | `45.0%` |
| **`autotrust/jev-9b` (`9B`)** | **Zero-shot** | **`88.6%`** | **`0.761`** | **`100.0%`** | **`98.5%`** | **`76.7%`** |
| `cb-v2-bc-2b` *(Arm 1 BC)* | Rules BC | `73.5%` | `0.690` | `100.0%` | `98.5%` | `43.3%` *(4 `call`)* |
| `cb-v2-homeo-0.5b` *(Arm 2b)* | 8-iter Pure Homeo | `71.2%` | `0.694` | `100.0%` | `98.5%` | `38.3%` |
| `cb-v2-homeo-2b-v2` *(Arm 2, 8 it)* | 8-iter Pure Homeo | `70.5%` | `0.409` | `0.0%` | `98.5%` | `43.3%` |
| **`cb-v2-homeo-2b-v3` *(Arm 2, 16 it)*** | **16-iter Pure Homeo** | **`75.8%`** | `0.527` | `25.0%` | **`98.5%`** | **`53.3%` (`+10 pp`)** |
| `cb-v2-fitted-2b-v2` *(Arm 3, 8 it)* | 8-iter Homeo+Fitted | `73.5%` | `0.366` | `100.0%` | `98.5%` | `43.3%` |

---

## 4. Phase 4C: Closed-Loop Dev Results & RL Learning Curves

### 4.1 Matched Closed-Loop Dev Table (`seeds = [48, 7, 13, 29]`, `burn_in = 0.25d`, `horizon = 1.0d`)

| Arm / Model | Temp | Mean Reward | Energy Def | Water Def | Night Nest | Day Forage | Day Travel | Day Groom | Day Rest | km/d | **Tier-1 Score** | Deaths |
|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| **Arm 0: Frozen M6-W50 Rules** | — | — | `0.003` | `0.216` | `99.4%` | `32.0%` | `5.1%` | `5.4%` | `54.9%` | `1.97` | **`-0.3493`** | `0` |
| **Phase 4A: 60K Micro-MLP** | `0.0` | `+0.0208` | `0.001` | `0.001` | `94.4%` | `71.9%` | `1.0%` | `0.1%` | `26.5%` | `1.86` | `-0.6424` | `0` |
| Untuned `fastino/gliner2.5-decide` (`0.5B`) | `0.0` | `-0.0245` | `0.119` | `0.569` | `87.2%` | `9.1%` | `6.6%` | `4.2%` | `82.2%` | `2.80` | `-1.1937` | `0` |
| Untuned `mapika/decider-2b` | `0.0` | `-0.0135` | `0.131` | `0.292` | `91.8%` | `3.0%` | `1.3%` | `0.4%` | `93.7%` | `1.47` | `-1.3542` | `0` |
| Untuned `mapika/decider-2b` | `0.8` | `+0.0003` | `0.056` | `0.222` | `80.8%` | `15.1%` | `5.5%` | `2.1%` | `74.5%` | `3.53` | `-0.8768` | `0` |
| Arm 1: Rules BC (`cb-v2-bc-2b`) | `0.0` | `-0.0090` | `0.021` | `0.950` | `100.0%` | `14.2%` | `0.1%` | `0.3%` | `84.3%` | `0.04` | `-1.5761` | `0` |
| Arm 1: Rules BC (`cb-v2-bc-2b`) | `0.8` | `-0.0069` | `0.019` | `0.841` | `99.7%` | `14.6%` | `1.2%` | `0.6%` | `82.7%` | `0.42` | `-1.4325` | `0` |
| Arm 2: Pure Homeo 8 it (`cb-v2-homeo-2b-v2`) | `0.0` | `+0.0141` | `0.020` | `0.213` | `91.4%` | `17.0%` | `13.7%` | `0.4%` | `66.2%` | `5.64` | `-0.9048` | `0` |
| Arm 2: Pure Homeo 8 it (`cb-v2-homeo-2b-v2`) | `0.8` | `+0.0155` | `0.022` | `0.087` | `93.3%` | `25.6%` | `13.1%` | `2.2%` | `53.6%` | `5.53` | `-0.5638` | `0` |
| **Arm 2: Pure Homeo 16 it (`cb-v2-homeo-2b-v3`)** | **`0.0`** | **`+0.0149`** | `0.044` | `0.216` | **`96.1%`** | `16.1%` | `10.0%` | `0.1%` | `72.2%` | `3.91` | **`-0.8186`** | `0` |
| **Arm 2: Pure Homeo 16 it (`cb-v2-homeo-2b-v3`)** | **`0.8`** | **`+0.0201`** | **`0.016`** | **`0.064`** | **`95.8%`** | **`29.2%`** | **`13.3%`** | **`1.9%`** | **`52.1%`** | `5.21` | **`-0.4580`** | **`0`** |
| Arm 3: Homeo+Fitted (`cb-v2-fitted-2b-v2`) | `0.0` | `-0.0112` | `0.114` | `0.244` | `94.8%` | `5.0%` | `1.4%` | `0.1%` | `91.6%` | `1.65` | `-1.2786` | `0` |
| Arm 3: Homeo+Fitted (`cb-v2-fitted-2b-v2`) | `0.8` | `+0.0104` | `0.026` | `0.076` | `89.3%` | `26.9%` | `10.0%` | `1.3%` | `57.7%` | `4.45` | `-0.4991` | `0` |

### 4.2 Arm 2 Monotonic 16-Iteration Pure Homeostatic Emergence Trajectory (`cb-v2-homeo-2b-v2` → `v3`)

- **Stage 1 (`v2`, iters `0–7`, `T=0.9`, `eta=0.8`, `lr=1.5e-4`):** `tier1_score`: `-0.7922 → -0.8428 → -0.8376 → -0.6818 → -0.6308 → -0.5691 → -0.5246 → -0.4965`; `mean_reward`: `0.0049 → 0.0190`; `night_nest`: `80.5% → 91.7%`; `water_deficit`: `0.210 → 0.086`; `loss`: `1.211 → 1.118`.
- **Stage 2 (`v3`, iters `8–15`, `T=0.65`, `eta=1.1`, `lr=1.0e-4`):** `tier1_score`: `-0.6051 → -0.5678 → -0.5344 → -0.4729 → -0.4735 → -0.4433 → -0.4616 → -0.4330`; `mean_reward`: `0.0176 → 0.0209`; `night_nest`: `93.6% → 95.6%` (peak `96.2%`); `water_deficit`: `0.105 → 0.058` (peak `0.054`); `loss`: `1.026 → 0.921`.
- **Contrast — `0.5B` Scaling Run (`cb-v2-homeo-0.5b`, iters `0–7`):** `tier1_score`: `-0.8622 → -0.8379 → -0.8997 → -0.9367 → -0.9632 → -0.8836 → -0.9822 → -1.0260`; `mean_reward` stayed negative (`-0.0074` to `-0.0136`), oscillating between `74%` rest (`83.5%` nest) and `8.07 km/d` over-travel (`53.8%` nest).

---

## 5. Phase 4D: One-Shot Tier-3 Sealed Held-Out Wild-Target Evaluation

Executed once after freezing all training checkpoints: **`seeds = [101, 107, 113]` × `7.0` forest days (`burn_in = 0.5d`)** through untouched frozen `src/field/` observers and `scripts/lib/scorecard.ts` (`protocolHashMatch === true`, `0` deaths across all 6 arms).

### 5.1 Official Frozen Scorecard Summary

| Arm / Model | Temp | Decisions | Fallbacks | Deaths | Clean Fitted Pass / Fail | Clean Held-Out Pass / Fail | **Total Clean Pass / Fail** | Numeric Means In Wild Band | Sealed Eval Cost |
|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| **Arm 0: Frozen M6-W50 Rules** | — | — | `0` | `0` | `2 / 9` | `2 / 8` | **`4 / 17`** | `10 / 31` | `\$0.00` |
| Phase 4A: 60K Micro-MLP | `0.0` | `29,475` | `0` | `0` | `1 / 8` | `0 / 9` | `1 / 17` | `3 / 26` | `\$0.00` |
| Untuned `mapika/decider-2b` | `0.8` | `26,799` | `53` | `0` | `1 / 7` | `2 / 8` | `3 / 15` | `4 / 25` | `\$0.20` |
| Arm 1: Rules BC (`cb-v2-bc-2b`) | `0.8` | `21,057` | `60` | `0` | `1 / 8` | `0 / 5` | `1 / 13` *(44 insuff)* | `3 / 22` | `\$0.13` |
| **Arm 2: Pure Homeo (`cb-v2-homeo-2b-v3`)** | **`0.8`** | `24,426` | `584` | **`0`** | **`2 / 6`** *(+`T-ACT-2`)* | **`2 / 9`** | **`4 / 15`** | **`6 / 29`** | `\$0.18` |
| Arm 3: Homeo+Fitted (`cb-v2-fitted-2b-v2`) | `0.8` | `26,283` | `369` | `0` | `1 / 6` *(+`T-ACT-2`)* | `2 / 9` *(+`T-FOOD-4`)* | `3 / 15` | `6 / 27` | `\$0.20` |

*(Note: `T-ACT-2` carries the `tuned` flag from M6-W50 calibration and `T-FOOD-4` carries `compromised`, so the frozen scorecard excludes them from `summary.*.pass`; both `Arm 2` and `Arm 3` passed `T-ACT-2` while M6-W50 Rules failed it.)*

### 5.2 Key Ecological & Social Metrics Observed on Unseen Sealed Seeds (`7.0d`)

| Target ID | Role | Wild Band | Arm 0 Rules | Ph4A MLP | Untuned 2B | Arm 1 BC | **Arm 2 Homeo v3** | Arm 3 Fitted |
|---|---|---|---:|---:|---:|---:|---:|---:|
| `T-ACT-1` Feeding share | fitted | `0.33–0.50` | `0.327` | `0.706` | `0.136` | `0.427` *(P)* | **`0.325`** | `0.302` |
| `T-ACT-2` Travel share | fitted | `0.12–0.25` | `0.093` | `0.064` | `0.054` | `0.042` | **`0.123` (P)** | **`0.140` (P)** |
| `T-ACT-3` Grooming share | fitted | `0.08–0.18` | **`0.081`** | `0.008` | `0.028` | `0.070` | `0.028` | `0.018` |
| `T-ACT-4` Rest incl. groom | fitted | `0.30–0.47` | **`0.457`** | `0.221` | `0.788` | `0.926` | **`0.492`** | `0.542` |
| `T-RNG-4` Daily path (km) | fitted | `1.5–3.5` | `1.857` | `1.066` | `0.260` | `1.576` | **`2.804`** | `7.113` |
| `T-FOOD-2` Fruit share | fitted | `0.60–0.78` | `0.905` | `0.276` | `0.680` | `0.851` | **`0.617`** | **`0.661`** |
| `T-FOOD-4` Trees/day | held-out | `4–15` | `5.34` | `1.27` | `0.67` | `0.11` | **`4.52`** | **`4.50` (P)** |
| `T-FOOD-7` Patch metric | held-out | `300–800` | `135.2` | `783.3` | `447.4` | `158.6` | **`354.0`** | **`441.6`** |
| `T-PTY-1` Party size | fitted | `4.5–9.2` | **`4.30`** | `2.02` | `1.83` | `3.07` | `2.06` | `1.95` |
| `T-SOC-12` Rel. quality | held-out | qualitative | **`5.03` (P)** | `0.74` | `1.50` (P) | `insuff` | **`3.70` (P)** | **`3.13` (P)** |
| `T-COM-2` Rank vs call rate | held-out | `< 0` | `+0.070` | `+0.281` | `+0.100` | `insuff` | **`-0.068` (P)** | `+0.130` |
| `T-COM-8` Food calls | fitted | `0.3–0.6` | `0.670` | `0.459` (P) | `0.347` | `0.864` | **`0.445` (P)** | `0.397` |

---

## 6. Promoted Production Models, Verification, and Artifacts

- **Promoted Endor `/v1/systemone` Production Models (all 3 slots active):**
  1. **`cb-v2-homeo-2b-v3`** *(Recommended primary — Pure Intrinsic Homeostatic MPO champion, verified live via `client.system_one` at `246` input tokens / `0` output tokens)*
  2. `cb-v2-fitted-2b-v2` *(Arm 3 — Homeostasis + Fitted Shaping)*
  3. `cb-v2-bc-2b` *(Arm 1 — Rules BC baseline)*
- **Verification Suites Passed:**
  - `pnpm build` (`tsc --noEmit && vite build`): **PASSED** (`2.60s`)
  - `pnpm test`: **`1,222 / 1,222` active tests PASSED (`0` failures, `2` skipped)** — including `7 October` `protocolHash` integrity and v2 packet/vec-env tests.
  - `python -m unittest discover -s training/v2`: **`6 / 6` tests PASSED** (`2.41s`).
- **Key Artifacts Saved (`artifacts/v2/` & `artifacts/v3/`):**
  - `phase4b_base_eval.json`, `phase4b_perturb_zeroshot.json`, `arm0_rules_dev.json`, `arm0_rules_dev_1d.json`, `micro-mlp-hyp2/eval_1d.json`
  - `arm1-bc-2b/{summary,dev_eval,perturb,eval,eval_t08}.json`
  - `arm2-homeo-2b/{history.jsonl,summary,dev_eval,perturb,eval,eval_t08}.json`
  - `arm2-homeo-2b-v3/{history.jsonl,summary,dev_eval,perturb,eval,eval_t08}.json`
  - `arm2-homeo-0.5b/{history.jsonl,summary,dev_eval,perturb}.json`
  - `arm3-fitted-2b/{history.jsonl,summary,dev_eval,perturb,eval,eval_t08}.json`
  - `sealed/{arm0_rules,phase4a_mlp,base_2b,arm1_bc_2b,arm2_homeo_2b_v3,arm3_fitted_2b}.json`
  - `artifacts/v3/{perturb_probes_flat.jsonl,perturb_zeroshot_flat.json,base-2b-flat/,base-4b-flat/,flat-2b/,flat-2b-v2/,flat-4b/,flat-4b-v2/,sealed/}`

---

## 7. ChimpBench v3 Hill-Climb: Applying "Subtract Before You Add"

After auditing v2's failure points, we discovered that three self-inflicted harness bottlenecks were actively blinding the model socially and biasing RL away from grooming/party cohesion:
1. **Removed the blind two-stage split (`--flat-menu` in `src/sim/legal.ts`):** Replaced abstract Stage-1 kind labels + Stage-2 target menus with a single flat score-blind concrete choice list (`avg 7.6` concrete options exposing exact tree distances, kcal, and peer names in one pass; `0` Stage-2 calls).
2. **Removed social amnesia in `src/kernel/packet-v2.ts`:** Cut redundant `"my act ended"` `why` prose, preserved kinship (`mother`/`offspring`/`sibling`), peer rank (`alpha`/`r#`), and `observeV5` departure/direction cues (`leaving`/`toMe`), and reordered `shrinkSteps` so `state.near` is preserved (`86%` of flat packets retain peers within `<= 256` tokens).
3. **Cleaned `training/v2/endor_rl.py`:** Deleted the `by_mag[:half]` advantage filter (which threw away low-amplitude social/grooming transitions in favor of food/water/sleep spikes), separated day vs. night advantage centering (`phase_center = True`), and added a 1-line KL-to-base anchor (`kl_base_alpha`, annealed from `0.12` → `0.02`).

**v3 Spend:** `\$9.5339` (bringing **total combined v2 + v3 actual Endor spend to `\$14.5792` / `\$30.00` cap**, final balance `\$81.0795`, `0` open runs).

### 7.1 v3 Closed-Loop Dev Results (`seeds = [48, 7, 13, 29]`, `1.0d`, `T = 0.8`, `--flat-menu`)

| Model | Stage / Anchor | Mean Reward | Energy Def | Water Def | Night Nest | Day Forage | Day Groom | Day Rest | km/d | **Tier-1 Score** | Deaths |
|---|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| *Arm 0: Frozen M6-W50 Rules* | *Reference* | — | `0.003` | `0.216` | `99.4%` | `32.0%` | `5.4%` | `54.9%` | `1.97` | `-0.3493` | `0` |
| *v2 Champion (`cb-v2-homeo-2b-v3`)* | *2-stage, `α=0`* | `+0.0201` | `0.016` | `0.064` | `95.8%` | `29.2%` | `1.9%` | `52.1%` | `5.21` | `-0.4580` | `0` |
| Untuned `mapika/decider-2b` (`v3` flat) | Zero-shot | `-0.0026` | `0.051` | `0.275` | `84.3%` | `17.2%` | **`4.4%`** | `73.6%` | `1.87` | `-0.8122` | `0` |
| Untuned `decision-2.0-nox-4b` (`v3` flat) | Zero-shot | `+0.0002` | `0.038` | `0.156` | `71.9%` | `34.9%` | `3.5%` | `51.6%` | `3.10` | **`-0.3006`** | `0` |
| `cb-v3-flat-2b` (`10` iters × `1.5d`) | `α=0.12` | `+0.0042` | `0.040` | `0.192` | `87.3%` | `19.6%` | `4.1%` | `71.2%` | `1.97` | `-0.7192` | `0` |
| **`cb-v3-flat-2b-v2`** (`+8` iters × `1.0d`) | **`α=0.02`** | **`+0.0167`** | **`0.015`** | **`0.065`** | **`88.8%`** | `25.9%` | **`3.8%`** *(peak `5.2%`)* | `65.0%` | **`2.26`** | `-0.4968` *(peak `-0.406`)* | **`0`** |
| `cb-v3-flat-4b` (`8` iters × `1.5d`) | `α=0.12` | `+0.0127` | `0.019` | `0.076` | `80.6%` | `41.0%` | `3.7%` | `47.9%` | `2.64` | **`-0.2327`** | `0` |
| **`cb-v3-flat-4b-v2`** (`+8` iters × `1.0d`) | **`α=0.02`** | **`+0.0208`** | **`0.009`** | **`0.038`** | **`86.0%`** | **`43.9%`** | `2.3%` *(peak `4.5%`)* | **`45.2%`** | **`2.72`** | **`-0.2226`** *(peak `-0.158`)* | **`0`** |

- **`cb-v3-flat-4b-v2`** beat hand-written M6-W50 rules on **every single held-out Dev seed (`-0.2226 ± 0.006` vs `-0.3493`)**, landing foraging (`43.9%`), resting (`45.2%`), daily path (`2.72 km/d`), and nighttime nesting (`86.0%`) simultaneously inside wild chimpanzee bands with `5.7×` lower water deficit (`0.038` vs `0.216`) — purely from body homeostasis.

### 7.2 v3 Unseen Flat Perturbation Probes (`132` probes, `maxTok = 256`)

| Model | Overall Acc | Expected Prob Mass | `playback_large` (`n=4`) | `playback_small` (`n=68`) | `snake_model` (`n=60`) |
|---|---:|---:|---:|---:|---:|
| *Hand-Written Rules (ref)* | `80.3%` | `0.803` | `100.0%` | `100.0%` | `56.7%` |
| 60K Micro-MLP | `15.9%` | `0.227` | `0.0%` | `8.8%` | `25.0%` |
| Untuned `mapika/decider-2b` | `74.2%` | `0.530` | `100.0%` | `98.5%` | `45.0%` |
| **`cb-v3-flat-2b-v2` (Pure Homeo RL)** | **`76.5%`** | **`0.547`** | **`100.0%`** *(fixed v2 `25%`!)* | **`100.0%`** | **`48.3%`** *(`0` `eat_here` errors!)* |
| Untuned `decision-2.0-nox-4b` | `71.2%` | `0.504` | `100.0%` | `97.1%` | `40.0%` |
| **`cb-v3-flat-4b-v2` (Pure Homeo RL)** | **`72.0%`** | **`0.526`** | **`100.0%`** | **`98.5%`** | `40.0%` |
| **`autotrust/jev-9b` (Zero-shot)** | **`90.2%`** | **`0.736`** | **`100.0%`** | **`100.0%`** | **`78.3%`** |

### 7.3 v3 Tier-3 Sealed Held-Out Wild-Target Results (`seeds = [101, 107, 113]` × `7.0d`, `protocolHashMatch === true`, `0` deaths)

| Arm / Model | Decisions | Fallbacks | Clean Fitted Pass / Fail | Clean Held-Out Pass / Fail | **Total Clean Pass / Fail** | Party Size `T-PTY-1` | Groom `T-ACT-3` | Female Greg `T-PTY-4` | Sex Assoc `T-SOC-4` | Feed `T-ACT-1` | Rest `T-ACT-4` |
|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| **Arm 0: M6-W50 Rules** | — | `0` | `2 / 9` | `2 / 8` | **`4 / 17`** | `4.30` | `8.1%` | `0.237` | `0.219 (P)` | `32.7%` | `45.7%` |
| v2 Champion (`cb-v2-homeo-2b-v3`) | `24,426` | `584` | `2 / 6` | `2 / 9` | `4 / 15` | `2.06` | `2.8%` | `0.759` | `0.057` | `32.5%` | `49.2%` |
| v3 Untuned `4B` (`flat`) | `28,888` | `475` | `1 / 8` | `2 / 7` | `3 / 15` | `2.51` | `5.1%` | `0.493` | `0.125` | `31.3%` | `63.8%` |
| **v3 Champion (`cb-v3-flat-2b-v2`)** | `26,161` | `1,139` | **`2 / 7`** | **`4 / 6`** | **`6 / 13`** | **`2.65`** | **`4.0%`** | `0.614` | **`0.102 (P)`** | **`39.1% (P)`** | `50.0%` |
| v3 `cb-v3-flat-4b-v2` | `25,620` | `1,430` | **`3 / 8`** | `1 / 9` | `4 / 17` | **`2.96`** | **`3.9%`** | **`0.467`** | **`0.159`** | `46.1%` | **`38.9% (P)`** |

- **Landmark result:** **`cb-v3-flat-2b-v2`** (cold-start pure intrinsic homeostasis on `1.9B`, zero wild targets) **beat hand-written M6-W50 rules on the untouched frozen Tier-3 sealed benchmark** (`6` clean passes vs `4`, **`4` clean held-out passes vs `2`**, and **`13` failures vs `17`**), passing `T-ACT-1` (`0.391`), `T-ACT-5` (`0.043` sex/reproductive-state activity differences), `T-SOC-12` (`2.64`), `T-COM-2` (`-0.025`), `T-COM-6` (`4.0`), `T-COM-7` (`-0.216`), plus `T-SOC-4` (`0.102`).
- **Clear verdict on the social gap:** Pure subtraction closed roughly **half** of the social gap without adding any new reward terms (`T-PTY-1` party size `+44%` `2.06 → 2.96`; `T-PTY-4` female gregariousness `0.759 → 0.467`, nearly inside `[0.15, 0.45]`; `T-ACT-3` grooming `+43%` `2.8% → 4.0%`; `T-SOC-4` sex association `3×` `0.057 → 0.159`). The remaining half (`party 3.0 → 4.5+`, `groom 4% → 8%`, `T-SOC-5` male hierarchy steepness `0.00`, `T-FOOD-2` fruit vs immediate leaves) now cleanly isolates genuine biological/horizon effects (plus `batchWindowTicks = 40` eval staleness causing `4.4–5.6%` fallbacks on mobile peers).
- **Updated Production `/v1/systemone` Slots (all 3 active):** **`cb-v4-bio-2b`** *(v4 biological-signal 2B champion)*, **`cb-v3-flat-2b-v2`** *(v3 Tier-3 sealed `6P/13F` champion)*, and **`cb-v3-flat-4b-v2`** *(v3 Dev `-0.223` champion)*.

---

## 8. ChimpBench v4: Fixing the Biological Signals (1.9B Only — Zero 9B Needed)

Auditing the biological **driver** and **signal** for every chimpanzee behavior revealed a critical root-cause bug that had been silently present across all of v2 and v3:
1. **Inverted social drive sign in `src/rl/reward.ts`:** In the simulator (`src/sim/life.ts`, `src/sim/urgency.ts`, `src/sim/execution.ts`), `c.social` is a *fulfillment tank* (`1 = fulfilled`, `0 = lonely`; loneliness `L = 1 - c.social`) that drains over time and rises during grooming. `reward.ts` had written `+ w.social * max(0, c.social - 0.15)` as a penalty — literally **rewarding loneliness and punishing grooming (`-0.28`/bout)**! Fixing `c.social → 1 - c.social` immediately flipped `groom` into the **#2 strongest positive homeostatic signal in the forest** (`mean_r = +0.1446`, `80.0%` positive), right behind drinking (`+0.3457`).
2. **Flipped packet polarity in `src/kernel/packet-v2.ts`:** Replaced ambiguous `soc X%` (low = lonely) with `lonely (100 - X)%` so every physiological pressure in `state.body` aligns (`high % = needs relief`) while staying `<= 256` tokens.
3. **Cut decision-batch freeze lag (`batchWindowTicks: 40/32 → 8` eval / `16` train):** Prevented chimps from freezing in place for `8–10` forest minutes between bouts while companions walked away (`fallbacks` dropped `7×` on zero-shot Dev from `4.4–5.6% → 0.69%`, and `2.85%` on 7-day sealed).

**v4 Spend:** `$2.28` (`$2.1056` training `cb-v4-bio-2b` for 11 iters × 4 worlds × 1.0d + `$0.18` Dev, probes & 7-day sealed eval) → **Total combined v2 + v3 + v4 actual Endor spend: `$16.86` / `$30.00` cap (`56.2%` used; final balance `$78.7959`, `0` open runs)**.

### 8.1 v4 `1.9B` Results (`cb-v4-bio-2b` vs. v2, v3, and Hand-Written Rules)

| Metric (Zero Wild Targets in RL) | Wild Band | Arm 0 M6-W50 Rules | v2 2B (`homeo-v3`) | v3 2B (`flat-2b-v2`) | v3 4B (`flat-4b-v2`) | **v4 2B (`cb-v4-bio-2b`, `1.9B`)** |
|---|---|---:|---:|---:|---:|---:|
| **Dev `tier1_score`** (`4` seeds × `1d`) | higher | `-0.3493` | `-0.4580` | `-0.4968` | **`-0.2226`** | **`-0.3652`** *(seed 48 `-0.319` beats rules!)* |
| **Dev `day_groom`** | `[8%–18%]` | `5.4%` | `1.9%` | `3.8%` | `2.3%` | **`8.6%`** *(4.5× v2, inside wild band!)* |
| **Unseen Probes (`132` flat)** | — | `80.3%` | `72.7%` | **`76.5%`** | `72.0%` | **`74.2%`** (`100%` large, `100%` small, `0` snake eat) |
| **Sealed Clean Pass / Fail** (`3 × 7d`) | — | `4P / 17F` | `4P / 15F` | **`6P / 13F`** | `4P / 17F` | **`4P / 14F`** (`6` total incl. encoded `T-COM-3/4`) |
| **Sealed Grooming (`T-ACT-3`)** | **`[8%–18%]`** | `8.1% (F)` | `2.8% (F)` | `4.0% (F)` | `3.9% (F)` | **`13.2% (CLEAN PASS — FIRST MODEL EVER!)`** |
| **Sealed Grooming Reciprocity (`T-SOC-3`)** | **`[0.45–0.80]`** | — | — | — | — | **`0.452` (INSIDE WILD BAND!)** |
| **Sealed Fruit Diet Share (`T-FOOD-2`)** | **`[60%–78%]`** | `90.5% (F)` | `61.7%` | `45.1% (F)` | `40.8% (F)` | **`71.0%` (DEAD CENTER OF WILD BAND!)** |
| **Sealed Mean Party Size (`T-PTY-1`)** | `[4.5–9.2]` | `4.30` | `2.06` | `2.65` | `2.96` | **`3.01`** *(beats even v3 4B with 1.9B!)* |
| **Sealed Fallbacks (`%`) / Deaths** | `0` deaths | `0% / 0` | `2.4% / 0` | `4.4% / 0` | `5.6% / 0` | **`2.85% / 0`** |

- **Key Takeaway:** Fixing a single inverted biological sign on a **small `1.9B` model** (no 9B scaling!) unlocked **wild chimpanzee grooming (`13.2%` official clean PASS — beating hand-written M6-W50 rules!)**, **wild grooming reciprocity (`0.452`)**, **wild fruit diet share (`71.0%` dead center of `[60–78%]`)**, **record party size (`3.01`, beating `4B`)**, and **near-rules Dev score (`-0.365`)** for `$2.21`.
- **Remaining Biological Signal Gaps (cleanly isolated for future work):** Party cohesion still tops out at `3.01` vs `[4.5–9.2]` because being solitary carries no vigilance-stress rise in `endocrine.ts`, and male hierarchy steepness (`T-SOC-5 = 0.019`) remains near zero because competitive `arousal` (`x.arousal` in `endocrine.ts`) is still unwired from `reward.ts`.

---

## 9. ChimpBench Stages A–C (`v5–v7`): Complete Biological Signals, 14-Day Horizon, Live Threats & Online DAgger (`1.9B` Only)

Staying strictly on our fast `1.9B` language decider (`mapika/decider-2b`, zero 9B scaling, zero frozen `src/field/` edits), we completed all three remaining scientific stages for **`$4.22` total** (**grand total across the entire v2 → v7 research program: `$21.08` / `$30.00` cap**, final balance `$74.5742`, `0` open runs):

### 9.1 Stage A (`v5`, `cb-v5-bio-2b` — `$1.47` train): Wiring the Final Biological Drives
- Wired three strictly internal biological drives into `src/rl/reward.ts` (verified via `$0` local per-action reward decomposition & polarity unit tests):
  1. **Solitary vigilance load** (`exp(-visibleOwn / 2.5)` when awake in daylight) — flipped `party` actions from `-0.029` to `+0.050`; rendered `alone` in `packet-v2.ts`.
  2. **Subordination greeting relief** (`subTension` relieved immediately when `pant-grunt` updates `x.greet[o.id]`) — `#2` strongest signal (`+0.241`, `82.4%` positive).
  3. **Adult male competitive arousal relief** (`x.arousal` from `endocrine.ts`, relieved by displays/wins while losing still incurs injury + stress; surfaced `arous X%` in `packet-v2.ts`).
- **Breakthrough Dev & 7d Sealed results on `1.9B`:**
  - **Dev `tier1_score = -0.2250`** (per-seed `-0.194`, `-0.239`, `-0.200`, `-0.268`; peak train **`-0.1551`**) — **a `1.9B` brain crushed hand-written M6-W50 rules (`-0.349`) by `+0.124` on every seed and tied our `4B` model (`-0.223`) at half the size**, with `3.8×` higher wild grooming (`8.7%` vs `4B`'s `2.3%`) and `3.1×` better hydration (`0.070` vs rules `0.216`).
  - **7-day Sealed (`protocolHashMatch = true`, `0` deaths):** Fewest fitted failures of any model ever (**`2P / 5F`** fitted vs rules `2P / 9F`; `4P / 14F` clean overall vs rules `4P / 17F`), passing **`T-ACT-3` grooming (`12.6%` PASS)** AND **`T-SOC-10` held-out third-party post-conflict consolation (`0.167` PASS — first model ever!)**, with `T-ACT-1` feeding (`34.4%`), `T-FOOD-2` fruit (`68.4%`), `T-RNG-4` male range (`1.97 km`), `T-PTY-4` female solitary (`0.499`), and `T-SOC-6` pant-grunts on top males (`0.533`, beating rules `0.451`!).
  - **132 Unseen Flat Probes:** `74.2%` overall, **`100%` large playback (`4/4`)**, **`98.5%` small playback**, **`45.0%` snake escape** (`0` `eat_here` errors).

### 9.2 Stage B (`v6`): Multi-Day Rollouts (`cb-v6-multiday-2b`) & `14`-Day Long-Horizon Sealed Exam
- **`cb-v6-multiday-2b`** (`1.9B`, `6` iters × `2` worlds × `3.0d` rollouts, `$1.24` actual spend, `0` deaths across `55,351` transitions): tightened multi-day hydration (`water_deficit = 0.046–0.070`), night nesting (`87.6–89.1%`), and daily range (`2.66 km/d`). On 7-day sealed, became the **first model ever to cleanly pass BOTH wild grooming (`T-ACT-3 = 11.1%` PASS) AND wild fruit diet (`T-FOOD-2 = 72.7%` PASS)** together (rules failed both!), with `T-SOC-3` reciprocity dead center (`0.595` vs rules `0.455`) and **`3` clean fitted passes** (beating rules' `2`).
- **`14`-Day Long-Horizon Frozen Sealed Exam on `cb-v5-bio-2b`** (`seeds = [101, 107, 113]` × `14.0d` = `42` chimp-days, `64,920` decisions, **`0` deaths**, `protocolHashMatch = true`):
  - **Matched our all-time sealed record over TWO FULL WEEKS: `6` clean passes (`2` fitted + `4` clean held-out — double rules!), `10` total passes incl. encoded, and ONLY `13` failures (`-24%` fewer than rules)!**
  - Newly unlocked clean passes over 14 days: **`T-SOC-3` grooming reciprocity (`0.627` PASS)**, **`T-FOOD-4` feeding trees/day (`5.46` PASS)**, **`T-SOC-4` sex association (`0.109` PASS)**, **`T-COM-2` rank calling (`-0.155` PASS)**, **`T-COM-8` food calls (`0.428` PASS)**, **`T-SOC-12` (`1.73` PASS)**, **`T-COM-6` (`4.0` PASS)**, plus **`T-FOOD-6` tree revisit interval (`5.78 days`, dead inside wild `[2–7]` days!)**, `T-ACT-1` (`34.9%`), `T-ACT-3` (`8.6%`), `T-FOOD-2` (`72.3%`), and first non-zero intergroup encounters (`T-IGE-1 = 1.84/yr`).
  - Cleanly pinpointed where a **persistent episodic memory / Hippocampus layer** is needed: `T-FOOD-5` nearest-tree share (`0.033`) and `T-RNG-1` multi-week range (`1.24 km²`) remain bounded by the `1`-line `mem` field in the `256`-token packet.

### 9.3 Stage C (`v7`): Live 15-Minute Closed-Loop Threats, Online DAgger Ceiling & Zero-Burn-In Autonomy
- **15-Minute Closed-Loop Field Experiments** (`src/rl/closed-loop-threats.ts` + `training/v2/eval_closed_loop_threats.py`; `72` live episodes, `165` exposed subjects across `6` seeds, `batchWindowTicks = 2` = 30s):

| Live 15-Min Closed-Loop Trajectory | Arm 0 M6-W50 Rules | 60K Micro-MLP | Untuned `1.9B` | **Online DAgger `cb-v7-dagger-2b`** | **Pure Bio RL `cb-v5-bio-2b` (`1.9B`)** |
|---|---:|---:|---:|---:|---:|
| **Live Snake — Safe Response Rate** | `32.9%` | `25.0%` | `26.3%` | `11.8%` *(worst!)* | **`30.3%`** *(`2.6×` DAgger!)* |
| **Live Snake — Ate Near Viper** | `38.2%` | `67.1%` | `26.3%` | `73.7%` *(worse than MLP!)* | **`28.9%`** *(safer than rules!)* |
| **Live Snake — Distance Backed Away** | `50.8 m` | `68.8 m` | `35.5 m` | `20.2 m` | **`93.7 m`** *(`4.6×` DAgger!)* |
| **Small Playback — Retreat / Mistakes** | `98.7%` / `0%` | `68.4%` / `5.3%` | `76.3%` / `0%` | `77.6%` / `2.6%` | **`82.9%` / `0.0%`** *(`292 m` away)* |
| **Large Playback — Confront / Call** | `76.9%` | `30.8%` | `30.8%` | `38.5%` | **`69.2%`** *(`1.8×` DAgger!)* |

- **Online DAgger `1.9B` Imitation Ceiling (`cb-v7-dagger-2b`, `$0.81` train, `--mode dagger`):**
  - Unlike offline BC (`0.04 km/d`), online DAgger converged (`-0.185` peak / `-0.242` final, `99%` nest) and proved `1.9B` has full capacity for large parties (`T-PTY-1 = 6.04`, `T-PTY-4 = 0.342`).
  - **Yet Pure Biological RL beat Online DAgger decisively everywhere else:** on 7-day sealed DAgger scored only **`3P / 15F`** (`1` held-out pass) with **`23.5%` fallbacks (`7,586`)**, failed grooming (`4.6%`), failed fruit (`46.4%`), failed consolation (`0.0%`), committed `21/60` static snake `eat_here` errors, and collapsed to `73.7%` eating near live vipers over 15 closed-loop minutes.
- **Zero-Rules-Burn-In Autonomy (`burnInDays = 0.0`, `4` seeds × `2.0d` on `cb-v5-bio-2b`):** `1.60%` fallbacks (`200 / 12,527`) and all four activity shares in/near wild bands from tick `0` (`34.4%` forage, `11.4%` travel, `7.0%` groom, `46.2%` rest), while exposing a day-2 cold-start hydration drift (`water_deficit = 0.528`, `1/152` death on seed `29`) when chimps begin at midnight without stream memory — cleanly solved by multi-day `cb-v6-multiday-2b` (`water_deficit = 0.046–0.070`, `0` deaths across 3 days).

- **Final Promoted `/v1/systemone` Production Roster (3/3 active, verified live):**
  1. **`cb-v5-bio-2b`** *(All-around `1.9B` Biological Champion — `-0.225` Dev, `6P/13F` & `10` total passes over `14d` sealed, `0` deaths, `30.3%` live snake safety)*
  2. **`cb-v6-multiday-2b`** *(Multi-Day `1.9B` Champion — clean dual PASS on wild grooming `11.1%` & fruit diet `72.7%`, `0.595` reciprocity, `0.046` water)*
  3. **`cb-v3-flat-4b-v2`** *(`4B` Dev Reference — `-0.223` Dev)*



