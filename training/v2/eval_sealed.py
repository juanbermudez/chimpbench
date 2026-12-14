"""Tier-3 one-shot sealed wild-target evaluator driving src/rl/sealed-field.ts.

Runs the untouched frozen virtual field observers (src/field/) and official protocolHash()-verified
scorecard() over fresh sealed seeds for:
  - --policy rules (Arm 0 frozen M6-W50 hand-written primatology rules)
  - --policy mlp --mlp-ckpt <path> (Phase 4A 60K numeric Micro-MLP)
  - --policy endor --model <model_id> (any Endor 0.9.0 base or custom trained model via batched client.predict)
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


def run_sealed_eval(
    *,
    policy: str,
    seeds: list[int],
    days: float,
    burn_in_days: float = 0.0,
    min_age: float = 0.0,
    model: str | None = None,
    mlp_ckpt: Path | None = None,
    temperature: float = 0.0,
    flat_menu: bool = False,
    batch_window_ticks: int = 0,
    seed: int = 42,
) -> dict[str, Any]:
    node = os.environ.get("CHIMPBENCH_NODE") or shutil.which("node")
    assert node, "node not found"
    proc = subprocess.Popen(
        [node, "--import", "tsx", str(REPO_ROOT / "src/rl/sealed-field.ts")],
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
            raise RuntimeError(f"sealed-field worker exited: {err.strip()}")
        resp = json.loads(line)
        if not resp.get("ok"):
            raise RuntimeError(f"sealed-field error: {resp.get('error')}")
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
                "burnInDays": burn_in_days,
                "days": days,
                "minAge": min_age,
                "phaseMenu": False,
                "flatMenu": flat_menu,
                "batchWindowTicks": 0,
                "includeTensor": policy == "mlp",
                "includePacket": policy == "endor",
                "maxBatchSize": 512,
                "rulesOnly": policy == "rules",
            },
        })
        batches = 0
        while not resp.get("done"):
            batch = resp.get("batch", [])
            if not batch:
                resp = rpc({"cmd": "step", "actions": []})
                continue
            batches += 1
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
        card = resp["scorecard"]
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
        "days": days,
        "temperature": temperature,
        "actual_usd_spent": round(max(0.0, bal_start - bal_end), 4) if bal_start > 0 else 0.0,
        "protocolHash": card["protocolHash"],
        "protocolHashMatch": card["protocolHashMatch"],
        "decisions": card["decisions"],
        "fallbacks": card["fallbacks"],
        "deaths": card["deaths"],
        "summary": card["summary"],
        "rows": card["rows"],
    }


def parse_args() -> argparse.Namespace:
    p = argparse.ArgumentParser(description="Tier-3 one-shot sealed wild-target evaluation via frozen FieldObserver")
    p.add_argument("--policy", choices=["rules", "mlp", "endor"], required=True)
    p.add_argument("--model", type=str, default=None)
    p.add_argument("--mlp-ckpt", type=Path, default=Path("artifacts/v2/micro-mlp-hyp2/micro_mlp_best.pt"))
    p.add_argument("--seeds", type=str, default="211,223,227,229,233,239,241,251,257,263")
    p.add_argument("--days", type=float, default=7.0)
    p.add_argument("--burn-in-days", type=float, default=0.0)
    p.add_argument("--min-age", type=float, default=0.0)
    p.add_argument("--temperature", type=float, default=0.0)
    p.add_argument("--flat-menu", action="store_true", help="Legacy ChimpBench v3 single-stage flat concrete menu (default: two-stage parity)")
    p.add_argument("--batch-window-ticks", type=int, default=0, help="Deprecated (enforced 0 to prevent waiting-rest inflation & version collisions)")
    p.add_argument("--out", type=Path, required=True)
    return p.parse_args()


if __name__ == "__main__":
    a = parse_args()
    seeds = [int(x.strip()) for x in a.seeds.split(",") if x.strip()]
    out = run_sealed_eval(
        policy=a.policy,
        seeds=seeds,
        days=a.days,
        burn_in_days=a.burn_in_days,
        min_age=a.min_age,
        model=a.model,
        mlp_ckpt=a.mlp_ckpt,
        temperature=a.temperature,
        flat_menu=a.flat_menu,
        batch_window_ticks=a.batch_window_ticks,
    )
    a.out.parent.mkdir(parents=True, exist_ok=True)
    a.out.write_text(json.dumps(out, indent=2) + "\n")
    # Print compact summary (not all 150 rows)
    print(json.dumps({
        "policy": out["policy"],
        "model": out["model"],
        "days": out["days"],
        "seeds": out["seeds"],
        "protocolHashMatch": out["protocolHashMatch"],
        "decisions": out["decisions"],
        "fallbacks": out["fallbacks"],
        "deaths": out["deaths"],
        "actual_usd_spent": out["actual_usd_spent"],
        "summary": out["summary"],
    }, indent=2))
