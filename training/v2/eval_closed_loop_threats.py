"""Closed-loop 15-minute field-experiment trajectory evaluator (ChimpBench Stage C / v7).

Drops live snake-model and stranger pant-hoot playback perturbations into morning chimpanzee parties
and rolls the entire troop forward for 60 ticks (15 forest minutes) under the live policy:
  - Arm 0: Frozen M6-W50 hand-written rules
  - Phase 4A: 60K numeric Micro-MLP
  - Any Endor 0.9.0 model (base or trained 1.9B policy)
"""
from __future__ import annotations

import argparse
import json
import os
from pathlib import Path
import random
import shutil
import subprocess
from typing import Any

from endor_rl import ENDOR_MAX_BATCH, _predict_with_retry, extract_prediction_probs, sample_categorical

REPO_ROOT = Path(__file__).resolve().parents[2]


def run_closed_loop_threats(
    *,
    policy: str,
    seeds: list[int],
    duration_ticks: int = 60,
    batch_window_ticks: int = 0,
    flat_menu: bool = False,
    control_min_age: float = 0.0,
    model: str | None = None,
    mlp_ckpt: Path | None = None,
    temperature: float = 0.0,
    seed: int = 42,
) -> dict[str, Any]:
    node = os.environ.get("CHIMPBENCH_NODE") or shutil.which("node")
    assert node, "node not found"
    proc = subprocess.Popen(
        [node, "--import", "tsx", str(REPO_ROOT / "src/rl/closed-loop-threats.ts")],
        cwd=str(REPO_ROOT),
        stdin=subprocess.PIPE,
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        text=True,
        bufsize=1,
    )

    def rpc(payload: dict[str, Any]) -> dict[str, Any]:
        assert proc.stdin and proc.stdout
        proc.stdin.write(json.dumps(payload) + "\n")
        proc.stdin.flush()
        line = proc.stdout.readline()
        if not line:
            err = proc.stderr.read() if proc.stderr else ""
            raise RuntimeError(f"closed-loop-threats worker exited: {err.strip()}")
        resp = json.loads(line)
        if not resp.get("ok"):
            raise RuntimeError(f"closed-loop-threats error: {resp.get('error')}")
        return resp

    rng = random.Random(seed)
    client = None
    bal_start = 0.0
    mlp_model = None
    torch_mod = None

    if policy == "endor":
        import endor  # type: ignore[import-not-found]
        client = endor.EndorClient()
        bal_start = float(client.balance())
    elif policy == "mlp":
        import torch
        import torch.nn as nn
        torch_mod = torch
        assert mlp_ckpt is not None
        ckpt = torch.load(mlp_ckpt, map_location="cpu", weights_only=True)
        obs_dim, opt_dim, hidden = int(ckpt["obs_dim"]), int(ckpt["opt_dim"]), int(ckpt.get("hidden", 128))

        class MicroMlpPolicy(nn.Module):
            def __init__(self) -> None:
                super().__init__()
                self.obs_enc = nn.Sequential(nn.Linear(obs_dim, hidden), nn.LayerNorm(hidden), nn.SiLU(), nn.Linear(hidden, hidden), nn.SiLU())
                self.opt_enc = nn.Sequential(nn.Linear(opt_dim, hidden), nn.LayerNorm(hidden), nn.SiLU())
                self.scorer = nn.Sequential(nn.Linear(hidden * 2, hidden), nn.SiLU(), nn.Linear(hidden, 1))

            def forward(self, obs: torch.Tensor, opts: torch.Tensor) -> torch.Tensor:
                h_o = self.obs_enc(obs).unsqueeze(1).expand(-1, opts.shape[1], -1)
                h_k = self.opt_enc(opts)
                return self.scorer(torch.cat([h_o, h_k], dim=-1)).squeeze(-1)

        mlp_model = MicroMlpPolicy()
        mlp_model.load_state_dict(ckpt["state_dict"], strict=False)
        mlp_model.eval()

    try:
        resp = rpc({
            "cmd": "init",
            "config": {
                "seeds": seeds,
                "durationTicks": duration_ticks,
                "batchWindowTicks": 0,
                "flatMenu": flat_menu,
                "controlMinAge": control_min_age,
                "includePacket": policy == "endor",
                "includeTensor": policy == "mlp",
                "rulesOnly": policy == "rules",
            },
        })
        while not resp.get("done"):
            batch = resp.get("batch", [])
            if not batch:
                resp = rpc({"cmd": "step", "actions": []})
                continue
            actions: list[dict[str, int]] = []
            if policy == "endor":
                assert client is not None and model is not None
                for start in range(0, len(batch), ENDOR_MAX_BATCH):
                    chunk = batch[start : start + ENDOR_MAX_BATCH]
                    rows = [{"state": it["packet"]["state"], "questions": it["packet"]["questions"]} for it in chunk]
                    preds = _predict_with_retry(client, model, rows)
                    for it, pr in zip(chunk, preds):
                        keys = list(it["packet"]["questions"]["action"]["criteria"].keys())
                        probs = extract_prediction_probs(pr, keys)
                        pick = sample_categorical(probs, rng, temperature=temperature)
                        actions.append({"reqId": int(it["reqId"]), "index": int(pick)})
            elif policy == "mlp":
                assert mlp_model is not None and torch_mod is not None
                with torch_mod.no_grad():
                    for it in batch:
                        tens = it["tensor"]
                        obs = torch_mod.tensor([tens["obs"]], dtype=torch_mod.float32)
                        opts = torch_mod.tensor([tens["options"]], dtype=torch_mod.float32)
                        logits = mlp_model(obs, opts)[0]
                        probs = torch_mod.softmax(logits, dim=-1).tolist()
                        pick = sample_categorical([float(p) for p in probs], rng, temperature=temperature)
                        actions.append({"reqId": int(it["reqId"]), "index": int(pick)})
            resp = rpc({"cmd": "step", "actions": actions})
        summary = resp["summary"]
        rpc({"cmd": "close"})
    finally:
        if proc.poll() is None:
            proc.kill()
        for s in (proc.stdin, proc.stdout, proc.stderr):
            if s is not None:
                try:
                    s.close()
                except Exception:
                    pass

    bal_end = float(client.balance()) if client is not None else 0.0
    return {
        "policy": policy,
        "model": "M6-W50-rules" if policy == "rules" else (model if policy == "endor" else str(mlp_ckpt)),
        "seeds": seeds,
        "duration_minutes": round(duration_ticks * 0.25, 2),
        "temperature": temperature,
        "actual_usd_spent": round(max(0.0, bal_start - bal_end), 4) if bal_start > 0 else 0.0,
        **summary,
    }


def main() -> None:
    p = argparse.ArgumentParser(description="Closed-loop 15-min field-experiment trajectory benchmark")
    p.add_argument("--seeds", type=str, default="48,7,13,29,31,37,41,43,53,59,61,67,71,73,79,83")
    p.add_argument("--models", type=str, default="mapika/decider-2b,cb-v5-bio-2b")
    p.add_argument("--mlp-ckpt", type=Path, default=Path("artifacts/v2/micro-mlp-hyp2/micro_mlp_best.pt"))
    p.add_argument("--temperature", type=float, default=0.8)
    p.add_argument("--flat-menu", action="store_true")
    p.add_argument("--out", type=Path, required=True)
    a = p.parse_args()
    seeds = [int(x.strip()) for x in a.seeds.split(",") if x.strip()]

    results: dict[str, Any] = {}
    results["rules"] = run_closed_loop_threats(policy="rules", seeds=seeds, flat_menu=a.flat_menu)
    if a.mlp_ckpt.exists():
        results["micro_mlp_60k"] = run_closed_loop_threats(policy="mlp", seeds=seeds, mlp_ckpt=a.mlp_ckpt, temperature=a.temperature, flat_menu=a.flat_menu)
    for m in [x.strip() for x in a.models.split(",") if x.strip()]:
        results[m] = run_closed_loop_threats(policy="endor", model=m, seeds=seeds, temperature=a.temperature, flat_menu=a.flat_menu)

    a.out.parent.mkdir(parents=True, exist_ok=True)
    a.out.write_text(json.dumps(results, indent=2) + "\n")
    print(json.dumps(results, indent=2))


if __name__ == "__main__":
    main()
