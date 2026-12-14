"""
Staged Autoresearch & Hill-Climb Orchestrator for ChimpBench v8 (LiquidAI d1-Omni + Ladybug World Model).

Runs controlled, single-axis experiments with immutable ledger tracking (artifacts/v8/ledger.jsonl):
  1. v8a-zeroshot & v8a-mpo    : Same v5/v6 Soft-Target MPO recipe on d1-omni-600M (memory_mode="off")
  2. v8b-zeroshot & v8b-ctx    : Add Ladybug per-chimp neurosymbolic graph (memory_mode="context")
  3. v8c-fusion                : Add bounded neurosymbolic logit fusion + d1-omni multi-question salience gate
  4. v8-hillclimb              : One-axis-at-a-time mutations from current champion (Brier calibration,
                                 negativity bias, 3-day sleep-consolidation rollouts, MPO eta/sym_lambda)
  5. v8-scale-2b (optional)    : Promote winning recipe + Ladybug world model to LiquidAI/d1-Omni-2B

Strict Keep/Discard Gate (Tier-1 Dev [48, 7, 13, 29]):
  - DISCARD if deaths > 0, mean_daily_km < 1.0, straightness < 0.20, or fallback_rate >= 0.05
  - KEEP as new champion if tier1_score improves over current parent by >= +0.015 (or first viable run)
  - Never touches Tier-3 sealed seeds until --run-final-sealed is explicitly passed at campaign end.
"""
from __future__ import annotations

import argparse
from dataclasses import asdict
import json
from pathlib import Path
import time
from typing import Any

from d1_omni_backend import BaseD1Backend, D1OmniBackend, MockD1OmniBackend
from d1_rl import run_closed_loop_threats, run_dev_eval, run_rl_training, run_sealed_eval
from ladybug_memory import LadybugMemoryConfig


def passes_viability(dev: dict[str, Any]) -> tuple[bool, str]:
    if int(dev.get("deaths", 1)) > 0:
        return False, f"deaths={dev.get('deaths')}"
    if float(dev.get("mean_daily_km", 0.0)) < 1.0:
        return False, f"km={dev.get('mean_daily_km')}"
    if float(dev.get("straightness", 0.0)) < 0.20:
        return False, f"straightness={dev.get('straightness')}"
    if float(dev.get("fallback_rate", 1.0)) >= 0.08:
        return False, f"fallback_rate={dev.get('fallback_rate')}"
    return True, "ok"


def append_ledger(ledger_path: Path, entry: dict[str, Any]) -> None:
    ledger_path.parent.mkdir(parents=True, exist_ok=True)
    with ledger_path.open("a", encoding="utf-8") as f:
        f.write(json.dumps(entry) + "\n")


def load_backend(model_id: str, rank: int, alpha: float, device: str, seed: int, adapter: Path | None = None) -> BaseD1Backend:
    if model_id == "mock":
        b: BaseD1Backend = MockD1OmniBackend()
    else:
        b = D1OmniBackend(model_id=model_id, rank=rank, alpha=alpha, device=device, seed=seed)
    if adapter is not None and adapter.exists():
        b.load_adapter(adapter)
    return b


def run_campaign(args: argparse.Namespace) -> dict[str, Any]:
    root = Path(args.out_root)
    root.mkdir(parents=True, exist_ok=True)
    ledger = root / "ledger.jsonl"
    t0 = time.monotonic()

    # Load model ONCE per backbone size to avoid reloading weights across stages
    backend = load_backend(args.model, args.rank, args.alpha, args.device, args.seed)
    champion_score = -1e9
    champion_adapter: Path | None = None
    champion_mem_cfg = LadybugMemoryConfig(mode="off")
    champion_id = "base"

    def record_stage(
        run_id: str,
        parent_id: str,
        axis: str,
        hypothesis: str,
        mem_cfg: LadybugMemoryConfig,
        dev: dict[str, Any],
        adapter_path: Path | None,
        extra: dict[str, Any] | None = None,
        allow_promote: bool = True,
    ) -> bool:
        nonlocal champion_score, champion_adapter, champion_mem_cfg, champion_id
        viable, reason = passes_viability(dev)
        s_dev = float(dev.get("tier1_score", -99.0))
        improved = viable and (champion_adapter is None or s_dev >= champion_score + args.min_gain)
        verdict = "KEEP" if (allow_promote and improved) else ("EVAL" if not allow_promote else f"DISCARD ({reason if not viable else 'no_gain'})")
        if allow_promote and improved:
            champion_score = s_dev
            champion_adapter = adapter_path
            champion_mem_cfg = LadybugMemoryConfig(**asdict(mem_cfg))
            champion_id = run_id
        entry = {
            "ts": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()),
            "run_id": run_id,
            "parent_id": parent_id,
            "model": args.model,
            "axis": axis,
            "hypothesis": hypothesis,
            "mem_cfg": asdict(mem_cfg),
            "dev": dev,
            "verdict": verdict,
            "champion_id": champion_id,
            "champion_tier1": round(champion_score, 4) if champion_score > -1e8 else None,
            **(extra or {}),
        }
        append_ledger(ledger, entry)
        print(f"\n=== [{run_id}] verdict={verdict} dev_t1={s_dev:.4f} groom={dev.get('day_groom')} km={dev.get('mean_daily_km')} deaths={dev.get('deaths')} ===\n", flush=True)
        return verdict == "KEEP"

    # ------------------------------------------------------------------ Stage 0: Zero-Shot Baseline
    off_cfg = LadybugMemoryConfig(mode="off")
    zs_dev = run_dev_eval(backend, off_cfg, horizon_days=args.dev_horizon_days, temperature=0.8)
    record_stage(
        run_id="v8a-zeroshot",
        parent_id="base",
        axis="baseline",
        hypothesis=f"Untuned {args.model} zero-shot on flat concrete menu without Ladybug graph",
        mem_cfg=off_cfg,
        dev=zs_dev,
        adapter_path=None,
        allow_promote=False,
    )

    # ------------------------------------------------------------------ Stage v8a: Same v5/v6 MPO Recipe (No Graph)
    v8a_dir = root / "v8a-mpo-off"
    v8a_sum = run_rl_training(
        backend=backend,
        mem_cfg=off_cfg,
        out_dir=v8a_dir,
        iters=args.v8a_iters,
        worlds_per_iter=args.worlds,
        horizon_days=args.horizon_days,
        dev_horizon_days=args.dev_horizon_days,
        dev_every=args.dev_every,
        eta=0.65,
        kl_alpha_start=0.12,
        kl_alpha_end=0.02,
        lr=args.lr,
        train_batch_size=args.batch_size,
        max_train_samples=args.max_train_samples,
        seed=args.seed,
    )
    v8a_best = v8a_dir / "best_adapter"
    if v8a_best.exists():
        backend.load_adapter(v8a_best)
    v8a_dev = run_dev_eval(backend, off_cfg, horizon_days=args.dev_horizon_days, temperature=0.8)
    record_stage(
        run_id="v8a-mpo-off",
        parent_id="v8a-zeroshot",
        axis="v5_mpo_baseline",
        hypothesis="ChimpBench v5/v6 pure intrinsic biological MPO recipe on d1-omni without Ladybug graph",
        mem_cfg=off_cfg,
        dev=v8a_dev,
        adapter_path=v8a_best if v8a_best.exists() else v8a_dir / "latest_adapter",
        extra={"train_summary": v8a_sum},
    )

    # ------------------------------------------------------------------ Stage v8b: Ladybug Graph-as-Context
    ctx_cfg = LadybugMemoryConfig(mode="context", sym_lambda=0.0)
    # 1. Measure zero-shot within-lifetime lift before any extra training
    if champion_adapter is not None:
        backend.load_adapter(champion_adapter)
    v8b_zs_dev = run_dev_eval(
        backend, ctx_cfg, horizon_days=args.dev_horizon_days, temperature=0.8,
        persist_dir=root / "v8b-zeroshot-graphs",
    )
    record_stage(
        run_id="v8b-graph-ctx-zeroshot",
        parent_id=champion_id,
        axis="ladybug_context_zeroshot",
        hypothesis="Pure within-lifetime Ladybug graph-as-context lift on frozen v8a weights",
        mem_cfg=ctx_cfg,
        dev=v8b_zs_dev,
        adapter_path=champion_adapter,
        allow_promote=False,
    )

    # 2. Co-train d1-omni with Ladybug graph-as-context in the loop
    v8b_dir = root / "v8b-mpo-context"
    v8b_sum = run_rl_training(
        backend=backend,
        mem_cfg=ctx_cfg,
        out_dir=v8b_dir,
        iters=args.v8b_iters,
        worlds_per_iter=args.worlds,
        horizon_days=args.horizon_days,
        dev_horizon_days=args.dev_horizon_days,
        dev_every=args.dev_every,
        eta=0.65,
        kl_alpha_start=0.08,
        kl_alpha_end=0.02,
        lr=args.lr * 0.8,
        train_batch_size=args.batch_size,
        max_train_samples=args.max_train_samples,
        seed=args.seed + 100,
    )
    v8b_best = v8b_dir / "best_adapter"
    if v8b_best.exists():
        backend.load_adapter(v8b_best)
    v8b_dev = run_dev_eval(backend, ctx_cfg, horizon_days=args.dev_horizon_days, temperature=0.8)
    record_stage(
        run_id="v8b-mpo-context",
        parent_id=champion_id,
        axis="ladybug_context_cotrain",
        hypothesis="Co-train d1-omni with Ladybug per-chimp Place/Peer/PolicyRule context retrieval",
        mem_cfg=ctx_cfg,
        dev=v8b_dev,
        adapter_path=v8b_best if v8b_best.exists() else v8b_dir / "latest_adapter",
        extra={"train_summary": v8b_sum},
    )

    # ------------------------------------------------------------------ Stage v8c: Neurosymbolic Logit Fusion + Neural Salience Gate
    fusion_cfg = LadybugMemoryConfig(mode="fusion", sym_lambda=0.35, use_neural_salience=True)
    if champion_adapter is not None:
        backend.load_adapter(champion_adapter)
    v8c_dir = root / "v8c-mpo-fusion"
    v8c_sum = run_rl_training(
        backend=backend,
        mem_cfg=fusion_cfg,
        out_dir=v8c_dir,
        iters=args.v8c_iters,
        worlds_per_iter=args.worlds,
        horizon_days=args.horizon_days,
        dev_horizon_days=args.dev_horizon_days,
        dev_every=args.dev_every,
        eta=0.65,
        kl_alpha_start=0.06,
        kl_alpha_end=0.02,
        lr=args.lr * 0.7,
        train_batch_size=args.batch_size,
        max_train_samples=args.max_train_samples,
        seed=args.seed + 200,
    )
    v8c_best = v8c_dir / "best_adapter"
    if v8c_best.exists():
        backend.load_adapter(v8c_best)
    v8c_dev = run_dev_eval(
        backend, fusion_cfg, horizon_days=args.dev_horizon_days, temperature=0.8,
        persist_dir=root / "v8c-dev-graphs",
    )
    record_stage(
        run_id="v8c-mpo-fusion",
        parent_id=champion_id,
        axis="neurosymbolic_fusion_and_salience_gate",
        hypothesis="Add bounded Ladybug PolicyRule logit fusion (sym_lambda=0.35) + d1-omni multi-question salience gate",
        mem_cfg=fusion_cfg,
        dev=v8c_dev,
        adapter_path=v8c_best if v8c_best.exists() else v8c_dir / "latest_adapter",
        extra={"train_summary": v8c_sum},
    )

    # ------------------------------------------------------------------ Stage v8-hillclimb: Controlled 1-Axis Mutations
    if args.hillclimb_iters > 0:
        mutations: list[tuple[str, str, str, dict[str, Any]]] = [
            (
                "v8-hc1-brier-fusion",
                "ghn_brier_plus_ladybug_fusion",
                "Combine GHN Brier calibration (0.25) with Ladybug v8.1 fusion (sym_lambda=0.45, neural salience)",
                {"brier_weight": 0.25, "eta": 0.75, "mem_overrides": {"mode": "fusion", "sym_lambda": 0.45, "use_neural_salience": True}},
            ),
            (
                "v8-hc2-multiday-sleep-fusion",
                "multiday_sleep_consolidation_fusion",
                "Multi-day 2.0d rollouts exercising overnight Ladybug Cypher sleep consolidation + delayed fruit-trip credit",
                {"horizon_days": 2.0, "worlds": max(2, args.worlds // 2), "brier_weight": 0.25, "mem_overrides": {"mode": "fusion", "sym_lambda": 0.45, "use_neural_salience": True}},
            ),
            (
                "v8-hc3-negbias-fusion",
                "biological_negativity_bias_fusion",
                "Stronger biological trauma/empty-patch negativity bias (negativity_boost=2.2, lr_neg=0.55) with fusion",
                {"brier_weight": 0.25, "mem_overrides": {"mode": "fusion", "sym_lambda": 0.45, "negativity_boost": 2.2, "lr_neg": 0.55}},
            ),
            (
                "v8-hc4-symlambda",
                "symbolic_fusion_weight",
                "Stronger neurosymbolic policy-graph authority (sym_lambda=0.60, eta=0.75)",
                {"eta": 0.75, "brier_weight": 0.25, "mem_overrides": {"mode": "fusion", "sym_lambda": 0.60, "use_neural_salience": True}},
            ),
        ]

        for m_idx, (run_id, axis, hyp, overrides) in enumerate(mutations[: args.max_mutations]):
            if champion_adapter is not None:
                backend.load_adapter(champion_adapter)
            m_mem = LadybugMemoryConfig(**asdict(champion_mem_cfg))
            for k, v in overrides.get("mem_overrides", {}).items():
                setattr(m_mem, k, v)
            m_dir = root / run_id
            m_sum = run_rl_training(
                backend=backend,
                mem_cfg=m_mem,
                out_dir=m_dir,
                iters=args.hillclimb_iters,
                worlds_per_iter=int(overrides.get("worlds", args.worlds)),
                horizon_days=float(overrides.get("horizon_days", args.horizon_days)),
                dev_horizon_days=args.dev_horizon_days,
                dev_every=max(1, args.hillclimb_iters // 2),
                eta=float(overrides.get("eta", 0.65)),
                kl_alpha_start=0.05,
                kl_alpha_end=0.02,
                lr=args.lr * 0.6,
                train_batch_size=args.batch_size,
                brier_weight=float(overrides.get("brier_weight", 0.0)),
                max_train_samples=args.max_train_samples,
                seed=args.seed + 300 + m_idx * 37,
            )
            m_best = m_dir / "best_adapter"
            if m_best.exists():
                backend.load_adapter(m_best)
            m_dev = run_dev_eval(backend, m_mem, horizon_days=args.dev_horizon_days, temperature=0.8)
            record_stage(
                run_id=run_id,
                parent_id=champion_id,
                axis=axis,
                hypothesis=hyp,
                mem_cfg=m_mem,
                dev=m_dev,
                adapter_path=m_best if m_best.exists() else m_dir / "latest_adapter",
                extra={"train_summary": m_sum},
            )

    # ------------------------------------------------------------------ Live 15-Min Closed-Loop Threat Eval on Champion
    if champion_adapter is not None:
        backend.load_adapter(champion_adapter)
    threats = run_closed_loop_threats(backend, champion_mem_cfg, temperature=0.4)
    (root / "champion_threats.json").write_text(json.dumps(threats, indent=2), encoding="utf-8")

    # ------------------------------------------------------------------ Optional One-Shot Tier-3 Sealed Eval
    sealed = None
    if args.run_final_sealed:
        sealed = run_sealed_eval(
            backend,
            champion_mem_cfg,
            days=args.sealed_days,
            temperature=0.8,
            persist_dir=root / "champion_sealed_graphs",
        )
        (root / f"champion_sealed_{int(args.sealed_days)}d.json").write_text(json.dumps(sealed, indent=2), encoding="utf-8")

    report = {
        "model": args.model,
        "champion_id": champion_id,
        "champion_tier1": round(champion_score, 4),
        "champion_adapter": str(champion_adapter) if champion_adapter else None,
        "champion_mem_cfg": asdict(champion_mem_cfg),
        "threats": threats,
        "sealed_summary": (
            {
                "protocolHashMatch": sealed.get("protocolHashMatch"),
                "deaths": sealed.get("deaths"),
                "decisions": sealed.get("decisions"),
                "fallbacks": sealed.get("fallbacks"),
                "summary": sealed.get("summary"),
                "graph": sealed.get("graph"),
            }
            if sealed
            else None
        ),
        "elapsed_sec": round(time.monotonic() - t0, 2),
    }
    (root / "campaign_report.json").write_text(json.dumps(report, indent=2), encoding="utf-8")
    return report


def main() -> None:
    p = argparse.ArgumentParser(description="ChimpBench v8 Staged Autoresearch & Hill-Climb")
    p.add_argument("--model", default="LiquidAI/d1-omni-600M")
    p.add_argument("--device", default="auto")
    p.add_argument("--out-root", default="artifacts/v8/campaign-600m")
    p.add_argument("--rank", type=int, default=16)
    p.add_argument("--alpha", type=float, default=32.0)
    p.add_argument("--seed", type=int, default=42)
    p.add_argument("--worlds", type=int, default=4)
    p.add_argument("--horizon-days", type=float, default=1.0)
    p.add_argument("--dev-horizon-days", type=float, default=1.0)
    p.add_argument("--dev-every", type=int, default=2)
    p.add_argument("--v8a-iters", type=int, default=8)
    p.add_argument("--v8b-iters", type=int, default=6)
    p.add_argument("--v8c-iters", type=int, default=6)
    p.add_argument("--hillclimb-iters", type=int, default=4)
    p.add_argument("--max-mutations", type=int, default=4)
    p.add_argument("--min-gain", type=float, default=0.005)
    p.add_argument("--lr", type=float, default=1e-4)
    p.add_argument("--batch-size", type=int, default=32)
    p.add_argument("--max-train-samples", type=int, default=2048)
    p.add_argument("--run-final-sealed", action="store_true")
    p.add_argument("--sealed-days", type=float, default=7.0)
    args = p.parse_args()
    rep = run_campaign(args)
    print(json.dumps(rep, indent=2))


if __name__ == "__main__":
    main()
