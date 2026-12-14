"""
Resume LiquidAI/d1-Omni-2B campaign from saved v8a-mpo-off/best_adapter (-0.2270, 10.1% groom, 0 deaths):
  1. v8b-zeroshot & v8b-mpo-context       (Ladybug v8.1 graph-as-context, delayed fruit-trip credit)
  2. v8c-mpo-fusion                       (Ladybug v8.1 neurosymbolic logit fusion + multi-question salience gate)
  3. v8-hc1-brier-fusion                  (GHN Brier calibration 0.25 + Ladybug fusion, calmer lr=2.5e-5)
  4. v8-hc2-multiday-sleep-fusion         (2.0d multi-day rollouts exercising overnight Cypher sleep consolidation)
  5. Head-to-head 15-min closed-loop threats + 7-day frozen sealed exam:
     2B v8a (no graph) vs 2B best Ladybug neurosymbolic champion (with persistent .lbdb chimp graphs!)
"""
from __future__ import annotations

from dataclasses import asdict
import json
from pathlib import Path
import time
from typing import Any

from autoresearch_v8 import append_ledger, passes_viability
from d1_omni_backend import D1OmniBackend
from d1_rl import run_closed_loop_threats, run_dev_eval, run_rl_training, run_sealed_eval
from ladybug_memory import LadybugMemoryConfig


def main() -> None:
    root = Path("artifacts/v8/campaign-2b")
    ledger = root / "ledger.jsonl"
    v8a_adapter = root / "v8a-mpo-off/best_adapter"
    assert v8a_adapter.exists(), f"Missing {v8a_adapter}"

    t0 = time.monotonic()
    backend = D1OmniBackend("LiquidAI/d1-Omni-2B", rank=16, alpha=32.0, device="cuda", seed=42)
    backend.load_adapter(v8a_adapter)

    # Track BOTH overall champion AND best Ladybug neurosymbolic champion
    v8a_dev_score = -0.2270
    best_lb_score = -1e9
    best_lb_id = ""
    best_lb_adapter: Path | None = None
    best_lb_cfg = LadybugMemoryConfig(mode="fusion", sym_lambda=0.35, use_neural_salience=True)

    def record(
        run_id: str,
        parent_id: str,
        axis: str,
        hyp: str,
        mem_cfg: LadybugMemoryConfig,
        dev: dict[str, Any],
        adapter: Path | None,
        extra: dict[str, Any] | None = None,
        is_ladybug: bool = True,
    ) -> bool:
        nonlocal best_lb_score, best_lb_id, best_lb_adapter, best_lb_cfg
        viable, reason = passes_viability(dev)
        s_dev = float(dev.get("tier1_score", -99.0))
        improved_lb = is_ladybug and viable and (best_lb_adapter is None or s_dev > best_lb_score)
        if improved_lb and adapter is not None:
            best_lb_score = s_dev
            best_lb_id = run_id
            best_lb_adapter = adapter
            best_lb_cfg = LadybugMemoryConfig(**asdict(mem_cfg))
        verdict = "KEEP" if improved_lb else ("EVAL" if adapter is None else f"DISCARD ({reason if not viable else 'no_gain'})")
        append_ledger(ledger, {
            "ts": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()),
            "run_id": run_id,
            "parent_id": parent_id,
            "model": "LiquidAI/d1-Omni-2B",
            "axis": axis,
            "hypothesis": hyp,
            "mem_cfg": asdict(mem_cfg),
            "dev": dev,
            "verdict": verdict,
            "best_lb_id": best_lb_id,
            "best_lb_tier1": round(best_lb_score, 4) if best_lb_score > -1e8 else None,
            **(extra or {}),
        })
        print(
            f"\n=== [{run_id}] verdict={verdict} dev_t1={s_dev:.4f} groom={dev.get('day_groom')} "
            f"km={dev.get('mean_daily_km')} deaths={dev.get('deaths')} rules={dev.get('graph',{}).get('policy_rules',0)} ===\n",
            flush=True,
        )
        return improved_lb

    # 1. v8b zero-shot within-lifetime lift on frozen v8a weights
    ctx_cfg = LadybugMemoryConfig(mode="context", sym_lambda=0.0)
    v8b_zs = run_dev_eval(backend, ctx_cfg, horizon_days=1.0, temperature=0.8)
    record("v8b-graph-ctx-zeroshot", "v8a-mpo-off", "ladybug_v8.1_context_zeroshot",
           "Zero-shot within-lifetime lift of v8.1 Ladybug graph-as-context on frozen 2B v8a weights",
           ctx_cfg, v8b_zs, None)

    # 2. v8b co-train (context-only, calm lr=3e-5)
    v8b_dir = root / "v8b-mpo-context"
    v8b_sum = run_rl_training(
        backend, ctx_cfg, v8b_dir,
        iters=4, worlds_per_iter=4, horizon_days=1.0, dev_horizon_days=1.0, dev_every=2,
        eta=0.65, kl_alpha_start=0.08, kl_alpha_end=0.03, lr=3e-5, train_batch_size=16,
        max_train_samples=768, seed=142,
    )
    v8b_best = v8b_dir / "best_adapter"
    if v8b_best.exists():
        backend.load_adapter(v8b_best)
    v8b_dev = run_dev_eval(backend, ctx_cfg, horizon_days=1.0, temperature=0.8)
    record("v8b-mpo-context", "v8a-mpo-off", "ladybug_v8.1_context_cotrain",
           "Co-train d1-Omni-2B with v8.1 Ladybug graph-as-context (delayed fruit-trip credit)",
           ctx_cfg, v8b_dev, v8b_best if v8b_best.exists() else v8b_dir / "latest_adapter",
           {"train_summary": v8b_sum})

    # 3. v8c neurosymbolic logit fusion + multi-question salience gate (starting from best of v8a/v8b)
    start_v8c = best_lb_adapter if (best_lb_adapter and best_lb_score >= v8a_dev_score - 0.02) else v8a_adapter
    backend.load_adapter(start_v8c)
    fus_cfg = LadybugMemoryConfig(mode="fusion", sym_lambda=0.35, use_neural_salience=True)
    v8c_zs = run_dev_eval(backend, fus_cfg, horizon_days=1.0, temperature=0.8)
    record("v8c-fusion-zeroshot", best_lb_id or "v8a-mpo-off", "ladybug_v8.1_fusion_zeroshot",
           "Zero-shot lift of Ladybug v8.1 neurosymbolic logit fusion (sym_lambda=0.35) + salience gate",
           fus_cfg, v8c_zs, None)

    v8c_dir = root / "v8c-mpo-fusion"
    v8c_sum = run_rl_training(
        backend, fus_cfg, v8c_dir,
        iters=4, worlds_per_iter=4, horizon_days=1.0, dev_horizon_days=1.0, dev_every=2,
        eta=0.65, kl_alpha_start=0.06, kl_alpha_end=0.03, lr=2.5e-5, train_batch_size=16,
        max_train_samples=768, seed=242,
    )
    v8c_best = v8c_dir / "best_adapter"
    if v8c_best.exists():
        backend.load_adapter(v8c_best)
    v8c_dev = run_dev_eval(backend, fus_cfg, horizon_days=1.0, temperature=0.8)
    record("v8c-mpo-fusion", best_lb_id or "v8a-mpo-off", "neurosymbolic_fusion_salience",
           "Co-train d1-Omni-2B with Ladybug v8.1 neurosymbolic logit fusion (0.35) + multi-question salience gate",
           fus_cfg, v8c_dev, v8c_best if v8c_best.exists() else v8c_dir / "latest_adapter",
           {"train_summary": v8c_sum})

    # 4. v8-hc1: GHN Brier calibration (0.25) + Ladybug fusion (sym_lambda=0.45)
    backend.load_adapter(best_lb_adapter or v8a_adapter)
    hc1_cfg = LadybugMemoryConfig(mode="fusion", sym_lambda=0.45, use_neural_salience=True)
    hc1_dir = root / "v8-hc1-brier-fusion"
    hc1_sum = run_rl_training(
        backend, hc1_cfg, hc1_dir,
        iters=4, worlds_per_iter=4, horizon_days=1.0, dev_horizon_days=1.0, dev_every=2,
        eta=0.70, kl_alpha_start=0.06, kl_alpha_end=0.02, lr=2.5e-5, train_batch_size=16,
        brier_weight=0.25, max_train_samples=768, seed=342,
    )
    hc1_best = hc1_dir / "best_adapter"
    if hc1_best.exists():
        backend.load_adapter(hc1_best)
    hc1_dev = run_dev_eval(backend, hc1_cfg, horizon_days=1.0, temperature=0.8)
    record("v8-hc1-brier-fusion", best_lb_id or "v8a-mpo-off", "ghn_brier_plus_ladybug_fusion",
           "Combine GHN Brier calibration (0.25) with Ladybug v8.1 fusion (sym_lambda=0.45) + salience gate",
           hc1_cfg, hc1_dev, hc1_best if hc1_best.exists() else hc1_dir / "latest_adapter",
           {"train_summary": hc1_sum})

    # 5. v8-hc2: Multi-day 2.0d rollouts (overnight Ladybug Cypher sleep consolidation!)
    backend.load_adapter(best_lb_adapter or v8a_adapter)
    hc2_cfg = LadybugMemoryConfig(**asdict(best_lb_cfg))
    hc2_dir = root / "v8-hc2-multiday-sleep"
    hc2_sum = run_rl_training(
        backend, hc2_cfg, hc2_dir,
        iters=3, worlds_per_iter=2, horizon_days=2.0, dev_horizon_days=1.0, dev_every=1,
        eta=0.70, kl_alpha_start=0.05, kl_alpha_end=0.02, lr=2.0e-5, train_batch_size=16,
        brier_weight=0.25, max_train_samples=768, seed=442,
    )
    hc2_best = hc2_dir / "best_adapter"
    if hc2_best.exists():
        backend.load_adapter(hc2_best)
    hc2_dev = run_dev_eval(backend, hc2_cfg, horizon_days=1.0, temperature=0.8)
    record("v8-hc2-multiday-sleep", best_lb_id or "v8a-mpo-off", "multiday_sleep_consolidation",
           "Multi-day 2.0d rollouts exercising overnight Ladybug Cypher sleep consolidation & hydration",
           hc2_cfg, hc2_dev, hc2_best if hc2_best.exists() else hc2_dir / "latest_adapter",
           {"train_summary": hc2_sum})

    # 6. Head-to-Head Final Evaluations: 2B v8a (no graph) vs 2B Ladybug Champion
    off_cfg = LadybugMemoryConfig(mode="off")
    print("\n=== Running Final Head-to-Head Threats + 7-Day Frozen Sealed (2B v8a vs 2B Ladybug Champion) ===\n", flush=True)

    backend.load_adapter(v8a_adapter)
    threats_v8a = run_closed_loop_threats(backend, off_cfg, temperature=0.4)
    (root / "threats_v8a_off.json").write_text(json.dumps(threats_v8a, indent=2), encoding="utf-8")
    sealed_v8a = run_sealed_eval(backend, off_cfg, days=7.0, temperature=0.8)
    (root / "sealed_7d_v8a_off.json").write_text(json.dumps(sealed_v8a, indent=2), encoding="utf-8")

    lb_adapter = best_lb_adapter or v8a_adapter
    backend.load_adapter(lb_adapter)
    threats_lb = run_closed_loop_threats(backend, best_lb_cfg, temperature=0.4)
    (root / "threats_ladybug_champion.json").write_text(json.dumps(threats_lb, indent=2), encoding="utf-8")
    sealed_lb = run_sealed_eval(
        backend, best_lb_cfg, days=7.0, temperature=0.8,
        persist_dir=root / "sealed_7d_ladybug_graphs",
    )
    (root / "sealed_7d_ladybug_champion.json").write_text(json.dumps(sealed_lb, indent=2), encoding="utf-8")

    final_report = {
        "model": "LiquidAI/d1-Omni-2B",
        "v8a_dev_tier1": v8a_dev_score,
        "best_ladybug_id": best_lb_id,
        "best_ladybug_dev_tier1": round(best_lb_score, 4),
        "best_ladybug_adapter": str(lb_adapter),
        "best_ladybug_cfg": asdict(best_lb_cfg),
        "threats_v8a_off": threats_v8a,
        "threats_ladybug_champion": threats_lb,
        "sealed_v8a_summary": {
            "protocolHashMatch": sealed_v8a.get("protocolHashMatch"),
            "deaths": sealed_v8a.get("deaths"),
            "decisions": sealed_v8a.get("decisions"),
            "fallbacks": sealed_v8a.get("fallbacks"),
            "summary": sealed_v8a.get("summary"),
        },
        "sealed_ladybug_summary": {
            "protocolHashMatch": sealed_lb.get("protocolHashMatch"),
            "deaths": sealed_lb.get("deaths"),
            "decisions": sealed_lb.get("decisions"),
            "fallbacks": sealed_lb.get("fallbacks"),
            "summary": sealed_lb.get("summary"),
            "graph": sealed_lb.get("graph"),
        },
        "elapsed_sec": round(time.monotonic() - t0, 2),
    }
    (root / "campaign_2b_report.json").write_text(json.dumps(final_report, indent=2), encoding="utf-8")
    print(json.dumps(final_report, indent=2), flush=True)


if __name__ == "__main__":
    main()
