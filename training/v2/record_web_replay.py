"""
Deterministic Web Replay Recorder for ChimpBench (d1-Omni-2B + LadybugDB v11 Champion).

Runs a real closed-loop rollout via VectorizedChimpEnv (src/rl/worker.ts) using
`createWorld(seed, { profile: 'field', params: { ...M6-W50, ...V2_BASE_SWITCHES } })`
with `minAge = 0`, `burnInDays = 0`, `flatMenu = False`, `phaseMenu = False`, and `0` fallbacks,
and exports a compact deterministic decision trace bundle under `public/replays/` that the web app's
`replayProvider` (src/providers/replay.ts) replays tick-for-tick in pure population lockstep.

Usage:
  HF_HOME=/Volumes/Drive/chimpbench/hf-cache \
  training/v2/.venv/bin/python training/v2/record_web_replay.py \
    --seed 211 --days 1.0 \
    --out public/replays/d1-v11-champion-seed211.json
"""
from __future__ import annotations

import argparse
from dataclasses import asdict
import hashlib
import json
from pathlib import Path
import random
import sys
import time
from typing import Any

sys.path.insert(0, str(Path(__file__).resolve().parent))

from d1_omni_backend import BaseD1Backend, D1OmniBackend, MockD1OmniBackend
from d1_rl import sample_with_temperature
from env_bridge import REPO_ROOT, VecEnvBridge
from ladybug_memory import LadybugMemoryConfig, LadybugWorldModel, estimate_packet_tokens
from serve_d1 import (
    DEFAULT_ADAPTER_DIR,
    DEFAULT_MODEL_ID,
    PACKET_V2_VERSION,
    build_mem_cfg_from_meta,
    extract_memory_summary,
    load_adapter_metadata,
)


TICKS_PER_DAY = 5760
V2_BASE_SWITCHES: dict[str, int] = {
    "observeV4": 1,
    "observeV5": 1,
    "menuParity": 1,
    "resourceTargets": 1,
    "activityFirst": 2,
    "kernelGate": 1,
}


def compute_d1_params_hash(repo_root: Path = REPO_ROOT) -> str:
    """Canonical 16-hex SHA-256 over `{profile: 'field', params: { ...M6-W50, ...V2_BASE_SWITCHES }}`."""
    preset = json.loads((repo_root / "data/presets/M6-W50.json").read_text(encoding="utf-8"))
    merged = {**preset, **V2_BASE_SWITCHES}
    canonical = json.dumps(
        {"profile": "field", "params": {k: merged[k] for k in sorted(merged.keys())}},
        separators=(",", ":"),
        sort_keys=False,
    )
    return hashlib.sha256(canonical.encode("utf-8")).hexdigest()[:16]


def compact_top_probs(probs: list[float], chosen_idx: int, max_k: int = 4) -> list[list[Any]]:
    """
    Encode top-K `(index, probability)` pairs sorted descending, always including `chosen_idx`.
    Allows the browser replay provider to display authentic D1 choice confidence & runner-up bars
    while keeping bundle size compact.
    """
    indexed = sorted(enumerate(probs), key=lambda kv: (-kv[1], kv[0]))
    picked = indexed[:max_k]
    if all(i != chosen_idx for i, _ in picked) and 0 <= chosen_idx < len(probs):
        picked = picked[: max(0, max_k - 1)] + [(chosen_idx, probs[chosen_idx])]
    return [[int(i), round(float(p), 4)] for i, p in picked]


def record_replay(
    *,
    seed: int = 211,
    days: float = 1.0,
    model_id: str = DEFAULT_MODEL_ID,
    adapter_dir: Path | None = DEFAULT_ADAPTER_DIR,
    adapter_name: str | None = None,
    device: str = "auto",
    temperature: float = 0.8,
    rng_seed: int = 101,
    local_files_only: bool = False,
    mock: bool = False,
    allow_fallbacks: bool = False,
    out_path: Path,
    progress_every: int = 250,
) -> dict[str, Any]:
    t0 = time.monotonic()
    adapter_label, sha256_hex, raw_meta = load_adapter_metadata(adapter_dir, mock=mock)
    if adapter_name:
        adapter_label = adapter_name
    mem_cfg = build_mem_cfg_from_meta(raw_meta, memory_mode="context", bio_plasticity=True, db_path=":memory:")
    rank = int(raw_meta.get("rank", 16))
    alpha = float(raw_meta.get("alpha", 32.0))

    if mock:
        backend: BaseD1Backend = MockD1OmniBackend(model_id)
        actual_device = "mock-cpu"
    else:
        backend = D1OmniBackend(
            model_id=model_id,
            rank=rank,
            alpha=alpha,
            seed=rng_seed,
            device=device,
            local_files_only=local_files_only,
        )
        if adapter_dir is not None and (adapter_dir / "adapter.pt").is_file():
            backend.load_adapter(adapter_dir)
        actual_device = backend.device

    wm = LadybugWorldModel(LadybugMemoryConfig(**asdict(mem_cfg)))
    rng = random.Random(rng_seed)

    env_cfg = {
        "seeds": [int(seed)],
        "burnInDays": 0,
        "horizonDays": float(days),
        "minAge": 0,
        "includeTensor": False,
        "includePacket": True,
        "includeBioMeta": True,
        "phaseMenu": False,
        "flatMenu": False,
        "maxBatchSize": 256,
        "batchWindowTicks": 0,
    }

    decisions: list[dict[str, Any]] = []
    max_packet_tokens = 0
    end_tick = max(1, round(float(days) * TICKS_PER_DAY))

    try:
        with VecEnvBridge(env_cfg, cwd=REPO_ROOT) as bridge:
            resp = bridge.init()
            batch: list[dict[str, Any]] = resp.get("batch", [])
            done = bool(resp.get("done", False))

            while not done and batch:
                aug_packets: list[dict[str, Any]] = []
                psis: list[list[float]] = []
                bio_states: list[Any] = []

                for item in batch:
                    c_id = int(item["chimpId"])
                    time_h = float(item["timeH"])
                    stage = str(item["stage"])
                    pkt = item["packet"]
                    bio = item.get("bioMeta")

                    if bio is not None:
                        wm.observe_outcome(c_id, time_h, bio, stage=stage)
                        aug_pkt, psi = wm.augment_packet_and_prior(c_id, time_h, pkt, bio, stage=stage)
                        b_state = wm.bio_layer.get(c_id, str(bio.get("stage", "adult")))
                    else:
                        aug_pkt = pkt
                        psi = [0.0] * int(item["numOptions"])
                        b_state = None
                    tok_n = estimate_packet_tokens(aug_pkt)
                    if tok_n > max_packet_tokens:
                        max_packet_tokens = tok_n
                    aug_packets.append(aug_pkt)
                    psis.append(psi)
                    bio_states.append(b_state)

                neural_probs_list, _ = backend.predict_action_batch(aug_packets, include_salience_q=False)

                actions: list[dict[str, int]] = []
                for item, aug_pkt, n_probs, psi, b_state in zip(batch, aug_packets, neural_probs_list, psis, bio_states):
                    c_id = int(item["chimpId"])
                    time_h = float(item["timeH"])
                    tick = int(item["tick"]) if "tick" in item else int(round(time_h * 240.0))
                    stage = str(item["stage"])
                    bio = item.get("bioMeta")

                    if mem_cfg.mode == "fusion":
                        threat_act = bool(bio is not None and wm.is_threat_active(c_id, time_h, bio))
                        action_probs = wm.fuse_probabilities(n_probs, psi, threat_active=threat_act)
                    else:
                        action_probs = n_probs

                    chosen = sample_with_temperature(action_probs, temperature, rng)
                    if bio is not None:
                        wm.record_choice(c_id, time_h, bio, chosen)

                    opts = (bio or {}).get("options") or []
                    chosen_opt = opts[chosen] if 0 <= chosen < len(opts) else {}
                    action_name = str(chosen_opt.get("action") or "")
                    target_name = str(chosen_opt.get("targetName") or "")
                    mem_summary, _graph_mem = extract_memory_summary(aug_pkt, chosen, b_state)

                    decisions.append({
                        "tick": tick,
                        "chimpId": c_id,
                        "stage": stage,
                        "optionIndex": int(chosen),
                        "action": action_name,
                        "targetName": target_name,
                        "memorySummary": mem_summary,
                        "topProbs": compact_top_probs(action_probs, chosen, max_k=4),
                        "numOptions": int(item["numOptions"]),
                        "inputTokens": int(estimate_packet_tokens(aug_pkt)),
                    })

                    actions.append({"reqId": int(item["reqId"]), "index": int(chosen)})

                    if progress_every > 0 and len(decisions) % progress_every == 0:
                        elapsed = time.monotonic() - t0
                        pct_done = min(100.0, (tick / max(1, end_tick)) * 100.0)
                        print(
                            f"[record_web_replay] {len(decisions)} decisions · tick {tick}/{end_tick} ({pct_done:.1f}%) · {elapsed:.1f}s",
                            flush=True,
                        )

                resp = bridge.step(actions)
                batch = resp.get("batch", [])
                done = bool(resp.get("done", False))

            stats_list = resp.get("stats") or bridge.stats()
            world_stats = stats_list[0] if stats_list else {}
    finally:
        graph_summary = wm.summary()
        wm.close()

    fallbacks = int(world_stats.get("fallbacks", 0))
    if fallbacks > 0 and not allow_fallbacks:
        raise RuntimeError(f"Replay recording aborted: {fallbacks} rules fallback(s) occurred (must be 0)")

    elapsed_sec = round(time.monotonic() - t0, 2)
    bundle: dict[str, Any] = {
        "format": "chimpbench-d1-replay-v1",
        "seed": int(seed),
        "profile": "field",
        "paramsHash": compute_d1_params_hash(REPO_ROOT),
        "horizonDays": float(days),
        "endTick": int(end_tick),
        "minAge": 0,
        "flatMenu": False,
        "phaseMenu": False,
        "temperature": float(temperature),
        "rngSeed": int(rng_seed),
        "recordedAt": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()),
        "identity": {
            "model": model_id,
            "adapter": adapter_label,
            "sha256": sha256_hex,
            "packetVersion": PACKET_V2_VERSION,
            "memoryMode": mem_cfg.mode,
            "bioPlasticity": bool(mem_cfg.bio_plasticity),
            "device": actual_device,
        },
        "summary": {
            "aliveStart": int(world_stats.get("aliveStart", 0)),
            "aliveEnd": int(world_stats.get("aliveEnd", 0)),
            "deaths": int(world_stats.get("deaths", 0)),
            "decisions": len(decisions),
            "stage2Decisions": int(world_stats.get("stage2Decisions", 0)),
            "fallbacks": fallbacks,
            "waitingRestShare": float(world_stats.get("waitingRestShare", 0.0)),
            "meanDailyKm": float(world_stats.get("meanDailyKm", 0.0)),
            "nightNestShare": float(world_stats.get("nightNestShare", 1.0)),
            "fruitShare": float(world_stats.get("fruitShare", 0.0)),
            "meanPartySize": float(world_stats.get("meanPartySize", 1.0)),
            "tier1Score": float(world_stats.get("tier1Score", 0.0)),
            "daytimeShares": world_stats.get("daytimeShares", {}),
            "maxPacketTokens": int(max_packet_tokens),
            "elapsedSec": elapsed_sec,
            "graph": graph_summary,
        },
        "decisions": decisions,
    }

    out_path.parent.mkdir(parents=True, exist_ok=True)
    out_path.write_text(json.dumps(bundle, ensure_ascii=False, separators=(",", ":")), encoding="utf-8")
    size_kb = out_path.stat().st_size / 1024.0
    print(
        f"[record_web_replay] Wrote {out_path} ({size_kb:.1f} KiB, {len(decisions)} decisions, "
        f"{world_stats.get('aliveStart', 0)} chimps, {fallbacks} fallbacks, {elapsed_sec}s)",
        flush=True,
    )
    return bundle


def parse_args(argv: list[str] | None = None) -> argparse.Namespace:
    ap = argparse.ArgumentParser(description="Record a deterministic D1 v11 decision trace bundle for ChimpBench web replay")
    ap.add_argument("--seed", type=int, default=211, help="World seed (default: 211)")
    ap.add_argument("--days", type=float, default=1.0, help="Simulated horizon in days (default: 1.0)")
    ap.add_argument("--model", default=DEFAULT_MODEL_ID, help="HuggingFace model ID (default: LiquidAI/d1-Omni-2B)")
    ap.add_argument("--adapter", default=str(DEFAULT_ADAPTER_DIR), help="Path to trained v11 LoRA adapter directory")
    ap.add_argument("--adapter-name", default=None, help="Optional adapter label override")
    ap.add_argument("--device", default="auto", choices=("auto", "cuda", "mps", "cpu"), help="Inference device")
    ap.add_argument("--temperature", type=float, default=0.8, help="Sampling temperature (default: 0.8)")
    ap.add_argument("--rng-seed", type=int, default=101, help="Sampling RNG seed (default: 101)")
    ap.add_argument("--local-files-only", action="store_true", help="Do not download from HuggingFace Hub")
    ap.add_argument("--mock", action="store_true", help="Use MockD1OmniBackend (for fast CI/unit tests)")
    ap.add_argument("--allow-fallbacks", action="store_true", help="Do not error if fallbacks > 0")
    ap.add_argument("--progress-every", type=int, default=250, help="Print progress every N decisions")
    ap.add_argument("--out", default=str(REPO_ROOT / "public/replays/d1-v11-champion-seed211.json"), help="Output replay JSON path")
    return ap.parse_args(argv)


def main(argv: list[str] | None = None) -> int:
    args = parse_args(argv)
    adapter_dir: Path | None = None if str(args.adapter).lower() in ("", "none", "null") else Path(args.adapter)
    record_replay(
        seed=args.seed,
        days=args.days,
        model_id=args.model,
        adapter_dir=adapter_dir,
        adapter_name=args.adapter_name,
        device=args.device,
        temperature=args.temperature,
        rng_seed=args.rng_seed,
        local_files_only=args.local_files_only,
        mock=args.mock,
        allow_fallbacks=args.allow_fallbacks,
        out_path=Path(args.out),
        progress_every=args.progress_every,
    )
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
