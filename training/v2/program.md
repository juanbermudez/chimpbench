# ChimpBench v2 Autoresearch Program (`training/v2/program.md`)

An executable, hypothesis-driven autoresearch loop for discovering tiny memoryless decision policies that exhibit wild chimpanzee behavioral ecology inside ChimpBench's conserved physiological loop.

**Status: APPROVED (2026-12-02)** — Locked settings: `phaseMenu = false` (chimps learn night/dusk nesting from physiology & light), Arm 2 starts cold from untouched base weights, primary Endor base `mapika/decider-2b` after 3-model zero-shot eval, **`$30.00` total Stage 4 Endor cap** (`$0` Phase 4A Micro-MLP kill-test first).

---

## 1. Immutable Ground Rules (Never Modified During a Loop)

These files and invariants are **read-only** during every autoresearch cycle:

1. **World Physics & Legality:** `src/sim/` (all physiological ledgers, perception, `buildLegalRequest`, `data/presets/M6-W50.json`).
2. **Frozen Scientific Verifier:** `src/field/`, `src/compare/`, `data/targets.json`, `scripts/lib/protocol-hash.ts`. Verify `tests/yardstick.test.ts` passes before trusting any result.
3. **Evaluation Split & Seed Hygiene:**
   - **Train seeds:** `[1001..1999]` (rotated each iteration).
   - **Tier-1 Dev seeds (3–5 days):** `[48, 7, 13, 29]` (fast behavioral + physiological diagnostics only).
   - **Tier-2 Confirm seeds (14–30 days, wet + lean calendar starts):** `[21, 53, 89]` (38 fitted targets + movement straightness + unseen playback/snake perturbations).
   - **Tier-3 Sealed Final seeds:** `[3011, 3643, 4111, 4222, 4333]` — **NEVER run during autoresearch!** Reserved strictly for one-shot cold scoring of final winning arms on the **104 clean sealed held-out wild targets**.
4. **Budget & Safety Guards:**
   - Every Endor call passes through `SpendGuard(max_usd=...)`.
   - Zero secrets ever logged, echoed, or written to ledger files.

---

## 2. Single Mutable Hypothesis Surface (One Axis Per Iteration)

Each autoresearch iteration modifies **exactly ONE controlled axis** from the current best baseline (recorded in `artifacts/v2/ledger.jsonl`), never bundling unrelated changes:

| Axis | Allowed Mutations |
| :--- | :--- |
| **A. Reward Shaping (Arm 2 / Arm 3)** | Homeostatic drive weights (`energy`, `water`, `sleep`, `thermal`, `injury`, `stress`, `social`, `affiliation`, `alivePerHour`), discount factor `gamma`, bout vs. terminal weighting, or (Arm 3 only) fast-fitted target shaping coefficient. |
| **B. RL Optimization** | Algorithm (`mpo` vs. `awr`), MPO mirror-descent step `eta` (`0.2..1.5`), AWR temperature `beta`, LoRA `rank` (`8, 16, 32`), learning rate (`3e-5..3e-4`), sampling `temperature` (`0.7..1.3`), batch size (`32..256`). |
| **C. Curriculum & Horizon** | Rollout horizon (`1d -> 3d -> 7d`), burn-in length, mixed wet-season + lean-season calendar starts. |
| **D. Compact Packet Representation (`<= 256` tok)** | Field formatting/ordering inside `src/kernel/packet-v2.ts` (only while maintaining strict score-blind neutrality and `<= 256` tokens!). |
| **E. Model Scale (Experiment 2)** | `micro-mlp` -> `fastino/gliner2.5-decide` -> `mapika/decider-2b` -> `vllm-sr/decision-2.0-nox-4b`. |

---

## 3. Execution Phases & Acceptance Criteria

### Phase 4A — Laptop Micro-MLP Kill-Test (`$0`, max 15 min/iteration)
Run `training/v2/train_mlp.py` first until a ~95K-param numeric policy clears **all Tier-1 Viability Gates** under **Arm 2 (Pure Homeostatic RL)**:
- `deaths == 0` across all 4 dev seeds
- `meanDailyKm >= 1.2` AND `pathStraightness >= 0.25` (proves closed-loop RL cures sedentary collapse without oscillation)
- `meanEnergyDeficit < 0.35`, `meanWaterDeficit < 0.25`
- Beats random/untouched baseline on Tier-1 composite Dev Score $S_{\text{dev}}$ by `>= +0.15`

**Kill-switch:** If Micro-MLP cannot achieve viable foraging + ranging after 5 reward-shaping iterations on laptop CPU (`$0`), STOP and diagnose the physiological reward or legal menu before spending a cent on Endor.

### Phase 4B — Endor `0.9.0` Zero-Shot Base-Model Selection (`<= $0.25`)
1. Export 1,000 balanced Stage-1 + Stage-2 (`kind`, `eat_here`, `go_to_food`, `drink`, `groom`, `greet_or_appease`) compact `<= 256`-token packets from rules/dev rollouts.
2. Run `training/v2/endor_eval.py --live --max-usd 0.25` across `fastino/gliner2.5-decide`, `mapika/decider-2b`, and `vllm-sr/decision-2.0-nox-4b`.
3. Record baseline accuracy, cross-entropy, Brier score, and latency in `artifacts/v2/ledger.jsonl`.

### Phase 4C — Endor `0.9.0` Closed-Loop RL Autoresearch (`<= $3.00/run`, `<= $15.00` phase cap)
For each experiment cycle (one hypothesis at a time):
1. **Register hypothesis** in `artifacts/v2/ledger.jsonl` before launching (`run_id`, `parent_id`, `arm`, `axis_changed`, `hypothesis`, `max_usd`).
2. **Train** via `training/v2/endor_rl.py` using `run.predict()` + Soft-Target MPO/AWR + `endor.Steps()`.
3. **Evaluate on Tier-1 Dev Gate** (4 dev seeds × 3 days).
4. **Keep / Discard rule:**
   - **DISCARD** immediately if any Tier-1 viability check fails (`deaths > 0`, `meanDailyKm < 1.0`, `straightness < 0.20`, `fallbackRate >= 0.02`, or `S_dev` regresses).
   - **KEEP** as new parent checkpoint ONLY if all viability gates pass AND `S_dev` improves by `>= +0.03` (or ties `S_dev` while reducing cost/model scale).
5. **Promote to Tier-2 Confirm Gate** whenever a new best `S_dev` beats the previous confirmed best by `>= +0.08`: run 14-day wet + lean-season confirmation + unseen `playback-stranger` / `snake-model` perturbation probes.

### Phase 4D — One-Shot Sealed Evaluation & App Promotion
Once Arms 1, 2, and 3 stabilize on Tier-2:
1. Run **Tier-3 Sealed Final Evaluation** ONCE per winning arm on the 5 sealed seeds, logging the exact score across all **104 clean sealed held-out wild targets**.
2. Run Experiment 3 state ablations (`no-endocrine`, `no-memory`, `periodic-polling`) on the winning Endor RL model.
3. Promote the winning model via `client.custom_models.promote("<winner>")` and verify live 3D forest playback through `server/endor.ts` (`/api/providers/endor/decide`).

---

## 4. Ledger Format (`artifacts/v2/ledger.jsonl`)

Every iteration appends one immutable JSON line:

```json
{
  "run_id": "arm2-mpo-001",
  "parent_id": "base-decider-2b",
  "arm": "homeostasis",
  "model": "mapika/decider-2b",
  "axis": "rl_optimization",
  "hypothesis": "Soft-target MPO eta=0.6 over 16 parallel worlds cures sedentary collapse without field targets",
  "tier1": {"deaths": 0, "mean_daily_km": 2.14, "straightness": 0.39, "s_dev": -0.42, "fallback_rate": 0.004},
  "spent_usd": 1.18,
  "verdict": "KEEP"
}
```
