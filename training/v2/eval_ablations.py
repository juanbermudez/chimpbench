"""Matched Dev rollouts with no paid backend."""
from __future__ import annotations

import argparse
from dataclasses import dataclass
from decimal import Decimal, InvalidOperation
import hashlib
import io
import json
import math
from pathlib import Path
import sys
from typing import Any, Callable, Literal, NotRequired, TYPE_CHECKING, TypedDict

from env_bridge import AblationConfig, REPO_ROOT, VecEnvBridge, check_response

if TYPE_CHECKING:
    from train_mlp import MicroMlpPolicy

Policy = Literal["rules", "mlp", "endor"]
Arm = Literal["baseline", "noEndocrine", "noMemory", "periodicPollingTicks"]
ARMS: tuple[Arm, ...] = ("baseline", "noEndocrine", "noMemory", "periodicPollingTicks")
DEV = (48, 7, 13, 29)
CHECKPOINT = REPO_ROOT / "artifacts/v2/micro-mlp-hyp2/micro_mlp_best.pt"
OBS, OPT, HIDDEN = 45, 34, 128
FALLBACK_LIMIT = 0.02


class TensorRow(TypedDict):
    obs: list[float]
    options: list[list[float]]


class DecisionRow(TypedDict):
    reqId: int
    worldIdx: int
    chimpId: int
    stage: Literal["kind", "target"]
    timeH: float
    isDay: bool
    numOptions: int
    prevReward: float
    tensor: NotRequired[TensorRow]
    packet: NotRequired[dict[str, object]]


Scorer = Callable[[list[DecisionRow]], list[int]]


@dataclass(frozen=True)
class Rules:
    policy: Literal["rules"] = "rules"


@dataclass(frozen=True)
class Mlp:
    checkpoint: Path
    policy: Literal["mlp"] = "mlp"


@dataclass(frozen=True)
class RunConfig:
    backend: Rules | Mlp
    seeds: tuple[int, ...]
    burn_in_days: float
    horizon_days: float
    period: int


Metrics = dict[str, float]


class WorldResult(TypedDict):
    stats: dict[str, Any]
    policyQueries: int
    modelRows: int
    targetRows: int
    delta: Metrics


class ArmResult(TypedDict):
    arm: Arm
    flags: AblationConfig
    worlds: list[WorldResult]
    mean: Metrics
    meanDelta: Metrics
    queryRatio: float | None
    modelRowRatio: float | None
    fallbackRate: float | None
    highFallbackRate: bool
    nonComparable: list[str]
    node: str


def arm_config(arm: Arm, period: int, policy: Policy) -> AblationConfig:
    if arm not in ARMS or policy not in ("rules", "mlp"):
        raise ValueError("Unsupported arm or policy")
    return {"noEndocrine": arm == "noEndocrine", "noMemory": arm == "noMemory",
            "periodicPollingTicks": period if arm == "periodicPollingTicks" else 0,
            "rulesPolicy": policy == "rules"}


def finite(x: object) -> bool:
    return type(x) in (int, float) and math.isfinite(x)


def load_checkpoint(path: Path, obs_dim: int, opt_dim: int) -> MicroMlpPolicy:
    if not path.is_file():
        raise ValueError(f"Missing trusted checkpoint {path}")
    import torch
    from train_mlp import MicroMlpPolicy

    raw = path.read_bytes()
    archive = torch.load(io.BytesIO(raw), map_location="cpu", weights_only=True)
    if not isinstance(archive, dict) or set(archive) != {"obs_dim", "opt_dim", "hidden", "best_dev_score", "state_dict"}:
        raise ValueError("Invalid checkpoint keys")
    dims = [archive[k] for k in ("obs_dim", "opt_dim", "hidden")]
    if (any(type(d) is not int for d in dims) or dims != [OBS, OPT, HIDDEN]
            or (obs_dim, opt_dim) != (OBS, OPT) or not finite(archive["best_dev_score"])):
        raise ValueError("Incompatible checkpoint dimensions or score")
    model = MicroMlpPolicy(*dims)
    weights = archive["state_dict"]
    expected = model.state_dict()
    if not isinstance(weights, dict) or weights.keys() != expected.keys():
        raise ValueError("Unexpected checkpoint tensors")
    for name, ref in expected.items():
        value = weights[name]
        if (not isinstance(value, torch.Tensor) or value.layout != torch.strided or value.dtype != torch.float32
                or value.shape != ref.shape or not torch.isfinite(value).all()):
            raise ValueError(f"Invalid tensor {name}")
    model.load_state_dict(weights, strict=True)
    model.checkpoint_sha256 = hashlib.sha256(raw).hexdigest()
    return model.eval()


def vector(v: object, width: int) -> bool:
    return isinstance(v, list) and len(v) == width and all(finite(x) for x in v)


def score_batch(model: MicroMlpPolicy, batch: list[DecisionRow]) -> list[int]:
    import torch

    with torch.inference_mode():
        size, width = len(batch), max(row["numOptions"] for row in batch)
        obs = torch.empty(size, OBS)
        opts = torch.zeros(size, width, OPT)
        mask = torch.zeros(size, width, dtype=torch.bool)
        for i, row in enumerate(batch):
            t, n = row.get("tensor"), row["numOptions"]
            if (not isinstance(t, dict) or not vector(t.get("obs"), OBS)
                    or not isinstance(t.get("options"), list) or len(t["options"]) != n
                    or not all(vector(o, OPT) for o in t["options"])):
                raise ValueError("Malformed observation tensor")
            obs[i] = torch.tensor(t["obs"], dtype=torch.float32)
            opts[i, :n] = torch.tensor(t["options"], dtype=torch.float32)
            mask[i, :n] = True
        if not torch.isfinite(obs).all() or not torch.isfinite(opts).all():
            raise ValueError("Observation exceeds float32")
        logits, _ = model.forward_batch(obs, opts, mask)
        if logits.shape != mask.shape or not torch.isfinite(logits).all():
            raise ValueError("Invalid model logits")
        return logits.masked_fill(~mask, -torch.inf).argmax(dim=1).tolist()


def parse_rows(batch: list[Any], worlds: int) -> list[DecisionRow]:
    ids: set[int] = set()
    for row in batch:
        if (not isinstance(row, dict) or any(type(row.get(k)) is not int for k in ("reqId", "chimpId", "worldIdx", "numOptions"))
                or not 0 <= row["worldIdx"] < worlds or row["numOptions"] < 2 or row["reqId"] in ids
                or row.get("stage") not in ("kind", "target") or type(row.get("isDay")) is not bool
                or not finite(row.get("prevReward")) or not finite(row.get("timeH"))
                or any(k in row and not isinstance(row[k], dict) for k in ("tensor", "packet"))):
            raise ValueError("Invalid or duplicate decision row")
        ids.add(row["reqId"])
    return batch


def actions(rows: list[DecisionRow], picks: list[int]) -> list[dict[str, int]]:
    if len(rows) != len(picks) or any(type(i) is not int or not 0 <= i < row["numOptions"] for i, row in zip(picks, rows)):
        raise ValueError("Invalid scorer output")
    return [{"reqId": r["reqId"], "index": i} for r, i in zip(rows, picks)]


COUNTS = ("deaths", "decisions", "stage2Decisions", "fallbacks")
MEASURES = ("meanReward", "meanRewardNoEndoTerms", "meanDailyKm", "pathStraightness", "nightNestShare",
            "meanEnergyDeficit", "meanWaterDeficit", "tier1Score")
SHARES = ("forage", "travel", "groom", "restInclGroom")


def metrics(w: WorldResult) -> Metrics:
    s = w["stats"]
    return {**{k: s[k] for k in COUNTS + MEASURES}, **{k: s["daytimeShares"][k] for k in SHARES},
            "rest": s["actionShares"].get("rest", 0), "policyQueries": w["policyQueries"], "modelRows": w["modelRows"]}


def mean(rows: list[Metrics]) -> Metrics:
    return {k: math.fsum(r[k] for r in rows) / len(rows) for k in rows[0]}


def ratio(n: int, d: int) -> float | None:
    return n / d if d else None


def run_arm(config: RunConfig, arm: Arm, scorer: Scorer | None) -> ArmResult:
    rules = isinstance(config.backend, Rules)
    if not isinstance(config.backend, (Rules, Mlp)) or rules != (scorer is None):
        raise ValueError("Policy and scorer disagree")
    flags = arm_config(arm, config.period, config.backend.policy)
    n = len(config.seeds)
    counts, targets = [0] * n, [0] * n
    with VecEnvBridge({
        "seeds": list(config.seeds), "burnInDays": config.burn_in_days, "horizonDays": config.horizon_days,
        "minAge": 8, "maxBatchSize": 256, "maxTicksPerSweep": 64, "batchWindowTicks": 0,
        "includeTensor": not rules, "includePacket": False, "includeRulesAction": False,
        "phaseMenu": False, "flatMenu": False, **flags,
    }) as bridge:
        resp = bridge.init()
        check_response(resp)
        node = resp.get("node")
        if (not isinstance(node, str) or not node or any(type(resp.get(k)) is not int or resp[k] != v
                for k, v in (("obsDim", OBS), ("optDim", OPT), ("numWorlds", n)))):
            raise ValueError("Incompatible worker")
        while not resp["done"]:
            if scorer is None:
                raise ValueError("Rules episode returned model rows")
            rows = parse_rows(resp["batch"], n)
            for row in rows:
                counts[row["worldIdx"]] += 1
                targets[row["worldIdx"]] += row["stage"] == "target"
            resp = bridge.step(actions(rows, scorer(rows)))
            check_response(resp)
    adjusted = resp.get("meanRewardNoEndoTerms")
    if len(resp["stats"]) != n or not vector(adjusted, n):
        raise ValueError("Missing world statistics")
    worlds: list[WorldResult] = []
    for i, s in enumerate(resp["stats"]):
        if (s["worldIdx"] != i or s["seed"] != config.seeds[i]
                or any(type(s[k]) is not int or s[k] < 0 for k in COUNTS + ("worldIdx", "seed", "aliveStart", "aliveEnd"))
                or not finite(s["daysSimulated"]) or not all(finite(s[k]) for k in MEASURES if k != "meanRewardNoEndoTerms")
                or not all(finite(s["daytimeShares"][k]) for k in SHARES)
                or not all(finite(v) for v in s["actionShares"].values())):
            raise ValueError("Invalid world statistics")
        queries = s["decisions"] + s["fallbacks"] if rules else counts[i]
        worlds.append({"stats": {**s, "meanRewardNoEndoTerms": adjusted[i]}, "policyQueries": queries,
                       "modelRows": counts[i], "targetRows": targets[i], "delta": {}})
    falls = sum(w["stats"]["fallbacks"] for w in worlds)
    rate = ratio(falls, falls + sum(w["stats"]["decisions"] for w in worlds))
    del flags["rulesPolicy"]
    return {"arm": arm, "node": node, "flags": flags, "worlds": worlds, "mean": mean([metrics(w) for w in worlds]),
            "meanDelta": {}, "queryRatio": None, "modelRowRatio": None, "fallbackRate": rate,
            "highFallbackRate": rate is not None and rate > FALLBACK_LIMIT,
            "nonComparable": ["meanReward", "meanDelta.meanReward"] if arm == "noEndocrine" else []}


def ticks(days: float) -> int:
    return math.floor(days * 5760 + 0.5)


def evaluate(config: RunConfig) -> dict[str, Any]:
    scorer, sha = None, None
    if isinstance(config.backend, Mlp):
        model = load_checkpoint(config.backend.checkpoint, OBS, OPT)
        sha = model.checkpoint_sha256
        scorer = lambda rows: score_batch(model, rows)
    arms = [run_arm(config, arm, scorer) for arm in ARMS]
    baseline = arms[0]
    for arm in arms:
        if arm["node"] != baseline["node"]:
            raise ValueError("Worker runtime changed between arms")
        for world, ref in zip(arm["worlds"], baseline["worlds"], strict=True):
            base = metrics(ref)
            world["delta"] = {k: v - base[k] for k, v in metrics(world).items()}
        arm["meanDelta"] = mean([w["delta"] for w in arm["worlds"]])
        for key, count in (("queryRatio", "policyQueries"), ("modelRowRatio", "modelRows")):
            arm[key] = ratio(sum(w[count] for w in arm["worlds"]), sum(w[count] for w in baseline["worlds"]))
    rules = isinstance(config.backend, Rules)
    return {
        "schemaVersion": 1, "node": baseline["node"], "policy": config.backend.policy,
        "decoder": "rulesChoice" if rules else "argmax", "menu": "rules" if rules else "two-stage",
        "checkpointSha256": sha, "seeds": list(config.seeds), "burnInTicks": ticks(config.burn_in_days),
        "horizonTicks": ticks(config.horizon_days), "period": config.period, "minAge": 8, "batchWindowTicks": 0,
        "spentUsd": 0, "upstreamCalls": 0, "fallbackRateThreshold": FALLBACK_LIMIT, "arms": arms,
        "notes": [
            "noEndocrine changes reward terms. Compare meanRewardNoEndoTerms across arms (affiliation and arousal excluded).",
            "noMemory removes episodic lines and unseen fruit trips, including joining a leader without a follow substitute.",
            "Periodic perception updates at polls and interrupts. Early finishes, expiry and invalidation idle until the next poll.",
            "Rest includes voluntary rest. Synchronized polls can invalidate answers and cause rules fallbacks.",
        ],
    }


def positive_usd(value: str) -> Decimal:
    try:
        d = Decimal(value)
        if d.is_finite() and d > 0:
            return d
    except InvalidOperation:
        pass
    raise argparse.ArgumentTypeError("Expected a finite positive USD cap")


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__, allow_abbrev=False)
    parser.add_argument("--policy", required=True, choices=("rules", "mlp", "endor"))
    parser.add_argument("--seeds", nargs="+", default=list(map(str, DEV)))
    parser.add_argument("--burn-in-days", type=float, default=0.25)
    parser.add_argument("--horizon-days", "--days", type=float, default=1)
    parser.add_argument("--periodic-polling-ticks", type=int, default=20)
    parser.add_argument("--live", action="store_true")
    parser.add_argument("--max-usd", type=positive_usd)
    parser.add_argument("--checkpoint", type=Path)
    args = parser.parse_args(argv)
    if args.policy == "endor":
        if not args.live or args.max_usd is None:
            parser.error("Endor requires --live and --max-usd")
        parser.error("Endor disabled. No authorized serving spend guard is available.")
    if args.live or args.max_usd is not None or (args.checkpoint and args.policy != "mlp"):
        parser.error("Incompatible policy flags")
    try:
        seeds = tuple(int(x) for group in args.seeds for x in group.split(","))
    except ValueError:
        parser.error("Invalid seed")
    if len(set(seeds)) != len(seeds) or not set(seeds).issubset(DEV):
        parser.error("Use distinct Dev seeds from 48, 7, 13, 29")
    burn, days, period = args.burn_in_days, args.horizon_days, args.periodic_polling_ticks
    if (not all(math.isfinite(d) and 0 <= d < 2**53 / 5760 for d in (burn, days)) or ticks(days) < 1
            or period < 1 or ticks(burn) + ticks(days) + period >= 2**53):
        parser.error("Invalid duration or polling interval")
    backend = Rules() if args.policy == "rules" else Mlp(args.checkpoint or CHECKPOINT)
    try:
        report = evaluate(RunConfig(backend, seeds, burn, days, period))
        print(json.dumps(report, allow_nan=False))
        return 0
    except Exception as exc:
        print(f"Evaluation failed: {exc}", file=sys.stderr)
        return 1


if __name__ == "__main__":
    sys.exit(main())
