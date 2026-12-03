"""Phase 4D unseen ecological perturbation evaluator (Wilson 2001 playback + Crockford 2012 snake-model).

Evaluates:
  - Rules baseline (encoded reference)
  - Phase 4A numeric Micro-MLP (artifacts/v2/micro-mlp-hyp2/micro_mlp_best.pt)
  - Any Endor 0.9.0 base or custom trained model via client.predict()

All perturbations (playback-stranger, snake-model) were strictly withheld from training.
"""
from __future__ import annotations

import argparse
import json
from pathlib import Path
from typing import Any

from endor_rl import extract_prediction_probs


def load_probes(path: Path) -> list[dict[str, Any]]:
    return [json.loads(line) for line in path.read_text().splitlines() if line.strip()]


def score_predictions(probes: list[dict[str, Any]], pred_probs: list[list[float]]) -> dict[str, Any]:
    by_kind: dict[str, dict[str, Any]] = {}
    tot_n = 0
    tot_hit = 0
    tot_mass = 0.0

    for pr, probs in zip(probes, pred_probs):
        pk = str(pr["probeKind"])
        kinds = list(pr["kinds"])
        exp = set(pr["expectedKinds"])
        top_idx = max(range(len(probs)), key=lambda i: probs[i])
        top_kind = kinds[top_idx]
        hit = int(top_kind in exp)
        exp_mass = sum(p for k, p in zip(kinds, probs) if k in exp)

        rec = by_kind.setdefault(pk, {"n": 0, "hits": 0, "mass_sum": 0.0, "top_counts": {}})
        rec["n"] += 1
        rec["hits"] += hit
        rec["mass_sum"] += exp_mass
        rec["top_counts"][top_kind] = rec["top_counts"].get(top_kind, 0) + 1
        tot_n += 1
        tot_hit += hit
        tot_mass += exp_mass

    summary: dict[str, Any] = {
        "overall_acc": round(tot_hit / max(1, tot_n), 4),
        "overall_expected_mass": round(tot_mass / max(1, tot_n), 4),
        "n": tot_n,
        "by_probe": {},
    }
    for pk, rec in sorted(by_kind.items()):
        summary["by_probe"][pk] = {
            "n": rec["n"],
            "acc": round(rec["hits"] / max(1, rec["n"]), 4),
            "expected_prob_mass": round(rec["mass_sum"] / max(1, rec["n"]), 4),
            "top_kinds": dict(sorted(rec["top_counts"].items(), key=lambda kv: -kv[1])[:4]),
        }
    return summary


def eval_micro_mlp(probes: list[dict[str, Any]], ckpt_path: Path) -> dict[str, Any]:
    import torch
    import torch.nn as nn

    ckpt = torch.load(ckpt_path, map_location="cpu", weights_only=True)
    obs_dim = int(ckpt["obs_dim"])
    opt_dim = int(ckpt["opt_dim"])
    hidden = int(ckpt.get("hidden", 128))

    class MicroMlpPolicy(nn.Module):
        def __init__(self) -> None:
            super().__init__()
            self.obs_enc = nn.Sequential(
                nn.Linear(obs_dim, hidden), nn.LayerNorm(hidden), nn.SiLU(),
                nn.Linear(hidden, hidden), nn.SiLU(),
            )
            self.opt_enc = nn.Sequential(
                nn.Linear(opt_dim, hidden), nn.LayerNorm(hidden), nn.SiLU(),
            )
            self.scorer = nn.Sequential(
                nn.Linear(hidden * 2, hidden), nn.SiLU(), nn.Linear(hidden, 1),
            )

        def forward(self, obs: torch.Tensor, opts: torch.Tensor) -> torch.Tensor:
            h_o = self.obs_enc(obs).unsqueeze(1).expand(-1, opts.shape[1], -1)
            h_k = self.opt_enc(opts)
            return self.scorer(torch.cat([h_o, h_k], dim=-1)).squeeze(-1)

    model = MicroMlpPolicy()
    model.load_state_dict(ckpt["state_dict"], strict=False)
    model.eval()

    pred_probs: list[list[float]] = []
    with torch.no_grad():
        for pr in probes:
            tens = pr["tensor"]
            obs = torch.tensor([tens["obs"]], dtype=torch.float32)
            opts = torch.tensor([tens["options"]], dtype=torch.float32)
            logits = model(obs, opts)[0]
            probs = torch.softmax(logits, dim=-1).tolist()
            pred_probs.append([float(p) for p in probs])
    return score_predictions(probes, pred_probs)


def eval_rules(probes: list[dict[str, Any]]) -> dict[str, Any]:
    pred_probs: list[list[float]] = []
    for pr in probes:
        kinds = list(pr["kinds"])
        rk = str(pr["rulesKind"])
        probs = [1.0 if k == rk else 0.0 for k in kinds]
        if sum(probs) == 0:
            probs = [1.0 / len(kinds)] * len(kinds)
        pred_probs.append(probs)
    return score_predictions(probes, pred_probs)


def eval_endor_model(probes: list[dict[str, Any]], model_id: str, client: Any) -> dict[str, Any]:
    rows = [{"state": pr["state"], "questions": pr["questions"]} for pr in probes]
    preds = client.predict(model_id, rows, progress=False)
    pred_probs: list[list[float]] = []
    for pr, pred_row in zip(probes, preds):
        keys = list(pr["questions"]["action"]["criteria"].keys())
        pred_probs.append(extract_prediction_probs(pred_row, keys))
    return score_predictions(probes, pred_probs)


def parse_args() -> argparse.Namespace:
    p = argparse.ArgumentParser(description="Score unseen field perturbations across Rules, Micro-MLP, and Endor models")
    p.add_argument("--probes", type=Path, default=Path("artifacts/v2/phase4d_perturb_probes.jsonl"))
    p.add_argument("--mlp-ckpt", type=Path, default=Path("artifacts/v2/micro-mlp-hyp2/micro_mlp_best.pt"))
    p.add_argument("--models", type=str, default="")
    p.add_argument("--out", type=Path, default=Path("artifacts/v2/phase4d_perturb_results.json"))
    return p.parse_args()


if __name__ == "__main__":
    args = parse_args()
    probes = load_probes(args.probes)
    results: dict[str, Any] = {
        "probes_n": len(probes),
        "rules_encoded_ref": eval_rules(probes),
    }
    if args.mlp_ckpt.exists():
        results["micro_mlp_60k"] = eval_micro_mlp(probes, args.mlp_ckpt)

    model_ids = [m.strip() for m in args.models.split(",") if m.strip()]
    if model_ids:
        import endor  # type: ignore[import-not-found]
        client = endor.EndorClient()
        for mid in model_ids:
            results[mid] = eval_endor_model(probes, mid, client)

    args.out.parent.mkdir(parents=True, exist_ok=True)
    args.out.write_text(json.dumps(results, indent=2) + "\n")
    print(json.dumps(results, indent=2))
