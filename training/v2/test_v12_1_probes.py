import json
from pathlib import Path
import subprocess
import sys
from tempfile import TemporaryDirectory
import unittest

sys.path.insert(0, str(Path(__file__).resolve().parent))

from probes_v12_1 import (
    ALPHA, FORKS, PROBE, SHAMS, THRESHOLDS, VALIDATION_PER_WORLD, LadybugMemoryConfig,
    MemoryAugmentedPolicy, MockD1OmniBackend, Observations, ProbeBridge, drive,
    joint_mass, packet_results, run_fork, save_policy_checkpoint, score_batch, validation,
)


class ProbeGateTests(unittest.TestCase):
    def test_row_10_planted_effect_power_and_null(self):
        observed = Observations()
        policy = MemoryAugmentedPolicy(MockD1OmniBackend(), LadybugMemoryConfig())
        try:
            with ProbeBridge({}) as bridge:
                response = bridge._rpc({"cmd": "probe_init", "seeds": PROBE})
                while response["batch"]:
                    actions = score_batch(response["batch"], policy, observed)
                    if all(len(observed.validation["planted"][seed]) == VALIDATION_PER_WORLD for seed in PROBE):
                        break
                    response = bridge._rpc({"cmd": "probe_step", "actions": actions})
        finally:
            policy.close()

        result = validation(observed, PROBE)
        self.assertEqual(result["planned_pairs"], 400)
        self.assertEqual(set(result["pairs_by_seed"].values()), {40})
        real = result["planted"]
        self.assertAlmostEqual(real["effect"]["mean"], 0.20)
        self.assertGreaterEqual(real["rejection_rate"], 0.95)
        for sham in SHAMS:
            self.assertLessEqual(abs(real[sham]["mean"]), 0.04)
        null = result["null"]
        self.assertEqual(null["effect"]["mean"], 0.0)
        self.assertGreater(null["exact_probability_p"], ALPHA)
        self.assertAlmostEqual(null["rejection_rate"], ALPHA, delta=0.015)
        self.assertTrue(result["pass"], result)
        print(f"Row 10 mock validation: power={real['rejection_rate']:.4f}, "
              f"null rejection={null['rejection_rate']:.4f}, pairs={result['planned_pairs']}")

    def test_world_forks_repeat_from_day_two_at_ten(self):
        backend = MockD1OmniBackend()
        cfg = LadybugMemoryConfig()
        policy = MemoryAugmentedPolicy(backend, cfg)
        with ProbeBridge({}) as bridge, TemporaryDirectory() as temp:
            try:
                [start] = drive(bridge, bridge._rpc({"cmd": "probe_init", "seeds": [301]}), policy)
                self.assertEqual((start["day"], start["hour"]), (2, 10))
                path = Path(temp) / "fork.zip"
                digest = save_policy_checkpoint(policy, path)
            finally:
                policy.close()

            first = {arm: run_fork(bridge, backend, cfg, path, digest, arm) for arm in FORKS}
            second = {arm: run_fork(bridge, backend, cfg, path, digest, arm) for arm in reversed(FORKS)}
            self.assertEqual(first, second)
            for [row] in first.values():
                self.assertEqual((row["day"], row["hour"]), (2, 13))
                self.assertGreaterEqual(row["feedingMinutes"], 0)
                self.assertGreaterEqual(row["groomingSearchMinutes"], 0)
                self.assertLessEqual(row["successfulRevisits"], row["revisitOpportunities"])
            self.assertNotEqual(first["deprivation"][0]["worldHash"], first["control"][0]["worldHash"])
            self.assertNotEqual(first["partner_removed"][0]["worldHash"], first["control"][0]["worldHash"])

    def test_cli_replays_in_fresh_processes_with_distinct_inherited_hash_seeds(self):
        script = Path(__file__).with_name("probes_v12_1.py").resolve()
        with TemporaryDirectory() as temp:
            reports = []
            for hash_seed in (1, 2):
                out = Path(temp) / str(hash_seed)
                subprocess.run(
                    ["env", f"PYTHONHASHSEED={hash_seed}", sys.executable, str(script),
                     "--backend", "mock", "--seeds", "302", "--out", str(out)],
                    check=True, capture_output=True, text=True, timeout=180,
                )
                reports.append(json.loads((out / "probes-v12-1.json").read_text()))
            self.assertEqual(reports[0]["python_hash_seed"], "1201")
            self.assertEqual(reports[0], reports[1])

    def test_joint_probability_uses_conditional_on_each_mixed_kind(self):
        masks = [[True, False], [True, True], [False], [False, True]]
        self.assertAlmostEqual(joint_mass([0.4, 0.2, 0.1, 0.3], masks, [[0.25, 0.75], [0.8, 0.2]]), 0.36)

    def test_packet_gates_use_registered_thresholds_and_every_sham(self):
        self.assertEqual(THRESHOLDS, {"hunger": .20, "water": .10, "sleep": .15, "loneliness": .05, "playback": .15})
        observed = Observations()
        for name, effect in THRESHOLDS.items():
            observed.effects[name]["intact"][301].append([effect, effect / 5, 0, 0])
        results = packet_results(observed)
        self.assertTrue(all(row["pass"] for row in results.values()))
        observed.effects["sleep"]["intact"][301] = [[.15, 0, 0, -.031]]
        self.assertFalse(packet_results(observed)["sleep"]["pass"])


if __name__ == "__main__":
    unittest.main()
