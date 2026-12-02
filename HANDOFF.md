# ChimpBench v2 Handoff

**Current branch:** `main` (v1 history preserved permanently at git tag `legacy-v1`, commit `ee239e7d`).

## Current State

1. **Repo Reset Complete:** Legacy v1 staging docs (333 files), legacy R4–R16 / Endor `0.8.0` trainers (40 files), 235 legacy stage scripts, 60 legacy stage tests, `src/rw*`, and obsolete R12/RW test data have been stripped from `main` while preserving the **October 7 `protocolHash()` cryptographic freeze** (`data/targets.json`, `src/field/`, `src/compare/`, and the 7 hashed evaluator scripts). See [docs/LEGACY-BRANCH-AUDIT.md](docs/LEGACY-BRANCH-AUDIT.md).
2. **Core Engine v2 Seam Ready (`$0`):**
   - Score-blind two-stage legal menus (`src/sim/legal.ts`, `buildLegalRequest` in `src/sim/request.ts`).
   - Canonical compact neutral packet (`src/kernel/packet-v2.ts`, `<= 256` tokens guaranteed) + numeric observation/option tensor (`src/rl/tensor.ts`).
   - Vectorized multi-world rollout engine (`src/rl/vec-env.ts`, `src/rl/reward.ts`, `src/rl/worker.ts`) using the viable `data/presets/M6-W50.json` mechanistic base (`pithFibreSwallowed: 0.5`).
   - Clean `training/v2/` pipeline for **Endor `>= 0.9.0`** (`env_bridge.py`, `train_mlp.py`, `endor_eval.py`, `endor_rl.py`) and `server/endor.ts` for exact-parity serving via `POST /v1/systemone`.
3. **Autoresearch Map & Primate Eval Audit Ready:** See [docs/AUTORESEARCH-MAP.md](docs/AUTORESEARCH-MAP.md) and [training/v2/program.md](training/v2/program.md).

## Next Step (Awaiting Human Review Gate)

Do not start Stage 4 live training runs or spend Endor credits until Juan reviews and approves [docs/AUTORESEARCH-MAP.md](docs/AUTORESEARCH-MAP.md) and sets the budget cap and `ENDOR_API_KEY` in the gitignored `.env`.
