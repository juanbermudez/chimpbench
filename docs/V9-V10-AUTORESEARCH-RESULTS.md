# ChimpBench v9 & v10: Auto-Research & Hill-Climbing Results (`d1-Omni-2B` + LadybugDB)

Date: 2026-12-12 / 2026-12-13  
Hardware: Runpod Community Cloud `NVIDIA GeForce RTX 4090` (24 GB VRAM, 14 vCPUs, 75 GB RAM, `\$0.34/hr`; pod `h3fq8mat3azu4y` deleted post-run)  
Total Compute Spend: **\$4.41** across both full v9 (5.5h) and v10 (4.7h) campaigns (**\$14.99** remaining balance)  
Protocol Integrity: `src/sim/`, `src/field/`, `src/compare/`, and `data/targets.json` untouched; `protocolHashMatch = true` on every 7-day sealed exam.

---

## 1. Key Scientific & Algorithmic Discoveries

1. **Root-Cause Fix of the Potential-Difference Telescoping Bug (`+0.374` → `0.000` State Confounding):**
   - Diagnosed why earlier homeostatic MPO runs (`v8a`, `v8b`, `v9-hc1/hc2`) peaked at iter 1 and regressed on later iterations: `computeHomeostaticReward` uses $r_t = D(s_{t-1}) - D(s_t)$, whose discounted return telescopes to $G_t = +D(s_{t-1}) - (1-\gamma)\sum \gamma^k D(s_{t+k}) - \gamma^{T-t} D(s_T)$. Without a state-value baseline, `corr(adv, D(s_{t-1})) = +0.3739` — severely dehydrated/hungry chimps received positive advantages regardless of action quality, while healthy chimps were penalized.
   - Replaced with **v9.2 Continuous-Time Fixed-Horizon Ridge Critic (`compute_critic_advantages`)** in [`training/v2/d1_rl.py`](../training/v2/d1_rl.py): exponentially-weighted mean future physiological suffering rate over the next $H \in [4, 6]$ simulated hours (zero finite-horizon truncation bias) minus an out-of-sample 5-fold cross-fitted Ridge critic $\hat{V}(s_t)$ over conserved internal body features (out-of-sample **$R^2 = 0.55–0.80$**, **`corr(A_t, initial_cost) ≈ 0.000`**).
2. **Wild Primate Fat-Reserve Set-Point (`relReserve`) & Wrangham Gut-Ceiling Bottleneck (`gut_bloat`):**
   - Exposed strictly conserved internal body reserves (`relReserve`, `hunger`, `gutFill` — already shown in the chimp's own decision packet) in [`src/rl/bio-meta.ts`](../src/rl/bio-meta.ts).
   - Setting a wild fat/glycogen reserve set-point (`0.55 → 0.75`) plus digestive gut-ceiling penalty (`max(0, gutFill - 0.50) * res_gap`) eliminated the `Math.max(0, -relRes)` cliff that previously rewarded sitting on fibrous ground leaves over traveling to ripe fruit crowns and water holes.
3. **Ladybug v9 Neurosymbolic World Model & Selective Threat-Gated Fusion ([`training/v2/ladybug_memory.py`](../training/v2/ladybug_memory.py)):**
   - Fixed all `Kind` names to match `src/decide/facts.ts`, split `eat_here` into `eat_fruit` (tree) vs `eat_leaves` (ground), added full biological relief credit (`drink`, `nest`, `keep_with_party`, `greet_or_appease`, `escape`), and added **drive-relevance gating** (eliminating spurious `+2.0` `thirsty → groom` habits).
   - Added **`mode="threat_fusion"`**: keeps $\lambda = 0.0$ during calm foraging/social life (preserving `2B`'s nuanced graph-as-context reasoning) and activates bounded symbolic hazard fusion ($\lambda_{\text{threat}} = 0.95$) strictly during active acute viper/stranger threats — distinguishing viper avoidance from small-party (`<3M`) stranger retreat and large-party (`>=3M`) confrontation.
4. **Champion-Anchored Trust-Region KL + Optimizer Reset on Monotonic Rollback ([`training/v2/d1_omni_backend.py`](../training/v2/d1_omni_backend.py)):**
   - Anchoring MPO's KL term to the current champion LoRA state (`ref_weights()`) instead of the `-0.7172` zero-shot base, resetting AdamW moments on `load_adapter()`, and rolling back degraded iterations produced **four consecutive monotonic record promotions** (`v92-hc1 → v92-hc2 → v92-hc4 → v10-hc1`).

---

## 2. Four-Generation Progression (`d1-Omni-2B` vs Baselines)

| System / Champion | Dev Tier-1 (1d / 2d) ↑ | Water Deficit ↓ | Night Nest Share ↑ | 7d Sealed Travel (`T-ACT-2`) | Live Snake Safe ↑ | Small-Party Retreat ↑ | Large-Party Confront ↑ | 7d Frozen Sealed Clean (All / Fit / Held) | Deaths |
|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| M6-W50 Handcrafted Rules | `-0.2119` (1d) | `0.0475` | `98.6%` | `5.4%` (1d) | `32.9%` | — | — | — | `0` |
| Endor `cb-v5-bio-2b` (1.9B) | `-0.2250` (1d) | — | — | — | `30.3%` | `82.9%` | — | — | `0` |
| Endor `cb-v3-flat-4b-v2` (4B) | `-0.2226` (1d) | — | — | — | — | — | — | — | `0` |
| `2B v8a` (MPO, no graph) | `-0.2270` (1d) | `0.2152` | `71.8%` | `4.4%` | `21.1%` | `67.1%` | `61.5%` | `4P / 17F` (`2P/8F`, `2P/9F`) | `0` |
| `2B v8b` (Ladybug v8.1 ctx) | `-0.1910` (1d) | `0.1653` | `74.8%` | `4.6%` | `22.4%` | `88.2%` | `53.8%` | `5P / 14F` (`2P/7F`, `3P/7F`) | `0` |
| **`2B v9` (`v92-hc4`, `T=0.85`)** | `-0.1403` (1d) | `0.0563` | `88.4%` | `6.2%` | `67.1%` | **`100.0%`** | `84.6%` | **`8P / 11F`** (`3P/5F`, **`5P/6F`**) | **`0`** |
| **`2B v10` (`v10-hc1`, `T=0.92`)** | **`-0.1161`** (1d) / **`-0.1233`** (2d) | **`0.0443`** | **`90.3%`** | **`7.3%`** | **`68.4%`** | **`100.0%`** | **`92.3%`** | `6P / 12F` (**`4P/5F`**, `2P/7F`) | **`0`** |

---

## 3. Target-by-Target 7-Day Untouched Frozen Sealed Progression (`v8a → v8b → v9 → v10`)

| Target | Split | Empirical Band | `v8a` (no graph) | `v8b` (LB v8.1) | **`v9` (`8P/11F`)** | **`v10` (`6P/12F`, `4P/5F` fit)** |
|---|---|---|---:|---:|---:|---:|
| `T-ACT-1` Adult feeding | fitted | `0.33–0.50` | `0.395` fail | `0.361` fail | **`0.433` PASS** | **`0.460` PASS** |
| `T-ACT-2` Adult travel | fitted | `0.12–0.25` | `0.044` fail | `0.046` fail | `0.062` fail | **`0.073`** fail (`+66%`) |
| `T-ACT-3` Adult grooming | fitted | `0.08–0.18` | `0.111` pass | `0.099` pass | **`0.108` PASS** | **`0.110` PASS** |
| `T-ACT-4` Adult resting | fitted | `0.30–0.47` | `0.469` inco | `0.450` inco | `0.419` inco | **`0.394` PASS** |
| `T-PTY-1` Mean party size | fitted | `4.5–9.2` | `2.694` fail | `2.768` inco | `3.306` inco | **`3.522`** inco (`+31%`) |
| `T-RNG-5` Lactating/male range | held-out | `0.30–0.75` | `0.265` fail | `0.508` pass | **`0.430` PASS** | `0.712` inco (in-band) |
| `T-FOOD-4` Trees visited/day | held-out | `4–15` | `2.967` inco | `2.500` inco | `3.028` inco | **`3.337`** inco (`+33%`) |
| `T-SOC-3` Grooming reciprocity | held-out | `0.45–0.80` | `0.657` inco | `0.793` inco | **`0.617` PASS** | `0.506` inco (in-band) |
| `T-SOC-10` Post-conflict affil. | held-out | `0.10–0.30` | `0.250` fail | `0.107` pass | **`0.150` PASS** | `0.111` inco (in-band) |
| `T-SOC-12` Relationship quality | held-out | qualitative | `0.963` fail | `2.261` pass | **`1.381` PASS** | **`1.790` PASS** |
| `T-COM-6` Drumming structure | fitted | `as reported` | `4.000` pass | `4.000` pass | **`4.000` PASS** | **`4.000` PASS** |
| `T-COM-7` Drumming context | held-out | `< 0` | `+0.045` pass | `+0.097` fail | **`-0.118` PASS** | **`-0.206` PASS** |

Note: On `v10`, `T-RNG-5` (`0.712`), `T-SOC-3` (`0.506`), and `T-SOC-10` (`0.111`) all remained **inside their wild empirical bands**; their 95% intervals widened slightly due to the higher inference sampling temperature (`T = 0.92` vs `v9`'s `T = 0.85`). Thus **`v9` (`v92-hc4-multiday-sleep-critic`, `T=0.85`)** is our overall 7-day sealed champion (`8P / 11F`, `5P / 6F` held-out), while **`v10` (`v10-hc1-gut-efficiency-fruit`, `T=0.92`)** is our Dev (`-0.1161`), hydration (`0.0443`), nocturnal nesting (`90.3%`), fitted activity-budget (`4P / 5F`), and live-threats (`68.4%` snake / `100%` small retreat / `92.3%` large confront) champion.

---

## 4. Saved Local Artifacts
- **v9 Champion (`8P / 11F` 7d sealed):** `artifacts/v9/campaign-2b/champion_adapter/`, `campaign_v9_report.json`, `sealed_v9_champion.json`, `threats_v9_champion.json`, `sealed_v9_ladybug_graphs/chimp_world_model.lbdb` (24 MB, `1,567` places, `824` peers, `17,815` episodes, `6,000` policy rules, `1,064` overnight sleep consolidations).
- **v10 Champion (`-0.1161` Dev, `68.4%` snake / `100%` small / `92.3%` large):** `artifacts/v10/campaign-2b/champion_adapter/`, `campaign_v10_report.json`, `sealed_v10_champion.json`, `threats_v10_champion.json`, `sealed_v10_ladybug_graphs/chimp_world_model.lbdb` (24 MB, `1,748` places, `891` peers, `18,774` episodes, `5,906` policy rules, `1,155` overnight sleep consolidations).
