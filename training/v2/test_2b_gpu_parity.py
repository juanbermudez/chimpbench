"""
GPU & real-packet parity self-test for LiquidAI/d1-Omni-2B (`D1OmniBackend`).

Verifies every critical train/inference contract on REAL `VectorizedChimpEnv` + `LadybugWorldModel`
packets (preventing mock-only blind spots like the `prompt.state_block` indent=2 mismatch):
  1. `predict_action_batch(packets)` vs `softmax(_forward_2b_logits_batch(...))`
     `max_abs_prob_diff < 1e-3` (and invariance of `action_probs` under `include_salience_q=True`).
  2. `_forward_2b_logits_batch` (`batch_size=8`) vs single-item `_forward_2b_logits_one`:
     - forward `max_abs_logit_diff < 5e-2` in `bfloat16` (`< 1e-4` in `float32`)
     - matching backward LoRA gradient norms (`rel_diff < 5e-2` in `bfloat16`, `< 1e-3` in `float32`).
  3. `LoRALinear` parameters remain unfused (`fuse_projections` bypassed) and receive finite
     non-zero gradients.

Usage:
  python training/v2/test_2b_gpu_parity.py --device cuda --batch-size 8
  python training/v2/test_2b_gpu_parity.py --local-files-only --allow-skip-no-cuda
"""
from __future__ import annotations

import argparse
import json
import math
from pathlib import Path
import sys
import time
from typing import Any

import torch
import torch.nn.functional as F

sys.path.insert(0, str(Path(__file__).resolve().parent))

from d1_omni_backend import D1OmniBackend, LoRALinear
from env_bridge import VecEnvBridge
from ladybug_memory import (
    LadybugMemoryConfig,
    LadybugWorldModel,
    PACKET_V2_MAX_TOKENS,
    estimate_packet_tokens,
)


def collect_real_augmented_packets(
    count: int = 8,
    seed: int = 48,
    horizon_days: float = 0.20,
) -> list[dict[str, Any]]:
    """Collect real variable-length `VectorizedChimpEnv` + `LadybugWorldModel` augmented packets."""
    env_cfg = {
        "seeds": [seed],
        "burnInDays": 0.0,
        "horizonDays": horizon_days,
        "minAge": 0.0,
        "flatMenu": False,
        "phaseMenu": False,
        "batchWindowTicks": 0,
        "maxBatchSize": 64,
        "includeTensor": False,
        "includePacket": True,
        "includeBioMeta": True,
    }
    wm = LadybugWorldModel(LadybugMemoryConfig(mode="fusion", sym_lambda=0.35, bio_plasticity=True))
    packets: list[dict[str, Any]] = []
    seen_option_counts: set[int] = set()
    try:
        with VecEnvBridge(env_cfg) as bridge:
            resp = bridge.init()
            batch = resp.get("batch", [])
            done = bool(resp.get("done", False))
            step = 0
            while not done and batch and len(packets) < count * 4:
                step += 1
                actions: list[dict[str, int]] = []
                for it in batch:
                    cid = int(it["chimpId"])
                    time_h = float(it.get("timeH", 0.0))
                    bio = it.get("bioMeta")
                    stage = str(it.get("stage", "kind"))
                    pkt = it["packet"]
                    if bio is not None:
                        wm.observe_outcome(cid, time_h, bio, stage=stage)
                        aug_pkt, _ = wm.augment_packet_and_prior(cid, time_h, pkt, bio, stage=stage)
                    else:
                        aug_pkt = pkt
                    tok = estimate_packet_tokens(aug_pkt)
                    if tok > PACKET_V2_MAX_TOKENS:
                        raise AssertionError(f"Real augmented packet exceeded 256 tokens: {tok}")
                    n_opts = int(it.get("numOptions", 1))
                    if n_opts >= 2 and (step > 12 or len(packets) < count):
                        packets.append(aug_pkt)
                        seen_option_counts.add(n_opts)
                    chosen = (step + cid) % max(1, n_opts)
                    if bio is not None:
                        wm.record_choice(cid, time_h, bio, chosen)
                    actions.append({"reqId": int(it["reqId"]), "index": chosen})
                resp = bridge.step(actions)
                batch = resp.get("batch", [])
                done = bool(resp.get("done", False))
    finally:
        wm.close()

    if len(packets) < count:
        raise RuntimeError(f"Collected only {len(packets)} real packets (needed {count})")

    # Pick `count` packets spanning shortest to longest (exercises right-padding & mixed option counts)
    packets_sorted = sorted(packets, key=lambda p: estimate_packet_tokens(p))
    if len(packets_sorted) == count:
        return packets_sorted
    stride = (len(packets_sorted) - 1) / max(1, count - 1)
    return [packets_sorted[int(round(i * stride))] for i in range(count)]


def verify_lora_unfused(backend: D1OmniBackend) -> dict[str, Any]:
    """Assert every LoRA target remains an unfused `LoRALinear` (`fuse_projections` bypassed)."""
    if not backend._lora_modules:
        raise AssertionError("No LoRALinear modules attached to backend")
    for mod in backend._lora_modules:
        if not isinstance(mod, LoRALinear):
            raise AssertionError(f"Expected LoRALinear, got {type(mod).__name__}")

    # Inspect language model layers to ensure fuse_projections did not replace LoRA targets with `Part`
    fused_violations: list[str] = []
    if hasattr(backend, "model") and backend.model is not None:
        root = getattr(backend.model, "model", backend.model)
        lm = getattr(root, "language_model", root)
        for name, mod in lm.named_modules():
            if hasattr(mod, "fused") and getattr(mod, "fused") is not None:
                for attr in ("q_proj", "k_proj", "v_proj", "w1", "w3"):
                    sub = getattr(mod, attr, None)
                    if sub is not None and type(sub).__name__ == "Part":
                        fused_violations.append(f"{name}.{attr}")
    if fused_violations:
        raise AssertionError(
            f"fuse_projections overwrote LoRA target linears: {fused_violations[:8]}"
        )
    return {
        "lora_module_count": len(backend._lora_modules),
        "trainable_params": backend.num_trainable_params(),
        "fused_violations": 0,
    }


def _collect_lora_grads(backend: D1OmniBackend) -> tuple[dict[str, torch.Tensor], float]:
    grads: dict[str, torch.Tensor] = {}
    sq_sum = 0.0
    for k, p in backend._trainable_params.items():
        if p.grad is None:
            raise AssertionError(f"LoRA parameter {k} received None gradient")
        g = p.grad.detach().float().cpu().clone()
        if not torch.isfinite(g).all():
            raise AssertionError(f"LoRA parameter {k} received non-finite gradient")
        grads[k] = g
        sq_sum += float((g * g).sum())
    return grads, math.sqrt(sq_sum)


def _zero_lora_grads(backend: D1OmniBackend) -> None:
    for p in backend._trainable_params.values():
        p.grad = None


def run_2b_gpu_parity(
    backend: D1OmniBackend | None = None,
    *,
    model_id: str = "LiquidAI/d1-Omni-2B",
    device: str = "cuda",
    batch_size: int = 8,
    local_files_only: bool = False,
    seed: int = 42,
    packets: list[dict[str, Any]] | None = None,
) -> dict[str, Any]:
    """Run full train/inference prompt, batched forward, backward gradient, and unfused-LoRA checks."""
    t0 = time.monotonic()
    if backend is None:
        backend = D1OmniBackend(
            model_id=model_id,
            rank=16,
            alpha=32.0,
            seed=seed,
            device=device,
            train_micro_batch_size=batch_size,
            local_files_only=local_files_only,
        )
    if backend.family != "d1_omni_2b":
        raise ValueError(f"Expected d1_omni_2b backend, got family={backend.family}")

    # Give LoRA `b` a small deterministic non-zero perturbation if initialized at 0 so BOTH `a` and `b`
    # receive non-zero gradients (at b == 0, dL/da == 0 identically!) and restore afterward.
    saved_adapter = backend.clone_adapter_state()
    gen = torch.Generator(device="cpu").manual_seed(seed + 999)
    with torch.no_grad():
        for k, p in backend._trainable_params.items():
            if k.endswith(".b") and float(p.abs().max()) < 1e-8:
                noise = torch.randn(p.shape, generator=gen, dtype=torch.float32) * 0.01
                p.copy_(noise.to(device=p.device, dtype=p.dtype))

    try:
        unfused_info = verify_lora_unfused(backend)

        if packets is None:
            packets = collect_real_augmented_packets(count=batch_size, seed=48)
        else:
            packets = list(packets[:batch_size])
        max_tok = max(estimate_packet_tokens(p) for p in packets)
        if max_tok > PACKET_V2_MAX_TOKENS:
            raise AssertionError(f"Packet token cap violated: {max_tok} > {PACKET_V2_MAX_TOKENS}")

        items = [(p["state"], [p["questions"]["action"]]) for p in packets]

        # 1. Inference vs batched-train prompt formatting parity (`max_abs_prob_diff < 1e-3`)
        backend.set_lora_enabled(True)
        infer_probs, _ = backend.predict_action_batch(packets, include_salience_q=False)
        with torch.no_grad():
            batched_logits = backend._forward_2b_logits_batch(items)
        train_probs = [F.softmax(z.float(), dim=-1).cpu().tolist() for [z] in batched_logits]
        max_abs_prob_diff = max(
            abs(float(a) - float(b))
            for ip, tp in zip(infer_probs, train_probs)
            for a, b in zip(ip, tp)
        )
        if max_abs_prob_diff >= 1e-3:
            raise AssertionError(
                f"Train/inference prompt parity failed: max_abs_prob_diff={max_abs_prob_diff:.6f} >= 1e-3"
            )

        # Also check include_salience_q=True keeps action_probs invariant (separate salience call)
        infer_probs_sal, sal_scores = backend.predict_action_batch(packets, include_salience_q=True)
        max_sal_act_diff = max(
            abs(float(a) - float(b))
            for ip, sp in zip(infer_probs, infer_probs_sal)
            for a, b in zip(ip, sp)
        )
        if max_sal_act_diff >= 1e-3:
            raise AssertionError(
                f"include_salience_q=True perturbed action_probs: max_diff={max_sal_act_diff:.6f}"
            )

        # 2. Batched (`batch_size=8`) vs single-item `_forward_2b_logits_one` forward parity
        with torch.no_grad():
            single_logits = [backend._forward_2b_logits_one(st, qs)[0] for st, qs in items]
        max_abs_logit_diff = max(
            float((zb.float() - zs.float()).abs().max())
            for [zb], zs in zip(batched_logits, single_logits)
        )
        is_fp32 = backend.dtype == torch.float32
        logit_tol = 1e-4 if is_fp32 else 5e-2
        if max_abs_logit_diff >= logit_tol:
            raise AssertionError(
                f"Batched vs single-item forward logit diff {max_abs_logit_diff:.6e} >= {logit_tol:.1e} "
                f"(dtype={backend.dtype})"
            )

        # 3. Backward LoRA gradient parity + finite non-zero gradients
        targets: list[list[float]] = []
        for idx, p in enumerate(packets):
            k = len(p["questions"]["action"]["criteria"])
            t = [1.0 / k] * k
            t[idx % k] += 0.25
            s = sum(t)
            targets.append([x / s for x in t])

        for p in backend._trainable_params.values():
            p.requires_grad_(True)

        # Batched backward
        _zero_lora_grads(backend)
        with torch.enable_grad():
            b_groups = backend._forward_2b_logits_batch(items)
            b_losses = [
                -(torch.tensor(tgt, device=z.device, dtype=torch.float32) * F.log_softmax(z, dim=-1)).sum()
                for [z], tgt in zip(b_groups, targets)
            ]
            (torch.stack(b_losses).sum() / float(len(items))).backward()
        grads_batched, norm_batched = _collect_lora_grads(backend)

        # Single-item gradient accumulation backward
        _zero_lora_grads(backend)
        with torch.enable_grad():
            for (st, qs), tgt in zip(items, targets):
                [z] = backend._forward_2b_logits_one(st, qs)
                t_vec = torch.tensor(tgt, device=z.device, dtype=torch.float32)
                loss = -(t_vec * F.log_softmax(z, dim=-1)).sum() / float(len(items))
                loss.backward()
        grads_single, norm_single = _collect_lora_grads(backend)
        _zero_lora_grads(backend)

        if not (math.isfinite(norm_batched) and norm_batched > 0.0):
            raise AssertionError(f"Batched LoRA grad norm must be finite and > 0, got {norm_batched}")
        if not (math.isfinite(norm_single) and norm_single > 0.0):
            raise AssertionError(f"Single-item LoRA grad norm must be finite and > 0, got {norm_single}")

        grad_norm_rel_diff = abs(norm_batched - norm_single) / max(1e-8, norm_single)
        grad_tol = 1e-3 if is_fp32 else 5e-2
        if grad_norm_rel_diff >= grad_tol:
            raise AssertionError(
                f"Batched vs single-item LoRA grad norm rel diff {grad_norm_rel_diff:.6e} >= {grad_tol:.1e}"
            )
        max_param_grad_diff = max(
            float((grads_batched[k] - grads_single[k]).abs().max())
            for k in grads_batched
        )

        return {
            "ok": True,
            "model_id": backend.model_id,
            "device": str(backend.device),
            "dtype": str(backend.dtype),
            "batch_size": len(packets),
            "max_packet_tokens": max_tok,
            "max_abs_prob_diff": round(max_abs_prob_diff, 8),
            "max_salience_action_prob_diff": round(max_sal_act_diff, 8),
            "salience_count": len(sal_scores or []),
            "max_abs_logit_diff": round(max_abs_logit_diff, 8),
            "logit_tol": logit_tol,
            "grad_norm_batched": round(norm_batched, 6),
            "grad_norm_single": round(norm_single, 6),
            "grad_norm_rel_diff": round(grad_norm_rel_diff, 8),
            "max_param_grad_diff": round(max_param_grad_diff, 8),
            "grad_tol": grad_tol,
            **unfused_info,
            "elapsed_sec": round(time.monotonic() - t0, 2),
        }
    finally:
        # Restore exact original adapter weights so calling parity on an existing backend is non-destructive
        with torch.no_grad():
            for k, p in backend._trainable_params.items():
                if k in saved_adapter:
                    p.copy_(saved_adapter[k].to(device=p.device, dtype=p.dtype))
        _zero_lora_grads(backend)


def main() -> None:
    p = argparse.ArgumentParser(description="ChimpBench v11 d1-Omni-2B GPU forward/backward & prompt parity self-test")
    p.add_argument("--model", default="LiquidAI/d1-Omni-2B")
    p.add_argument("--device", default="cuda")
    p.add_argument("--batch-size", type=int, default=8)
    p.add_argument("--local-files-only", action="store_true")
    p.add_argument("--seed", type=int, default=42)
    p.add_argument("--allow-skip-no-cuda", action="store_true")
    args = p.parse_args()

    if args.device == "cuda" and not torch.cuda.is_available():
        if args.allow_skip_no_cuda:
            print(json.dumps({"ok": True, "skipped": True, "reason": "CUDA not available"}, indent=2))
            return
        raise SystemExit("CUDA requested for test_2b_gpu_parity.py but torch.cuda.is_available() is False")

    report = run_2b_gpu_parity(
        model_id=args.model,
        device=args.device,
        batch_size=args.batch_size,
        local_files_only=args.local_files_only,
        seed=args.seed,
    )
    print(json.dumps(report, indent=2))


if __name__ == "__main__":
    main()
