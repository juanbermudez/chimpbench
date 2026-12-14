# ChimpBench v8: `d1-omni` Closed-Loop RL + LadybugDB Per-Chimp Neurosymbolic World Model

Date: 2026-12-12  
Hardware: Runpod `NVIDIA GeForce RTX 4090` (24 GB VRAM, 15 vCPUs, 86 GB RAM; deleted post-run, total compute ~\$5.56)  
Models: `LiquidAI/d1-omni-600M` (rapid ablation & hill-climb) and `LiquidAI/d1-Omni-2B` (scale-up)  
Protocol Integrity: `src/sim/`, `src/field/`, `src/compare/`, and `data/targets.json` untouched; `protocolHashMatch = true` on every 7-day sealed exam.

---

## 1. Architecture Summary

ChimpBench v8 couples a PyTorch LoRA `d1-omni` closed-loop Soft-Target MPO policy with an embedded **LadybugDB (`ladybug==0.23.1`) per-chimp neurosymbolic world model** that converts score-blind biological deltas and lived experiences into persistent graph memories and symbolic `PolicyRule`s.

### Score-Blind Biological Signal Pipeline
- [`src/rl/bio-meta.ts`](../src/rl/bio-meta.ts): Extracts realized biological state deltas (`dDrive`, `dEnergy`, `dWater`, `dSleep`, `dThermal`, `dInjury`, `dStress`, `dVigilance`, `dDominance`), perceived threat stimuli (e.g. viper / stranger vocalizations), and entity identities (`targetId`, `targetKind`, `relation`) without ever exposing `candidate.score` or `candidate.reason`.
- Opt-in `includeBioMeta?: boolean` (default `false`) added to [`src/rl/vec-env.ts`](../src/rl/vec-env.ts), [`src/rl/sealed-field.ts`](../src/rl/sealed-field.ts), and [`src/rl/closed-loop-threats.ts`](../src/rl/closed-loop-threats.ts).

### Per-Chimp LadybugDB World Model ([`training/v2/ladybug_memory.py`](../training/v2/ladybug_memory.py))
- **Graph Schema (partitioned by `world_idx * 100000 + chimp_id`):**
  - Nodes: `Place` (food trees, water sources, spatial hazard zones), `Peer` (social trust, threat, grooming history, dominance conflict outcomes), `Episode` (salient biological outcomes), `PolicyRule` (`(chimp_id, context_key, action_kind)` symbolic habit weights + confidence).
  - Edges: `EP_PLACE`, `EP_PEER`, `EP_RULE`.
- **Biological Valence & Asymmetric Negativity Bias:** Pain (`dInjury`), acute fear (`dStress`, `dVigilance`), depleted trees, and conflict losses receive higher negative learning weight (`neg_bias = 1.8`, `lr_neg = 0.45` vs `lr_pos = 0.25`) than routine gains.
- **v8.1 Delayed Fruit-Trip Credit Assignment:** `go_to_food` travel bouts burn energy before feeding at the crown. Deferring `Place` / `go_to_food` rule updates via `_open_trip` until the post-arrival `eat_here` bout resolves eliminated false penalties on fruit foraging.
- **Overnight Cypher Sleep Consolidation:** At nightfall, each chimp executes a Cypher aggregation (`MATCH (e:Episode)-[:EP_RULE]->(r:PolicyRule) WHERE e.chimp_id = $cid AND e.consolidated = false ...`) to reinforce multi-episode habits, mark episodes consolidated, decay stale spatial hazards, and periodically `CHECKPOINT;` on-disk `.lbdb` storage.
- **Two Neurosymbolic Coupling Modes:**
  - `mode="context"` (**v8b**): Injects compact personal entity memories & top learned `PolicyRule`s directly into the decision packet.
  - `mode="fusion"` (**v8c**): Adds bounded symbolic log-prior fusion $\log \pi_{\text{ns}}(a \mid s) \propto \log \pi_\theta(a \mid s) + \lambda_{\text{sym}} \psi_{\text{graph}}(a \mid s)$ plus `d1-omni` multi-question neural salience gating (`SALIENCE_QUESTION`).

### Training & Auto-Research Stack
- [`training/v2/d1_omni_backend.py`](../training/v2/d1_omni_backend.py): Unified PyTorch LoRA backend for `LiquidAI/d1-omni-600M` (`LFM2.5-Encoder-350M` + `DecisionHead`) and `LiquidAI/d1-Omni-2B` (`Lfm3SystemOne` + `SlotReader`), single-copy `base_weights()` toggle for exact KL-to-base anchoring, Soft-Target MPO, and optional GHN Brier loss.
- [`training/v2/d1_rl.py`](../training/v2/d1_rl.py): Closed-loop trainer & evaluator (`train`, `eval-dev`, `eval-threats`, `eval-sealed`) reusing bout-level advantages and `mpo_soft_target` from `endor_rl.py`.
- [`training/v2/autoresearch_v8.py`](../training/v2/autoresearch_v8.py): Staged `v8a → v8b → v8c → hill-climb` orchestrator with append-only `ledger.jsonl`.

---

## 2. Headline Comparison Across ChimpBench Generations

| System / Policy | Model / Engine | Ladybug Graph | Dev Tier-1 (1d) ↑ | Dev Groom | Dev km/d | Live Snake Safe ↑ | Small-Party Retreat ↑ | 7d Sealed Clean (P / F) | Deaths |
|---|---|---|---:|---:|---:|---:|---:|---:|---:|
| M6-W50 Handcrafted Rules | Heuristic | off | `-0.3493` | — | — | `32.9%` | — | — | `0` |
| Endor `cb-v5-bio-2b` | LFM 1.9B | off | `-0.2250` | — | — | `30.3%` | `82.9%` | — | `0` |
| Endor `cb-v3-flat-4b-v2` | LFM 4B | off | `-0.2226` | — | — | — | — | — | `0` |
| `d1-omni-600M` `v8a-mpo-off` | 600M LoRA | off | `-0.3249` | `1.8%` | `3.66` | `14.5%` | `38.2%` | `4P / 13F` | `0` |
| `d1-omni-600M` `v8-hc1-brier` | 600M LoRA | context | `-0.3115` | `2.2%` | — | — | — | — | `0` |
| `d1-omni-600M` `v8-hc4-symlambda` | 600M LoRA | fusion (`λ=0.55`, v8.0) | `-0.3217` | `2.8%` | `2.77` | **`48.7%`** | `84.2%` | `3P / 15F` | `0` |
| `d1-Omni-2B` `v8a-mpo-off` | 2B LoRA | off | `-0.2270` | `10.1%` | `2.70` | `21.1%` | `67.1%` | `4P / 17F` | `0` |
| **`d1-Omni-2B` `v8b-mpo-context`** | **2B LoRA** | **context (v8.1)** | **`-0.1910`** | **`8.6%`** | **`2.80`** | `22.4%` | **`88.2%`** | **`5P / 14F`** | **`0`** |

**Key Breakthroughs:**
1. **New All-Time ChimpBench Dev Tier-1 Record (`-0.1910`):** `d1-Omni-2B` + `v8.1` Ladybug Graph-as-Context is the first policy to break `-0.20`, beating M6-W50 rules (`-0.3493`), Endor 1.9B (`-0.2250`), Endor 4B (`-0.2226`), and its own no-graph `2B v8a` baseline (`-0.2270`) with `0` deaths.
2. **Instant Zero-Shot Graph Lift (`+0.0221`):** Attaching the `v8.1` Ladybug graph to the frozen `2B v8a` adapter immediately improved Dev Tier-1 from `-0.2270` to `-0.2049` with zero gradient steps, and co-training pushed it further to `-0.1910`.
3. **Untouched Frozen 7-Day Tier-3 Sealed Exam Gain (`4P/17F → 5P/14F`):** On the untouched Oct 7 `protocolHash()` exam (`3` worlds × `7` days, `0` deaths), `2B v8b-mpo-context` gained `+1` pass and eliminated `-3` fails over `2B v8a`, flipping three held-out behavioral targets from `fail` to **`pass`**:
   - `T-SOC-10` (Third-party post-conflict affiliation): `fail (0.250)` → **`pass (0.107)`**
   - `T-SOC-12` (Relationship-quality components): `fail (0.963)` → **`pass (2.261)`**
   - `T-RNG-5` (Lactating female day range relative to males): `fail (0.265)` → **`pass (0.508)`**
   - Plus `T-FOOD-2` fruit share recovered from `17.3%` (pre-v8.1 `600M`) to `31.4%` (beating `2B v8a` `30.1%`), confirming the `v8.1` delayed fruit-trip credit fix.
4. **Live 15-Minute Threat Ecology (`72` episodes, `165` subjects):**
   - `2B v8b-mpo-context` achieved **`88.2%` small-party stranger retreat** (`507.9 m` away, `+21.1 pp` over `2B v8a` `67.1%`, beating Endor 1.9B `82.9%`) and cut eating-near-snake from `31.6%` down to `26.3%`.
   - On `600M`, hard neurosymbolic logit fusion (`v8-hc4`, `λ=0.55`) achieved **`48.7%` live snake safety** (`3.36×` no-graph `14.5%`, beating rules `32.9%` and Endor 1.9B `30.3%`) and `84.2%` small-party retreat (`2.2×` no-graph).
5. **Scale-Dependent Neurosymbolic Coupling:** Weak small models (`600M`, `1.7%` zero-shot groom) benefit most from hard external symbolic logit fusion (`λ=0.55`), whereas strong models (`2B`, `10.2%` zero-shot groom) perform best with **Graph-as-Context (`mode="context"`)**, reasoning directly over retrieved Ladybug memories without hard logit clamping.

---

## 3. Campaign Ledgers

### `LiquidAI/d1-omni-600M` (`artifacts/v8/campaign-600m/`)
| Stage | Axis | Dev Tier-1 | Groom | km/d | Deaths | Notes |
|---|---|---:|---:|---:|---:|---|
| `v8a-zeroshot` | base | `-0.3702` | `1.7%` | `3.43` | `0` | Baseline |
| `v8a-mpo-off` | MPO, no graph | `-0.3249` | `1.8%` | `3.66` | `0` | KEEP |
| `v8b-mpo-context` | Ladybug context (v8.0) | `-0.3318` | `2.2%` | `3.44` | `0` | `+22%` groom |
| `v8c-mpo-fusion` | Ladybug fusion (`λ=0.35`) + salience | `-0.3303` | `2.8%` | `2.80` | `0` | `+56%` groom |
| `v8-hc1-brier` | GHN Brier (`0.25`) | **`-0.3115`** | `2.2%` | — | `0` | Best 600M 1d Dev |
| `v8-hc3-multiday-sleep` | `2.5d` + sleep consolidation | `-0.3191` | — | `3.46` | `0` | Strong multi-day |
| `v8-hc4-symlambda` | Ladybug fusion (`λ=0.55`, `eta=0.75`) | `-0.3217` | `2.8%` | `2.77` | `0` | **`48.7%` snake safe**, `-48%` fallbacks |

### `LiquidAI/d1-Omni-2B` (`artifacts/v8/campaign-2b/`)
| Stage | Axis | Dev Tier-1 | Groom | km/d | Deaths | Verdict |
|---|---|---:|---:|---:|---:|---|
| `v8a-zeroshot` | base | `-0.7172` | `10.2%` | `2.04` | `1` | Baseline |
| `v8a-mpo-off` | MPO, no graph | `-0.2270` | `10.1%` | `2.70` | `0` | KEEP |
| `v8b-graph-ctx-zeroshot` | frozen `v8a` + Ladybug `v8.1` context | `-0.2049` | `7.7%` | `2.63` | `0` | Instant `+0.0221` lift |
| **`v8b-mpo-context`** | **co-trained MPO + Ladybug `v8.1` context** | **`-0.1910`** | **`8.6%`** | **`2.80`** | **`0`** | **KEEP (All-Time Champion)** |
| `v8c-fusion-zeroshot` | frozen `v8b` + fusion (`λ=0.25`) | `-0.2193` | `11.2%` | `2.66` | `0` | Diagnostic |
| `v8c-mpo-fusion` | MPO + fusion (`λ=0.25`) + salience | `-0.3326` | `11.5%` | `2.35` | `0` | DISCARD |
| `v8-hc1-brier-fusion` | Brier (`0.25`) + fusion (`λ=0.15`) | `-0.3141` | `13.7%` | `1.98` | `0` | DISCARD |
| `v8-hc2-multiday-sleep` | `2.0d` + Brier (`0.25`) on `v8b` | `-0.2202` | `8.5%` | `2.90` | `0` | DISCARD |

---

## 4. Persisted 7-Day Ladybug Graph Inspection

Artifact: `artifacts/v8/campaign-2b/sealed_7d_ladybug_graphs/chimp_world_model.lbdb` (23 MB, checkpointed cleanly across 3 sealed worlds × 7 days):
- **Totals:** `1,466` `Place` nodes, `727` `Peer` nodes, `17,624` `Episode` nodes, `6,223` `PolicyRule` nodes, `921` overnight Cypher sleep consolidations, `35,279` context injections.
- **Concrete emergent individual memories verified via Cypher:**
  - *Depleted vs productive food trees:* Chimp `200015` visited `Mimusops bagshawei#104822` `38` times (`0` meals, `36` empty hits → `reliability = 0.00`), while chimp `100036` tracked `Mimusops bagshawei#112800` across `43` visits (`reliability = 0.31`).
  - *Spatial hazard zones:* Individual chimps tagged dangerous map sectors (`sec:0,-9`, `sec:-7,0`, `sec:8,-1`, `sec:-7,2`, `hazard_score = 0.45`) with overnight decay (`0.23`).
  - *Kin & social trust bonds:* Strong grooming partners accumulated maximal trust (`Abelu`, `Chombe`, `Zamiko`, `Kalemo`: `172–187` interactions, `47–67` positive grooming bouts, `trust = 1.00`, `threat = 0.00`).
  - *Individualized PolicyRules:* Distinct chimps converged on sharp context-conditioned rules, e.g. `sleepy|night|group → go_to_food` (`weight = -2.0`, `conf = 0.99`), `thirsty|day|group → go_to_food` (`weight = -2.0`, `conf = 0.99`), and `lonely|day|group → groom` (`weight = +2.0`, `conf = 1.00`).

---

## 5. Saved Local Artifacts
- `artifacts/v8/campaign-600m/` — full `600M` ledger, all stage LoRA adapters, threats, and 7-day sealed scorecards.
- `artifacts/v8/campaign-2b/` — full `2B` ledger, `v8b-mpo-context/best_adapter` (champion LoRA), `campaign_2b_report.json`, head-to-head threats & 7-day sealed JSONs, and `sealed_7d_ladybug_graphs/chimp_world_model.lbdb`.
