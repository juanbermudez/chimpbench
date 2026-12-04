"""Unit and mock-Endor 0.9.0 end-to-end tests for training/v2/ ($0, no API calls)."""
from __future__ import annotations

from dataclasses import dataclass
import json
from pathlib import Path
import sys
import tempfile
import unittest

sys.path.insert(0, str(Path(__file__).resolve().parent))

import endor_eval
import endor_rl


@dataclass
class _FakeFuture:
    value: object

    def result(self) -> object:
        return self.value


class _FakeSteps:
    def __init__(self) -> None:
        self._q: list[tuple[_FakeFuture, _FakeFuture]] = []

    def add(self, fb: _FakeFuture, opt: _FakeFuture) -> list[tuple[object, object]]:
        self._q.append((fb, opt))
        if len(self._q) >= 2:
            a, b = self._q.pop(0)
            return [(a.result(), b.result())]
        return []

    def wait(self) -> list[tuple[object, object]]:
        out = [(a.result(), b.result()) for a, b in self._q]
        self._q.clear()
        return out


@dataclass
class _FakeFBOut:
    loss: float
    gpu_seconds: float = 0.05


@dataclass
class _FakePredOut:
    predictions: list[dict]
    gpu_seconds: float = 0.05


class _MockRun:
    def __init__(self, name: str, base_model: str, rank: int) -> None:
        self.name = name
        self.base_model = base_model
        self.rank = rank
        self.predict_calls = 0
        self.fb_calls = 0
        self.opt_calls = 0
        self.datums_seen = 0
        self.saved = False
        self.logged: list[dict] = []

    def __enter__(self) -> _MockRun:
        return self

    def __exit__(self, *_exc: object) -> None:
        pass

    def predict(self, rows: list[dict]) -> _FakeFuture:
        self.predict_calls += 1
        assert 1 <= len(rows) <= endor_rl.ENDOR_MAX_BATCH
        preds = []
        for r in rows:
            keys = list(r["questions"]["action"]["criteria"].keys())
            p = 1.0 / len(keys)
            preds.append({"answers": {"action": {"type": "choice", "choice": keys[0], "probabilities": {k: p for k in keys}}}})
        return _FakeFuture(_FakePredOut(predictions=preds))

    def forward_backward(self, batch: list[dict], loss_fn: str = "cross_entropy") -> _FakeFuture:
        assert loss_fn in ("cross_entropy", "brier")
        assert 1 <= len(batch) <= endor_rl.ENDOR_MAX_BATCH
        for d in batch:
            assert d["weight"] >= 0.0, "Endor weight must be >= 0"
            probs = list(d["target"]["probs"].values())
            assert all(x >= 0.0 for x in probs), "Endor probs must be >= 0"
            assert abs(sum(probs) - 1.0) < 1e-5, "Endor probs must sum to 1"
            assert endor_rl.estimate_packet_tokens(d) <= endor_rl.PACKET_V2_MAX_TOKENS
        self.fb_calls += 1
        self.datums_seen += len(batch)
        return _FakeFuture(_FakeFBOut(loss=1.234))

    def optim_step(self, learning_rate: float) -> _FakeFuture:
        assert learning_rate > 0
        self.opt_calls += 1
        return _FakeFuture({"step": self.opt_calls})

    def log(self, metrics: dict) -> None:
        self.logged.append(metrics)

    def save_checkpoint(self) -> _FakeFuture:
        self.saved = True
        return _FakeFuture(self.name)


class _MockCustomModels:
    def __init__(self) -> None:
        self.last_run: _MockRun | None = None
        self.promoted: list[tuple[str, str | None]] = []

    def create(self, name: str, base_model: str, rank: int = 16) -> _MockRun:
        self.last_run = _MockRun(name, base_model, rank)
        return self.last_run

    def promote(self, name: str, replace: str | None = None) -> None:
        self.promoted.append((name, replace))


class _MockEndorClient:
    def __init__(self) -> None:
        self.custom_models = _MockCustomModels()


class TestEndorV2Trainer(unittest.TestCase):
    def test_mpo_soft_target_reinforces_and_suppresses_on_simplex(self) -> None:
        p_old = [0.25, 0.25, 0.25, 0.25]
        q_pos = endor_rl.mpo_soft_target(p_old, chosen_idx=1, advantage=+2.0, eta=0.7)
        q_neg = endor_rl.mpo_soft_target(p_old, chosen_idx=1, advantage=-2.0, eta=0.7)

        self.assertAlmostEqual(sum(q_pos), 1.0, places=7)
        self.assertAlmostEqual(sum(q_neg), 1.0, places=7)
        self.assertTrue(all(x > 0 for x in q_pos))
        self.assertTrue(all(x > 0 for x in q_neg))
        self.assertGreater(q_pos[1], p_old[1])
        self.assertLess(q_neg[1], p_old[1])
        # Extreme advantages remain finite and simplex-valid
        q_ext = endor_rl.mpo_soft_target([0.99, 0.01], chosen_idx=0, advantage=-100.0, eta=1.0)
        self.assertAlmostEqual(sum(q_ext), 1.0, places=7)
        self.assertTrue(all(0.0 <= x <= 1.0 for x in q_ext))

    def test_awr_weight_non_negative_and_bounded(self) -> None:
        for adv in (-100.0, -5.0, 0.0, 1.0, 50.0):
            w = endor_rl.awr_weight(adv, beta=1.0, w_max=5.0)
            self.assertGreaterEqual(w, 0.0)
            self.assertLessEqual(w, 5.0)

    def test_spend_guard_enforces_hard_cap(self) -> None:
        guard = endor_rl.SpendGuard(max_usd=0.20, gpu_usd_per_hour=7.0, min_session_sec=60.0)
        guard.start_session()  # 60s @ $7/h = $0.1167 <= $0.20
        guard.check_before_call(est_gpu_sec=20.0)  # still within $0.20
        with self.assertRaises(endor_rl.BudgetExceededError):
            guard.check_before_call(est_gpu_sec=200.0)  # 200s @ $7/h = $0.389 > $0.20

    def test_endor_eval_dry_run_and_budget_guard(self) -> None:
        with tempfile.TemporaryDirectory() as td:
            p = Path(td) / "dev.jsonl"
            p.write_text(json.dumps({"state": {"me": "Tavuni"}, "questions": {"action": {"type": "choice", "instructions": "Pick", "criteria": {"c0": "Rest", "c1": "Feed"}}}}) + "\n")
            out = endor_eval.run_endor_eval(p, "dev", ["fastino/gliner2.5-decide", "mapika/decider-2b"], max_usd=0.5, dry_run=True)
            self.assertEqual(len(out), 2)
            self.assertTrue(all(r["dry_run"] for r in out))
            with self.assertRaises(RuntimeError):
                endor_eval.run_endor_eval(p, "dev", ["mapika/decider-2b"], max_usd=0.0, dry_run=True)

    def test_live_sdk_datum_and_row_validation(self) -> None:
        import endor  # type: ignore[import-not-found]
        q = {"type": "choice", "instructions": "Choose next.", "criteria": {"c0": "Rest", "c1": "Forage"}}
        d = {"state": {"me": "Tavuni"}, "question": q, "target": {"probs": {"c0": 0.4, "c1": 0.6}}, "weight": 1.0}
        sdk_d = endor_rl.to_sdk_datum(d, endor)
        self.assertEqual(sdk_d.weight, 1.0)
        row = endor_eval.to_endor_decision_row({"state": {"me": "Tavuni"}, "questions": {"action": q}, "labels": {"action": "c1"}})
        parsed = endor.data.to_row(row)
        self.assertEqual(parsed.labels["action"], "c1")
        # Live predict shape {"action": ChoiceAnswer(...)}
        ans = endor.ChoiceAnswer(type="choice", choice="c1", confidence=0.7, probabilities={"c0": 0.3, "c1": 0.7})
        probs = endor_rl.extract_prediction_probs({"action": ans}, ["c0", "c1"])
        self.assertAlmostEqual(probs[0], 0.3, places=6)
        self.assertAlmostEqual(probs[1], 0.7, places=6)

    def test_end_to_end_closed_loop_rl_against_real_node_vec_env(self) -> None:
        mock = _MockEndorClient()
        res = endor_rl.run_endor_rl(
            model_name="chimp-v2-test",
            base_model="mapika/decider-2b",
            rank=16,
            mode="mpo",
            worlds=2,
            burn_in_days=0.02,
            horizon_days=0.05,
            iterations=2,
            batch_size=32,
            max_usd=1.0,
            promote=True,
            replace_model="chimp-v1-old",
            client=mock,
            steps_cls=_FakeSteps,
        )
        run = mock.custom_models.last_run
        assert run is not None
        self.assertEqual(res["model"], "chimp-v2-test")
        self.assertEqual(len(res["history"]), 2)
        self.assertGreater(run.predict_calls, 0)
        self.assertGreater(run.fb_calls, 0)
        self.assertEqual(run.fb_calls, run.opt_calls)
        self.assertGreater(run.datums_seen, 20)
        self.assertTrue(run.saved)
        self.assertEqual(mock.custom_models.promoted, [("chimp-v2-test", "chimp-v1-old")])

    def test_v3_phase_centered_advantages_and_kl_base_anchor(self) -> None:
        # Day vs night returns with different means should each center around 0 separately
        trs = []
        for i in range(20):
            trs.append(endor_rl.Transition(0, i, "kind", 10.0, 2, 0, [0.5, 0.5], reward=0.1 + 0.01 * i, is_day=True))
            trs.append(endor_rl.Transition(0, 100 + i, "kind", 22.0, 2, 0, [0.5, 0.5], reward=1.0 + 0.01 * i, is_day=False))
        advs = endor_rl.compute_bout_advantages(trs, phase_center=True)
        day_mean = sum(advs[i] for i in range(len(trs)) if trs[i].is_day) / 20.0
        night_mean = sum(advs[i] for i in range(len(trs)) if not trs[i].is_day) / 20.0
        self.assertAlmostEqual(day_mean, 0.0, places=5)
        self.assertAlmostEqual(night_mean, 0.0, places=5)

        # KL-to-base anchor pulls soft target toward base_probs when advantage == 0
        q_anchored = endor_rl.mpo_soft_target([0.9, 0.1], 0, 0.0, eta=0.8, base_probs=[0.5, 0.5], kl_alpha=0.5)
        self.assertAlmostEqual(sum(q_anchored), 1.0, places=6)
        self.assertLess(q_anchored[0], 0.9)
        self.assertGreater(q_anchored[1], 0.1)

    def test_v3_flat_menu_end_to_end_closed_loop(self) -> None:
        mock = _MockEndorClient()
        res = endor_rl.run_endor_rl(
            model_name="chimp-v3-flat-test",
            base_model="mapika/decider-2b",
            rank=16,
            mode="mpo",
            worlds=2,
            burn_in_days=0.02,
            horizon_days=0.05,
            iterations=1,
            batch_size=32,
            flat_menu=True,
            kl_base_alpha=0.12,
            max_usd=1.0,
            client=mock,
            steps_cls=_FakeSteps,
        )
        self.assertTrue(res["flat_menu"])
        self.assertEqual(res["kl_base_alpha"], 0.12)
        self.assertEqual(len(res["history"]), 1)
        self.assertEqual(res["history"][0]["deaths"], 0)

    def test_v7_dagger_mode_end_to_end_closed_loop(self) -> None:
        mock = _MockEndorClient()
        res = endor_rl.run_endor_rl(
            model_name="chimp-v7-dagger-test",
            base_model="mapika/decider-2b",
            rank=16,
            mode="dagger",
            worlds=2,
            burn_in_days=0.02,
            horizon_days=0.05,
            iterations=1,
            batch_size=32,
            flat_menu=True,
            max_usd=1.0,
            client=mock,
            steps_cls=_FakeSteps,
        )
        self.assertEqual(res["mode"], "dagger")
        self.assertEqual(len(res["history"]), 1)
        self.assertGreater(res["history"][0]["trained_datums"], 0)
        self.assertEqual(res["history"][0]["deaths"], 0)


if __name__ == "__main__":
    unittest.main()
