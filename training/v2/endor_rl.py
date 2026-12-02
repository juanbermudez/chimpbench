"""
Endor >= 0.9.0 closed-loop RL trainer for ChimpBench v2.

Key design invariants (matching Endor 0.9.0 docs):
1. Uses client.custom_models.create(name, base_model="owner/model", rank=...) — never removed v0.8 /v1/projects/{p}/runs.
2. Collects online vectorized multi-world rollouts locally (free idle GPU time between calls) and scores up to
   1,024 compact <= 256-token decision packets per call directly on the live training GPU via run.predict(rows).
3. Respects Endor's hard datum constraints (loss_fn in {"cross_entropy", "brier"}, weight >= 0) via:
   - Soft-Target MPO / mirror descent: q_t(a) proportional to p_old(a) * exp(eta * A_t * I[a == a_t]),
     producing strictly valid simplex probs (sum == 1, >= 0) that reinforce A_t > 0 AND suppress A_t < 0
     with built-in KL stability!
   - Optional AWR (Advantage-Weighted Regression): strictly positive weights clip(exp(A_t / beta), 0, w_max).
4. Pipelines gradient updates via endor.Steps() (2 steps in flight) and enforces a hard dollar SpendGuard.
"""
from __future__ import annotations

import argparse
from dataclasses import dataclass
import json
import math
from pathlib import Path
import random
import re
import time
from typing import Any

from env_bridge import Transition, VecEnvBridge, collect_rollout


PACKET_V2_MAX_TOKENS = 256
ENDOR_GPU_USD_PER_HOUR = 7.0
ENDOR_MAX_BATCH = 1024


class BudgetExceededError(RuntimeError):
    """Raised before executing any Endor GPU call that would exceed the configured dollar cap."""


@dataclass
class SpendGuard:
    max_usd: float
    gpu_usd_per_hour: float = ENDOR_GPU_USD_PER_HOUR
    min_session_sec: float = 60.0
    gpu_seconds_used: float = 0.0
    sessions_started: int = 0

    @property
    def billed_seconds(self) -> float:
        floor = self.min_session_sec * max(1, self.sessions_started) if self.gpu_seconds_used > 0 else 0.0
        return max(self.gpu_seconds_used, floor)

    @property
    def spent_usd(self) -> float:
        return (self.billed_seconds / 3600.0) * self.gpu_usd_per_hour

    def start_session(self) -> None:
        self.sessions_started += 1
        projected = (max(self.gpu_seconds_used, self.min_session_sec * self.sessions_started) / 3600.0) * self.gpu_usd_per_hour
        if projected > self.max_usd + 1e-9:
            raise BudgetExceededError(
                f"Session minimum (${projected:.4f}) exceeds max_usd (${self.max_usd:.4f})"
            )

    def check_before_call(self, est_gpu_sec: float = 1.0) -> None:
        projected_sec = max(self.gpu_seconds_used + max(0.0, est_gpu_sec), self.min_session_sec * max(1, self.sessions_started))
        projected_usd = (projected_sec / 3600.0) * self.gpu_usd_per_hour
        if projected_usd > self.max_usd + 1e-9:
            raise BudgetExceededError(
                f"Projected spend ${projected_usd:.4f} (after +{est_gpu_sec:.1f}s) exceeds cap ${self.max_usd:.4f}"
            )

    def record_gpu_seconds(self, gpu_sec: float) -> None:
        self.gpu_seconds_used += max(0.0, float(gpu_sec))


_TOK_SPLIT = re.compile(r'[\s,.:;{}\[\]"()]+')


def estimate_packet_tokens(packet: dict[str, Any]) -> int:
    """Conservative upper-bound token estimator matching src/kernel/packet-v2.ts bit-for-bit."""
    raw = json.dumps({"state": packet["state"], "questions": packet["questions"]}, ensure_ascii=False, separators=(",", ":"))
    by_chars = math.ceil(len(raw) / 3.2)
    by_words = math.ceil(len([t for t in _TOK_SPLIT.split(raw) if t]) * 1.35)
    return max(by_chars, by_words)


def compute_bout_advantages(transitions: list[Transition], gamma: float = 0.97, clip_adv: float = 3.0) -> list[float]:
    """Compute per-chimp discounted returns and standardize into clipped advantages across the batch."""
    if not transitions:
        return []
    by_agent: dict[tuple[int, int], list[int]] = {}
    for i, tr in enumerate(transitions):
        by_agent.setdefault((tr.world_idx, tr.chimp_id), []).append(i)

    returns = [0.0] * len(transitions)
    for idxs in by_agent.values():
        g = 0.0
        for i in reversed(idxs):
            g = transitions[i].reward + gamma * g
            returns[i] = g

    mean = sum(returns) / len(returns)
    var = sum((x - mean) ** 2 for x in returns) / max(1, len(returns))
    std = math.sqrt(var) + 1e-6
    return [max(-clip_adv, min(clip_adv, (x - mean) / std)) for x in returns]


def mpo_soft_target(
    probs: list[float],
    chosen_idx: int,
    advantage: float,
    eta: float = 0.6,
    min_prob: float = 1e-4,
) -> list[float]:
    """
    KL-regularized Maximum a Posteriori Policy Optimisation (MPO) / mirror-descent target:
      q(a) proportional to p_old(a) * exp(eta * advantage * I[a == chosen_idx])
    Strictly valid simplex (all entries > 0, sum == 1.0) for BOTH positive and negative advantages,
    compatible with Endor's cross_entropy soft-label contract and weight >= 0 constraint.
    """
    k = len(probs)
    if k < 2:
        return [1.0] if k == 1 else []
    if not (0 <= chosen_idx < k):
        raise ValueError(f"chosen_idx {chosen_idx} out of range for {k} options")

    # Floor reference distribution to avoid zero-mass lock-in
    base = [max(min_prob, float(p)) for p in probs]
    s_base = sum(base)
    base = [p / s_base for p in base]

    # Stable log-space tilt on chosen action only
    tilt = max(-4.0, min(4.0, eta * float(advantage)))
    unnorm = [p * (math.exp(tilt) if i == chosen_idx else 1.0) for i, p in enumerate(base)]
    total = sum(unnorm)
    q = [u / total for u in unnorm]

    # Re-normalize exact float sum to 1.0
    drift = 1.0 - sum(q)
    q[chosen_idx] = max(0.0, q[chosen_idx] + drift)
    return q


def awr_weight(advantage: float, beta: float = 1.0, w_max: float = 5.0) -> float:
    """Strictly non-negative Advantage-Weighted Regression weight clip(exp(A / beta), 0, w_max)."""
    if beta <= 0:
        raise ValueError("beta must be > 0")
    scaled = max(-20.0, min(20.0, float(advantage) / beta))
    return max(0.0, min(w_max, math.exp(scaled)))


def build_endor_rl_datum(
    tr: Transition,
    advantage: float,
    mode: str = "mpo",
    eta: float = 0.6,
    awr_beta: float = 1.0,
    awr_max_w: float = 5.0,
) -> dict[str, Any]:
    """
    Convert a rollout Transition + advantage into an Endor >= 0.9.0 training datum.
    Enforces:
      - packet token estimate <= 256 (0% truncation even on fastino/gliner2.5-decide)
      - weight >= 0
      - soft target probabilities >= 0 and summing to 1.0
    """
    if tr.packet is None:
        raise ValueError("Transition is missing canonical v2 packet")
    toks = estimate_packet_tokens(tr.packet)
    if toks > PACKET_V2_MAX_TOKENS:
        raise ValueError(f"Packet exceeded v2 token ceiling: {toks} > {PACKET_V2_MAX_TOKENS}")

    criteria = tr.packet["questions"]["action"]["criteria"]
    keys = list(criteria.keys())
    if len(keys) != tr.num_options or len(tr.probs) != tr.num_options:
        raise ValueError("Option count mismatch between packet criteria and transition probs")

    if mode == "mpo":
        target_probs = mpo_soft_target(tr.probs, tr.chosen_idx, advantage, eta=eta)
        weight = 1.0
        target = {"probs": {k: p for k, p in zip(keys, target_probs)}}
    elif mode == "awr":
        weight = awr_weight(advantage, beta=awr_beta, w_max=awr_max_w)
        # Keep mild 0.05 KL anchor onto p_old even under AWR
        target_probs = [0.05 * p + (0.95 if i == tr.chosen_idx else 0.0) for i, p in enumerate(tr.probs)]
        s = sum(target_probs)
        target_probs = [p / s for p in target_probs]
        target = {"probs": {k: p for k, p in zip(keys, target_probs)}}
    else:
        raise ValueError(f"Unsupported RL mode: {mode} (use 'mpo' or 'awr')")

    assert weight >= 0.0, "Endor requires datum weight >= 0"
    probs_vals = list(target["probs"].values())
    assert all(p >= 0.0 for p in probs_vals), "Endor soft probs must be >= 0"
    assert abs(sum(probs_vals) - 1.0) < 1e-6, "Endor soft probs must sum to 1.0"

    return {
        "state": tr.packet["state"],
        "questions": tr.packet["questions"],
        "target": {"action": target},
        "weight": weight,
    }


def sample_categorical(probs: list[float], rng: random.Random, temperature: float = 1.0) -> int:
    if temperature != 1.0 and temperature > 0:
        logits = [math.log(max(1e-8, p)) / temperature for p in probs]
        m = max(logits)
        exps = [math.exp(x - m) for x in logits]
        s = sum(exps)
        probs = [x / s for x in exps]
    u = rng.random()
    acc = 0.0
    for i, p in enumerate(probs):
        acc += p
        if u <= acc:
            return i
    return len(probs) - 1


def extract_prediction_probs(pred_row: Any, keys: list[str]) -> list[float]:
    """Parse probabilities from either Endor SDK Prediction objects or dict responses."""
    answers = pred_row.get("answers") if isinstance(pred_row, dict) else getattr(pred_row, "answers", None)
    if answers is None:
        # Fallback: direct probabilities list/dict
        raw = pred_row.get("probabilities") if isinstance(pred_row, dict) else getattr(pred_row, "probabilities", None)
        if isinstance(raw, list) and len(raw) == len(keys):
            return [float(x) for x in raw]
        raise ValueError("Unrecognized Endor run.predict() response shape")
    act = answers["action"] if isinstance(answers, dict) else getattr(answers, "action")
    dist = act["probabilities"] if isinstance(act, dict) else getattr(act, "probabilities")
    probs = [float(dist[k]) for k in keys]
    s = sum(probs)
    if s <= 0:
        return [1.0 / len(keys)] * len(keys)
    return [p / s for p in probs]


def run_endor_rl(
    *,
    model_name: str,
    base_model: str = "mapika/decider-2b",
    rank: int = 16,
    mode: str = "mpo",
    worlds: int = 16,
    burn_in_days: float = 0.5,
    horizon_days: float = 2.0,
    iterations: int = 5,
    batch_size: int = 64,
    lr: float = 1e-4,
    eta: float = 0.6,
    temperature: float = 1.0,
    max_usd: float = 5.0,
    seed: int = 42,
    seed_base: int = 2001,
    promote: bool = False,
    replace_model: str | None = None,
    client: Any | None = None,
    steps_cls: Any | None = None,
) -> dict[str, Any]:
    """Execute closed-loop MPO/AWR RL inside a single open Endor >= 0.9.0 custom_models run."""
    if client is None:
        import endor  # type: ignore[import-not-found]
        client = endor.EndorClient()
        steps_cls = endor.Steps

    guard = SpendGuard(max_usd=max_usd)
    guard.start_session()
    rng = random.Random(seed)

    env_cfg = {
        "seeds": [seed_base + i * 7 for i in range(worlds)],
        "burnInDays": burn_in_days,
        "horizonDays": horizon_days,
        "maxBatchSize": min(ENDOR_MAX_BATCH, 512),
        "includeTensor": False,
        "includePacket": True,
        "phaseMenu": False,
    }

    history: list[dict[str, Any]] = []
    saved_model: str | None = None

    with VecEnvBridge(env_cfg) as bridge, client.custom_models.create(model_name, base_model=base_model, rank=rank) as run:
        def policy_fn(batch: list[dict[str, Any]]) -> list[tuple[int, list[float]]]:
            out: list[tuple[int, list[float]]] = []
            for start in range(0, len(batch), ENDOR_MAX_BATCH):
                chunk = batch[start : start + ENDOR_MAX_BATCH]
                rows = [{"state": it["packet"]["state"], "questions": it["packet"]["questions"]} for it in chunk]
                guard.check_before_call(est_gpu_sec=max(0.2, len(rows) * 0.004))
                t0 = time.monotonic()
                preds = run.predict(rows).result()
                guard.record_gpu_seconds(getattr(preds, "gpu_seconds", time.monotonic() - t0))
                pred_list = preds.predictions if hasattr(preds, "predictions") else preds
                for it, pr in zip(chunk, pred_list):
                    keys = list(it["packet"]["questions"]["action"]["criteria"].keys())
                    probs = extract_prediction_probs(pr, keys)
                    pick = sample_categorical(probs, rng, temperature=temperature)
                    out.append((pick, probs))
            return out

        for it in range(iterations):
            iter_seeds = [seed_base + it * 97 + i * 7 for i in range(worlds)]
            rollout = collect_rollout(bridge, policy_fn, seeds=iter_seeds, reset_first=(it > 0))
            advs = compute_bout_advantages(rollout.transitions)

            datums = [
                build_endor_rl_datum(tr, adv, mode=mode, eta=eta)
                for tr, adv in zip(rollout.transitions, advs)
            ]
            rng.shuffle(datums)

            steps = steps_cls() if steps_cls is not None else None
            losses: list[float] = []
            for start in range(0, len(datums), min(batch_size, ENDOR_MAX_BATCH)):
                mb = datums[start : start + min(batch_size, ENDOR_MAX_BATCH)]
                if not mb:
                    continue
                guard.check_before_call(est_gpu_sec=max(0.5, len(mb) * 0.015))
                t0 = time.monotonic()
                fb = run.forward_backward(mb, loss_fn="cross_entropy")
                opt = run.optim_step(learning_rate=lr)
                if steps is not None:
                    for out_fb, _step in steps.add(fb, opt):
                        losses.append(float(out_fb.loss))
                        guard.record_gpu_seconds(getattr(out_fb, "gpu_seconds", time.monotonic() - t0))
                else:
                    out_fb = fb.result()
                    opt.result()
                    losses.append(float(out_fb.loss))
                    guard.record_gpu_seconds(getattr(out_fb, "gpu_seconds", time.monotonic() - t0))

            if steps is not None:
                for out_fb, _step in steps.wait():
                    losses.append(float(out_fb.loss))

            mean_km = sum(s["meanDailyKm"] for s in rollout.stats) / max(1, len(rollout.stats))
            mean_str = sum(s.get("pathStraightness", 0.0) for s in rollout.stats) / max(1, len(rollout.stats))
            mean_night = sum(s.get("nightNestShare", 0.0) for s in rollout.stats) / max(1, len(rollout.stats))
            mean_sdev = sum(s.get("tier1Score", 0.0) for s in rollout.stats) / max(1, len(rollout.stats))
            mean_rew = sum(s["meanReward"] for s in rollout.stats) / max(1, len(rollout.stats))
            deaths = sum(s["deaths"] for s in rollout.stats)
            rec = {
                "iter": it,
                "transitions": len(datums),
                "mean_reward": round(mean_rew, 4),
                "mean_daily_km": round(mean_km, 3),
                "straightness": round(mean_str, 3),
                "night_nest_share": round(mean_night, 3),
                "tier1_score": round(mean_sdev, 4),
                "deaths": deaths,
                "loss": round(sum(losses) / max(1, len(losses)), 4),
                "spent_usd_est": round(guard.spent_usd, 4),
            }
            history.append(rec)
            if hasattr(run, "log"):
                run.log({f"chimp/{k}": v for k, v in rec.items() if isinstance(v, (int, float))})

        guard.check_before_call(est_gpu_sec=5.0)
        saved_model = str(run.save_checkpoint().result())

    if promote and saved_model:
        kwargs = {"replace": replace_model} if replace_model else {}
        client.custom_models.promote(saved_model, **kwargs)

    return {
        "model": saved_model or model_name,
        "base_model": base_model,
        "mode": mode,
        "spent_usd_est": round(guard.spent_usd, 4),
        "history": history,
    }


def parse_args() -> argparse.Namespace:
    p = argparse.ArgumentParser(description="ChimpBench v2 closed-loop MPO/AWR RL on Endor >= 0.9.0")
    p.add_argument("--name", type=str, required=True, help="Unique custom model name on Endor")
    p.add_argument("--base-model", type=str, default="mapika/decider-2b")
    p.add_argument("--rank", type=int, default=16)
    p.add_argument("--mode", choices=["mpo", "awr"], default="mpo")
    p.add_argument("--worlds", type=int, default=16)
    p.add_argument("--burn-in-days", type=float, default=0.5)
    p.add_argument("--horizon-days", type=float, default=2.0)
    p.add_argument("--iterations", type=int, default=5)
    p.add_argument("--batch-size", type=int, default=64)
    p.add_argument("--lr", type=float, default=1e-4)
    p.add_argument("--eta", type=float, default=0.6)
    p.add_argument("--temperature", type=float, default=1.0)
    p.add_argument("--max-usd", type=float, default=5.0)
    p.add_argument("--seed", type=int, default=42)
    p.add_argument("--seed-base", type=int, default=2001)
    p.add_argument("--promote", action="store_true")
    p.add_argument("--replace", type=str, default=None)
    return p.parse_args()


if __name__ == "__main__":
    a = parse_args()
    summary = run_endor_rl(
        model_name=a.name,
        base_model=a.base_model,
        rank=a.rank,
        mode=a.mode,
        worlds=a.worlds,
        burn_in_days=a.burn_in_days,
        horizon_days=a.horizon_days,
        iterations=a.iterations,
        batch_size=a.batch_size,
        lr=a.lr,
        eta=a.eta,
        temperature=a.temperature,
        max_usd=a.max_usd,
        seed=a.seed,
        seed_base=a.seed_base,
        promote=a.promote,
        replace_model=a.replace,
    )
    print(json.dumps(summary, indent=2))
