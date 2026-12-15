import copy
from hashlib import sha256
from itertools import combinations
import json
import math
import os
from pathlib import Path
import random
import shutil
import subprocess
import sys
import tempfile
import unittest

import numpy as np

sys.path.insert(0, str(Path(__file__).resolve().parent))

from autoresearch_v12 import STAGE_SEED_OFFSETS, build_v12_stage_plan
from d1_omni_backend import MockD1OmniBackend
from d1_rl import (
    DECLARED_SEED_OVERLAP, DEV_SEEDS_6, DRIVE_REFUSED_SEEDS, E_BENCH_CALIBRATION,
    FT_CONTEXT_SEEDS, LEGACY_RETIRED_SEEDS_7D, PROBE, RESERVED_SEEDS, SEALED_SEEDS_V11,
    SMOKE_FIXTURE_SEEDS, THREAT_CLEAN_10, THREAT_SEEDS, TRAIN_SEEDS, VAL,
    MemoryAugmentedPolicy, _compute_critic, aggregate_stats, allocate_training_seeds,
    g6_seeds, passes_v12_promotion, passes_v12_viability, save_critic_transitions,
)
from env_bridge import REPO_ROOT, VecEnvBridge, collect_rollout
from ladybug_memory import LadybugMemoryConfig


def dev_result(score: float = -0.50):
    worlds = [
        dict(seed=seed, deaths=0, fallbacks=0, waitingRestShare=0.0, waitingRestTicks=0,
             tier1Score=score, meanReward=0.0, meanDailyKm=2.1, pathStraightness=0.5,
             nightNestShare=0.99, meanEnergyDeficit=0.01, meanWaterDeficit=0.01,
             daytimeShares={"forage": 0.4, "travel": 0.2, "groom": 0.1, "restInclGroom": 0.4})
        for seed in DEV_SEEDS_6
    ]
    graph = {"mode": "context", "max_packet_tokens": 255, "memory_attempted": 100,
             "memory_survived_budget_rate": 0.95}
    return worlds, {**aggregate_stats(worlds), "graph": graph}


class TestFirewall(unittest.TestCase):
    def test_seed_partitions_have_zero_undeclared_overlaps(self):
        node = os.environ.get("CHIMPBENCH_NODE") or shutil.which("node")
        source = """
            import { MODES } from './scripts/e-bench.ts';
            import { RESERVED_SEEDS } from './scripts/e-run.ts';
            import { DRIVE_REFUSED_SEEDS } from './src/drive/world.ts';
            import { DEFAULT_THREAT_SEEDS } from './src/rl/closed-loop-threats.ts';
            console.log(JSON.stringify([[...RESERVED_SEEDS], DRIVE_REFUSED_SEEDS, DEFAULT_THREAT_SEEDS, MODES.confirm.seeds]));
        """
        reserved, refused, threats, calibration = json.loads(subprocess.check_output(
            [node, "--import", "tsx", "--input-type=module", "-e", source], cwd=REPO_ROOT, text=True,
        ))
        self.assertEqual(set(reserved), RESERVED_SEEDS)
        self.assertEqual(set(refused), DRIVE_REFUSED_SEEDS)
        self.assertEqual(threats, THREAT_CLEAN_10)
        self.assertEqual(calibration, E_BENCH_CALIBRATION)
        self.assertEqual(THREAT_SEEDS, [41, 43, 53, 59, 61, 67, 71, 73, 79, 83])
        self.assertIs(THREAT_SEEDS, THREAT_CLEAN_10)
        self.assertEqual(PROBE, list(range(301, 311)))
        self.assertEqual(VAL, list(range(5001, 5011)))
        self.assertEqual(DECLARED_SEED_OVERLAP, [7, 48])
        for seeds, lo, hi in ((TRAIN_SEEDS, 1001, 4999), (SMOKE_FIXTURE_SEEDS, 9001, 9100)):
            self.assertTrue(all(lo <= seed <= hi for seed in seeds))
            self.assertFalse(set(seeds) & (RESERVED_SEEDS | DRIVE_REFUSED_SEEDS))
            self.assertEqual(len(seeds), len(set(seeds)))

        replication = set()
        for i in range(100):
            reveal = f"replication-test-{i}".encode()
            commitment = sha256(reveal).hexdigest()
            seeds = g6_seeds(commitment, reveal)
            self.assertEqual(len(set(seeds)), 10)
            self.assertEqual(seeds, g6_seeds(commitment, reveal))
            self.assertTrue(all(seed >= 10001 for seed in seeds))
            self.assertFalse(set(seeds) & (RESERVED_SEEDS | DRIVE_REFUSED_SEEDS))
            replication.update(seeds)
        with self.assertRaisesRegex(ValueError, "commitment"):
            g6_seeds("0" * 64, b"mismatch")

        partitions = dict(smoke=SMOKE_FIXTURE_SEEDS, train=TRAIN_SEEDS, dev6=DEV_SEEDS_6,
                          threat=THREAT_CLEAN_10, probe=PROBE, val=VAL, sealed=SEALED_SEEDS_V11,
                          g6=replication, calibration=E_BENCH_CALIBRATION,
                          retired=LEGACY_RETIRED_SEEDS_7D, ft_contexts=FT_CONTEXT_SEEDS - RESERVED_SEEDS)
        overlaps = {(a, b): set(partitions[a]) & set(partitions[b]) for a, b in combinations(partitions, 2)}
        self.assertEqual({pair: seeds for pair, seeds in overlaps.items() if seeds},
                         {("dev6", "calibration"): {7, 48}})
        for core_only in (True, False):
            all_train = []
            for stage in build_v12_stage_plan(core_only=core_only):
                offset = STAGE_SEED_OFFSETS[stage["stage_id"]]
                schedule = allocate_training_seeds(offset, stage["iters"], stage["worlds_per_iter"])
                all_train.extend(seed for row in schedule for seed in row)
            self.assertEqual(len(all_train), len(set(all_train)))
        smoke_plan = build_v12_stage_plan(smoke=True)
        smoke_train = [
            seed for i, stage in enumerate(smoke_plan)
            for row in allocate_training_seeds(5 * i, stage["iters"], stage["worlds_per_iter"], smoke=True)
            for seed in row
        ]
        self.assertEqual(len(smoke_train), len(set(smoke_train)))
        self.assertFalse(set(smoke_train) & set(SMOKE_FIXTURE_SEEDS[:6]))
        print("seed audit: 0 undeclared overlaps", flush=True)

    def test_tier_b_rejects_incomplete_nonfinite_and_nonzero_raw_waits(self):
        worlds, good = dev_result()
        self.assertTrue(passes_v12_viability(good)[0])
        for key in ("deaths", "fallbacks", "waiting_rest_share", "tier1_score", "day_groom", "mean_daily_km",
                    "night_nest_share", "energy_deficit", "water_deficit"):
            for invalid in (None, math.nan, math.inf, -math.inf):
                with self.subTest(key=key, invalid=invalid):
                    replaced = {**good, key: invalid}
                    if invalid is None:
                        del replaced[key]
                    self.assertFalse(passes_v12_viability(replaced)[0])
        for key in ("mode", "max_packet_tokens", "memory_attempted", "memory_survived_budget_rate"):
            for invalid in (None, math.nan, math.inf, -math.inf):
                graph = {**good["graph"], key: invalid}
                if invalid is None:
                    del graph[key]
                self.assertFalse(passes_v12_viability({**good, "graph": graph})[0])
        for ticks in (None, -1, 1, math.nan, math.inf, True, "0"):
            raw = copy.deepcopy(worlds)
            raw[1]["waitingRestTicks"] = ticks
            if ticks is None:
                del raw[1]["waitingRestTicks"]
            candidate = {**aggregate_stats(raw), "graph": good["graph"]}
            self.assertEqual(candidate["waiting_rest_share"], 0.0)
            self.assertFalse(passes_v12_viability(candidate)[0])
        self.assertFalse(passes_v12_viability(good, require_init_corr=True)[0])
        self.assertFalse(passes_v12_viability(good, max_abs_init_corr=math.nan)[0])
        self.assertTrue(passes_v12_viability(good, max_abs_init_corr=0.05)[0])
        self.assertFalse(passes_v12_viability(good, max_abs_init_corr=0.05000001)[0])

    def test_one_hundred_tier_c_substitutions_flip_zero_promotions(self):
        _, incumbent = dev_result(-0.50)
        _, viable = dev_result(-0.48)
        unviable = {**viable, "waiting_rest_ticks_by_world": [0, 0, 0, 0, 0, 1]}
        mixed = {**viable, "per_seed_tier1": [-0.40, -0.40, -0.40, -0.40, -0.51, -0.51]}
        bad_pairs = {**viable, "seeds": list(reversed(DEV_SEEDS_6))}
        approaches = (viable, unviable, mixed, bad_pairs)
        expected = [passes_v12_promotion(x, incumbent, 0.01)[0] for x in approaches]
        self.assertEqual(expected, [True, False, False, False])
        rng = random.Random(20261215)
        flips = 0
        for i in range(100):
            j = i % len(approaches)
            tier_c = {name: rng.uniform(-1e9, 1e9) for name in (
                "tier1_score", "threat_score", "snake_model", "party_size", "max_packet_tokens", "waitingRestTicks",
            )}
            substituted = {**approaches[j], "telemetry": tier_c, "threats": tier_c}
            substituted_incumbent = {**incumbent, "telemetry": {**tier_c, "deaths": rng.randrange(100)}}
            flips += passes_v12_promotion(substituted, substituted_incumbent, 0.01)[0] != expected[j]
        self.assertEqual(flips, 0)
        print(f"promotion firewall: {flips} flips / 100 Tier-C substitutions", flush=True)


class TestNestedCritic(unittest.TestCase):
    def test_requires_five_worlds(self):
        with self.assertRaisesRegex(ValueError, ">= 5 distinct worlds"):
            _compute_critic([], nested=True)

    def test_world_outcome_perturbation_and_initial_correlation(self):
        seeds, = allocate_training_seeds(0, 1, 5)
        config = dict(seeds=seeds, burnInDays=0, horizonDays=1.5, minAge=0, includeTensor=False,
                      includePacket=True, includeBioMeta=True, phaseMenu=False, flatMenu=False,
                      maxBatchSize=256, batchWindowTicks=0, v12Disambiguate=True, baseMaxTokens=216)
        policy = MemoryAugmentedPolicy(MockD1OmniBackend(), LadybugMemoryConfig(mode="context"),
                                       temperature=0.85, seed=42)
        try:
            with VecEnvBridge(config) as bridge:
                rollout = collect_rollout(bridge, policy)
        finally:
            policy.close()
        rows = [row for row in rollout.transitions if row.packet is not None and row.num_options >= 2]
        adv, menus, stats = _compute_critic(rows, nested=True, critic_version="v12")
        self.assertEqual((stats["group_folds"], stats["horizon_h"], stats["tau_h"]), (5, 6.0, 3.0))
        _, all_menus, _ = _compute_critic(rows, nested=True, critic_version="v12", min_q_r2=-math.inf)

        with tempfile.TemporaryDirectory() as tmp:
            path = Path(tmp) / "critic.npz"
            save_critic_transitions(path, rows, seeds, "v12", None)
            with np.load(path, allow_pickle=False) as saved:
                np.testing.assert_array_equal(saved["seeds"], seeds)
                np.testing.assert_array_equal(saved["world_idx"], [row.world_idx for row in rows])
                self.assertEqual(json.loads(saved["bio_meta"][0]), rows[0].bio_meta)
                self.assertEqual((saved["horizon_h"].item(), saved["tau_h"].item()), (6.0, 3.0))

        held = [i for i, row in enumerate(rows) if row.world_idx == 0]
        perturbed_bouts = 0
        for i in held:
            for bout in (rows[i].bio_meta.get("boutIntegral"), rows[i].terminal_bout_integral):
                if bout and bout["dtH"] > 0:
                    bout["stressH"] = bout["dtH"] * 5
                    perturbed_bouts += 1
        self.assertGreater(perturbed_bouts, 0)
        shifted_adv, shifted_menus, _ = _compute_critic(rows, nested=True, critic_version="v12")
        _, shifted_all, _ = _compute_critic(rows, nested=True, critic_version="v12", min_q_r2=-math.inf)
        self.assertTrue(any(abs(adv[i] - shifted_adv[i]) > 1e-8 for i in held))
        self.assertEqual([menus[i] is None for i in held], [shifted_menus[i] is None for i in held])
        predicted = [i for i in held if all_menus[i] is not None]
        self.assertGreater(len(predicted), 0)
        self.assertTrue(all(shifted_all[i] is not None for i in predicted))
        max_delta = max(abs(a - b) for i in predicted for a, b in zip(all_menus[i], shifted_all[i]))
        print(f"critic: {len(rows)} transitions, {perturbed_bouts} perturbed bouts, "
              f"max |delta Q|={max_delta:.12g}, |init_corr|={abs(stats['init_corr']):.12g}", flush=True)
        self.assertLess(max_delta, 1e-8)
        self.assertLessEqual(abs(stats["init_corr"]), 0.05)
