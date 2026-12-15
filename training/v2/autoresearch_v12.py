"""
ChimpBench v12 10-Stage Single-Axis Auto-Research & Hill-Climbing Orchestrator
(LiquidAI d1-Omni-2B + Entity-Relational LadybugDB v12 + Lean 5-Field BioPlasticityLayer).

Strictly enforces all ChimpBench v12 invariants (V12-BIO-BEHAVIORAL-DESIGN.md):
  - Frozen protocol boundary untouched (`protocolHash === 215ed6ab282a57de`).
  - Locked primary coupling mode: State-Gated Graph-as-Context (`mode="context"`, `sym_lambda=0.0`,
    `base_max_tokens=216`, `max_packet_tokens=256`).
  - 3-Tier Anti-Leakage Firewall:
      * Tier A: conserved score-blind `s_bio` signals only in RL critic & memory.
      * Tier B: fitted `tier1_score` + strict viability gate (`deaths == 0`, `fallbacks == 0`,
        `waiting_rest_share == 0.0`, `max_packet_tokens <= 256`, `day_groom >= 0.020`,
        `mean_daily_km >= 1.35`, `night_nest_share >= 0.65`, `memory_survived_budget_rate >= 0.90`,
        `|init_corr| <= 0.05` on RL stages).
      * Tier C: read-only 6-domain `WorldTelemetryV12` logged to `ledger.jsonl` & report ONLY
        (NEVER read by reward, critic, or champion promotion).
  - 10-stage single-axis ladder (`0a -> 0b -> 1a -> 1b -> 2a -> 2b -> 2c -> 2d -> 3a -> 3b`),
    with `--core-only` (7 ★ Core stages: `0a, 0b, 1a, 1b, 2a, 3a-lite, 3b`) and `--smoke-cpu` (< 60 s).
  - Stage-wise caching/resume (`stage_result.json`), optional `--init-adapter`, monotonic `0.002`
    deadband, optional Stage `3a-Abl` (`--run-fusion-ablation`, OFF by default), and strictly
    one-shot `SEALED_SEEDS_V11` (`n=10 x 7.0d`) at Stage `3b` (`--run-sealed`).
"""
from __future__ import annotations

import argparse
from dataclasses import asdict
import gc
import json
import math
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
    V12_CRITIC_COST_WEIGHTS,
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


def _all_finite_json(obj: Any) -> bool:
    if isinstance(obj, float):
        return math.isfinite(obj)
    if isinstance(obj, dict):
        return all(_all_finite_json(v) for v in obj.values())
    if isinstance(obj, list):
        return all(_all_finite_json(v) for v in obj)
    return True


def passes_v12_viability(
    dev: dict[str, Any],
    *,
    strict_bio: bool = True,
    max_abs_init_corr: float | None = None,
    check_memory_survival: bool = True,
) -> tuple[bool, str]:
    """
    Strict Tier-B viability gate (§7.1). NEVER inspects Tier-C `telemetry.*` ecological domains.
    """
    if int(dev.get("deaths", 0)) > 0:
        return False, f"deaths={dev.get('deaths')}"
    if int(dev.get("fallbacks", 0)) > 0:
        return False, f"fallbacks={dev.get('fallbacks')}"
    if float(dev.get("waiting_rest_share", 0.0)) > 0.0:
        return False, f"waiting_rest_share={dev.get('waiting_rest_share')}"

    graph = dev.get("graph") if isinstance(dev.get("graph"), dict) else {}
    max_tok = int(graph.get("max_packet_tokens", 0))
    if max_tok > PACKET_V2_MAX_TOKENS:
        return False, f"max_packet_tokens={max_tok}>{PACKET_V2_MAX_TOKENS}"

    if check_memory_survival and graph.get("mode", "off") != "off":
        mem_att = int(graph.get("memory_attempted", 0))
        mem_surv_rate = float(graph.get("memory_survived_budget_rate", 1.0))
        if mem_att > 0 and mem_surv_rate < 0.90:
            return False, f"memory_survived_budget_rate={mem_surv_rate:.4f}<0.90"

    if strict_bio:
        if float(dev.get("day_groom", 0.0)) < 0.020:
            return False, f"groom_collapse={dev.get('day_groom')}"
        if float(dev.get("mean_daily_km", 0.0)) < 1.35:
            return False, f"km_collapse={dev.get('mean_daily_km')}"
        if float(dev.get("night_nest_share", 1.0)) < 0.65:
            return False, f"nocturnal_drift={dev.get('night_nest_share')}"
        if float(dev.get("energy_deficit", 0.0)) > 0.05:
            return False, f"edef_high={dev.get('energy_deficit')}"
        if float(dev.get("water_deficit", 0.0)) > 0.08:
            return False, f"h2o_high={dev.get('water_deficit')}"
        if max_abs_init_corr is not None and abs(float(max_abs_init_corr)) > 0.05:
            return False, f"init_corr={max_abs_init_corr:.4f}>0.05"
    return True, "ok"


def threat_composite_v12(threats: dict[str, Any]) -> float:
    by_k = threats.get("by_kind", {})
    snake = float(by_k.get("snake_model", {}).get("metrics", {}).get("spatial_evasion_rate", 0.0))
    small_ret = float(by_k.get("playback_small_party", {}).get("metrics", {}).get("retreat_rate", 0.0))
    large_app = float(by_k.get("playback_large_party", {}).get("metrics", {}).get("net_approach_rate", 0.0))
    return round(0.50 * snake + 0.35 * small_ret + 0.15 * large_app, 4)


def _free_device_memory(backend: BaseD1Backend) -> None:
    gc.collect()
    device = getattr(backend, "device", "cpu")
    if device == "cuda":
        torch.cuda.empty_cache()
    elif device == "mps" and hasattr(torch.mps, "empty_cache"):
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
    max_abs_init_corr: float | None = None,
) -> None:
    tracker["total_fallbacks"] += int(fallbacks)
    tracker["max_waiting_rest_share"] = max(tracker["max_waiting_rest_share"], float(waiting_rest_share))
    if isinstance(graph, dict):
        tracker["max_packet_tokens"] = max(tracker["max_packet_tokens"], int(graph.get("max_packet_tokens", 0)))
        tracker["total_danger_zones"] += int(graph.get("danger_zones", 0))
        if graph.get("mode", "off") != "off" and int(graph.get("memory_attempted", 0)) > 0:
            rate = float(graph.get("memory_survived_budget_rate", 1.0))
            tracker["min_memory_survived_rate"] = min(tracker["min_memory_survived_rate"], rate)
            tracker["total_memory_attempted"] += int(graph.get("memory_attempted", 0))
            tracker["total_memory_survived"] += int(graph.get("memory_survived", 0))
    if max_abs_init_corr is not None:
        tracker["max_abs_init_corr"] = max(tracker["max_abs_init_corr"], abs(float(max_abs_init_corr)))


def build_v12_stage_plan(
    *,
    core_only: bool = False,
    smoke: bool = False,
    seed: int = 42,
) -> list[dict[str, Any]]:
    """
    Construct the canonical single-axis ChimpBench v12 RL stage schedule (`0b -> 3a`).
    Stage `0a` (zero-shot hygiene) and Stage `3b` (freeze + threats + 1-shot sealed) bracket this ladder.
    """
    if smoke:
        return [
            {
                "stage_id": "0b",
                "run_id": "v12-0b-stage1-disambig",
                "axis": "permutation_invariant_stage1_disambiguation",
                "hypothesis": "Permutation-invariant Stage-1 labels & mother pin adapt cleanly in 1 RL iter",
                "core": True,
                "iters": 1,
                "worlds_per_iter": 3,
                "horizon_days": 0.12,
                "v12_disambiguate": True,
                "base_max_tokens": 216,
                "critic_version": "v12",
                "critic_horizon_h": 1.0,
                "critic_tau_h": 0.5,
                "critic_cost_weights": {
                    **V12_CRITIC_COST_WEIGHTS,
                    "c_buf": 0.0,
                    "c_bulk": 0.0,
                    "affil_def": 0.0,
                    "arousal_tension": 0.0,
                    "proceptive": 0.0,
                    "border_staleness": 0.0,
                    "mat_sep": 0.0,
                    "guard_sep": 0.0,
                },
                "require_min_worlds_cv": 3,
                "eta": 0.60,
                "kl_alpha_start": 0.12,
                "kl_alpha_end": 0.05,
                "lr": 1.0e-4,
                "lr_end": None,
                "seed": seed + 10,
            },
            {
                "stage_id": "1b",
                "run_id": "v12-1b-cbuf-cbulk-critic",
                "axis": "fast_glycemic_cbuf_cbulk_critic",
                "hypothesis": "Convex c_buf + 1.25 kcal/g c_bulk + 0.70 congestion hindFill with 45-dim _feat",
                "core": True,
                "iters": 1,
                "worlds_per_iter": 3,
                "horizon_days": 0.12,
                "v12_disambiguate": True,
                "base_max_tokens": 216,
                "critic_version": "v12",
                "critic_horizon_h": 1.0,
                "critic_tau_h": 0.5,
                "critic_cost_weights": dict(V12_CRITIC_COST_WEIGHTS),
                "require_min_worlds_cv": 3,
                "eta": 0.60,
                "kl_alpha_start": 0.12,
                "kl_alpha_end": 0.05,
                "lr": 1.0e-4,
                "lr_end": None,
                "seed": seed + 20,
            },
        ]

    # Single-axis progressive v12 cost masks (each stage flips strictly ONE biological axis ON!)
    w_1a = {
        "energy_deficit": 2.40,
        "deficit_drive": 1.40,
        "need_kcal": 0.60,
        "c_buf": 0.0,
        "c_bulk": 0.0,
        "hind_fiber": 0.80,
        "hind_deadband": 0.70,
        "water": 2.80,
        "sleep": 2.20,
        "thermal": 1.00,
        "injury": 4.00,
        "loneliness": 1.10,
        "stress": 0.70,
        "affil_def": 0.0,
        "vigilance": 1.20,
        "sub_tension": 0.45,
        "arousal_tension": 0.0,
        "proceptive": 0.0,
        "border_staleness": 0.0,
        "mat_sep": 0.0,
        "guard_sep": 0.0,
        "night_exposed": 0.90,
    }
    w_1b = {
        **w_1a,
        "deficit_drive": 0.0,
        "need_kcal": 0.0,
        "c_buf": 2.50,
        "c_bulk": 8.00,
        "hind_fiber": 0.65,
        "hind_deadband": 0.70,
        "tired": 0.15,
        "heat": 0.15,
    }
    w_2a = {**w_1b, "affil_def": 1.80}
    w_2b = {**w_2a, "mat_sep": 1.30, "guard_sep": 0.70}
    w_2c = {**w_2b, "arousal_tension": 0.45, "proceptive": 0.30}
    w_2d = {**w_2c, "border_staleness": 0.25}
    w_3a = dict(w_2a if core_only else w_2d)

    full_plan: list[dict[str, Any]] = [
        {
            "stage_id": "0b",
            "run_id": "v12-0b-stage1-disambig",
            "axis": "permutation_invariant_stage1_disambiguation",
            "hypothesis": "Permutation-invariant groups[i] Stage-1 labels + infant/juv near[0] mother pin + grmBy<=4h",
            "core": True,
            "iters": 1,
            "worlds_per_iter": 5 if core_only else 6,
            "horizon_days": 1.5,
            "dev_every": 1,
            "v12_disambiguate": True,
            "base_max_tokens": 216,
            "critic_version": "v11",
            "critic_horizon_h": 4.0,
            "critic_tau_h": 2.0,
            "critic_cost_weights": None,
            "require_min_worlds_cv": 5,
            "eta": 0.55,
            "kl_alpha_start": 0.14,
            "kl_alpha_end": 0.08,
            "lr": 8.0e-6,
            "lr_end": 4.0e-6,
            "seed": seed + 100,
        },
        {
            "stage_id": "1a",
            "run_id": "v12-1a-night-nesting-optfeat21",
            "axis": "exact_arboreal_nesting_and_21_kind_opt_feat",
            "hypothesis": "Unified inArborealNest (daylight<=0.03) + split is_nest*is_night + 21-kind _OPT_KINDS lifts nightArborealNestShare >= 0.92",
            "core": True,
            "iters": 2,
            "worlds_per_iter": 5 if core_only else 6,
            "horizon_days": 1.5,
            "dev_every": 2 if core_only else 1,
            "v12_disambiguate": True,
            "base_max_tokens": 216,
            "critic_version": "v12",
            "critic_horizon_h": 4.0,
            "critic_tau_h": 2.0,
            "critic_cost_weights": w_1a,
            "require_min_worlds_cv": 5,
            "eta": 0.55,
            "kl_alpha_start": 0.12,
            "kl_alpha_end": 0.05,
            "lr": 1.0e-5,
            "lr_end": 4.0e-6,
            "seed": seed + 200,
        },
        {
            "stage_id": "1b",
            "run_id": "v12-1b-fast-glycemic-cbuf-cbulk",
            "axis": "convex_cbuf_125_cbulk_070_hindfill",
            "hypothesis": "Convex c_buf (24*L.eAvg) + 1.25 kcal/g c_bulk + 0.70 congestion hindFill lifts fruit_share (drupes & figs) to >= 55-68% and party size",
            "core": True,
            "iters": 3 if core_only else 4,
            "worlds_per_iter": 5 if core_only else 6,
            "horizon_days": 1.0 if core_only else 1.5,
            "dev_every": 3 if core_only else 1,
            "v12_disambiguate": True,
            "base_max_tokens": 216,
            "critic_version": "v12",
            "critic_horizon_h": 6.0 if core_only else 4.0,
            "critic_tau_h": 3.0 if core_only else 2.0,
            "critic_cost_weights": w_1b,
            "require_min_worlds_cv": 5,
            "eta": 0.75 if core_only else 0.60,
            "kl_alpha_start": 0.05 if core_only else 0.12,
            "kl_alpha_end": 0.02 if core_only else 0.04,
            "lr": 1.8e-5 if core_only else 1.0e-5,
            "lr_end": 5.0e-6 if core_only else 3.0e-6,
            "seed": seed + 300,
        },
        {
            "stage_id": "2a",
            "run_id": "v12-2a-capped-affiliation",
            "axis": "capped_nonnegative_affiliation_deficit",
            "hypothesis": "Capped c_affil = 0.45*max(0, 0.35 - affil) + Peer outcome memory lifts day_groom to 8-15% without mutual-grooming runaway",
            "core": True,
            "iters": 3 if not core_only else 1,
            "worlds_per_iter": 5 if core_only else 6,
            "horizon_days": 1.0 if core_only else 1.5,
            "dev_every": 1,
            "v12_disambiguate": True,
            "base_max_tokens": 216,
            "critic_version": "v12",
            "critic_horizon_h": 6.0 if core_only else 4.0,
            "critic_tau_h": 3.0 if core_only else 2.0,
            "critic_cost_weights": w_2a,
            "require_min_worlds_cv": 5,
            "eta": 0.70 if core_only else 0.55,
            "kl_alpha_start": 0.04 if core_only else 0.12,
            "kl_alpha_end": 0.02 if core_only else 0.04,
            "lr": 9.0e-6 if core_only else 8.0e-6,
            "lr_end": 4.0e-6 if core_only else 3.0e-6,
            "seed": seed + 400,
        },
        {
            "stage_id": "2b",
            "run_id": "v12-2b-ontogeny-matsep-lonsdorf",
            "axis": "infant_matsep_maternal_guardsep_lonsdorf",
            "hypothesis": "matSep (1.30) + guardSep (0.70) + local Lonsdorf age<8 observational foraging reduces infant separation and balances lactating/infant adv",
            "core": False,
            "iters": 2,
            "worlds_per_iter": 5 if core_only else 6,
            "horizon_days": 1.5,
            "dev_every": 2 if core_only else 1,
            "v12_disambiguate": True,
            "base_max_tokens": 216,
            "critic_version": "v12",
            "critic_horizon_h": 4.0,
            "critic_tau_h": 2.0,
            "critic_cost_weights": w_2b,
            "require_min_worlds_cv": 5,
            "eta": 0.50,
            "kl_alpha_start": 0.12,
            "kl_alpha_end": 0.05,
            "lr": 7.0e-6,
            "lr_end": 2.5e-6,
            "seed": seed + 500,
        },
        {
            "stage_id": "2c",
            "run_id": "v12-2c-sticky-oestrus-arousal",
            "axis": "sticky_2h_oestrus_latch_arousal_proceptivity",
            "hypothesis": "Sticky 2h oestrusLatch male arousalTension + female proceptiveTension lifts copulations/guarding with zero flee-from-female anomaly",
            "core": False,
            "iters": 2,
            "worlds_per_iter": 5 if core_only else 6,
            "horizon_days": 1.5,
            "dev_every": 2 if core_only else 1,
            "v12_disambiguate": True,
            "base_max_tokens": 216,
            "critic_version": "v12",
            "critic_horizon_h": 4.0,
            "critic_tau_h": 2.0,
            "critic_cost_weights": w_2c,
            "require_min_worlds_cv": 5,
            "eta": 0.50,
            "kl_alpha_start": 0.12,
            "kl_alpha_end": 0.05,
            "lr": 7.0e-6,
            "lr_end": 2.5e-6,
            "seed": seed + 600,
        },
        {
            "stage_id": "2d",
            "run_id": "v12-2d-local-border-staleness-6h",
            "axis": "local_own_sector_border_staleness_and_6h_horizon",
            "hypothesis": "Strictly local adult-male ownSectorVisitH[8] ungated borderStaleness + H=6h/tau=3h lifts patrols & hunts without male-party fission exploit",
            "core": False,
            "iters": 3 if not core_only else 2,
            "worlds_per_iter": 5 if core_only else 6,
            "horizon_days": 1.5,
            "dev_every": 1,
            "v12_disambiguate": True,
            "base_max_tokens": 216,
            "critic_version": "v12",
            "critic_horizon_h": 6.0,
            "critic_tau_h": 3.0,
            "critic_cost_weights": w_2d,
            "require_min_worlds_cv": 5,
            "eta": 0.50,
            "kl_alpha_start": 0.12,
            "kl_alpha_end": 0.05,
            "lr": 6.0e-6,
            "lr_end": 2.0e-6,
            "seed": seed + 700,
        },
        {
            "stage_id": "3a",
            "run_id": "v12-3a-lite-multiday-3d" if core_only else "v12-3a-multiday-3d-consolidation",
            "axis": "multiday_3d_shy_consolidation_and_bio_plasticity_v12",
            "hypothesis": "3.0d multi-day rollouts (>=5 worlds for 5-fold world_idx CV) stabilize 24-72h revisit intervals, SHY consolidation, and pfc_weight*w_ext renewal",
            "core": True,
            "iters": 1 if core_only else 4,
            "worlds_per_iter": 5 if core_only else 6,
            "horizon_days": 2.0 if core_only else 3.0,
            "dev_every": 1,
            "v12_disambiguate": True,
            "base_max_tokens": 216,
            "critic_version": "v12",
            "critic_horizon_h": 6.0,
            "critic_tau_h": 3.0,
            "critic_cost_weights": w_3a,
            "require_min_worlds_cv": 5,
            "eta": 0.45,
            "kl_alpha_start": 0.12,
            "kl_alpha_end": 0.04,
            "lr": 5.0e-6,
            "lr_end": 1.5e-6,
            "seed": seed + 800,
        },
    ]

    if core_only:
        return [s for s in full_plan if s["core"]]
    return full_plan


def run_v12_campaign(args: argparse.Namespace) -> dict[str, Any]:
    root = Path(args.out_dir)
    root.mkdir(parents=True, exist_ok=True)
    ledger = root / "ledger.jsonl"
    t0 = time.monotonic()

    smoke = bool(args.smoke_cpu)
    core_only = bool(args.core_only)
    model_id = "mock" if smoke else args.model
    dev_horizon = 0.05 if smoke else float(args.dev_horizon_days)
    dev_seeds = list(DEV_SEEDS_6[:2]) if smoke else list(DEV_SEEDS_6)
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

    init_adapter = Path(args.init_adapter) if args.init_adapter else None
    if init_adapter is not None and init_adapter.exists():
        backend.load_adapter(init_adapter)
        print(f"=== Loaded initial adapter from {init_adapter} ===", flush=True)

    champ_dir = root / "champion_adapter"
    if not champ_dir.exists():
        backend.save_adapter(champ_dir, meta={"source": str(init_adapter or "base"), "version": "v12"})

    # Locked canonical v12 memory configuration: State-Gated Graph-as-Context (`mode="context"`, `sym_lambda=0.0`)
    champ_cfg = LadybugMemoryConfig(
        mode="context",
        sym_lambda=0.0,
        max_packet_tokens=PACKET_V2_MAX_TOKENS,
        bio_plasticity=not bool(args.no_bio_plasticity),
    )

    invariants: dict[str, Any] = {
        "total_fallbacks": 0,
        "max_waiting_rest_share": 0.0,
        "max_packet_tokens": 0,
        "total_danger_zones": 0,
        "min_memory_survived_rate": 1.0,
        "total_memory_attempted": 0,
        "total_memory_survived": 0,
        "max_abs_init_corr": 0.0,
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
    # STAGE 0a (Zero-Shot): Reserved 216-Token Headroom + v12 Outcome Memory Hygiene
    # ==================================================================
    print(
        f"\n================ v12 STAGE 0a: ZERO-SHOT MEMORY & PHENOLOGY HYGIENE "
        f"(DEV_SEEDS n={len(dev_seeds)}, {dev_horizon}d, baseMaxTokens=216) ================",
        flush=True,
    )
    sid_0a = "v12-0a-memory-hygiene"
    cached_0a = _load_stage(sid_0a)
    if cached_0a is not None:
        res_0a = cached_0a
    else:
        backend.load_adapter(champ_dir)
        dev_0a = run_dev_eval(
            backend=backend,
            mem_cfg=champ_cfg,
            seeds=dev_seeds,
            burn_in_days=0.0,
            horizon_days=dev_horizon,
            min_age=0.0,
            temperature=args.temperature,
            batch_window_ticks=0,
            flat_menu=False,
            v12_disambiguate=False,
            base_max_tokens=216,
            include_telemetry_v12=True,
        )
        viable_0a, reason_0a = passes_v12_viability(dev_0a, strict_bio=not smoke)
        res_0a = {
            "ts": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()),
            "stage_id": "0a",
            "run_id": sid_0a,
            "parent_id": str(init_adapter or "base"),
            "model": model_id,
            "axis": "baseMaxTokens216_reordered_budget_outcome_memory_hygiene",
            "mem_cfg": asdict(champ_cfg),
            "dev6": dev_0a,
            "telemetry": dev_0a.get("telemetry"),
            "verdict": "ANCHOR" if viable_0a else f"ANCHOR_WARN ({reason_0a})",
        }
        _save_stage(sid_0a, res_0a)
        append_ledger(ledger, res_0a)
        _free_device_memory(backend)

    d0a = res_0a["dev6"]
    _record_invariant_stats(
        invariants,
        fallbacks=int(d0a.get("fallbacks", 0)),
        waiting_rest_share=float(d0a.get("waiting_rest_share", 0.0)),
        graph=d0a.get("graph"),
    )
    champ_id = sid_0a
    champ_score = float(d0a["tier1_score"])
    champ_v12_disambiguate = False
    champ_dev6: dict[str, Any] = d0a
    print(
        f"  -> [{sid_0a}] dev_t1={champ_score:.4f} fruit={d0a['fruit_share']} party={d0a['mean_party_size']} "
        f"km={d0a['mean_daily_km']} max_tok={d0a.get('graph', {}).get('max_packet_tokens', 0)} "
        f"mem_surv={d0a.get('graph', {}).get('memory_survived_budget_rate', 1.0)} deaths={d0a['deaths']}",
        flush=True,
    )

    # ==================================================================
    # STAGES 0b -> 3a: Single-Axis RL Hill-Climbing Ladder
    # ==================================================================
    plan = build_v12_stage_plan(core_only=core_only, smoke=smoke, seed=args.seed)
    print(
        f"\n================ v12 SINGLE-AXIS LADDER ({len(plan)} stages, core_only={core_only}, smoke={smoke}) ================",
        flush=True,
    )
    stage_records: list[dict[str, Any]] = []
    for st in plan:
        sid = st["run_id"]
        elapsed_min = (time.monotonic() - t0) / 60.0
        if not smoke and args.max_minutes > 0 and elapsed_min >= args.max_minutes:
            print(f"=== Time guard reached ({elapsed_min:.1f}m >= {args.max_minutes}m); moving to Stage 3b ===", flush=True)
            break

        cached = _load_stage(sid)
        if cached is not None:
            print(f"[{sid}] Reusing cached stage: verdict={cached['verdict']} dev_t1={cached['dev6']['tier1_score']}", flush=True)
            _record_invariant_stats(
                invariants,
                fallbacks=int(cached["dev6"].get("fallbacks", 0)),
                waiting_rest_share=float(cached["dev6"].get("waiting_rest_share", 0.0)),
                graph=cached["dev6"].get("graph"),
                max_abs_init_corr=cached.get("train_summary", {}).get("max_abs_init_corr"),
            )
            if cached["verdict"] == "KEEP":
                champ_id = sid
                champ_score = max(champ_score, float(cached["dev6"]["tier1_score"]))
                champ_v12_disambiguate = bool(st["v12_disambiguate"])
                champ_dev6 = cached["dev6"]
                cand_name = str(cached.get("cand_adapter_name") or "best_adapter")
                src_adapt = root / sid / cand_name
                if not src_adapt.exists():
                    src_adapt = root / sid / "best_adapter"
                if src_adapt.exists():
                    shutil.copytree(src_adapt, champ_dir, dirs_exist_ok=True)
            stage_records.append(cached)
            continue

        print(
            f"\n--- Running Stage {st['stage_id']} [{sid}] (parent={champ_id}, champ_t1={champ_score:.4f}) ---",
            flush=True,
        )
        warm_src = champ_dir
        warm_parent = champ_id
        if (
            st["stage_id"] == "2a"
            and not champ_v12_disambiguate
            and (root / "v12-1b-fast-glycemic-cbuf-cbulk" / "best_stage_adapter").exists()
        ):
            warm_src = root / "v12-1b-fast-glycemic-cbuf-cbulk" / "best_stage_adapter"
            warm_parent = "v12-1b-fast-glycemic-cbuf-cbulk(warm)"
            print(f"  [2a] Warm-starting from Stage 1b adapted checkpoint {warm_src} (strict bar still champ_t1={champ_score:.4f})", flush=True)
        backend.load_adapter(warm_src)
        stage_dir = root / sid

        # Optional 0-shot check on Stage 0b before 1-iter adaptation (skipped in core_only since iter 0 rollout is zero-shot)
        zero_shot_0b: dict[str, Any] | None = None
        if st["stage_id"] == "0b" and not smoke and not core_only:
            zero_shot_0b = run_dev_eval(
                backend=backend,
                mem_cfg=champ_cfg,
                seeds=dev_seeds,
                burn_in_days=0.0,
                horizon_days=dev_horizon,
                min_age=0.0,
                temperature=args.temperature,
                batch_window_ticks=0,
                flat_menu=False,
                v12_disambiguate=True,
                base_max_tokens=st["base_max_tokens"],
                include_telemetry_v12=True,
            )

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
            epochs=1,
            train_batch_size=args.train_batch_size,
            brier_weight=0.0,
            max_train_samples=0,
            batch_window_ticks=0,
            dev_every=int(st.get("dev_every", 1)),
            dev_horizon_days=dev_horizon,
            dev_temperature=args.temperature,
            dev_seeds=dev_seeds,
            advantage_mode="critic",
            critic_horizon_h=st["critic_horizon_h"],
            critic_tau_h=st["critic_tau_h"],
            critic_cost_weights=st.get("critic_cost_weights"),
            critic_version=st["critic_version"],
            require_min_worlds_cv=st["require_min_worlds_cv"],
            v12_disambiguate=st["v12_disambiguate"],
            base_max_tokens=st["base_max_tokens"],
            include_telemetry_v12=True,
            monotonic_rollback=True,
            rollback_deadband=0.002,
            initial_best_dev=(champ_score if bool(st["v12_disambiguate"]) == bool(champ_v12_disambiguate) else -1e9),
            seed=st["seed"],
        )

        # Track training history invariants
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
                    max_abs_init_corr=hrec.get("critic", {}).get("init_corr"),
                )
                if "dev" in hrec:
                    dv_agg = hrec["dev"]
                    _record_invariant_stats(
                        invariants,
                        fallbacks=int(dv_agg.get("fallbacks", 0)),
                        waiting_rest_share=float(dv_agg.get("waiting_rest_share", 0.0)),
                        graph=dv_agg.get("graph"),
                    )

        # Select best stage-adapted candidate and reuse its exact dev6 evaluation (avoiding duplicate GPU dev6 pass)
        dev6: dict[str, Any] | None = None
        if int(train_sum.get("best_iter", -1)) >= 0 and (stage_dir / "best_adapter").exists():
            cand_adapter = stage_dir / "best_adapter"
            dev6 = train_sum.get("best_dev")
        elif int(train_sum.get("best_stage_iter", -1)) >= 0 and (stage_dir / "best_stage_adapter").exists():
            cand_adapter = stage_dir / "best_stage_adapter"
            dev6 = train_sum.get("best_stage_dev")
        else:
            cand_adapter = stage_dir / "latest_adapter"
            if not cand_adapter.exists():
                cand_adapter = stage_dir / "best_adapter"
        backend.load_adapter(cand_adapter)
        if dev6 is None:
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
                v12_disambiguate=st["v12_disambiguate"],
                base_max_tokens=st["base_max_tokens"],
                include_telemetry_v12=True,
            )
        max_ic = train_sum.get("max_kept_abs_init_corr", train_sum.get("max_abs_init_corr"))
        _record_invariant_stats(
            invariants,
            fallbacks=int(dev6.get("fallbacks", 0)),
            waiting_rest_share=float(dev6.get("waiting_rest_share", 0.0)),
            graph=dev6.get("graph"),
            max_abs_init_corr=train_sum.get("max_abs_init_corr"),
        )

        # Tier-B promotion decision (strictly zero Tier-C telemetry read!)
        viable, reason = passes_v12_viability(
            dev6,
            strict_bio=not smoke,
            max_abs_init_corr=max_ic,
        )
        s_dev = float(dev6["tier1_score"])
        prev_champ = champ_id
        # Monotonic 0.002 deadband (§7.1): promote iff viable and s_dev >= champ_score - 0.002
        if viable and s_dev >= champ_score - 0.002:
            verdict = "KEEP"
            champ_id = sid
            champ_score = max(champ_score, s_dev)
            champ_v12_disambiguate = bool(st["v12_disambiguate"])
            champ_dev6 = dev6
            shutil.copytree(cand_adapter, champ_dir, dirs_exist_ok=True)
        else:
            verdict = f"DISCARD ({reason if not viable else f'below_deadband:{s_dev:.4f}<{champ_score - 0.002:.4f}'})"
            backend.load_adapter(champ_dir)

        rec: dict[str, Any] = {
            "ts": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()),
            "stage_id": st["stage_id"],
            "run_id": sid,
            "parent_id": warm_parent,
            "model": model_id,
            "axis": st["axis"],
            "hypothesis": st["hypothesis"],
            "cand_adapter_name": cand_adapter.name,
            "mem_cfg": asdict(champ_cfg),
            "dev6": dev6,
            "zero_shot_0b": zero_shot_0b,
            "telemetry": dev6.get("telemetry"),
            "verdict": verdict,
            "champion_id": champ_id,
            "champion_dev6_tier1": round(champ_score, 4),
            "train_summary": {k: v for k, v in train_sum.items() if k not in ("best_dev", "best_stage_dev")},
        }
        _save_stage(sid, rec)
        append_ledger(ledger, rec)
        stage_records.append(rec)
        _free_device_memory(backend)

    # ==================================================================
    # OPTIONAL STAGE 3a-Abl: amyg_weight-Gated Aversive-Only Fusion Ablation (§1.5, OFF by default)
    # ==================================================================
    fusion_ablation: dict[str, Any] | None = None
    if args.run_fusion_ablation and not smoke:
        print("\n================ v12 STAGE 3a-Abl: AMYG-GATED AVERSIVE FUSION CHECK ================", flush=True)
        backend.load_adapter(champ_dir)
        ctx_threats = run_closed_loop_threats(
            backend=backend,
            mem_cfg=champ_cfg,
            seeds=threat_seeds,
            temperature=0.4,
            flat_menu=False,
            control_min_age=0.0,
            v12_disambiguate=champ_v12_disambiguate,
            base_max_tokens=216,
        )
        ctx_t_score = threat_composite_v12(ctx_threats)
        fus_cfg = LadybugMemoryConfig(
            mode="fusion",
            sym_lambda=float(args.fusion_ablation_lambda),
            amyg_gated_aversive_fusion=True,
            max_packet_tokens=PACKET_V2_MAX_TOKENS,
            bio_plasticity=not bool(args.no_bio_plasticity),
        )
        fus_dev6 = run_dev_eval(
            backend=backend,
            mem_cfg=fus_cfg,
            seeds=dev_seeds,
            burn_in_days=0.0,
            horizon_days=dev_horizon,
            min_age=0.0,
            temperature=args.temperature,
            batch_window_ticks=0,
            flat_menu=False,
            v12_disambiguate=champ_v12_disambiguate,
            base_max_tokens=216,
            include_telemetry_v12=True,
        )
        fus_threats = run_closed_loop_threats(
            backend=backend,
            mem_cfg=fus_cfg,
            seeds=threat_seeds,
            temperature=0.4,
            flat_menu=False,
            control_min_age=0.0,
            v12_disambiguate=champ_v12_disambiguate,
            base_max_tokens=216,
        )
        fus_t_score = threat_composite_v12(fus_threats)
        fus_viable, fus_reason = passes_v12_viability(fus_dev6, strict_bio=True)
        promote_fus = bool(
            fus_viable
            and (fus_t_score >= ctx_t_score + 0.03)
            and (float(fus_dev6["tier1_score"]) >= champ_score - 0.002)
        )
        if promote_fus:
            champ_cfg = fus_cfg
            champ_id = "v12-3a-abl-amyg-fusion"
            champ_score = max(champ_score, float(fus_dev6["tier1_score"]))
            champ_dev6 = fus_dev6
        fusion_ablation = {
            "promoted": promote_fus,
            "reason": "promoted" if promote_fus else (fus_reason if not fus_viable else "did_not_clear_bar"),
            "context_threat_score": ctx_t_score,
            "fusion_threat_score": fus_t_score,
            "fusion_dev6_tier1": float(fus_dev6["tier1_score"]),
            "champ_dev6_tier1": champ_score,
            "fusion_cfg": asdict(fus_cfg),
        }
        append_ledger(ledger, {"stage_id": "3a-Abl", "ts": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()), **fusion_ablation})

    # ==================================================================
    # STAGE 3b: Freeze Champion + Closed-Loop Threats (n=16) + 1-Shot Sealed (n=10 x 7.0d)
    # ==================================================================
    print("\n================ v12 STAGE 3b: FREEZE + DEV6 + THREATS + 1-SHOT SEALED ================", flush=True)
    backend.load_adapter(champ_dir)
    final_disambig = bool(champ_v12_disambiguate)
    if champ_dev6 is not None and not smoke:
        final_dev6 = champ_dev6
    else:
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
            v12_disambiguate=final_disambig,
            base_max_tokens=216,
            include_telemetry_v12=True,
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
            v12_disambiguate=final_disambig,
            base_max_tokens=216,
        )
        _record_invariant_stats(
            invariants,
            fallbacks=int(final_threats.get("fallbacks", 0)),
            waiting_rest_share=0.0,
            graph=final_threats.get("graph"),
        )
        (root / "threats_v12_champion.json").write_text(json.dumps(final_threats, indent=2), encoding="utf-8")

    final_sealed: dict[str, Any] | None = None
    if smoke or args.run_sealed:
        persist_dir = root / "sealed_v12_ladybug_graphs"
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
            v12_disambiguate=final_disambig,
            base_max_tokens=216,
            include_telemetry_v12=True,
            phase="G1" if smoke else "G5",
            blinded_file=root / "blinded_v12_champion.json",
        )
        _record_invariant_stats(
            invariants,
            fallbacks=int(final_sealed.get("fallbacks", 0)),
            waiting_rest_share=float(final_sealed.get("waitingRestShare", 0.0)),
            graph=final_sealed.get("graph"),
        )
        (root / "sealed_v12_champion.json").write_text(json.dumps(final_sealed, indent=2), encoding="utf-8")

    # Hard smoke-mode assertions verifying every v12 contract end-to-end (§7.4 #8)
    if smoke:
        assert invariants["total_fallbacks"] == 0, f"Smoke invariant failed: fallbacks={invariants['total_fallbacks']}"
        assert invariants["max_waiting_rest_share"] == 0.0, (
            f"Smoke invariant failed: waiting_rest_share={invariants['max_waiting_rest_share']}"
        )
        assert invariants["max_packet_tokens"] <= PACKET_V2_MAX_TOKENS, (
            f"Smoke invariant failed: max_tokens={invariants['max_packet_tokens']} > {PACKET_V2_MAX_TOKENS}"
        )
        assert invariants["min_memory_survived_rate"] >= 0.90, (
            f"Smoke invariant failed: min_memory_survived_rate={invariants['min_memory_survived_rate']} < 0.90"
        )
        assert invariants["total_danger_zones"] == 0, (
            f"Smoke invariant failed: danger_zones={invariants['total_danger_zones']}"
        )
        assert final_sealed is not None and final_sealed.get("protocolHashMatch") is True, (
            f"Smoke invariant failed: protocolHashMatch={final_sealed.get('protocolHashMatch') if final_sealed else None}"
        )
        assert isinstance(final_dev6.get("telemetry"), dict) and _all_finite_json(final_dev6["telemetry"]), (
            "Smoke invariant failed: final_dev6.telemetry missing or contains NaN/Inf"
        )

    report: dict[str, Any] = {
        "version": "v12",
        "smoke_cpu": smoke,
        "core_only": core_only,
        "model": model_id,
        "champion_id": champ_id,
        "champion_adapter": str(champ_dir),
        "champion_mem_cfg": asdict(champ_cfg),
        "gpu_parity": gpu_parity_report,
        "stage_0a": {
            "run_id": sid_0a,
            "tier1_score": d0a["tier1_score"],
            "deaths": d0a["deaths"],
            "fallbacks": d0a["fallbacks"],
            "max_packet_tokens": d0a.get("graph", {}).get("max_packet_tokens", 0),
            "memory_survived_budget_rate": d0a.get("graph", {}).get("memory_survived_budget_rate", 1.0),
        },
        "stages": [
            {
                "stage_id": r["stage_id"],
                "run_id": r["run_id"],
                "axis": r["axis"],
                "verdict": r["verdict"],
                "tier1_score": r["dev6"]["tier1_score"],
                "fruit_share": r["dev6"]["fruit_share"],
                "mean_party_size": r["dev6"]["mean_party_size"],
                "deaths": r["dev6"]["deaths"],
                "fallbacks": r["dev6"]["fallbacks"],
                "champion_id": r["champion_id"],
            }
            for r in stage_records
        ],
        "fusion_ablation": fusion_ablation,
        "invariants": invariants,
        "final_dev6": final_dev6,
        "final_telemetry": final_dev6.get("telemetry"),
        "final_threats": final_threats,
        "final_threat_score": threat_composite_v12(final_threats) if final_threats else None,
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
    (root / "campaign_v12_report.json").write_text(json.dumps(report, indent=2), encoding="utf-8")
    append_ledger(ledger, {
        "stage_id": "3b",
        "ts": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()),
        "champion_id": champ_id,
        "final_dev6": final_dev6,
        "telemetry": final_dev6.get("telemetry"),
        "final_threat_score": report["final_threat_score"],
        "final_sealed_summary": report["final_sealed_summary"],
    })
    print(
        f"\n=== CAMPAIGN v12 COMPLETE ({report['elapsed_sec']}s, smoke_cpu={smoke}, core_only={core_only}) ===\n"
        f"  Champion:    {champ_id} (mode={champ_cfg.mode}, sym_lambda={champ_cfg.sym_lambda}, bio={champ_cfg.bio_plasticity})\n"
        f"  Invariants:  fallbacks={invariants['total_fallbacks']} wait_rest={invariants['max_waiting_rest_share']} "
        f"max_tok={invariants['max_packet_tokens']} mem_surv={invariants['min_memory_survived_rate']} "
        f"max_|ic|={invariants['max_abs_init_corr']} danger_zones={invariants['total_danger_zones']}\n"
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
    p = argparse.ArgumentParser(description="ChimpBench v12 10-Stage Single-Axis Auto-Research Orchestrator")
    p.add_argument("--model", default="LiquidAI/d1-Omni-2B")
    p.add_argument("--init-adapter", default="", help="Optional starting LoRA adapter (e.g. artifacts/v11/campaign-2b/champion_adapter)")
    p.add_argument("--out-dir", default="artifacts/v12/campaign-2b")
    p.add_argument("--device", default="auto")
    p.add_argument("--local-files-only", action="store_true")
    p.add_argument("--rank", type=int, default=16)
    p.add_argument("--alpha", type=float, default=32.0)
    p.add_argument("--temperature", type=float, default=0.85)
    p.add_argument("--no-bio-plasticity", action="store_true")
    p.add_argument("--train-batch-size", type=int, default=16)
    p.add_argument("--train-micro-batch-size", type=int, default=8)
    p.add_argument("--dev-horizon-days", type=float, default=1.5)
    p.add_argument("--sealed-days", type=float, default=7.0)
    p.add_argument("--max-minutes", type=float, default=600.0)
    p.add_argument("--seed", type=int, default=42)
    p.add_argument("--core-only", action="store_true", help="Run 7-stage High-ROI Core Path (0a, 0b, 1a, 1b, 2a, 3a-lite, 3b)")
    p.add_argument("--run-fusion-ablation", action="store_true", help="Run optional Stage 3a-Abl amyg_weight-gated aversive fusion check")
    p.add_argument("--fusion-ablation-lambda", type=float, default=0.35)
    p.add_argument("--verify-gpu", action="store_true", help="Run d1-Omni-2B GPU parity check before Stage 0a")
    p.add_argument("--run-sealed", action="store_true", help="Run strictly one-shot SEALED_SEEDS_V11 (n=10 x 7.0d) at Stage 3b")
    p.add_argument("--skip-threats", action="store_true")
    p.add_argument("--smoke-cpu", action="store_true", help="Fast <60s zero-GPU end-to-end v12 campaign verification on MockD1OmniBackend")
    return p


def main() -> None:
    args = build_arg_parser().parse_args()
    run_v12_campaign(args)


if __name__ == "__main__":
    main()
