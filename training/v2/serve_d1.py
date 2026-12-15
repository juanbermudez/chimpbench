"""
Local HTTP inference server for ChimpBench Live Web App (d1-Omni-2B + LadybugDB v11).

Exposes CORS-enabled JSON endpoints for the live web application:
  - GET  /status        -> readiness, model/adapter identity (chimp-v2), LadybugDB & bio-plasticity telemetry
  - POST /start         -> idempotent startup / reload trigger
  - POST /reset         -> reset per-chimp LadybugDB graph & bio-plasticity state for a new world
  - POST /decide        -> single-chimp decision (Ladybug observe -> augment -> d1-Omni-2B -> record)
  - POST /decide_batch  -> batched multi-chimp lockstep pass in one GPU/MPS forward pass

Usage:
  python3 training/v2/serve_d1.py \
    --model LiquidAI/d1-Omni-2B \
    --adapter artifacts/v11/campaign-2b/champion_adapter \
    --port 8765

Quick dry-test without downloading weights:
  python3 training/v2/serve_d1.py --mock --port 8765
"""
from __future__ import annotations

import argparse
from dataclasses import asdict
import hashlib
from http import HTTPStatus
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import json
from pathlib import Path
import random
import re
import sys
import threading
import time
from typing import Any
from urllib.parse import urlparse

sys.path.insert(0, str(Path(__file__).resolve().parent))

from d1_omni_backend import BaseD1Backend, D1OmniBackend, MockD1OmniBackend, resolve_device
from d1_rl import sample_with_temperature, temper_probs
from ladybug_memory import LadybugMemoryConfig, LadybugWorldModel, estimate_packet_tokens


REPO_ROOT = Path(__file__).resolve().parents[2]
DEFAULT_MODEL_ID = "LiquidAI/d1-Omni-2B"
DEFAULT_ADAPTER_DIR = REPO_ROOT / "artifacts/v11/campaign-2b/champion_adapter"
PACKET_V2_VERSION = "chimp-v2"
_MEM_TAG_RE = re.compile(r"\[mem:\s*([^\]]+)\]")


def compute_file_sha256(path: Path) -> str:
    h = hashlib.sha256()
    with path.open("rb") as f:
        for chunk in iter(lambda: f.read(1 << 20), b""):
            h.update(chunk)
    return h.hexdigest()


def load_adapter_metadata(adapter_dir: Path | None, mock: bool = False) -> tuple[str, str, dict[str, Any]]:
    """Return (adapter_label, sha256_hex, raw_meta) for a trained v11 adapter directory."""
    if mock or adapter_dir is None:
        tag = "v11-mock-adapter" if mock else "base-no-adapter"
        return tag, hashlib.sha256(tag.encode("utf-8")).hexdigest(), {}

    meta_path = adapter_dir / "adapter_meta.json"
    weights_path = adapter_dir / "adapter.pt"
    raw_meta: dict[str, Any] = {}
    if meta_path.is_file():
        raw_meta = json.loads(meta_path.read_text(encoding="utf-8"))

    if weights_path.is_file():
        sha = compute_file_sha256(weights_path)
    else:
        raise FileNotFoundError(f"Adapter weights not found at {weights_path}")

    # Prefer explicit adapter/champion name from metadata; fall back to v11 champion convention or folder name.
    name = (
        raw_meta.get("adapter_name")
        or raw_meta.get("champion_id")
        or raw_meta.get("run_id")
    )
    if not name:
        if adapter_dir.name == "champion_adapter" and raw_meta.get("iter") == 3:
            name = "v11-hc3-lowlr-cosine-polish"
        elif raw_meta.get("step"):
            name = f"{adapter_dir.name}-step{raw_meta['step']}"
        else:
            name = adapter_dir.name
    return str(name), sha, raw_meta


def build_mem_cfg_from_meta(
    raw_meta: dict[str, Any],
    *,
    memory_mode: str | None = None,
    bio_plasticity: bool | None = None,
    db_path: str = ":memory:",
) -> LadybugMemoryConfig:
    """Construct LadybugMemoryConfig from adapter_meta.json (v11 champion defaults) with optional overrides."""
    meta_mem = dict(raw_meta.get("mem_cfg") or {})
    meta_mem.pop("db_path", None)
    cfg = LadybugMemoryConfig(**meta_mem, db_path=db_path) if meta_mem else LadybugMemoryConfig(
        mode="context",
        db_path=db_path,
        sym_lambda=0.0,
        bio_plasticity=True,
    )
    if memory_mode is not None:
        cfg.mode = memory_mode
        if memory_mode == "context":
            cfg.sym_lambda = 0.0
    if bio_plasticity is not None:
        cfg.bio_plasticity = bool(bio_plasticity)
        cfg.bio_cfg.enabled = bool(bio_plasticity)
    return cfg


def extract_memory_summary(
    aug_pkt: dict[str, Any],
    chosen_idx: int,
    bio_state: Any | None = None,
) -> tuple[str, str]:
    """
    Build concise human-readable (memorySummary, graphMem) strings from the augmented v2 packet
    and optional BioPlasticityLayer readout for the live UI Mind inspector & replay bundle.
    """
    state = aug_pkt.get("state") or {}
    graph_mem = str(state.get("graph_mem") or "").strip()
    criteria = (aug_pkt.get("questions") or {}).get("action", {}).get("criteria") or {}
    keys = list(criteria.keys())

    parts: list[str] = []
    if graph_mem:
        parts.append(graph_mem)

    chosen_tag = ""
    if 0 <= chosen_idx < len(keys):
        m = _MEM_TAG_RE.search(str(criteria[keys[chosen_idx]]))
        if m:
            chosen_tag = m.group(1).strip()
    if chosen_tag:
        parts.append(f"pick: {chosen_tag}")
    else:
        other_tags: list[str] = []
        for k in keys:
            m = _MEM_TAG_RE.search(str(criteria[k]))
            if m:
                tag = m.group(1).strip()
                if tag not in other_tags:
                    other_tags.append(tag)
            if len(other_tags) >= 2:
                break
        if other_tags:
            parts.append(f"cues: {', '.join(other_tags)}")

    if bio_state is not None:
        pfc = getattr(bio_state, "pfc_weight", None)
        allo = getattr(bio_state, "allostatic_load", None)
        if pfc is not None and allo is not None and not parts:
            parts.append(f"PFC {int(round(float(pfc) * 100))}% · load {float(allo):.2f}")

    summary = " · ".join(p for p in parts if p)[:180]
    return summary, graph_mem


def serialize_bio_state(bio_state: Any | None) -> dict[str, float] | None:
    if bio_state is None:
        return None
    return {
        "allostaticLoad": round(float(getattr(bio_state, "allostatic_load", 0.0)), 4),
        "pfcWeight": round(float(getattr(bio_state, "pfc_weight", 0.75)), 4),
        "amygWeight": round(float(getattr(bio_state, "amyg_weight", 0.25)), 4),
        "gHipp": round(float(getattr(bio_state, "g_hipp", 0.65)), 4),
        "gStr": round(float(getattr(bio_state, "g_str", 0.35)), 4),
        "gAmyg": round(float(getattr(bio_state, "g_amyg", 0.25)), 4),
        "daPhasic": round(float(getattr(bio_state, "da_phasic", 0.0)), 4),
        "deltaAversive": round(float(getattr(bio_state, "delta_aversive", 0.0)), 4),
        "endocannabinoidExt": round(float(getattr(bio_state, "endocannabinoid_ext", 0.15)), 4),
    }


class D1InferenceService:
    """Thread-safe stateful inference service holding d1-Omni-2B + LoRA adapter + LadybugWorldModel."""

    def __init__(
        self,
        *,
        model_id: str = DEFAULT_MODEL_ID,
        adapter_dir: Path | None = DEFAULT_ADAPTER_DIR,
        adapter_name: str | None = None,
        device: str = "auto",
        memory_mode: str | None = "context",
        bio_plasticity: bool | None = True,
        temperature: float = 0.8,
        seed: int = 42,
        local_files_only: bool = False,
        mock: bool = False,
    ) -> None:
        self.model_id = model_id
        self.adapter_dir = adapter_dir
        self.adapter_name_override = adapter_name
        self.preferred_device = device
        self.memory_mode_override = memory_mode
        self.bio_plasticity_override = bio_plasticity
        self.temperature = float(temperature)
        self.base_seed = int(seed)
        self.local_files_only = bool(local_files_only)
        self.mock = bool(mock)

        self._lock = threading.RLock()
        self.phase: str = "loading"
        self.ready: bool = False
        self.error: str = ""
        self.device: str = "cpu" if mock else resolve_device(device)
        self.identity: dict[str, Any] | None = None
        self.backend: BaseD1Backend | None = None
        self.mem_cfg: LadybugMemoryConfig = LadybugMemoryConfig(mode=memory_mode or "context", bio_plasticity=bool(bio_plasticity))
        self.wm: LadybugWorldModel | None = None
        self.rng = random.Random(self.base_seed)

        self.calls: int = 0
        self.batches: int = 0
        self.total_latency_ms: float = 0.0
        self.loaded_at: float | None = None
        self._load_thread: threading.Thread | None = None

    def load_sync(self) -> None:
        """Load model weights, LoRA adapter, and LadybugDB world model synchronously."""
        with self._lock:
            self.phase = "loading"
            self.ready = False
            self.error = ""
        try:
            adapter_label, sha256_hex, raw_meta = load_adapter_metadata(self.adapter_dir, mock=self.mock)
            if self.adapter_name_override:
                adapter_label = self.adapter_name_override
            mem_cfg = build_mem_cfg_from_meta(
                raw_meta,
                memory_mode=self.memory_mode_override,
                bio_plasticity=self.bio_plasticity_override,
                db_path=":memory:",
            )
            rank = int(raw_meta.get("rank", 16))
            alpha = float(raw_meta.get("alpha", 32.0))

            if self.mock:
                backend: BaseD1Backend = MockD1OmniBackend(self.model_id)
                actual_device = "mock-cpu"
            else:
                backend = D1OmniBackend(
                    model_id=self.model_id,
                    rank=rank,
                    alpha=alpha,
                    seed=self.base_seed,
                    device=self.preferred_device,
                    local_files_only=self.local_files_only,
                )
                if self.adapter_dir is not None and (self.adapter_dir / "adapter.pt").is_file():
                    backend.load_adapter(self.adapter_dir)
                actual_device = backend.device

            wm = LadybugWorldModel(LadybugMemoryConfig(**asdict(mem_cfg))) if mem_cfg.mode != "off" else None

            identity = {
                "model": self.model_id,
                "adapter": adapter_label,
                "sha256": sha256_hex,
                "packetVersion": PACKET_V2_VERSION,
                "memoryMode": mem_cfg.mode,
                "bioPlasticity": bool(mem_cfg.bio_plasticity),
                "device": actual_device,
            }

            with self._lock:
                if self.wm is not None:
                    self.wm.close()
                self.backend = backend
                self.mem_cfg = mem_cfg
                self.wm = wm
                self.device = actual_device
                self.identity = identity
                self.ready = True
                self.phase = "ready"
                self.error = ""
                self.loaded_at = time.time()
        except Exception as exc:
            with self._lock:
                self.ready = False
                self.phase = "failed"
                self.error = f"{type(exc).__name__}: {exc}"

    def start_background_load(self) -> None:
        with self._lock:
            if self.ready or (self._load_thread is not None and self._load_thread.is_alive()):
                return
            self.phase = "loading"
            self.error = ""
            t = threading.Thread(target=self.load_sync, name="d1-model-loader", daemon=True)
            self._load_thread = t
            t.start()

    def status(self) -> dict[str, Any]:
        with self._lock:
            memory_summary = self.wm.summary() if self.wm is not None else {
                "mode": self.mem_cfg.mode,
                "places": 0,
                "species": 0,
                "peers": 0,
                "episodes": 0,
                "consolidations": 0,
                "context_injections": 0,
                "bio_plasticity": {"enabled": bool(self.mem_cfg.bio_plasticity), "tracked_chimps": 0},
            }
            return {
                "ready": self.ready,
                "phase": self.phase,
                "error": self.error,
                "model": self.model_id,
                "device": self.device,
                "identity": self.identity,
                "memory": memory_summary,
                "stats": {
                    "calls": self.calls,
                    "batches": self.batches,
                    "avgLatencyMs": round(self.total_latency_ms / max(1, self.batches), 1) if self.batches else None,
                    "temperature": self.temperature,
                },
            }

    def reset(self, *, seed: int | None = None, temperature: float | None = None) -> dict[str, Any]:
        with self._lock:
            if self.wm is not None:
                self.wm.close()
                self.wm = LadybugWorldModel(LadybugMemoryConfig(**asdict(self.mem_cfg)))
            elif self.ready and self.mem_cfg.mode != "off":
                self.wm = LadybugWorldModel(LadybugMemoryConfig(**asdict(self.mem_cfg)))
            if seed is not None:
                self.rng = random.Random(int(seed))
            else:
                self.rng = random.Random(self.base_seed)
            if temperature is not None:
                self.temperature = max(0.0, float(temperature))
            return {"ok": True, "status": self.status()}

    def _validate_item(self, item: dict[str, Any]) -> tuple[int, float, str | None, dict[str, Any], dict[str, Any] | None]:
        if not isinstance(item, dict):
            raise ValueError("Decision item must be a JSON object")
        pkt = item.get("packet")
        if not isinstance(pkt, dict) or not isinstance(pkt.get("state"), dict):
            raise ValueError("Decision item requires a chimp-v2 `packet` with `state` and `questions.action.criteria`")
        action_q = (pkt.get("questions") or {}).get("action")
        if not isinstance(action_q, dict) or not isinstance(action_q.get("criteria"), dict) or len(action_q["criteria"]) == 0:
            raise ValueError("Decision packet `questions.action.criteria` must be a non-empty object")
        chimp_id = int(item.get("chimpId", 0))
        time_h = float(item.get("timeH", 0.0))
        stage = str(item["stage"]) if item.get("stage") in ("kind", "target", "flat") else None
        bio = item.get("bioMeta") if isinstance(item.get("bioMeta"), dict) else None
        return chimp_id, time_h, stage, pkt, bio

    def decide_batch(self, items: list[dict[str, Any]]) -> dict[str, Any]:
        if not isinstance(items, list) or len(items) == 0:
            raise ValueError("`items` must be a non-empty list")

        with self._lock:
            if not self.ready or self.backend is None or self.identity is None:
                raise RuntimeError(self.error or f"Local D1 model is {self.phase}")

            t0 = time.perf_counter()
            parsed = [self._validate_item(it) for it in items]

            aug_packets: list[dict[str, Any]] = []
            psis: list[list[float]] = []
            bio_states: list[Any | None] = []

            for chimp_id, time_h, stage, pkt, bio in parsed:
                n_opts = len(pkt["questions"]["action"]["criteria"])
                if self.wm is not None and bio is not None:
                    self.wm.observe_outcome(chimp_id, time_h, bio, stage=stage)
                    aug_pkt, psi = self.wm.augment_packet_and_prior(chimp_id, time_h, pkt, bio, stage=stage)
                    b_state = self.wm.bio_layer.get(chimp_id, str(bio.get("stage", "adult")))
                else:
                    aug_pkt = pkt
                    psi = [0.0] * n_opts
                    b_state = None
                aug_packets.append(aug_pkt)
                psis.append(psi)
                bio_states.append(b_state)

            include_sal = self.wm is not None and self.mem_cfg.use_neural_salience
            neural_probs_list, sal_list = self.backend.predict_action_batch(aug_packets, include_salience_q=include_sal)
            elapsed_ms = (time.perf_counter() - t0) * 1000.0

            answers: list[dict[str, Any]] = []
            per_item_ms = round(elapsed_ms / max(1, len(items)), 2)

            for idx, ((chimp_id, time_h, _stage, _pkt, bio), aug_pkt, n_probs, psi, b_state) in enumerate(
                zip(parsed, aug_packets, neural_probs_list, psis, bio_states)
            ):
                sal = sal_list[idx] if sal_list is not None else None
                if self.wm is not None and self.mem_cfg.mode == "fusion":
                    threat_act = bool(bio is not None and self.wm.is_threat_active(chimp_id, time_h, bio))
                    action_probs = self.wm.fuse_probabilities(n_probs, psi, threat_active=threat_act)
                else:
                    action_probs = n_probs

                chosen = sample_with_temperature(action_probs, self.temperature, self.rng)
                if self.wm is not None and bio is not None:
                    self.wm.record_choice(chimp_id, time_h, bio, chosen, neural_salience=sal)

                mem_summary, graph_mem = extract_memory_summary(aug_pkt, chosen, b_state)
                answers.append({
                    "reqId": items[idx].get("reqId"),
                    "chimpId": chimp_id,
                    "index": int(chosen),
                    "choice": f"c{int(chosen)}",
                    "probabilities": [round(float(p), 6) for p in action_probs],
                    "behaviorProbabilities": [round(float(p), 6) for p in temper_probs(action_probs, self.temperature)],
                    "inputTokens": int(estimate_packet_tokens(aug_pkt)),
                    "latencyMs": per_item_ms,
                    "device": self.device,
                    "model": self.model_id,
                    "identity": self.identity,
                    "memorySummary": mem_summary,
                    "graphMem": graph_mem,
                    "bioState": serialize_bio_state(b_state),
                })

            self.calls += len(items)
            self.batches += 1
            self.total_latency_ms += elapsed_ms

            return {
                "answers": answers,
                "batchSize": len(items),
                "latencyMs": round(elapsed_ms, 2),
                "device": self.device,
                "model": self.model_id,
                "identity": self.identity,
                "memory": self.wm.summary() if self.wm is not None else None,
            }

    def decide_one(self, item: dict[str, Any]) -> dict[str, Any]:
        res = self.decide_batch([item])
        ans = dict(res["answers"][0])
        ans["latencyMs"] = res["latencyMs"]
        ans["memory"] = res["memory"]
        return ans

    def close(self) -> None:
        with self._lock:
            if self.wm is not None:
                self.wm.close()
                self.wm = None


def make_handler(service: D1InferenceService) -> type[BaseHTTPRequestHandler]:
    class D1RequestHandler(BaseHTTPRequestHandler):
        protocol_version = "HTTP/1.1"

        def log_message(self, fmt: str, *args: Any) -> None:
            # Keep terminal output crisp and informative without spamming per-option noise
            if getattr(service, "_verbose", False):
                super().log_message(fmt, *args)

        def _send_cors(self) -> None:
            self.send_header("Access-Control-Allow-Origin", "*")
            self.send_header("Access-Control-Allow-Methods", "GET, POST, OPTIONS")
            self.send_header("Access-Control-Allow-Headers", "Content-Type, Authorization")
            self.send_header("Access-Control-Allow-Private-Network", "true")
            self.send_header("Cache-Control", "no-store")

        def _send_json(self, status: int, payload: dict[str, Any]) -> None:
            raw = json.dumps(payload, ensure_ascii=False).encode("utf-8")
            self.send_response(status)
            self._send_cors()
            self.send_header("Content-Type", "application/json; charset=utf-8")
            self.send_header("Content-Length", str(len(raw)))
            self.end_headers()
            self.wfile.write(raw)

        def _read_json(self) -> dict[str, Any]:
            length = int(self.headers.get("Content-Length", "0") or "0")
            if length <= 0:
                return {}
            if length > 8 * 1024 * 1024:
                raise ValueError("Request payload exceeds 8 MiB limit")
            body = self.rfile.read(length)
            data = json.loads(body.decode("utf-8"))
            if not isinstance(data, dict):
                raise ValueError("JSON body must be an object")
            return data

        def do_OPTIONS(self) -> None:
            self.send_response(HTTPStatus.NO_CONTENT)
            self._send_cors()
            self.send_header("Content-Length", "0")
            self.end_headers()

        def do_GET(self) -> None:
            path = urlparse(self.path).path.rstrip("/") or "/"
            if path in ("/", "/status", "/health"):
                self._send_json(HTTPStatus.OK, service.status())
                return
            self._send_json(HTTPStatus.NOT_FOUND, {"error": f"Unknown route: {path}"})

        def do_POST(self) -> None:
            path = urlparse(self.path).path.rstrip("/") or "/"
            try:
                body = self._read_json()
            except ValueError as exc:
                self._send_json(HTTPStatus.BAD_REQUEST, {"error": str(exc), "phase": service.phase})
                return
            except json.JSONDecodeError as exc:
                self._send_json(HTTPStatus.BAD_REQUEST, {"error": f"Invalid JSON: {exc}", "phase": service.phase})
                return

            if path == "/start":
                if not service.ready and service.phase != "loading":
                    service.start_background_load()
                self._send_json(HTTPStatus.OK, service.status())
                return

            if path == "/reset":
                res = service.reset(
                    seed=body.get("seed"),
                    temperature=body.get("temperature"),
                )
                self._send_json(HTTPStatus.OK, res)
                return

            if path == "/decide":
                try:
                    ans = service.decide_one(body)
                    self._send_json(HTTPStatus.OK, ans)
                except ValueError as exc:
                    self._send_json(HTTPStatus.BAD_REQUEST, {"error": str(exc), "phase": service.phase})
                except RuntimeError as exc:
                    self._send_json(HTTPStatus.SERVICE_UNAVAILABLE, {"error": str(exc), "phase": service.phase})
                except Exception as exc:
                    self._send_json(HTTPStatus.INTERNAL_SERVER_ERROR, {"error": f"{type(exc).__name__}: {exc}", "phase": service.phase})
                return

            if path == "/decide_batch":
                try:
                    items = body.get("items")
                    if not isinstance(items, list):
                        raise ValueError("POST /decide_batch requires an `items` array")
                    res = service.decide_batch(items)
                    self._send_json(HTTPStatus.OK, res)
                except ValueError as exc:
                    self._send_json(HTTPStatus.BAD_REQUEST, {"error": str(exc), "phase": service.phase})
                except RuntimeError as exc:
                    self._send_json(HTTPStatus.SERVICE_UNAVAILABLE, {"error": str(exc), "phase": service.phase})
                except Exception as exc:
                    self._send_json(HTTPStatus.INTERNAL_SERVER_ERROR, {"error": f"{type(exc).__name__}: {exc}", "phase": service.phase})
                return

            self._send_json(HTTPStatus.NOT_FOUND, {"error": f"Unknown route: {path}"})

    return D1RequestHandler


def create_server(service: D1InferenceService, host: str = "127.0.0.1", port: int = 8765) -> ThreadingHTTPServer:
    ThreadingHTTPServer.allow_reuse_address = True
    return ThreadingHTTPServer((host, port), make_handler(service))


def parse_args(argv: list[str] | None = None) -> argparse.Namespace:
    ap = argparse.ArgumentParser(description="ChimpBench local D1-Omni-2B + LadybugDB v11 inference server")
    ap.add_argument("--model", default=DEFAULT_MODEL_ID, help="HuggingFace model ID or local path (default: LiquidAI/d1-Omni-2B)")
    ap.add_argument("--adapter", default=str(DEFAULT_ADAPTER_DIR), help="Path to trained v11 LoRA adapter directory (use 'none' for base model)")
    ap.add_argument("--adapter-name", default=None, help="Optional override for reported adapter label")
    ap.add_argument("--device", default="auto", choices=("auto", "cuda", "mps", "cpu"), help="Inference device")
    ap.add_argument("--memory-mode", default="context", choices=("off", "context", "fusion"), help="LadybugDB memory mode (default: context)")
    ap.add_argument("--no-bio-plasticity", action="store_true", help="Disable bio-plasticity layer")
    ap.add_argument("--temperature", type=float, default=0.8, help="Sampling temperature (0 = greedy argmax, default: 0.8)")
    ap.add_argument("--seed", type=int, default=42, help="Sampling RNG seed")
    ap.add_argument("--host", default="127.0.0.1", help="Bind host (default: 127.0.0.1)")
    ap.add_argument("--port", type=int, default=8765, help="Bind port (default: 8765)")
    ap.add_argument("--local-files-only", action="store_true", help="Do not download from HuggingFace Hub")
    ap.add_argument("--eager", action="store_true", help="Wait for model weights to finish loading before listening")
    ap.add_argument("--mock", action="store_true", help="Use deterministic MockD1OmniBackend (for testing without weights)")
    ap.add_argument("--verbose", action="store_true", help="Log every HTTP request")
    return ap.parse_args(argv)


def main(argv: list[str] | None = None) -> int:
    args = parse_args(argv)
    adapter_dir: Path | None = None if str(args.adapter).lower() in ("", "none", "null") else Path(args.adapter)
    service = D1InferenceService(
        model_id=args.model,
        adapter_dir=adapter_dir,
        adapter_name=args.adapter_name,
        device=args.device,
        memory_mode=args.memory_mode,
        bio_plasticity=not args.no_bio_plasticity,
        temperature=args.temperature,
        seed=args.seed,
        local_files_only=args.local_files_only,
        mock=args.mock,
    )
    setattr(service, "_verbose", bool(args.verbose))

    if args.mock or args.eager:
        print(f"[serve_d1] Loading {args.model} (adapter={adapter_dir}, device={args.device}, mock={args.mock})...", flush=True)
        service.load_sync()
        if not service.ready:
            print(f"[serve_d1] ERROR: {service.error}", file=sys.stderr, flush=True)
            return 1
        print(f"[serve_d1] Ready: {json.dumps(service.identity)}", flush=True)
    else:
        print(f"[serve_d1] Binding http://{args.host}:{args.port} and loading {args.model} in background...", flush=True)
        service.start_background_load()

    server = create_server(service, host=args.host, port=args.port)
    print(f"[serve_d1] Listening on http://{args.host}:{args.port} (/status, /reset, /decide, /decide_batch)", flush=True)
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        print("\n[serve_d1] Shutting down...", flush=True)
    finally:
        server.server_close()
        service.close()
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
