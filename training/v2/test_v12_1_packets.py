from __future__ import annotations

from copy import deepcopy
import json
import os
from pathlib import Path
import random
import sys
import unittest

sys.path.insert(0, str(Path(__file__).resolve().parent))

from d1_rl import _OPT_KINDS, _opt_feat
from ladybug_memory import (
    LadybugMemoryConfig,
    LadybugWorldModel,
    _PeerCache,
    _PlaceCache,
    estimate_packet_tokens,
)


def packet(labels: list[str], stage: str) -> dict:
    return {
        "version": "chimp-v2",
        "state": {
            "me": "Nambalanga, adult female, r12/22, excited, w/infant, lact",
            "body": "aff 4%, str 3%, res +12%, gut 64%, hind 42%, wat -1.2%, slp 38%, awk 5.2h, clk 0.8+, lonely 44%, arous 61%",
            "now": "dawn 06:45, heavy rain, 24C, party 14(3M), fruit high, border, strangers 2s/1h",
            "act": "Go to a fruit tree",
            "doing": "Foraged in Ficus mucuso for 18 min",
            "why": "heard stranger pant-hoot from northeast",
            "events": ["Heard 2 strangers pant-hoot from northeast, 300 m away", "A snake lies still 4 m north"],
            "near": [
                "Nambalanga(ally,F,alpha,4m,forage,grmBy)",
                "Balangir(rival,M,r3,11m,display,tense)",
                "Zurilanga(community,F,r4,16m,groom,swollen)",
                "Tanoko(ally,M,r5,24m,travel,leaving)",
            ],
            "mem": ["Groomed with Nambalanga 25 min ago"],
        },
        "questions": {"action": {
            "type": "choice",
            "instructions": "Choose the target for this activity." if stage == "target" else "Choose the chimpanzee activity next.",
            "criteria": {f"c{i}": label for i, label in enumerate(labels)},
        }},
    }


def offline_count():
    from huggingface_hub import try_to_load_from_cache

    cached = os.environ.get("CHIMPBENCH_D1_TOKENIZER") or try_to_load_from_cache("LiquidAI/d1-Omni-2B", "tokenizer.json")
    if not isinstance(cached, str):
        return "conservative estimator (d1 tokenizer absent from offline cache)", estimate_packet_tokens

    from tokenizers import Tokenizer

    tokenizer = Tokenizer.from_file(cached)

    def count(pkt):
        payload = json.dumps(
            {"state": pkt["state"], "questions": pkt["questions"]},
            ensure_ascii=False, separators=(",", ":"),
        )
        return len(tokenizer.encode(payload, add_special_tokens=False).ids)

    return "cached d1-Omni-2B tokenizer", count


class TestV121Packets(unittest.TestCase):
    def setUp(self):
        self.wm = LadybugWorldModel(LadybugMemoryConfig(mode="context", compact_outcome_tags=True))
        self.addCleanup(self.wm.close)

    def populate_memory(self):
        for i in range(8):
            tid, pid = 100001 + i, 21 + i
            self.wm._upsert_place(_PlaceCache(
                key=f"1:tree:{tid}", chimp_id=1, entity_id=tid, kind="tree", name=f"Uvariopsis stand {i}",
                x=300 + 54 * i, z=114, visits=4, last_h=8.0, w_go=0.8,
                meal_hits=6 if i % 2 == 0 else 0, empty_hits=i % 2,
                last_empty_h=8.0 if i % 2 else -1e9, reliability=0.85, ema_d_efast=0.19,
            ))
            self.wm._upsert_peer(_PeerCache(
                key=f"1:peer:{pid}", chimp_id=1, peer_id=pid, name=f"Companion {i}", interactions=4,
                trust=0.75 if i % 2 == 0 else 0.0, threat=0.8 if i % 2 else 0.0,
                ema_d_stress_buf=0.24 if i % 2 else -0.14, last_h=8.0,
                patrols_together=3 if i % 2 == 0 else 0, call_joins=4, call_hits=3,
            ))
        self.wm.observe_outcome(1, 7.0, {"zoneKey": "sec:0,0", "stimuli": ["A snake lies still 4 m north"]})

    def test_row5_fractional_feature_and_symmetric_stage1_memory(self):
        self.populate_memory()
        fruit_idx = 1 + len(_OPT_KINDS) + 16
        fruit_positive = 0
        bio_cost = {"cBuf": 0.0, "cBulk": 0.0, "daylight": 1.0, "inArborealNest": False,
                    "loneliness": 0.0, "affiliation": 0.0}
        for size in range(1, 9):
            for count in range(size + 1):
                opt = {
                    "kind": "eat_here", "action": "forage", "groupSize": size, "fruitTreeCount": count,
                    "targetKind": "tree" if count == size else "self",
                }
                value = _opt_feat(bio_cost, opt, "kind")[fruit_idx]
                self.assertAlmostEqual(value, count / size)
                if count:
                    self.assertGreater(value, 0)
                    fruit_positive += 1
        self.assertEqual(fruit_positive, 36)

        base = packet(["4 fruit trees 615 vs leaves 130 k/h", "Groom a companion", "Go to caller"], "kind")
        opts = [
            {"kind": "eat_here", "groupSize": 8, "treeIds": [100001, 100002, 100003, 100004]},
            {"kind": "groom", "groupSize": 4, "peerIds": [21, 22, 23, 24]},
            {"kind": "keep_with_party", "groupSize": 2, "callerIds": [24, 25]},
        ]
        bio = {"options": opts, "zoneKey": "sec:8,8", "phase": "day", "hour": 13.0, "energyDeficit": 0.8}
        ref, psi = self.wm.augment_packet_and_prior(1, 8.5, base, bio, stage="kind")
        labels = list(ref["questions"]["action"]["criteria"].values())
        self.assertTrue(all(tag in labels[0] for tag in ("fed 2", "dry 2")), labels)
        self.assertTrue(all(tag in labels[1] for tag in ("allies 2", "rivals 2")), labels)
        self.assertIn("callers 2", labels[2])
        self.assertEqual(psi, [0.0] * 3)
        rng = random.Random(42)
        for _ in range(50):
            alt = deepcopy(bio)
            for opt, ids in zip(alt["options"], ("treeIds", "peerIds", "callerIds")):
                rng.shuffle(opt[ids])
                opt["targetId"] = opt[ids][0]
                opt["targetKind"] = "tree" if ids == "treeIds" else "chimp"
            permuted, perm_psi = self.wm.augment_packet_and_prior(1, 8.5, base, alt, stage="kind")
            self.assertEqual(json.dumps(permuted), json.dumps(ref))
            self.assertEqual(perm_psi, psi)
        print("row 5: fruit feature positive in 36/36 fruit-present menus; 50/50 Stage-1 memory permutations")

    def test_row5_token_budget_and_clause_survival_1000_worst_case_packets(self):
        self.populate_memory()
        source, count = offline_count()
        max_tokens = 0
        max_real = 0
        rng = random.Random(42)
        for i in range(1000):
            shape = i % 4
            stage = "kind" if shape < 2 else "target"
            if shape < 2:
                labels = [
                    "Rest here", "4 fruit trees 615 vs leaves 130 k/h", "Go to fruit tree (8 trees, 95m)",
                    "Drink water", "Build a nest or sleep", "Groom a companion", "Play with a companion",
                    "Go along with a companion", "Go back toward the middle of my range", "Border patrol",
                    "Keep away from danger",
                ]
                kinds = ["rest", "eat_here", "go_to_food", "drink", "nest", "groom", "play",
                         "keep_with_party", "go_home", "confront_strangers", "escape"]
                opts = [{"kind": kind, "groupSize": 1} for kind in kinds]
                opts[1].update(groupSize=5, treeIds=list(range(100001, 100005)))
                opts[2].update(groupSize=8, treeIds=list(range(100001, 100009)))
                opts[5].update(groupSize=4, peerIds=[21, 22, 23, 24])
                opts[6].update(groupSize=4, peerIds=[25, 26, 27, 28])
                opts[7].update(groupSize=2, callerIds=[21, 22])
            elif shape == 2:
                labels = [f"{420 + k}k/h Uvariopsis congensis {rng.randint(40, 390)}m (72%r,co+0.8)" for k in range(8)]
                opts = [{"kind": "go_to_food", "targetKind": "tree", "targetId": 100001 + k,
                         "distM": rng.randint(40, 390)} for k in range(8)]
            else:
                labels = [f"Groom {name} ({4 + 4 * k}m)" for k, name in enumerate(
                    ["Mosilanga", "Balangir", "Kofilan", "Zurilanga", "Tanoko", "Lelabali", "Ngalat", "Turalango"]
                )]
                opts = [{"kind": "groom", "targetKind": "chimp", "targetId": 21 + k, "distM": 4 + 4 * k} for k in range(8)]
            bio = {"options": opts, "phase": "dawn" if shape % 2 == 0 else "day", "hour": 6.45 if shape % 2 == 0 else 13.0,
                   "zoneKey": "sec:0,0", "energyDeficit": 0.65, "stress": 0.28, "nearBorder": True}
            aug, _ = self.wm.augment_packet_and_prior(1, 9.0, packet(labels, stage), bio, stage=stage)
            max_tokens = max(max_tokens, estimate_packet_tokens(aug))
            max_real = max(max_real, count(aug))
            self.assertLessEqual(estimate_packet_tokens(aug), 256)
            crit = aug["questions"]["action"]["criteria"]
            self.assertEqual(list(crit), [f"c{k}" for k in range(len(labels))])
            self.assertTrue(aug["state"]["body"].startswith("aff 4%, str 3%"))
            if shape == 2:
                for k, label in enumerate(crit.values()):
                    self.assertTrue(label.startswith(f"{420 + k}k/h "), label)
        attempted, survived = self.wm.memory_attempted, self.wm.memory_survived
        print(f"row 5: 1000 worst-case packets, max {max_tokens} budget tokens (estimator), max {max_real} tokens ({source}), "
              f"{survived}/{attempted} clauses retained")
        self.assertGreater(attempted, 1000)
        self.assertLessEqual(max_tokens, 256)
        self.assertGreaterEqual(survived / attempted, 0.95)

    def test_row6_survival_counts_individual_clauses(self):
        self.populate_memory()
        opt = {"kind": "eat_here", "groupSize": 4, "treeIds": list(range(100001, 100005))}
        bio = {"options": [opt], "zoneKey": "sec:0,0", "energyDeficit": 0.65}
        base = packet(["4 fruit trees 615 vs leaves 130 k/h"], "kind")
        base["state"] = {"body": "aff 4%, str 3%", "now": "day 10:00", "me": "Kato"}
        base["questions"]["action"]["instructions"] = "Pick activity."
        full, _ = self.wm.augment_packet_and_prior(1, 9.0, base, bio, stage="kind")
        full_attempted, full_survived = self.wm.memory_attempted, self.wm.memory_survived
        self.assertEqual(full_attempted, 4)
        self.assertEqual(full_survived, 4)
        self.wm.cfg.max_packet_tokens = estimate_packet_tokens(full) - 1
        self.wm.augment_packet_and_prior(1, 9.0, base, bio, stage="kind")
        self.assertEqual(self.wm.memory_attempted - full_attempted, 4)
        self.assertEqual(self.wm.memory_survived - full_survived, 3)
        self.assertFalse(self.wm.last_trace_info(1)["memorySurvivedBudget"])
        self.assertEqual(self.wm.summary()["memory_survived_budget_rate"], 0.875)

    def test_row6_tick_zero_hazards_and_extinction_gate(self):
        tagged = 0
        for i in range(100):
            zone = f"sec:{i % 10},{i // 10}"
            caller = f"sec:{i % 10 + (1 if i % 2 else -2)},{i // 10}"
            bio = {"zoneKey": zone, "heardThreat": {"distM": 300, "zoneKey": caller}}
            self.wm.observe_outcome(100 + i, 0.0, bio, stage="kind" if i % 2 else "target")
            place = self.wm._places.get(f"{100 + i}:zone:{caller}")
            tagged += bool(place and place.hazard_tag == "stranger" and place.hazard_h == 0.0)
            self.assertNotIn(f"{100 + i}:zone:{zone}", self.wm._places)
        self.assertGreaterEqual(tagged / 100, 0.95)
        for i, dist in enumerate((350.0, 350.01, 1000.0, 1000.01), start=220):
            bio = {"zoneKey": "sec:0,0", "heardThreat": {"distM": dist, "zoneKey": "sec:1,1"}}
            self.assertEqual(self.wm.is_threat_active(i, 0.0, bio), dist <= 1000)
            self.wm.observe_outcome(i, 0.0, bio)
            self.assertEqual(f"{i}:zone:sec:1,1" in self.wm._places, dist <= 350)

        zone = {"zoneKey": "sec:0,0"}
        self.wm.observe_outcome(1, 0.0, {**zone, "stimuli": ["A snake lies still 4 m north"]}, stage="target")
        place = self.wm._places["1:zone:sec:0,0"]
        self.assertEqual((place.hazard_tag, place.hazard_h), ("viper", 0.0))
        self.wm.observe_outcome(1, 0.5, zone)
        self.assertEqual(place.w_ext, 0.0)
        extinction_events = 0
        for i in range(1, 25):
            bio = {**zone, "heardThreat": {"distM": 1000, "zoneKey": "sec:5,0"}}
            before = place.w_ext
            self.wm.observe_outcome(1, 0.5 + i * 0.1, bio)
            extinction_events += place.w_ext > before
        self.assertEqual(extinction_events, 0)
        self.wm.observe_outcome(1, 3.0, zone)
        self.assertGreater(place.w_ext, 0.0)
        print(f"row 6: tick-zero caller sectors {tagged}/100, 4 m viper tagged, {extinction_events} live extinction events")

    def test_row6_three_male_patrol_and_received_grooming(self):
        stranger = {"kind": "confront_strangers", "action": "patrol", "targetId": 9, "targetKind": "chimp", "relation": "stranger"}
        bio = {"options": [stranger], "phase": "day", "groomedByPeerIds": [2, 9], "peerNames": {"2": "Ally", "3": "Companion"}}
        self.wm.observe_outcome(1, 0.0, bio, stage="kind")
        self.wm.observe_outcome(1, 0.0, bio, stage="target")
        self.wm.record_choice(1, 0.0, bio, 0)
        self.wm.observe_outcome(1, 0.75, {
            **bio, "coalitionPeerIds": [2, 3, 3, 9, 1],
            "bioDelta": {"dtH": 0.75, "dDrive": 0.1},
        })
        counts = [self.wm._peers[f"1:peer:{pid}"].patrols_together for pid in (2, 3, 9)]
        self.assertEqual(counts, [1, 1, 0])
        self.assertEqual(self.wm._peers["1:peer:2"].groom_recv, 1)
        self.assertEqual(self.wm._peers["1:peer:9"].groom_recv, 0)
        print(f"row 6: patrol credits {counts}, received grooming ally 1 / stranger 0")


if __name__ == "__main__":
    unittest.main()
