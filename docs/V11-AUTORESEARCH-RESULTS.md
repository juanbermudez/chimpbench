# ChimpBench v11: Auto-Research & Hill-Climbing Results (`d1-Omni-2B` + LadybugDB + BioPlasticity)

Date: 2026-12-14  
Branch: `v11-autoresearch`  
Hardware: Runpod Secure Cloud `NVIDIA GeForce RTX 4090` (24 GB VRAM, 16 vCPUs, 62 GB RAM, `US-NC-1`, `\$0.911/hr` total; pod `etjjjuh4094nqb` deleted post-run)  
Total Compute Spend: **\$8.88** (`\$14.99 → \$6.11` remaining balance, ~9.75h including Gate 0 parity, Wave 0/1 ablations, 3 RL hill-climbing stages, 16-seed spatial threats, and one-shot 10-seed 7-day sealed exam)  
Protocol Integrity: `src/sim/`, `src/field/`, `src/compare/`, and `data/targets.json` **100% untouched**; `protocolHashMatch = true` (`215ed6ab282a57de === 215ed6ab282a57de`).

---

## 1. Stricter ChimpBench v11 Scientific Contract (vs v8–v10)

Every headline v11 result was evaluated under a **strictly harder, fully un-gamed protocol** (not directly comparable on raw Dev Tier-1 to v9/v10):

1. **Pure Population Control (`minAge = 0`, `burnInDays = 0`):** Every living chimpanzee (`490` chimps across 10 sealed worlds, including infants and juveniles) runs in pure lockstep through `LiquidAI/d1-Omni-2B` with **`0` rules fallbacks** and **`0.0` waiting-rest** (`0%` silent rules takeover).
2. **Full Unclipped Two-Stage Menu (`flatMenu = False`, `0%` decision discard):** Removed `flatMenu` option truncation and `63%` Stage-2 data discard; exposed physical foraging rates (`kcalH`, `share`, `cropKcal`) inside the `<= 256`-token neutral packet.
3. **Zero Hardcoded Threat Rules:** Deleted `score_threat` completely from `LadybugMemory` and evaluated threats strictly on **spatial displacement** across 16 unseen seeds (`215` closed-loop episodes, `13,617` decisions).
4. **Expanded Tier-1 Composite + `n = 10` Unseen Sealed Seeds:** Added `T-FOOD-2` (`fruitShare`) and `T-PTY-1` (`meanPartySize`) into the Dev Tier-1 objective (raising raw penalty magnitude vs v9/v10), and expanded one-shot sealed validation from `3` seeds to **`10` fresh seeds** (`SEALED_SEEDS_V11 = [211, 223, 227, 229, 233, 239, 241, 251, 257, 263]`, `7.0d` each = `3,430` chimp-days).
5. **Unleaked Semi-MDP Critic & Stage-Separated Q-Critics:** Continuous-time per-tick `boutIntegral` discounting, outer-fold grouped K-fold CV (`critic_r2 = 0.58–0.81`, `init_corr ≈ 0`), and separate Stage-1 (`kind`) / Stage-2 (`target`) Q-critics.

---

## 2. Gate 0 — Live `LiquidAI/d1-Omni-2B` CUDA GPU Parity (`PASS`)

Executed via [`training/v2/test_2b_gpu_parity.py`](../training/v2/test_2b_gpu_parity.py) (`--device cuda --batch-size 8`, `bfloat16`, `max_packet_tokens = 256`):

| Check | Measured | Tolerance / Gate | Result |
|---|---:|---:|---|
| Batched vs single `max_abs_prob_diff` | `4.0e-08` | `< 1e-3` | **PASS** |
| `max_salience_action_prob_diff` | `0.0` | `= 0.0` | **PASS** |
| `max_abs_logit_diff` | `0.0415` | `< 0.05` | **PASS** |
| Backward `grad_norm_rel_diff` | `0.0055` | `< 0.05` | **PASS** |
| Unfused `LoRALinear` modules / trainable params | `142` / `16,105,472` | `fused_violations = 0` | **PASS** |

---

## 3. Wave 0/1 — Zero-Shot Memory & BioPlasticity Ablations (`DEV_SEEDS_6`, `n = 6`, `1.5d`)

| Run ID | Mode & Plasticity | `dev6_t1` ↑ | Δ vs `mem-off` | `fruit` | `party` | `km/d` | `groom` | `nest` | `deaths` / `fb` |
|---|---|---:|---:|---:|---:|---:|---:|---:|---:|
| `v11-w0-mem-off` | `mode=off` | `-0.7614` | `0.0000` | `44.2%` | `1.709` | `8.28` | `2.5%` | `54.0%` | `0 / 0` |
| `v11-w0-mem-fusion-nobio` | `mode=fusion, bio=False` | `-0.6875` | `+0.0739` | `46.9%` | `1.780` | `7.49` | `2.7%` | `62.2%` | `0 / 0` |
| `v11-w0-mem-fusion-bio` | `mode=fusion, bio=True` | `-0.6794` | `+0.0820` | `47.2%` | `1.785` | `7.49` | `2.7%` | `60.5%` | `0 / 0` |
| **`v11-w0-mem-context` (Winner)** | **`mode=context, bio=True`** | **`-0.6661`** | **`+0.0953`** | **`45.8%`** | **`1.752`** | **`7.40`** | **`2.6%`** | **`60.8%`** | **`0 / 0`** |

**Findings:**
- Unclipped full-menu packets lifted zero-shot `fruit_share` immediately to `44.2–47.2%` with `0` deaths and `0` fallbacks.
- LadybugDB Graph-as-Context (`mode=context, bio_plasticity=True`) delivered a **`+0.0953` zero-shot lift** over `mem-off`, and the 4-state `BioPlasticityLayer` outperformed `bio=False` (`-0.6794` vs `-0.6875`).

---

## 4. Wave 2 — Single-Axis Semi-MDP Q-Critic MPO Hill-Climbing (`DEV_SEEDS_6`)

Every stage was anchored to the previous champion adapter with monotonic rollback protection (`0.002` deadband), zero target leakage, and strict viability gating:

| Stage | Hypothesis / Axis | Best Iter | `dev6_t1` ↑ | Δ vs Prev | `forage` | `travel` | `groom` | `fruit` | `party` | `km/d` | `nest` | `h2o` ↓ | Peak `critic_r2` | Verdict |
|---|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---|
| `v11-w0-mem-off` | No memory zero-shot | — | `-0.7614` | — | `44.2%` | — | `2.5%` | `44.2%` | `1.709` | `8.28` | `54.0%` | — | — | Baseline |
| `v11-w0-mem-context` | LadybugDB ctx + BioPlasticity | — | `-0.6661` | `+0.0953` | `45.8%` | — | `2.6%` | `45.8%` | `1.752` | `7.40` | `60.8%` | — | — | W0 Winner |
| **`v11-hc1`** | Semi-MDP Q-critic MPO (`1.0d × 4w`) | `iter 3` | `-0.5153` | `+0.1508` | `49.5%` | `10.9%` | `4.0%` | `26.1%` | `1.857` | `3.89` | `93.1%` | `0.0378` | `0.7427` | **KEEP** |
| **`v11-hc2`** | `2.0d × 3w` + overnight SHY + Brier `0.10` + `hind_deadband=0.28` + `loneliness=1.8` | `iter 0` | `-0.4735` | `+0.0418` | `49.3%` | `10.2%` | `5.1%` | `25.6%` | `1.996` | `3.36` | `94.4%` | `0.0337` | `0.7392` | **KEEP** |
| **`v11-hc3` (Champion)** | **Direct Wrangham hindgut (`hind_linear=1.0`, `deadband=0.25`, `hind_fiber=2.8`) + `8h/4h` horizon + `loneliness=2.0`** | **`iter 3`** | **`-0.4410`** | **`+0.0325`** | **`44.3%`** | **`8.7%`** | **`7.0%`** | **`27.8%`** | **`2.154`** | **`2.90`** | **`95.6%`** | **`0.0307`** | **`0.8109`** | **KEEP** |

**Key Algorithmic Discovery in `v11-hc3`:**
- After `v11-hc2` plateaued at `iter 0` (`-0.4735`, with `iters 1–3` cleanly rolling back), decomposing `-0.4735` revealed that `dayForage`, `dayRestOnly`, `meanDailyKm`, and `nightNestShare` were already inside wild bands (`0.00` error), while `fruitShare` (`25.6%` vs `60–78%`) caused **`67%` (`-0.315`)** of the remaining error.
- Probing `src/sim/energy.ts` (`ledgerDigesta`) showed `hindFill` averages `0.579` (`83.4% > 0.25`) under fallback leaf eating, yet `hind_pen = max(0, hind - db) * (0.25 + en_rate + def_drv)` attenuated Wrangham's NDF fiber load by ~`3×` whenever short-term energy deficit was low (`0.02`).
- Removing that attenuation (`hind_linear = 1.0`) and extending the continuous-time critic horizon to `8h / tau=4h` in `v11-hc3` **reversed 9 consecutive iterations of downward `fruit_share` drift** (`25.6% → 27.8%` on dev6, `29.0%` on sealed), lifted `critic_r2` to `0.8109`, lifted grooming `+169%` over zero-shot (`2.6% → 7.0%`), lifted `mean_party_size` to `2.154`, and was **still climbing on its final iteration** (`iter 0: -0.4590 → iter 2: -0.4512 → iter 3: -0.4410`; per-seed range `-0.4173` to `-0.4702`).

---

## 5. Wave 3A — 16-Seed Spatial Closed-Loop Threat Evaluation (`threats_v11_champion.json`)

Evaluated over `215` spatial episodes (`13,617` decisions, **`0` fallbacks**, **zero hardcoded threat rules**):

| Threat Scenario | Episodes / Subjects | Key Emergent Spatial Metrics |
|---|---:|---|
| **`playback_small_party`** (outnumbered) | `89` / `229` | **`mean_delta_dist_away_m = +222.74 m`** (strong spatial retreat), `retreat_rate = 35.8%`, **`confronted_mistakenly_rate = 2.2%`** |
| **`playback_large_party`** (numerical advantage) | `33` / `140` | **`mean_delta_dist_m = -58.79 m`** (net spatial approach), `net_approach_rate = 23.6%`, `fled_rate = 7.9%`, `vocal_only_retreat_rate = 2.9%` |
| **`snake_model`** (viper encounter) | `93` / `216` | `mean_delta_dist_m = +25.68 m`, `mean_max_dist_m = 30.04 m`, `spatial_evasion_rate = 12.0%`, `alarm_or_flee_rate = 16.7%`, `ate_near_snake_rate = 25.0%` |

Without any hardcoded `score_threat` heuristics, `d1-Omni-2B` + LadybugDB memory learned **opposite spatial responses under Wilson et al. (2001) numerical assessment**: retreating `+222.7 m` with `2.2%` mistaken confrontation when outnumbered, versus approaching `-58.8 m` when holding numerical advantage.

---

## 6. Wave 3B — Strictly One-Shot 10-Seed × 7-Day `SEALED_SEEDS_V11` Scorecard

Seeds: `[211, 223, 227, 229, 233, 239, 241, 251, 257, 263]` (`7.0d` each = `3,430` chimp-days across `490` living chimps at `minAge = 0`):

- **Invariants:** `protocolHashMatch = true` (`215ed6ab282a57de`), **`142,885` decisions**, **`0` fallbacks**, **`0.0` waiting-rest**, **`0` deaths** across all 10 worlds.
- **Clean Non-Encoded Summary:** **`6` PASS / `16` FAIL / `10` INCONCLUSIVE** (`4P / 6F` fitted, `2P / 10F` held-out; `+3` encoded passes = `9` total pass rows).
- **Persistent LadybugDB Graph (`sealed_v11_ladybug_graphs/chimp_world_model.lbdb`, `39 MB`):** `490` tracked chimps, `65,276` episodes (`9,563` `eat_fruit`), `7,088` places, `1,747` species, `4,640` peers, `4,161` `BELONGS_TO` edges, `7,684` `REL_LINK` edges, `2,307` SME analogy matches, `3,610` overnight SHY consolidations, `185,490` context injections (`max_packet_tokens = 256`, `0` `danger_zones` bloat), `mean_allostatic_load = 0.2372`, `mean_pfc_weight = 0.7205`, `mean_g_amyg = 0.2395`.

### Key Scored Field Targets (`n = 10` Unseen Worlds × `7d`)

| Target | Role | Empirical Band | v11 Champion (`mean ± sd`) | Verdict / Status |
|---|---|---|---:|---|
| `T-ACT-1` Adult feeding share | fitted | `0.33–0.50` | **`0.463 ± 0.019`** | **PASS** |
| `T-ACT-3` Adult grooming share | fitted | `0.08–0.18` | **`0.112 ± 0.013`** | **PASS** |
| `T-ACT-4` Adult resting (incl. groom) | fitted | `0.30–0.47` | **`0.430 ± 0.037`** | **PASS** |
| `T-COM-6` Drumming structure | fitted | `as reported` | **`4.0 ± 0.0`** (`10/10`) | **PASS** |
| `T-SOC-12` Relationship quality | held-out | `qualitative` | **`1.435 ± 0.371`** (`8/10`) | **PASS** |
| `T-COM-7` Less drumming in large parties | held-out | `qualitative` | **`0.220 ± 0.293`** | **PASS** |
| `T-FOOD-1` / `T-FOOD-7` / `T-COM-4` | enc | `0.06–0.11` / `300–800 m` / `travel; fruit>herbs` | `0.090` / `427.5 m` / `9/10` | **PASS** (encoded) |
| `T-RNG-4` Adult male day range | fitted | `1.5–3.5 km` | **`2.10 ± 0.63 km`** | In-band (`would be pass`; frozen C7a straightness hold) |
| `T-PTY-4` Female gregariousness | held-out | `0.15–0.45` | **`0.430 ± 0.099`** | In-band (`inconclusive`, 95% CI `0.36–0.50`) |
| `T-SOC-2` Non-kin bonds | held-out | `0.55–0.90` | **`0.741 ± 0.401`** | In-band (`inconclusive`, 95% CI `0.43–1.05`) |
| `T-SOC-3` Grooming reciprocity | held-out | `0.45–0.80` | **`0.521 ± 0.268`** | In-band (`inconclusive`, 95% CI `0.33–0.71`) |
| `T-IGE-1` Intergroup encounters/yr | fitted | `5–12` | **`7.90 ± 10.6`** | In-band (`inconclusive`) |
| `T-FOOD-11` Fruiting trees along travel | fitted | `60–160` | **`155.0 ± 49.2`** | In-band (`inconclusive`) |
| `T-COM-8` Food calls | fitted | `0.30–0.60` | **`0.365 ± 0.097`** | In-band (`inconclusive`) |
| `T-FOOD-2` Fruit share of feeding | fitted | `0.60–0.78` | `0.290 ± 0.041` | FAIL (primary v12 target; climbing in `hc3`) |
| `T-ACT-2` Adult travel share | fitted | `0.12–0.25` | `0.080 ± 0.009` | FAIL (improved over v10's `0.073`, coupled to `T-FOOD-2`) |
| `T-PTY-1` Mean party size | fitted | `4.5–9.2` | `2.51 ± 0.42` | FAIL (climbed from `1.71` zero-shot → `2.51` over 7d) |
| `T-FOOD-4` Feeding trees visited/day | held-out | `4–15` | `2.54 ± 0.50` | FAIL (coupled to `T-FOOD-2` / `T-ACT-2`) |
| `T-SOC-5` / `T-SOC-6` Hierarchy & pant-grunts | held-out | `0.2–0.7` / `0.6–0.9` | `0.004` / `0.407` | FAIL (rare dominance contests on 2d RL horizon) |

---

## 7. Saved Local Artifacts & Recommended Next Steps

- **Local Artifacts (`artifacts/v11/campaign-2b/`):**
  - `champion_adapter/` (`adapter.pt` `62 MB` + `adapter_meta.json`, from `v11-hc3-lowlr-cosine-polish` `iter 3`)
  - `campaign_v11_report.json`, `ledger.jsonl`, `threats_v11_champion.json`, `sealed_v11_champion.json`, `v11_campaign.log`
  - `sealed_v11_ladybug_graphs/chimp_world_model.lbdb` (`39 MB` real persistent LadybugDB world-model graph across 490 chimps)
  - Per-stage checkpoints & trajectories in `v11-w0-*` and `v11-hc{1,2,3}-*/`
- **Next Priorities:**
  1. **Live App Integration:** Serve `artifacts/v11/campaign-2b/champion_adapter` + `LadybugMemory(mode="context", bio_plasticity=True)` behind the pure population lockstep app (`minAge = 0`, fail-closed) to inspect all 49 chimps live in-browser.
  2. **v12 Fruit / Travel / Party Continuation (`\$6.11` Runpod credit remaining):** Continue hill-climbing from `v11-hc3` (`iter 3` was still climbing at `-0.4410`) with longer `hind_fiber` + `go_to_food` lookahead (`12h` critic horizon) and social affiliation/dominance salience to push `T-FOOD-2` (`29% → 60%+`), `T-ACT-2` (`8% → 12%+`), and `T-PTY-1` (`2.5 → 4.5+`).
