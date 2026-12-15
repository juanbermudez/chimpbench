"""
ChimpBench v12 Mandatory Pre-GPU CPU Unit-Test Suite (§7.4 Gates 1, 3, 4, 5, 6, 7, 8).

Verifies every neurosymbolic, digesta, anti-exploit, token-budget, state-gated memory,
train/serve parity, and end-to-end --smoke-cpu invariant strictly on CPU ($0 GPU spend).
"""
from __future__ import annotations

import json
from pathlib import Path
import random
import subprocess
import sys
import tempfile
import threading
import time
import unittest
from urllib import request as urlreq

sys.path.insert(0, str(Path(__file__).resolve().parent))

from bio_memory import (
    BioPlasticityConfig,
    BioPlasticityLayer,
    ChimpBioState,
    FORBIDDEN_DUPLICATE_SIM_STATES,
    PERSISTENT_STATE_FIELDS,
    compute_attention_weights,
)
from d1_rl import (
    V12_CRITIC_COST_WEIGHTS,
    _OPT_KINDS,
    _opt_feat,
    aggregate_telemetry,
    compute_critic_advantages,
    compute_v12_bout_cost_rate,
    compute_v12_instant_cost_rate,
)
from ladybug_memory import (
    LadybugMemoryConfig,
    LadybugWorldModel,
    PACKET_V2_MAX_TOKENS,
    _PlaceCache,
    _is_fig_species,
    enforce_packet_token_budget,
    estimate_packet_tokens,
)
from serve_d1_v12 import D1V12Service, create_server

REPO_ROOT = Path(__file__).resolve().parents[2]


class TestV12Framework(unittest.TestCase):
    # ------------------------------------------------------------------
    # Gate 1: Frozen protocol boundary intact
    # ------------------------------------------------------------------
    def test_protocol_hash_unchanged(self) -> None:
        diff = subprocess.check_output(
            ["git", "diff", "--name-only", "src/sim", "src/field", "src/compare", "data/targets.json"],
            cwd=str(REPO_ROOT),
            text=True,
        ).strip()
        self.assertEqual(diff, "", f"Frozen protocol files modified: {diff}")
        # Verify FORBIDDEN_DUPLICATE_SIM_STATES has zero overlap with ChimpBioState / PERSISTENT_STATE_FIELDS
        self.assertEqual(len(PERSISTENT_STATE_FIELDS), 5)
        state_fields = set(ChimpBioState.__dataclass_fields__.keys())
        self.assertEqual(state_fields & FORBIDDEN_DUPLICATE_SIM_STATES, set())

    # ------------------------------------------------------------------
    # Gate 3: Exact M6-W50 digesta frugivory monotonicity (drupe & fig > fallback)
    # ------------------------------------------------------------------
    def test_digesta_frugivory_monotonicity(self) -> None:
        # Exact M6-W50.json food physics (§2.1): drupe (1.7993), fig (1.2693), fallback (1.0657), meat (4.3478), milk (5.4054)
        e_day = 1800.0
        foods = {
            "drupe": {"fast_kcal_30m": 5.40 * 30, "density": 1.7993, "hind": 0.45},
            "fig": {"fast_kcal_30m": 5.33 * 30, "density": 1.2693, "hind": 0.55},
            "fallback": {"fast_kcal_30m": 1.62 * 30, "density": 1.0657, "hind": 0.25},
            "meat": {"fast_kcal_30m": 6.70 * 30, "density": 4.3478, "hind": 0.00},
            "milk": {"fast_kcal_30m": 2.50 * 30, "density": 5.4054, "hind": 0.00},
        }
        rates: dict[str, float] = {}
        c_bulks: dict[str, float] = {}
        for name, f in foods.items():
            fast_buf = f["fast_kcal_30m"] / e_day
            c_buf = max(0.0, 1.25 - fast_buf) ** 2
            gut_fill = 0.72
            c_bulk = gut_fill * max(0.0, 1.0 - f["density"] / 1.25)
            c_bulks[name] = c_bulk
            bio = {
                "energyDeficit": 0.0,
                "deficit": 0.0,
                "needKcal": 0.0,
                "fastBufDays": fast_buf,
                "cBuf": c_buf,
                "gutFill": gut_fill,
                "gutDensity": f["density"],
                "cBulk": c_bulk,
                "hindFill": f["hind"],
                "waterDeficit": 0.0,
                "sleepDebt": 0.0,
                "thermalDebt": 0.0,
                "injury": 0.0,
                "loneliness": 0.0,
                "stress": 0.0,
                "affiliation": 0.35,
                "vigilanceDebt": 0.0,
                "subTension": 0.0,
                "arousalTension": 0.0,
                "proceptiveTension": 0.0,
                "borderStaleness": 0.0,
                "daylight": 1.0,
                "inArborealNest": False,
            }
            bi = {
                "dtH": 0.5,
                "ticks": 120,
                "energyDefH": 0.0,
                "deficitH": 0.0,
                "needKcalH": 0.0,
                "cBufH": c_buf * 0.5,
                "cBulkH": c_bulk * 0.5,
                "cHindH": max(0.0, f["hind"] - 0.70) * 0.5,
                "hindFillH": f["hind"] * 0.5,
                "waterDefH": 0.0,
                "sleepDebtH": 0.0,
                "thermalDebtH": 0.0,
                "injuryH": 0.0,
                "lonelinessH": 0.0,
                "stressH": 0.0,
                "affilDefH": 0.0,
                "vigilanceH": 0.0,
                "dominanceH": 0.0,
                "subTensionH": 0.0,
                "arousalTensionH": 0.0,
                "proceptiveH": 0.0,
                "borderStalenessH": 0.0,
                "nightExposedH": 0.0,
                "sleepH": 0.0,
            }
            rate, dt = compute_v12_bout_cost_rate(bio, bi, V12_CRITIC_COST_WEIGHTS)
            inst = compute_v12_instant_cost_rate(bio, V12_CRITIC_COST_WEIGHTS)
            self.assertAlmostEqual(rate, inst, places=6)
            self.assertAlmostEqual(dt, 0.5, places=6)
            rates[name] = rate

        self.assertEqual(c_bulks["drupe"], 0.0)
        self.assertEqual(c_bulks["fig"], 0.0)
        self.assertEqual(c_bulks["meat"], 0.0)
        self.assertEqual(c_bulks["milk"], 0.0)
        self.assertGreater(c_bulks["fallback"], 0.0)
        self.assertLess(rates["drupe"], rates["fallback"])
        self.assertLess(rates["fig"], rates["fallback"])
        self.assertLess(rates["meat"], rates["fallback"])

    # ------------------------------------------------------------------
    # Gate 4: Zero perverse escape invariants & non-negative c(s_bio) >= 0 across 10,000 random states
    # ------------------------------------------------------------------
    def test_zero_perverse_escape_invariants(self) -> None:
        rng = random.Random(20261214)
        for i in range(10000):
            bio = {
                "energyDeficit": rng.uniform(0.0, 1.5),
                "fastBufDays": rng.uniform(-0.5, 3.0),
                "gutFill": rng.uniform(0.0, 1.0),
                "gutDensity": rng.uniform(0.5, 5.5),
                "hindFill": rng.uniform(0.0, 1.0),
                "waterDeficit": rng.uniform(0.0, 2.0),
                "sleepDebt": rng.uniform(0.0, 1.5),
                "thermalDebt": rng.uniform(0.0, 1.0),
                "injury": rng.uniform(0.0, 1.0),
                "loneliness": rng.uniform(0.0, 1.0),
                "stress": rng.uniform(0.0, 1.0),
                "affiliation": 1.0 if i == 0 else rng.uniform(0.0, 1.0),
                "vigilanceDebt": rng.uniform(0.0, 1.0),
                "subTension": rng.uniform(0.0, 1.0),
                "arousalTension": rng.uniform(0.0, 1.0),
                "proceptiveTension": rng.uniform(0.0, 1.0),
                "borderStaleness": rng.uniform(0.0, 1.0),
                "daylight": 0.0 if (i % 3 == 0) else 1.0,
                "inArborealNest": bool(i % 2 == 0),
            }
            bio["deficit"] = 0.0
            bio["needKcal"] = 0.0
            bio["cBuf"] = max(0.0, 1.25 - bio["fastBufDays"]) ** 2
            bio["cBulk"] = bio["gutFill"] * max(0.0, 1.0 - bio["gutDensity"] / 1.25)
            c = compute_v12_instant_cost_rate(bio, V12_CRITIC_COST_WEIGHTS)
            self.assertGreaterEqual(c, 0.0, f"Negative instant cost rate at trial {i}: {c}")

        # Verify 21-kind _OPT_KINDS and split is_nest*is_night vs is_rest*is_night vs is_nurse*is_night*is_infant
        self.assertEqual(len(_OPT_KINDS), 21)
        for k in ("court", "nurse", "hunt", "call", "go_home", "back_ally_or_defend"):
            self.assertIn(k, _OPT_KINDS)
        bio_night = {"stage": "infant", "daylight": 0.0, "phase": "night", "cBuf": 0.0, "cBulk": 0.0}
        f_nest = _opt_feat(bio_night, {"kind": "nest", "action": "nest", "targetKind": "zone"})
        f_rest = _opt_feat(bio_night, {"kind": "rest", "action": "rest", "targetKind": "self"})
        f_nurse = _opt_feat(bio_night, {"kind": "nurse", "action": "nurse", "targetKind": "chimp"})
        # is_nest*is_night, is_rest*is_night, is_nurse*is_night*is_infant sit at indices -8, -7, -6
        self.assertEqual(f_nest[-8], 1.0)
        self.assertEqual(f_nest[-7], 0.0)
        self.assertEqual(f_rest[-8], 0.0)
        self.assertEqual(f_rest[-7], 1.0)
        self.assertEqual(f_nurse[-6], 1.0)

    # ------------------------------------------------------------------
    # Gate 5: 1,000 worst-case packets <= 256 tokens & >= 95% memory survival
    # ------------------------------------------------------------------
    def test_token_budget_memory_survival(self) -> None:
        rng = random.Random(42)
        max_tok = 0
        survived = 0
        n_total = 1000
        for i in range(n_total):
            sc = i % 4
            if sc < 2:
                crit = {
                    f"c{k}": lbl
                    for k, lbl in enumerate([
                        "Rest here",
                        "Feed in fruit tree",
                        "Go to fruit tree (6 trees, 95m)",
                        "Drink water",
                        "Groom a companion",
                        "Go to caller",
                        "Border patrol",
                        "Keep away from danger",
                    ])
                }
            elif sc == 2:
                tags = ["[E+19%,85%]", "[sp:E+16%]", "[dry 6h]", "[E+14%,72%]", "[sp:E+15%]", "[E+22%,91%]", "[dry 3h]", "[haz:viper]"]
                crit = {f"c{k}": f"Ficus#{100100 + k} ({40 + rng.randint(0, 350)}m,420k/h,72%r) {tags[k]}" for k in range(8)}
            else:
                tags = ["[ally,str-14%,rec+]", "[rival,str+24%]", "[proxy:Bala]", "[call+75%]", "[ally,pat3]", "[vol]"]
                names = ["Mosi", "Bala", "Kofi", "Zuri", "Tano", "Lela"]
                crit = {f"c{k}": f"Groom {names[k]} ({4 + k * 4}m) {tags[k]}" for k in range(6)}

            pkt = {
                "version": "chimp-v2",
                "state": {
                    "me": "Kato, adult male, r2/14, excited, w/infant",
                    "body": "res +12%, gut 64%, hind 42%, wat -1.2%, slp 38%, awk 5.2h, clk 0.8+, lonely 44%, str 48%, aff 22%, arous 61%",
                    "now": "day 10:15, rain, 24C, party 5(3M), border, strangers 2s/1h" if sc == 1 else "dawn 06:45, clear, 21C, party 6(3M), fruit high",
                    "act": "Go to a fruit tree",
                    "doing": "Foraged in Ficus mucuso for 18 min (crop-finished)",
                    "why": "heard stranger pant-hoot from northeast",
                    "events": ["Heard 2 strangers pant-hoot from northeast, 140 m away", "A snake lies still 9 m north"],
                    "near": [
                        "Mosi(ally,M,alpha,4m,forage,grmBy)",
                        "Bala(rival,M,r3,11m,display,tense)",
                        "Zuri(community,F,r4,16m,groom,swollen)",
                        "Tano(ally,M,r5,24m,travel,leaving)",
                    ],
                    "mem": ["Groomed with Mosi 25 min ago"],
                    "graph_mem": "haz:viper(4h); ally:Mosi(str-14%,pat3)" if sc == 1 else "dawn:Ficus#412(E+19%,180m); sp:Uvar(E+16%)",
                },
                "questions": {
                    "action": {
                        "type": "choice",
                        "instructions": "Choose the chimpanzee activity next." if sc < 2 else "Choose the target for this activity.",
                        "criteria": dict(crit),
                    },
                },
            }
            orig_keys = list(crit.keys())
            enforce_packet_token_budget(pkt, PACKET_V2_MAX_TOKENS)
            tok = estimate_packet_tokens(pkt)
            max_tok = max(max_tok, tok)
            self.assertLessEqual(tok, PACKET_V2_MAX_TOKENS)
            self.assertEqual(list(pkt["questions"]["action"]["criteria"].keys()), orig_keys)
            has_gm = bool(pkt["state"].get("graph_mem"))
            has_tag = any("[" in str(v) and str(v).endswith("]") for v in pkt["questions"]["action"]["criteria"].values())
            if has_gm or has_tag:
                survived += 1

        rate = survived / n_total
        self.assertLessEqual(max_tok, PACKET_V2_MAX_TOKENS)
        self.assertGreaterEqual(rate, 0.95, f"memory_survived_budget_rate={rate:.4f} < 0.95")

    # ------------------------------------------------------------------
    # Gate 6: State-gated outcome memory (0-ep zero prior, non-Ficus, dEFast closure,
    #         pfc_weight fear renewal & attention shift, Lonsdorf age < 8, FORBIDDEN states)
    # ------------------------------------------------------------------
    def test_state_gated_outcome_memory(self) -> None:
        wm = LadybugWorldModel(LadybugMemoryConfig(mode="context", sym_lambda=0.0, bio_plasticity=True))
        try:
            # 1. Zero prior at 0 episodes
            base_pkt = {
                "version": "chimp-v2",
                "state": {"me": "Kato, adult male, r2/10", "body": "res +10%, gut 40%", "now": "day 09:00, clear, 22C, party 4(2M)"},
                "questions": {
                    "action": {
                        "type": "choice",
                        "instructions": "Choose the target for this activity.",
                        "criteria": {"c0": "Ficus mucuso (120m)", "c1": "Uvariopsis congensis (180m)"},
                    },
                },
            }
            bio0 = {
                "chimpName": "Kato",
                "menuStage": "target",
                "stage": "adult",
                "sex": "male",
                "age": 20.0,
                "phase": "day",
                "hour": 9.0,
                "x": 100.0,
                "z": 100.0,
                "zoneKey": "sec:0,0",
                "options": [
                    {"idx": 0, "kind": "go_to_food", "action": "travel", "targetId": 100001, "targetKind": "tree", "targetName": "Ficus mucuso#100001", "species": "Ficus mucuso", "distM": 120.0, "targetX": 200.0, "targetZ": 100.0},
                    {"idx": 1, "kind": "go_to_food", "action": "travel", "targetId": 100002, "targetKind": "tree", "targetName": "Uvariopsis congensis#100002", "species": "Uvariopsis congensis", "distM": 180.0, "targetX": 280.0, "targetZ": 100.0},
                ],
                "stimuli": [],
            }
            _, psi0 = wm.augment_packet_and_prior(1, 9.0, base_pkt, bio0)
            self.assertEqual(psi0, [0.0, 0.0], "Must have strictly zero prior at 0 episodes")

            # 2. dEFast > 0.02 closes healthy fruit meal (even when dEnergy == 0.0!) AND Ficus never writes Species phenology
            self.assertTrue(_is_fig_species("Ficus mucuso"))
            self.assertFalse(_is_fig_species("Uvariopsis congensis"))
            wm.record_choice(1, 9.0, bio0, 0)
            wm.observe_outcome(
                1,
                9.5,
                {
                    **bio0,
                    "endedAction": "forage",
                    "ended": "arrived",
                    "bioDelta": {"dDrive": 0.02, "dEnergy": 0.0, "dEFast": 0.19, "dAffil": 0.0, "dWater": 0.0, "dInjury": 0.0, "dStress": 0.0, "dtH": 0.5, "movedM": 120.0},
                },
            )
            p_fig = wm._places["1:tree:100001"]
            self.assertGreaterEqual(p_fig.meal_hits, 1, "dEFast=0.19 > 0.02 must close healthy fruit meal")
            self.assertEqual(p_fig.empty_hits, 0)
            self.assertGreater(p_fig.ema_d_efast, 0.0)
            # Non-Ficus Janmaat guard: Ficus mucuso must NOT enter _species phenology!
            self.assertNotIn("1:species:Ficus mucuso", wm._species, "Ficus must NEVER write Species phenology")

            # Now feed in non-Ficus drupe -> MUST write Species phenology
            wm.record_choice(1, 10.0, bio0, 1)
            wm.observe_outcome(
                1,
                10.5,
                {
                    **bio0,
                    "endedAction": "forage",
                    "ended": "full",
                    "bioDelta": {"dDrive": 0.15, "dEnergy": 0.0, "dEFast": 0.16, "dAffil": 0.0, "dWater": 0.0, "dInjury": 0.0, "dStress": 0.0, "dtH": 0.5, "movedM": 180.0},
                },
            )
            self.assertIn("1:species:Uvariopsis congensis", wm._species, "Non-Ficus drupe MUST write Species phenology")

            # 3. Low pfc_weight raises eff_nogo (fear renewal) AND shifts graph_mem attention toward w_def hazards
            zp = _PlaceCache(
                key="1:zone:sec:1,1",
                chimp_id=1,
                entity_id=0,
                kind="zone",
                name="sec:1,1",
                x=250.0,
                z=250.0,
                visits=3,
                w_nogo=0.80,
                w_peak_nogo=0.80,
                w_ext=0.65,
                hazard_score=0.80,
                hazard_tag="viper",
                hazard_h=11.0,
                last_h=11.0,
            )
            wm._upsert_place(zp)
            # Calm high-PFC vs stressed low-PFC effective nogo & attention channel
            st_calm = wm.bio_layer.update(
                1, 12.0, {"stage": "adult", "stress": 0.05, "acute": 0.0, "affiliation": 0.5, "cBuf": 0.8, "phase": "dawn"}, live_threat_active=False
            )
            w_def_calm = st_calm.w_def
            eff_calm = max(0.0, zp.w_nogo - st_calm.pfc_weight * zp.w_ext)
            aug_calm, _ = wm.augment_packet_and_prior(
                1,
                12.0,
                base_pkt,
                {**bio0, "phase": "dawn", "hour": 6.5, "stress": 0.05, "acute": 0.0, "cBuf": 0.8, "zoneKey": "sec:1,1", "x": 250.0, "z": 250.0},
            )

            st_stress = wm.bio_layer.update(
                1, 12.2, {"stage": "adult", "stress": 0.90, "acute": 0.92, "affiliation": 0.0, "cBuf": 0.1, "nearBorder": True, "phase": "day"}, live_threat_active=True
            )
            eff_stress = max(0.0, zp.w_nogo - st_stress.pfc_weight * zp.w_ext)
            self.assertGreater(eff_stress, eff_calm + 0.10, "Low pfc_weight under acute stress must trigger fear renewal (higher eff_nogo)")
            self.assertGreater(st_stress.w_def, w_def_calm)
            self.assertEqual(st_stress.dominant_attention_channel, "defensive")
            aug_stress, _ = wm.augment_packet_and_prior(
                1,
                12.2,
                base_pkt,
                {**bio0, "phase": "day", "hour": 12.2, "stress": 0.90, "acute": 0.92, "nearBorder": True, "stimuli": ["A snake lies still 8 m north"], "zoneKey": "sec:1,1", "x": 250.0, "z": 250.0},
            )
            gm_stress = str(aug_stress["state"].get("graph_mem", ""))
            gm_calm = str(aug_calm["state"].get("graph_mem", ""))
            self.assertIn("haz:viper", gm_stress, f"Stressed low-PFC graph_mem must prioritize hazard: {gm_stress!r}")
            self.assertTrue(
                ("dawn:" in gm_calm) or ("ripe:" in gm_calm),
                f"Calm dawn high-PFC graph_mem should prioritize foraging cue: {gm_calm!r}",
            )

            # 4. Threat-gated lactating g_amyg boost
            bl = BioPlasticityLayer(BioPlasticityConfig())
            st_l_calm = bl.update(10, 1.0, {"stage": "adult", "lactating": True, "stress": 0.1, "acute": 0.05}, live_threat_active=False)
            st_nl_calm = bl.update(11, 1.0, {"stage": "adult", "lactating": False, "stress": 0.1, "acute": 0.05}, live_threat_active=False)
            self.assertAlmostEqual(st_l_calm.g_amyg, st_nl_calm.g_amyg, places=4, msg="Calm lactating g_amyg must NOT be unconditionally boosted")
            st_l_thr = bl.update(12, 1.0, {"stage": "adult", "lactating": True, "stress": 0.4, "acute": 0.6}, live_threat_active=True)
            st_nl_thr = bl.update(13, 1.0, {"stage": "adult", "lactating": False, "stress": 0.4, "acute": 0.6}, live_threat_active=True)
            self.assertGreater(st_l_thr.g_amyg, st_nl_thr.g_amyg, "Threat-gated lactating g_amyg must exceed non-lactating under threat")

            # 5. Lonsdorf age < 8 observational foraging updates w_go without inflating personal meal_hits
            wm.observe_outcome(
                99,
                14.0,
                {
                    "chimpName": "Bibi",
                    "stage": "infant",
                    "age": 3.0,
                    "phase": "day",
                    "hour": 14.0,
                    "x": 50.0,
                    "z": 50.0,
                    "zoneKey": "sec:0,0",
                    "stimuli": [],
                    "observedCarerTree": {"treeId": 100777, "species": "Uvariopsis congensis", "targetName": "Uvariopsis congensis#100777", "x": 55.0, "z": 55.0},
                },
            )
            obs_place = wm._places["99:tree:100777"]
            self.assertGreater(obs_place.w_go, 0.0)
            self.assertEqual(obs_place.meal_hits, 0, "Observational foraging must NOT inflate personal meal_hits")
            self.assertGreaterEqual(wm.episodes_observational, 1)
        finally:
            wm.close()

    # ------------------------------------------------------------------
    # Gate 7 (Python HTTP serving parity): serve_d1_v12.py loopback /status, /decide, /reset isolation
    # ------------------------------------------------------------------
    def test_serve_d1_v12_loopback_parity_and_reset_isolation(self) -> None:
        svc = D1V12Service(mock=True, eager_start=True)
        srv = create_server(svc, host="127.0.0.1", port=0)
        port = srv.server_address[1]
        th = threading.Thread(target=srv.serve_forever, daemon=True)
        th.start()
        base = f"http://127.0.0.1:{port}"
        try:
            with urlreq.urlopen(f"{base}/status", timeout=5) as r:
                st = json.loads(r.read().decode("utf-8"))
            self.assertTrue(st["ready"])
            self.assertEqual(st["mode"], "context")

            pkt = {
                "version": "chimp-v2",
                "state": {"me": "Kato, adult male, r1/10", "body": "res +10%, gut 50%", "now": "day 10:00, clear, 22C, party 4(2M)"},
                "questions": {"action": {"type": "choice", "instructions": "Choose the chimpanzee activity next.", "criteria": {"c0": "Rest here", "c1": "Feed in fruit tree"}}},
            }
            payload = {
                "worldSeed": 48,
                "generation": 1,
                "chimpId": 1,
                "stage": "kind",
                "timeH": 10.0,
                "packet": pkt,
                "bioMeta": {"chimpName": "Kato", "stage": "adult", "sex": "male", "age": 20.0, "phase": "day", "hour": 10.0, "x": 0.0, "z": 0.0, "zoneKey": "sec:0,0", "cBuf": 0.4, "fastBufDays": 0.6, "gutDensity": 1.8, "stimuli": [], "options": [{"idx": 0, "kind": "rest", "action": "rest", "targetId": -1, "targetKind": "self", "targetName": "", "distM": 0.0}, {"idx": 1, "kind": "eat_here", "action": "forage", "targetId": 100001, "targetKind": "tree", "targetName": "Ficus#100001", "distM": 0.0}]},
            }
            req = urlreq.Request(f"{base}/decide", data=json.dumps(payload).encode("utf-8"), headers={"Content-Type": "application/json"}, method="POST")
            with urlreq.urlopen(req, timeout=5) as r:
                ans = json.loads(r.read().decode("utf-8"))
            self.assertIn(ans["index"], (0, 1))
            self.assertEqual(len(ans["probabilities"]), 2)
            self.assertIn("bioTrace", ans)
            self.assertIn("pfcWeight", ans["bioTrace"])
            self.assertTrue(ans["bioTrace"]["memorySurvivedBudget"])

            # Reset clears graph state cleanly
            rreq = urlreq.Request(f"{base}/reset", data=json.dumps({"worldSeed": 99, "generation": 2}).encode("utf-8"), headers={"Content-Type": "application/json"}, method="POST")
            with urlreq.urlopen(rreq, timeout=5) as r:
                rst = json.loads(r.read().decode("utf-8"))
            self.assertTrue(rst["ok"])
            self.assertEqual(rst["worldSeed"], 99)
        finally:
            srv.shutdown()
            srv.server_close()
            svc.close()

    # ------------------------------------------------------------------
    # Gate 8: End-to-end autoresearch_v12.py --smoke-cpu (< 60s)
    # ------------------------------------------------------------------
    def test_smoke_cpu_v12(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            out_dir = Path(tmp) / "smoke_v12"
            t0 = time.monotonic()
            proc = subprocess.run(
                [sys.executable, str(Path(__file__).resolve().parent / "autoresearch_v12.py"), "--smoke-cpu", "--out-dir", str(out_dir)],
                cwd=str(REPO_ROOT),
                capture_output=True,
                text=True,
                timeout=120,
            )
            elapsed = time.monotonic() - t0
            self.assertEqual(proc.returncode, 0, f"--smoke-cpu failed:\nSTDOUT:\n{proc.stdout}\nSTDERR:\n{proc.stderr}")
            self.assertLess(elapsed, 60.0, f"--smoke-cpu took {elapsed:.1f}s >= 60s")
            report_path = out_dir / "campaign_v12_report.json"
            self.assertTrue(report_path.is_file(), "Missing campaign_v12_report.json")
            rep = json.loads(report_path.read_text(encoding="utf-8"))
            inv = rep["invariants"]
            self.assertEqual(inv["total_fallbacks"], 0)
            self.assertEqual(inv["max_waiting_rest_share"], 0.0)
            self.assertLessEqual(inv["max_packet_tokens"], PACKET_V2_MAX_TOKENS)
            self.assertGreaterEqual(inv["min_memory_survived_rate"], 0.90)
            self.assertLessEqual(inv["max_abs_init_corr"], 0.05)
            self.assertTrue(rep["final_sealed_summary"]["protocolHashMatch"])
            tel = rep.get("final_telemetry")
            self.assertIsInstance(tel, dict)
            for domain in ("foraging", "social", "territorial", "hunting", "matingAndRepro", "ontogeny", "systemHealth"):
                self.assertIn(domain, tel)


if __name__ == "__main__":
    unittest.main()
