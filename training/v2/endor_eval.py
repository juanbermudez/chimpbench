"""Endor >= 0.9.0 base-model comparison and checkpoint evaluation harness for ChimpBench v2."""
from __future__ import annotations

import argparse
import json
from pathlib import Path
from typing import Any

# Scaling ladder on Endor >= 0.9.0 (all trained at $7.00/GPU-hour, billed per GPU-second).
ENDOR_SCALING_LADDER: list[dict[str, Any]] = [
    {"id": "fastino/gliner2.5-decide", "params": "0.5B", "price_mtok": 0.005, "max_tokens": 512, "max_options": 64},
    {"id": "mapika/decider-2b", "params": "1.9B", "price_mtok": 0.007, "max_tokens": 16384, "max_options": 255},
    {"id": "vllm-sr/decision-2.0-nox-4b", "params": "4B", "price_mtok": 0.010, "max_tokens": 16384, "max_options": 255},
]


def estimate_eval_cost_usd(num_rows: int, avg_tokens: int, price_per_mtok: float) -> float:
    return (num_rows * avg_tokens / 1_000_000.0) * price_per_mtok


def load_eval_rows(path: Path) -> list[dict[str, Any]]:
    rows: list[dict[str, Any]] = []
    for line in path.read_text().splitlines():
        line = line.strip()
        if not line:
            continue
        rows.append(json.loads(line))
    return rows


def run_endor_eval(
    dataset_path: Path,
    dataset_name: str,
    models: list[str],
    max_usd: float = 1.0,
    dry_run: bool = True,
    client: Any | None = None,
) -> list[dict[str, Any]]:
    """
    Compare multiple Endor 0.9.0 base or custom models on the exact same compact <= 256-token dataset
    via client.datasets.upload() + client.evaluations.create().
    """
    rows = load_eval_rows(dataset_path)
    if not rows:
        raise ValueError(f"No evaluation rows found in {dataset_path}")

    price_by_id = {m["id"]: float(m["price_mtok"]) for m in ENDOR_SCALING_LADDER}
    projected = sum(estimate_eval_cost_usd(len(rows), 256, price_by_id.get(m, 0.042)) for m in models)
    if projected > max_usd:
        raise RuntimeError(f"Projected evaluation cost ${projected:.4f} exceeds --max-usd ${max_usd:.4f}")

    if dry_run:
        return [
            {
                "model": m,
                "dataset": dataset_name,
                "rows": len(rows),
                "projected_usd": round(estimate_eval_cost_usd(len(rows), 256, price_by_id.get(m, 0.042)), 5),
                "dry_run": True,
            }
            for m in models
        ]

    if client is None:
        import endor  # type: ignore[import-not-found]
        client = endor.EndorClient()

    client.datasets.upload(dataset_name, rows)
    results: list[dict[str, Any]] = []
    for model_id in models:
        ev = client.evaluations.create(model_id, dataset_name).result()
        overall = getattr(ev, "results", {}).get("overall", {})
        results.append({
            "model": model_id,
            "dataset": dataset_name,
            "rows": len(rows),
            "accuracy": overall.get("accuracy"),
            "cross_entropy": overall.get("cross_entropy"),
            "brier": overall.get("brier"),
        })
    return results


def parse_args() -> argparse.Namespace:
    p = argparse.ArgumentParser(description="Benchmark Endor >= 0.9.0 base/custom models on ChimpBench v2 rows")
    p.add_argument("--dataset", type=Path, required=True, help="JSONL file of compact v2 decision rows")
    p.add_argument("--dataset-name", type=str, default="chimpbench-v2-dev")
    p.add_argument("--models", type=str, default=",".join(m["id"] for m in ENDOR_SCALING_LADDER))
    p.add_argument("--max-usd", type=float, default=1.0)
    p.add_argument("--live", action="store_true", help="Actually call Endor API (default is dry-run)")
    return p.parse_args()


if __name__ == "__main__":
    args = parse_args()
    out = run_endor_eval(
        dataset_path=args.dataset,
        dataset_name=args.dataset_name,
        models=[m.strip() for m in args.models.split(",") if m.strip()],
        max_usd=args.max_usd,
        dry_run=not args.live,
    )
    print(json.dumps(out, indent=2))
