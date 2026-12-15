"""Unit tests for training/v2/serve_d1.py and training/v2/record_web_replay.py (fast mock backend)."""
from __future__ import annotations

import json
from pathlib import Path
import sys
import tempfile
import threading
import unittest
from urllib.error import HTTPError
from urllib.request import Request, urlopen

sys.path.insert(0, str(Path(__file__).resolve().parent))

from record_web_replay import compute_d1_params_hash, record_replay
from serve_d1 import D1InferenceService, create_server


def _sample_item(chimp_id: int = 3, time_h: float = 1.25, stage: str = "kind") -> dict:
    return {
        "reqId": 1,
        "chimpId": chimp_id,
        "timeH": time_h,
        "tick": int(round(time_h * 240)),
        "stage": stage,
        "packet": {
            "version": "chimp-v2",
            "state": {
                "me": "Tavuni, adult male, alpha 1/7",
                "body": "res +12%, gut 45%, lonely 32%",
                "now": "day 07:45, clear, 22C, party 4(2M), fruit near",
            },
            "questions": {
                "action": {
                    "type": "choice",
                    "instructions": "Choose the chimpanzee activity next.",
                    "criteria": {
                        "c0": "Rest",
                        "c1": "Eat here",
                        "c2": "Go to food",
                    },
                }
            },
        },
        "bioMeta": {
            "chimpName": "Tavuni",
            "menuStage": stage,
            "sex": "male",
            "age": 27.0,
            "stage": "adult",
            "lactating": False,
            "hasDependentInfant": False,
            "swelling": 0.0,
            "isAlpha": True,
            "rankOrder": 1,
            "currentAction": "rest",
            "phase": "day",
            "hour": 7.75,
            "daylight": 0.9,
            "fruitNearby": 0.5,
            "x": 120.0,
            "z": -40.0,
            "zoneKey": "sec:0,-1",
            "partySize": 4,
            "partyAdultMales": 2,
            "nearBorder": False,
            "strangersSeen": 0,
            "strangersHeard": 0,
            "energyDeficit": 0.05,
            "relReserve": 0.12,
            "hunger": 0.45,
            "gutFill": 0.45,
            "waterDeficit": 0.02,
            "sleepDebt": 0.01,
            "thermalDebt": 0.0,
            "injury": 0.0,
            "loneliness": 0.32,
            "stress": 0.1,
            "vigilanceDebt": 0.1,
            "dominanceTerm": 0.0,
            "stimuli": [],
            "options": [
                {"idx": 0, "kind": "rest", "action": "rest", "targetId": -1, "targetKind": "self", "targetName": "", "distM": 0.0},
                {"idx": 1, "kind": "eat_here", "action": "forage", "targetId": 100005, "targetKind": "tree", "targetName": "Ficus mucuso#100005", "distM": 4.0, "species": "Ficus mucuso"},
                {"idx": 2, "kind": "go_to_food", "action": "travel", "targetId": 100012, "targetKind": "tree", "targetName": "Ficus natalensis#100012", "distM": 85.0, "species": "Ficus natalensis"},
            ],
        },
    }


class TestServeD1AndReplay(unittest.TestCase):
    def test_http_endpoints_and_cors(self) -> None:
        svc = D1InferenceService(mock=True, memory_mode="context", bio_plasticity=True, seed=11)
        svc.load_sync()
        server = create_server(svc, host="127.0.0.1", port=0)
        port = server.server_address[1]
        thread = threading.Thread(target=server.serve_forever, daemon=True)
        thread.start()
        try:
            base = f"http://127.0.0.1:{port}"

            # OPTIONS preflight CORS
            req_opt = Request(f"{base}/decide_batch", method="OPTIONS")
            with urlopen(req_opt) as resp:
                self.assertEqual(resp.status, 204)
                self.assertEqual(resp.headers.get("Access-Control-Allow-Origin"), "*")
                self.assertIn("POST", resp.headers.get("Access-Control-Allow-Methods", ""))

            # GET /status
            with urlopen(f"{base}/status") as resp:
                self.assertEqual(resp.status, 200)
                self.assertEqual(resp.headers.get("Access-Control-Allow-Origin"), "*")
                st = json.loads(resp.read().decode("utf-8"))
                self.assertTrue(st["ready"])
                self.assertEqual(st["phase"], "ready")
                self.assertEqual(st["identity"]["packetVersion"], "chimp-v2")
                self.assertEqual(st["identity"]["memoryMode"], "context")
                self.assertTrue(st["identity"]["bioPlasticity"])
                self.assertEqual(len(st["identity"]["sha256"]), 64)

            # POST /decide
            req_one = Request(
                f"{base}/decide",
                data=json.dumps(_sample_item(3, 1.0)).encode("utf-8"),
                headers={"Content-Type": "application/json"},
                method="POST",
            )
            with urlopen(req_one) as resp:
                ans = json.loads(resp.read().decode("utf-8"))
                self.assertIn(ans["index"], (0, 1, 2))
                self.assertEqual(ans["choice"], f"c{ans['index']}")
                self.assertEqual(len(ans["probabilities"]), 3)
                self.assertAlmostEqual(sum(ans["probabilities"]), 1.0, places=4)
                self.assertGreater(ans["inputTokens"], 0)
                self.assertIn("bioState", ans)
                self.assertIn("memorySummary", ans)

            # POST /decide_batch
            req_batch = Request(
                f"{base}/decide_batch",
                data=json.dumps({"items": [_sample_item(3, 1.5), _sample_item(7, 1.5)]}).encode("utf-8"),
                headers={"Content-Type": "application/json"},
                method="POST",
            )
            with urlopen(req_batch) as resp:
                res = json.loads(resp.read().decode("utf-8"))
                self.assertEqual(res["batchSize"], 2)
                self.assertEqual(len(res["answers"]), 2)
                self.assertEqual(res["answers"][0]["chimpId"], 3)
                self.assertEqual(res["answers"][1]["chimpId"], 7)

            # POST /reset
            req_reset = Request(
                f"{base}/reset",
                data=json.dumps({"seed": 211}).encode("utf-8"),
                headers={"Content-Type": "application/json"},
                method="POST",
            )
            with urlopen(req_reset) as resp:
                r = json.loads(resp.read().decode("utf-8"))
                self.assertTrue(r["ok"])
                self.assertEqual(r["status"]["memory"]["places"], 0)

            # Invalid payload returns 400
            req_bad = Request(
                f"{base}/decide",
                data=json.dumps({"chimpId": 1}).encode("utf-8"),
                headers={"Content-Type": "application/json"},
                method="POST",
            )
            with self.assertRaises(HTTPError) as ctx:
                urlopen(req_bad)
            self.assertEqual(ctx.exception.code, 400)
        finally:
            server.shutdown()
            server.server_close()
            svc.close()

    def test_record_web_replay_mock_smoke(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            out_path = Path(tmp) / "replay.json"
            bundle = record_replay(
                seed=211,
                days=0.05,
                mock=True,
                out_path=out_path,
                progress_every=0,
            )
            self.assertTrue(out_path.is_file())
            self.assertEqual(bundle["format"], "chimpbench-d1-replay-v1")
            self.assertEqual(bundle["seed"], 211)
            self.assertEqual(bundle["paramsHash"], compute_d1_params_hash())
            self.assertEqual(bundle["summary"]["fallbacks"], 0)
            self.assertEqual(bundle["identity"]["packetVersion"], "chimp-v2")
            self.assertTrue(bundle["identity"]["bioPlasticity"])
            self.assertGreater(len(bundle["decisions"]), 20)
            first = bundle["decisions"][0]
            for key in ("tick", "chimpId", "stage", "optionIndex", "action", "targetName", "memorySummary", "topProbs"):
                self.assertIn(key, first)


if __name__ == "__main__":
    unittest.main()
