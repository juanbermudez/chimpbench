"""
Comprehensive verification test suite for the ChimpBench v11 reconciled framework
(Phase 1 Subtract -> Phase 2 Fix -> Phase 3 Build).

Tests every falsifiable check from critique-joint-r2.md:
  1. Zero duplicate ODE states in BioPlasticityLayer + continuous affiliation recovery + score-blind near-miss delta_aversive.
  2. Zero-shot unseen threat invariant: 0.0 logit shift with 0 episodes (hardcoded score_threat & PolicyRule buckets deleted).
  3. Fixed _open_trip x loopGate() meal credit (ended=='full' / endedAction=='forage' / dEnergy>0.01 -> eat_fruit episodes > 0),
     strict t_kind=='tree' & t_id==tr_id manual closure (no ground-herb misattribution), and 0 fight-zone "danger" poisoning.
  4. Species phenology generalization (Species + BELONGS_TO), Euclidean spatial distance weighting,
     non-erasing SHY strictly on aversive w_nogo (>=60% after 30 nights) while foraging w_go decays cleanly (<0.05),
     endocannabinoid safe-reexposure extinction (w_ext), and observable SME over REL_LINK (rival ally D vs neutral E).
  5. Strict post-injection <= 256 conservative token budget (0/N overflow).
  6. Semi-MDP Continuous-Time Critic: grouped CV by (world_idx, chimp_id), demographic covariate de-biasing (lactating vs male ~0),
     per-tick boutIntegral sleep vs nocturnal wandering, and undiluted terminal death_pen.
  7. Off-policy-safe unfused tempered n_probs in tr.probs, 0% data discard (max_train_samples=0), tightened 0.002 rollback deadband,
     disjoint evaluation seeds (SEALED_SEEDS_V11 n=10), and minAge=0 / flatMenu=False / 0 fallbacks / 0.00% waiting-rest live rollout.
  8. Batched d1-Omni-2B _forward_2b_logits_batch (micro_batch_size >= 8): exact numerical & gradient parity with single-item forward
     and >= 8x reduction in _slot_logits calls.
"""
from __future__ import annotations

from dataclasses import fields
import json
import math
from pathlib import Path
import sys
import tempfile
import types
import unittest

import numpy as np
import torch
import torch.nn as nn

sys.path.insert(0, str(Path(__file__).resolve().parent))

import bio_memory
from bio_memory import BioPlasticityConfig, BioPlasticityLayer, ChimpBioState, FORBIDDEN_DUPLICATE_SIM_STATES
from d1_omni_backend import D1OmniBackend, LoRALinear, MockD1OmniBackend
import d1_rl
from d1_rl import (
    DEV_SEEDS,
    DEV_SEEDS_6,
    LEGACY_RETIRED_SEEDS_7D,
    MemoryAugmentedPolicy,
    SEALED_SEEDS_V11,
    THREAT_SEEDS,
    compute_critic_advantages,
    compute_option_q_values,
    run_closed_loop_threats,
    run_dev_eval,
    run_rl_training,
    temper_probs,
)
from endor_rl import compute_bout_advantages, mpo_soft_target
from env_bridge import Transition
import ladybug_memory
from ladybug_memory import (
    LadybugMemoryConfig,
    LadybugWorldModel,
    PACKET_V2_MAX_TOKENS,
    enforce_packet_token_budget,
    estimate_packet_tokens,
)
from test_2b_gpu_parity import run_2b_gpu_parity


def _make_dense_packet(n_opts: int = 8) -> dict:
    return {
        "version": "chimp-v2",
        "state": {
            "me": "Mbelo, adult male, r2/14, calm",
            "body": "res +1%, gut 45%, hind 35%, wat -0.4%, slp 28%, awk 9.4h, clk 0.5+, lonely 42%, str 24%",
            "now": "day 10:15, clear, 25C, party 5(2M), fruit near",
            "doing": "finished walking to the Ficus mucuso",
            "why": "my act ended",
            "events": ["Heard a distant pant-hoot from the north, 240 m away"],
            "near": [
                "Tavuni(ally,M,alpha,8m,forage)",
                "Nkeru(community,F,r3,14m,groom)",
                "Koruza(rival,M,r4,22m,travel)",
                "Sanaki(ally,F,r5,28m,rest)",
            ],
            "mem": ["Groomed with Tavuni 20 min ago"],
        },
        "questions": {
            "action": {
                "type": "choice",
                "instructions": "Choose the target for this activity.",
                "criteria": {
                    f"c{i}": f"Go to the Ficus mucuso, {120 + i * 95} m east ({420 - i * 25}kcal/h, {78 - i * 4}%r, 1400kcal)"
                    for i in range(n_opts)
                },
            }
        },
    }


class TestV11Framework(unittest.TestCase):
    # ------------------------------------------------------------------ 1. Lean 4-state BioPlasticityLayer
    def test_zero_duplicate_ode_states_and_bio_plasticity_dynamics(self) -> None:
        state_field_names = {f.name for f in fields(ChimpBioState)}
        overlap = state_field_names & FORBIDDEN_DUPLICATE_SIM_STATES
        self.assertEqual(overlap, set(), f"Found duplicate sim ODE state(s): {overlap}")

        layer = BioPlasticityLayer(BioPlasticityConfig(enabled=True))
        # Calm baseline -> PFC > Amygdala
        calm_bio = {
            "stage": "adult", "stress": 0.15, "acute": 0.05, "affiliation": 0.55,
            "sleepPressure": 0.20, "energyDeficit": 0.02, "injury": 0.0,
            "bioDelta": {"dDrive": 0.05, "dtH": 1.0},
        }
        s0 = layer.update(1, 10.0, calm_bio, live_threat_active=False)
        self.assertGreater(s0.pfc_weight, s0.amyg_weight)

        # Score-blind near-miss threat with dDrive == 0 and dInjury == 0 -> delta_aversive > 0.45 and Amygdala > PFC
        viper_bio = {
            "stage": "adult", "stress": 0.65, "acute": 0.85, "affiliation": 0.10,
            "sleepPressure": 0.25, "energyDeficit": 0.02, "injury": 0.0,
            "bioDelta": {"dDrive": 0.0, "dtH": 0.25},
        }
        s_thr = layer.update(1, 10.25, viper_bio, live_threat_active=True)
        self.assertGreater(s_thr.delta_aversive, 0.45)
        self.assertGreater(s_thr.amyg_weight, s_thr.pfc_weight)

        # Build chronic allostatic load over several high-stress days, then verify continuous affiliation speeds recovery
        for h in range(1, 96):
            layer.update(10, float(h), {"stage": "adult", "stress": 0.85, "acute": 0.3, "affiliation": 0.0, "energyDeficit": 0.35, "injury": 0.2, "bioDelta": {"dDrive": -0.1, "dtH": 1.0}})
            layer.update(11, float(h), {"stage": "adult", "stress": 0.85, "acute": 0.3, "affiliation": 0.0, "energyDeficit": 0.35, "injury": 0.2, "bioDelta": {"dDrive": -0.1, "dtH": 1.0}})
        al_peak = layer.get(10).allostatic_load
        self.assertGreater(al_peak, 0.40)
        # Recover with high continuous social affiliation (chimp 10) vs isolated (chimp 11)
        for h in range(96, 144):
            layer.update(10, float(h), {"stage": "adult", "stress": 0.15, "acute": 0.05, "affiliation": 0.85, "energyDeficit": 0.0, "injury": 0.0, "bioDelta": {"dDrive": 0.05, "dtH": 1.0}})
            layer.update(11, float(h), {"stage": "adult", "stress": 0.15, "acute": 0.05, "affiliation": 0.0, "energyDeficit": 0.0, "injury": 0.0, "bioDelta": {"dDrive": 0.05, "dtH": 1.0}})
        self.assertLess(layer.get(10).allostatic_load, layer.get(11).allostatic_load)

        # Safe re-exposure elevates endocannabinoid_ext
        ecb_before = layer.get(1).endocannabinoid_ext
        s_safe = layer.update(1, 12.0, calm_bio, live_threat_active=False, safe_reexposure=True)
        self.assertGreater(s_safe.endocannabinoid_ext, ecb_before)

    # ------------------------------------------------------------------ 2. Zero-shot unseen threat invariant (Phase 1.2)
    def test_zero_shot_unseen_threat_yields_zero_logit_shift(self) -> None:
        self.assertFalse(hasattr(ladybug_memory, "context_key_of"), "context_key_of must be deleted")
        cfg = LadybugMemoryConfig(mode="fusion", sym_lambda=1.0)
        wm = LadybugWorldModel(cfg)
        try:
            # Verify PolicyRule table does not exist in Ladybug schema
            with self.assertRaises(Exception):
                wm.conn.execute("MATCH (r:PolicyRule) RETURN COUNT(r)")

            for stimuli, opts in [
                (
                    ["A snake lies still 4 m north; 2 group members nearby have not seen it"],
                    [
                        {"idx": 0, "kind": "eat_here", "action": "forage", "targetId": -1, "targetKind": "self", "targetName": ""},
                        {"idx": 1, "kind": "escape", "action": "flee", "targetId": 0, "targetKind": "zone", "targetName": "flee:snake"},
                        {"idx": 2, "kind": "escape", "action": "alarm", "targetId": 0, "targetKind": "zone", "targetName": "alarm"},
                    ],
                ),
                (
                    ["A stranger male pant-hooted from the east, about 80 m away"],
                    [
                        {"idx": 0, "kind": "avoid_strangers", "action": "flee", "targetId": 0, "targetKind": "zone", "targetName": "flee:calls"},
                        {"idx": 1, "kind": "confront_strangers", "action": "patrol", "targetId": 0, "targetKind": "zone", "targetName": "patrol:approach"},
                        {"idx": 2, "kind": "rest", "action": "rest", "targetId": -1, "targetKind": "self", "targetName": ""},
                    ],
                ),
            ]:
                bio = {
                    "phase": "day", "hour": 10.0, "x": 10.0, "z": 20.0, "zoneKey": "sec:0,0",
                    "partySize": 5, "partyAdultMales": 3, "strangersHeard": 1 if "stranger" in stimuli[0] else 0,
                    "stimuli": stimuli, "options": opts,
                }
                pkt = {
                    "version": "chimp-v2",
                    "state": {"me": "ChimpA", "events": stimuli},
                    "questions": {"action": {"type": "choice", "instructions": "Pick.", "criteria": {f"c{i}": o["action"] for i, o in enumerate(opts)}}},
                }
                wm.observe_outcome(1, 10.0, bio)
                _, psi = wm.augment_packet_and_prior(1, 10.0, pkt, bio)
                self.assertEqual(psi, [0.0, 0.0, 0.0], f"Unseen threat must produce 0.0 logit shift, got {psi}")
                base_p = [0.25, 0.50, 0.25]
                fused = wm.fuse_probabilities(base_p, psi, threat_active=True)
                self.assertEqual(fused, base_p)
        finally:
            wm.close()

    # ------------------------------------------------------------------ 3. loopGate meal credit & zero fight-zone danger poisoning (Phase 2.4)
    def test_loopgate_fruit_credit_and_zero_fight_zone_danger_poisoning(self) -> None:
        cfg = LadybugMemoryConfig(mode="fusion", sym_lambda=0.6, salience_threshold=0.1)
        wm = LadybugWorldModel(cfg)
        try:
            tree_opt = {
                "idx": 0, "kind": "go_to_food", "action": "travel", "targetId": 10042,
                "targetKind": "tree", "targetName": "Ficus mucuso#10042",
                "species": "Ficus mucuso", "targetX": 250.0, "targetZ": 100.0, "distM": 150.0,
            }
            bio_start = {
                "phase": "day", "hour": 9.0, "x": 100.0, "z": 100.0, "zoneKey": "sec:0,0",
                "energyDeficit": 0.35, "waterDeficit": 0.05, "stimuli": [], "options": [tree_opt],
            }
            # Scenario A: kernelGate=1 auto-foraged to ended="full" (previously SWALLOWED!)
            wm.record_choice(1, 9.0, bio_start, 0)
            wm.observe_outcome(1, 9.6, {
                **bio_start, "x": 250.0, "z": 100.0, "ended": "full", "endedAction": "forage",
                "bioDelta": {"dDrive": 0.32, "dEnergy": 0.18, "dWater": 0.04, "dSleep": 0.0, "dInjury": 0.0, "dStress": 0.02, "dVigilance": 0.0, "dDominance": 0.0, "dtH": 0.6},
            })
            pc = wm._places.get("1:tree:10042")
            self.assertIsNotNone(pc)
            self.assertEqual(pc.meal_hits, 1, "loopGate ended=='full' must credit tree meal_hits")
            self.assertGreater(pc.w_go, 0.0)
            self.assertEqual(wm.eat_fruit_episodes, 1, "eat_fruit episode must be logged")
            # Species phenology node & BELONGS_TO edge created
            self.assertIn("1:species:Ficus mucuso", wm._species)
            self.assertEqual(wm.summary()["belongs_to_edges"], 1)

            # Scenario B: Manual _open_trip MUST NOT misattribute subsequent ground-herb meal (t_kind=='self') to prior tree!
            tree2_opt = {
                "idx": 0, "kind": "go_to_food", "action": "travel", "targetId": 10077,
                "targetKind": "tree", "targetName": "Mimusops bagshawei#10077",
                "species": "Mimusops bagshawei", "targetX": 400.0, "targetZ": 100.0, "distM": 150.0,
            }
            wm.record_choice(1, 10.0, {**bio_start, "options": [tree2_opt]}, 0)
            wm.observe_outcome(1, 10.2, {
                **bio_start, "ended": "arrived", "endedAction": "travel",
                "bioDelta": {"dDrive": -0.04, "dEnergy": -0.02, "dWater": 0.0, "dInjury": 0.0, "dStress": 0.0, "dVigilance": 0.0, "dDominance": 0.0, "dtH": 0.2},
            })
            self.assertIn(1, wm._open_trip)
            herb_opt = {"idx": 0, "kind": "eat_here", "action": "forage", "targetId": -1, "targetKind": "self", "targetName": ""}
            wm.record_choice(1, 10.2, {**bio_start, "options": [herb_opt]}, 0)
            wm.observe_outcome(1, 10.5, {
                **bio_start, "ended": "full", "endedAction": "forage",
                "bioDelta": {"dDrive": 0.15, "dEnergy": 0.08, "dWater": 0.0, "dInjury": 0.0, "dStress": 0.0, "dVigilance": 0.0, "dDominance": 0.0, "dtH": 0.3},
            })
            self.assertNotIn("1:tree:10077", wm._places, "Ground herb meal must NOT credit unrelated open tree trip")

            # Scenario C: Intraspecific injury during rest MUST NOT poison core zone as "danger"
            rest_opt = {"idx": 0, "kind": "rest", "action": "rest", "targetId": -1, "targetKind": "self", "targetName": ""}
            wm.record_choice(1, 11.0, {**bio_start, "options": [rest_opt]}, 0)
            wm.observe_outcome(1, 11.2, {
                **bio_start, "stimuli": [],
                "bioDelta": {"dDrive": -0.60, "dEnergy": 0.0, "dWater": 0.0, "dInjury": -0.25, "dStress": -0.20, "dVigilance": 0.0, "dDominance": 0.0, "dtH": 0.2},
            })
            self.assertEqual(wm.summary()["danger_zones"], 0, "Intraspecific injury must create 0 'danger' core zones")
        finally:
            wm.close()

    # ------------------------------------------------------------------ 4. Species phenology, Euclidean distance, selective SHY & observable SME
    def test_species_phenology_euclidean_selective_shy_and_sme(self) -> None:
        cfg = LadybugMemoryConfig(mode="fusion", sym_lambda=0.8, salience_threshold=0.05)
        wm = LadybugWorldModel(cfg)
        try:
            # Feed at Ficus mucuso #10042 at (100, 0)
            t1 = {"idx": 0, "kind": "go_to_food", "action": "travel", "targetId": 10042, "targetKind": "tree", "targetName": "Ficus mucuso#10042", "species": "Ficus mucuso", "targetX": 100.0, "targetZ": 0.0, "distM": 100.0}
            wm.record_choice(1, 8.0, {"phase": "day", "zoneKey": "sec:0,0", "x": 0.0, "z": 0.0, "options": [t1]}, 0)
            wm.observe_outcome(1, 8.5, {
                "phase": "day", "zoneKey": "sec:0,0", "x": 100.0, "z": 0.0, "ended": "full", "endedAction": "forage", "stimuli": [],
                "bioDelta": {"dDrive": 0.40, "dEnergy": 0.25, "dWater": 0.05, "dSleep": 0.0, "dInjury": 0.0, "dStress": 0.0, "dVigilance": 0.0, "dDominance": 0.0, "dtH": 0.5},
            })

            # Unvisited conspecific Ficus mucuso #10088 vs unvisited unrelated Mimusops #10099
            unvisited_ficus = {"idx": 0, "kind": "go_to_food", "action": "travel", "targetId": 10088, "targetKind": "tree", "targetName": "Ficus mucuso#10088", "species": "Ficus mucuso", "targetX": 200.0, "targetZ": 0.0, "distM": 100.0}
            unvisited_mimus = {"idx": 1, "kind": "go_to_food", "action": "travel", "targetId": 10099, "targetKind": "tree", "targetName": "Mimusops bagshawei#10099", "species": "Mimusops bagshawei", "targetX": 200.0, "targetZ": 0.0, "distM": 100.0}
            pkt_sp = {"version": "chimp-v2", "state": {"me": "A"}, "questions": {"action": {"type": "choice", "instructions": "Pick.", "criteria": {"c0": "Go to Ficus", "c1": "Go to Mimusops"}}}}
            aug_sp, psi_sp = wm.augment_packet_and_prior(1, 10.0, pkt_sp, {"phase": "day", "x": 100.0, "z": 0.0, "zoneKey": "sec:0,0", "stimuli": [], "options": [unvisited_ficus, unvisited_mimus]})
            self.assertGreater(psi_sp[0], 0.0, "Conspecific unvisited Ficus gets positive Species phenology prior")
            self.assertEqual(psi_sp[1], 0.0, "Unrelated unvisited species gets 0.0 prior")
            self.assertIn("sp:", aug_sp["questions"]["action"]["criteria"]["c0"])

            # Euclidean spatial distance: closer equally-reliable tree beats farther tree
            t_far = {"idx": 0, "kind": "go_to_food", "action": "travel", "targetId": 10043, "targetKind": "tree", "targetName": "Ficus mucuso#10043", "species": "Ficus mucuso", "targetX": 900.0, "targetZ": 0.0, "distM": 800.0}
            wm.record_choice(1, 11.0, {"phase": "day", "zoneKey": "sec:0,0", "x": 100.0, "z": 0.0, "options": [t_far]}, 0)
            wm.observe_outcome(1, 11.5, {
                "phase": "day", "zoneKey": "sec:4,0", "x": 900.0, "z": 0.0, "ended": "full", "endedAction": "forage", "stimuli": [],
                "bioDelta": {"dDrive": 0.40, "dEnergy": 0.25, "dWater": 0.05, "dSleep": 0.0, "dInjury": 0.0, "dStress": 0.0, "dVigilance": 0.0, "dDominance": 0.0, "dtH": 0.5},
            })
            # From (100, 0): tree #10042 is 0m away while tree #10043 is 800m away (same meal_hits=1)
            opt_near = {**t1, "idx": 0, "distM": 0.0}
            opt_far = {**t_far, "idx": 1, "distM": 0.0}  # force Euclidean (x, z) computation from Place cache!
            _, psi_dist = wm.augment_packet_and_prior(1, 12.0, pkt_sp, {"phase": "day", "x": 100.0, "z": 0.0, "zoneKey": "sec:0,0", "stimuli": [], "options": [opt_near, opt_far]})
            self.assertGreater(psi_dist[0], psi_dist[1], "Closer tree via Euclidean (x,z) must outscore farther equally-reliable tree")

            # Experienced viper corridor + 30-night selective SHY (w_nogo retained >= 60%, w_go decays < 0.05)
            wm.record_choice(1, 13.0, {"phase": "day", "zoneKey": "sec:2,2", "x": 450.0, "z": 450.0, "options": [{"idx": 0, "kind": "rest", "action": "rest", "targetId": -1, "targetKind": "self", "targetName": ""}]}, 0)
            wm.observe_outcome(1, 13.25, {
                "phase": "day", "zoneKey": "sec:2,2", "x": 450.0, "z": 450.0, "stimuli": ["A snake lies still 4 m north"], "acute": 0.85, "stress": 0.65,
                "bioDelta": {"dDrive": 0.0, "dEnergy": 0.0, "dWater": 0.0, "dInjury": 0.0, "dStress": -0.2, "dVigilance": 0.0, "dDominance": 0.0, "dtH": 0.25},
            })
            zp = wm._places["1:zone:sec:2,2"]
            w_peak_nogo = zp.w_peak_nogo
            self.assertGreater(w_peak_nogo, 0.20)
            w_go_init = wm._places["1:tree:10042"].w_go
            self.assertGreater(w_go_init, 0.10)
            for night in range(1, 31):
                wm.consolidate_sleep(1, 13.25 + 24.0 * night)
            self.assertGreaterEqual(wm._places["1:zone:sec:2,2"].w_nogo, 0.60 * w_peak_nogo - 1e-4, "SHY retains >=60% aversive w_nogo across 30 nights")
            self.assertLess(wm._places["1:tree:10042"].w_go, 0.05, "Foraging w_go decays cleanly without floor lock-in")

            # Observable SME over REL_LINK: Rival C (id=30) beat SELF and SUPPORTED Proxy D (id=40) vs neutral E (id=50)
            c_opt = {"idx": 0, "kind": "contest", "action": "charge", "targetId": 30, "targetKind": "chimp", "targetName": "RivalC", "rankOrder": 1, "isAlpha": True}
            wm.record_choice(1, 800.0, {"phase": "day", "zoneKey": "sec:0,0", "x": 0.0, "z": 0.0, "options": [c_opt]}, 0)
            wm.observe_outcome(1, 800.2, {
                "phase": "day", "zoneKey": "sec:0,0", "x": 0.0, "z": 0.0, "stimuli": [],
                "lastConflict": {"won": False, "timeH": 800.1, "opponentId": 30},
                "bioDelta": {"dDrive": -0.5, "dEnergy": 0.0, "dWater": 0.0, "dInjury": -0.15, "dStress": -0.3, "dVigilance": 0.0, "dDominance": -0.2, "dtH": 0.2},
                "thirdPartyEvents": [
                    {"actorId": 30, "actorName": "RivalC", "action": "coalition", "targetId": 40, "targetName": "ProxyD", "relType": "SUPPORTED", "actorRank": 1, "targetRank": 4},
                ],
            })
            score_D, rival_id = wm.sme_proxy_hazard_score(1, 40)
            score_E, _ = wm.sme_proxy_hazard_score(1, 50)
            self.assertGreaterEqual(score_D, 0.70, f"SME should match rival's ally ProxyD (got {score_D})")
            self.assertEqual(rival_id, 30)
            self.assertEqual(score_E, 0.0, f"SME must reject attribute-identical neutral PeerE (got {score_E})")

            # Verify SME alters contest prior on D vs E
            opt_D = {"idx": 0, "kind": "contest", "action": "charge", "targetId": 40, "targetKind": "chimp", "targetName": "ProxyD"}
            opt_E = {"idx": 1, "kind": "contest", "action": "charge", "targetId": 50, "targetKind": "chimp", "targetName": "NeutralE"}
            pkt_sme = {"version": "chimp-v2", "state": {"me": "A"}, "questions": {"action": {"type": "choice", "instructions": "Pick.", "criteria": {"c0": "Charge ProxyD", "c1": "Charge NeutralE"}}}}
            aug_sme, psi_sme = wm.augment_packet_and_prior(1, 801.0, pkt_sme, {"phase": "day", "x": 0.0, "z": 0.0, "zoneKey": "sec:0,0", "rankOrder": 6, "stimuli": [], "options": [opt_D, opt_E]})
            self.assertLess(psi_sme[0], psi_sme[1], "SME proxy hazard must penalize contesting rival's ally D vs neutral E")
            self.assertIn("proxy:RivalC", aug_sme["questions"]["action"]["criteria"]["c0"])

            # Verify non-alpha rival (rank 2) outranks rank 6 focal cleanly in SME
            r2_opt = {"idx": 0, "kind": "contest", "action": "charge", "targetId": 60, "targetKind": "chimp", "targetName": "Beta60", "rankOrder": 2, "isAlpha": False}
            wm.record_choice(2, 810.0, {"phase": "day", "zoneKey": "sec:0,0", "x": 0.0, "z": 0.0, "options": [r2_opt]}, 0)
            wm.observe_outcome(2, 810.2, {
                "phase": "day", "zoneKey": "sec:0,0", "x": 0.0, "z": 0.0, "stimuli": [],
                "lastConflict": {"won": False, "timeH": 810.1, "opponentId": 60},
                "bioDelta": {"dDrive": -0.4, "dEnergy": 0.0, "dWater": 0.0, "dInjury": -0.1, "dStress": -0.2, "dVigilance": 0.0, "dDominance": -0.1, "dtH": 0.2},
                "thirdPartyEvents": [
                    {"actorId": 60, "actorName": "Beta60", "action": "coalition", "targetId": 61, "targetName": "Ally61", "relType": "SUPPORTED", "actorRank": 2, "targetRank": 5},
                ],
            })
            sc_sub, _ = wm.sme_proxy_hazard_score(2, 61, focal_rank=6)
            sc_dom, _ = wm.sme_proxy_hazard_score(2, 61, focal_rank=1)
            self.assertEqual(sc_sub, 1.0, "Rank-2 rival outranks rank-6 focal -> full 1.0 SME score")
            self.assertLess(sc_dom, sc_sub, "Rank-2 rival does NOT outrank rank-1 alpha focal")
        finally:
            wm.close()

    # ------------------------------------------------------------------ 4b. Persistent .lbdb reload, SHY tree isolation & two-stage Stage-1/Stage-2 parity
    def test_persistent_reload_shy_tree_isolation_and_two_stage_memory(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            dbp = str(Path(tmp) / "persist_v11.lbdb")
            t_opt = {
                "idx": 0, "kind": "go_to_food", "action": "travel", "targetId": 10042,
                "targetKind": "tree", "targetName": "Ficus#10042", "species": "Ficus",
                "targetX": 50.0, "targetZ": 50.0, "distM": 50.0,
            }
            wm1 = LadybugWorldModel(LadybugMemoryConfig(mode="fusion", db_path=dbp, salience_threshold=0.05))
            try:
                # 1. Empty seasonal tree must NEVER acquire permanent w_peak_nogo on sleep consolidation
                wm1.record_choice(1, 8.0, {"phase": "day", "zoneKey": "sec:0,0", "x": 0.0, "z": 0.0, "options": [t_opt]}, 0)
                wm1.observe_outcome(1, 8.5, {
                    "phase": "day", "zoneKey": "sec:0,0", "x": 50.0, "z": 50.0, "ended": "crop-finished", "endedAction": "travel", "stimuli": [],
                    "bioDelta": {"dDrive": -0.2, "dEnergy": -0.05, "dWater": 0.0, "dInjury": 0.0, "dStress": 0.0, "dVigilance": 0.0, "dDominance": 0.0, "dtH": 0.5},
                })
                wm1.consolidate_sleep(1, 22.0)
                self.assertEqual(wm1._places["1:tree:10042"].w_peak_nogo, 0.0, "Depleted fruit tree must never get permanent w_peak_nogo")

                # 2. Increment REL_LINK twice and persist rank_order update
                wm1.ingest_third_party_events(1, 10.0, [{"actorId": 30, "actorName": "C", "action": "coalition", "targetId": 40, "targetName": "D", "relType": "SUPPORTED", "actorRank": 2, "targetRank": 5}])
                wm1.ingest_third_party_events(1, 10.2, [{"actorId": 30, "actorName": "C", "action": "coalition", "targetId": 40, "targetName": "D", "relType": "SUPPORTED", "actorRank": 1, "targetRank": 5}])
                self.assertEqual(wm1._rel_links[(1, "SUPPORTED", 30, 40)].count, 2)
                self.assertEqual(wm1.summary()["belongs_to_edges"], 1)
            finally:
                wm1.close()

            # 3. Reload from disk and write NEW episodes -> must NOT crash with duplicate ep:1:1 PK,
            #    must NOT duplicate BELONGS_TO edges, and MUST preserve REL_LINK count=2 & Peer rank_order=1!
            wm2 = LadybugWorldModel(LadybugMemoryConfig(mode="fusion", db_path=dbp, salience_threshold=0.05))
            try:
                self.assertEqual(wm2._rel_links[(1, "SUPPORTED", 30, 40)].count, 2, "REL_LINK count persisted across reload")
                self.assertEqual(wm2._peers["1:peer:30"].rank_order, 1, "Peer rank_order persisted across reload")
                wm2.record_choice(1, 25.0, {"phase": "day", "zoneKey": "sec:0,0", "x": 0.0, "z": 0.0, "options": [t_opt]}, 0)
                wm2.observe_outcome(1, 25.5, {
                    "phase": "day", "zoneKey": "sec:0,0", "x": 50.0, "z": 50.0, "ended": "full", "endedAction": "forage", "stimuli": [],
                    "bioDelta": {"dDrive": 0.35, "dEnergy": 0.22, "dWater": 0.0, "dInjury": 0.0, "dStress": 0.0, "dVigilance": 0.0, "dDominance": 0.0, "dtH": 0.5},
                })
                self.assertEqual(wm2.summary()["belongs_to_edges"], 1, "BELONGS_TO edge must not duplicate on reload")
                self.assertEqual(wm2.eat_fruit_episodes, 1)

                # 4. Two-stage Stage-1 (`kind`) must NOT corrupt multi-target kind (`groupSize > 1`) with group[0] entity tags/priors,
                #    AND same-tick Stage-2 (`target` without bioDelta) must NOT wipe bio_layer.da_phasic!
                da_after_s1 = wm2.bio_layer.get(1).da_phasic
                self.assertNotEqual(da_after_s1, 0.0)
                pkt_s1 = {"version": "chimp-v2", "state": {"me": "A"}, "questions": {"action": {"type": "choice", "instructions": "Pick.", "criteria": {"c0": "Go to food", "c1": "Rest"}}}}
                bio_s1 = {
                    "menuStage": "kind", "phase": "day", "x": 0.0, "z": 0.0, "zoneKey": "sec:0,0", "stimuli": [],
                    "options": [{**t_opt, "groupSize": 8}, {"idx": 1, "kind": "rest", "action": "rest", "targetId": -1, "targetKind": "self", "targetName": "", "groupSize": 1}],
                }
                aug_s1, psi_s1 = wm2.augment_packet_and_prior(1, 25.5, pkt_s1, bio_s1, stage="kind")
                self.assertEqual(psi_s1, [0.0, 0.0], "Stage-1 multi-target kind must not get group[0] entity psi")
                self.assertNotIn("[mem:", aug_s1["questions"]["action"]["criteria"]["c0"])
                # Same-tick Stage-2 follow-up (no bioDelta): preserves da_phasic AND applies concrete tree prior
                bio_s2 = {
                    "menuStage": "target", "phase": "day", "x": 0.0, "z": 0.0, "zoneKey": "sec:0,0", "stimuli": [],
                    "options": [t_opt, {**t_opt, "idx": 1, "targetId": 10099, "targetName": "Other#10099", "species": "Other"}],
                }
                wm2.observe_outcome(1, 25.5, bio_s2, stage="target")
                self.assertEqual(wm2.bio_layer.get(1).da_phasic, da_after_s1, "Same-tick Stage-2 must not wipe da_phasic")
                pkt_s2 = {"version": "chimp-v2", "state": {"me": "A"}, "questions": {"action": {"type": "choice", "instructions": "Pick.", "criteria": {"c0": "Ficus#10042", "c1": "Other#10099"}}}}
                aug_s2, psi_s2 = wm2.augment_packet_and_prior(1, 25.5, pkt_s2, bio_s2, stage="target")
                self.assertGreater(psi_s2[0], 0.0, "Stage-2 concrete tree receives learned Place prior")
                self.assertIn("[mem:", aug_s2["questions"]["action"]["criteria"]["c0"])
            finally:
                wm2.close()

    # ------------------------------------------------------------------ 5. Strict <= 256 token budget AFTER injection (Phase 2.5)
    def test_post_injection_token_budget_zero_overflows(self) -> None:
        cfg = LadybugMemoryConfig(mode="fusion", sym_lambda=0.4)
        wm = LadybugWorldModel(cfg)
        try:
            # Populate memories for 8 trees + experienced viper hazard
            for i in range(8):
                tid = 10100 + i
                opt = {"idx": 0, "kind": "go_to_food", "action": "travel", "targetId": tid, "targetKind": "tree", "targetName": f"Ficus mucuso#{tid}", "species": "Ficus mucuso", "targetX": float(i * 100), "targetZ": 50.0, "distM": 150.0}
                wm.record_choice(1, 8.0 + i * 0.2, {"phase": "day", "zoneKey": "sec:0,0", "x": 0.0, "z": 0.0, "options": [opt]}, 0)
                wm.observe_outcome(1, 8.1 + i * 0.2, {
                    "phase": "day", "zoneKey": "sec:0,0", "x": float(i * 100), "z": 50.0, "ended": "full", "endedAction": "forage",
                    "stimuli": ["A snake lies still 4 m north"] if i == 0 else [],
                    "bioDelta": {"dDrive": 0.35, "dEnergy": 0.20, "dWater": 0.05, "dInjury": 0.0, "dStress": 0.0, "dVigilance": 0.0, "dDominance": 0.0, "dtH": 0.1},
                })

            overflows = 0
            for trial in range(50):
                pkt = _make_dense_packet(n_opts=8)
                opts = [
                    {"idx": i, "kind": "go_to_food", "action": "travel", "targetId": 10100 + i, "targetKind": "tree", "targetName": f"Ficus mucuso#{10100 + i}", "species": "Ficus mucuso", "distM": 120.0 + i * 95.0}
                    for i in range(8)
                ]
                bio = {"phase": "day", "x": 10.0, "z": 10.0, "zoneKey": "sec:0,0", "stimuli": [], "options": opts}
                aug, _ = wm.augment_packet_and_prior(1, 15.0 + trial * 0.1, pkt, bio)
                tok = estimate_packet_tokens(aug)
                if tok > PACKET_V2_MAX_TOKENS:
                    overflows += 1
                self.assertEqual(len(aug["questions"]["action"]["criteria"]), 8, "all 8 options preserved")
            self.assertEqual(overflows, 0, f"0/50 post-injection packets may exceed 256 tokens (got {overflows})")
        finally:
            wm.close()

    # ------------------------------------------------------------------ 6. Semi-MDP Critic (Phase 2.6)
    def test_semi_mdp_critic_grouped_cv_lactating_debiasing_sleep_and_death_pen(self) -> None:
        rng = np.random.default_rng(7)
        transitions: list[Transition] = []
        # Create 20 chimps (10 lactating females with +0.35 higher metabolic burn, 10 males), 12 steps each
        for cid in range(20):
            is_lact = cid < 10
            sex = "female" if is_lact else "male"
            for step in range(12):
                t_h = 8.0 + step * 0.5
                en = (0.35 if is_lact else 0.05) + 0.05 * float(rng.random())
                bi = {
                    "dtH": 0.5, "ticks": 120,
                    "energyDefH": en * 0.5, "hindFillH": 0.2 * 0.5, "waterDefH": (0.25 if is_lact else 0.05) * 0.5,
                    "sleepDebtH": 0.05, "thermalDebtH": 0.0, "injuryH": 0.0, "lonelinessH": 0.05,
                    "stressH": 0.05, "vigilanceH": 0.05, "dominanceH": 0.0, "nightExposedH": 0.0, "sleepH": 0.0,
                }
                bio = {
                    "sex": sex, "lactating": is_lact, "age": 24.0, "stage": "adult",
                    "rankOrder": 3, "isAlpha": False, "swelling": 0.0, "hour": t_h % 24.0,
                    "phase": "day", "fruitNearby": 2, "nearBorder": False, "partySize": 5,
                    "energyDeficit": en, "deficit": en, "needKcal": en * 1000.0, "relReserve": 0.005,
                    "hunger": 0.3, "gutFill": 0.4, "hindFill": 0.2, "waterDeficit": 0.25 if is_lact else 0.05,
                    "sleepDebt": 0.1, "sleepPressure": 0.2, "thermalDebt": 0.0, "injury": 0.0,
                    "loneliness": 0.2, "stress": 0.1, "acute": 0.0, "affiliation": 0.3, "arousal": 0.1,
                    "vigilanceDebt": 0.1, "dominanceTerm": 0.0, "clock": 0.5, "currentAction": "forage",
                    "stimuli": [], "options": [{"distM": 200.0}], "boutIntegral": bi,
                }
                transitions.append(Transition(
                    world_idx=cid % 4, chimp_id=cid, stage="kind", time_h=t_h,
                    num_options=3, chosen_idx=0, probs=[0.34, 0.33, 0.33], bio_meta=bio,
                ))

        advs, stats = compute_critic_advantages(transitions, horizon_h=4.0, tau_h=2.0)
        self.assertEqual(len(advs), len(transitions))
        self.assertEqual(stats["group_folds"], 5)
        self.assertLess(abs(stats["lactating_mean_adv"] - stats["male_mean_adv"]), 0.12, f"Lactating vs male bias too large: {stats}")

        # Verify semi-MDP sleep integral beats nocturnal wandering from the SAME pre-decision state s0
        # even when both wake hungry at dawn, AND undiluted death_pen penalizes short pre-death bout heavily!
        base_bio = dict(transitions[0].bio_meta)
        base_bio["boutIntegral"] = None
        s0_dusk = {**base_bio, "phase": "night", "hour": 20.0, "currentAction": "rest"}
        # Chimp A chooses nest -> sleeps 10h cleanly (nightExposedH=0), wakes hungry at t=30
        a0 = Transition(0, 100, "kind", 20.0, 2, 0, [0.5, 0.5], bio_meta=dict(s0_dusk))
        a1 = Transition(0, 100, "kind", 30.0, 2, 0, [0.5, 0.5], bio_meta={
            **base_bio, "phase": "dawn", "hour": 6.0, "energyDeficit": 0.5, "currentAction": "forage",
            "boutIntegral": {"dtH": 10.0, "ticks": 2400, "energyDefH": 0.5, "hindFillH": 0.0, "waterDefH": 0.2, "sleepDebtH": 0.2, "thermalDebtH": 0.0, "injuryH": 0.0, "lonelinessH": 0.0, "stressH": 0.0, "vigilanceH": 0.0, "dominanceH": 0.0, "nightExposedH": 0.0, "sleepH": 10.0},
        })
        # Chimp B chooses travel from the same s0 -> wanders exposed all night (nightExposedH=10), same dawn state
        b0 = Transition(0, 101, "kind", 20.0, 2, 1, [0.5, 0.5], bio_meta=dict(s0_dusk))
        b1 = Transition(0, 101, "kind", 30.0, 2, 0, [0.5, 0.5], bio_meta={
            **base_bio, "phase": "dawn", "hour": 6.0, "energyDeficit": 0.5, "currentAction": "forage",
            "boutIntegral": {"dtH": 10.0, "ticks": 2400, "energyDefH": 0.5, "hindFillH": 0.0, "waterDefH": 0.2, "sleepDebtH": 4.0, "thermalDebtH": 0.0, "injuryH": 0.0, "lonelinessH": 0.0, "stressH": 0.0, "vigilanceH": 0.0, "dominanceH": 0.0, "nightExposedH": 10.0, "sleepH": 0.0},
        })
        # Chimp C takes fatal action from the same s0 -> dies after a tiny 0.05h bout (undiluted death_pen!)
        c0 = Transition(0, 102, "kind", 20.0, 2, 1, [0.5, 0.5], bio_meta=dict(s0_dusk))
        c1 = Transition(0, 102, "kind", 20.05, 2, 0, [0.5, 0.5], reward=-5.0, terminal_alive=False, terminal_time_h=20.05, bio_meta={
            **base_bio, "phase": "night", "hour": 20.05, "currentAction": "travel",
            "boutIntegral": {"dtH": 0.05, "ticks": 12, "energyDefH": 0.01, "hindFillH": 0.0, "waterDefH": 0.0, "sleepDebtH": 0.0, "thermalDebtH": 0.0, "injuryH": 0.0, "lonelinessH": 0.0, "stressH": 0.0, "vigilanceH": 0.0, "dominanceH": 0.0, "nightExposedH": 0.05, "sleepH": 0.0},
        })
        semi_advs, _ = compute_critic_advantages([a0, a1, b0, b1, c0, c1], horizon_h=12.0, tau_h=4.0)
        self.assertGreater(semi_advs[0], semi_advs[2], "Clean overnight sleep bout must beat nocturnal wandering")
        self.assertLess(semi_advs[4], semi_advs[2], "Short pre-death bout must carry undiluted death penalty below wandering")

        # Verify two-stage death trajectory (reward split -2.5 / -2.5, horizon-end terminal_time_h=48.0,
        # actual death at t=12.0 via term_bi.dtH=0.5) STILL applies full undiluted death_pen=12.0 to BOTH stages!
        bi_half = {
            "dtH": 0.5, "ticks": 120, "energyDefH": 0.1, "deficitH": 0.1, "needKcalH": 150.0, "hindFillH": 0.1,
            "waterDefH": 0.05, "sleepDebtH": 0.05, "thermalDebtH": 0.0, "injuryH": 0.0, "lonelinessH": 0.05,
            "stressH": 0.05, "vigilanceH": 0.05, "dominanceH": 0.0, "nightExposedH": 0.0, "sleepH": 0.0,
        }
        alive_s1 = Transition(0, 200, "kind", 11.5, 2, 0, [0.5, 0.5], reward=0.0, bio_meta=dict(base_bio), terminal_alive=True, terminal_bout_integral=bi_half, terminal_time_h=12.0)
        alive_s2 = Transition(0, 200, "target", 11.5, 2, 0, [0.5, 0.5], reward=0.0, bio_meta=dict(base_bio), terminal_alive=True, terminal_bout_integral=bi_half, terminal_time_h=12.0)
        dead_s1 = Transition(0, 201, "kind", 11.5, 2, 0, [0.5, 0.5], reward=-2.5, bio_meta=dict(base_bio), terminal_alive=False, terminal_bout_integral=bi_half, terminal_time_h=48.0)
        dead_s2 = Transition(0, 201, "target", 11.5, 2, 1, [0.5, 0.5], reward=-2.5, bio_meta=dict(base_bio), terminal_alive=False, terminal_bout_integral=bi_half, terminal_time_h=48.0)
        adv_2s_dead, _ = compute_critic_advantages([alive_s1, alive_s2, dead_s1, dead_s2], horizon_h=4.0, tau_h=2.0, death_pen=12.0)
        self.assertGreater(adv_2s_dead[0], adv_2s_dead[2] + 1.0, "Two-stage fatal Stage-1 must receive full death_pen")
        self.assertGreater(adv_2s_dead[1], adv_2s_dead[3] + 1.0, "Two-stage fatal Stage-2 must receive full death_pen")

    # ------------------------------------------------------------------ 7. Unfused tempered probs, disjoint seeds, 0% discard, 0.002 rollback, live rollout
    def test_unfused_tempered_probs_disjoint_seeds_full_data_and_live_v11_loop(self) -> None:
        # Disjoint seeds hygiene
        self.assertEqual(len(SEALED_SEEDS_V11), 10)
        self.assertTrue(set(THREAT_SEEDS).isdisjoint(LEGACY_RETIRED_SEEDS_7D))
        self.assertTrue(set(SEALED_SEEDS_V11).isdisjoint(set(DEV_SEEDS) | set(DEV_SEEDS_6) | set(THREAT_SEEDS) | set(LEGACY_RETIRED_SEEDS_7D)))

        # Verify MemoryAugmentedPolicy stores UNFUSED UN-TEMPERED neural probs (`pi_theta`) in tr.probs
        # (so zero-advantage MPO targets satisfy exact stationarity q == pi_theta with 0 temperature-collapse drift!)
        # AND records exact sampling `behavior_probs = temper_probs(action_probs, T)` for off-policy IS weighting!
        backend = MockD1OmniBackend()
        mem_cfg = LadybugMemoryConfig(mode="fusion", sym_lambda=1.0)
        pol = MemoryAugmentedPolicy(backend, mem_cfg, temperature=0.5, seed=7)
        try:
            wm = pol._model()
            # Pre-seed a learned positive tree so psi[0] != 0
            opt0 = {"idx": 0, "kind": "go_to_food", "action": "travel", "targetId": 10042, "targetKind": "tree", "targetName": "Ficus#10042", "species": "Ficus", "distM": 50.0}
            opt1 = {"idx": 1, "kind": "rest", "action": "rest", "targetId": -1, "targetKind": "self", "targetName": ""}
            wm.record_choice(1, 8.0, {"phase": "day", "zoneKey": "sec:0,0", "x": 0.0, "z": 0.0, "options": [opt0, opt1]}, 0)
            wm.observe_outcome(1, 8.5, {"phase": "day", "zoneKey": "sec:0,0", "x": 50.0, "z": 0.0, "ended": "full", "endedAction": "forage", "stimuli": [], "bioDelta": {"dDrive": 0.4, "dEnergy": 0.25, "dWater": 0.05, "dInjury": 0.0, "dStress": 0.0, "dVigilance": 0.0, "dDominance": 0.0, "dtH": 0.5}})
            pkt = {"version": "chimp-v2", "state": {"me": "A"}, "questions": {"action": {"type": "choice", "instructions": "Pick.", "criteria": {"c0": "Go to Ficus", "c1": "Rest"}}}}
            decs = pol([{"worldIdx": 0, "chimpId": 1, "stage": "target", "timeH": 9.0, "numOptions": 2, "packet": pkt, "bioMeta": {"menuStage": "target", "phase": "day", "x": 0.0, "z": 0.0, "zoneKey": "sec:0,0", "stimuli": [], "options": [opt0, opt1]}}])
            rec = pol.last_batch_records[0]
            expected_beh = temper_probs(rec["action_probs"], 0.5)
            self.assertNotEqual(rec["sym_prior"], [0.0, 0.0], "learned memory produced non-zero psi")
            self.assertNotAlmostEqual(rec["action_probs"][0], rec["neural_probs"][0], places=4, msg="fusion shifted action_probs")
            for a, b in zip(decs[0][1], rec["neural_probs"]):
                self.assertAlmostEqual(a, b, places=6, msg="stored tr.probs must equal unfused un-tempered neural probs")
            for a, b in zip(rec["behavior_probs"], expected_beh):
                self.assertAlmostEqual(a, b, places=6, msg="behavior_probs must equal tempered action_probs")
            # Stationary check: A_t == 0 and kl_alpha == 0 yields exact q == pi_theta (zero sharpening collapse!)
            q_zero = mpo_soft_target(probs=decs[0][1], chosen_idx=decs[0][0], advantage=0.0, eta=0.65, kl_alpha=0.0)
            for a, b in zip(q_zero, rec["neural_probs"]):
                self.assertAlmostEqual(a, b, places=6)
        finally:
            pol.close()

        # End-to-end v11 live loop: minAge=0, burnInDays=0, flatMenu=False, max_train_samples=0 (0% discard), 0 fallbacks, 0.00% waiting-rest
        with tempfile.TemporaryDirectory() as tmp:
            out_dir = Path(tmp) / "v11-live"
            summary = run_rl_training(
                backend=backend,
                mem_cfg=LadybugMemoryConfig(mode="fusion", sym_lambda=0.35),
                out_dir=out_dir,
                iters=1,
                worlds_per_iter=1,
                burn_in_days=0.0,
                horizon_days=0.12,
                min_age=0.0,
                flat_menu=False,
                max_train_samples=0,
                dev_every=1,
                dev_horizon_days=0.08,
                advantage_mode="critic",
                monotonic_rollback=True,
                rollback_deadband=0.002,
            )
            hist = [json.loads(line) for line in (out_dir / "history.jsonl").read_text().splitlines() if line.strip()]
            self.assertEqual(len(hist), 1)
            self.assertEqual(hist[0]["trained_items"], hist[0]["transitions"], "max_train_samples=0 trains on 100% of transitions")
            self.assertEqual(hist[0]["train"]["fallbacks"], 0, "0 fallbacks during live training")
            self.assertEqual(hist[0]["train"]["waiting_rest_share"], 0.0, "0.00% waiting-rest inflation during live training")
            self.assertEqual(hist[0]["dev"]["fallbacks"], 0, "0 fallbacks during live dev eval")
            self.assertEqual(hist[0]["dev"]["waiting_rest_share"], 0.0, "0.00% waiting-rest inflation during live dev eval")
            self.assertEqual(hist[0]["dev"]["deaths"], 0, "0 deaths under minAge=0, burnInDays=0")

            # Verify tightened 0.002 rollback deadband catches a deterministic -0.005 regression (previously slipped past 0.020)
            base_dev = run_dev_eval(
                backend=backend,
                mem_cfg=LadybugMemoryConfig(mode="off"),
                burn_in_days=0.0,
                horizon_days=0.06,
                min_age=0.0,
                flat_menu=False,
                temperature=0.8,
            )
            out_dir_rb = Path(tmp) / "v11-rollback"
            # With eta=0 and kl_alpha=0 on MockD1OmniBackend (or lr=0), weights don't shift, so dev_t1 == base_dev exactly;
            # setting initial_best_dev = base_dev + 0.005 produces an exact -0.005 drop (< -0.002 deadband, > -0.020 legacy deadband).
            saved_bias = dict(backend._bias)
            run_rl_training(
                backend=backend,
                mem_cfg=LadybugMemoryConfig(mode="off"),
                out_dir=out_dir_rb,
                iters=1,
                worlds_per_iter=1,
                burn_in_days=0.0,
                horizon_days=0.04,
                min_age=0.0,
                flat_menu=False,
                eta=0.0,
                kl_alpha_start=0.0,
                kl_alpha_end=0.0,
                dev_every=1,
                dev_horizon_days=0.06,
                dev_temperature=0.8,
                monotonic_rollback=True,
                rollback_deadband=0.002,
                initial_best_dev=float(base_dev["tier1_score"]) + 0.005,
            )
            backend._bias = saved_bias
            hist_rb = [json.loads(line) for line in (out_dir_rb / "history.jsonl").read_text().splitlines() if line.strip()]
            self.assertTrue(hist_rb[0].get("rolled_back", False), f"0.002 deadband must roll back a -0.005 drop (got {hist_rb[0].get('dev', {}).get('tier1_score')} vs {float(base_dev['tier1_score']) + 0.005})")

    # ------------------------------------------------------------------ 8. Batched d1-Omni-2B _forward_2b_logits_batch parity
    def test_d1_omni_2b_batched_forward_exact_logits_and_gradient_parity(self) -> None:
        # Build a lightweight deterministic PyTorch fake 2B engine matching D1OmniBackend's exact contract
        class _FakePromptMod:
            @staticmethod
            def readout_table(_tok: object, question: dict) -> tuple[list[str], list[list[int]], list[int]]:
                n_opts = len(question["criteria"])
                tokens = list(range(n_opts))
                forms = [[i] for i in range(n_opts)]
                return list(question["criteria"].keys()), forms, tokens

        class _FakeEngine:
            def __init__(self, linear: LoRALinear) -> None:
                self.linear = linear
                self.tokenizer = None
                self.calibration = None
                self.slot_logits_calls = 0

            def named(self, mapping: dict) -> dict:
                return mapping

            def _sequences(self, req_tuples: list, set_size: int = 1) -> list:
                seqs = []
                for req_idx, (state, questions, _) in enumerate(req_tuples):
                    # Mirror real d1-Omni-2B prompt.state_block (dict -> indent=2, str -> raw str)
                    text = f"{state}\n\n" if isinstance(state, str) else json.dumps(state, ensure_ascii=False, indent=2) + "\n\n"
                    vec = torch.tensor([((sum(ord(c) for c in text) + k * 17) % 31) / 31.0 for k in range(8)], dtype=torch.float32)
                    ends = [[q_i] for q_i in range(len(questions))]
                    seqs.append((req_idx, 0, vec, None, None, ends))
                return seqs

            def _slot_logits(self, seqs: list, order: list, slots: list, _cache: object) -> tuple[torch.Tensor, None]:
                self.slot_logits_calls += 1
                xs = torch.stack([seqs[r_idx][2] for r_idx, _, _, _ in slots], dim=0)
                logits = self.linear(xs)
                return logits, None

        def _make_stub_backend(seed: int = 123) -> tuple[D1OmniBackend, _FakeEngine]:
            gen = torch.Generator().manual_seed(seed)
            base_lin = nn.Linear(8, 6, bias=True)
            with torch.no_grad():
                torch.manual_seed(seed)
                base_lin.weight.copy_(torch.randn(6, 8))
                base_lin.bias.copy_(torch.randn(6))
            base_lin.requires_grad_(False)
            lora = LoRALinear(base_lin, rank=4, alpha=8.0, generator=gen)
            with torch.no_grad():
                lora.b.copy_(torch.randn_like(lora.b) * 0.1)
            eng = _FakeEngine(lora)
            stub = object.__new__(D1OmniBackend)
            stub.model_id = "stub/d1-Omni-2B"
            stub.family = "d1_omni_2b"
            stub.device = "cpu"
            stub.dtype = torch.float32
            stub._engine = eng
            stub._prompt_mod = _FakePromptMod()
            stub._lora_modules = [lora]
            stub._trainable_params = {"lm.layers.0.q_proj.a": lora.a, "lm.layers.0.q_proj.b": lora.b}
            stub._optimizer = None
            stub.step = 0
            stub.train_micro_batch_size = 8
            return stub, eng

        packets = [
            {
                "state": {"me": f"Chimp{i}", "body": f"gut {20 + i}%"},
                "questions": {"action": {"type": "choice", "instructions": "Pick.", "criteria": {f"c{k}": f"opt{k}" for k in range(3 + (i % 3))}}},
            }
            for i in range(16)
        ]
        targets = []
        for p in packets:
            k = len(p["questions"]["action"]["criteria"])
            t = [1.0 / k] * k
            t[0] += 0.2
            s = sum(t)
            targets.append([x / s for x in t])
        weights = [1.0] * len(packets)

        b_batched, eng_batched = _make_stub_backend(seed=99)
        b_single, eng_single = _make_stub_backend(seed=99)

        # 1. Exact forward logits equivalence
        items = [(p["state"], [p["questions"]["action"]]) for p in packets]
        batched_out = b_batched._forward_2b_logits_batch(items)
        self.assertEqual(eng_batched.slot_logits_calls, 1)
        single_out = [b_single._forward_2b_logits_one(st, qs) for st, qs in items]
        self.assertEqual(eng_single.slot_logits_calls, 16)
        for [zb], [zs] in zip(batched_out, single_out):
            self.assertLess(float((zb - zs).detach().abs().max()), 1e-5)

        # 2. Exact training gradient & step equivalence with >= 8x fewer _slot_logits calls!
        eng_batched.slot_logits_calls = 0
        eng_single.slot_logits_calls = 0
        info_b = b_batched.train_soft_targets(packets, targets, weights, lr=1e-2, batch_size=16, epochs=1)
        self.assertEqual(eng_batched.slot_logits_calls, 2, "16 items with micro_batch_size=8 must take 2 batched calls (8x fewer)")

        # Reference single-item training step on b_single
        opt_s = b_single._ensure_optimizer(1e-2)
        opt_s.zero_grad(set_to_none=True)
        ref_loss = 0.0
        for p, tgt in zip(packets, targets):
            [z] = b_single._forward_2b_logits_one(p["state"], [p["questions"]["action"]])
            t_vec = torch.tensor(tgt, dtype=torch.float32)
            ce = -(t_vec * torch.log_softmax(z, dim=-1)).sum()
            (ce / 16.0).backward()
            ref_loss += float(ce.detach())
        torch.nn.utils.clip_grad_norm_(b_single._trainable_params.values(), 1.0)
        opt_s.step()
        self.assertAlmostEqual(info_b["loss"], round(ref_loss / 16.0, 6), places=5)
        for k in b_batched._trainable_params:
            diff = float((b_batched._trainable_params[k] - b_single._trainable_params[k]).detach().abs().max())
            self.assertLess(diff, 1e-5, f"Param {k} diverged between batched and single-item 2B training: {diff}")

        # 3. Verify clean mid-chunk OOM recovery (zeroes partial grad, restarts chunk at halved mb_size, exact parity!)
        b_oom, eng_oom = _make_stub_backend(seed=99)
        orig_slot = eng_oom._slot_logits
        oom_injected = {"done": False}
        def _flaky_slot_logits(seqs, order, slots, cache):
            if len(seqs) == 8 and eng_oom.slot_logits_calls == 1 and not oom_injected["done"]:
                oom_injected["done"] = True
                raise RuntimeError("CUDA out of memory during micro-batch 2")
            return orig_slot(seqs, order, slots, cache)
        eng_oom._slot_logits = _flaky_slot_logits
        info_oom = b_oom.train_soft_targets(packets, targets, weights, lr=1e-2, batch_size=16, epochs=1)
        self.assertTrue(oom_injected["done"], "OOM was injected on micro-batch 2")
        self.assertAlmostEqual(info_oom["loss"], info_b["loss"], places=5, msg="OOM recovery preserved exact loss")
        for k in b_oom._trainable_params:
            diff = float((b_oom._trainable_params[k] - b_single._trainable_params[k]).detach().abs().max())
            self.assertLess(diff, 1e-5, f"Param {k} diverged after OOM recovery: {diff}")
        # Bug 15: OOM-halved micro-batch size must persist on backend!
        self.assertEqual(b_oom.train_micro_batch_size, 4, "OOM-halved train_micro_batch_size must persist")

    # ------------------------------------------------------------------ 9. Round 2 Bugs 1, 13 (2B salience), 15, 19 + 2B parity helper
    def test_round2_2b_prompt_parity_micro_batch_multi_question_ref_weights_and_salience(self) -> None:
        class _PromptMod:
            @staticmethod
            def state_block(state: object, style: str = "json_only") -> str:
                if style.startswith("json"):
                    if isinstance(state, str):
                        return f"{state}\n\n"
                    return json.dumps(state, ensure_ascii=False, indent=2) + "\n\n"
                return f"{state}\n\n"

            @staticmethod
            def readout_table(_tok: object, question: dict) -> tuple[list[str], list[list[int]], list[int]]:
                n_opts = len(question["criteria"])
                tokens = list(range(n_opts))
                forms = [[i] for i in range(n_opts)]
                return list(question["criteria"].keys()), forms, tokens

        class _RealisticEngine:
            def __init__(self, linear: LoRALinear, attention: str = "set") -> None:
                self.linear = linear
                self.tokenizer = None
                self.calibration = None
                self.attention = attention
                self.set_size = 4
                self.observed_batch_sizes: list[int] = []
                self.system_one_reqs: list[list[tuple]] = []

            def named(self, mapping: dict) -> dict:
                return mapping

            def _sequences(self, req_tuples: list, set_size: int | None = None) -> list:
                seqs = []
                step = (self.set_size if set_size is None else set_size) if self.attention == "set" else 1
                for req_idx, (state, qs, _) in enumerate(req_tuples):
                    txt = _PromptMod.state_block(state)
                    for k in range(0, len(qs), step):
                        chunk = qs[k : k + step]
                        vec = torch.tensor(
                            [((sum(ord(c) for c in txt) + (j + 1) * 31 + k * 7) % 53) / 53.0 for j in range(8)],
                            dtype=torch.float32,
                        )
                        ends = [[q_off] for q_off in range(len(chunk))]
                        seqs.append((req_idx, k, vec, len(txt), None, ends, {}))
                return seqs

            def _slot_logits(self, seqs: list, order: list, slots: list, _cache: object) -> tuple[torch.Tensor, None]:
                self.observed_batch_sizes.append(len(order))
                xs = torch.stack([seqs[r_idx][2] for r_idx, _, _, _ in slots], dim=0)
                logits = self.linear(xs)
                return logits - torch.logsumexp(logits, dim=-1, keepdim=True), None

            @torch.no_grad()
            def system_one_batch(self, reqs: list) -> list[dict]:
                self.system_one_reqs.append(reqs)
                req_tuples = [(st, list(qs.values()), []) for st, qs in reqs]
                seqs = self._sequences(req_tuples)
                order = list(range(len(seqs)))
                slots = []
                for r_idx, b_idx in enumerate(order):
                    req_idx, first_q = seqs[b_idx][0], seqs[b_idx][1]
                    for k_off, ends in enumerate(seqs[b_idx][5]):
                        q_idx = first_q + k_off
                        slots.append((r_idx, (req_idx, q_idx), req_tuples[req_idx][1][q_idx], ends[0]))
                logz, _ = self._slot_logits(seqs, order, slots, None)
                out = [{"answers": {}} for _ in reqs]
                for (_, (req_idx, q_idx), q, _), row in zip(slots, logz):
                    q_name = list(reqs[req_idx][1].keys())[q_idx]
                    keys, forms, tokens = _PromptMod.readout_table(None, q)
                    scores = row[torch.as_tensor(tokens)][torch.as_tensor(forms)].max(dim=-1).values
                    probs = torch.softmax(scores, dim=-1).tolist()
                    if q.get("type") == "noul":
                        out[req_idx]["answers"][q_name] = {"noul": probs[0], "probabilities": dict(zip(keys, probs))}
                    else:
                        out[req_idx]["answers"][q_name] = {"probabilities": dict(zip(keys, probs))}
                return out

        def _make_backend(attention: str = "set", train_mb: int = 8) -> tuple[D1OmniBackend, _RealisticEngine]:
            gen = torch.Generator().manual_seed(17)
            base_lin = nn.Linear(8, 6, bias=True)
            with torch.no_grad():
                torch.manual_seed(17)
                base_lin.weight.copy_(torch.randn(6, 8))
                base_lin.bias.copy_(torch.randn(6))
            base_lin.requires_grad_(False)
            lora = LoRALinear(base_lin, rank=4, alpha=8.0, generator=gen)
            with torch.no_grad():
                lora.b.copy_(torch.randn_like(lora.b) * 0.1)
            eng = _RealisticEngine(lora, attention=attention)
            stub = object.__new__(D1OmniBackend)
            stub.model_id = "stub/d1-Omni-2B"
            stub.family = "d1_omni_2b"
            stub.device = "cpu"
            stub.dtype = torch.float32
            stub.model = types.SimpleNamespace(eval=lambda: None, system_one_batch=eng.system_one_batch, named_modules=lambda: [])
            stub._engine = eng
            stub._prompt_mod = _PromptMod()
            stub._lora_modules = [lora]
            stub._trainable_params = {"lm.layers.0.q_proj.a": lora.a, "lm.layers.0.q_proj.b": lora.b}
            stub._optimizer = None
            stub.step = 0
            stub.train_micro_batch_size = train_mb
            return stub, eng

        packets = [
            {
                "state": {"me": f"Chimp{i}", "body": f"gut {20 + i}%"},
                "questions": {"action": {"type": "choice", "instructions": "Pick.", "criteria": {f"c{k}": f"opt{k}" for k in range(2 + (i % 3))}}},
            }
            for i in range(6)
        ]

        # Bug 1: Exact train vs inference prompt serialization parity (indent=2 dict, NOT compact str)
        b_set, eng_set = _make_backend(attention="set", train_mb=8)
        infer_probs, _ = b_set.predict_action_batch(packets, include_salience_q=False)
        train_logits = b_set._forward_2b_logits_batch([(p["state"], [p["questions"]["action"]]) for p in packets])
        train_probs = [torch.softmax(z, dim=-1).tolist() for [z] in train_logits]
        max_diff = max(abs(a - b) for ip, tp in zip(infer_probs, train_probs) for a, b in zip(ip, tp))
        self.assertLess(max_diff, 1e-6, f"Bug 1 prompt serialization mismatch: max_diff={max_diff}")

        # Bug 13 (2B salience): include_salience_q=True scores salience in separate call (never packs into action req)
        eng_set.system_one_reqs.clear()
        act_probs_sal, sal_scores = b_set.predict_action_batch(packets, include_salience_q=True)
        self.assertEqual(len(eng_set.system_one_reqs), 2, "2B salience must be scored in a separate system_one_batch call")
        self.assertTrue(all(list(qs.keys()) == ["action"] for _, qs in eng_set.system_one_reqs[0]))
        self.assertTrue(all(list(qs.keys()) == ["salience"] for _, qs in eng_set.system_one_reqs[1]))
        self.assertEqual(len(sal_scores or []), len(packets))
        max_sal_diff = max(abs(a - b) for ip, sp in zip(infer_probs, act_probs_sal) for a, b in zip(ip, sp))
        self.assertLess(max_sal_diff, 1e-6)

        # Bug 15: train_micro_batch_size < 8 must NOT be overridden by max(8, ...)
        b_mb2, eng_mb2 = _make_backend(attention="set", train_mb=2)
        targets = [[1.0 / len(p["questions"]["action"]["criteria"])] * len(p["questions"]["action"]["criteria"]) for p in packets]
        b_mb2.train_soft_targets(packets, targets, [1.0] * len(packets), lr=1e-3, batch_size=6, epochs=1)
        self.assertEqual(eng_mb2.observed_batch_sizes, [2, 2, 2], f"Expected micro-batches [2,2,2], got {eng_mb2.observed_batch_sizes}")

        # Bug 19a: Multi-question _forward_2b_logits_batch under attention='causal' returns exact [2, 2]
        b_causal, _ = _make_backend(attention="causal")
        q1 = packets[0]["questions"]["action"]
        q2 = {"type": "choice", "instructions": "Salience?", "criteria": {"true": "yes", "false": "no"}}
        out_mq = b_causal._forward_2b_logits_batch([(packets[0]["state"], [q1, q2]), (packets[1]["state"], [q1, q2])])
        self.assertEqual([len(g) for g in out_mq], [2, 2], "Causal multi-question alignment must return [2, 2]")

        # Bug 19b: Nested ref_weights inside base_weights restores lora.enabled=False on exit
        ref_snap = b_set.clone_adapter_state()
        with b_set.base_weights():
            with b_set.ref_weights(ref_snap):
                self.assertTrue(all(m.enabled for m in b_set._lora_modules))
            self.assertTrue(all(not m.enabled for m in b_set._lora_modules), "ref_weights must restore prior lora.enabled=False")

        # Verify test_2b_gpu_parity.run_2b_gpu_parity passes cleanly on CPU stub backend
        parity_rep = run_2b_gpu_parity(backend=b_set, batch_size=6, packets=packets)
        self.assertTrue(parity_rep["ok"])
        self.assertLess(parity_rep["max_abs_prob_diff"], 1e-5)
        self.assertGreater(parity_rep["grad_norm_batched"], 0.0)

        # Verify D1OmniBackend.train_soft_targets with PPO-clipped-IS PG surrogate (batched mb=2 vs mb=6 exact parity!)
        b_pg_batched, _ = _make_backend(attention="set", train_mb=2)
        b_pg_full, _ = _make_backend(attention="set", train_mb=6)
        init_probs, _ = b_pg_batched.predict_action_batch(packets)
        pg_a = [i % len(p) for i, p in enumerate(init_probs)]
        pg_w = [0.65 * (1.2 if i % 2 == 0 else -1.1) for i in range(len(packets))]
        pg_old = [init_probs[i][pg_a[i]] for i in range(len(packets))]
        info_pg_mb2 = b_pg_batched.train_soft_targets(
            packets, init_probs, [1.0] * len(packets), lr=1e-2, batch_size=6, epochs=1,
            pg_chosen_idxs=pg_a, pg_weights=pg_w, pg_old_probs=pg_old,
        )
        info_pg_mb6 = b_pg_full.train_soft_targets(
            packets, init_probs, [1.0] * len(packets), lr=1e-2, batch_size=6, epochs=1,
            pg_chosen_idxs=pg_a, pg_weights=pg_w, pg_old_probs=pg_old,
        )
        self.assertAlmostEqual(info_pg_mb2["loss"], info_pg_mb6["loss"], places=5)
        for k in b_pg_batched._trainable_params:
            diff = float((b_pg_batched._trainable_params[k] - b_pg_full._trainable_params[k]).detach().abs().max())
            self.assertLess(diff, 1e-5, f"PG-surrogate micro-batch parity failed for {k}: {diff}")

    # ------------------------------------------------------------------ 10. Round 2 Bugs 4, 5, 11, 14, 16, 20 (RL Critic & MPO math)
    def test_round2_rl_critic_death_bootstrap_nested_cv_mpo_jensen_and_robustness(self) -> None:
        def _bio(**ov: object) -> dict:
            d = {
                "sex": "male", "lactating": False, "age": 20.0, "stage": "adult",
                "rankOrder": 3, "isAlpha": False, "swelling": 0.0, "hour": 12.0,
                "cBuf": 0.0,
                "cBulk": 0.0,
                "daylight": 1.0,
                "inArborealNest": False,
                "phase": "day", "fruitNearby": 2, "nearBorder": False, "partySize": 5,
                "energyDeficit": 0.1, "deficit": 0.0, "needKcal": 0.0, "relReserve": 0.0,
                "hunger": 0.2, "gutFill": 0.4, "hindFill": 0.2, "waterDeficit": 0.0,
                "sleepDebt": 0.0, "sleepPressure": 0.0, "thermalDebt": 0.0, "injury": 0.0,
                "loneliness": 0.15, "stress": 0.0, "acute": 0.0, "affiliation": 0.3,
                "arousal": 0.0, "vigilanceDebt": 0.0, "dominanceTerm": 0.0, "clock": 0.5,
                "currentAction": "forage", "stimuli": [], "options": [{"distM": 200.0}],
            }
            d.update(ov)
            return d

        def _bi(dt: float, *, energy_rate: float = 0.0, injury_rate: float = 0.0) -> dict:
            return {
                "dtH": dt, "ticks": max(1, int(round(dt * 240))),
                "energyDefH": energy_rate * dt, "deficitH": 0.0, "needKcalH": 0.0, "hindFillH": 0.0,
                "waterDefH": 0.0, "sleepDebtH": 0.0, "thermalDebtH": 0.0,
                "injuryH": injury_rate * dt, "lonelinessH": 0.0, "stressH": 0.0,
                "vigilanceH": 0.0, "dominanceH": 0.0, "nightExposedH": 0.0, "sleepH": 0.0,
            }

        # Bug 4: Death terminal bootstrap == 0 (via norm_full, NOT norm_full/disc_den cost amplification)
        t_surv_high = Transition(0, 0, "kind", 10.0, 2, 0, [0.5, 0.5], bio_meta=_bio(), terminal_alive=True, terminal_time_h=14.0, terminal_bout_integral=_bi(4.0, injury_rate=1.0))
        t_dead_short = Transition(0, 1, "kind", 10.0, 2, 0, [0.5, 0.5], bio_meta=_bio(), terminal_alive=False, terminal_time_h=10.05, terminal_bout_integral=_bi(0.05, injury_rate=1.0))
        t_surv_zero = Transition(0, 2, "kind", 10.0, 2, 0, [0.5, 0.5], bio_meta=_bio(), terminal_alive=True, terminal_time_h=14.0, terminal_bout_integral=_bi(4.0, injury_rate=0.0))
        advs_dp0, _ = compute_critic_advantages([t_surv_high, t_dead_short, t_surv_zero], horizon_h=4.0, tau_h=2.0, death_pen=0.0)
        self.assertGreater(advs_dp0[1] - advs_dp0[0], 1.5, "Dying at 0.05h with death_pen=0 must NOT extrapolate injury over 4h")

        # Bug 4 edge case: dying trajectory WITHOUT terminal_bout_integral still normalizes by norm_full (no disc_den extrapolation)
        t_dead_nobi_0 = Transition(0, 3, "kind", 10.0, 2, 0, [0.5, 0.5], bio_meta=_bio(injury=1.0))
        t_dead_nobi_1 = Transition(0, 3, "kind", 10.25, 2, 0, [0.5, 0.5], bio_meta=_bio(injury=1.0, boutIntegral=_bi(0.25, injury_rate=1.0)), terminal_alive=False, terminal_time_h=10.5, terminal_bout_integral=None)
        advs_nobi, _ = compute_critic_advantages([t_surv_high, t_dead_nobi_0, t_dead_nobi_1, t_surv_zero], horizon_h=4.0, tau_h=2.0, death_pen=0.0)
        self.assertGreater(advs_nobi[1] - advs_nobi[0], 1.0, "Death without term_bi must NOT extrapolate injury over 4h (step 0)")
        self.assertGreater(advs_nobi[2] - advs_nobi[0], 1.0, "Death without term_bi must NOT extrapolate injury over 4h (step 1)")

        # Bug 5: Outer-fold nested CV isolation & honest OOF critic_r2 on pure noise (<= 0.1, NOT 0.79) + folds==1 -> 0.0
        rng = np.random.default_rng(42)
        trs_noise = []
        for w in range(5):
            for cid in range(10):
                en_s = float(rng.random())
                for step in range(3):
                    bi = _bi(0.1, energy_rate=float(rng.uniform(0.0, 2.0)))
                    trs_noise.append(Transition(
                        w, cid, "kind", 10.0 + step * 0.1, 2, 0, [0.5, 0.5],
                        bio_meta=_bio(sex="male" if cid % 2 == 0 else "female", lactating=(cid % 2 == 1), hour=12.0 + step * 0.1, energyDeficit=en_s, deficit=en_s, boutIntegral=bi),
                        terminal_time_h=10.3, terminal_bout_integral=bi,
                    ))
        _, st_noise = compute_critic_advantages(trs_noise, horizon_h=4.0, tau_h=2.0)
        self.assertLessEqual(st_noise["critic_r2"], 0.10, f"Pure noise OOF critic_r2 must not be inflated (got {st_noise['critic_r2']})")

        trs_19 = [Transition(0, i % 10, "kind", float(i), 2, 0, [0.5, 0.5], bio_meta=_bio(energyDeficit=0.1 * (i % 5))) for i in range(19)]
        _, st_19 = compute_critic_advantages(trs_19)
        self.assertEqual(st_19["group_folds"], 1)
        self.assertEqual(st_19["critic_r2"], 0.0, "folds==1 must report critic_r2=0.0, never in-sample R^2")

        # Bug 14: Live chimp (terminal_alive=True, terminal_time_h set) with reward=-4.1 must NOT get fake death_pen=12
        bi_1h = _bi(1.0, energy_rate=0.1)
        live_sev = [
            Transition(0, 1, "kind", 10.0, 2, 0, [0.5, 0.5], reward=-4.1, bio_meta=_bio(boutIntegral=bi_1h), terminal_alive=True),
            Transition(0, 1, "kind", 11.0, 2, 0, [0.5, 0.5], reward=0.1, bio_meta=_bio(boutIntegral=bi_1h), terminal_alive=True, terminal_time_h=12.0, terminal_bout_integral=bi_1h),
        ]
        live_ok = [
            Transition(0, 2, "kind", 10.0, 2, 0, [0.5, 0.5], reward=-3.9, bio_meta=_bio(boutIntegral=bi_1h), terminal_alive=True),
            Transition(0, 2, "kind", 11.0, 2, 0, [0.5, 0.5], reward=0.1, bio_meta=_bio(boutIntegral=bi_1h), terminal_alive=True, terminal_time_h=12.0, terminal_bout_integral=bi_1h),
        ]
        advs_live, _ = compute_critic_advantages(live_sev + live_ok, horizon_h=4.0, tau_h=2.0, death_pen=12.0)
        self.assertAlmostEqual(advs_live[0], advs_live[2], places=5, msg="Live chimp reward=-4.1 must not trigger phantom death_pen")

        # Bug 16: Explicit None fields & single NaN must never raise TypeError or poison advantages
        advs_none, _ = compute_critic_advantages([Transition(0, 1, "kind", 10.0, 2, 0, [0.5, 0.5], bio_meta=_bio(waterDeficit=None, options=[{"distM": None}]))])
        self.assertTrue(all(math.isfinite(x) for x in advs_none))
        trs_nan = [Transition(0, i % 5, "kind", float(i), 2, 0, [0.5, 0.5], bio_meta=_bio()) for i in range(25)]
        trs_nan[3].bio_meta["waterDeficit"] = float("nan")
        advs_nan, _ = compute_critic_advantages(trs_nan)
        self.assertTrue(all(math.isfinite(x) for x in advs_nan), "1 NaN must not poison advantages")

        # Bug 11: Zero Jensen drift under symmetric zero-mean noise, correct sign on rare best action (no p_a^2 inversion),
        #         full-menu Q(s,a) E-step, and exact zero drift under ASYMMETRIC zero-mean noise in PPO-clipped PG + KL!
        pi = [0.1, 0.9]
        exp_q = [0.0, 0.0]
        for a in range(2):
            for eps in (+2.0, -2.0):
                q = mpo_soft_target(pi, a, eps, eta=0.65)
                for k in range(2):
                    exp_q[k] += pi[a] * 0.5 * q[k]
        self.assertAlmostEqual(exp_q[0], pi[0], places=7, msg="Zero-mean noise must cause 0 Jensen drift toward uniform")
        self.assertAlmostEqual(exp_q[1], pi[1], places=7)

        # Rare best action sign check (pi=[0.05, 0.05, 0.90], A=[+2, -20, +1], E_pi[A]=0): best action 0 MUST gain mass!
        pi_rare = [0.05, 0.05, 0.90]
        adv_rare = [2.0, -20.0, 1.0]
        eq_rare = [0.0, 0.0, 0.0]
        for a in range(3):
            q = mpo_soft_target(pi_rare, a, adv_rare[a], eta=0.1)
            for k in range(3):
                eq_rare[k] += pi_rare[a] * (q[k] - pi_rare[k])
        self.assertGreater(eq_rare[0], 0.0, f"Best rare action must have positive expected update (got {eq_rare})")

        # Exact zero expected gradient under ASYMMETRIC zero-mean noise (P(+1/3)=0.9, P(-3.0)=0.1) in direct PPO-clipped PG + KL
        asym_noise = [(0.9, 1.0 / 3.0), (0.1, -3.0)]
        z_base = torch.tensor([math.log(0.1), math.log(0.9)], dtype=torch.float32)
        p_old = torch.softmax(z_base, dim=-1).tolist()
        expected_grad = torch.zeros(2, dtype=torch.float32)
        for a in range(2):
            for prob_n, eps in asym_noise:
                z = z_base.clone().detach().requires_grad_(True)
                log_p = torch.log_softmax(z, dim=-1)
                ce = -(torch.tensor(p_old) * log_p).sum()
                ratio = torch.exp(log_p[a] - math.log(p_old[a]))
                pg_w = 1.5 * eps
                pg_surr = torch.minimum(ratio * pg_w, torch.clamp(ratio, 0.8, 1.2) * pg_w)
                (ce - pg_surr).backward()
                assert z.grad is not None
                expected_grad += (p_old[a] * prob_n) * (-z.grad)
        self.assertLess(float(expected_grad.abs().max()), 1e-6, f"Asymmetric zero-mean noise PG drift must be 0 (got {expected_grad.tolist()})")

        # Full-menu Q(s,a) E-step must reweight unchosen options j, k != chosen_idx according to Q(s, j) - Q(s, k)
        q_full = mpo_soft_target([0.2, 0.4, 0.4], chosen_idx=0, advantage=0.0, eta=0.8, q_values=[0.0, 1.5, -1.5])
        self.assertGreater(q_full[1] / q_full[2], 5.0, "Full-menu E-step must change relative ratio of unchosen options")

        # Option-conditioned Q-critic: Stage-1 multi-target options zero out group[0] target features AND stage-separated CV activates cleanly
        f_s1_near = d1_rl._opt_feat(_bio(), {"kind": "go_to_food", "action": "travel", "targetKind": "tree", "groupSize": 8, "distM": 50.0, "kcalH": 450.0}, stage="kind")
        f_s1_far = d1_rl._opt_feat(_bio(), {"kind": "go_to_food", "action": "travel", "targetKind": "tree", "groupSize": 8, "distM": 950.0, "kcalH": 100.0}, stage="kind")
        self.assertEqual(f_s1_near, f_s1_far, "Stage-1 multi-target option must not leak arbitrary group[0] distM/kcalH")
        f_s2_near = d1_rl._opt_feat(_bio(), {"kind": "go_to_food", "action": "travel", "targetKind": "tree", "groupSize": 1, "distM": 50.0, "kcalH": 450.0}, stage="target")
        f_s2_far = d1_rl._opt_feat(_bio(), {"kind": "go_to_food", "action": "travel", "targetKind": "tree", "groupSize": 1, "distM": 950.0, "kcalH": 100.0}, stage="target")
        self.assertNotEqual(f_s2_near, f_s2_far, "Stage-2 concrete option must preserve distM/kcalH")

        q_trs = []
        q_advs = []
        for cid in range(10):
            for step in range(4):
                chosen = step % 2
                opts = [
                    {"idx": 0, "kind": "go_to_food", "action": "travel", "targetKind": "tree", "groupSize": 4, "distM": 100.0, "kcalH": 400.0},
                    {"idx": 1, "kind": "rest", "action": "rest", "targetKind": "self", "groupSize": 1, "distM": 0.0, "kcalH": 0.0},
                ]
                q_trs.append(Transition(cid % 5, cid, "kind", 8.0 + step, 2, chosen, [0.5, 0.5], bio_meta=_bio(energyDeficit=0.8, options=opts)))
                q_advs.append(1.5 if chosen == 0 else -1.5)
        q_menus, q_st = compute_option_q_values(q_trs, q_advs)
        self.assertEqual(q_st["q_menu_active"], 1.0, f"Option Q-critic should activate on clear signal: {q_st}")
        self.assertGreater(q_st["q_s1_r2"], 0.5)
        self.assertTrue(all(m is not None and m[0] > m[1] for m in q_menus))

        # Bug 20: compute_bout_advantages groups same-time_h 2-stage pairs without double-discounting
        tr_2s = [
            Transition(0, 1, "kind", 10.0, 2, 0, [0.5, 0.5], reward=0.5),
            Transition(0, 1, "target", 10.0, 2, 0, [0.5, 0.5], reward=0.5),
            Transition(0, 1, "kind", 11.0, 2, 0, [0.5, 0.5], reward=1.0),
        ]
        adv_b = compute_bout_advantages(tr_2s, gamma=0.97, phase_center=False)
        self.assertAlmostEqual(adv_b[0], adv_b[1], places=6, msg="Same-time_h 2-stage pair must share identical bout return")

    # ------------------------------------------------------------------ 11. Round 2 Bugs 6, 7, 8, 9, 12, 13 (Bio & Ladybug)
    def test_round2_ladybug_and_bio_plasticity_fixes(self) -> None:
        wm = LadybugWorldModel(LadybugMemoryConfig(mode="fusion", sym_lambda=1.0, salience_threshold=0.05))
        try:
            # Bug 6: Mid-transit go_to_food ended="not-possible" (endedAction="travel", movedM << distM) preserves ripe tree & phenology
            tree_opt = {
                "idx": 0, "kind": "go_to_food", "action": "travel", "targetId": 10555,
                "targetKind": "tree", "targetName": "Ficus mucuso#10555", "species": "Ficus mucuso",
                "targetX": 500.0, "targetZ": 0.0, "distM": 500.0,
            }
            wm.record_choice(1, 8.0, {"phase": "day", "zoneKey": "sec:0,0", "x": 0.0, "z": 0.0, "options": [tree_opt]}, 0)
            wm.observe_outcome(1, 8.5, {
                "phase": "day", "zoneKey": "sec:2,0", "x": 500.0, "z": 0.0, "ended": "full", "endedAction": "forage", "stimuli": [],
                "bioDelta": {"dDrive": 0.35, "dEnergy": 0.20, "dWater": 0.0, "dInjury": 0.0, "dStress": 0.0, "dVigilance": 0.0, "dDominance": 0.0, "dtH": 0.5, "movedM": 500.0},
            })
            rel_before = wm._places["1:tree:10555"].reliability
            sp_before = wm._species["1:species:Ficus mucuso"].phenology_score
            # Mid-transit abort after walking only 25m of 500m
            wm.record_choice(1, 9.0, {"phase": "day", "zoneKey": "sec:0,0", "x": 0.0, "z": 0.0, "options": [tree_opt]}, 0)
            wm.observe_outcome(1, 9.03, {
                "phase": "day", "zoneKey": "sec:0,0", "x": 25.0, "z": 0.0, "ended": "not-possible", "endedAction": "travel", "stimuli": [],
                "bioDelta": {"dDrive": -0.02, "dEnergy": -0.01, "dWater": 0.0, "dInjury": 0.0, "dStress": 0.0, "dVigilance": 0.0, "dDominance": 0.0, "dtH": 0.03, "movedM": 25.0},
            })
            self.assertEqual(wm._places["1:tree:10555"].empty_hits, 0, "Mid-transit not-possible must NOT mark ripe tree empty")
            self.assertEqual(wm._places["1:tree:10555"].reliability, rel_before)
            self.assertEqual(wm._species["1:species:Ficus mucuso"].phenology_score, sp_before)

            # Bug 6 edge cases:
            # (a) departPersist ended="nobody-came" at 5m/500m preserves tree reliability & visits
            visits_before = wm._places["1:tree:10555"].visits
            wm.record_choice(1, 9.2, {"phase": "day", "zoneKey": "sec:0,0", "x": 0.0, "z": 0.0, "options": [tree_opt]}, 0)
            wm.observe_outcome(1, 9.25, {
                "phase": "day", "zoneKey": "sec:0,0", "x": 5.0, "z": 0.0, "ended": "nobody-came", "endedAction": "travel", "stimuli": [],
                "bioDelta": {"dDrive": -0.05, "dEnergy": -0.01, "dtH": 0.05, "movedM": 5.0},
            })
            self.assertEqual(wm._places["1:tree:10555"].visits, visits_before, "Mid-transit nobody-came must not penalize ripe tree")
            self.assertEqual(wm._places["1:tree:10555"].reliability, rel_before)

            # (b) Intraspecific injury during ripe-tree forage (dEnergy=0 under positive reserve) must NOT mark empty_crown
            wm.record_choice(1, 9.4, {"phase": "day", "zoneKey": "sec:0,0", "x": 0.0, "z": 0.0, "options": [tree_opt]}, 0)
            wm.observe_outcome(1, 9.8, {
                "phase": "day", "zoneKey": "sec:2,0", "x": 500.0, "z": 0.0, "ended": "over", "endedAction": "forage", "stimuli": [],
                "bioDelta": {"dDrive": -0.35, "dEnergy": 0.0, "dInjury": -0.15, "dtH": 0.4, "movedM": 500.0},
            })
            self.assertEqual(wm._places["1:tree:10555"].empty_hits, 0, "Injury during ripe-tree forage must NOT mark empty_crown")

            # (c) crop-finished AFTER a real fruit meal (dEnergy=+0.15) marks crown depleted while recording fruiting=True for Species phenology
            tree_opt2 = {**tree_opt, "targetId": 10556, "targetName": "Mimusops#10556", "species": "Mimusops"}
            wm.record_choice(1, 9.85, {"phase": "day", "zoneKey": "sec:0,0", "x": 0.0, "z": 0.0, "options": [tree_opt2]}, 0)
            wm.observe_outcome(1, 9.95, {
                "phase": "day", "zoneKey": "sec:2,0", "x": 500.0, "z": 0.0, "ended": "crop-finished", "endedAction": "forage", "stimuli": [],
                "bioDelta": {"dDrive": 0.25, "dEnergy": 0.15, "dtH": 0.1, "movedM": 500.0},
            })
            self.assertEqual(wm._places["1:tree:10556"].empty_hits, 1)
            self.assertEqual(wm._species["1:species:Mimusops"].fruit_hits, 1)
            self.assertEqual(wm._species["1:species:Mimusops"].empty_hits, 0)
            self.assertGreater(wm._species["1:species:Mimusops"].phenology_score, 0.5)

            # Bug 7: Distant heard-only stranger pant-hoot (850m, strangersSeen=0) must NOT poison focal home sector
            rest_opt = {"idx": 0, "kind": "rest", "action": "rest", "targetId": -1, "targetKind": "self", "targetName": ""}
            wm.record_choice(1, 10.0, {"phase": "day", "zoneKey": "sec:1,1", "x": 250.0, "z": 250.0, "options": [rest_opt]}, 0)
            wm.observe_outcome(1, 10.2, {
                "phase": "day", "zoneKey": "sec:1,1", "x": 250.0, "z": 250.0,
                "strangersSeen": 0, "strangersHeard": 1,
                "stimuli": ["Heard 1 stranger pant-hoot from the north, 850 m away"],
                "bioDelta": {"dDrive": 0.0, "dEnergy": 0.0, "dWater": 0.0, "dInjury": 0.0, "dStress": 0.0, "dVigilance": 0.0, "dDominance": 0.0, "dtH": 0.2},
            })
            self.assertNotIn("1:zone:sec:1,1", wm._places, "Distant heard-only stranger must NOT stamp home sector as SHY hazard")
            # A nearby playback stamps the caller's sector.
            wm.record_choice(1, 10.3, {"phase": "day", "zoneKey": "sec:5,5", "x": 1170.0, "z": 1050.0, "options": [rest_opt]}, 0)
            wm.observe_outcome(1, 10.5, {
                "phase": "day", "zoneKey": "sec:5,5", "x": 1170.0, "z": 1050.0,
                "strangersSeen": 0, "strangersHeard": 1,
                "heardThreat": {"distM": 80.0, "zoneKey": "sec:6,5"},
                "stimuli": ["A stranger male pant-hooted from the east, about 80 m away"],
                "bioDelta": {"dDrive": -0.1, "dEnergy": 0.0, "dWater": 0.0, "dInjury": 0.0, "dStress": -0.1, "dVigilance": 0.0, "dDominance": 0.0, "dtH": 0.2},
            })
            self.assertNotIn("1:zone:sec:5,5", wm._places)
            self.assertEqual(wm._places["1:zone:sec:6,5"].hazard_tag, "stranger")

            # Bug 8: woke_from_night consolidation preserves dawn Episode da_phasic & delta_aversive, honors sleepH=0.0 (no SHY consolidation!), and avoids double recovery
            cons_before_0h = wm.consolidations
            wm.record_choice(2, 23.0, {"phase": "night", "zoneKey": "sec:0,0", "x": 0.0, "z": 0.0, "options": [rest_opt]}, 0)
            wm.observe_outcome(2, 6.0, {
                "phase": "dawn", "zoneKey": "sec:0,0", "x": 0.0, "z": 0.0,
                "stimuli": ["A snake lies still 3 m north"], "acute": 0.90, "stress": 0.70,
                "bioDelta": {"dDrive": -0.50, "dEnergy": 0.0, "dWater": 0.0, "dSleep": 0.0, "dInjury": 0.0, "dStress": -0.2, "dVigilance": 0.0, "dDominance": 0.0, "dtH": 7.0},
                "boutIntegral": {"dtH": 7.0, "sleepH": 0.0},
            })
            res_ep = wm.conn.execute("MATCH (e:Episode) WHERE e.chimp_id = 2 RETURN e.da_phasic, e.delta_aversive")
            ep_row = res_ep.get_next()
            res_ep.close()
            self.assertLess(float(ep_row[0]), -0.1, "woke_from_night must NOT zero Episode.da_phasic")
            self.assertGreater(float(ep_row[1]), 0.4, "woke_from_night must NOT zero Episode.delta_aversive")
            self.assertGreater(wm.bio_layer.get(2).allostatic_load, 0.12, "sleepH=0.0 under stress must NOT drop allostatic_load")
            self.assertEqual(wm.consolidations, cons_before_0h, "sleepH=0.0 must NOT trigger overnight SHY consolidation")

            # Explicit None/NaN defensive handling in LadybugWorldModel and BioPlasticityLayer
            wm.record_choice(5, 10.0, {"phase": "day", "zoneKey": "sec:0,0", "x": 0.0, "z": 0.0, "options": [rest_opt]}, 0)
            wm.observe_outcome(5, 10.5, {
                "phase": "day", "zoneKey": "sec:0,0", "x": None, "z": None, "stimuli": [],
                "bioDelta": {"dDrive": None, "dEnergy": float("nan"), "dtH": 0.5, "movedM": None},
            })
            self.assertTrue(math.isfinite(wm.bio_layer.get(5).da_phasic))
            self.assertTrue(math.isfinite(wm.bio_layer.get(5).ema_d_drive))

            # Verify no double recovery on normal 8h sleep wake: compare chimp 3 via observe_outcome vs standalone BioPlasticityLayer.update
            standalone = BioPlasticityLayer(BioPlasticityConfig(enabled=True))
            wm.bio_layer.get(3).allostatic_load = 0.60
            standalone.get(3).allostatic_load = 0.60
            wake_bio = {
                "phase": "dawn", "stage": "adult", "zoneKey": "sec:0,0", "x": 0.0, "z": 0.0,
                "stress": 0.10, "acute": 0.0, "affiliation": 0.4, "energyDeficit": 0.0, "deficit": 0.0, "injury": 0.0,
                "stimuli": [], "bioDelta": {"dDrive": 0.2, "dtH": 8.0}, "boutIntegral": {"dtH": 8.0, "sleepH": 8.0},
            }
            wm.record_choice(3, 22.0, {"phase": "night", "zoneKey": "sec:0,0", "x": 0.0, "z": 0.0, "options": [rest_opt]}, 0)
            wm.observe_outcome(3, 6.0, wake_bio)
            standalone.update(3, 6.0, wake_bio)
            self.assertAlmostEqual(wm.bio_layer.get(3).allostatic_load, standalone.get(3).allostatic_load, places=5, msg="woke_from_night must not double-recover allostatic_load")

            # Bug 12: SME requires outranks_self in m2 -> alpha (rank=1) vs subordinate (rank=5) must score < 0.70
            sub_opt = {"idx": 0, "kind": "contest", "action": "charge", "targetId": 70, "targetKind": "chimp", "targetName": "Sub70", "rankOrder": 5, "isAlpha": False}
            wm.record_choice(4, 10.0, {"phase": "day", "zoneKey": "sec:0,0", "x": 0.0, "z": 0.0, "options": [sub_opt]}, 0)
            wm.observe_outcome(4, 10.2, {
                "phase": "day", "zoneKey": "sec:0,0", "x": 0.0, "z": 0.0, "stimuli": [],
                "lastConflict": {"won": False, "timeH": 10.1, "opponentId": 70},
                "bioDelta": {"dDrive": -0.4, "dEnergy": 0.0, "dWater": 0.0, "dInjury": -0.1, "dStress": -0.2, "dVigilance": 0.0, "dDominance": -0.1, "dtH": 0.2},
                "thirdPartyEvents": [{"actorId": 70, "actorName": "Sub70", "action": "coalition", "targetId": 71, "targetName": "Ally71", "relType": "SUPPORTED", "actorRank": 5, "targetRank": 8}],
            })
            sc_alpha, _ = wm.sme_proxy_hazard_score(4, 71, focal_rank=1)
            self.assertLess(sc_alpha, 0.70, f"Subordinate rival must NOT trigger SME >= 0.70 for alpha (got {sc_alpha})")
        finally:
            wm.close()

        # Bug 9: BioPlasticityLayer reads BodyPercept.deficit for energetic allostatic load
        layer = BioPlasticityLayer(BioPlasticityConfig(enabled=True))
        for h in range(48):
            layer.update(1, float(h), {
                "stage": "adult", "stress": 0.25, "acute": 0.0, "affiliation": 0.2,
                "energyDeficit": 0.16, "deficit": 0.90, "injury": 0.0, "bioDelta": {"dDrive": 0.0, "dtH": 1.0},
            })
        self.assertGreater(layer.get(1).allostatic_load, 0.25, "High BodyPercept.deficit must build allostatic_load above floor")

        # Bug 13 (Py): enforce_packet_token_budget strictly <= 256 on 16- and 20-option dense menus
        for n_opts in (14, 16, 20):
            pkt_dense = _make_dense_packet(n_opts=n_opts)
            pkt_dense["state"]["act"] = "Go to food"
            pkt_dense["state"]["graph_mem"] = "known:Ficus#10042(+5,200m); ripe:Ficus(90%); hazard:viper(2h ago)"
            enforce_packet_token_budget(pkt_dense, PACKET_V2_MAX_TOKENS)
            tok = estimate_packet_tokens(pkt_dense)
            self.assertLessEqual(tok, PACKET_V2_MAX_TOKENS, f"Dense {n_opts}-opt packet exceeded 256: {tok}")
            self.assertEqual(len(pkt_dense["questions"]["action"]["criteria"]), n_opts)


if __name__ == "__main__":
    unittest.main()
