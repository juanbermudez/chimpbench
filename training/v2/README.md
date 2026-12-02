# ChimpBench v2 Training (`Endor >= 0.9.0` + Local Micro-MLP)

Clean v2 training pipeline replacing the archived R4–R16 / Endor `0.8.0` supervised scripts (`archive/training/decide_ft/`).

## Environment Setup

```bash
cd /Users/juanbermudez/Desktop/chimpbench
uv venv training/v2/.venv --python 3.12
uv pip install --python training/v2/.venv/bin/python "endor>=0.9.0" numpy torch
```

Set `ENDOR_API_KEY` in the gitignored repo `.env` (never commit or log it), then check balance and limits:

```bash
training/v2/.venv/bin/endor whoami
```

## Planned 4-File Pipeline

1. `env_bridge.py` — stdio JSONL bridge to `src/rl/vec-env.ts` (`N = 16–64` parallel worlds, fast rollout mode).
2. `train_mlp.py` — Phase 1 laptop kill-test (~100K-param numeric policy over `observeTensor`, `$0`, minutes to iterate).
3. `endor_eval.py` — zero-shot & checkpoint comparison across `fastino/gliner2.5-decide`, `mapika/decider-2b`, and `vllm-sr/decision-2.0-nox-4b` via `client.evaluations.create()`, plus frozen 150-target (`38` fitted / `104` clean held-out) field evaluation.
4. `endor_rl.py` — Endor `0.9.0` closed-loop RL (`client.custom_models.create`, batched `run.predict` on live GPU, soft-target MPO / AWR strictly within `weight >= 0` & `loss_fn="cross_entropy"`, pipelined `endor.Steps()`, hard dollar budget guard, `client.custom_models.promote`).
