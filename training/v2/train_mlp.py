"""Phase 4A local laptop kill-test: ~95K-param batched PyTorch Micro-MLP under Pure Homeostatic RL ($0)."""
from __future__ import annotations

import argparse
import json
import math
from pathlib import Path
import random
import time
from typing import Any

from env_bridge import Transition, VecEnvBridge, collect_rollout


DEV_SEEDS = [48, 7, 13, 29]


def compute_returns_and_advantages(
    transitions: list[Transition],
    gamma: float = 0.97,
) -> tuple[list[float], list[float]]:
    """Discounted per-chimp returns and batch-standardized advantages."""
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
        return [], []
    mean = sum(returns) / len(returns)
    var = sum((x - mean) ** 2 for x in returns) / max(1, len(returns))
    std = math.sqrt(var) + 1e-6
    advs = [max(-4.0, min(4.0, (x - mean) / std)) for x in returns]
    return returns, advs


def summarize_stats(stats: list[dict[str, Any]]) -> dict[str, Any]:
    n = max(1, len(stats))
    avg = lambda k: round(sum(float(s.get(k, 0.0)) for s in stats) / n, 4)
    day_avg = lambda k: round(sum(float(s.get("daytimeShares", {}).get(k, 0.0)) for s in stats) / n, 3)
    tot_dec = sum(int(s.get("decisions", 0)) for s in stats)
    tot_fb = sum(int(s.get("fallbacks", 0)) for s in stats)
    return {
        "deaths": sum(int(s.get("deaths", 0)) for s in stats),
        "mean_reward": avg("meanReward"),
        "mean_daily_km": round(avg("meanDailyKm"), 3),
        "straightness": round(avg("pathStraightness"), 3),
        "night_nest_share": round(avg("nightNestShare"), 3),
        "energy_deficit": round(avg("meanEnergyDeficit"), 3),
        "water_deficit": round(avg("meanWaterDeficit"), 3),
        "tier1_score": avg("tier1Score"),
        "day_forage": day_avg("forage"),
        "day_travel": day_avg("travel"),
        "day_groom": day_avg("groom"),
        "day_rest": day_avg("restInclGroom"),
        "fallback_rate": round(tot_fb / max(1, tot_dec + tot_fb), 4),
    }


def train_mlp(args: argparse.Namespace) -> dict[str, Any]:
    import numpy as np
    import torch
    import torch.nn as nn
    import torch.nn.functional as F

    class MicroMlpPolicy(nn.Module):
        """~95K-param batched variable-action-set policy: scores [B, K, OPT_DIM] conditioned on [B, OBS_DIM]."""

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

        def forward_batch(
            self,
            obs_b: torch.Tensor,      # [B, OBS_DIM]
            opts_b: torch.Tensor,     # [B, K, OPT_DIM]
            mask_b: torch.Tensor,     # [B, K] bool (True = valid option)
        ) -> tuple[torch.Tensor, torch.Tensor]:
            h_obs = self.obs_enc(obs_b)  # [B, H]
            h_opt = self.opt_enc(opts_b)  # [B, K, H]
            h_rep = h_obs.unsqueeze(1).expand(-1, h_opt.shape[1], -1)
            logits = self.scorer(torch.cat([h_rep, h_opt], dim=-1)).squeeze(-1)  # [B, K]
            logits = logits.masked_fill(~mask_b, -1e9)
            values = self.value_head(h_obs).squeeze(-1)  # [B]
            return logits, values

    def pack_batch(obs_list: list[list[float]], opts_list: list[list[list[float]]], obs_dim: int, opt_dim: int):
        b = len(obs_list)
        k_max = max(len(o) for o in opts_list)
        obs_arr = np.asarray(obs_list, dtype=np.float32)
        opts_arr = np.zeros((b, k_max, opt_dim), dtype=np.float32)
        mask_arr = np.zeros((b, k_max), dtype=np.bool_)
        for i, opts in enumerate(opts_list):
            k = len(opts)
            opts_arr[i, :k, :] = np.asarray(opts, dtype=np.float32)
            mask_arr[i, :k] = True
        return torch.from_numpy(obs_arr), torch.from_numpy(opts_arr), torch.from_numpy(mask_arr)

    torch.manual_seed(args.seed)
    np.random.seed(args.seed)
    rng = random.Random(args.seed)

    train_cfg = {
        "seeds": [args.seed_base + i * 7 for i in range(args.worlds)],
        "burnInDays": args.burn_in_days,
        "horizonDays": args.horizon_days,
        "maxBatchSize": 512,
        "includeTensor": True,
        "includePacket": False,
        "phaseMenu": args.phase_menu,
    }
    dev_cfg = {
        "seeds": DEV_SEEDS[: args.dev_worlds],
        "burnInDays": args.burn_in_days,
        "horizonDays": args.dev_horizon_days,
        "maxBatchSize": 512,
        "includeTensor": True,
        "includePacket": False,
        "phaseMenu": args.phase_menu,
    }

    out_dir = Path(args.out_dir)
    out_dir.mkdir(parents=True, exist_ok=True)
    history: list[dict[str, Any]] = []

    with VecEnvBridge(train_cfg) as train_bridge, VecEnvBridge(dev_cfg) as dev_bridge:
        probe = train_bridge.init()
        obs_dim, opt_dim = int(probe["obsDim"]), int(probe["optDim"])
        dev_bridge.init()

        model = MicroMlpPolicy(obs_dim, opt_dim, hidden=args.hidden)
        param_count = sum(p.numel() for p in model.parameters())
        optimizer = torch.optim.AdamW(model.parameters(), lr=args.lr, weight_decay=1e-4)

        def make_policy(temperature: float, deterministic: bool = False):
            def policy_fn(batch: list[dict[str, Any]]) -> list[tuple[int, list[float]]]:
                obs_list = [it["tensor"]["obs"] for it in batch]
                opts_list = [it["tensor"]["options"] for it in batch]
                obs_t, opts_t, mask_t = pack_batch(obs_list, opts_list, obs_dim, opt_dim)
                with torch.no_grad():
                    logits, _ = model.forward_batch(obs_t, opts_t, mask_t)
                    probs_b = F.softmax(logits / max(1e-3, temperature), dim=-1).cpu().numpy()
                out: list[tuple[int, list[float]]] = []
                for i, opts in enumerate(opts_list):
                    k = len(opts)
                    p = probs_b[i, :k].astype(float)
                    s = float(p.sum())
                    p = (p / s) if s > 0 else np.full(k, 1.0 / k)
                    if deterministic:
                        pick = int(np.argmax(p))
                    else:
                        u = rng.random()
                        acc = 0.0
                        pick = k - 1
                        for idx, pv in enumerate(p):
                            acc += float(pv)
                            if u <= acc:
                                pick = idx
                                break
                    out.append((pick, [float(x) for x in p]))
                return out
            return policy_fn

        # Baseline untouched evaluation on fixed Tier-1 dev seeds before training
        t0 = time.monotonic()
        base_dev = collect_rollout(dev_bridge, make_policy(args.temperature, deterministic=False), seeds=DEV_SEEDS[: args.dev_worlds], reset_first=True)
        base_rec = {"iter": -1, "phase": "untouched_dev", "params": param_count, "sec": round(time.monotonic() - t0, 1), **summarize_stats(base_dev.stats)}
        history.append(base_rec)
        print(json.dumps(base_rec), flush=True)

        best_dev_score = float(base_rec["tier1_score"])
        best_state = {k: v.clone() for k, v in model.state_dict().items()}

        for it in range(args.iterations):
            t_it = time.monotonic()
            iter_seeds = [args.seed_base + it * 97 + i * 7 for i in range(args.worlds)]
            rollout = collect_rollout(train_bridge, make_policy(args.temperature, deterministic=False), seeds=iter_seeds, reset_first=True)
            returns, advs = compute_returns_and_advantages(rollout.transitions, gamma=args.gamma)

            # Filter valid tensor transitions and run fast batched PPO updates
            valid = [i for i, tr in enumerate(rollout.transitions) if tr.obs is not None and tr.options is not None]
            total_loss = 0.0
            updates = 0
            for _ in range(args.epochs):
                rng.shuffle(valid)
                for start in range(0, len(valid), args.batch_size):
                    mb = valid[start : start + args.batch_size]
                    if len(mb) < 2:
                        continue
                    obs_t, opts_t, mask_t = pack_batch(
                        [rollout.transitions[j].obs for j in mb],      # type: ignore[misc]
                        [rollout.transitions[j].options for j in mb],  # type: ignore[misc]
                        obs_dim,
                        opt_dim,
                    )
                    act_t = torch.tensor([rollout.transitions[j].chosen_idx for j in mb], dtype=torch.long)
                    old_p_t = torch.tensor(
                        [max(1e-6, rollout.transitions[j].probs[rollout.transitions[j].chosen_idx]) for j in mb],
                        dtype=torch.float32,
                    )
                    adv_t = torch.tensor([advs[j] for j in mb], dtype=torch.float32)
                    ret_t = torch.tensor([returns[j] for j in mb], dtype=torch.float32)

                    logits, vals = model.forward_batch(obs_t, opts_t, mask_t)
                    log_probs = F.log_softmax(logits, dim=-1)
                    probs = log_probs.exp()
                    chosen_lp = log_probs.gather(1, act_t.unsqueeze(1)).squeeze(1)
                    ratio = torch.exp(chosen_lp - torch.log(old_p_t))
                    surr1 = ratio * adv_t
                    surr2 = torch.clamp(ratio, 1.0 - args.clip, 1.0 + args.clip) * adv_t
                    # Masked entropy over valid options only
                    ent = -(probs * log_probs * mask_t.float()).sum(dim=-1).mean()
                    v_loss = F.smooth_l1_loss(vals, ret_t)
                    loss = -torch.min(surr1, surr2).mean() + 0.25 * v_loss - args.ent_coef * ent

                    optimizer.zero_grad()
                    loss.backward()
                    nn.utils.clip_grad_norm_(model.parameters(), 1.0)
                    optimizer.step()
                    total_loss += float(loss.item())
                    updates += 1

            rec: dict[str, Any] = {
                "iter": it,
                "phase": "train",
                "transitions": len(valid),
                "loss": round(total_loss / max(1, updates), 4),
                "sec": round(time.monotonic() - t_it, 1),
                **summarize_stats(rollout.stats),
            }

            if (it + 1) % args.eval_every == 0 or it == args.iterations - 1:
                dev_rollout = collect_rollout(dev_bridge, make_policy(args.eval_temp, deterministic=False), seeds=DEV_SEEDS[: args.dev_worlds], reset_first=True)
                dev_sum = summarize_stats(dev_rollout.stats)
                rec["dev"] = dev_sum
                if dev_sum["deaths"] == 0 and dev_sum["tier1_score"] > best_dev_score:
                    best_dev_score = float(dev_sum["tier1_score"])
                    best_state = {k: v.clone() for k, v in model.state_dict().items()}
                    rec["new_best"] = True

            history.append(rec)
            print(json.dumps(rec), flush=True)

        torch.save(
            {"state_dict": best_state, "obs_dim": obs_dim, "opt_dim": opt_dim, "hidden": args.hidden, "best_dev_score": best_dev_score},
            out_dir / "micro_mlp_best.pt",
        )
        (out_dir / "history.jsonl").write_text("\n".join(json.dumps(r) for r in history) + "\n")

    return {"params": param_count, "best_dev_score": best_dev_score, "history": history}


def parse_args() -> argparse.Namespace:
    p = argparse.ArgumentParser(description="Train Phase 4A local Micro-MLP under Pure Homeostatic RL ($0)")
    p.add_argument("--worlds", type=int, default=8)
    p.add_argument("--dev-worlds", type=int, default=4)
    p.add_argument("--burn-in-days", type=float, default=0.25)
    p.add_argument("--horizon-days", type=float, default=1.5)
    p.add_argument("--dev-horizon-days", type=float, default=2.0)
    p.add_argument("--iterations", type=int, default=10)
    p.add_argument("--eval-every", type=int, default=2)
    p.add_argument("--epochs", type=int, default=3)
    p.add_argument("--batch-size", type=int, default=256)
    p.add_argument("--hidden", type=int, default=128)
    p.add_argument("--lr", type=float, default=5e-4)
    p.add_argument("--gamma", type=float, default=0.97)
    p.add_argument("--clip", type=float, default=0.2)
    p.add_argument("--ent-coef", type=float, default=0.015)
    p.add_argument("--temperature", type=float, default=1.0)
    p.add_argument("--eval-temp", type=float, default=0.8)
    p.add_argument("--phase-menu", action="store_true", help="Re-enable legacy dusk/night phaseMenu (default OFF)")
    p.add_argument("--seed", type=int, default=42)
    p.add_argument("--seed-base", type=int, default=1001)
    p.add_argument("--out-dir", type=str, default="artifacts/v2/micro-mlp")
    return p.parse_args()


if __name__ == "__main__":
    train_mlp(parse_args())
