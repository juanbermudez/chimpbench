"""
ChimpBench v9 Auto-Research & Hill-Climbing Orchestrator for LiquidAI/d1-Omni-2B + Ladybug v9.

Strictly preserves scientific integrity:
  - src/sim/, src/field/, src/compare/, data/targets.json are NEVER modified.
  - Zero rules imitation / zero score leakage; strictly conserved biological signals & Ladybug memory.
  - Every mutation is single-axis, logged to ledger.jsonl, and strictly KEEP / DISCARD with rollback.
  - Resumable per stage so completed waves are never recomputed.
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
from d1_omni_backend import BaseD1Backend, D1OmniBackend, MockD1OmniBackend
from d1_rl import run_closed_loop_threats, run_dev_eval, run_rl_training, run_sealed_eval
from ladybug_memory import LadybugMemoryConfig


def passes_v9_viability(dev: dict[str, Any]) -> tuple[bool, str]:
    if int(dev.get("deaths", 0)) > 0:
        return False, f"deaths={dev.get('deaths')}"
    if float(dev.get("day_groom", 0.0)) < 0.055:
        return False, f"groom_collapse={dev.get('day_groom')}"
    if float(dev.get("mean_daily_km", 0.0)) < 1.35:
        return False, f"km_collapse={dev.get('mean_daily_km')}"
    if float(dev.get("night_nest_share", 1.0)) < 0.65:
        return False, f"nocturnal_drift={dev.get('night_nest_share')}"
    return True, "ok"


def threat_composite(threats: dict[str, Any]) -> float:
    by_k = threats.get("by_kind", {})
    snake = float(by_k.get("snake_model", {}).get("metrics", {}).get("safe_response_rate", 0.0))
    small_ret = float(by_k.get("playback_small_party", {}).get("metrics", {}).get("retreat_rate", 0.0))
    large_conf = float(by_k.get("playback_large_party", {}).get("metrics", {}).get("confront_or_call_rate", 0.0))
    return round(0.50 * snake + 0.35 * small_ret + 0.15 * large_conf, 4)


def run_v9_campaign(args: argparse.Namespace) -> dict[str, Any]:
    root = Path(args.out_dir)
    root.mkdir(parents=True, exist_ok=True)
    ledger = root / "ledger.jsonl"
    t0 = time.monotonic()

    if args.model == "mock":
        backend: BaseD1Backend = MockD1OmniBackend("mock/d1-Omni-2B")
    else:
        backend = D1OmniBackend(
            args.model,
            rank=args.rank,
            alpha=args.alpha,
            device=args.device,
            seed=args.seed,
        )

    init_adapter = Path(args.init_adapter) if args.init_adapter else None
    if init_adapter is not None and init_adapter.exists():
        backend.load_adapter(init_adapter)
        print(f"=== Loaded initial champion adapter from {init_adapter} ===", flush=True)

    # Save a local copy of the initial adapter inside campaign-v9 for clean rollback
    champ_dir = root / "champion_adapter"
    if not champ_dir.exists():
        backend.save_adapter(champ_dir, meta={"source": str(init_adapter or "base")})

    champ_id = "v8b-mpo-context-init"
    champ_cfg = LadybugMemoryConfig(mode="context", sym_lambda=0.0, threat_lambda=0.65, drive_gating=True)
    champ_temp = 0.8
    champ_rw: dict[str, float] | None = None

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
    # WAVE 1: Zero-Shot Ladybug v9 + Selective Threat-Gated Fusion Sweep
    # ==================================================================
    print("\n================ WAVE 1: LADYBUG v9 & THREAT-FUSION DIAGNOSTICS ================", flush=True)
    wave1_specs = [
        ("v9-w1-lb9-context", LadybugMemoryConfig(mode="context", sym_lambda=0.0, threat_lambda=0.0, drive_gating=True)),
        ("v9-w1-lb9-threat65", LadybugMemoryConfig(mode="threat_fusion", sym_lambda=0.0, threat_lambda=0.65, drive_gating=True)),
        ("v9-w1-lb9-threat110", LadybugMemoryConfig(mode="threat_fusion", sym_lambda=0.0, threat_lambda=1.10, drive_gating=True)),
    ]
    if args.fast:
        wave1_specs = wave1_specs[:2]

    champ_score = -99.0
    champ_threat_score = -1.0
    wave1_results: list[dict[str, Any]] = []

    for sid, mcfg in wave1_specs:
        cached = _load_stage(sid)
        if cached is not None:
            print(f"[{sid}] Reusing cached Wave 1 result: dev_t1={cached['dev']['tier1_score']} threat={cached['threat_score']}", flush=True)
            res = cached
        else:
            backend.load_adapter(champ_dir)
            dev = run_dev_eval(
                backend, mcfg, horizon_days=args.dev_horizon_days, temperature=champ_temp,
            )
            threats = run_closed_loop_threats(backend, mcfg, temperature=0.4) if not args.skip_threats else {"by_kind": {}}
            tscore = threat_composite(threats)
            res = {
                "run_id": sid,
                "mem_cfg": asdict(mcfg),
                "dev": dev,
                "threats": threats,
                "threat_score": tscore,
            }
            _save_stage(sid, res)
            append_ledger(ledger, {
                "ts": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()),
                "run_id": sid,
                "parent_id": "v8b-mpo-context",
                "model": args.model,
                "axis": "wave1_ladybug_v9_inference",
                "mem_cfg": asdict(mcfg),
                "dev": dev,
                "threat_score": tscore,
                "snake_safe": threats.get("by_kind", {}).get("snake_model", {}).get("metrics", {}).get("safe_response_rate"),
                "small_retreat": threats.get("by_kind", {}).get("playback_small_party", {}).get("metrics", {}).get("retreat_rate"),
                "verdict": "DIAG",
            })
            _free_gpu()
        wave1_results.append(res)
        d = res["dev"]
        sk = res["threats"].get("by_kind", {}).get("snake_model", {}).get("metrics", {}).get("safe_response_rate")
        sr = res["threats"].get("by_kind", {}).get("playback_small_party", {}).get("metrics", {}).get("retreat_rate")
        print(
            f"  -> [{sid}] dev_t1={d['tier1_score']:.4f} travel={d['day_travel']} groom={d['day_groom']} "
            f"w_def={d['water_deficit']} nest={d['night_nest_share']} deaths={d['deaths']} | snake={sk} small_ret={sr} t_score={res['threat_score']}",
            flush=True,
        )

    # Pick Wave 1 winner: best joint (dev_t1 + 0.08 * threat_score) among viable configs
    best_w1 = max(
        wave1_results,
        key=lambda r: (
            1 if passes_v9_viability(r["dev"])[0] else 0,
            float(r["dev"]["tier1_score"]) + 0.08 * float(r["threat_score"]),
        ),
    )
    champ_id = best_w1["run_id"]
    champ_score = float(best_w1["dev"]["tier1_score"])
    champ_threat_score = float(best_w1["threat_score"])
    champ_cfg = LadybugMemoryConfig(**best_w1["mem_cfg"])
    print(f"\n=== WAVE 1 WINNER: {champ_id} (dev_t1={champ_score:.4f}, threat_score={champ_threat_score:.4f}, mode={champ_cfg.mode}, threat_lam={champ_cfg.threat_lambda}) ===\n", flush=True)

    # ==================================================================
    # WAVE 2 (v9.2): Ridge-Critic Set-Point RL Hill-Climbing
    # ==================================================================
    print("\n================ WAVE 2 (v9.2): RIDGE-CRITIC SET-POINT 2B RL HILL-CLIMBING ================", flush=True)

    critic_w_balanced = {
        "reserve": 2.2, "hunger": 0.9, "water": 2.8, "sleep": 2.2, "thermal": 1.0,
        "injury": 4.0, "loneliness": 1.1, "stress": 0.7, "vigilance": 1.2, "dominance": 1.0, "night_exposed": 0.55,
    }
    critic_w_fruit_water = {
        "reserve": 3.0, "hunger": 1.2, "water": 3.4, "sleep": 2.5, "thermal": 0.9,
        "injury": 4.0, "loneliness": 1.0, "stress": 0.7, "vigilance": 1.4, "dominance": 1.1, "night_exposed": 0.75,
    }
    critic_w_social_hier = {
        "reserve": 2.6, "hunger": 1.0, "water": 3.0, "sleep": 2.4, "thermal": 0.9,
        "injury": 4.0, "loneliness": 1.4, "stress": 0.8, "vigilance": 1.6, "dominance": 1.8, "night_exposed": 0.70,
    }

    champ_cw: dict[str, float] = dict(critic_w_balanced)

    hc_stages: list[dict[str, Any]] = [
        {
            "run_id": "v92-hc1-critic-setpoint",
            "axis": "ridge_critic_setpoint_4h",
            "hypothesis": "Continuous-time 4h Ridge-critic + wild reserve setpoint (0.55) + rare-action boost eliminates +D(s_t-1) telescoping bias (R^2~0.70, corr~0.00)",
            "iters": 2 if args.fast else 6,
            "worlds_per_iter": 1 if args.fast else 3,
            "horizon_days": 0.5 if args.fast else 1.0,
            "eta": 0.55,
            "kl_alpha_start": 0.14,
            "kl_alpha_end": 0.06,
            "kl_anchor": "champion",
            "lr": 1.5e-5,
            "lr_end": 4.0e-6,
            "epochs": 1,
            "brier_weight": 0.0,
            "max_train_samples": 128 if args.fast else 1536,
            "critic_horizon_h": 4.0,
            "critic_tau_h": 2.0,
            "critic_reserve_target": 0.55,
            "critic_cost_weights": critic_w_balanced,
            "rare_action_boost": True,
            "seed": 601,
        },
        {
            "run_id": "v92-hc2-high-reserve-fruit-travel",
            "axis": "high_reserve_setpoint_6h_1p5d",
            "hypothesis": "Raise reserve setpoint to 0.70, horizon=1.5d (6h integral critic), stronger water/reserve/sleep weights to push travel 6.7%->12%+ and fruit 31%->55%+",
            "iters": 2 if args.fast else 6,
            "worlds_per_iter": 1 if args.fast else 3,
            "horizon_days": 0.5 if args.fast else 1.5,
            "eta": 0.60,
            "kl_alpha_start": 0.12,
            "kl_alpha_end": 0.05,
            "kl_anchor": "champion",
            "lr": 1.5e-5,
            "lr_end": 3.5e-6,
            "epochs": 2,
            "brier_weight": 0.0,
            "max_train_samples": 128 if args.fast else 2048,
            "critic_horizon_h": 6.0,
            "critic_tau_h": 3.0,
            "critic_reserve_target": 0.70,
            "critic_cost_weights": critic_w_fruit_water,
            "rare_action_boost": True,
            "seed": 621,
        },
        {
            "run_id": "v92-hc3-social-hier-brier",
            "axis": "social_hierarchy_brier_2ep",
            "hypothesis": "Boost conserved vigilance (1.6) + dominance (1.8) + GHN Brier (0.18) + 2 epochs to lift T-PTY-1, T-SOC-5/6 and cut cross-seed variance",
            "iters": 2 if args.fast else 5,
            "worlds_per_iter": 1 if args.fast else 3,
            "horizon_days": 0.5 if args.fast else 1.25,
            "eta": 0.50,
            "kl_alpha_start": 0.14,
            "kl_alpha_end": 0.06,
            "kl_anchor": "champion",
            "lr": 1.1e-5,
            "lr_end": 2.5e-6,
            "epochs": 2,
            "brier_weight": 0.18,
            "max_train_samples": 128 if args.fast else 2048,
            "critic_horizon_h": 5.0,
            "critic_tau_h": 2.5,
            "critic_reserve_target": 0.65,
            "critic_cost_weights": critic_w_social_hier,
            "rare_action_boost": True,
            "seed": 641,
        },
        {
            "run_id": "v92-hc4-multiday-sleep-critic",
            "axis": "multiday_sleep_consolidation_critic",
            "hypothesis": "2.5d rollouts firing overnight Ladybug v9 Cypher sleep consolidation twice per rollout with low-LR Ridge-critic fine-tuning",
            "iters": 1 if args.fast else 4,
            "worlds_per_iter": 1 if args.fast else 2,
            "horizon_days": 0.5 if args.fast else 2.5,
            "eta": 0.50,
            "kl_alpha_start": 0.16,
            "kl_alpha_end": 0.08,
            "kl_anchor": "champion",
            "lr": 8.0e-6,
            "lr_end": 2.0e-6,
            "epochs": 1,
            "brier_weight": 0.10,
            "max_train_samples": 128 if args.fast else 2048,
            "critic_horizon_h": 6.0,
            "critic_tau_h": 3.0,
            "critic_reserve_target": 0.65,
            "critic_cost_weights": "inherit",
            "rare_action_boost": True,
            "seed": 661,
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
            print(f"[{sid}] Reusing cached stage: verdict={cached['verdict']} dev_t1={cached['dev']['tier1_score']}", flush=True)
            if cached["verdict"] == "KEEP":
                champ_id = sid
                champ_score = float(cached["dev"]["tier1_score"])
                if (root / sid / "best_adapter").exists():
                    shutil.copytree(root / sid / "best_adapter", champ_dir, dirs_exist_ok=True)
                if cached.get("critic_cost_weights"):
                    champ_cw = cached["critic_cost_weights"]
            continue

        print(f"\n--- Running [{sid}] (parent={champ_id}, champ_t1={champ_score:.4f}) ---", flush=True)
        backend.load_adapter(champ_dir)

        cw = st["critic_cost_weights"]
        eff_cw = champ_cw if cw == "inherit" else cw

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
            temperature=0.82,
            eta=st["eta"],
            kl_alpha_start=st["kl_alpha_start"],
            kl_alpha_end=st["kl_alpha_end"],
            kl_anchor=st["kl_anchor"],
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
            rare_action_boost=st["rare_action_boost"],
            monotonic_rollback=True,
            initial_best_dev=champ_score,
            seed=st["seed"],
        )

        cand_adapter = stage_dir / "best_adapter"
        if not cand_adapter.exists():
            cand_adapter = stage_dir / "latest_adapter"
        backend.load_adapter(cand_adapter)
        dev = run_dev_eval(backend, champ_cfg, horizon_days=args.dev_horizon_days, temperature=champ_temp)
        viable, reason = passes_v9_viability(dev)
        s_dev = float(dev["tier1_score"])

        # Confirmation check on 2.0d Dev horizon whenever a candidate beats champion on 1.0d Dev!
        confirm_dev = None
        if viable and s_dev > champ_score + 0.0005:
            if not args.fast:
                confirm_dev = run_dev_eval(backend, champ_cfg, horizon_days=2.0, temperature=champ_temp)
                c_viable, c_reason = passes_v9_viability(confirm_dev)
                if not c_viable:
                    viable, reason = False, f"2d_confirm_{c_reason}"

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
            "run_id": sid,
            "parent_id": prev_champ,
            "model": args.model,
            "axis": st["axis"],
            "hypothesis": st["hypothesis"],
            "mem_cfg": asdict(champ_cfg),
            "critic_cost_weights": eff_cw,
            "dev": dev,
            "confirm_dev_2d": confirm_dev,
            "verdict": verdict,
            "champion_id": champ_id,
            "champion_tier1": round(champ_score, 4),
            "train_summary": train_sum,
        }
        _save_stage(sid, rec)
        append_ledger(ledger, rec)
        print(
            f"=== [{sid}] verdict={verdict} dev_t1={s_dev:.4f} (champ={champ_score:.4f}) "
            f"travel={dev['day_travel']} groom={dev['day_groom']} km={dev['mean_daily_km']} "
            f"w_def={dev['water_deficit']} nest={dev['night_nest_share']} deaths={dev['deaths']} ===",
            flush=True,
        )
        _free_gpu()

    # ==================================================================
    # WAVE 2.5: Inference Temperature & Threat-Lambda Calibration Sweep
    # ==================================================================
    print("\n================ WAVE 2.5: INFERENCE CALIBRATION SWEEP ================", flush=True)
    calib_id = "v9-calib-sweep"
    cached_calib = _load_stage(calib_id)
    if cached_calib is not None:
        champ_temp = float(cached_calib["best_temperature"])
        champ_cfg = LadybugMemoryConfig(**cached_calib["best_mem_cfg"])
        print(f"[{calib_id}] Reusing cached calibration: T={champ_temp}, threat_lam={champ_cfg.threat_lambda}", flush=True)
    else:
        backend.load_adapter(champ_dir)
        temps = [0.65, 0.80] if args.fast else [0.55, 0.65, 0.75, 0.85]
        temp_rows = []
        for temp in temps:
            d = run_dev_eval(
                backend, champ_cfg,
                horizon_days=args.dev_horizon_days if args.fast else 2.0,
                temperature=temp,
            )
            v_ok, v_rsn = passes_v9_viability(d)
            temp_rows.append({"temperature": temp, "viable": v_ok, "reason": v_rsn, "dev": d})
            print(
                f"  [T={temp:.2f}] 2d_dev_t1={d['tier1_score']:.4f} travel={d['day_travel']} groom={d['day_groom']} "
                f"km={d['mean_daily_km']} w_def={d['water_deficit']} nest={d['night_nest_share']} deaths={d['deaths']}",
                flush=True,
            )
        best_t_row = max(temp_rows, key=lambda r: (1 if r["viable"] else 0, float(r["dev"]["tier1_score"])))
        champ_temp = float(best_t_row["temperature"])

        # Threat-lambda sweep on live 72-ep threats
        tlam_rows = []
        if not args.skip_threats:
            for tlam in ([0.65, 1.10] if args.fast else [0.65, 0.95, 1.30]):
                tcfg = LadybugMemoryConfig(**{**asdict(champ_cfg), "mode": "threat_fusion", "threat_lambda": tlam})
                th = run_closed_loop_threats(backend, tcfg, temperature=0.4)
                ts = threat_composite(th)
                sk = th.get("by_kind", {}).get("snake_model", {}).get("metrics", {}).get("safe_response_rate")
                sr = th.get("by_kind", {}).get("playback_small_party", {}).get("metrics", {}).get("retreat_rate")
                lc = th.get("by_kind", {}).get("playback_large_party", {}).get("metrics", {}).get("confront_or_call_rate")
                tlam_rows.append({"threat_lambda": tlam, "threat_score": ts, "threats": th})
                print(f"  [threat_lam={tlam:.2f}] snake_safe={sk} small_ret={sr} large_conf={lc} composite={ts}", flush=True)
            best_tl = max(tlam_rows, key=lambda r: float(r["threat_score"]))
            champ_cfg = LadybugMemoryConfig(**{**asdict(champ_cfg), "mode": "threat_fusion", "threat_lambda": float(best_tl["threat_lambda"])})

        calib_rec = {
            "best_temperature": champ_temp,
            "best_mem_cfg": asdict(champ_cfg),
            "temp_rows": temp_rows,
            "tlam_rows": tlam_rows,
        }
        _save_stage(calib_id, calib_rec)
        append_ledger(ledger, {
            "ts": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()),
            "run_id": calib_id,
            "parent_id": champ_id,
            "model": args.model,
            "axis": "inference_temp_and_threat_lambda",
            "best_temperature": champ_temp,
            "best_mem_cfg": asdict(champ_cfg),
            "dev": best_t_row["dev"],
            "verdict": "CALIBRATED",
        })
        _free_gpu()

    # ==================================================================
    # WAVE 3: Final Untouched Frozen Tier-3 Sealed Exam + Threats
    # ==================================================================
    print(f"\n================ WAVE 3: FINAL UNTOUCHED FROZEN {args.sealed_days}D SEALED + THREATS ================", flush=True)
    backend.load_adapter(champ_dir)
    final_dev_1d = run_dev_eval(backend, champ_cfg, horizon_days=args.dev_horizon_days, temperature=champ_temp)
    final_threats = run_closed_loop_threats(backend, champ_cfg, temperature=0.4) if not args.skip_threats else {}
    (root / "threats_v9_champion.json").write_text(json.dumps(final_threats, indent=2), encoding="utf-8")

    persist_dir = root / "sealed_v9_ladybug_graphs"
    if persist_dir.exists():
        shutil.rmtree(persist_dir)
    final_sealed = run_sealed_eval(
        backend=backend,
        mem_cfg=champ_cfg,
        days=args.sealed_days,
        temperature=champ_temp,
        persist_dir=persist_dir,
    )
    (root / "sealed_v9_champion.json").write_text(json.dumps(final_sealed, indent=2), encoding="utf-8")

    report = {
        "model": args.model,
        "champion_id": champ_id,
        "champion_adapter": str(champ_dir),
        "champion_temperature": champ_temp,
        "champion_mem_cfg": asdict(champ_cfg),
        "champion_critic_cost_weights": champ_cw,
        "final_dev_1d": final_dev_1d,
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
    (root / "campaign_v9_report.json").write_text(json.dumps(report, indent=2), encoding="utf-8")
    print(
        f"\n=== CAMPAIGN v9 COMPLETE ({report['elapsed_sec']}s) ===\n"
        f"  Champion: {champ_id} (T={champ_temp}, mode={champ_cfg.mode}, threat_lam={champ_cfg.threat_lambda})\n"
        f"  Dev 1d:   t1={final_dev_1d['tier1_score']} travel={final_dev_1d['day_travel']} groom={final_dev_1d['day_groom']} w_def={final_dev_1d['water_deficit']} deaths={final_dev_1d['deaths']}\n"
        f"  Sealed:   hashMatch={final_sealed.get('protocolHashMatch')} deaths={final_sealed.get('deaths')} all={final_sealed.get('summary', {}).get('all')}\n",
        flush=True,
    )
    return report


def main() -> None:
    p = argparse.ArgumentParser(description="ChimpBench v9 Auto-Research & Hill-Climbing Orchestrator")
    p.add_argument("--model", default="LiquidAI/d1-Omni-2B")
    p.add_argument("--init-adapter", default="artifacts/v8/campaign-2b/v8b-mpo-context/best_adapter")
    p.add_argument("--out-dir", default="artifacts/v9/campaign-2b")
    p.add_argument("--device", default="auto")
    p.add_argument("--rank", type=int, default=16)
    p.add_argument("--alpha", type=float, default=32.0)
    p.add_argument("--train-batch-size", type=int, default=16)
    p.add_argument("--dev-horizon-days", type=float, default=1.0)
    p.add_argument("--sealed-days", type=float, default=7.0)
    p.add_argument("--max-minutes", type=float, default=360.0)
    p.add_argument("--seed", type=int, default=42)
    p.add_argument("--fast", action="store_true", help="Fast smoke test mode")
    p.add_argument("--skip-threats", action="store_true")
    args = p.parse_args()
    run_v9_campaign(args)


if __name__ == "__main__":
    main()
