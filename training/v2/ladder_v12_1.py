"""One resumable ChimpBench v12.1 ladder phase per process and pod session.

Run g1 through g5 in order with the same durable --out-dir. Supply the repaired
adapter to g1. Register G5 by committing a copy of g4/freeze-candidate.json
outside the hashed source paths and passing it as --holdback-manifest. For an
independent G6, add its SHA-256 commitment to that manifest as g6_commitment
before G5. Pass the matching reveal only to g6.

G5 also needs a Secure Cloud pod attestation containing cloud_type=SECURE, the
current pod_id, and checkpoint_volume_mount. Pod launch, artifact sync, and
deletion belong to the session launcher. The runner records wall-clock charges.
"""

from __future__ import annotations

import argparse
from contextlib import contextmanager, redirect_stdout
from dataclasses import asdict, replace
import fcntl
from hashlib import file_digest, sha256
import importlib
import importlib.util
import json
import os
from pathlib import Path
import shutil
import signal
import subprocess
import sys
import tempfile
import time

from d1_omni_backend import D1OmniBackend, MockD1OmniBackend
from d1_rl import (
    DECLARED_SEED_OVERLAP, DEV_SEEDS_6, PROBE, REPO_ROOT, SEALED_SEEDS_V11,
    SMOKE_FIXTURE_SEEDS, THREAT_CLEAN_10, VAL, allocate_training_seeds, g6_seeds,
    passes_v12_promotion, passes_v12_viability, run_closed_loop_threats, run_dev_eval,
    run_rl_training, run_sealed_eval,
)
from ladder_analysis_v12_1 import DRIFT_METRICS, choose_finalist, drift_screen, finalist_comparison, finite
from ladybug_memory import LadybugMemoryConfig

PROTOCOL_HASH = "215ed6ab282a57de"
CAMPAIGN_BUDGET = 20.00
OPTIONAL_CAP = 17.00
G5_RESERVE = 2.74
G6_MINIMUM = 2.50
ITERATIONS = 6
WORLDS_PER_ITERATION = 5
CLEAN_ITERATIONS = 2
PATIENCE = 4
FINALISTS = 3
DAYS = {"dev": 1.5, "train": 1.5, "val": 1.5, "direct": 30, "memory_off": 7, "sealed": 7}
FIXTURE_REVEAL = b"chimpbench-v12.1-ladder-fixture"
ANALYSIS = Path(__file__).with_name("ladder_analysis_v12_1.py")
CODE_PATHS = (
    "src", "scripts", "training/v2", "server", "data/presets/M6-W50.json",
    "data/targets.json", "package.json", "pnpm-lock.yaml", ".node-version",
)
SECRET_EXCLUSIONS = (":(exclude,glob)**/.env", ":(exclude,glob)**/.env.*")
OVERLAP = {"dev6_calibration_overlap": DECLARED_SEED_OVERLAP}


class LadderError(RuntimeError):
    pass


def load_json(path: Path) -> dict:
    return json.loads(path.read_text(encoding="utf-8"))


def json_bytes(data: dict) -> bytes:
    return (json.dumps(data, sort_keys=True, allow_nan=False, separators=(",", ":")) + "\n").encode()


def write_json(path: Path, data: dict) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    with tempfile.NamedTemporaryFile(dir=path.parent, prefix=".writing-", delete=False) as file:
        scratch = Path(file.name)
        try:
            file.write(json_bytes(data))
            file.flush()
            os.fsync(file.fileno())
            os.replace(scratch, path)
        finally:
            scratch.unlink(missing_ok=True)


def file_hash(path: Path) -> str:
    with path.open("rb") as file:
        return file_digest(file, "sha256").hexdigest()


def adapter_hash(path: Path, tiny: bool) -> str:
    return file_hash(path / ("mock_bias.json" if tiny else "adapter.pt"))


def git(*args: str) -> str:
    return subprocess.check_output(["git", *args], cwd=REPO_ROOT, text=True).strip()


def committed_code_hash() -> str:
    if git("status", "--porcelain", "--untracked-files=all", "--", *CODE_PATHS, *SECRET_EXCLUSIONS):
        raise LadderError("Commit the ladder code before running the registered campaign")
    return sha256(git("ls-tree", "-r", "HEAD", "--", *CODE_PATHS).encode()).hexdigest()


def committed_manifest(path: Path | None) -> dict:
    if path is None:
        return {}
    relative = path.resolve().relative_to(REPO_ROOT).as_posix()
    # Read the committed blob and require it to match the supplied file.
    committed = git("show", f"HEAD:{relative}")
    current = path.read_text(encoding="utf-8").strip()
    if committed != current:
        raise LadderError("The holdback manifest must match its committed version")
    return json.loads(committed)


def protocol_hash() -> str:
    node = os.environ.get("CHIMPBENCH_NODE") or shutil.which("node")
    if not node:
        raise LadderError("Set CHIMPBENCH_NODE to the Node 22.22.3 executable")
    return subprocess.check_output(
        [node, "--import", "tsx", "--input-type=module", "-e",
         "import { protocolHash } from './scripts/lib/protocol-hash.ts'; console.log(protocolHash());"],
        cwd=REPO_ROOT, text=True,
    ).strip()


def campaign_seeds(tiny: bool) -> dict:
    fixture = SMOKE_FIXTURE_SEEDS
    return {
        "dev": list(fixture[:2]) if tiny else list(DEV_SEEDS_6),
        "threat": list(fixture[2:4]) if tiny else list(THREAT_CLEAN_10),
        "probe": list(fixture[4:6]) if tiny else list(PROBE),
        "val": list(fixture[6:9]) if tiny else list(VAL),
        "long": list(fixture[6:9]) if tiny else list(VAL[:3]),
        "sealed": list(fixture[9:11]) if tiny else list(SEALED_SEEDS_V11),
        "replication_fixture": list(fixture[11:13]) if tiny else [],
        "train": [list(seeds) for seeds in allocate_training_seeds(
            20 if tiny else 1000, ITERATIONS, WORLDS_PER_ITERATION, smoke=tiny,
        )],
        **OVERLAP,
    }


class SpendGuard:
    def __init__(self, path: Path, rate: float, spent_before: float | None):
        if not finite(rate) or rate <= 0 or (spent_before is not None and (
                not finite(spent_before) or spent_before < 0)):
            raise LadderError("Rate must be positive and prior spend must be nonnegative")
        self.path = path
        self.rate = rate
        self.spent = spent_before or 0.0
        pending = None
        if path.exists():
            for line in path.read_text(encoding="utf-8").splitlines():
                record = json.loads(line)
                self.spent = max(self.spent, record["spent_usd"])
                pending = record if record["status"] == "started" else None
        if pending and spent_before is None:
            raise LadderError("Previous pod session was interrupted. Supply its reconciled cumulative --spent-before")

    def limit(self, phase: str) -> float:
        return CAMPAIGN_BUDGET if phase == "g5" else min(OPTIONAL_CAP, CAMPAIGN_BUDGET - (
            G5_RESERVE if phase != "g6" else 0
        ))

    def check(self, phase: str) -> None:
        if phase == "g5" and self.spent > round(CAMPAIGN_BUDGET - G5_RESERVE, 2):
            raise LadderError("G5 reserve requires $2.74 remaining")
        if phase == "g6" and self.spent > round(CAMPAIGN_BUDGET - G6_MINIMUM, 2):
            raise LadderError("G6 requires $2.50 remaining")
        if self.spent >= self.limit(phase):
            raise LadderError("Spend cap reached")

    def record(self, phase: str, status: str, seconds: float = 0.0) -> None:
        with self.path.open("ab", buffering=0) as file:
            file.write(json_bytes({
                "phase": phase, "status": status, "unix_time": time.time(), "wall_seconds": seconds,
                "rate_per_hour": self.rate, "spent_usd": self.spent, "limit_usd": self.limit(phase), **OVERLAP,
            }))
            os.fsync(file.fileno())

    @contextmanager
    def session(self, phase: str):
        self.check(phase)
        self.record(phase, "started")
        start = time.monotonic()
        status = "interrupted"

        def stop(signum, _frame):
            if signum == signal.SIGALRM:
                raise LadderError("Spend cap reached during phase")
            raise LadderError("Phase interrupted")

        handlers = {sig: signal.signal(sig, stop) for sig in (signal.SIGALRM, signal.SIGTERM, signal.SIGINT)}
        try:
            signal.setitimer(signal.ITIMER_REAL, max(1e-6, (self.limit(phase) - self.spent) * 3600 / self.rate))
            yield
            status = "completed"
        finally:
            signal.setitimer(signal.ITIMER_REAL, 0)
            for sig, handler in handlers.items():
                signal.signal(sig, handler)
            seconds = time.monotonic() - start
            self.spent += seconds * self.rate / 3600
            self.record(phase, status, seconds)


def eligible_clean_start(base: dict) -> bool:
    start = base.get("start_rule", base)
    return (all(finite(base.get(field)) for field in ("deaths", "fallbacks"))
            and all(finite(start.get(field)) for field in ("fruit_share", "mean_daily_km"))
            and base["deaths"] == base["fallbacks"] == 0
            and start["fruit_share"] >= 0.40 and start["mean_daily_km"] <= 5.0)


def keep_clean_arm(clean: dict, warm: dict, tiny: bool) -> bool:
    nesting = clean.get("arboreal_night_nest_share")
    return (passes_v12_viability(clean, strict_bio=not tiny)[0] and finite(nesting) and nesting >= 0.85
            and finite(warm.get("tier1_score")) and clean["tier1_score"] >= warm["tier1_score"] - 0.01)


def run_probes(backend, seeds: list[int], tiny: bool) -> dict:
    if tiny:
        return {"passed": True, "fixture": True, "seeds": seeds}
    if importlib.util.find_spec("probes_v12_1") is None:
        print("Level-1 probes skipped because probes_v12_1.py is absent", flush=True)
        return {"passed": False, "skipped": True}
    probes = importlib.import_module("probes_v12_1")
    report = probes.run(seeds, backend, "d1")
    packet_gates = report.get("packet_probes", {})
    fork_gates = report.get("fork", {}).get("results", {})
    passed = (report.get("seeds") == seeds and report.get("validation", {}).get("pass") is True
              and all(packet_gates.get(name, {}).get("pass") is True for name in probes.THRESHOLDS)
              and all(fork_gates.get(name, {}).get("pass") is True
                      for name in ("deprivation", "partner_removed", "graph_wiped")))
    return {**report, "passed": passed}


def latest_checkpoint(prefix: Path) -> Path | None:
    def day(path: Path) -> int:
        return int(path.name.split(".ckpt-d", 1)[1].split(".", 1)[0])

    return max((file for file in prefix.parent.glob(f"{prefix.name}.ckpt-d*.v8.gz")
                if file.with_suffix("").with_suffix(".json").is_file()), key=day, default=None)


class Ladder:
    def __init__(self, args: argparse.Namespace, guard: SpendGuard):
        self.args = args
        self.root = args.out_dir
        self.tiny = args.tiny
        self.guard = guard
        self.mem_cfg = LadybugMemoryConfig(mode="context", sym_lambda=0.0, max_packet_tokens=256)
        self.seeds = campaign_seeds(self.tiny)
        self.days = dict.fromkeys(DAYS, 0.035) if self.tiny else dict(DAYS)
        self.config = {
            "backend": args.backend, "model": args.model, "days": self.days, "tiny": self.tiny,
            "rank": 16, "alpha": 32, "base_max_tokens": 216, "v12_disambiguate": True,
            "base_kl": 0.10, "critic_horizon_h": 6, "critic_tau_h": 3, "nested_cv": True,
            "burn_in_days": 0, "mem_cfg": asdict(self.mem_cfg),
        }
        self.backend = None

    def engine(self):
        if self.backend is None:
            if self.tiny:
                self.backend = MockD1OmniBackend("mock")
            else:
                self.backend = D1OmniBackend(
                    self.args.model, rank=16, alpha=32, device="cuda",
                    local_files_only=True, train_micro_batch_size=8,
                )
        return self.backend

    def artifact(self, path: Path, work) -> dict:
        if path.is_file():
            return load_json(path)
        path.parent.mkdir(parents=True, exist_ok=True)
        value = work()
        write_json(path, value)
        return value

    def phase_record(self, phase: str) -> dict:
        path = self.root / phase / "complete.json"
        if not path.is_file():
            raise LadderError(f"{phase.upper()} must complete first")
        return load_json(path)

    def register(self) -> None:
        values = {
            "config": self.config, "seeds": self.seeds,
            "code_sha256": "fixture" if self.tiny else committed_code_hash(),
            "analysis_sha256": file_hash(ANALYSIS),
            **OVERLAP,
        }
        if self.artifact(self.root / "campaign.json", lambda: values) != values:
            raise LadderError("Campaign code, config, seeds, or analysis differs from G1 registration")

    def load_adapter(self, relative: str) -> None:
        self.engine().load_adapter(self.root / relative)

    def eval(self, adapter: str, seeds: list[int], days: float, *, start_metrics: bool = False) -> dict:
        self.load_adapter(adapter)
        return run_dev_eval(self.engine(), self.mem_cfg, seeds=seeds, horizon_days=days,
                            base_max_tokens=216, v12_disambiguate=True, include_ladder_stats=start_metrics)

    def anchor(self, name: str) -> str:
        relative = f"g1/{name}-adapter"
        path = self.root / relative
        if path.is_dir():
            return relative
        if name == "incumbent":
            if self.args.init_adapter is None and not self.tiny:
                raise LadderError("G1 requires --init-adapter for the repaired v12-2a adapter")
            if self.args.init_adapter is not None:
                self.engine().load_adapter(self.args.init_adapter)
            else:
                self.load_adapter("g1/base-adapter")
        with tempfile.TemporaryDirectory(dir=path.parent, prefix=".adapter-") as directory:
            staged = Path(directory) / "adapter"
            self.engine().save_adapter(staged)
            staged.rename(path)
        return relative

    def g1(self) -> dict:
        if not self.tiny and self.args.init_adapter is None and not (self.root / "g1" / "incumbent-adapter").is_dir():
            raise LadderError("G1 requires --init-adapter for the repaired v12-2a adapter")
        if protocol_hash() != PROTOCOL_HASH:
            raise LadderError("Frozen evaluator protocol differs from v12.1")

        def parity():
            if self.tiny:
                return {"ok": True, "fixture": True}
            from test_2b_gpu_parity import run_2b_gpu_parity
            return run_2b_gpu_parity(backend=self.engine())

        directory = self.root / "g1"
        check = self.artifact(directory / "parity.json", parity)
        if check.get("ok") is not True or check.get("skipped") is True:
            raise LadderError("GPU parity must pass")
        base, warm = self.anchor("base"), self.anchor("incumbent")
        dev = {name: self.artifact(directory / f"{name}-dev.json",
                                  lambda adapter=adapter: self.eval(
                                      adapter, self.seeds["dev"], self.days["dev"], start_metrics=True,
                                  ))
               for name, adapter in (("base", base), ("incumbent", warm))}
        if not all(finite(dev["incumbent"].get(key)) and dev["incumbent"][key] == 0 for key in ("deaths", "fallbacks")):
            raise LadderError("G1 warm incumbent must have zero deaths and fallbacks")

        def threats(adapter: str) -> dict:
            self.load_adapter(adapter)
            return run_closed_loop_threats(self.engine(), self.mem_cfg, seeds=self.seeds["threat"],
                                           v12_disambiguate=True, base_max_tokens=216,
                                           extinction_window=not self.tiny)

        self.artifact(directory / "tier-c-threats.json", lambda: {
            name: self.artifact(directory / f"{name}-tier-c-threats.json", lambda adapter=adapter: threats(adapter))
            for name, adapter in (("base", base), ("incumbent", warm))
        })
        self.load_adapter(warm)
        self.artifact(directory / "probes.json", lambda: run_probes(
            self.engine(), self.seeds["probe"], self.tiny,
        ))
        decision = {
            "default_arm": "warm", "clean_eligible": eligible_clean_start(dev["base"]),
            "base": {"adapter": base, "dev": dev["base"], "adapter_sha256": adapter_hash(self.root / base, self.tiny)},
            "incumbent": {"adapter": warm, "dev": dev["incumbent"], "adapter_sha256": adapter_hash(self.root / warm, self.tiny)},
            **OVERLAP,
        }
        write_json(directory / "decision.json", decision)
        return decision

    def train_iteration(self, number: int, parent: dict, arm: str) -> dict:
        directory = self.root / "g2" / f"iteration-{number:02d}"
        marker = directory / "complete.json"
        if marker.is_file():
            record = load_json(marker)
            if record["parent"] != parent["adapter"] or record["arm"] != arm:
                raise LadderError("G2 iteration lineage differs from the saved campaign")
            return record

        self.load_adapter(parent["adapter"])
        with tempfile.TemporaryDirectory(dir=directory.parent, prefix=".iteration-") as scratch:
            session = Path(scratch) / "work"
            trained = run_rl_training(
                self.engine(), self.mem_cfg, session, iters=1, worlds_per_iter=WORLDS_PER_ITERATION,
                horizon_days=self.days["train"], dev_horizon_days=self.days["dev"], dev_seeds=self.seeds["dev"],
                kl_alpha_start=0.10, kl_alpha_end=0.10, kl_anchor="base", critic_version="v12",
                critic_horizon_h=6, critic_tau_h=3, require_min_worlds_cv=5, nested_cv=True,
                lr=1e-4, train_batch_size=16, dev_every=1, incumbent_dev=parent["dev"], smoke=self.tiny,
                v12_disambiguate=True, base_max_tokens=216, seed=42 + number - 1,
                include_ladder_stats=True,
                train_seed_offset=(20 if self.tiny else 1000) + (number - 1) * WORLDS_PER_ITERATION,
            )
            dev = trained["final_dev"]
            promoted, reason = passes_v12_promotion(
                dev, parent["dev"], trained["final_critic"].get("init_corr"), smoke=self.tiny,
            )
            if trained["best_iter"] != (0 if promoted else -1):
                raise LadderError("Trainer and ladder promotion decisions differ")
            if list(trained["train_seed_schedule"][0]) != self.seeds["train"][number - 1]:
                raise LadderError("Training seeds differ from the registered schedule")
            relative = f"g2/iteration-{number:02d}/best_adapter"
            record = {
                "iteration": number, "arm": arm, "parent": parent["adapter"], "dev": dev,
                "promoted": promoted, "promotion_reason": reason, "train_seeds": self.seeds["train"][number - 1],
                "adapter": relative if promoted else None,
                "adapter_sha256": adapter_hash(session / "best_adapter", self.tiny) if promoted else None,
                **OVERLAP,
            }
            write_json(session / "complete.json", record)
            session.rename(directory)
        return record

    def g2(self) -> dict:
        decision = self.phase_record("g1")
        for anchor in ("base", "incumbent"):
            entry = decision[anchor]
            if adapter_hash(self.root / entry["adapter"], self.tiny) != entry["adapter_sha256"]:
                raise LadderError(f"G1 {anchor} adapter hash differs")
        warm = decision["incumbent"]
        clean_eligible = decision["clean_eligible"]
        parent = decision["base"] if clean_eligible else warm
        arm = "clean" if clean_eligible else "warm"
        records, finalists, clean_candidates = [], [], []
        stagnant = 0
        clean_kept = False
        for number in range(1, ITERATIONS + 1):
            record = self.train_iteration(number, parent, arm)
            records.append(record)
            if record["promoted"]:
                parent = record
                stagnant = 0
                (clean_candidates if arm == "clean" and number <= CLEAN_ITERATIONS else finalists).append(record)
            else:
                stagnant += 1
            if clean_eligible and number == CLEAN_ITERATIONS:
                clean_kept = keep_clean_arm(parent["dev"], warm["dev"], self.tiny)
                if clean_kept:
                    finalists.extend(clean_candidates)
                else:
                    arm, parent = "warm", warm
            if stagnant >= PATIENCE:
                break
        finalists.sort(key=lambda entry: entry["dev"]["tier1_score"], reverse=True)
        return {
            "clean_attempted": clean_eligible, "clean_kept": clean_kept, "iterations": records,
            "finalists": finalists[:FINALISTS], "consecutive_without_promotion": stagnant, **OVERLAP,
        }

    def g3(self) -> dict:
        decision = self.phase_record("g1")
        g2 = self.phase_record("g2")
        entries = {"incumbent": decision["incumbent"]}
        entries.update({f"iteration-{record['iteration']:02d}": record for record in g2["finalists"]})
        directory = self.root / "g3"
        validation = {}
        for name, entry in entries.items():
            if adapter_hash(self.root / entry["adapter"], self.tiny) != entry["adapter_sha256"]:
                raise LadderError(f"G3 adapter hash differs for {name}")
            validation[name] = self.artifact(directory / f"{name}-val.json", lambda entry=entry: self.eval(
                entry["adapter"], self.seeds["val"], self.days["val"],
            ))
        comparisons = [{
            "candidate": name,
            **finalist_comparison(result, validation["incumbent"], self.seeds["val"]),
        } for name, result in validation.items() if name != "incumbent"]
        winner = choose_finalist(comparisons)
        champion = {
            "winner": winner, "adapter": entries[winner]["adapter"],
            "adapter_sha256": entries[winner]["adapter_sha256"], "dev": entries[winner]["dev"],
            "finalist_rule_applied": True, "comparisons": comparisons, "val_seeds": self.seeds["val"], **OVERLAP,
        }
        write_json(directory / "champion.json", champion)
        return champion

    def champion(self) -> dict:
        champion = self.phase_record("g3")
        if load_json(self.root / "g3" / "champion.json") != champion:
            raise LadderError("G3 champion artifacts differ")
        if adapter_hash(self.root / champion["adapter"], self.tiny) != champion["adapter_sha256"]:
            raise LadderError("Champion adapter hash differs")
        return champion

    def g4_eval(self, adapter: str, name: str, memory_on: bool) -> dict:
        directory = self.root / "g4" / name
        prefix = directory / "simulation"
        resume = latest_checkpoint(prefix)
        self.load_adapter(adapter)
        days = self.days["direct" if memory_on else "memory_off"]
        mem_cfg = self.mem_cfg if memory_on else replace(self.mem_cfg, mode="off", bio_plasticity=False)
        growth = []

        def evaluate(**options):
            result = run_sealed_eval(
                self.engine(), mem_cfg, seeds=self.seeds["long"], days=days, burn_in_days=0,
                v12_disambiguate=True, base_max_tokens=216, phase="G4",
                blinded_file=directory / "held-out.blinded.json",
                checkpoint_prefix=prefix, checkpoint_every_days=1, resume=resume, ladder_readout=True,
                **options,
            )
            # Persist only the designated long-horizon readouts and blind-file metadata.
            return {field: result[field] for field in ("dailyBySeed", "blinded", "graph", "worldDigests")}

        if not memory_on:
            return evaluate()

        final = directory / "teacher-transitions.jsonl"
        partial = directory / "teacher-transitions.partial.jsonl"
        if final.exists() and not partial.exists():
            # An interruption between publishing the transitions and publishing the run record.
            final.rename(partial)
        if resume is not None:
            checkpoint = load_json(Path(f"{resume}.teacher.json"))
            growth = checkpoint["growth"]
            if not partial.is_file() or partial.stat().st_size < checkpoint["offset"]:
                raise LadderError("Teacher transition stream is shorter than the checkpoint")
        else:
            checkpoint = {"offset": 0}
        with partial.open("a+b") as stream:
            stream.truncate(checkpoint["offset"])
            stream.seek(0, os.SEEK_END)

            def decisions(batch, choices):
                for item, (pick, probs) in zip(batch, choices, strict=True):
                    stream.write(json_bytes({
                        "seed": item["worldSeed"], "time_h": item["timeH"], "stage": item["stage"],
                        "packet": item["packet"], "choice": pick, "probabilities": probs,
                    }))

            def save_checkpoint(path, day, graph):
                stream.flush()
                os.fsync(stream.fileno())
                growth.append({"day": day, **graph})
                write_json(Path(f"{path}.teacher.json"), {"offset": stream.tell(), "growth": growth})

            result = evaluate(on_decisions=decisions, on_checkpoint=save_checkpoint)
            stream.flush()
            os.fsync(stream.fileno())
        partial.replace(final)
        return {**result, "memory_growth": growth, "transitions": final.name, "transition_sha256": file_hash(final)}

    def freeze_record(self, champion: dict) -> dict:
        registration = load_json(self.root / "campaign.json")
        return {
            "adapter_sha256": champion["adapter_sha256"],
            "code_sha256": registration["code_sha256"],
            "config_sha256": sha256(json_bytes(registration["config"])).hexdigest(),
            "seeds_sha256": sha256(json_bytes(registration["seeds"])).hexdigest(),
            "analysis_sha256": file_hash(ANALYSIS),
            "protocol_hash": PROTOCOL_HASH,
        }

    def g4(self) -> dict:
        champion = self.champion()
        directory = self.root / "g4"
        direct = self.artifact(directory / "direct" / "result.json", lambda: self.g4_eval(champion["adapter"], "direct", True))
        memory_off = self.artifact(directory / "memory-off" / "result.json",
                                   lambda: self.g4_eval(champion["adapter"], "memory-off", False))
        daily = direct["dailyBySeed"]
        drift_days = int(self.days["direct"])
        if self.tiny:
            # Short fixture rollouts intentionally have no full-day data for the statistical gate.
            drift_days = 5
            daily = [{"seed": seed, "days": [
                {"day": day, **dict.fromkeys(DRIFT_METRICS, value)}
                for day, value in enumerate((1, 2, 1, 2, 1), 1)
            ]} for seed in self.seeds["long"]]
        drift = drift_screen(daily, self.seeds["long"], drift_days)
        self.load_adapter(champion["adapter"])
        probes = self.artifact(directory / "probes.json", lambda: run_probes(
            self.engine(), self.seeds["probe"], self.tiny,
        ))
        freeze = self.freeze_record(champion)
        write_json(directory / "freeze-candidate.json", freeze)
        return {
            "adapter_sha256": champion["adapter_sha256"], "drift": drift, "probes_passed": probes["passed"],
            "fixture_drift": self.tiny, "memory_off_days": [len(seed["days"]) for seed in memory_off["dailyBySeed"]],
            **OVERLAP,
        }

    def secure_checkpoints(self) -> bool:
        if self.tiny:
            return True
        if self.args.secure_pod_attestation is None:
            return False
        attest = load_json(self.args.secure_pod_attestation)
        mount = Path(attest.get("checkpoint_volume_mount", ""))
        pod_id = os.environ.get("RUNPOD_POD_ID")
        return (attest.get("cloud_type") == "SECURE" and bool(pod_id) and attest.get("pod_id") == pod_id
                and mount.is_absolute() and mount.is_dir() and self.root.is_relative_to(mount.resolve()))

    def holdback(self) -> tuple[dict, dict]:
        self.guard.check("g5")
        champion = self.champion()
        g4 = self.phase_record("g4")
        expected = self.freeze_record(champion)
        manifest = ({**expected, "g6_commitment": sha256(FIXTURE_REVEAL).hexdigest()} if self.tiny
                    else committed_manifest(self.args.holdback_manifest))
        for key in ("adapter_sha256", "code_sha256", "config_sha256", "seeds_sha256", "analysis_sha256"):
            if manifest.get(key) != expected[key]:
                raise LadderError(f"G5 holdback requires committed, matching {key}")
        if manifest.get("protocol_hash") != PROTOCOL_HASH or protocol_hash() != PROTOCOL_HASH:
            raise LadderError("G5 holdback requires the frozen protocol hash")
        if not passes_v12_viability(champion["dev"], strict_bio=not self.tiny)[0]:
            raise LadderError("G5 holdback requires Tier-B viability")
        if (champion.get("finalist_rule_applied") is not True
                or champion["winner"] != choose_finalist(champion["comparisons"])):
            raise LadderError("G5 holdback requires an applied finalist rule")
        if g4["adapter_sha256"] != champion["adapter_sha256"]:
            raise LadderError("G5 holdback requires G4 evidence from the frozen adapter")
        if g4.get("probes_passed") is not True:
            raise LadderError("G5 holdback requires passed Level-1 probes")
        if g4.get("drift", {}).get("passed") is not True:
            raise LadderError("G5 holdback requires the 30-day drift screen")
        if not self.secure_checkpoints():
            raise LadderError("G5 holdback requires Secure Cloud and a durable checkpoint volume")
        return champion, manifest

    def exam(self, phase: str, champion: dict, seeds: list[int], provenance: dict) -> dict:
        directory = self.root / phase
        blinded = directory / "result.blinded.json"
        expected = {"adapter_sha256": champion["adapter_sha256"], "seeds": seeds, "phase": phase, **provenance}
        if self.artifact(directory / "exam.json", lambda: expected) != expected:
            raise LadderError("Exam commitments differ from the saved session")
        if not blinded.is_file():
            self.load_adapter(champion["adapter"])
            prefix = directory / "simulation"
            result = run_sealed_eval(
                self.engine(), self.mem_cfg, seeds=seeds, days=self.days["sealed"], burn_in_days=0,
                v12_disambiguate=True, base_max_tokens=216, phase=phase.upper(),
                smoke_fixture=self.tiny, checkpoint_prefix=prefix, checkpoint_every_days=1,
                resume=latest_checkpoint(prefix),
            )
            if result.get("protocolHashMatch") is not True or result.get("protocolHash") != PROTOCOL_HASH:
                raise LadderError("Frozen protocol differs from the exam protocol")
            write_json(blinded, {"result": result, **expected})
        return {
            "status": "complete", "blinded_file": blinded.name, "blinded_sha256": file_hash(blinded), **expected, **OVERLAP,
        }

    def g5(self) -> dict:
        champion, manifest = self.holdback()
        return self.exam("g5", champion, self.seeds["sealed"], {
            "holdback": manifest, "days": self.days["sealed"], "burn_in_days": 0,
            "seed_history": "fixture" if self.tiny else "Published v11 exam and earlier mock smoke exposure",
        })

    def g6(self) -> dict:
        prior = self.phase_record("g5")
        blinded = self.root / "g5" / "result.blinded.json"
        if not blinded.is_file() or file_hash(blinded) != prior["blinded_sha256"]:
            raise LadderError("G6 requires the completed G5 blinded output")
        self.guard.check("g6")
        committed = prior["holdback"].get("g6_commitment")
        reveal = FIXTURE_REVEAL if self.tiny else self.args.reveal.encode("utf-8") if self.args.reveal else None
        if not committed or reveal is None:
            raise LadderError("G6 requires a precommitted hash and its reveal")
        generated = g6_seeds(committed, reveal)
        seeds = self.seeds["replication_fixture"] if self.tiny else generated
        champion = self.champion()
        if champion["adapter_sha256"] != prior["adapter_sha256"]:
            raise LadderError("G6 must use the same frozen adapter as G5")
        return self.exam("g6", champion, seeds, {
            "label": "independent test", "g6_commitment": committed, "g5_blinded_sha256": prior["blinded_sha256"],
            "days": self.days["sealed"], "burn_in_days": 0,
        })


def parser() -> argparse.ArgumentParser:
    root = argparse.ArgumentParser(description=__doc__)
    phases = root.add_subparsers(dest="phase", required=True)
    for name in ("g1", "g2", "g3", "g4", "g5", "g6"):
        phase = phases.add_parser(name)
        phase.add_argument("--out-dir", type=Path, required=True, help="Shared durable campaign directory")
        phase.add_argument("--backend", choices=("d1", "mock"), default="d1")
        phase.add_argument("--tiny", action="store_true", help="Run CPU wiring with fixture seeds and fixture gates")
        phase.add_argument("--model", default="LiquidAI/d1-Omni-2B")
        phase.add_argument("--rate-per-hour", type=float, default=0.913)
        phase.add_argument("--spent-before", type=float, help="Cumulative USD from prior sessions, or use spend.jsonl")
        phase.add_argument("--init-adapter", type=Path, help="Repaired v12-2a adapter for G1")
        if name == "g5":
            phase.add_argument("--holdback-manifest", type=Path, help="Committed copy of G4 freeze-candidate.json")
            phase.add_argument("--secure-pod-attestation", type=Path, help="JSON with cloud_type, pod_id, checkpoint_volume_mount")
        if name == "g6":
            phase.add_argument("--reveal", help="UTF-8 preimage of the G6 commitment recorded at G5")
    return root


def execute(args: argparse.Namespace) -> str:
    if (args.backend == "mock") != args.tiny:
        raise LadderError("Use --backend mock --tiny together for fixture runs")
    args.out_dir = args.out_dir.resolve()
    args.out_dir.mkdir(parents=True, exist_ok=True, mode=0o700)
    with (args.out_dir / ".ladder.lock").open("a") as lock:
        fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        marker = args.out_dir / args.phase / "complete.json"
        if marker.exists():
            if load_json(args.out_dir / "campaign.json")["config"]["tiny"] != args.tiny:
                raise LadderError("Output directory belongs to a different backend")
            return "already complete"
        guard = SpendGuard(args.out_dir / "spend.jsonl", args.rate_per_hour, args.spent_before)
        ladder = Ladder(args, guard)
        with guard.session(args.phase):
            if args.phase != "g1" and not (args.out_dir / "campaign.json").is_file():
                raise LadderError("G1 must register the campaign first")
            ladder.register()
            marker.parent.mkdir(parents=True, exist_ok=True)
            if args.phase in ("g5", "g6"):
                # Suppress library progress in the blinded phases.
                with open(os.devnull, "w") as quiet, redirect_stdout(quiet):
                    result = getattr(ladder, args.phase)()
            else:
                result = getattr(ladder, args.phase)()
            write_json(marker, result)
        return "complete"


def main(argv: list[str] | None = None) -> int:
    args = parser().parse_args(argv)
    try:
        status = execute(args)
    except LadderError as error:
        print(f"{args.phase.upper()} refused or incomplete: {error}", file=sys.stderr)
        return 1
    except Exception:
        if args.phase not in ("g5", "g6"):
            raise
        print(f"{args.phase.upper()} incomplete", file=sys.stderr)
        return 1
    print(f"{args.phase.upper()} {status}", flush=True)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
