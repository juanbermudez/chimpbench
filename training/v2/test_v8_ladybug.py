"""
Unit & end-to-end tests for LadybugDB per-chimp world model & d1-Omni RL loop
(updated to ChimpBench v11 entity-relational contract: no PolicyRule buckets,
no zero-shot hardcoded score_threat overrides, loopGate fruit credit fixed).
"""
from __future__ import annotations

from pathlib import Path
import sys
import tempfile
import unittest

sys.path.insert(0, str(Path(__file__).resolve().parent))

from d1_omni_backend import MockD1OmniBackend
from d1_rl import run_closed_loop_threats, run_rl_training
from ladybug_memory import LadybugMemoryConfig, LadybugWorldModel


class TestV8LadybugAndD1RL(unittest.TestCase):
    def test_ladybug_biological_signals_and_sleep_consolidation(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            db_file = str(Path(tmp) / "chimp_world.lbdb")
            cfg = LadybugMemoryConfig(mode="fusion", db_path=db_file, sym_lambda=0.5, salience_threshold=0.1)
            wm = LadybugWorldModel(cfg)
            try:
                bio_hungry = {
                    "phase": "day",
                    "hour": 9.0,
                    "x": 100.0,
                    "z": 100.0,
                    "zoneKey": "sec:0,0",
                    "partySize": 3,
                    "partyAdultMales": 1,
                    "energyDeficit": 0.45,
                    "waterDeficit": 0.05,
                    "sleepDebt": 0.1,
                    "injury": 0.0,
                    "loneliness": 0.2,
                    "vigilanceDebt": 0.2,
                    "dominanceTerm": 0.0,
                    "stimuli": [],
                    "options": [
                        {"idx": 0, "kind": "go_to_food", "action": "travel", "targetId": 10042, "targetKind": "tree", "targetName": "Ficus mucuso#10042", "species": "Ficus mucuso", "distM": 45},
                        {"idx": 1, "kind": "go_to_food", "action": "travel", "targetId": 10099, "targetKind": "tree", "targetName": "Mimusops bagshawei#10099", "species": "Mimusops bagshawei", "distM": 50},
                        {"idx": 2, "kind": "rest", "action": "rest", "targetId": -1, "targetKind": "self", "targetName": "", "distM": 0},
                    ],
                }

                # Chimp 1 walks to tree 10042 (burns transit energy), arrives, then eats (+0.35 dDrive, +0.20 dEnergy)
                wm.record_choice(1, 9.0, bio_hungry, 0)
                wm.observe_outcome(1, 9.2, {**bio_hungry, "ended": "arrived", "bioDelta": {"dDrive": -0.05, "dEnergy": -0.02, "dWater": 0.0, "dInjury": 0.0, "dStress": 0.0, "dVigilance": 0.0, "dDominance": 0.0}})
                eat_bio = {**bio_hungry, "options": [{"idx": 0, "kind": "eat_here", "action": "forage", "targetId": 10042, "targetKind": "tree", "targetName": "Ficus mucuso#10042", "species": "Ficus mucuso", "distM": 0}]}
                wm.record_choice(1, 9.2, eat_bio, 0)
                wm.observe_outcome(1, 9.5, {**bio_hungry, "bioDelta": {"dDrive": 0.35, "dEnergy": 0.20, "dWater": 0.0, "dInjury": 0.0, "dStress": 0.0, "dVigilance": 0.0, "dDominance": 0.0}})
                # Chimp 1 visits tree 10042 a second time and eats again
                wm.record_choice(1, 10.0, eat_bio, 0)
                wm.observe_outcome(1, 10.5, {**bio_hungry, "bioDelta": {"dDrive": 0.28, "dEnergy": 0.18, "dWater": 0.0, "dInjury": 0.0, "dStress": 0.0, "dVigilance": 0.0, "dDominance": 0.0}})
                # Chimp 1 visits tree 10099 and finds it EMPTY!
                wm.record_choice(1, 11.0, bio_hungry, 1)
                wm.observe_outcome(1, 11.5, {**bio_hungry, "ended": "crop-finished", "bioDelta": {"dDrive": -0.18, "dEnergy": -0.04, "dWater": 0.0, "dInjury": 0.0, "dStress": -0.02, "dVigilance": 0.0, "dDominance": 0.0}})

                # Trigger overnight sleep consolidation via Cypher
                updated = wm.consolidate_sleep(1, 22.0)
                self.assertGreaterEqual(updated, 1)

                pkt = {
                    "version": "chimp-v2",
                    "state": {"me": "Mbelo, adult M", "body": "res -45%"},
                    "questions": {
                        "action": {
                            "type": "choice",
                            "instructions": "Choose the chimpanzee activity next.",
                            "criteria": {"c0": "go to fig#10042", "c1": "go to fig#10099", "c2": "rest"},
                        }
                    },
                }
                aug, psi = wm.augment_packet_and_prior(1, 12.0, pkt, bio_hungry)
                self.assertIn("+2m", aug["questions"]["action"]["criteria"]["c0"])
                self.assertIn("EMPTY", aug["questions"]["action"]["criteria"]["c1"])
                self.assertIn("graph_mem", aug["state"])
                self.assertGreater(psi[0], psi[1])

                fused = wm.fuse_probabilities([0.34, 0.33, 0.33], psi)
                self.assertAlmostEqual(sum(fused), 1.0, places=5)
                self.assertGreater(fused[0], fused[1])

                # Individual isolation: chimp 2 has NOT visited those trees and must get zero contamination
                aug2, psi2 = wm.augment_packet_and_prior(2, 12.0, pkt, bio_hungry)
                self.assertEqual(psi2, [0.0, 0.0, 0.0])
                self.assertNotIn("graph_mem", aug2["state"])

                s = wm.summary()
                self.assertGreaterEqual(s["places"], 2)
                self.assertGreaterEqual(s["species"], 2)
                self.assertGreaterEqual(s["episodes"], 3)
            finally:
                wm.close()

            # Verify disk persistence (.lbdb reload preserves learned memories)
            wm_reloaded = LadybugWorldModel(cfg)
            try:
                s2 = wm_reloaded.summary()
                self.assertGreaterEqual(s2["places"], 2)
                self.assertGreaterEqual(s2["species"], 2)
                self.assertGreaterEqual(s2["episodes"], 3)
            finally:
                wm_reloaded.close()

    def test_end_to_end_v8_closed_loop_with_live_node_workers(self) -> None:
        backend = MockD1OmniBackend()
        mem_cfg = LadybugMemoryConfig(mode="fusion", sym_lambda=0.35, use_neural_salience=True)
        with tempfile.TemporaryDirectory() as tmp:
            out_dir = Path(tmp) / "v8-smoke"
            summary = run_rl_training(
                backend=backend,
                mem_cfg=mem_cfg,
                out_dir=out_dir,
                iters=2,
                worlds_per_iter=1,
                burn_in_days=0.0,
                horizon_days=0.1,
                dev_every=2,
                dev_horizon_days=0.08,
                batch_window_ticks=0,
                max_train_samples=0,
            )
            self.assertEqual(summary["iters"], 2)
            self.assertIsNotNone(summary["final_dev"])
            self.assertGreater(summary["final_dev"]["decisions"], 0)
            self.assertEqual(summary["final_dev"]["fallbacks"], 0)
            self.assertGreater(summary["final_dev"]["graph"]["episodes"], 0)
            self.assertTrue((out_dir / "latest_adapter").exists())

            # Verify live 15-min closed-loop threats work with Ladybug bioMeta enabled and 0 fallbacks
            threats = run_closed_loop_threats(backend, mem_cfg, seeds=[48], temperature=0.4)
            self.assertIn("by_kind", threats)
            self.assertIn("snake_model", threats["by_kind"])
            self.assertEqual(threats["fallbacks"], 0)
            self.assertIn("graph", threats)

    def test_zero_shot_threat_freedom_and_champion_anchor(self) -> None:
        cfg = LadybugMemoryConfig(mode="fusion", sym_lambda=0.9)
        wm = LadybugWorldModel(cfg)
        try:
            # Unseen acute viper threat (0 episodes): memory MUST NOT inject hardcoded zero-shot logit override!
            viper_bio = {
                "phase": "day", "zoneKey": "sec:0,0", "x": 0.0, "z": 0.0,
                "partySize": 3, "partyAdultMales": 1,
                "stimuli": ["Gaboon viper coiled 4m ahead"],
                "options": [
                    {"idx": 0, "kind": "eat_here", "targetKind": "self", "targetId": -1, "targetName": ""},
                    {"idx": 1, "kind": "escape", "action": "flee", "targetKind": "zone", "targetId": 0, "targetName": "flee:snake"},
                ],
            }
            vpkt = {"state": {"me": "ChimpA"}, "questions": {"action": {"type": "choice", "criteria": {"c0": "Eat here", "c1": "Back away from the snake"}}}}
            self.assertTrue(wm.is_threat_active(1, 11.0, viper_bio))
            _, vpsi = wm.augment_packet_and_prior(1, 11.0, vpkt, viper_bio)
            self.assertEqual(vpsi, [0.0, 0.0], "Zero prior episodes -> zero-shot logit shift must be 0.0")
            fused_viper = wm.fuse_probabilities([0.5, 0.5], vpsi, threat_active=True)
            self.assertEqual(fused_viper, [0.5, 0.5])
        finally:
            wm.close()

        # Champion-anchored ref_weights check on MockD1OmniBackend
        b = MockD1OmniBackend()
        b._bias["Groom"] = 0.8
        snap = b.clone_adapter_state()
        b._bias["Groom"] = -0.5
        with b.ref_weights(snap):
            self.assertAlmostEqual(b._bias["Groom"], 0.8)
        self.assertAlmostEqual(b._bias["Groom"], -0.5)


if __name__ == "__main__":
    unittest.main()
