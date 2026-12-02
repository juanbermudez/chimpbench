# ChimpBench v2: Refactor, Optimization & Endor 0.9.0 Research Redesign

**Local checkout:** `/Users/juanbermudez/Desktop/chimpbench` (cloned cleanly from `juanbermudez/chimpbench`, tagged `legacy-v1` at `ee239e7d`, active work on `v2-clean-core`)

---

## 1. Honest Audit: What You Actually Built vs. What Slowed You Down

Measuring the codebase directly shows why momentum stalled right before your real objective:

| Layer | Files | Lines | Verdict |
| :--- | ---: | ---: | :--- |
| `src/sim/` (mechanistic ecology, body, endocrine, memory, perception) | 61 | 16,416 | **Gold core** — keep, separate legality from hand-written policy scores, fix S39 `gutValue` starvation |
| `src/kernel/` + `src/decide/` (memoryless kernel seam, neutral `packet-own.ts`, R15) | 14 | 1,505 | **Gold core** — keep and lock to 1 canonical compact packet (`<= 256` tokens) |
| `src/field/` + `data/targets.json` (virtual observer, **38 fitted / 112 held-out** wild targets) | 17 | 5,382 | **Gold core** — independent, non-gameable scientific verifier |
| `src/render/` (3D forest, procedural chimps, HUD, Mind tab) | 64 | 20,964 | **Keep untouched** during training; reads the exact same `World` state |
| `training/decide_ft/` (R4, R8, R11, R14, R15, R16, RW3, legacy Endor 0.8.0) | 40 | 7,889 | **Archive** -> replace with clean `training/v2/` built natively for **Endor 0.9.0** |
| `scripts/` (legacy stage runners & audits) | 312 | 63,066 | **Archive** legacy stage runners (~243 files), keep only active utilities & test deps |
| `docs/staging/` (233+ stage pre-regs & audits) | 333 | 102,276 | **Archive** -> `archive/docs/staging/` |

**The core insight:** Your real engine is **~23,000 lines of deterministic TypeScript** running at **0.13 seconds per simulated day**. Around it grew **173,000+ lines** of staging scaffolding, while model training remained trapped in **slow sequential rule-cloning** on a single local MPS process.

---

## 2. The Four Bottlenecks to Eliminate

### Bottleneck A: Legality and Hand-Written Policy Are Tangled (`src/sim/candidates.ts`, 1,826 lines)
`computeCandidates()` currently mixes two separate responsibilities:
1. **Physics & Legality (must stay code):** Which trees are visible or remembered? Who is nearby? Is it dusk/night? Is an infant dependent?
2. **Hand-Written Policy Valuation (the legacy rules):** How much hunger boosts foraging vs. grooming, how stress weights fleeing, etc.

Separating `legalMenu(world, chimp)` (deterministic non-rule ordering) from `rulesChoice()` prevents any model from gaming `c0` rank leakage and cleanly strips hand-written policy out of the environment. Also, S39's known lean-season starvation trap (`E1s gutValue`) must be fixed before RL runs so chimps do not die from a broken gut-valuation equation.

### Bottleneck B: Sequential 1-World Inference (~7,800x Slowdown)
* `src/sim/tick.ts` alone: **0.13 s / simulated day**.
* Old `scripts/ft-field.ts` + sequential local MPS: **~17 GPU-minutes / simulated day** (a 10-day population run took >3 hours).
* **Why:** Ticking one world at a time produces batches of `1–3` waiting chimps per network/IPC call while running 3 full virtual field observers every 15-second tick (`5,760` ticks/day).

### Bottleneck C: Packet Bloat & Format Drift (`512–744` Tokens)
* Verbose YAML/JSON packets pushed **765 of 794 `go_to_food` target rows** past `gliner2.5-decide`'s 512-token limit (causing silent `state_truncated` clipping).
* Local YAML vs. Endor JSON created up to `0.47` probability drift on identical weights.

### Bottleneck D: Supervised Behavior Cloning (BC) Cannot Reach the Objective
Every past run (`R4–R16` and the Oct 19 Endor run) minimized cross-entropy against the hand-written rules teacher:
* **Ceiling:** Perfect imitation only copies human heuristics.
* **Compounding drift:** In closed-loop 9-day runs, small cloning errors caused sedentary collapse (`0.89–1.63 km/day` vs. `2.50 km/day` wild, `2.4` food trips vs. `7.6`).

---

## 3. Endor 0.9.0 Training & Serving Architecture

Auditing the latest Endor docs (`https://endor.thetokencompany.com/docs`) surfaced four critical changes and capabilities that directly shape ChimpBench v2:

### 3.1 Breaking API Migration (Nov 30, 2026)
Old `archive/training/decide_ft/endor_train.py` used `endor 0.8.0`, `/v1/projects/{project}/runs`, and bare `"gliner2.5-decide"` — all of which now return `410 endpoint_removed`. ChimpBench v2 uses **`endor >= 0.9.0`**:
* `client.custom_models.create(name, base_model="owner/model", rank=16)` (`/v1/custom_models`, `/v1/runs`)
* `client.evaluations.create(model, dataset)` (`/v1/evaluations`)
* `client.custom_models.promote(name)` and live inference via `POST /v1/systemone` (`client.system_one(...)`)

### 3.2 Base Model Upgrade & Scaling Ladder (Same `$7.00/GPU-hour` Training Rate)
Endor 0.9.0 exposes 18 open decision base models — all trained at **`$7.00/GPU-hour` billed strictly per GPU-second of active calls** (`forward`, `forward_backward`, `predict`, `optim_step`, `save_checkpoint`), with **start-up, model load, and idle time between batches completely free** (60 GPU-sec minimum per session; auto-parks GPU after 2 idle minutes).

| Model ID | Size | Decision Price | Context / Options | Jev Rank | Role in ChimpBench v2 |
| :--- | :---: | :---: | :---: | :---: | :--- |
| **Micro-MLP (local)** | ~100K | `$0` (in-process) | Numeric tensor | — | Phase 1 fast kill-test + offline browser baseline |
| `fastino/gliner2.5-decide` | 0.5B | `$0.005`/Mtok | **512 tok** / 64 opts | 51 | Smallest Endor model; requires compact `<= 256`-tok packet |
| `mapika/decider-2b` | 1.9B | `$0.007`/Mtok | **16,384 tok** / 255 opts | =39 | **Primary v2 candidate**: 32x context window, kills truncation, nearly identical price |
| `vllm-sr/decision-2.0-nox-4b` | 4B | `$0.010`/Mtok | Long / multi-opt | =26 | Mid-scale semantic prior & perturbation transfer check |
| `autotrust/jev-v1.1-27b` (or `mammoth-1-27b`) | 27B | `$0.042`/Mtok | Long / multi-opt | Top | Zero-shot generalist ceiling (cost/quality crossover benchmark) |

Before spending training compute, run **`client.evaluations.create()`** across `fastino/gliner2.5-decide`, `mapika/decider-2b`, and `vllm-sr/decision-2.0-nox-4b` on the exact same compact `<= 256`-token neutral ChimpBench dataset to pick the best cost/accuracy starting point.

### 3.3 Closed-Loop RL on Endor Within `weight >= 0` & `loss_fn in {cross_entropy, brier}`
Endor's training API enforces two constraints (`docs/data-format.md`):
1. `loss_fn` supports `"cross_entropy"` and `"brier"`.
2. Datum `weight` must be **`>= 0`** (no negative REINFORCE weights).

Rather than fighting those constraints, Endor 0.9.0 supports **exact KL-regularized policy improvement (MPO / AWR)** natively inside a single open training run:

1. **Zero-cold-start batched online rollouts via `run.predict(rows)`:**
   * `src/rl/vec-env.ts` steps `N = 16–64` parallel worlds locally in Node/Bun until chimps hit decision points, accumulating batches of **`128–512` decision packets** (up to Endor's 1,024-row limit per call).
   * `run.predict(rows)` scores the entire batch on the **live training GPU** (zero checkpoint save, zero cold start, exact training-contract parity).
   * Between `run.predict()` calls, local CPU sim stepping incurs **`$0` Endor GPU billing**.
2. **Stochastic exploration + bout-level homeostatic credit assignment:**
   * Sample actions from the returned probability vector $p_{\text{old}}$ (with mild temperature/exploration floor) and compute per-bout advantage $A_t$ from homeostatic drive reduction (and, in Regime B, population progress on the **38 fitted targets** only).
3. **Two strictly valid positive-weight RL updates (pipelined via `endor.Steps()`):**
   * **Advantage-Weighted Regression (AWR / ReST-EM):** Keep top-advantage or positive-advantage rollout decisions and set `weight = clip(exp(A_t / beta), 0, w_max)` on `chosen_idx` (optionally mixed with a small KL anchor `p_old` via soft `probs`).
   * **Soft-Target MPO / Mirror-Descent Steering (handles both $A_t > 0$ and $A_t < 0$ cleanly!):** Construct a valid soft target distribution $q_t$ (`sum(q_t) == 1`, all `q_t[i] >= 0`) directly from $p_{\text{old}}$:
     * When $A_t > 0$, shift mass *toward* `chosen_idx`: $q_t(a) \propto p_{\text{old}}(a) \exp(\eta \, A_t \, \mathbb{I}[a = a_t])$.
     * When $A_t < 0$, shift mass *away* from `chosen_idx` onto the remaining legal options proportional to $p_{\text{old}}$: $q_t(a) \propto p_{\text{old}}(a) \exp(\eta \, A_t \, \mathbb{I}[a = a_t])$ (since $A_t < 0$, the chosen option's weight shrinks smoothly while all entries stay strictly positive and sum to 1!).
     * Pass `target = q_t` as Endor soft `probs` with `loss_fn="cross_entropy"` and `weight=1.0` inside `steps.add(run.forward_backward(batch), run.optim_step(learning_rate=...))`.
   * Mathematically, minimizing $\text{CE}(q_t, p_\theta)$ with $q_t(a) \propto p_{\text{old}}(a) \exp(\eta \, \hat{A}_t(a))$ is exact **KL-regularized policy improvement (MPO)** — giving both positive reinforcement and negative suppression with built-in KL stability and 100% compliance with Endor's `probs`/`weight >= 0` contract!

### 3.4 Exact Serving Parity (and Offline Browser Trade-off)
* **Live 3D App (Endor-backed):** Promote the winning model via `client.custom_models.promote("chimp-v2-rl")` (up to 3 production models per org, no TTL once promoted). Wire a thin `server/endor.ts` proxy to `POST /v1/systemone` so the 3D forest calls the **exact same contract and weights** used during training (zero YAML/JSON parity bugs!). Cost check: 1 full simulated day (~2,500 calls × 256 tokens = 0.64M tokens) costs **`$0.003` on `gliner2.5-decide`** or **`$0.0045` on `mapika/decider-2b`**.
* **Static Offline Browser Demo:** Because Endor's base-model contract formatting is private, downloaded PEFT adapters do not automatically match local browser ONNX outputs. For zero-API offline browser playback, run our Phase 1 **`micro-mlp`** policy directly in JS (`< 0.05 ms`/call) or replay saved Endor RL rollouts.

---

## 4. Clean 4-Layer Architecture After Refactor

```text
1. WORLD & LEGALITY (src/sim/ + src/kernel/) — Pure Deterministic Physics (0 policy scores)
   ├── tick.ts, energy/water/rhythm/circadian/endocrine, perception, execution
   ├── S39 gutValue lean-season fix (0 starvation deaths over 12 months)
   ├── legalMenu(world, chimp) -> { stage1: Kind[], stage2: Target[] } (no rule ranking!)
   ├── observeTensor(ctx) -> fixed numeric feature vector (for local Micro-MLP RL baseline)
   └── observePacket(ctx) -> single canonical compact text packet (<= 256 tokens everywhere)

2. VECTORIZED ROLLOUT ENGINE (src/rl/vec-env.ts) — 500x–5,000x Speedup
   ├── Steps N = 16–64 worlds in parallel inside one Node/Bun process
   ├── Advances each world to decision points -> flushes ONE fat batch (128–512 items)
   ├── Fast Rollout Mode: skips 3 field observers per tick; computes homeostatic rewards directly
   └── Eval Mode: attaches frozen src/field/ observer for exact 150-target (38 fitted / 112 held-out) scoring

3. SWAPPABLE KERNELS (src/kernel/ + server/endor.ts) — Exact Same Loop, Fair Comparison
   ├── rules        (frozen S39 baseline — benchmark only, never leaks into menu ordering)
   ├── micro-mlp    (50K–500K param numeric policy over observeTensor, in-process <0.05 ms/call)
   ├── endor        (promoted Endor custom model via /v1/systemone: gliner2.5-decide / decider-2b / nox-4b)
   └── generalist   (27B Endor base / LLM zero-shot on identical <= 256-tok packet)

4. UNIFIED ENDOR 0.9.0 TRAINER (training/v2/) — 4 Clean Files
   ├── env_bridge.py     (stdio/JSONL bridge to src/rl/vec-env.ts for N-world batched rollouts)
   ├── train_mlp.py      (Phase 1 local laptop PPO/MPO over observeTensor — $0 fast kill-test)
   ├── endor_eval.py     (base-model comparison via client.evaluations.create + 150-target eval)
   └── endor_rl.py       (Endor 0.9.0 warm-start + closed-loop MPO/AWR RL using run.predict + endor.Steps + hard $ guard)
```

---

## 5. Rethinking the Research: From "Rule Cloning" to Genuine Science

### Core Research Question (Aligned With *Tiny Lessons*)
> **Strip away all 147 hand-written behavioral rules — keeping only world physics, egocentric perception, multi-timescale internal state, and legal actions. Can a tiny memoryless decision model trained via closed-loop homeostatic RL learn to behave like a wild chimpanzee, match or outperform hand-written primatology rules on 112 *sealed held-out* wild field targets, and adapt faster to novel ecological perturbations when backed by language priors?**

### The 3 Experiments

#### Experiment 1 — Homeostatic Emergence vs. Rule Cloning (112 Sealed Held-Out Targets)
Compare four training regimes inside the **exact same state-perception loop**, scored cold on the **112 sealed held-out wild targets** (`data/targets.json`):
1. **Hand-Written Rules (`S39` fixed):** Human-engineered ecological baseline.
2. **Rules-Imitation BC (Endor supervised):** Proves the imitation ceiling and closed-loop sedentary drift.
3. **Pure Intrinsic Homeostatic RL (Zero Field Targets!):** Inspired by Keramati & Gutkin (2014) — reward each chimp strictly on internal drive reduction:
   $$r_t = -\Delta(\text{energy deficit}) - \Delta(\text{water deficit}) - \Delta(\text{sleep debt}) - \text{injury} + \text{affiliation/stress relief} + \text{survival}$$
   Tests whether wild-like ranging (`1.5–3.5 km/day`), dawn/dusk rhythm, lean-season fallback feeding, and social grooming emerge without ever seeing a field target.
4. **Homeostatic RL + 38 Fitted Ecological Targets:** Add a soft population reward strictly on the **38 fitted targets**, keeping all **112 held-out targets sealed**. Tests whether a learned decider *beats* hand-written primatology rules out-of-distribution.

#### Experiment 2 — Scaling Down, Model Shape & Semantic Rate-of-Learning (*Tiny Lessons* Core Test)
Hold the loop and reward fixed; swap ONLY the kernel across the scaling ladder (`Micro-MLP 100K` -> `gliner2.5-decide 0.5B` -> `decider-2b 1.9B` -> `decision-2.0-nox-4b 4B` -> `27B generalist`) and measure:
1. Score on the **112 sealed held-out wild targets** vs. decision cost/latency.
2. **Zero-shot & few-shot adaptation on unseen field perturbations** (`src/sim/interventions.ts`: snake model, stranger pant-hoot playback, sudden drought, alpha removal, colobus arrival) — testing whether tiny language-grounded Endor deciders beat both a numeric Micro-MLP (no semantic prior) and an expensive 27B generalist (high cost/latency).

#### Experiment 3 — "The Body Is the Harness" (Multi-Timescale State Ablations)
Fix the winning Endor RL decider and ablate the loop:
* Remove **endocrine leaky integrators** (stress/affiliation/arousal dynamics).
* Remove **episodic & spatial tree-crop memory**.
* Remove **event-driven decision gating** (replace bout-end/interrupt gating with periodic polling).
Measures how much emergent behavior lives in the recurrent state loop vs. the decider weights.

---

## 6. Phased Execution Plan (Budget-Safe, High-Signal)

1. **Phase 0 — Archive Bloat & Clean Core (`$0`):**
   * Tag `legacy-v1` at `ee239e7d`, branch `v2-clean-core`.
   * Archive `docs/staging/` (333 files), `training/decide_ft/` (40 files), legacy stage tests (60 files), and unreferenced legacy scripts (~243 files) into `archive/` while keeping `pnpm test` and `pnpm build` 100% green.
   * Fix S39 `gutValue` lean-season starvation, separate `legalMenu()` from `rulesChoice()`, and lock one canonical `<= 256`-token packet.
2. **Phase 1 — Vectorized Stepper + Laptop Micro-MLP Kill-Test (`$0`):**
   * Build `src/rl/vec-env.ts` (`N = 32` parallel worlds, fast rollout mode) and `training/v2/train_mlp.py`.
   * Verify on your laptop in minutes that closed-loop Homeostatic RL solves sedentary collapse and produces viable ranging/foraging BEFORE spending any Endor credits.
3. **Phase 2 — Endor 0.9.0 Base-Model Eval & Closed-Loop MPO/AWR RL (`~$5–$15` from existing Endor credit):**
   * Install `endor>=0.9.0` in a clean venv, run `endor_eval.py` across `fastino/gliner2.5-decide`, `mapika/decider-2b`, and `vllm-sr/decision-2.0-nox-4b`.
   * Run short neutral warm-start + closed-loop MPO/AWR RL (`endor_rl.py`) with hard dollar caps (`run.predict()` + `endor.Steps()`), promote the best model (`client.custom_models.promote()`), and wire `server/endor.ts` into the 3D app.
4. **Phase 3 — Perturbation Transfer, State Ablations & Publish:**
   * Run Experiments 2 & 3 on the sealed 112 targets + unseen interventions, then ship the updated `chimpbench.mdx` write-up and paper alongside Paper 1 (*Myelin*).
