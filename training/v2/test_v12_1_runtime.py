"""CPU train/serve and sealed checkpoint integration gates for v12.1."""
from __future__ import annotations

from contextlib import contextmanager
from copy import deepcopy
import json
import os
from pathlib import Path
import shutil
import subprocess
import sys
from tempfile import TemporaryDirectory
import unittest

sys.path.insert(0, str(Path(__file__).resolve().parent))

from d1_omni_backend import MockD1OmniBackend
from d1_rl import MemoryAugmentedPolicy
from ladybug_memory import LadybugMemoryConfig
from runtime_checkpoint import restore_policy_checkpoint, save_policy_checkpoint
from serve_d1_v12 import D1V12Service

ROOT = Path(__file__).resolve().parents[2]


@contextmanager
def worker(script: str):
    node = os.environ.get("CHIMPBENCH_NODE") or shutil.which("node")
    with subprocess.Popen([node, "--import", "tsx", str(ROOT / script)], cwd=ROOT,
                          stdin=subprocess.PIPE, stdout=subprocess.PIPE, text=True, bufsize=1) as proc:
        def rpc(command):
            proc.stdin.write(json.dumps(command) + "\n")
            proc.stdin.flush()
            line = proc.stdout.readline()
            if not line:
                raise RuntimeError(f"No reply from {script}")
            reply = json.loads(line)
            if not reply.get("ok"):
                raise RuntimeError(reply["error"])
            return reply
        try:
            yield rpc
        finally:
            rpc({"cmd": "close"})


class RecordingMock(MockD1OmniBackend):
    def predict_action_batch(self, packets, **kwargs):
        self.packets = deepcopy(packets)
        return super().predict_action_batch(packets, **kwargs)


def graph_state(policy):
    wm = policy._wm
    return {k: v for k, v in vars(wm).items() if k not in {"cfg", "db", "conn", "_is_persistent", "bio_layer", "_writes_since_ckpt"}}


def bio_state(policy):
    return vars(policy._wm.bio_layer)


def apply_policy(rpc, policy, response):
    batch = response["batch"]
    picks = policy(batch)
    return rpc({"cmd": "step", "actions": [{"reqId": item["reqId"], "index": pick}
                                           for item, (pick, _) in zip(batch, picks, strict=True)]})


class V121RuntimeTests(unittest.TestCase):
    def test_1000_dawn_decisions_have_identical_augmented_packets_graph_and_actions_zero_retry_writes(self):
        train_backend = RecordingMock("mock/d1-Omni-2B")
        serve_backend = RecordingMock("mock/d1-Omni-2B")
        svc = D1V12Service(mock=True, eager_start=True, seed=42)
        svc._backend = svc._policy.backend = serve_backend
        policy = MemoryAugmentedPolicy(train_backend, svc._policy.mem_cfg, temperature=0.8, seed=303)
        self.addCleanup(svc.close)
        self.addCleanup(policy.close)
        with TemporaryDirectory() as tmp, worker("src/rl/sealed-field.ts") as rpc:
            resp = rpc({"cmd": "init", "config": {"seeds": [9001], "burnInDays": 0.95, "days": 1.5,
                        "includeBioMeta": True, "v12Disambiguate": True, "baseMaxTokens": 216,
                        "blindedFile": str(Path(tmp) / "blinded.json")}})
            svc.reset({"worldSeed": 9001, "generation": 4})
            phases, decisions, max_diff, sleep_h = set(), 0, 0.0, 0.0
            for _ in range(1000):
                [item] = resp["batch"]
                payload = {k: item[k] for k in ("worldSeed", "chimpId", "stage", "timeH", "packet", "bioMeta", "decisionKey")}
                payload["generation"] = 4
                phases.add(item["bioMeta"]["phase"])
                sleep_h += (item["bioMeta"].get("boutIntegral") or {}).get("sleepH", 0.0)
                [(pick, _)] = policy([item])
                result = svc.decide(payload)
                self.assertEqual(result["index"], pick)
                self.assertEqual(train_backend.packets, serve_backend.packets)
                self.assertEqual(svc.decide(payload), result)
                train_load = policy._wm.last_trace_info(item["chimpId"])["allostaticLoad"]
                max_diff = max(max_diff, abs(train_load - result["bioTrace"]["allostaticLoad"]))
                decisions += 1
                resp = rpc({"cmd": "step", "actions": [{"reqId": item["reqId"], "index": pick}]})
            self.assertEqual(decisions, 1000)
            self.assertEqual(svc.status()["calls"], 1000)
            self.assertGreaterEqual(len(phases), 2)
            self.assertGreater(sleep_h, 0.0)
            self.assertLess(max_diff, 1e-9)
            self.assertTrue(graph_state(policy) == graph_state(svc._policy), "Graph mutations diverged")
            self.assertTrue(bio_state(policy) == bio_state(svc._policy), "Plasticity states diverged")
            svc.reset({"worldSeed": 9001, "generation": 4})
            self.assertEqual(svc.decide(payload), result)
            svc.reset({"worldSeed": 9002, "generation": 5})
            with self.assertRaisesRegex(ValueError, "Stale reset"):
                svc.reset({"worldSeed": 9001, "generation": 4})
            with self.assertRaisesRegex(ValueError, "matching reset"):
                svc.decide(payload)
            self.assertEqual(svc.status()["calls"], 1000)

    def test_sealed_checkpoint_restores_pending_decisions_world_graph_and_plasticity(self):
        cfg = LadybugMemoryConfig(mode="context", bio_plasticity=True, sym_lambda=0.0)
        backend = MockD1OmniBackend()
        continuous = MemoryAugmentedPolicy(backend, cfg)
        restored = MemoryAugmentedPolicy(backend, cfg)
        self.addCleanup(continuous.close)
        self.addCleanup(restored.close)
        with TemporaryDirectory() as tmp:
            directory = Path(tmp)
            settings = {"seeds": [9001, 9002], "days": 0.018, "includeBioMeta": True,
                        "v12Disambiguate": True, "baseMaxTokens": 216, "includeTelemetryV12": True,
                        "blindedFile": str(directory / "continuous-blinded.json")}
            world_file = directory / "runtime.v8.gz"
            policy_file = directory / "runtime.policy.zip"
            with worker("src/rl/sealed-field.ts") as rpc:
                response = rpc({"cmd": "init", "config": settings})
                for _ in range(20):
                    response = apply_policy(rpc, continuous, response)
                self.assertFalse(response["done"])
                self.assertTrue(response["batch"])
                sha256 = save_policy_checkpoint(continuous, policy_file)
                rpc({"cmd": "checkpoint", "file": str(world_file), "policyCheckpointHash": sha256})
                while not response["done"]:
                    response = apply_policy(rpc, continuous, response)
                expected = response["scorecard"]
            restore_policy_checkpoint(restored, policy_file, sha256)
            resumed = {**settings, "resume": str(world_file), "policyCheckpointHash": sha256,
                       "blindedFile": str(directory / "resumed-blinded.json")}
            with worker("src/rl/sealed-field.ts") as rpc:
                response = rpc({"cmd": "init", "config": resumed})
                while not response["done"]:
                    response = apply_policy(rpc, restored, response)
                actual = response["scorecard"]
            self.assertEqual(expected["worldDigests"], actual["worldDigests"])
            self.assertEqual(expected["truthDigests"], actual["truthDigests"])
            self.assertEqual(expected["blinded"]["sha256"], actual["blinded"]["sha256"])
            self.assertEqual(expected["telemetryBySeed"], actual["telemetryBySeed"])
            self.assertTrue(graph_state(continuous) == graph_state(restored), "Restored graph state diverged")
            self.assertTrue(bio_state(continuous) == bio_state(restored), "Restored plasticity state diverged")
            self.assertEqual(continuous.graph_summary(), restored.graph_summary())


if __name__ == "__main__":
    unittest.main()
