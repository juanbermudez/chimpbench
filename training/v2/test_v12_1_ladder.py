"""CPU gates for the v12.1 campaign runner."""

from contextlib import ExitStack
from hashlib import sha256
import json
import os
from pathlib import Path
import select
import signal
import subprocess
import sys
import tempfile
import time
import unittest
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parent))

import ladder_v12_1 as ladder
from d1_rl import SEALED_SEEDS_V11, SMOKE_FIXTURE_SEEDS, VAL
from ladder_analysis_v12_1 import DRIFT_METRICS, choose_finalist, drift_screen, finalist_comparison


def viable_dev() -> dict:
    return {
        "deaths": 0, "fallbacks": 0, "waiting_rest_share": 0, "tier1_score": -0.1,
        "day_groom": 0.08, "mean_daily_km": 3, "night_nest_share": 0.9,
        "energy_deficit": 0.03, "water_deficit": 0.03, "fruit_share": 0.40,
        "arboreal_night_nest_share": 0.85, "waiting_rest_ticks_by_world": [0] * 6,
        "worlds": 6, "tier_b_world_metrics_complete": True,
        "graph": {"mode": "context", "max_packet_tokens": 256, "memory_attempted": 10,
                  "memory_survived_budget_rate": 1.0},
    }


class LadderDryRunTests(unittest.TestCase):
    def test_tiny_all_phases_and_resume_after_g2(self):
        start = time.monotonic()
        deadline = start + 300
        with tempfile.TemporaryDirectory() as tmp:
            out = Path(tmp)
            script = Path(ladder.__file__)

            def command(phase):
                return [sys.executable, str(script), phase, "--backend", "mock", "--tiny", "--out-dir", tmp]

            def run(phase):
                result = subprocess.run(command(phase), text=True, capture_output=True,
                                        timeout=max(0, deadline - time.monotonic()))
                self.assertEqual(result.returncode, 0, result.stderr)
                return result.stdout

            # Kill a campaign launcher after two durable phase boundaries.
            controller = (
                "import subprocess, sys, time\n"
                "exe, script, directory = sys.argv[1:]\n"
                "for phase in ('g1', 'g2'):\n"
                "    subprocess.run([exe, script, phase, '--backend', 'mock', '--tiny',"
                " '--out-dir', directory], check=True, stdout=subprocess.DEVNULL)\n"
                "print('ready', flush=True)\n"
                "time.sleep(300)\n"
            )
            with subprocess.Popen([sys.executable, "-c", controller, sys.executable, str(script), tmp],
                                  stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True,
                                  start_new_session=True) as proc:
                try:
                    self.assertTrue(select.select([proc.stdout], [], [], max(0, deadline - time.monotonic()))[0],
                                    "G1/G2 fixture deadline")
                    line = proc.stdout.readline()
                    self.assertEqual(line.strip(), "ready", proc.stderr.read() if not line else "")
                    proc.kill()
                    proc.wait(timeout=5)
                finally:
                    if proc.poll() is None:
                        os.killpg(proc.pid, signal.SIGKILL)

            prior = {phase: (out / phase / "complete.json").stat().st_mtime_ns for phase in ("g1", "g2")}
            ledger = (out / "spend.jsonl").read_bytes()
            for phase in prior:
                self.assertEqual(run(phase).strip(), f"{phase.upper()} already complete")
                self.assertEqual((out / phase / "complete.json").stat().st_mtime_ns, prior[phase])
            self.assertEqual((out / "spend.jsonl").read_bytes(), ledger)

            for phase in ("g3", "g4", "g5", "g6"):
                stdout = run(phase)
                self.assertTrue((out / phase / "complete.json").is_file())
                if phase in ("g5", "g6"):
                    self.assertEqual(stdout.strip(), f"{phase.upper()} complete")
                    blind = out / phase / "result.blinded.json"
                    self.assertEqual(blind.stat().st_mode & 0o777, 0o600)

            campaign = ladder.load_json(out / "campaign.json")
            seeds = campaign["seeds"]
            used = set().union(*(seeds[name] for name in ("dev", "threat", "probe", "val", "long", "sealed", "replication_fixture")),
                               *seeds["train"])
            self.assertTrue(used <= set(SMOKE_FIXTURE_SEEDS))
            self.assertFalse(used & (set(VAL) | set(SEALED_SEEDS_V11)))
            threats = ladder.load_json(out / "g1" / "tier-c-threats.json")
            for name in ("base", "incumbent"):
                self.assertIn("legacy_threat_score", threats[name])
                self.assertIn("preregistered_threat_score", threats[name])
            trained = ladder.load_json(out / "g2" / "complete.json")
            self.assertLessEqual(len(trained["iterations"]), 6)
            self.assertLessEqual(len(trained["finalists"]), 3)
            for entry in trained["iterations"]:
                self.assertEqual(len(entry["train_seeds"]), 5)
            labels = out / "g4" / "direct" / "teacher-transitions.jsonl"
            with labels.open() as file:
                first = json.loads(file.readline())
            self.assertEqual(len(first["packet"]["questions"]["action"]["criteria"]), len(first["probabilities"]))
            self.assertAlmostEqual(sum(first["probabilities"]), 1)
            self.assertLess(time.monotonic() - start, 300)


class HoldbackTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        root = Path(self.tmp.name)
        args = ladder.parser().parse_args(["g5", "--out-dir", str(root)])
        self.guard = ladder.SpendGuard(root / "spend.jsonl", 0.913, 0)
        self.runner = ladder.Ladder(args, self.guard)
        adapter = root / "g1" / "incumbent-adapter" / "adapter.pt"
        adapter.parent.mkdir(parents=True)
        adapter.write_bytes(b"frozen test adapter")
        self.champion = {
            "winner": "incumbent", "adapter": "g1/incumbent-adapter", "adapter_sha256": ladder.file_hash(adapter),
            "finalist_rule_applied": True, "comparisons": [], "dev": viable_dev(),
        }
        self.g4 = {"adapter_sha256": self.champion["adapter_sha256"], "probes_passed": True, "drift": {"passed": True}}
        self.commit_evidence()
        ladder.write_json(root / "campaign.json", {
            "config": self.runner.config, "seeds": self.runner.seeds, "code_sha256": sha256(b"committed test code").hexdigest(),
        })
        self.manifest = self.runner.freeze_record(self.champion)
        self.patches = ExitStack()
        self.addCleanup(self.patches.close)
        self.patches.enter_context(patch.object(ladder, "committed_manifest", return_value=self.manifest))
        self.protocol = self.patches.enter_context(patch.object(ladder, "protocol_hash", return_value=ladder.PROTOCOL_HASH))
        self.secure = self.patches.enter_context(patch.object(self.runner, "secure_checkpoints", return_value=True))
        self.exam = self.patches.enter_context(patch.object(self.runner, "exam", return_value={"status": "complete"}))
        self.assertEqual(self.runner.g5(), {"status": "complete"})
        self.exam.reset_mock()

    def commit_evidence(self):
        for phase, record in (("g3", self.champion), ("g4", self.g4)):
            ladder.write_json(self.runner.root / phase / "complete.json", record)
        ladder.write_json(self.runner.root / "g3" / "champion.json", self.champion)

    def refuse(self, reason):
        with self.assertRaisesRegex(ladder.LadderError, reason):
            self.runner.g5()
        self.exam.assert_not_called()

    def test_refuses_without_committed_adapter_hash(self):
        del self.manifest["adapter_sha256"]
        self.refuse("adapter_sha256")

    def test_refuses_without_committed_code_hash(self):
        del self.manifest["code_sha256"]
        self.refuse("code_sha256")

    def test_refuses_without_committed_config_hash(self):
        del self.manifest["config_sha256"]
        self.refuse("config_sha256")

    def test_refuses_without_committed_seed_hash(self):
        del self.manifest["seeds_sha256"]
        self.refuse("seeds_sha256")

    def test_refuses_without_committed_analysis_hash(self):
        del self.manifest["analysis_sha256"]
        self.refuse("analysis_sha256")

    def test_refuses_without_frozen_protocol_hash(self):
        self.protocol.return_value = "wrong"
        self.refuse("frozen protocol hash")

    def test_refuses_without_tier_b_viability(self):
        self.champion["dev"]["waiting_rest_ticks_by_world"][0] = 1
        self.commit_evidence()
        self.refuse("Tier-B viability")

    def test_refuses_without_finalist_rule_applied(self):
        del self.champion["finalist_rule_applied"]
        self.commit_evidence()
        self.refuse("applied finalist rule")

    def test_refuses_without_level_1_probes(self):
        del self.g4["probes_passed"]
        self.commit_evidence()
        self.refuse("Level-1 probes")

    def test_refuses_without_drift_screen(self):
        del self.g4["drift"]
        self.commit_evidence()
        self.refuse("drift screen")

    def test_refuses_without_2_74_reserved(self):
        self.guard.spent = 17.27
        self.refuse("requires .2.74 remaining")

    def test_refuses_without_secure_cloud_and_durable_checkpoints(self):
        self.secure.return_value = False
        self.refuse("Secure Cloud and a durable checkpoint volume")

    def test_refuses_if_g4_used_different_adapter(self):
        self.g4["adapter_sha256"] = "different"
        self.commit_evidence()
        self.refuse("G4 evidence from the frozen adapter")


class DecisionRuleTests(unittest.TestCase):
    def test_g1_start_rule_thresholds_and_threat_firewall(self):
        base = {**viable_dev(), "mean_daily_km": 5.0, "fruit_share": 0.40}
        self.assertTrue(ladder.eligible_clean_start(base))
        for key, bad in (("mean_daily_km", 5.00001), ("fruit_share", 0.39999), ("deaths", 1), ("fallbacks", 1)):
            self.assertFalse(ladder.eligible_clean_start({**base, key: bad}))
        self.assertFalse(ladder.eligible_clean_start({**base, "start_rule": {"mean_daily_km": 5.00001, "fruit_share": 0.40}}))
        for score in (-100, 100):
            self.assertTrue(ladder.eligible_clean_start({**base, "legacy_threat_score": score,
                                                        "preregistered_threat_score": -score}))

    def test_clean_arm_nesting_and_tier1_cutoffs(self):
        warm = viable_dev()
        clean = {**warm, "tier1_score": warm["tier1_score"] - 0.01}
        self.assertTrue(ladder.keep_clean_arm(clean, warm, tiny=False))
        self.assertFalse(ladder.keep_clean_arm({**clean, "arboreal_night_nest_share": 0.849}, warm, tiny=False))
        self.assertFalse(ladder.keep_clean_arm({**clean, "tier1_score": clean["tier1_score"] - 0.001}, warm, tiny=False))

    def test_g2_retains_clean_finalists_after_shootoff_and_counts_six_iterations(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            args = ladder.parser().parse_args(["g2", "--out-dir", str(root)])
            runner = ladder.Ladder(args, ladder.SpendGuard(root / "spend.jsonl", 0.913, 0))
            decision = {"clean_eligible": True}
            for name in ("base", "incumbent"):
                relative = f"g1/{name}"
                weights = root / relative / "adapter.pt"
                weights.parent.mkdir(parents=True)
                weights.write_bytes(name.encode())
                decision[name] = {"adapter": relative, "adapter_sha256": ladder.file_hash(weights), "dev": viable_dev()}
            ladder.write_json(root / "g1" / "complete.json", decision)

            def train(number, parent, arm):
                return {"iteration": number, "arm": arm, "promoted": True, "adapter": f"iteration-{number}",
                        "dev": {**parent["dev"], "tier1_score": parent["dev"]["tier1_score"] + 0.02}}

            with patch.object(runner, "train_iteration", side_effect=train) as training:
                result = runner.g2()
            self.assertTrue(result["clean_kept"])
            self.assertEqual(training.call_count, 6)
            self.assertEqual([record["iteration"] for record in result["finalists"]], [6, 5, 4])

    def test_g3_picks_incumbent_when_no_finalist_passes(self):
        incumbent = {"seeds": VAL, "per_seed_tier1": [0.0] * 10}
        candidates = [
            {"seeds": VAL, "per_seed_tier1": [0.009] * 10},
            {"seeds": VAL, "per_seed_tier1": [-0.1] * 5 + [0.14] * 5},
        ]
        comparisons = [{"candidate": str(i), **finalist_comparison(candidate, incumbent, VAL)}
                       for i, candidate in enumerate(candidates)]
        self.assertGreater(comparisons[0]["ci90"][0], 0)
        self.assertGreater(comparisons[1]["delta"], 0.010)
        self.assertLess(comparisons[1]["ci90"][0], 0)
        self.assertEqual(choose_finalist(comparisons), "incumbent")

    def test_g3_passing_finalist_has_positive_paired_interval(self):
        incumbent = {"seeds": VAL, "per_seed_tier1": [0.1] * 10}
        finalist = {"seeds": VAL, "per_seed_tier1": [0.11] * 10}
        result = finalist_comparison(finalist, incumbent, VAL)
        self.assertEqual(choose_finalist([{**result, "candidate": "iteration-01"}]), "iteration-01")

    def test_g4_drift_uses_strict_slope_standard_error(self):
        seeds = VAL[:3]

        def readout(series):
            return [{"seed": seed, "days": [{"day": day, **dict.fromkeys(DRIFT_METRICS, value)}
                                            for day, value in enumerate(series, 1)]} for seed in seeds]

        mean_zero_slope = [1 + day % 2 for day in range(15)]
        flat_with_noise = mean_zero_slope + mean_zero_slope[::-1]
        self.assertTrue(drift_screen(readout(flat_with_noise), seeds, 30)["passed"])
        self.assertFalse(drift_screen(readout(list(range(30))), seeds, 30)["passed"])
        self.assertFalse(drift_screen(readout([1] * 30), seeds, 30)["passed"])

    def test_spend_guard_halts_in_phase_at_optional_cap_and_preserves_g5_reserve(self):
        with tempfile.TemporaryDirectory() as tmp:
            path = Path(tmp) / "spend.jsonl"
            guard = ladder.SpendGuard(path, 3600, 16.98)
            with self.assertRaisesRegex(ladder.LadderError, "cap reached during phase"):
                with guard.session("g2"):
                    time.sleep(0.3)
            self.assertGreaterEqual(guard.spent, 17.0)
            self.assertLess(guard.spent, 20.0 - 2.74)
            with self.assertRaisesRegex(ladder.LadderError, "cap reached"):
                ladder.SpendGuard(path, 0.913, None).check("g4")
            ladder.SpendGuard(path, 0.913, 17.26).check("g5")
            with self.assertRaisesRegex(ladder.LadderError, "reserve"):
                ladder.SpendGuard(path, 0.913, 17.2601).check("g5")
            with self.assertRaisesRegex(ladder.LadderError, "requires .2.50"):
                ladder.SpendGuard(path, 0.913, 17.51).check("g6")


if __name__ == "__main__":
    unittest.main()
