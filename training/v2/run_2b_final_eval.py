"""
Final clean-VRAM LiquidAI/d1-Omni-2B pass:
  1. v8-hc2-multiday-sleep on top of our all-time record 2B v8b-mpo-context (-0.1910, 0 deaths):
     2.0-day multi-day rollouts + overnight Ladybug Cypher sleep consolidation + GHN Brier (0.25).
  2. Head-to-head 72-episode live 15-min closed-loop threats + 7-day untouched frozen Tier-3 sealed exam
     comparing 2B v8a-mpo-off (no graph) vs 2B Ladybug Champion (with persistent .lbdb chimp graphs).
"""
from __future__ import annotations

from dataclasses import asdict
import gc
import json
from pathlib import Path
import time

import torch

from autoresearch_v8 import append_ledger, passes_viability
from d1_omni_backend import D1OmniBackend
from d1_rl import run_closed_loop_threats, run_dev_eval, run_rl_training, run_sealed_eval
from ladybug_memory import LadybugMemoryConfig


def main() -> None:
    root = Path("artifacts/v8/campaign-2b")
    ledger = root / "ledger.jsonl"
    v8a_adapter = root / "v8a-mpo-off/best_adapter"
    v8b_adapter = root / "v8b-mpo-context/best_adapter"
    assert v8a_adapter.exists() and v8b_adapter.exists()

    t0 = time.monotonic()
    backend = D1OmniBackend("LiquidAI/d1-Omni-2B", rank=16, alpha=32.0, device="cuda", seed=42)
    backend.load_adapter(v8b_adapter)

    champ_id = "v8b-mpo-context"
    champ_score = -0.1910
    champ_adapter = v8b_adapter
    champ_cfg = LadybugMemoryConfig(mode="context", sym_lambda=0.0)

    # 1. Multi-day 2.0d rollouts + GHN Brier (0.25) + overnight Ladybug Cypher sleep consolidation
    hc2_dir = root / "v8-hc2-multiday-sleep"
    if not (hc2_dir / "metrics.json").exists():
        hc2_sum = run_rl_training(
            backend, champ_cfg, hc2_dir,
            iters=3, worlds_per_iter=2, horizon_days=2.0, dev_horizon_days=1.0, dev_every=1,
            eta=0.70, kl_alpha_start=0.05, kl_alpha_end=0.02, lr=2.0e-5, train_batch_size=16,
            brier_weight=0.25, max_train_samples=512, seed=442,
        )
        hc2_best = hc2_dir / "best_adapter"
        if hc2_best.exists():
            backend.load_adapter(hc2_best)
        hc2_dev = run_dev_eval(backend, champ_cfg, horizon_days=1.0, temperature=0.8)
        viable, reason = passes_viability(hc2_dev)
        s_dev = float(hc2_dev.get("tier1_score", -99.0))
        if viable and s_dev > champ_score:
            champ_id = "v8-hc2-multiday-sleep"
            champ_score = s_dev
            champ_adapter = hc2_best if hc2_best.exists() else hc2_dir / "latest_adapter"
            verdict = "KEEP"
        else:
            verdict = f"DISCARD ({reason if not viable else 'no_gain'})"

        append_ledger(ledger, {
            "ts": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()),
            "run_id": "v8-hc2-multiday-sleep",
            "parent_id": "v8b-mpo-context",
            "model": "LiquidAI/d1-Omni-2B",
            "axis": "multiday_sleep_consolidation_brier",
            "hypothesis": "2.0d multi-day rollouts + overnight Cypher sleep consolidation + GHN Brier (0.25) on top of 2B v8b (-0.1910)",
            "mem_cfg": asdict(champ_cfg),
            "dev": hc2_dev,
            "verdict": verdict,
            "champion_id": champ_id,
            "champion_tier1": round(champ_score, 4),
            "train_summary": hc2_sum,
        })
        print(f"\n=== [v8-hc2-multiday-sleep] verdict={verdict} dev_t1={s_dev:.4f} groom={hc2_dev.get('day_groom')} km={hc2_dev.get('mean_daily_km')} deaths={hc2_dev.get('deaths')} ===\n", flush=True)
    else:
        print("=== Skipping completed v8-hc2-multiday-sleep (already DISCARDed) ===", flush=True)

    gc.collect()
    torch.cuda.empty_cache()

    # 2. Head-to-Head 15-min Closed-Loop Threats + 7-Day Frozen Tier-3 Sealed Exam
    off_cfg = LadybugMemoryConfig(mode="off")
    threats_v8a_path = root / "threats_v8a_off.json"
    sealed_v8a_path = root / "sealed_7d_v8a_off.json"
    if threats_v8a_path.exists() and sealed_v8a_path.exists():
        print("=== Reusing saved 2B v8a-mpo-off Threats + 7d Sealed ===", flush=True)
        threats_v8a = json.loads(threats_v8a_path.read_text(encoding="utf-8"))
        sealed_v8a = json.loads(sealed_v8a_path.read_text(encoding="utf-8"))
    else:
        print("=== Running 2B v8a-mpo-off (no graph) Threats + 7d Sealed ===", flush=True)
        backend.load_adapter(v8a_adapter)
        threats_v8a = run_closed_loop_threats(backend, off_cfg, temperature=0.4)
        threats_v8a_path.write_text(json.dumps(threats_v8a, indent=2), encoding="utf-8")
        sealed_v8a = run_sealed_eval(backend, off_cfg, days=7.0, temperature=0.8)
        sealed_v8a_path.write_text(json.dumps(sealed_v8a, indent=2), encoding="utf-8")
    print("2B v8a 7d sealed:", sealed_v8a.get("protocolHashMatch"), "deaths=", sealed_v8a.get("deaths"), "summary.all=", sealed_v8a.get("summary", {}).get("all"), flush=True)

    gc.collect()
    torch.cuda.empty_cache()

    threats_lb_path = root / "threats_ladybug_champion.json"
    sealed_lb_path = root / "sealed_7d_ladybug_champion.json"
    backend.load_adapter(champ_adapter)
    if threats_lb_path.exists():
        print(f"=== Reusing saved 2B Ladybug Champion ({champ_id}) Threats ===", flush=True)
        threats_lb = json.loads(threats_lb_path.read_text(encoding="utf-8"))
    else:
        print(f"=== Running 2B Ladybug Champion ({champ_id}) Threats ===", flush=True)
        threats_lb = run_closed_loop_threats(backend, champ_cfg, temperature=0.4)
        threats_lb_path.write_text(json.dumps(threats_lb, indent=2), encoding="utf-8")

    persist_dir = root / "sealed_7d_ladybug_graphs"
    if persist_dir.exists():
        import shutil as _shutil
        _shutil.rmtree(persist_dir)
    print(f"=== Running 2B Ladybug Champion ({champ_id}) 7d Sealed (persistent Ladybug graph) ===", flush=True)
    sealed_lb = run_sealed_eval(
        backend, champ_cfg, days=7.0, temperature=0.8,
        persist_dir=persist_dir,
    )
    sealed_lb_path.write_text(json.dumps(sealed_lb, indent=2), encoding="utf-8")
    print("2B Ladybug 7d sealed done:", sealed_lb.get("protocolHashMatch"), "deaths=", sealed_lb.get("deaths"), "summary.all=", sealed_lb.get("summary", {}).get("all"), "graph=", sealed_lb.get("graph"), flush=True)

    report = {
        "model": "LiquidAI/d1-Omni-2B",
        "v8a_dev_tier1": -0.2270,
        "champion_id": champ_id,
        "champion_dev_tier1": round(champ_score, 4),
        "champion_adapter": str(champ_adapter),
        "champion_cfg": asdict(champ_cfg),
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
    (root / "campaign_2b_report.json").write_text(json.dumps(report, indent=2), encoding="utf-8")
    print("=== CAMPAIGN 2B FINAL REPORT SAVED ===", flush=True)


if __name__ == "__main__":
    main()
