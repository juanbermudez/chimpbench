from __future__ import annotations

import json
import math
import os
from pathlib import Path
import subprocess
import sys
import unittest

sys.path.insert(0, str(Path(__file__).resolve().parent))

from autoresearch_v12 import build_v12_stage_plan
from d1_rl import (
    DEFAULT_CRITIC_COST_WEIGHTS,
    V12_CRITIC_COST_WEIGHTS,
    _opt_feat,
    compute_critic_advantages,
    compute_v12_bout_cost_rate,
    compute_v12_instant_cost_rate,
)
from env_bridge import Transition


class TestV121Costs(unittest.TestCase):
    def test_matched_typescript_python_costs(self) -> None:
        root = Path(__file__).resolve().parents[2]
        samples = json.loads(subprocess.check_output(
            [os.environ.get("CHIMPBENCH_NODE", "node"), "--import", "tsx",
             "tests/v12-1-costs.test.ts", "--cost-fixtures"],
            cwd=root, timeout=90,
        ))
        self.assertEqual(len(samples), 10_000)
        weights = {"deficit_drive": 1.4, "need_kcal": 0.6, "c_buf": 2.5, "c_bulk": 8.0, "affil_def": 1.8}
        max_error = 0.0
        min_cost = math.inf
        for row in samples:
            bio, bi, expected = row["bio"], row["bi"], row["reference"]
            instant = compute_v12_instant_cost_rate(bio, weights)
            bout, dt = compute_v12_bout_cost_rate(bio, bi, weights)
            self.assertEqual(dt, bi["dtH"])
            max_error = max(max_error, abs(instant - expected), abs(bout - expected))
            min_cost = min(min_cost, instant, bout)
        print(f"10,000 states: max snapshot/bout error={max_error:.3g}, min cost={min_cost:.6g}")
        self.assertLessEqual(max_error, 1e-4)
        self.assertGreaterEqual(min_cost, 0.0)

        bio, bi = samples[0]["bio"], samples[0]["bi"]
        for key in ("cBuf", "cBulk"):
            missing = {k: v for k, v in bio.items() if k != key}
            with self.assertRaisesRegex(KeyError, key):
                compute_v12_instant_cost_rate(missing)
        with self.assertRaisesRegex(KeyError, "cBulkH"):
            compute_v12_bout_cost_rate(bio, {k: v for k, v in bi.items() if k != "cBulkH"})
        with self.assertRaisesRegex(ValueError, "boutIntegral"):
            compute_v12_bout_cost_rate(bio, None)
        with self.assertRaisesRegex(ValueError, "tired"):
            compute_v12_instant_cost_rate(bio, {"tired": 0.15})
        with self.assertRaisesRegex(ValueError, "heat"):
            compute_v12_bout_cost_rate(bio, bi, {"heat": 0.15})

        local_opt = {"kind": "nurse", "action": "nurse", "targetKind": "chimp", "distM": 1.0}
        distant_opt = {**local_opt, "distM": 500.0}
        private_fields = {"matSep": 1.0, "guardSep": 1.0, "motherX": 80, "motherZ": -100}
        perturbed = {**bio, **private_fields}
        self.assertEqual(compute_v12_instant_cost_rate(bio), compute_v12_instant_cost_rate(perturbed))
        self.assertEqual(_opt_feat(bio, local_opt), _opt_feat(perturbed, distant_opt))

        def trajectory(option: dict, extra: dict[str, float]) -> list[Transition]:
            return [
                Transition(i // 4, i // 4, "kind", 7.0 + i % 4, 2, 0, [0.5, 0.5],
                           bio_meta={**row["bio"], "options": [option], "boutIntegral": row["bi"], **extra})
                for i, row in enumerate(samples[:20])
            ]

        original, _ = compute_critic_advantages(trajectory(local_opt, {}), critic_version="v12")
        moved, _ = compute_critic_advantages(trajectory(distant_opt, private_fields), critic_version="v12")
        self.assertEqual(original, moved)

    def test_stage_weights_and_rollout_horizon(self) -> None:
        for smoke in (False, True):
            for core_only in (False, True):
                plan = build_v12_stage_plan(core_only=core_only, smoke=smoke)
                for stage in plan:
                    self.assertNotIn(stage["stage_id"], ("2b", "2c", "2d"))
                    weights = stage["critic_cost_weights"]
                    if weights is None:
                        self.assertEqual(stage["critic_version"], "v11")
                        weights = DEFAULT_CRITIC_COST_WEIGHTS
                    else:
                        self.assertLessEqual(weights.keys(), V12_CRITIC_COST_WEIGHTS.keys())
                    self.assertEqual((weights["sleep"], weights["thermal"]), (2.20, 1.00))
                    if not smoke:
                        self.assertGreaterEqual(stage["horizon_days"], 1.5)
        with self.assertRaisesRegex(ValueError, "tired"):
            compute_critic_advantages([], critic_version="v12", cost_weights={"tired": 0.15})


if __name__ == "__main__":
    unittest.main()
