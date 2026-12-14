"""
Endor >= 0.9.0 closed-loop RL & BC trainer for ChimpBench v2.

Key design invariants (verified directly against installed endor==0.9.0 SDK):
1. Uses client.custom_models.create(name, base_model="owner/model", rank=...).
2. Collects online vectorized multi-world rollouts locally (free idle GPU time between calls) and scores
   compact <= 256-token decision packets on the live training GPU via run.predict(rows), returning
   list[dict[str, Answer]] (also compatible with dict mock fixtures).
3. Respects Endor 0.9.0 Datum(state=..., question=..., target=Target(probs=...), weight >= 0) and
   loss_fn="cross_entropy" via:
   - Soft-Target MPO / mirror descent: q_t(a) proportional to p_old(a) * exp(eta * A_t * I[a == a_t]),
     producing strictly valid simplex probs (sum == 1, >= 0) for BOTH positive and negative advantages.
   - Optional AWR (Advantage-Weighted Regression): strictly positive weights clip(exp(A_t / beta), 0, w_max).
   - Optional BC (supervised cross-entropy on compact neutral v2 rows) for Arm 1 replication.
   - Optional Arm 3 episode-level shaping strictly on fast fitted dev Tier-1 score (104 held-out sealed).
4. Pipelines gradient updates via endor.Steps() (2 steps in flight), tracks actual wall/GPU time and
   actual Endor balance delta, and enforces a hard SpendGuard dollar cap.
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
    questions = packet["questions"] if "questions" in packet else {"action": packet["question"]}
    raw = json.dumps({"state": packet["state"], "questions": questions}, ensure_ascii=False, separators=(",", ":"))
    by_chars = math.ceil(len(raw) / 3.2)
    by_words = math.ceil(len([t for t in _TOK_SPLIT.split(raw) if t]) * 1.35)
    return max(by_chars, by_words)


def compute_bout_advantages(
    transitions: list[Transition],
    gamma: float = 0.97,
    clip_adv: float = 3.0,
    world_bonuses: dict[int, float] | None = None,
    phase_center: bool = True,
) -> list[float]:
    """Compute per-chimp discounted returns and standardize (within day/night phases when phase_center=True)."""
    if not transitions:
        return []
    by_agent: dict[tuple[int, int], list[int]] = {}
    for i, tr in enumerate(transitions):
        by_agent.setdefault((tr.world_idx, tr.chimp_id), []).append(i)

    returns = [0.0] * len(transitions)
    for (w_idx, _c_id), idxs in by_agent.items():
        # Group consecutive same-time_h transitions (2-stage kind + target) so both stages
        # share the un-split bout reward with a single gamma discount step per bout.
        groups: list[list[int]] = []
        for idx in idxs:
            if groups and abs(float(transitions[idx].time_h) - float(transitions[groups[-1][0]].time_h)) < 1e-6:
                groups[-1].append(idx)
            else:
                groups.append([idx])
        g = float(world_bonuses.get(w_idx, 0.0)) if world_bonuses else 0.0
        for grp in reversed(groups):
            bout_r = sum(float(transitions[i].reward) for i in grp)
            g = bout_r + gamma * g
            for i in grp:
                returns[i] = g

    def _standardize(indices: list[int], out: list[float]) -> None:
        vals = [returns[i] for i in indices]
        mean = sum(vals) / max(1, len(vals))
        var = sum((x - mean) ** 2 for x in vals) / max(1, len(vals))
        std = math.sqrt(var) + 1e-6
        for i in indices:
            out[i] = max(-clip_adv, min(clip_adv, (returns[i] - mean) / std))

    advs = [0.0] * len(transitions)
    if phase_center:
        day_idxs = [i for i, tr in enumerate(transitions) if tr.is_day]
        night_idxs = [i for i, tr in enumerate(transitions) if not tr.is_day]
        if len(day_idxs) >= 16 and len(night_idxs) >= 16:
            _standardize(day_idxs, advs)
            _standardize(night_idxs, advs)
            return advs

    _standardize(list(range(len(transitions))), advs)
    return advs


def mpo_soft_target(
    probs: list[float],
    chosen_idx: int,
    advantage: float,
    eta: float = 0.6,
    min_prob: float = 1e-4,
    base_probs: list[float] | None = None,
    kl_alpha: float = 0.0,
    q_values: list[float] | None = None,
    residual_advantage: float = 0.0,
) -> list[float]:
    """
    KL-regularized MPO soft target with full-menu Q(s, a) E-step and zero-Jensen-drift fallback:
      prior(a) proportional to p_old(a)^(1 - kl_alpha) * p_base(a)^kl_alpha
      - When menu-wide `q_values` are provided (option-conditioned Q-critic):
          q_E(a) proportional to prior(a) * exp(clip(eta * (Q(s, a) - E_prior[Q]), -4, 4))
        optionally followed by an unbiased linear simplex step on `residual_advantage`.
      - When `q_values` is None (single-action fallback):
          q(i) = prior(i) + clip(eta * prior(a) * A, -m_a, +m_a) * (I[i == a] - prior(i))
        with symmetric simplex bound `m_a`, eliminating second-order Jensen entropy drift toward
        uniform under zero-mean advantage noise while matching MPO's first-order step size.
    Strictly valid simplex (all entries > 0, sum == 1.0) for BOTH positive and negative advantages.
    """
    k = len(probs)
    if k < 2:
        return [1.0] if k == 1 else []
    if not (0 <= chosen_idx < k):
        raise ValueError(f"chosen_idx {chosen_idx} out of range for {k} options")

    old = [max(min_prob, float(p) if math.isfinite(float(p)) else min_prob) for p in probs]
    s_old = sum(old)
    old = [p / s_old for p in old]

    alpha = max(0.0, min(0.95, float(kl_alpha)))
    if base_probs is not None and len(base_probs) == k and alpha > 0.0:
        bp = [max(min_prob, float(p) if math.isfinite(float(p)) else min_prob) for p in base_probs]
        s_bp = sum(bp)
        bp = [p / s_bp for p in bp]
        prior = [(p ** (1.0 - alpha)) * (b ** alpha) for p, b in zip(old, bp)]
        s_pr = sum(prior)
        prior = [p / s_pr for p in prior]
    else:
        prior = old

    def _linear_simplex_step(base_p: list[float], a: int, adv_val: float) -> list[float]:
        adv_f = float(adv_val)
        if not math.isfinite(adv_f) or abs(adv_f) <= 1e-12 or abs(float(eta)) <= 1e-12:
            return list(base_p)
        # State-uniform symmetric simplex bound across all actions (avoids p_a^2 action-weighting sign flips
        # where a rare best action loses mass in expectation while keeping exact zero drift on symmetric noise).
        min_p = min(base_p)
        eps = min(min_prob, 0.5 * min_p)
        m_state = max(
            0.0,
            min(
                0.95,
                (min_p - eps) / max(1e-9, 1.0 - min_p),
                1.0 - eps / max(1e-9, min_p),
            ),
        )
        s = max(-m_state, min(m_state, float(eta) * adv_f))
        return [p + s * ((1.0 if i == a else 0.0) - p) for i, p in enumerate(base_p)]

    if q_values is not None and len(q_values) == k:
        qv = [float(v) if math.isfinite(float(v)) else 0.0 for v in q_values]
        q_bar = sum(p * v for p, v in zip(prior, qv))
        tilts = [max(-4.0, min(4.0, float(eta) * (v - q_bar))) for v in qv]
        m_tilt = max(tilts)
        unnorm = [p * math.exp(t - m_tilt) for p, t in zip(prior, tilts)]
        total = sum(unnorm)
        q = [max(min_prob * 0.1, u / total) for u in unnorm]
        s_q = sum(q)
        q = [x / s_q for x in q]
        if abs(float(residual_advantage)) > 1e-12:
            q = _linear_simplex_step(q, chosen_idx, residual_advantage)
    else:
        q = _linear_simplex_step(prior, chosen_idx, advantage)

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
    base_probs: list[float] | None = None,
    kl_alpha: float = 0.0,
) -> dict[str, Any]:
    """
    Convert a rollout Transition + advantage into an Endor >= 0.9.0 training datum dict matching
    endor.Datum(state=..., question=..., target=Target(probs=...), weight=...).
    """
    if tr.packet is None:
        raise ValueError("Transition is missing canonical v2 packet")
    toks = estimate_packet_tokens(tr.packet)
    if toks > PACKET_V2_MAX_TOKENS:
        raise ValueError(f"Packet exceeded v2 token ceiling: {toks} > {PACKET_V2_MAX_TOKENS}")

    question = tr.packet["questions"]["action"]
    criteria = question["criteria"]
    keys = list(criteria.keys())
    if len(keys) != tr.num_options or len(tr.probs) != tr.num_options:
        raise ValueError("Option count mismatch between packet criteria and transition probs")

    if mode == "mpo":
        target_probs = mpo_soft_target(
            tr.probs,
            tr.chosen_idx,
            advantage,
            eta=eta,
            base_probs=base_probs,
            kl_alpha=kl_alpha,
        )
        weight = 1.0
        target = {"probs": {k: p for k, p in zip(keys, target_probs)}}
    elif mode == "awr":
        weight = awr_weight(advantage, beta=awr_beta, w_max=awr_max_w)
        target_probs = [0.05 * p + (0.95 if i == tr.chosen_idx else 0.0) for i, p in enumerate(tr.probs)]
        s = sum(target_probs)
        target_probs = [p / s for p in target_probs]
        target = {"probs": {k: p for k, p in zip(keys, target_probs)}}
    elif mode == "dagger":
        if tr.rules_action is None or not (0 <= tr.rules_action < tr.num_options):
            raise ValueError("DAgger mode requires a valid rules_action index on the transition")
        eps = 0.02
        k = tr.num_options
        target_probs = [eps / k + ((1.0 - eps) if i == tr.rules_action else 0.0) for i in range(k)]
        weight = 1.0
        target = {"probs": {key: p for key, p in zip(keys, target_probs)}}
    else:
        raise ValueError(f"Unsupported RL mode: {mode} (use 'mpo', 'awr', or 'dagger')")

    assert weight >= 0.0, "Endor requires datum weight >= 0"
    probs_vals = list(target["probs"].values())
    assert all(p >= 0.0 for p in probs_vals), "Endor soft probs must be >= 0"
    assert abs(sum(probs_vals) - 1.0) < 1e-6, "Endor soft probs must sum to 1.0"

    return {
        "state": tr.packet["state"],
        "question": question,
        "target": target,
        "weight": weight,
    }


def to_sdk_datum(d: dict[str, Any], endor_mod: Any | None) -> Any:
    """Wrap a datum dict in endor.Datum when talking to the live Endor 0.9.0 SDK."""
    if endor_mod is None:
        return d
    tgt = d["target"]
    if "probs" in tgt and tgt["probs"] is not None:
        target_obj = endor_mod.Target(probs=tgt["probs"])
    else:
        target_obj = endor_mod.Target(label=str(tgt["label"]))
    return endor_mod.Datum(
        state=d["state"],
        question=d["question"],
        target=target_obj,
        weight=float(d.get("weight", 1.0)),
    )


def sample_categorical(probs: list[float], rng: random.Random, temperature: float = 1.0) -> int:
    if temperature <= 0:
        return max(range(len(probs)), key=lambda i: probs[i])
    if temperature != 1.0:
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
    """Parse probabilities from live Endor 0.9.0 dict[str, Answer] OR mock dict responses."""
    # Live Endor 0.9.0: {"action": ChoiceAnswer(probabilities={...})}
    if isinstance(pred_row, dict) and "action" in pred_row:
        act = pred_row["action"]
        dist = act["probabilities"] if isinstance(act, dict) else getattr(act, "probabilities")
        probs = [float(dist.get(k, 0.0)) for k in keys]
        s = sum(probs)
        return [p / s for p in probs] if s > 0 else [1.0 / len(keys)] * len(keys)

    # Legacy/mock shape: {"answers": {"action": {"probabilities": {...}}}}
    answers = pred_row.get("answers") if isinstance(pred_row, dict) else getattr(pred_row, "answers", None)
    if answers is None:
        raw = pred_row.get("probabilities") if isinstance(pred_row, dict) else getattr(pred_row, "probabilities", None)
        if isinstance(raw, list) and len(raw) == len(keys):
            return [float(x) for x in raw]
        raise ValueError(f"Unrecognized Endor predict() response shape: {type(pred_row)}")
    act = answers["action"] if isinstance(answers, dict) else getattr(answers, "action")
    dist = act["probabilities"] if isinstance(act, dict) else getattr(act, "probabilities")
    probs = [float(dist.get(k, 0.0)) for k in keys]
    s = sum(probs)
    if s <= 0:
        return [1.0 / len(keys)] * len(keys)
    return [p / s for p in probs]


def summarize_rollout_stats(stats: list[dict[str, Any]]) -> dict[str, Any]:
    n = max(1, len(stats))
    return {
        "mean_reward": round(sum(s["meanReward"] for s in stats) / n, 4),
        "mean_daily_km": round(sum(s["meanDailyKm"] for s in stats) / n, 3),
        "straightness": round(sum(s.get("pathStraightness", 0.0) for s in stats) / n, 3),
        "night_nest_share": round(sum(s.get("nightNestShare", 0.0) for s in stats) / n, 3),
        "energy_deficit": round(sum(s["meanEnergyDeficit"] for s in stats) / n, 3),
        "water_deficit": round(sum(s["meanWaterDeficit"] for s in stats) / n, 3),
        "day_forage": round(sum(s.get("daytimeShares", {}).get("forage", 0.0) for s in stats) / n, 3),
        "day_travel": round(sum(s.get("daytimeShares", {}).get("travel", 0.0) for s in stats) / n, 3),
        "day_groom": round(sum(s.get("daytimeShares", {}).get("groom", 0.0) for s in stats) / n, 3),
        "day_rest": round(sum(s.get("daytimeShares", {}).get("restInclGroom", 0.0) for s in stats) / n, 3),
        "tier1_score": round(sum(s.get("tier1Score", 0.0) for s in stats) / n, 4),
        "deaths": int(sum(s["deaths"] for s in stats)),
        "decisions": int(sum(s["decisions"] for s in stats)),
        "fallbacks": int(sum(s["fallbacks"] for s in stats)),
    }


def _get_balance(client: Any) -> float:
    if hasattr(client, "balance"):
        try:
            return float(client.balance())
        except Exception:
            return 0.0
    return 0.0


def run_endor_bc(
    *,
    model_name: str,
    dataset_path: Path,
    base_model: str = "mapika/decider-2b",
    rank: int = 16,
    epochs: int = 2,
    batch_size: int = 128,
    lr: float = 2e-4,
    max_usd: float = 3.0,
    seed: int = 42,
    out_dir: Path | None = None,
    client: Any | None = None,
    steps_cls: Any | None = None,
) -> dict[str, Any]:
    """Arm 1: Supervised Rules Behavior Cloning on compact <= 256-token neutral v2 packets."""
    endor_mod = None
    if client is None:
        import endor  # type: ignore[import-not-found]
        endor_mod = endor
        client = endor.EndorClient()
        steps_cls = endor.Steps

    bal_start = _get_balance(client)
    guard = SpendGuard(max_usd=max_usd)
    guard.start_session()
    rng = random.Random(seed)

    raw_rows = [json.loads(line) for line in dataset_path.read_text().splitlines() if line.strip()]
    datums: list[dict[str, Any]] = []
    for r in raw_rows:
        pkt = r.get("packet", r)
        label = r["labels"]["action"] if "labels" in r else r["label"]
        assert estimate_packet_tokens(pkt) <= PACKET_V2_MAX_TOKENS
        datums.append({
            "state": pkt["state"],
            "question": pkt["questions"]["action"],
            "target": {"label": str(label)},
            "weight": 1.0,
        })

    history: list[dict[str, Any]] = []
    total_steps = epochs * math.ceil(len(datums) / batch_size)
    with client.custom_models.create(model_name, base_model=base_model, rank=rank, total_steps=total_steps) as run:
        for ep in range(epochs):
            rng.shuffle(datums)
            steps = steps_cls() if steps_cls is not None else None
            losses: list[float] = []
            accs: list[float] = []
            for start in range(0, len(datums), min(batch_size, ENDOR_MAX_BATCH)):
                mb_raw = datums[start : start + min(batch_size, ENDOR_MAX_BATCH)]
                mb = [to_sdk_datum(d, endor_mod) for d in mb_raw]
                guard.check_before_call(est_gpu_sec=max(0.5, len(mb) * 0.015))
                t0 = time.monotonic()
                fb = run.forward_backward(mb, loss_fn="cross_entropy")
                opt = run.optim_step(learning_rate=lr)
                if steps is not None:
                    for out_fb, _st in steps.add(fb, opt):
                        losses.append(float(out_fb.loss))
                        if getattr(out_fb, "accuracy", None) is not None:
                            accs.append(float(out_fb.accuracy))
                        guard.record_gpu_seconds(getattr(out_fb, "gpu_seconds", time.monotonic() - t0))
                else:
                    out_fb = fb.result()
                    opt.result()
                    losses.append(float(out_fb.loss))
                    guard.record_gpu_seconds(getattr(out_fb, "gpu_seconds", time.monotonic() - t0))
            if steps is not None:
                for out_fb, _st in steps.wait():
                    losses.append(float(out_fb.loss))
                    if getattr(out_fb, "accuracy", None) is not None:
                        accs.append(float(out_fb.accuracy))
            rec = {
                "epoch": ep,
                "datums": len(datums),
                "loss": round(sum(losses) / max(1, len(losses)), 4),
                "accuracy": round(sum(accs) / max(1, len(accs)), 4) if accs else None,
                "spent_usd_est": round(guard.spent_usd, 4),
            }
            history.append(rec)
            print(json.dumps(rec), flush=True)
        guard.check_before_call(est_gpu_sec=5.0)
        saved_model = str(run.save_checkpoint().result())

    bal_end = _get_balance(client)
    summary = {
        "model": saved_model or model_name,
        "base_model": base_model,
        "mode": "bc",
        "spent_usd_est": round(guard.spent_usd, 4),
        "actual_usd_spent": round(max(0.0, bal_start - bal_end), 4) if bal_start > 0 else None,
        "history": history,
    }
    if out_dir is not None:
        out_dir.mkdir(parents=True, exist_ok=True)
        (out_dir / "summary.json").write_text(json.dumps(summary, indent=2) + "\n")
    return summary


def run_endor_rl(
    *,
    model_name: str,
    base_model: str = "mapika/decider-2b",
    from_model: str | None = None,
    rank: int = 16,
    mode: str = "mpo",
    worlds: int = 4,
    burn_in_days: float = 0.25,
    horizon_days: float = 1.0,
    iterations: int = 10,
    max_train_datums: int = 2048,
    batch_size: int = 256,
    lr: float = 1e-4,
    eta: float = 0.7,
    temperature: float = 1.0,
    kl_base_alpha: float = 0.0,
    phase_center: bool = True,
    flat_menu: bool = False,
    batch_window_ticks: int = 12,
    fitted_shaping_weight: float = 0.0,
    max_usd: float = 5.0,
    seed: int = 42,
    seed_base: int = 2001,
    promote: bool = False,
    replace_model: str | None = None,
    out_dir: Path | None = None,
    client: Any | None = None,
    steps_cls: Any | None = None,
) -> dict[str, Any]:
    """Execute closed-loop MPO/AWR RL inside a single open Endor >= 0.9.0 custom_models run."""
    endor_mod = None
    if client is None:
        import endor  # type: ignore[import-not-found]
        endor_mod = endor
        client = endor.EndorClient()
        steps_cls = endor.Steps

    bal_start = _get_balance(client)
    guard = SpendGuard(max_usd=max_usd)
    guard.start_session()
    rng = random.Random(seed)

    env_cfg = {
        "seeds": [seed_base + i * 7 for i in range(worlds)],
        "burnInDays": burn_in_days,
        "horizonDays": horizon_days,
        "maxBatchSize": min(ENDOR_MAX_BATCH, 512),
        "batchWindowTicks": batch_window_ticks,
        "includeTensor": False,
        "includePacket": True,
        "phaseMenu": False,
        "flatMenu": flat_menu,
        "includeRulesAction": mode == "dagger",
    }

    history: list[dict[str, Any]] = []
    saved_model: str | None = None
    if out_dir is not None:
        out_dir.mkdir(parents=True, exist_ok=True)
        hist_path = out_dir / "history.jsonl"
    else:
        hist_path = None

    if from_model:
        create_kwargs: dict[str, Any] = {"from_model": from_model}
    else:
        create_kwargs = {"base_model": base_model, "rank": rank}
    with VecEnvBridge(env_cfg) as bridge, client.custom_models.create(model_name, **create_kwargs) as run:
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
            try:
                rollout = collect_rollout(bridge, policy_fn, seeds=iter_seeds, reset_first=(it > 0))
            except BudgetExceededError:
                break

            # Optional Arm 3 episode-level shaping strictly on fast fitted dev Tier-1 score (never held-out!)
            world_bonuses: dict[int, float] | None = None
            if fitted_shaping_weight > 0.0:
                world_bonuses = {
                    int(s["worldIdx"]): fitted_shaping_weight * float(s.get("tier1Score", 0.0))
                    for s in rollout.stats
                }

            advs = compute_bout_advantages(
                rollout.transitions,
                world_bonuses=world_bonuses,
                phase_center=phase_center,
            )
            paired = list(zip(rollout.transitions, advs))
            if mode == "dagger":
                paired = [(tr, adv) for tr, adv in paired if tr.rules_action is not None]
            if max_train_datums > 0 and len(paired) > max_train_datums:
                # ChimpBench v3: uniform sampling (removed by_mag filter which discarded gentle social/grooming deltas)
                paired = rng.sample(paired, max_train_datums)

            # Optional 1-line KL-to-base anchor: score selected batch once against untouched base_model (~2s, ~$0.005)
            base_probs_list: list[list[float] | None] = [None] * len(paired)
            if kl_base_alpha > 0.0 and mode == "mpo" and hasattr(client, "predict") and paired:
                base_probs_list = []
                for start in range(0, len(paired), ENDOR_MAX_BATCH):
                    chunk_pairs = paired[start : start + ENDOR_MAX_BATCH]
                    chunk_rows = [
                        {"state": tr.packet["state"], "questions": tr.packet["questions"]}
                        for tr, _ in chunk_pairs
                        if tr.packet is not None
                    ]
                    preds = _predict_with_retry(client, base_model, chunk_rows)
                    for (tr, _), pr in zip(chunk_pairs, preds):
                        assert tr.packet is not None
                        keys = list(tr.packet["questions"]["action"]["criteria"].keys())
                        base_probs_list.append(extract_prediction_probs(pr, keys))

            datums = [
                build_endor_rl_datum(
                    tr,
                    adv,
                    mode=mode,
                    eta=eta,
                    base_probs=bp,
                    kl_alpha=kl_base_alpha,
                )
                for (tr, adv), bp in zip(paired, base_probs_list)
            ]
            rng.shuffle(datums)

            steps = steps_cls() if steps_cls is not None else None
            losses: list[float] = []
            stopped_for_budget = False
            for start in range(0, len(datums), min(batch_size, ENDOR_MAX_BATCH)):
                mb_raw = datums[start : start + min(batch_size, ENDOR_MAX_BATCH)]
                if not mb_raw:
                    continue
                try:
                    guard.check_before_call(est_gpu_sec=max(0.5, len(mb_raw) * 0.012))
                except BudgetExceededError:
                    stopped_for_budget = True
                    break
                mb = [to_sdk_datum(d, endor_mod) for d in mb_raw]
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

            rec = {
                "iter": it,
                "transitions": len(rollout.transitions),
                "trained_datums": len(datums),
                **summarize_rollout_stats(rollout.stats),
                "loss": round(sum(losses) / max(1, len(losses)), 4),
                "spent_usd_est": round(guard.spent_usd, 4),
            }
            history.append(rec)
            print(json.dumps(rec), flush=True)
            if hist_path is not None:
                with hist_path.open("a") as fh:
                    fh.write(json.dumps(rec) + "\n")
            if hasattr(run, "log"):
                run.log({f"chimp/{k}": v for k, v in rec.items() if isinstance(v, (int, float))})
            if stopped_for_budget:
                break

        saved_model = str(run.save_checkpoint().result())

    if promote and saved_model:
        kwargs = {"replace": replace_model} if replace_model else {}
        client.custom_models.promote(saved_model, **kwargs)

    bal_end = _get_balance(client)
    summary = {
        "model": saved_model or model_name,
        "base_model": base_model,
        "mode": mode,
        "flat_menu": flat_menu,
        "kl_base_alpha": kl_base_alpha,
        "phase_center": phase_center,
        "fitted_shaping_weight": fitted_shaping_weight,
        "spent_usd_est": round(guard.spent_usd, 4),
        "actual_usd_spent": round(max(0.0, bal_start - bal_end), 4) if bal_start > 0 else None,
        "history": history,
    }
    if out_dir is not None:
        (out_dir / "summary.json").write_text(json.dumps(summary, indent=2) + "\n")
    return summary


def _predict_with_retry(client: Any, model: str, rows: list[dict[str, Any]], retries: int = 4) -> list[Any]:
    last_err: Exception | None = None
    for attempt in range(retries):
        try:
            return client.predict(model, rows, progress=False)
        except Exception as err:
            last_err = err
            if attempt + 1 >= retries:
                raise
            time.sleep(2.0 * (2 ** attempt))
    assert last_err is not None
    raise last_err


def eval_endor_closed_loop(
    *,
    model: str,
    seeds: list[int],
    burn_in_days: float = 0.5,
    horizon_days: float = 2.0,
    temperature: float = 0.0,
    flat_menu: bool = False,
    batch_window_ticks: int = 8,
    seed: int = 42,
    param_overrides: dict[str, float] | None = None,
    client: Any | None = None,
) -> dict[str, Any]:
    """Evaluate any base or saved Endor model in closed-loop VecEnvBridge via client.predict()."""
    if client is None:
        import endor  # type: ignore[import-not-found]
        client = endor.EndorClient()

    bal_start = _get_balance(client)
    rng = random.Random(seed)
    env_cfg: dict[str, Any] = {
        "seeds": seeds,
        "burnInDays": burn_in_days,
        "horizonDays": horizon_days,
        "maxBatchSize": min(ENDOR_MAX_BATCH, 512),
        "batchWindowTicks": batch_window_ticks,
        "includeTensor": False,
        "includePacket": True,
        "phaseMenu": False,
        "flatMenu": flat_menu,
    }
    if param_overrides:
        env_cfg["paramOverrides"] = param_overrides

    with VecEnvBridge(env_cfg) as bridge:
        def policy_fn(batch: list[dict[str, Any]]) -> list[tuple[int, list[float]]]:
            out: list[tuple[int, list[float]]] = []
            for start in range(0, len(batch), ENDOR_MAX_BATCH):
                chunk = batch[start : start + ENDOR_MAX_BATCH]
                rows = [{"state": it["packet"]["state"], "questions": it["packet"]["questions"]} for it in chunk]
                pred_list = _predict_with_retry(client, model, rows)
                for it, pr in zip(chunk, pred_list):
                    keys = list(it["packet"]["questions"]["action"]["criteria"].keys())
                    probs = extract_prediction_probs(pr, keys)
                    pick = sample_categorical(probs, rng, temperature=temperature)
                    out.append((pick, probs))
            return out

        rollout = collect_rollout(bridge, policy_fn)

    bal_end = _get_balance(client)
    return {
        "model": model,
        "seeds": seeds,
        "horizon_days": horizon_days,
        "temperature": temperature,
        "actual_usd_spent": round(max(0.0, bal_start - bal_end), 4) if bal_start > 0 else None,
        "aggregate": summarize_rollout_stats(rollout.stats),
        "per_world": rollout.stats,
    }


def parse_args() -> argparse.Namespace:
    p = argparse.ArgumentParser(description="ChimpBench v2 closed-loop MPO/AWR/BC trainer & evaluator on Endor >= 0.9.0")
    p.add_argument("--name", type=str, required=True, help="Unique custom model name on Endor (or model ID for --eval-only)")
    p.add_argument("--base-model", type=str, default="mapika/decider-2b")
    p.add_argument("--from-model", type=str, default=None, help="Optional saved custom model checkpoint to continue training from")
    p.add_argument("--rank", type=int, default=16)
    p.add_argument("--mode", choices=["mpo", "awr", "bc", "dagger", "eval"], default="mpo")
    p.add_argument("--dataset", type=Path, default=None, help="JSONL dataset path (required for --mode bc)")
    p.add_argument("--epochs", type=int, default=2)
    p.add_argument("--worlds", type=int, default=4)
    p.add_argument("--seeds", type=str, default="48,7,13,29", help="Comma-separated seeds for --mode eval")
    p.add_argument("--burn-in-days", type=float, default=0.25)
    p.add_argument("--horizon-days", type=float, default=1.0)
    p.add_argument("--iterations", type=int, default=10)
    p.add_argument("--max-train-datums", type=int, default=2048)
    p.add_argument("--batch-size", type=int, default=256)
    p.add_argument("--lr", type=float, default=1e-4)
    p.add_argument("--eta", type=float, default=0.7)
    p.add_argument("--temperature", type=float, default=1.0)
    p.add_argument("--kl-base-alpha", type=float, default=0.0, help="v3 KL-to-base anchor alpha in [0, 0.95]")
    p.add_argument("--flat-menu", action="store_true", help="v3 single-stage flat concrete menu (eliminates blind Stage-1/Stage-2)")
    p.add_argument("--batch-window-ticks", type=int, default=None, help="Max ticks to wait for batching (default: 12 train, 8 eval)")
    p.add_argument("--no-phase-center", action="store_true", help="Disable day/night separate advantage centering")
    p.add_argument("--fitted-shaping-weight", type=float, default=0.0, help="Arm 3 only: episode shaping weight on fast fitted dev Tier-1 score")
    p.add_argument("--max-usd", type=float, default=5.0)
    p.add_argument("--seed", type=int, default=42)
    p.add_argument("--seed-base", type=int, default=2001)
    p.add_argument("--out-dir", type=Path, default=None)
    p.add_argument("--eval-filename", type=str, default="eval.json")
    p.add_argument("--promote", action="store_true")
    p.add_argument("--replace", type=str, default=None)
    return p.parse_args()


if __name__ == "__main__":
    a = parse_args()
    if a.mode == "eval":
        seeds = [int(x.strip()) for x in a.seeds.split(",") if x.strip()]
        summary = eval_endor_closed_loop(
            model=a.name,
            seeds=seeds,
            burn_in_days=a.burn_in_days,
            horizon_days=a.horizon_days,
            temperature=a.temperature,
            flat_menu=a.flat_menu,
            batch_window_ticks=8 if a.batch_window_ticks is None else a.batch_window_ticks,
            seed=a.seed,
        )
        if a.out_dir is not None:
            a.out_dir.mkdir(parents=True, exist_ok=True)
            (a.out_dir / a.eval_filename).write_text(json.dumps(summary, indent=2) + "\n")
    elif a.mode == "bc":
        if a.dataset is None:
            raise SystemExit("--dataset is required for --mode bc")
        summary = run_endor_bc(
            model_name=a.name,
            dataset_path=a.dataset,
            base_model=a.base_model,
            rank=a.rank,
            epochs=a.epochs,
            batch_size=a.batch_size,
            lr=a.lr,
            max_usd=a.max_usd,
            seed=a.seed,
            out_dir=a.out_dir,
        )
    else:
        summary = run_endor_rl(
            model_name=a.name,
            base_model=a.base_model,
            from_model=a.from_model,
            rank=a.rank,
            mode=a.mode,
            worlds=a.worlds,
            burn_in_days=a.burn_in_days,
            horizon_days=a.horizon_days,
            iterations=a.iterations,
            max_train_datums=a.max_train_datums,
            batch_size=a.batch_size,
            lr=a.lr,
            eta=a.eta,
            temperature=a.temperature,
            kl_base_alpha=a.kl_base_alpha,
            phase_center=not a.no_phase_center,
            flat_menu=a.flat_menu,
            batch_window_ticks=12 if a.batch_window_ticks is None else a.batch_window_ticks,
            fitted_shaping_weight=a.fitted_shaping_weight,
            max_usd=a.max_usd,
            seed=a.seed,
            seed_base=a.seed_base,
            promote=a.promote,
            replace_model=a.replace,
            out_dir=a.out_dir,
        )
    print(json.dumps(summary, indent=2))
