"""Stdio JSONL bridge from Python trainers to Node VectorizedChimpEnv (src/rl/worker.ts)."""
from __future__ import annotations

from dataclasses import dataclass, field
import json
import os
from pathlib import Path
import shutil
import subprocess
from typing import Any, Callable, TypedDict


REPO_ROOT = Path(__file__).resolve().parents[2]


class AblationConfig(TypedDict, total=False):
    noEndocrine: bool
    noMemory: bool
    periodicPollingTicks: int
    rulesPolicy: bool


def check_response(resp: dict[str, Any]) -> None:
    done, batch = resp.get("done"), resp.get("batch")
    if type(done) is not bool or not isinstance(batch, list) or done == bool(batch):
        raise ValueError("Worker returned inconsistent done and batch")
    if done and (not isinstance(resp.get("stats"), list) or not isinstance(resp.get("terminalRewards"), list)):
        raise ValueError("Incomplete terminal response")


@dataclass
class Transition:
    world_idx: int
    chimp_id: int
    stage: str
    time_h: float
    num_options: int
    chosen_idx: int
    probs: list[float]
    reward: float = 0.0
    is_day: bool = True
    rules_action: int | None = None
    obs: list[float] | None = None
    options: list[list[float]] | None = None
    packet: dict[str, Any] | None = None
    bio_meta: dict[str, Any] | None = None
    neural_probs: list[float] | None = None
    behavior_probs: list[float] | None = None
    sym_prior: list[float] | None = None
    neural_salience: float | None = None
    terminal_bout_integral: dict[str, Any] | None = None
    terminal_bio_meta: dict[str, Any] | None = None
    terminal_alive: bool = True
    terminal_time_h: float | None = None


@dataclass
class RolloutResult:
    transitions: list[Transition] = field(default_factory=list)
    stats: list[dict[str, Any]] = field(default_factory=list)
    batches: int = 0


def _resolve_node_cmd() -> list[str]:
    node = os.environ.get("CHIMPBENCH_NODE") or shutil.which("node")
    if not node:
        raise RuntimeError("node executable not found on PATH; set CHIMPBENCH_NODE")
    return [node, "--import", "tsx", str(REPO_ROOT / "src/rl/worker.ts")]


class VecEnvBridge:
    """Context-managed client for src/rl/worker.ts over line-delimited JSON."""

    def __init__(self, config: dict[str, Any], cwd: Path = REPO_ROOT) -> None:
        self.config = config
        self.cwd = cwd
        self._proc: subprocess.Popen[str] | None = None
        self.obs_dim: int = 0
        self.opt_dim: int = 0
        self.num_worlds: int = 0

    def __enter__(self) -> VecEnvBridge:
        self._proc = subprocess.Popen(
            _resolve_node_cmd(),
            cwd=str(self.cwd),
            stdin=subprocess.PIPE,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            text=True,
            bufsize=1,
        )
        return self

    def __exit__(self, *_exc: Any) -> None:
        self.close()

    def _rpc(self, payload: dict[str, Any]) -> dict[str, Any]:
        if self._proc is None or self._proc.stdin is None or self._proc.stdout is None:
            raise RuntimeError("VecEnvBridge is not open")
        self._proc.stdin.write(json.dumps(payload) + "\n")
        self._proc.stdin.flush()
        line = self._proc.stdout.readline()
        if not line:
            err = self._proc.stderr.read() if self._proc.stderr else ""
            raise RuntimeError(f"Worker exited unexpectedly: {err.strip()}")
        resp = json.loads(line)
        if not resp.get("ok"):
            raise RuntimeError(f"Worker error: {resp.get('error', 'unknown')}")
        if payload["cmd"] in ("init", "reset", "step"):
            check_response(resp)
        return resp

    def init(self) -> dict[str, Any]:
        resp = self._rpc({"cmd": "init", "config": self.config})
        self.obs_dim = int(resp["obsDim"])
        self.opt_dim = int(resp["optDim"])
        self.num_worlds = int(resp["numWorlds"])
        return resp

    def reset(self, seeds: list[int] | None = None) -> dict[str, Any]:
        payload: dict[str, Any] = {"cmd": "reset"}
        if seeds is not None:
            payload["seeds"] = seeds
        return self._rpc(payload)

    def step(self, actions: list[dict[str, int]]) -> dict[str, Any]:
        return self._rpc({"cmd": "step", "actions": actions})

    def stats(self) -> list[dict[str, Any]]:
        return list(self._rpc({"cmd": "stats"})["stats"])

    def close(self) -> None:
        if self._proc is None:
            return
        proc = self._proc
        self._proc = None
        try:
            if proc.poll() is None and proc.stdin is not None:
                proc.stdin.write(json.dumps({"cmd": "close"}) + "\n")
                proc.stdin.flush()
                proc.wait(timeout=3)
        except Exception:
            proc.kill()
            proc.wait(timeout=2)
        finally:
            for stream in (proc.stdin, proc.stdout, proc.stderr):
                if stream is not None:
                    try:
                        stream.close()
                    except Exception:
                        pass


def collect_rollout(
    bridge: VecEnvBridge,
    policy_fn: Callable[[list[dict[str, Any]]], list[tuple[int, list[float]]]],
    seeds: list[int] | None = None,
    reset_first: bool = False,
) -> RolloutResult:
    """
    Collect a complete vectorized multi-world rollout, stitching bout-level homeostatic rewards
    back onto each chimp's previous decision transition (including terminal rewards).
    """
    resp = bridge.reset(seeds) if reset_first else bridge.init()
    check_response(resp)

    transitions: list[Transition] = []
    # Map (worldIdx, chimpId) -> index of last Stage-1/Stage-2 transition awaiting realized bout reward
    last_open: dict[tuple[int, int], list[int]] = {}
    batches = 0

    while not resp["done"]:
        batch = resp["batch"]
        batches += 1
        decisions = policy_fn(batch)
        if len(decisions) != len(batch):
            raise ValueError(f"policy_fn returned {len(decisions)} decisions for batch of {len(batch)}")

        batch_recs = getattr(policy_fn, "last_batch_records", None)
        actions: list[dict[str, int]] = []
        for idx_in_batch, (item, (chosen_idx, probs)) in enumerate(zip(batch, decisions)):
            if type(chosen_idx) is not int or not 0 <= chosen_idx < item["numOptions"]:
                raise ValueError("Invalid action index")
            key = (int(item["worldIdx"]), int(item["chimpId"]))
            item_stage = str(item["stage"])
            item_time_h = float(item["timeH"])
            prev_open = last_open.get(key)
            is_stage2_continuation = bool(
                item_stage == "target"
                and prev_open
                and transitions[prev_open[-1]].stage == "kind"
                and abs(transitions[prev_open[-1]].time_h - item_time_h) < 1e-6
            )
            prev_reward = float(item.get("prevReward", 0.0))
            if not is_stage2_continuation and prev_open:
                if prev_reward != 0.0:
                    # Assign realized bout reward evenly across the 1-or-2 decisions that initiated that bout
                    share = prev_reward / len(prev_open)
                    for t_idx in prev_open:
                        transitions[t_idx].reward += share
                last_open[key] = []

            ten = item.get("tensor")
            rec = batch_recs[idx_in_batch] if (isinstance(batch_recs, list) and idx_in_batch < len(batch_recs)) else None
            tr = Transition(
                world_idx=key[0],
                chimp_id=key[1],
                stage=item_stage,
                time_h=item_time_h,
                num_options=int(item["numOptions"]),
                chosen_idx=int(chosen_idx),
                probs=[float(p) for p in probs],
                is_day=bool(item.get("isDay", True)),
                rules_action=int(item["rulesAction"]) if item.get("rulesAction") is not None else None,
                obs=ten["obs"] if ten else None,
                options=ten["options"] if ten else None,
                packet=item.get("packet"),
                bio_meta=item.get("bioMeta"),
                neural_probs=[float(p) for p in rec["neural_probs"]] if (rec and rec.get("neural_probs") is not None) else None,
                behavior_probs=[float(p) for p in rec["behavior_probs"]] if (rec and rec.get("behavior_probs") is not None) else None,
                sym_prior=[float(x) for x in rec["sym_prior"]] if (rec and rec.get("sym_prior") is not None) else None,
                neural_salience=float(rec["neural_salience"]) if (rec and rec.get("neural_salience") is not None) else None,
            )
            transitions.append(tr)
            t_idx = len(transitions) - 1
            if is_stage2_continuation:
                last_open[key].append(t_idx)
            else:
                last_open[key] = [t_idx]

            actions.append({"reqId": int(item["reqId"]), "index": int(chosen_idx)})

        resp = bridge.step(actions)
        check_response(resp)

    # Assign terminal bout rewards & terminal bout integrals at horizon end
    for term in resp.get("terminalRewards", []):
        key = (int(term["worldIdx"]), int(term["chimpId"]))
        if key in last_open and last_open[key]:
            share = float(term["reward"]) / len(last_open[key])
            for t_idx in last_open[key]:
                transitions[t_idx].reward += share
                transitions[t_idx].terminal_alive = bool(term.get("alive", True))
                if term.get("boutIntegral") is not None:
                    transitions[t_idx].terminal_bout_integral = term["boutIntegral"]
                if term.get("bioMeta") is not None:
                    transitions[t_idx].terminal_bio_meta = term["bioMeta"]
                if term.get("timeH") is not None:
                    transitions[t_idx].terminal_time_h = float(term["timeH"])

    stats = resp.get("stats") or bridge.stats()
    return RolloutResult(transitions=transitions, stats=stats, batches=batches)
