"""
ChimpBench v10 Round-2 Auto-Research & Hill-Climbing Orchestrator (LiquidAI/d1-Omni-2B + Ladybug v10).

Starts from our v9 champion (v92-hc4-multiday-sleep-critic: 8P/11F on untouched 7d sealed, -0.1403 Dev,
67.1% live snake safety, 100% small-party retreat, 84.6% large-party confront, 0 deaths).

Targets the exact remaining empirical headroom with 100% conserved physiological signals:
  1. Entity-Only + Threat Neurosymbolic Fusion (Place empty/reliable crowns + Peer ally/rival + Acute Threats).
  2. Conserved Gut-Efficiency Bottleneck (Wrangham gut-ceiling: high gutFill with low relReserve).
  3. Elevated Social Cohesion & Dominance Tension + Multi-Day Sleep Consolidation + Brier Variance Reduction.
  4. 2.0-day Dev promotion gates for tight low-variance KEEP/DISCARD discipline.
"""
from __future__ import annotations

import argparse
from dataclasses import asdict
import gc
import json
from pathlib import Path
import shutil
import time
from typing import Any

import torch

from autoresearch_v8 import append_ledger
from autoresearch_v9 import passes_v9_viability, threat_composite
from d1_omni_backend import BaseD1Backend, D1OmniBackend, MockD1OmniBackend
from d1_rl import run_closed_loop_threats, run_dev_eval, run_rl_training, run_sealed_eval
from ladybug_memory import LadybugMemoryConfig


def run_v10_campaign(args: argparse.Namespace) -> dict[str, Any]:
    root = Path(args.out_dir)
    root.mkdir(parents=True, exist_ok=True)
    ledger = root / "ledger.jsonl"
    t0 = time.monotonic()

    if args.model == "mock":
        backend: BaseD1Backend = MockD1OmniBackend("mock/d1-Omni-2B")
    else:
        backend = D1OmniBackend(args.model, rank=args.rank, alpha=args.alpha, device=args.device, seed=args.seed)

    init_adapter = Path(args.init_adapter)
    if init_adapter.exists():
        backend.load_adapter(init_adapter)
        print(f"=== Loaded v9 champion adapter from {init_adapter} ===", flush=True)

    champ_dir = root / "champion_adapter"
    if not champ_dir.exists():
        backend.save_adapter(champ_dir, meta={"source": str(init_adapter)})

    def _free_gpu() -> None:
        gc.collect()
        if torch.cuda.is_available():
            torch.cuda.empty_cache()

    def _save_stage(stage_id: str, data: dict[str, Any]) -> None:
        p = root / stage_id / "stage_result.json"
        p.parent.mkdir(parents=True, exist_ok=True)
        p.write_text(json.dumps(data, indent=2), encoding="utf-8")

    def _load_stage(stage_id: str) -> dict[str, Any] | None:
        p = root / stage_id / "stage_result.json"
        return json.loads(p.read_text(encoding="utf-8")) if p.is_file() else None

    # ==================================================================
    # WAVE 1: Zero-Shot Entity-Threat Fusion & Temperature Sweep (2.0d Dev)
    # ==================================================================
    print("\n================ v10 WAVE 1: ENTITY-THREAT FUSION & TEMP SWEEP (2.0d DEV) ================", flush=True)
    w1_specs = [
        ("v10-w1-v9-ref-t85", LadybugMemoryConfig(mode="threat_fusion", sym_lambda=0.0, threat_lambda=0.95, drive_gating=True), 0.85),
        ("v10-w1-v9-ref-t92", LadybugMemoryConfig(mode="threat_fusion", sym_lambda=0.0, threat_lambda=0.95, drive_gating=True), 0.92),
        ("v10-w1-ent25-t85", LadybugMemoryConfig(mode="entity_threat_fusion", sym_lambda=0.0, threat_lambda=0.95, place_lambda=0.25, peer_lambda=0.25, drive_gating=True), 0.85),
        ("v10-w1-ent45-t85", LadybugMemoryConfig(mode="entity_threat_fusion", sym_lambda=0.0, threat_lambda=0.95, place_lambda=0.45, peer_lambda=0.45, drive_gating=True), 0.85),
        ("v10-w1-ent25-t92", LadybugMemoryConfig(mode="entity_threat_fusion", sym_lambda=0.0, threat_lambda=0.95, place_lambda=0.25, peer_lambda=0.25, drive_gating=True), 0.92),
    ]
    if args.fast:
        w1_specs = w1_specs[:2]

    w1_results: list[dict[str, Any]] = []
    for sid, mcfg, temp in w1_specs:
        cached = _load_stage(sid)
        if cached is not None:
            res = cached
        else:
            backend.load_adapter(champ_dir)
            dev2 = run_dev_eval(backend, mcfg, horizon_days=args.dev_horizon_days, temperature=temp)
            res = {"run_id": sid, "mem_cfg": asdict(mcfg), "temperature": temp, "dev2": dev2}
            _save_stage(sid, res)
            append_ledger(ledger, {
                "ts": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()),
                "run_id": sid, "parent_id": "v92-hc4-multiday-sleep-critic",
                "model": args.model, "axis": "v10_wave1_entity_fusion_temp",
                "mem_cfg": asdict(mcfg), "temperature": temp, "dev": dev2, "verdict": "DIAG",
            })
            _free_gpu()
        w1_results.append(res)
        d = res["dev2"]
        print(
            f"  -> [{sid}] 2d_t1={d['tier1_score']:.4f} travel={d['day_travel']} forage={d['day_forage']} "
            f"groom={d['day_groom']} km={d['mean_daily_km']} w_def={d['water_deficit']} nest={d['night_nest_share']} deaths={d['deaths']}",
            flush=True,
        )

    best_w1 = max(w1_results, key=lambda r: (1 if passes_v9_viability(r["dev2"])[0] else 0, float(r["dev2"]["tier1_score"])))
    champ_id = best_w1["run_id"]
    champ_score = float(best_w1["dev2"]["tier1_score"])
    champ_cfg = LadybugMemoryConfig(**best_w1["mem_cfg"])
    champ_temp = float(best_w1["temperature"])
    print(f"\n=== v10 WAVE 1 WINNER: {champ_id} (2d_t1={champ_score:.4f}, T={champ_temp}, mode={champ_cfg.mode}, place={champ_cfg.place_lambda}, peer={champ_cfg.peer_lambda}) ===\n", flush=True)

    # ==================================================================
    # WAVE 2: Gut-Efficiency Fruit Travel + Social Cohesion + 3d Polish
    # ==================================================================
    print("\n================ v10 WAVE 2: GUT-EFFICIENCY & SOCIAL COHESION HILL-CLIMB ================", flush=True)

    cw_gut_fruit = {
        "reserve": 3.2, "hunger": 1.0, "gut_bloat": 2.6, "water": 3.4, "sleep": 2.6,
        "thermal": 0.9, "injury": 4.2, "loneliness": 1.2, "stress": 0.7,
        "vigilance": 1.6, "dominance": 1.6, "night_exposed": 0.85,
    }
    cw_social_cohesion = {
        "reserve": 3.0, "hunger": 1.0, "gut_bloat": 2.4, "water": 3.2, "sleep": 2.6,
        "thermal": 0.9, "injury": 4.2, "loneliness": 1.5, "stress": 0.8,
        "vigilance": 2.2, "dominance": 2.4, "night_exposed": 0.85,
    }
    champ_cw: dict[str, float] = dict(cw_gut_fruit)

    hc_stages: list[dict[str, Any]] = [
        {
            "run_id": "v10-hc1-gut-efficiency-fruit",
            "axis": "gut_efficiency_fruit_travel",
            "hypothesis": "Add conserved gut-ceiling bottleneck (gut_bloat=2.6) + reserve_target=0.75 + 6h Ridge critic to reward ripe-fruit foraging & travel over fibrous leaves",
            "iters": 2 if args.fast else 5,
            "worlds_per_iter": 1 if args.fast else 3,
            "horizon_days": 0.5 if args.fast else 1.5,
            "eta": 0.55,
            "kl_alpha_start": 0.14,
            "kl_alpha_end": 0.06,
            "lr": 8.0e-6,
            "lr_end": 2.0e-6,
            "epochs": 2,
            "brier_weight": 0.05,
            "max_train_samples": 128 if args.fast else 2048,
            "critic_horizon_h": 6.0,
            "critic_tau_h": 3.0,
            "critic_reserve_target": 0.75,
            "critic_cost_weights": cw_gut_fruit,
            "seed": 701,
        },
        {
            "run_id": "v10-hc2-social-party-cohesion",
            "axis": "social_cohesion_dominance_2d",
            "hypothesis": "2.0d rollouts with elevated vigilance (2.2) + dominance (2.4) + gut_bloat (2.4) + Brier (0.14) to lift T-PTY-1, T-SOC-5/6 and social hierarchy",
            "iters": 2 if args.fast else 5,
            "worlds_per_iter": 1 if args.fast else 2,
            "horizon_days": 0.5 if args.fast else 2.0,
            "eta": 0.50,
            "kl_alpha_start": 0.15,
            "kl_alpha_end": 0.07,
            "lr": 6.0e-6,
            "lr_end": 1.5e-6,
            "epochs": 2,
            "brier_weight": 0.14,
            "max_train_samples": 128 if args.fast else 2048,
            "critic_horizon_h": 6.0,
            "critic_tau_h": 3.0,
            "critic_reserve_target": 0.72,
            "critic_cost_weights": cw_social_cohesion,
            "seed": 721,
        },
        {
            "run_id": "v10-hc3-multiday-3d-brier-polish",
            "axis": "multiday_3d_sleep_variance_polish",
            "hypothesis": "3.0d multi-day Ladybug sleep consolidation + Brier (0.20) + low-LR (4e-6->1e-6) polish to cut cross-seed variance on in-band targets",
            "iters": 1 if args.fast else 4,
            "worlds_per_iter": 1 if args.fast else 2,
            "horizon_days": 0.5 if args.fast else 3.0,
            "eta": 0.45,
            "kl_alpha_start": 0.18,
            "kl_alpha_end": 0.08,
            "lr": 4.0e-6,
            "lr_end": 1.0e-6,
            "epochs": 1,
            "brier_weight": 0.20,
            "max_train_samples": 128 if args.fast else 2048,
            "critic_horizon_h": 6.0,
            "critic_tau_h": 3.0,
            "critic_reserve_target": 0.70,
            "critic_cost_weights": "inherit",
            "seed": 741,
        },
    ]

    for st in hc_stages:
        sid = st["run_id"]
        elapsed_min = (time.monotonic() - t0) / 60.0
        if args.max_minutes > 0 and elapsed_min >= args.max_minutes:
            print(f"=== Time guard reached ({elapsed_min:.1f}m >= {args.max_minutes}m); moving to final eval ===", flush=True)
            break

        cached = _load_stage(sid)
        if cached is not None:
            print(f"[{sid}] Reusing cached stage: verdict={cached['verdict']} 2d_t1={cached['dev']['tier1_score']}", flush=True)
            if cached["verdict"] == "KEEP":
                champ_id = sid
                champ_score = float(cached["dev"]["tier1_score"])
                if (root / sid / "best_adapter").exists():
                    shutil.copytree(root / sid / "best_adapter", champ_dir, dirs_exist_ok=True)
                if cached.get("critic_cost_weights"):
                    champ_cw = cached["critic_cost_weights"]
            continue

        print(f"\n--- Running [{sid}] (parent={champ_id}, champ_2d_t1={champ_score:.4f}) ---", flush=True)
        backend.load_adapter(champ_dir)
        eff_cw = champ_cw if st["critic_cost_weights"] == "inherit" else st["critic_cost_weights"]

        stage_dir = root / sid
        train_sum = run_rl_training(
            backend=backend,
            mem_cfg=champ_cfg,
            out_dir=stage_dir,
            iters=st["iters"],
            worlds_per_iter=st["worlds_per_iter"],
            horizon_days=st["horizon_days"],
            dev_horizon_days=args.dev_horizon_days,
            dev_every=1,
            temperature=champ_temp,
            eta=st["eta"],
            kl_alpha_start=st["kl_alpha_start"],
            kl_alpha_end=st["kl_alpha_end"],
            kl_anchor="champion",
            lr=st["lr"],
            lr_end=st["lr_end"],
            epochs=st["epochs"],
            train_batch_size=args.train_batch_size,
            brier_weight=st["brier_weight"],
            max_train_samples=st["max_train_samples"],
            dev_temperature=champ_temp,
            advantage_mode="critic",
            critic_horizon_h=st["critic_horizon_h"],
            critic_tau_h=st["critic_tau_h"],
            critic_reserve_target=st["critic_reserve_target"],
            critic_cost_weights=eff_cw,
            rare_action_boost=True,
            monotonic_rollback=True,
            initial_best_dev=champ_score,
            seed=st["seed"],
        )

        cand_adapter = stage_dir / "best_adapter"
        if not cand_adapter.exists():
            cand_adapter = stage_dir / "latest_adapter"
        backend.load_adapter(cand_adapter)
        dev2 = run_dev_eval(backend, champ_cfg, horizon_days=args.dev_horizon_days, temperature=champ_temp)
        viable, reason = passes_v9_viability(dev2)
        s_dev = float(dev2["tier1_score"])

        if viable and s_dev > champ_score + 0.0005:
            verdict = "KEEP"
            prev_champ = champ_id
            champ_id = sid
            champ_score = s_dev
            champ_cw = eff_cw
            shutil.copytree(cand_adapter, champ_dir, dirs_exist_ok=True)
        else:
            verdict = f"DISCARD ({reason if not viable else 'no_gain'})"
            prev_champ = champ_id
            backend.load_adapter(champ_dir)

        rec = {
            "ts": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()),
            "run_id": sid, "parent_id": prev_champ, "model": args.model,
            "axis": st["axis"], "hypothesis": st["hypothesis"],
            "mem_cfg": asdict(champ_cfg), "critic_cost_weights": eff_cw,
            "dev": dev2, "verdict": verdict,
            "champion_id": champ_id, "champion_2d_tier1": round(champ_score, 4),
            "train_summary": train_sum,
        }
        _save_stage(sid, rec)
        append_ledger(ledger, rec)
        print(
            f"=== [{sid}] verdict={verdict} 2d_t1={s_dev:.4f} (champ={champ_score:.4f}) "
            f"travel={dev2['day_travel']} forage={dev2['day_forage']} groom={dev2['day_groom']} "
            f"km={dev2['mean_daily_km']} w_def={dev2['water_deficit']} nest={dev2['night_nest_share']} deaths={dev2['deaths']} ===",
            flush=True,
        )
        _free_gpu()

    # ==================================================================
    # WAVE 3: Final Untouched Frozen 7-Day Tier-3 Sealed + 72-Ep Threats
    # ==================================================================
    print(f"\n================ v10 WAVE 3: FINAL UNTOUCHED FROZEN {args.sealed_days}D SEALED + THREATS ================", flush=True)
    backend.load_adapter(champ_dir)
    final_dev_1d = run_dev_eval(backend, champ_cfg, horizon_days=1.0, temperature=champ_temp)
    final_dev_2d = run_dev_eval(backend, champ_cfg, horizon_days=args.dev_horizon_days, temperature=champ_temp)
    final_threats = run_closed_loop_threats(backend, champ_cfg, temperature=0.4) if not args.skip_threats else {}
    (root / "threats_v10_champion.json").write_text(json.dumps(final_threats, indent=2), encoding="utf-8")

    persist_dir = root / "sealed_v10_ladybug_graphs"
    if persist_dir.exists():
        shutil.rmtree(persist_dir)
    final_sealed = run_sealed_eval(
        backend=backend,
        mem_cfg=champ_cfg,
        days=args.sealed_days,
        temperature=champ_temp,
        persist_dir=persist_dir,
    )
    (root / "sealed_v10_champion.json").write_text(json.dumps(final_sealed, indent=2), encoding="utf-8")

    report = {
        "model": args.model,
        "champion_id": champ_id,
        "champion_adapter": str(champ_dir),
        "champion_temperature": champ_temp,
        "champion_mem_cfg": asdict(champ_cfg),
        "champion_critic_cost_weights": champ_cw,
        "final_dev_1d": final_dev_1d,
        "final_dev_2d": final_dev_2d,
        "final_threats": final_threats,
        "final_threat_score": threat_composite(final_threats) if final_threats else None,
        "final_sealed_summary": {
            "days": args.sealed_days,
            "protocolHashMatch": final_sealed.get("protocolHashMatch"),
            "deaths": final_sealed.get("deaths"),
            "decisions": final_sealed.get("decisions"),
            "fallbacks": final_sealed.get("fallbacks"),
            "summary": final_sealed.get("summary"),
            "graph": final_sealed.get("graph"),
        },
        "elapsed_sec": round(time.monotonic() - t0, 2),
    }
    (root / "campaign_v10_report.json").write_text(json.dumps(report, indent=2), encoding="utf-8")
    print(
        f"\n=== CAMPAIGN v10 COMPLETE ({report['elapsed_sec']}s) ===\n"
        f"  Champion: {champ_id} (T={champ_temp}, mode={champ_cfg.mode}, place={champ_cfg.place_lambda}, peer={champ_cfg.peer_lambda}, threat={champ_cfg.threat_lambda})\n"
        f"  Dev 1d:   t1={final_dev_1d['tier1_score']} travel={final_dev_1d['day_travel']} groom={final_dev_1d['day_groom']} w_def={final_dev_1d['water_deficit']} nest={final_dev_1d['night_nest_share']} deaths={final_dev_1d['deaths']}\n"
        f"  Dev 2d:   t1={final_dev_2d['tier1_score']} travel={final_dev_2d['day_travel']} groom={final_dev_2d['day_groom']} w_def={final_dev_2d['water_deficit']} nest={final_dev_2d['night_nest_share']} deaths={final_dev_2d['deaths']}\n"
        f"  Sealed:   hashMatch={final_sealed.get('protocolHashMatch')} deaths={final_sealed.get('deaths')} all={final_sealed.get('summary', {}).get('all')}\n",
        flush=True,
    )
    return report


def main() -> None:
    p = argparse.ArgumentParser(description="ChimpBench v10 Round-2 Auto-Research Orchestrator")
    p.add_argument("--model", default="LiquidAI/d1-Omni-2B")
    p.add_argument("--init-adapter", default="artifacts/v9/campaign-2b/champion_adapter")
    p.add_argument("--out-dir", default="artifacts/v10/campaign-2b")
    p.add_argument("--device", default="auto")
    p.add_argument("--rank", type=int, default=16)
    p.add_argument("--alpha", type=float, default=32.0)
    p.add_argument("--train-batch-size", type=int, default=16)
    p.add_argument("--dev-horizon-days", type=float, default=2.0)
    p.add_argument("--sealed-days", type=float, default=7.0)
    p.add_argument("--max-minutes", type=float, default=240.0)
    p.add_argument("--seed", type=int, default=42)
    p.add_argument("--fast", action="store_true")
    p.add_argument("--skip-threats", action="store_true")
    args = p.parse_args()
    run_v10_campaign(args)


if __name__ == "__main__":
    main()
