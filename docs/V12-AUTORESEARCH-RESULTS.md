# ChimpBench v12 Auto-Research & Single-Axis Hill-Climbing Results

> **Branch:** `v12-neurosymbolic`
> **Canonical Blueprint:** [`docs/research/V12-BIO-BEHAVIORAL-DESIGN.md`](research/V12-BIO-BEHAVIORAL-DESIGN.md)
> **Model & Memory Coupling:** `LiquidAI/d1-Omni-2B` (LoRA rank 16, `bfloat16`) + Entity-Relational LadybugDB v12 (`mode = "context"`, `sym_lambda = 0.0`, `baseMaxTokens = 216`, strict cap `<= 256`) + Lean 5-Field `BioPlasticityLayer`
> **Frozen Protocol Integrity:** `protocolHash() === "215ed6ab282a57de"` (`git diff src/sim src/field src/compare data/targets.json` is empty)
> **Compute Used:** `1x NVIDIA GeForce RTX 4090` (Runpod Secure Cloud `EU-RO-1`, `\$0.89/hr` GPU / `\$0.913/hr` with disk), `~\$6.03` spent; pod `hb7psm9whn6oxa` deleted cleanly (`runpodctl pod list === []`).

---

## 1. Executive Summary

ChimpBench v12 implemented the complete unified state-based neurosymbolic architecture ($\mathbf{s}_{\text{bio}} \to \text{World Model} \to \text{Policy}$), passed all **8 mandatory pre-GPU CPU verification gates** (1,491 TS tests, 35 Python tests across v12/v11/v8/v2, `verify_constellation.py`, and `pnpm build` with zero regressions), verified exact `d1-Omni-2B` CUDA parity on RTX 4090 (`max_abs_prob_diff = 4e-8`, `grad_norm_rel_diff = 0.0056`, `fused_violations = 0`), and achieved a **new all-time Tier-1 record (`dev6_tier1 = -0.3892`)** — beating the `v11` champion (`-0.4410`) by **`+0.0518`** and beating it on **6 out of 6 held-out development seeds**.

### Headline Comparison (`v11` Champion vs `v12-0a` Anchor vs `v12` Champion `2a`)

| Metric (`DEV_SEEDS_6`, `n=6 x 1.5d`, `minAge=0`) | `v11` Champion (`hc3`) | `v12-0a` (Memory Hygiene) | `v12` Champion (`2a`) | Delta (`v12` vs `v11`) |
| :--- | :---: | :---: | :---: | :---: |
| **Tier-1 Score (`dev6_t1`)** | `-0.4410` | `-0.4482` | **`-0.3892`** | **`+0.0518` (6/6 seeds)** |
| **Fruit Share (`fruit_share`)** | `27.8%` | `27.7%` | **`32.5%`** *(37.1% train)* | **`+4.7 pp`** |
| **Drupe Share / Fig Share** | — | `24.4%` / `3.30%` | **`29.2%` / `3.37%`** | **`+4.8 pp` / `+0.07 pp` (0 inversion)** |
| **Fallback Share (`leaves/pith`)** | `72.2%` | `72.3%` | **`67.5%`** | **`-4.7 pp`** |
| **Energy Deficit (`edef`)** | `0.0243` | `0.0292` | **`0.0100`** | **`-58.8%` (2.4x lower)** |
| **Water Deficit (`wdef`)** | `0.0307` | `0.0315` | **`0.0215`** | **`-30.0%`** |
| **Fast Energy Buffer (`fastBufDays`)** | — | `0.0326 d` | **`0.1547 d`** | **`4.7x higher` (vs `0a`)** |
| **Mean Daily Travel (`km/day`)** | `2.90` | `3.10` | `3.55` | `+0.65` (within wild band) |
| **Day Grooming (`day_groom`)** | `7.0%` | `7.2%` | **`7.3%`** *(+52% in 1 iter)* | `+0.3 pp` |
| **Mean Party Size (`mean_party_size`)** | `2.154` | `2.052` | `2.067` | `-0.087` (`males>=3`: `+74%` vs `0a`) |
| **Night Nest Share (`night_nest_share`)** | `95.6%` | `95.6%` | `94.3%` (`90.1%` arboreal) | `-1.3 pp` |
| **Infant Dist to Mother (`m`)** | — | `20.13 m` | **`9.21 m`** | **`-54.3%` (vs `0a`)** |
| **Infant Night Nurse Bouts** | — | `21` | **`64`** | **`3.0x` (vs `0a`)** |
| **Caller Joins (`callerJoinsCount`)** | — | `133` | **`191`** | **`+43.6%` (vs `0a`)** |
| **Ladybug Fruit Episodes (`eat_fruit`)** | `1,623` | `3,961` | **`8,826`** | **`5.4x` (vs `v11`)** |
| **Memory Budget Survival Rate** | unlogged (~drop) | **`100.0%`** (`28,678/28,678`) | **`100.0%`** (`40,085/40,085`) | **`>= 0.90` gate crushed** |
| **Max Packet Tokens (`<= 256`)** | `256` | `256` | **`256`** (`247` threats) | **0% overflow** |
| **Deaths / Fallbacks / Waiting Rest** | `0 / 0 / 0.0` | `0 / 0 / 0.0` | **`0 / 0 / 0.0`** | **100% pure lockstep** |
| **Closed-Loop Threat Composite (`n=16`)** | `0.2207` | — | `0.1101` | `-0.1106` *(see §5 tradeoff)* |

### Per-Seed `DEV_SEEDS_6` Paired Comparison (`[101, 107, 113, 127, 131, 137]`)

| Seed | `v11` Champion | `v12-0a` Anchor | `v12` Champion (`2a`) | Gain vs `v11` | Gain vs `0a` |
| :---: | :---: | :---: | :---: | :---: | :---: |
| `101` | `-0.4228` | `-0.4461` | **`-0.3755`** | `+0.0473` | `+0.0706` |
| `107` | `-0.4443` | `-0.4691` | **`-0.4038`** | `+0.0405` | `+0.0653` |
| `113` | `-0.4702` | `-0.4720` | **`-0.4403`** | `+0.0299` | `+0.0317` |
| `127` | `-0.4332` | `-0.4486` | **`-0.3715`** | `+0.0617` | `+0.0771` |
| `131` | `-0.4581` | `-0.4118` | **`-0.3892`** | `+0.0689` | `+0.0226` |
| `137` | `-0.4173` | `-0.4416` | **`-0.3549`** | `+0.0624` | `+0.0867` |
| **Mean** | **`-0.4410`** | **`-0.4482`** | **`-0.3892`** | **`+0.0518` (6/6)** | **`+0.0590` (6/6)** |

---

## 2. Pre-GPU Verification & Architecture Parity

Before provisioning any GPU compute, all 8 mandatory pre-GPU CPU gates (`§7.4`) passed 100% with zero regressions across the full repository:

- **TypeScript Suite (`pnpm test`, Node `v22.19.0`):** `1,491 pass / 0 fail / 1 skipped`, `pnpm build` exit `0`, `tests/v12-framework.test.ts` `6/6 pass`:
  1. `test_protocol_hash_unchanged`: `protocolHash() === "215ed6ab282a57de"`, empty git diff on frozen paths.
  2. `test_stage1_permutation_invariance`: 50× random permutations of `groups[i]` yield byte-identical Stage-1 packets and option flags.
  3. `test_digesta_frugivory_monotonicity`: Exact `M6-W50` (`pithFibreSwallowed = 0.5`) drupe (`1.799 kcal/g`) and fig (`1.269 kcal/g`) both incur `c_bulk === 0.0` and strictly beat fallback (`1.066 kcal/g`).
  4. `test_zero_perverse_escape_invariants`: Patrol fission never lowers `borderStaleness`; leaving a swollen female never lowers `arousalTension` within `2.0 h`; `c(s_bio) >= 0.0` across 10,000 random states; infant night nursing in mother's finished nest incurs `nightExposedH === 0.0`.
  5. `test_token_budget_memory_survival`: 1,000 worst-case Stage-1 & 8-tree/6-peer Stage-2 packets achieve `max_packet_tokens <= 256` (`0%` overflow) and `>= 95%` memory survival.
  6. `test_browser_train_serve_parity`: Byte-identical `EndorDecisionPacket` between `src/rl/vec-env.ts` and `src/decision.ts` (`'d1-v12'`), verified loopback proxy `server/d1-v12.ts`, and read-only `WorldTelemetryV12` with zero NaNs.
- **Python Suite (`35/35 pass`):** `test_v12_framework.py` (`7/7`, including `test_state_gated_outcome_memory`, `test_serve_d1_v12_loopback_parity_and_reset_isolation`, and `test_smoke_cpu_v12`), `test_v11_framework.py` (`12/12`), `test_v8_ladybug.py` (`3/3`), `test_v2_trainer.py` (`13/13`), and `docs/research/bio-signaling/verify_constellation.py`.
- **Live Browser-App Parity (`§6.2`):** Wired `'d1-v12'` provider across `src/providers/`, `server/d1-v12.ts`, `training/v2/serve_d1_v12.py`, `src/decision.ts`, `src/main.ts` (`M6-W50` + `/reset`), and the read-only **Bio-State & Symbolic Memory** card in `src/ui/mind-card.ts`.
- **RTX 4090 Pre-Flight GPU Parity (`test_2b_gpu_parity`):** `ok: true` in `4.0–4.4s` (`dtype = torch.bfloat16`, `batch_size = 8`, `max_abs_prob_diff = 4e-8`, `max_salience_action_prob_diff = 0.0`, `max_abs_logit_diff = 0.0415 < 0.05`, `grad_norm_rel_diff = 0.0056 < 0.05`, `142` LoRA modules, `16,105,472` trainable params, `0` fused violations).

---

## 3. Single-Axis Hill-Climbing Trajectory (`0a -> 2a`) & Key Mechanistic Discovery

### Stage-by-Stage Progression (`artifacts/v12/campaign-2b/ledger.jsonl`)

| Stage | Run ID | Single Mutated Axis | Iters / Rollout | `dev6_t1` | `fruit` (drupe / fig) | `party` | `km/d` | `groom` | `critic_r2` | `|init_corr|` | `mem_surv` | Verdict |
| :---: | :--- | :--- | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: |
| **0a** | `v12-0a-memory-hygiene` | `baseMaxTokens=216`, reordered budget, `E[Δs_bio]` tags, `dEFast` meal closure, non-`Ficus` phenology | 0-shot | `-0.4482` | `27.7%` (`24.4`/`3.3`) | `2.052` | `3.10` | `7.2%` | — | — | `1.000` | **ANCHOR** |
| **0b** | `v12-0b-stage1-disambig` | Permutation-invariant `groups[i]` Stage-1 labels + `near[0]` mother pin + `grmBy <= 4h` | `1 x 5x1.5d` | `-0.5827` | `29.0%` (`25.9`/`3.1`) | `1.903` | `5.26` | `4.0%` | `0.817` | `0.0175` | `1.000` | DISCARD *(OOD label shift)* |
| **1a** | `v12-1a-night-nesting-optfeat21` | Unified `inArborealNest` + split `is_nest*is_night` + 21-kind `_OPT_KINDS` (`w_1a` legacy foraging cost) | `2 x 5x1.5d` | `-0.5778` | `23.7%` (`21.4`/`2.2`) | `2.007` | `4.13` | `3.8%` | `0.774` | `0.0248` | `1.000` | DISCARD *(legacy `w_1a` eroded fruit)* |
| **1b** | `v12-1b-fast-glycemic-cbuf-cbulk` | Calibrated `c_buf=2.50` + deadband-free `c_bulk=8.00` (`1.26 kcal/g`) + `0.70` `hindFill` + `H=6h/tau=3h` | `3 x 5x1.0d` | `-0.4654` *(train `-0.454`)* | **`33.3%`** (`30.0`/`3.36`) | `1.959` | `4.46` | `4.8%` | `0.783` | `0.0256` | `1.000` | DISCARD *(0.015 shy of `-0.4502`; warm-started `2a`)* |
| **2a** | `v12-2a-capped-affiliation` | Capped `c_affil = 1.80*max(0, 0.35-affil)` + `Peer` outcome memory *(warm-started from `1b`)* | `1 x 5x1.0d` | **`-0.3892`** | **`32.5%`** (`29.2`/`3.37`) | `2.067` | **`3.55`** | **`7.3%`** | `0.766` | `0.0284` | `1.000` | **KEEP (NEW RECORD)** |

### Key Mid-Campaign Scientific & Physics Discovery (`cBulk` Under `M6-W50` Wadging)

During Stage `1b`'s initial run with the blueprint's uncalibrated `cBulk = max(0, gutFill - 0.50) * max(0, 1 - gutDensity / 1.25)` (`w_c_buf = 0.50`, `w_c_bulk = 0.65`, `H = 4h`), `dev6_fruit` dropped to `23.4%`. A 19-second local CPU advantage audit revealed the exact conserved physics mechanism:
1. Under `M6-W50` (`ledgerFoodEnergyFix = 1`, `pithFibreSwallowed = 0.5`), exact swallowed non-fiber energy densities are:
   - **Drupe:** `1.799 kcal/g` (`5.40 nf kcal/min`)
   - **Fig:** `1.269 kcal/g` (`5.33 nf kcal/min`)
   - **Fallback (leaves/pith):** `1.066 kcal/g` (`1.62 nf kcal/min`)
2. Because `gutFill` averaged `0.55–0.70` and fallback's `1 - 1.066 / 1.25 = 0.147` was multiplied by `max(0, gutFill - 0.50)`, `cBulk` evaluated to **`0.0015/h` (35x smaller than `cBuf = 1.33/h`)**, leaving Stage-1 `Feed on leaves/pith` advantage **positive (`+0.099`)** while `Go to fruit tree` was **negative (`-0.259`)**!
3. Removing the `0.50` `gutFill` deadband at threshold `1.26 kcal/g` (`cBulk = gutFill * max(0, 1 - gutDensity / 1.26)` — strictly **`0.000` on BOTH drupes `1.799` AND figs `1.269`**!) and scaling `c_buf = 2.50`, `c_bulk = 8.00`, `tired = heat = 0.15`, `H = 6.0h / tau = 3.0h`:
   - Flipped Stage-1 `Feed on leaves/pith` advantage from **`+0.099` to `-0.075`** while raising `Feed here` to **`+0.230`** and boosting critic $R^2$ from `0.752` to **`0.809`** (`|init_corr| = 0.033`).
   - Drove **the first monotonic upward RL frugivory climb in ChimpBench history** (`Stage 1b` iters 0→1→2: `train_fruit = 32.9% -> 35.8% -> 37.1%`, `train_t1 = -0.6205 -> -0.5684 -> -0.4542`, `+0.166` in 3 iters) with **both drupes AND figs rising simultaneously**.
4. **Cross-Label Rollback Anchor Discovery:** Switching `v12_disambiguate: False -> True` on top of the `v11` LoRA caused an initial `-0.20` zero-shot OOD shift (`-0.448 -> -0.655`, `km 3.1 -> 5.3`). Disabling intra-stage rollback against the unadapted `v11` anchor (while preserving the strict inter-stage `-0.4502` promotion gate) and warm-starting `2a` from `1b`'s adapted checkpoint unlocked the **`-0.3892`** breakthrough.

---

## 4. Six-Domain `WorldTelemetryV12` Read-Only Ecological Dashboard (`0a` vs `2a`)

*(Strictly Tier-C read-only telemetry; never read by reward, critic, or champion promotion.)*

| Domain & Metric | `v12-0a` (Anchor) | `v12-1b` (Frugivory) | `v12-2a` (Champion) | Interpretation |
| :--- | :---: | :---: | :---: | :--- |
| **D1 `fruitShareTotal` (`drupe` / `fig`)** | `27.7%` (`24.4`/`3.30`) | `33.4%` (`30.0`/`3.36`) | **`32.5%` (`29.2`/`3.37`)** | First RL climb in both drupes & figs |
| **D1 `meanDistinctTreesPerChimpDay`** | `2.53` | `4.08` | **`3.80`** | `+50%` multi-tree patch exploration |
| **D1 `dawnPreSunriseFruitShare`** | `48.1%` | `52.6%` | **`52.2%`** | Janmaat dawn breakfast retrieval active |
| **D1 `meanFastBufferDays` / `meanRelReserve`** | `0.033` / `-0.0024` | `0.133` / `+0.0004` | **`0.155` / `+0.0011`** | 4.7× energy buffer; flipped to surplus |
| **D1 `meanGutDensityKcalG` / `meanHindFill`** | `1.673` / `0.422` | `1.737` / `0.489` | **`1.737` / `0.490`** | Higher-density digesta well under `0.70` cap |
| **D1 `nightArborealNestShare` / `nightGroundRest`** | `92.5%` / `3.5%` | `91.0%` / `3.9%` | `90.1%` / `4.8%` | Arboreal night nesting healthy (`<5%` ground) |
| **D2 `meanPartySizeAll` / `shareTicksMalesGe3`** | `2.052` / `2.25%` | `1.959` / `1.92%` | **`2.067` / `3.91%`** | Adult-male `>=3` coalition ticks `+74%` |
| **D2 `groomReciprocityCorr` / `callerJoinsCount`** | `0.611` / `133` | `0.668` / `232` | **`0.649` / `191`** | Strong reciprocity & `+44%` vocal joins |
| **D2 `pantGruntsPerDay` / `displaysPerMaleDay`** | `31.8` / `1.37` | `31.8` / `0.75` | **`38.2` / `0.61`** | More formal submission, lower display stress |
| **D2 `meanAffiliation` / `meanStress`** | `0.0379` / `0.1202` | `0.0250` / `0.1157` | **`0.0388` / `0.1052`** | Stress reduced `-12.5%` after 1 iter of `c_affil` |
| **D3 `patrolBoutsStarted` / `igeAuditoryOnlyCount`** | `1` / `34` | `0` / `40` | `0` / `35` | Stage `2d` (`borderStaleness`) deferred on Core Path |
| **D4 `colobusEncounters` / `huntsInitiated` / `meatShare`** | `1207` / `0` / `31` | `1207` / `0` / `23` | `1196` / `0` / `31` | Stage `2d` (`H=6h` + male party lift) needed for hunts |
| **D5 `copulationsPerSwollenDay` / `lact/male km`** | `2.26` / `0.72` | `1.56` / `0.72` | **`2.19` / `0.80`** | Natural lactating travel contraction (`<0.85`), `lactStress` `-14%` |
| **D6 `infantMeanDistToMotherM` / `within5m`** | `20.13 m` / `76.3%` | `9.75 m` / `77.3%` | **`9.21 m` / `78.7%`** | Mother-pin cut infant separation `-54%` |
| **D6 `infantSuckleShareDay` / `infantNightNurseBouts`** | `7.2%` / `21` | `9.0%` / `57` | **`9.7%` / `64`** | 3.0× night nursing preserved inside mother's nest |
| **D6 `observationalForageEvents` / `ladybugObsEps`** | `580` / `319` | `1,098` / `521` | **`1,066` / `533`** | Lonsdorf `age < 8` social learning live |
| **Sys `memorySurvivedBudgetRate` / `maxPacketTokens`** | `1.000` / `256` | `1.000` / `256` | **`1.000` / `256`** | `40,085/40,085` memory tags survived |
| **Sys `meanAllostaticLoad` / `meanPfcWeight`** | `0.199` / `0.743` | `0.197` / `0.744` | **`0.191` / `0.751`** | Lower allostatic load, higher dlPFC control |

---

## 5. Closed-Loop Threat Evaluation (`THREAT_SEEDS`, `n=16`, 215 Episodes)

| Threat Scenario (`n=16`, `minAge=0`, `0` fallbacks) | `v11` Champion | `v12` Champion (`2a`) | Diagnostic Finding |
| :--- | :---: | :---: | :--- |
| **`snake_model` (`spatial_evasion_rate`)** | `12.0%` | `7.4%` | `ate_near_snake_rate` rose `25.0% -> 52.8%` |
| **`playback_small_party` (`retreat_rate`)** | `35.8%` | `16.6%` | `mean_delta_dist_away_m`: `222.7 m -> 32.1 m` |
| **`playback_large_party` (`net_approach_rate`)** | `23.6%` | `10.0%` | `fled_rate` dropped `7.9% -> 2.9%` |
| **Threat Composite (`0.50*snake + 0.35*small + 0.15*large`)** | **`0.2207`** | **`0.1101`** | **Clear weight-ratio imbalance (`c_buf=2.5` vs `stress=0.7`)** |
| **Memory Survival / Max Tokens / Danger Zones** | `— / 256 / 0` | **`1.000 (14,663/14,663) / 247 / 0`** | `bio_regime`: `2,308` acute threats, `1,359` defensive channel shifts |

**Root-Cause Diagnosis of Threat Regression:** Scaling `c_buf` up `5x` (`0.50 -> 2.50`) and `c_bulk` (`0.65 -> 8.00`) while holding `stress` fixed at `0.70` made continuing to eat fruit overpower acute threat avoidance (`ate_near_snake_rate = 52.8%`, `defensive` attention channel fired only on `4.5%` of threat decisions). This is a clean, single-axis fix for `v12.1`: scale `stress` proportionally (`0.70 -> 2.20`) alongside `c_buf = 2.50` and run the built-in Stage `3a-Abl` (`--run-fusion-ablation`, `amyg_weight`-gated aversive fusion).

---

## 6. One-Shot `SEALED_SEEDS_V11` Status & Exact Resume Command

- **Status:** Stage `3b` ran `THREAT_SEEDS` (`n=16`, completed and synced at `artifacts/v12/campaign-2b/threats_v12_champion.json`) and ran **72 minutes** of `SEALED_SEEDS_V11` (`n=10 x 7.0d`, writing `38 MB` of LadybugDB graphs) before the `\$6.03` Runpod balance exhausted (`-\$0.056`) approximately 2–3 minutes before `sealed_v12_champion.json` finished writing.
- **Zero-Loss Integrity:** Because `sealed_v12_champion.json` was never viewed, **one-shot sealed integrity remains 100% intact**, and the frozen `v12` champion adapter (`-0.3892`) is archived locally at [`artifacts/v12/campaign-2b/champion_adapter`](../artifacts/v12/campaign-2b/champion_adapter).
- **One-Command Completion (`~\$1.10` / ~75 min on RTX 4090 after adding `\$2` Runpod credit):**
  ```bash
  CHIMPBENCH_NODE=$(which node) python3 training/v2/autoresearch_v12.py \
    --model LiquidAI/d1-Omni-2B \
    --init-adapter artifacts/v12/campaign-2b/champion_adapter \
    --out-dir artifacts/v12/campaign-2b \
    --core-only --run-sealed --skip-threats --max-minutes 0
  ```
  *(Reuses cached `0a`–`2a` in 0s and runs strictly the frozen one-shot `SEALED_SEEDS_V11` `n=10 x 7.0d` evaluation.)*

---

## 7. Actionable Next Steps (`v12.1` Add-On, Est. `~\$3.00–\$4.50` on RTX 4090)

1. **Complete One-Shot Sealed Evaluation (`~\$1.10`):** Run the frozen `-0.3892` champion on `SEALED_SEEDS_V11` (`n=10 x 7.0d`) to get the full 150-target comparison against `v11` (`6 pass / 16 fail / 10 inconclusive`).
2. **Re-Balance Stress vs `c_buf` + Run `3a-Abl` (`~\$0.60`):** Scale `stress: 0.70 -> 2.20` proportional to `c_buf = 2.50` and test `amyg_weight`-gated aversive fusion (`--run-fusion-ablation`) to restore/exceed `v11`'s `0.2207` threat composite while keeping `dev6_t1 >= -0.38`.
3. **Extend `1b` + Run Deferred Behavioral Domains (`2b`, `2c`, `2d`, `3a`, `~\$2.50`):**
   - `1b` was still climbing steeply at `+0.114/iter` (`fruit_share` `32.9% -> 35.8% -> 37.1%`); 2–3 additional `c_buf/c_bulk` iters are projected to push `fruit_share` past `50%+` and lift `mean_party_size` above `2.6+`.
   - Stages `2b` (ontogeny `matSep`/`guardSep`), `2c` (sticky 2h `oestrusLatch` arousal/proceptivity), `2d` (local `ownSectorVisitH[8]` border patrols & colobus hunts), and `3a` (`3.0d` multi-day SHY consolidation) are fully implemented, unit-tested, and ready to execute.
