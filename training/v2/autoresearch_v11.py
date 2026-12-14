"""
ChimpBench v11 Single-Axis Auto-Research & Hill-Climbing Orchestrator
(LiquidAI d1-Omni + Entity-Relational LadybugDB + Lean 4-State BioPlasticityLayer).

Strictly enforces all reconciled ChimpBench v11 invariants:
  - Frozen protocol boundary untouched (`protocolHash() === frozen().hash === 215ed6ab282a57de`).
  - Score-blind two-stage menu parity (`flat_menu=False`), full-population lockstep (`min_age=0.0`,
    `burn_in_days=0.0`), zero wait-rest/version-collision batching (`batch_window_ticks=0`).
  - Zero data discard (`max_train_samples=0`), zero `rare_action_boost`, zero hardcoded `score_threat`.
  - Tightened `0.002` monotonic rollback deadband.
  - Multi-day `DEV_SEEDS_6` (`n=6`) ablation & promotion gates before GPU RL hill-climbing:
      Wave 0 / Wave 1: `mode="off"` vs `mode="context"` vs `mode="fusion"` vs `mode="fusion" (no bio-plasticity)`.
  - `THREAT_SEEDS` (`n=16`, disjoint from sealed & retired seeds) closed-loop threat evaluation.
  - Strictly one-shot `SEALED_SEEDS_V11` (`n=10`) via `run_sealed_eval` (requires `--run-sealed` on GPU runs).
  - `--smoke-cpu`: zero-GPU `<60s` end-to-end verification across Wave 0 ablation, 1-iter RL train,
    `DEV_SEEDS_6` eval, `closed-loop-threats` subset, and 0.25d `sealed-field` smoke, asserting:
      `fallbacks == 0`, `waiting_rest_share == 0.0`, `max_tokens <= 256`,
      `protocolHashMatch == True`, and `danger_zones == 0`.
"""
from __future__ import annotations

import argparse
from dataclasses import asdict
import gc
import json
from pathlib import Path
import shutil
import sys
import time
from typing import Any

import torch

sys.path.insert(0, str(Path(__file__).resolve().parent))

from d1_omni_backend import BaseD1Backend, D1OmniBackend, MockD1OmniBackend
from d1_rl import (
    DEV_SEEDS_6,
    SEALED_SEEDS_V11,
    THREAT_SEEDS,
    run_closed_loop_threats,
    run_dev_eval,
    run_rl_training,
    run_sealed_eval,
)
from ladybug_memory import LadybugMemoryConfig, PACKET_V2_MAX_TOKENS
from test_2b_gpu_parity import run_2b_gpu_parity


def append_ledger(ledger_path: Path, entry: dict[str, Any]) -> None:
    ledger_path.parent.mkdir(parents=True, exist_ok=True)
    with ledger_path.open("a", encoding="utf-8") as f:
        f.write(json.dumps(entry) + "\n")


def passes_v11_viability(dev: dict[str, Any], *, strict_bio: bool = True) -> tuple[bool, str]:
    if int(dev.get("deaths", 0)) > 0:
        return False, f"deaths={dev.get('deaths')}"
    if int(dev.get("fallbacks", 0)) > 0:
        return False, f"fallbacks={dev.get('fallbacks')}"
    if float(dev.get("waiting_rest_share", 0.0)) > 0.0:
        return False, f"waiting_rest_share={dev.get('waiting_rest_share')}"
    if strict_bio:
        if float(dev.get("day_groom", 0.0)) < 0.020:
            return False, f"groom_collapse={dev.get('day_groom')}"
        if float(dev.get("mean_daily_km", 0.0)) < 1.35:
            return False, f"km_collapse={dev.get('mean_daily_km')}"
        if float(dev.get("night_nest_share", 1.0)) < 0.65:
            return False, f"nocturnal_drift={dev.get('night_nest_share')}"
    return True, "ok"


def threat_composite_v11(threats: dict[str, Any]) -> float:
    by_k = threats.get("by_kind", {})
    snake = float(by_k.get("snake_model", {}).get("metrics", {}).get("spatial_evasion_rate", 0.0))
    small_ret = float(by_k.get("playback_small_party", {}).get("metrics", {}).get("retreat_rate", 0.0))
    large_app = float(by_k.get("playback_large_party", {}).get("metrics", {}).get("net_approach_rate", 0.0))
    return round(0.50 * snake + 0.35 * small_ret + 0.15 * large_app, 4)


def _free_device_memory() -> None:
    gc.collect()
    if torch.cuda.is_available():
        torch.cuda.empty_cache()
    elif getattr(torch, "mps", None) is not None and hasattr(torch.mps, "empty_cache"):
        try:
            torch.mps.empty_cache()
        except Exception:
            pass


def _record_invariant_stats(
    tracker: dict[str, Any],
    *,
    fallbacks: int = 0,
    waiting_rest_share: float = 0.0,
    graph: dict[str, Any] | None = None,
) -> None:
    tracker["total_fallbacks"] += int(fallbacks)
    tracker["max_waiting_rest_share"] = max(tracker["max_waiting_rest_share"], float(waiting_rest_share))
    if isinstance(graph, dict):
        tracker["max_packet_tokens"] = max(tracker["max_packet_tokens"], int(graph.get("max_packet_tokens", 0)))
        tracker["total_danger_zones"] += int(graph.get("danger_zones", 0))


def run_v11_campaign(args: argparse.Namespace) -> dict[str, Any]:
    root = Path(args.out_dir)
    root.mkdir(parents=True, exist_ok=True)
    ledger = root / "ledger.jsonl"
    t0 = time.monotonic()

    smoke = bool(args.smoke_cpu)
    model_id = "mock" if smoke else args.model
    dev_horizon = 0.05 if smoke else float(args.dev_horizon_days)
    dev_seeds = list(DEV_SEEDS_6)
    threat_seeds = list(THREAT_SEEDS[:2]) if smoke else list(THREAT_SEEDS)
    sealed_seeds = list(SEALED_SEEDS_V11[:2]) if smoke else list(SEALED_SEEDS_V11)
    sealed_days = 0.25 if smoke else float(args.sealed_days)

    if model_id == "mock":
        backend: BaseD1Backend = MockD1OmniBackend("mock/d1-Omni-2B")
    else:
        backend = D1OmniBackend(
            model_id=model_id,
            rank=args.rank,
            alpha=args.alpha,
            device=args.device,
            seed=args.seed,
            train_micro_batch_size=args.train_micro_batch_size,
            local_files_only=args.local_files_only,
        )

    init_adapter = Path(args.init_adapter) if args.init_adapter else None
    if init_adapter is not None and init_adapter.exists():
        backend.load_adapter(init_adapter)
        print(f"=== Loaded initial adapter from {init_adapter} ===", flush=True)

    champ_dir = root / "champion_adapter"
    if not champ_dir.exists():
        backend.save_adapter(champ_dir, meta={"source": str(init_adapter or "base")})

    # Optional pre-flight 2B GPU parity gate before spending GPU hours on RL
    gpu_parity_report: dict[str, Any] | None = None
    if args.verify_gpu and not smoke:
        if isinstance(backend, D1OmniBackend) and backend.family == "d1_omni_2b":
            print("\n================ PRE-FLIGHT: d1-Omni-2B GPU PARITY CHECK ================", flush=True)
            gpu_parity_report = run_2b_gpu_parity(
                backend=backend,
                batch_size=min(8, max(2, int(args.train_micro_batch_size))),
                seed=args.seed,
            )
            print(json.dumps(gpu_parity_report, indent=2), flush=True)
        else:
            gpu_parity_report = {"ok": True, "skipped": True, "reason": f"backend={type(backend).__name__}"}

    invariants: dict[str, Any] = {
        "total_fallbacks": 0,
        "max_waiting_rest_share": 0.0,
        "max_packet_tokens": 0,
        "total_danger_zones": 0,
    }

    def _save_stage(stage_id: str, data: dict[str, Any]) -> None:
        p = root / stage_id / "stage_result.json"
        p.parent.mkdir(parents=True, exist_ok=True)
        p.write_text(json.dumps(data, indent=2), encoding="utf-8")

    def _load_stage(stage_id: str) -> dict[str, Any] | None:
        if smoke:
            return None
        p = root / stage_id / "stage_result.json"
        return json.loads(p.read_text(encoding="utf-8")) if p.is_file() else None

    # ==================================================================
    # WAVE 0 / WAVE 1: Single-Axis Memory & Bio-Plasticity Ablation on DEV_SEEDS_6
    # ==================================================================
    print(
        f"\n================ v11 WAVE 0/1: MEMORY & BIO-PLASTICITY ABLATION "
        f"(DEV_SEEDS_6 n={len(dev_seeds)}, {dev_horizon}d) ================",
        flush=True,
    )
    if args.no_bio_plasticity:
        w0_specs: list[tuple[str, str, LadybugMemoryConfig]] = [
            ("v11-w0-mem-off", "memory_mode=off", LadybugMemoryConfig(mode="off", bio_plasticity=False)),
            ("v11-w0-mem-context-nobio", "memory_mode=context_no_bio", LadybugMemoryConfig(mode="context", sym_lambda=0.0, bio_plasticity=False)),
            ("v11-w0-mem-fusion-nobio", "memory_mode=fusion_no_bio", LadybugMemoryConfig(mode="fusion", sym_lambda=args.sym_lambda, bio_plasticity=False)),
        ]
    else:
        w0_specs = [
            ("v11-w0-mem-off", "memory_mode=off", LadybugMemoryConfig(mode="off", bio_plasticity=False)),
            ("v11-w0-mem-context", "memory_mode=context", LadybugMemoryConfig(mode="context", sym_lambda=0.0, bio_plasticity=True)),
            ("v11-w0-mem-fusion-bio", "memory_mode=fusion+bio", LadybugMemoryConfig(mode="fusion", sym_lambda=args.sym_lambda, bio_plasticity=True)),
            ("v11-w0-mem-fusion-nobio", "memory_mode=fusion_no_bio", LadybugMemoryConfig(mode="fusion", sym_lambda=args.sym_lambda, bio_plasticity=False)),
        ]

    w0_results: list[dict[str, Any]] = []
    for sid, axis, mcfg in w0_specs:
        cached = _load_stage(sid)
        if cached is not None:
            res = cached
        else:
            backend.load_adapter(champ_dir)
            dev6 = run_dev_eval(
                backend=backend,
                mem_cfg=mcfg,
                seeds=dev_seeds,
                burn_in_days=0.0,
                horizon_days=dev_horizon,
                min_age=0.0,
                temperature=args.temperature,
                batch_window_ticks=0,
                flat_menu=False,
            )
            res = {"run_id": sid, "axis": axis, "mem_cfg": asdict(mcfg), "dev6": dev6}
            _save_stage(sid, res)
            append_ledger(ledger, {
                "ts": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()),
                "run_id": sid,
                "parent_id": "init",
                "model": model_id,
                "axis": axis,
                "mem_cfg": asdict(mcfg),
                "dev": dev6,
                "verdict": "ABLATION",
            })
            _free_device_memory()
        d = res["dev6"]
        _record_invariant_stats(
            invariants,
            fallbacks=int(d.get("fallbacks", 0)),
            waiting_rest_share=float(d.get("waiting_rest_share", 0.0)),
            graph=d.get("graph"),
        )
        w0_results.append(res)
        print(
            f"  -> [{sid}] dev6_t1={d['tier1_score']:.4f} fruit={d['fruit_share']} party={d['mean_party_size']} "
            f"km={d['mean_daily_km']} fb={d['fallbacks']} wait={d['waiting_rest_share']} "
            f"max_tok={d.get('graph', {}).get('max_packet_tokens', 0)} deaths={d['deaths']}",
            flush=True,
        )

    best_w0 = max(
        w0_results,
        key=lambda r: (
            1 if passes_v11_viability(r["dev6"], strict_bio=not smoke)[0] else 0,
            float(r["dev6"]["tier1_score"]),
        ),
    )
    champ_id = best_w0["run_id"]
    champ_score = float(best_w0["dev6"]["tier1_score"])
    champ_cfg = LadybugMemoryConfig(**best_w0["mem_cfg"])
    if smoke and champ_cfg.mode == "off":
        # In CPU smoke mode ensure RL + threats + sealed actively exercise LadybugDB & BioPlasticityLayer
        fusion_row = next(r for r in w0_results if r["mem_cfg"]["mode"] == "fusion")
        champ_id = fusion_row["run_id"]
        champ_score = float(fusion_row["dev6"]["tier1_score"])
        champ_cfg = LadybugMemoryConfig(**fusion_row["mem_cfg"])
    print(
        f"\n=== v11 WAVE 0/1 WINNER: {champ_id} (dev6_t1={champ_score:.4f}, mode={champ_cfg.mode}, "
        f"bio_plasticity={champ_cfg.bio_plasticity}) ===\n",
        flush=True,
    )

    # ==================================================================
    # WAVE 2: Single-Axis Semi-MDP Full-Menu Q-Critic MPO Hill-Climbing
    # ==================================================================
    print("\n================ v11 WAVE 2: SINGLE-AXIS RL HILL-CLIMBING ================", flush=True)
    if smoke:
        hc_stages: list[dict[str, Any]] = [
            {
                "run_id": "v11-smoke-rl-iter1",
                "axis": "semimdp_qcritic_mpo_smoke",
                "hypothesis": "End-to-end 1-iter v11 Semi-MDP Q-critic MPO smoke verification",
                "iters": 1,
                "worlds_per_iter": 2,
                "horizon_days": 0.05,
                "eta": 0.65,
                "kl_alpha_start": 0.12,
                "kl_alpha_end": 0.04,
                "lr": 1.0e-4,
                "lr_end": None,
                "epochs": 1,
                "brier_weight": 0.0,
                "critic_horizon_h": 4.0,
                "critic_tau_h": 2.0,
                "seed": args.seed,
            }
        ]
    else:
        hc_stages = [
            {
                "run_id": "v11-hc1-semimdp-qcritic-mpo",
                "axis": "semimdp_full_menu_qcritic_mpo",
                "hypothesis": "Full-data (0% discard) two-stage minAge=0 Semi-MDP Q-critic MPO baseline with 0.002 rollback deadband",
                "iters": 6,
                "worlds_per_iter": 4,
                "horizon_days": 1.0,
                "eta": 0.60,
                "kl_alpha_start": 0.12,
                "kl_alpha_end": 0.04,
                "lr": 1.0e-5,
                "lr_end": 3.0e-6,
                "epochs": 1,
                "brier_weight": 0.0,
                "critic_horizon_h": 4.0,
                "critic_tau_h": 2.0,
                "seed": args.seed + 101,
            },
            {
                "run_id": "v11-hc2-multiday-sleep-brier",
                "axis": "multiday_2d_hindgut_social_brier",
                "hypothesis": "2.0d rollouts for overnight SHY + Wrangham hindgut fiber ceiling (hind_deadband=0.28, hind_fiber=1.8) + social loneliness salience (1.8) + Brier (0.10) to recover fruit share, travel, and grooming",
                "iters": 4,
                "worlds_per_iter": 3,
                "horizon_days": 2.0,
                "eta": 0.50,
                "kl_alpha_start": 0.14,
                "kl_alpha_end": 0.06,
                "lr": 6.0e-6,
                "lr_end": 2.0e-6,
                "epochs": 1,
                "brier_weight": 0.10,
                "critic_horizon_h": 6.0,
                "critic_tau_h": 3.0,
                "critic_cost_weights": {"hind_deadband": 0.28, "hind_fiber": 1.8, "loneliness": 1.8},
                "seed": args.seed + 201,
            },
            {
                "run_id": "v11-hc3-lowlr-cosine-polish",
                "axis": "direct_wrangham_hindgut_8h_horizon",
                "hypothesis": "Direct unattenuated Wrangham hindgut NDF fiber cost (hind_linear=1.0, hind_deadband=0.25, hind_fiber=2.8) + 8h/4h semi-MDP horizon + social loneliness (2.0) to lift fruit share, travel, party size, and grooming without eroding survival",
                "iters": 4,
                "worlds_per_iter": 3,
                "horizon_days": 2.0,
                "eta": 0.45,
                "kl_alpha_start": 0.12,
                "kl_alpha_end": 0.05,
                "lr": 6.0e-6,
                "lr_end": 2.0e-6,
                "epochs": 1,
                "brier_weight": 0.10,
                "critic_horizon_h": 8.0,
                "critic_tau_h": 4.0,
                "critic_cost_weights": {"hind_linear": 1.0, "hind_deadband": 0.25, "hind_fiber": 2.8, "loneliness": 2.0},
                "seed": args.seed + 301,
            },
        ]

    stage_records: list[dict[str, Any]] = []
    for st in hc_stages:
        sid = st["run_id"]
        elapsed_min = (time.monotonic() - t0) / 60.0
        if not smoke and args.max_minutes > 0 and elapsed_min >= args.max_minutes:
            print(f"=== Time guard reached ({elapsed_min:.1f}m >= {args.max_minutes}m); moving to final eval ===", flush=True)
            break

        cached = _load_stage(sid)
        if cached is not None:
            print(f"[{sid}] Reusing cached stage: verdict={cached['verdict']} dev6_t1={cached['dev6']['tier1_score']}", flush=True)
            if cached["verdict"] == "KEEP":
                champ_id = sid
                champ_score = float(cached["dev6"]["tier1_score"])
                if (root / sid / "best_adapter").exists():
                    shutil.copytree(root / sid / "best_adapter", champ_dir, dirs_exist_ok=True)
            stage_records.append(cached)
            continue

        print(f"\n--- Running [{sid}] (parent={champ_id}, champ_dev6_t1={champ_score:.4f}) ---", flush=True)
        backend.load_adapter(champ_dir)
        stage_dir = root / sid
        train_sum = run_rl_training(
            backend=backend,
            mem_cfg=champ_cfg,
            out_dir=stage_dir,
            iters=st["iters"],
            worlds_per_iter=st["worlds_per_iter"],
            burn_in_days=0.0,
            horizon_days=st["horizon_days"],
            min_age=0.0,
            flat_menu=False,
            temperature=args.temperature,
            eta=st["eta"],
            kl_alpha_start=st["kl_alpha_start"],
            kl_alpha_end=st["kl_alpha_end"],
            kl_anchor="champion",
            lr=st["lr"],
            lr_end=st["lr_end"],
            epochs=st["epochs"],
            train_batch_size=args.train_batch_size,
            brier_weight=st["brier_weight"],
            max_train_samples=0,
            batch_window_ticks=0,
            dev_every=1,
            dev_horizon_days=dev_horizon,
            dev_temperature=args.temperature,
            dev_seeds=dev_seeds,
            advantage_mode="critic",
            critic_horizon_h=st["critic_horizon_h"],
            critic_tau_h=st["critic_tau_h"],
            critic_cost_weights=st.get("critic_cost_weights"),
            monotonic_rollback=True,
            rollback_deadband=0.002,
            initial_best_dev=champ_score,
            seed=st["seed"],
        )

        # Inspect training history invariants
        hist_path = stage_dir / "history.jsonl"
        if hist_path.is_file():
            for line in hist_path.read_text(encoding="utf-8").splitlines():
                if not line.strip():
                    continue
                hrec = json.loads(line)
                tr_agg = hrec.get("train", {})
                _record_invariant_stats(
                    invariants,
                    fallbacks=int(tr_agg.get("fallbacks", 0)),
                    waiting_rest_share=float(tr_agg.get("waiting_rest_share", 0.0)),
                    graph=hrec.get("graph"),
                )
                if "dev" in hrec:
                    dv_agg = hrec["dev"]
                    _record_invariant_stats(
                        invariants,
                        fallbacks=int(dv_agg.get("fallbacks", 0)),
                        waiting_rest_share=float(dv_agg.get("waiting_rest_share", 0.0)),
                        graph=dv_agg.get("graph"),
                    )

        cand_adapter = stage_dir / "best_adapter"
        if not cand_adapter.exists():
            cand_adapter = stage_dir / "latest_adapter"
        backend.load_adapter(cand_adapter)
        dev6 = run_dev_eval(
            backend=backend,
            mem_cfg=champ_cfg,
            seeds=dev_seeds,
            burn_in_days=0.0,
            horizon_days=dev_horizon,
            min_age=0.0,
            temperature=args.temperature,
            batch_window_ticks=0,
            flat_menu=False,
        )
        _record_invariant_stats(
            invariants,
            fallbacks=int(dev6.get("fallbacks", 0)),
            waiting_rest_share=float(dev6.get("waiting_rest_share", 0.0)),
            graph=dev6.get("graph"),
        )
        viable, reason = passes_v11_viability(dev6, strict_bio=not smoke)
        s_dev = float(dev6["tier1_score"])
        prev_champ = champ_id
        if viable and s_dev > champ_score + 0.002:
            verdict = "KEEP"
            champ_id = sid
            champ_score = s_dev
            shutil.copytree(cand_adapter, champ_dir, dirs_exist_ok=True)
        else:
            verdict = f"DISCARD ({reason if not viable else 'below_deadband'})"
            backend.load_adapter(champ_dir)

        rec = {
            "ts": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()),
            "run_id": sid,
            "parent_id": prev_champ,
            "model": model_id,
            "axis": st["axis"],
            "hypothesis": st["hypothesis"],
            "mem_cfg": asdict(champ_cfg),
            "dev6": dev6,
            "verdict": verdict,
            "champion_id": champ_id,
            "champion_dev6_tier1": round(champ_score, 4),
            "train_summary": train_sum,
        }
        _save_stage(sid, rec)
        append_ledger(ledger, rec)
        stage_records.append(rec)
        _free_device_memory()

    # ==================================================================
    # WAVE 3: Final DEV_SEEDS_6 + Closed-Loop Threats + One-Shot Sealed Eval
    # ==================================================================
    print("\n================ v11 WAVE 3: FINAL DEV_SEEDS_6 + THREATS + SEALED ================", flush=True)
    backend.load_adapter(champ_dir)
    final_dev6 = run_dev_eval(
        backend=backend,
        mem_cfg=champ_cfg,
        seeds=dev_seeds,
        burn_in_days=0.0,
        horizon_days=dev_horizon,
        min_age=0.0,
        temperature=args.temperature,
        batch_window_ticks=0,
        flat_menu=False,
    )
    _record_invariant_stats(
        invariants,
        fallbacks=int(final_dev6.get("fallbacks", 0)),
        waiting_rest_share=float(final_dev6.get("waiting_rest_share", 0.0)),
        graph=final_dev6.get("graph"),
    )

    final_threats: dict[str, Any] = {}
    if not args.skip_threats:
        final_threats = run_closed_loop_threats(
            backend=backend,
            mem_cfg=champ_cfg,
            seeds=threat_seeds,
            temperature=0.4,
            flat_menu=False,
            control_min_age=0.0,
        )
        _record_invariant_stats(
            invariants,
            fallbacks=int(final_threats.get("fallbacks", 0)),
            waiting_rest_share=0.0,
            graph=final_threats.get("graph"),
        )
        (root / "threats_v11_champion.json").write_text(json.dumps(final_threats, indent=2), encoding="utf-8")

    final_sealed: dict[str, Any] | None = None
    if smoke or args.run_sealed:
        persist_dir = root / "sealed_v11_ladybug_graphs"
        if persist_dir.exists():
            shutil.rmtree(persist_dir)
        final_sealed = run_sealed_eval(
            backend=backend,
            mem_cfg=champ_cfg,
            seeds=sealed_seeds,
            days=sealed_days,
            burn_in_days=0.0,
            min_age=0.0,
            flat_menu=False,
            temperature=args.temperature,
            batch_window_ticks=0,
            persist_dir=persist_dir,
        )
        _record_invariant_stats(
            invariants,
            fallbacks=int(final_sealed.get("fallbacks", 0)),
            waiting_rest_share=float(final_sealed.get("waitingRestShare", 0.0)),
            graph=final_sealed.get("graph"),
        )
        (root / "sealed_v11_champion.json").write_text(json.dumps(final_sealed, indent=2), encoding="utf-8")

    # Hard smoke-mode assertions verifying every v11 contract end-to-end
    if smoke:
        assert invariants["total_fallbacks"] == 0, f"Smoke invariant failed: fallbacks={invariants['total_fallbacks']}"
        assert invariants["max_waiting_rest_share"] == 0.0, (
            f"Smoke invariant failed: waiting_rest_share={invariants['max_waiting_rest_share']}"
        )
        assert invariants["max_packet_tokens"] <= PACKET_V2_MAX_TOKENS, (
            f"Smoke invariant failed: max_tokens={invariants['max_packet_tokens']} > {PACKET_V2_MAX_TOKENS}"
        )
        assert invariants["total_danger_zones"] == 0, (
            f"Smoke invariant failed: danger_zones={invariants['total_danger_zones']}"
        )
        assert final_sealed is not None and final_sealed.get("protocolHashMatch") is True, (
            f"Smoke invariant failed: protocolHashMatch={final_sealed.get('protocolHashMatch') if final_sealed else None}"
        )

    report = {
        "version": "v11",
        "smoke_cpu": smoke,
        "model": model_id,
        "champion_id": champ_id,
        "champion_adapter": str(champ_dir),
        "champion_mem_cfg": asdict(champ_cfg),
        "gpu_parity": gpu_parity_report,
        "wave0_ablations": [
            {
                "run_id": r["run_id"],
                "axis": r["axis"],
                "tier1_score": r["dev6"]["tier1_score"],
                "deaths": r["dev6"]["deaths"],
                "fallbacks": r["dev6"]["fallbacks"],
                "waiting_rest_share": r["dev6"]["waiting_rest_share"],
                "max_packet_tokens": r["dev6"].get("graph", {}).get("max_packet_tokens", 0),
                "danger_zones": r["dev6"].get("graph", {}).get("danger_zones", 0),
            }
            for r in w0_results
        ],
        "wave2_stages": [
            {
                "run_id": r["run_id"],
                "axis": r["axis"],
                "verdict": r["verdict"],
                "tier1_score": r["dev6"]["tier1_score"],
                "deaths": r["dev6"]["deaths"],
                "fallbacks": r["dev6"]["fallbacks"],
                "champion_id": r["champion_id"],
            }
            for r in stage_records
        ],
        "invariants": invariants,
        "final_dev6": final_dev6,
        "final_threats": final_threats,
        "final_threat_score": threat_composite_v11(final_threats) if final_threats else None,
        "final_sealed_summary": (
            {
                "seeds": sealed_seeds,
                "days": sealed_days,
                "protocolHash": final_sealed.get("protocolHash"),
                "protocolHashMatch": final_sealed.get("protocolHashMatch"),
                "deaths": final_sealed.get("deaths"),
                "decisions": final_sealed.get("decisions"),
                "fallbacks": final_sealed.get("fallbacks"),
                "waitingRestShare": final_sealed.get("waitingRestShare"),
                "summary": final_sealed.get("summary"),
                "graph": final_sealed.get("graph"),
            }
            if final_sealed is not None
            else None
        ),
        "elapsed_sec": round(time.monotonic() - t0, 2),
    }
    (root / "campaign_v11_report.json").write_text(json.dumps(report, indent=2), encoding="utf-8")
    print(
        f"\n=== CAMPAIGN v11 COMPLETE ({report['elapsed_sec']}s, smoke_cpu={smoke}) ===\n"
        f"  Champion:    {champ_id} (mode={champ_cfg.mode}, bio_plasticity={champ_cfg.bio_plasticity})\n"
        f"  Invariants:  fallbacks={invariants['total_fallbacks']} wait_rest={invariants['max_waiting_rest_share']} "
        f"max_tok={invariants['max_packet_tokens']} danger_zones={invariants['total_danger_zones']}\n"
        f"  Final Dev6:  t1={final_dev6['tier1_score']} fruit={final_dev6['fruit_share']} party={final_dev6['mean_party_size']} "
        f"km={final_dev6['mean_daily_km']} deaths={final_dev6['deaths']}\n"
        + (
            f"  Sealed:      hashMatch={final_sealed.get('protocolHashMatch')} fb={final_sealed.get('fallbacks')} "
            f"wait={final_sealed.get('waitingRestShare')} deaths={final_sealed.get('deaths')}\n"
            if final_sealed is not None
            else "  Sealed:      skipped (pass --run-sealed for strictly one-shot 10-seed eval)\n"
        ),
        flush=True,
    )
    return report


def build_arg_parser() -> argparse.ArgumentParser:
    p = argparse.ArgumentParser(description="ChimpBench v11 Auto-Research & Hill-Climbing Orchestrator")
    p.add_argument("--model", default="LiquidAI/d1-Omni-2B")
    p.add_argument("--init-adapter", default="")
    p.add_argument("--out-dir", default="artifacts/v11/campaign-2b")
    p.add_argument("--device", default="auto")
    p.add_argument("--local-files-only", action="store_true")
    p.add_argument("--rank", type=int, default=16)
    p.add_argument("--alpha", type=float, default=32.0)
    p.add_argument("--temperature", type=float, default=0.85)
    p.add_argument("--sym-lambda", type=float, default=0.35)
    p.add_argument("--no-bio-plasticity", action="store_true")
    p.add_argument("--train-batch-size", type=int, default=16)
    p.add_argument("--train-micro-batch-size", type=int, default=8)
    p.add_argument("--dev-horizon-days", type=float, default=2.0)
    p.add_argument("--sealed-days", type=float, default=7.0)
    p.add_argument("--max-minutes", type=float, default=240.0)
    p.add_argument("--seed", type=int, default=42)
    p.add_argument("--verify-gpu", action="store_true", help="Run d1-Omni-2B GPU parity check before Wave 0")
    p.add_argument("--run-sealed", action="store_true", help="Run strictly one-shot SEALED_SEEDS_V11 (n=10) at Wave 3")
    p.add_argument("--skip-threats", action="store_true")
    p.add_argument("--smoke-cpu", action="store_true", help="Fast <60s zero-GPU end-to-end campaign verification on MockD1OmniBackend")
    return p


def main() -> None:
    args = build_arg_parser().parse_args()
    run_v11_campaign(args)


if __name__ == "__main__":
    main()
