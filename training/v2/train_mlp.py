"""Phase 1 local laptop kill-test: ~100K-param Micro-MLP actor-critic over observeTensor ($0)."""
from __future__ import annotations

import argparse
import json
import math
from pathlib import Path
import random
from typing import Any

from env_bridge import VecEnvBridge, collect_rollout


def compute_returns_and_advantages(
    transitions: list[Any],
    gamma: float = 0.97,
) -> list[float]:
    """Discounted per-chimp returns normalized across the batch into clipped advantages."""
    by_agent: dict[tuple[int, int], list[int]] = {}
    for i, tr in enumerate(transitions):
        by_agent.setdefault((tr.world_idx, tr.chimp_id), []).append(i)

    returns = [0.0] * len(transitions)
    for idxs in by_agent.values():
        g = 0.0
        for i in reversed(idxs):
            g = transitions[i].reward + gamma * g
            returns[i] = g

    if not returns:
        return []
    mean = sum(returns) / len(returns)
    var = sum((x - mean) ** 2 for x in returns) / max(1, len(returns))
    std = math.sqrt(var) + 1e-6
    return [max(-4.0, min(4.0, (x - mean) / std)) for x in returns]


def train_mlp(args: argparse.Namespace) -> dict[str, Any]:
    try:
        import torch
        import torch.nn as nn
        import torch.nn.functional as F
    except ImportError as exc:
        raise SystemExit(
            "PyTorch is required for train_mlp.py. Install in training/v2/.venv:\n"
            "  uv venv training/v2/.venv --python 3.12 && "
            "uv pip install --python training/v2/.venv/bin/python torch numpy 'endor>=0.9.0'"
        ) from exc

    class MicroMlpPolicy(nn.Module):
        """~95K-param variable-action-set policy: scores each (obs, option_i) pair independently."""

        def __init__(self, obs_dim: int, opt_dim: int, hidden: int = 128) -> None:
            super().__init__()
            self.obs_enc = nn.Sequential(
                nn.Linear(obs_dim, hidden),
                nn.LayerNorm(hidden),
                nn.SiLU(),
                nn.Linear(hidden, hidden),
                nn.SiLU(),
            )
            self.opt_enc = nn.Sequential(
                nn.Linear(opt_dim, hidden),
                nn.LayerNorm(hidden),
                nn.SiLU(),
            )
            self.scorer = nn.Sequential(
                nn.Linear(hidden * 2, hidden),
                nn.SiLU(),
                nn.Linear(hidden, 1),
            )
            self.value_head = nn.Linear(hidden, 1)

        def forward_one(self, obs_t: torch.Tensor, opts_t: torch.Tensor) -> tuple[torch.Tensor, torch.Tensor]:
            h_obs = self.obs_enc(obs_t)  # [H]
            h_opt = self.opt_enc(opts_t)  # [K, H]
            h_rep = h_obs.unsqueeze(0).expand(h_opt.shape[0], -1)
            logits = self.scorer(torch.cat([h_rep, h_opt], dim=-1)).squeeze(-1)  # [K]
            value = self.value_head(h_obs).squeeze(-1)
            return logits, value

    torch.manual_seed(args.seed)
    rng = random.Random(args.seed)
    seeds = [args.seed_base + i * 7 for i in range(args.worlds)]

    env_cfg = {
        "seeds": seeds,
        "burnInDays": args.burn_in_days,
        "horizonDays": args.horizon_days,
        "maxBatchSize": 256,
        "includeTensor": True,
        "includePacket": False,
        "phaseMenu": True,
    }

    history: list[dict[str, Any]] = []
    out_dir = Path(args.out_dir)
    out_dir.mkdir(parents=True, exist_ok=True)

    with VecEnvBridge(env_cfg) as bridge:
        init_probe = bridge.init()
        model = MicroMlpPolicy(int(init_probe["obsDim"]), int(init_probe["optDim"]), hidden=args.hidden)
        param_count = sum(p.numel() for p in model.parameters())
        optimizer = torch.optim.AdamW(model.parameters(), lr=args.lr, weight_decay=1e-4)

        def policy_fn(batch: list[dict[str, Any]]) -> list[tuple[int, list[float]]]:
            out: list[tuple[int, list[float]]] = []
            with torch.no_grad():
                for item in batch:
                    ten = item["tensor"]
                    obs_t = torch.tensor(ten["obs"], dtype=torch.float32)
                    opts_t = torch.tensor(ten["options"], dtype=torch.float32)
                    logits, _ = model.forward_one(obs_t, opts_t)
                    probs = F.softmax(logits / args.temperature, dim=-1).tolist()
                    # Categorical sample
                    u = rng.random()
                    acc = 0.0
                    pick = len(probs) - 1
                    for idx, p in enumerate(probs):
                        acc += p
                        if u <= acc:
                            pick = idx
                            break
                    out.append((pick, probs))
            return out

        for it in range(args.iterations):
            iter_seeds = [args.seed_base + it * 97 + i * 7 for i in range(args.worlds)]
            rollout = collect_rollout(bridge, policy_fn, seeds=iter_seeds, reset_first=True)
            advs = compute_returns_and_advantages(rollout.transitions, gamma=args.gamma)

            # PPO-style clipped policy gradient + entropy bonus
            idxs = list(range(len(rollout.transitions)))
            total_loss = 0.0
            updates = 0
            for _ in range(args.epochs):
                rng.shuffle(idxs)
                for start in range(0, len(idxs), args.batch_size):
                    mb = idxs[start : start + args.batch_size]
                    if not mb:
                        continue
                    losses = []
                    for j in mb:
                        tr = rollout.transitions[j]
                        if tr.obs is None or tr.options is None:
                            continue
                        obs_t = torch.tensor(tr.obs, dtype=torch.float32)
                        opts_t = torch.tensor(tr.options, dtype=torch.float32)
                        logits, val = model.forward_one(obs_t, opts_t)
                        log_probs = F.log_softmax(logits, dim=-1)
                        probs = log_probs.exp()
                        old_p = max(1e-6, tr.probs[tr.chosen_idx])
                        ratio = torch.exp(log_probs[tr.chosen_idx] - math.log(old_p))
                        adv = advs[j]
                        surr1 = ratio * adv
                        surr2 = torch.clamp(ratio, 1.0 - args.clip, 1.0 + args.clip) * adv
                        entropy = -(probs * log_probs).sum()
                        v_loss = 0.25 * (val - tr.reward) ** 2
                        losses.append(-torch.min(surr1, surr2) + v_loss - args.ent_coef * entropy)
                    if not losses:
                        continue
                    loss = torch.stack(losses).mean()
                    optimizer.zero_grad()
                    loss.backward()
                    nn.utils.clip_grad_norm_(model.parameters(), 1.0)
                    optimizer.step()
                    total_loss += float(loss.item())
                    updates += 1

            mean_km = sum(s["meanDailyKm"] for s in rollout.stats) / max(1, len(rollout.stats))
            mean_rew = sum(s["meanReward"] for s in rollout.stats) / max(1, len(rollout.stats))
            deaths = sum(s["deaths"] for s in rollout.stats)
            rec = {
                "iter": it,
                "params": param_count,
                "transitions": len(rollout.transitions),
                "mean_reward": round(mean_rew, 4),
                "mean_daily_km": round(mean_km, 3),
                "deaths": deaths,
                "loss": round(total_loss / max(1, updates), 4),
            }
            history.append(rec)
            print(json.dumps(rec), flush=True)

        ckpt_path = out_dir / "micro_mlp.pt"
        torch.save({"state_dict": model.state_dict(), "obs_dim": init_probe["obsDim"], "opt_dim": init_probe["optDim"], "hidden": args.hidden}, ckpt_path)
        (out_dir / "history.jsonl").write_text("\n".join(json.dumps(r) for r in history) + "\n")

    return {"params": param_count, "history": history}


def parse_args() -> argparse.Namespace:
    p = argparse.ArgumentParser(description="Train Phase 1 local Micro-MLP baseline over observeTensor ($0)")
    p.add_argument("--worlds", type=int, default=8)
    p.add_argument("--burn-in-days", type=float, default=0.5)
    p.add_argument("--horizon-days", type=float, default=2.0)
    p.add_argument("--iterations", type=int, default=10)
    p.add_argument("--epochs", type=int, default=2)
    p.add_argument("--batch-size", type=int, default=64)
    p.add_argument("--hidden", type=int, default=128)
    p.add_argument("--lr", type=float, default=3e-4)
    p.add_argument("--gamma", type=float, default=0.97)
    p.add_argument("--clip", type=float, default=0.2)
    p.add_argument("--ent-coef", type=float, default=0.01)
    p.add_argument("--temperature", type=float, default=1.0)
    p.add_argument("--seed", type=int, default=42)
    p.add_argument("--seed-base", type=int, default=1001)
    p.add_argument("--out-dir", type=str, default="artifacts/v2/micro-mlp")
    return p.parse_args()


if __name__ == "__main__":
    train_mlp(parse_args())
