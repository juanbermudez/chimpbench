"""Preregistered G3 finalist and G4 drift statistics."""

import math
from typing import Any

import numpy as np

DRIFT_METRICS = ("fruit_share", "party_size", "km_per_day")


def finite(value: Any) -> bool:
    return type(value) in (int, float) and math.isfinite(value)


def finalist_comparison(candidate: dict, incumbent: dict, seeds: list[int]) -> dict:
    for result in (candidate, incumbent):
        scores = result.get("per_seed_tier1")
        if (result.get("seeds") != seeds or not isinstance(scores, list) or len(scores) != len(seeds)
                or not all(finite(score) for score in scores)):
            raise ValueError("G3 requires finite, ordered Tier-1 scores for every paired world")
    deltas = np.subtract(candidate["per_seed_tier1"], incumbent["per_seed_tier1"])
    draws = np.random.default_rng(42).choice(deltas, size=(10_000, len(deltas)), replace=True)
    # Tier-1 world scores have four decimal places. Remove binary subtraction noise at the gates.
    interval = np.round(np.quantile(draws.mean(axis=1), [0.05, 0.95]), 12).tolist()
    delta = round(float(deltas.mean()), 12)
    return {"delta": delta, "ci90": interval, "passed": delta >= 0.010 and interval[0] > 0}


def drift_screen(worlds: list[dict], seeds: list[int], days: int) -> dict:
    if ([world["seed"] for world in worlds] != seeds
            or any([row["day"] for row in world["days"]] != list(range(1, days + 1)) for world in worlds)):
        raise ValueError("G4 requires a complete daily series for each registered world")
    time = np.arange(days, dtype=float)
    centered = time - time.mean()
    ss_time = float(centered @ centered)
    results = {}
    for metric in DRIFT_METRICS:
        values = [[row.get(metric) for row in world["days"]] for world in worlds]
        if not all(finite(value) for series in values for value in series):
            results[metric] = {"passed": False, "reason": "missing daily exposure"}
            continue
        mean_by_day = np.mean(values, axis=0)
        slope = float(centered @ (mean_by_day - mean_by_day.mean()) / ss_time)
        residual = mean_by_day - mean_by_day.mean() - slope * centered
        se = math.sqrt(float(residual @ residual) / (days - 2) / ss_time)
        results[metric] = {"slope_per_day": slope, "se_slope": se, "passed": abs(slope) < se}
    return {"passed": all(result["passed"] for result in results.values()), "metrics": results}


def choose_finalist(comparisons: list[dict]) -> str:
    passing = [entry for entry in comparisons if entry["passed"]]
    return max(passing, key=lambda entry: entry["delta"])["candidate"] if passing else "incumbent"
