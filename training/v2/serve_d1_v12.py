"""
Loopback-Only Live Inference Worker for ChimpBench v12 (`d1-v12` Browser Provider).

Guarantees 100% byte-for-byte train/serve parity with `training/v2/d1_rl.py`:
  - Hosts `D1OmniBackend` (or `MockD1OmniBackend` with `--mock`) + `MemoryAugmentedPolicy`
    backed by `LadybugWorldModel(mode="context", sym_lambda=0.0, bio_plasticity=True)` +
    `BioPlasticityLayer`.
  - Runs the exact `observe_outcome -> augment_packet_and_prior -> enforce_packet_token_budget ->
    predict_action_batch -> record_choice` pipeline on every decision.
  - Strictly loopback-only (`127.0.0.1` bind & client check).
  - Endpoints:
      * `GET  /status`
      * `POST /start`
      * `POST /reset`  (`{worldSeed, generation, ladybugSessionId?}`)
      * `POST /decide` (`{worldSeed, generation, chimpId, stage, timeH, packet, bioMeta}` ->
                        `{index, choice, probabilities, latencyMs, inputTokens, model, device, identity, bioTrace}`)
"""
from __future__ import annotations

import argparse
from copy import deepcopy
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import json
import math
from pathlib import Path
import re
import sys
import threading
import time
from typing import Any

sys.path.insert(0, str(Path(__file__).resolve().parent))

from d1_omni_backend import BaseD1Backend, D1OmniBackend, MockD1OmniBackend
from d1_rl import MemoryAugmentedPolicy
from ladybug_memory import LadybugMemoryConfig, PACKET_V2_MAX_TOKENS


_LOOPBACK_HOSTS = frozenset({"127.0.0.1", "localhost", "::1"})
_LOOPBACK_CLIENTS = frozenset({"127.0.0.1", "::1", "::ffff:127.0.0.1"})
_SESSION_ID_RE = re.compile(r"[^a-zA-Z0-9_-]+")
_MAX_BODY_BYTES = 256 * 1024
_TICKS_PER_HOUR = 240


def _safe_session_id(raw: Any) -> str:
    if not isinstance(raw, str):
        return ""
    cleaned = _SESSION_ID_RE.sub("", raw.strip())
    return cleaned[:64]


class D1V12Service:
    """Thread-safe stateful serving controller pairing d1-Omni + LadybugDB v12 (`mode='context'`)."""

    def __init__(
        self,
        *,
        model_id: str = "LiquidAI/d1-Omni-2B",
        adapter_path: str = "",
        device: str = "auto",
        rank: int = 16,
        alpha: float = 32.0,
        temperature: float = 0.8,
        seed: int = 42,
        mock: bool = False,
        local_files_only: bool = False,
        persist_dir: Path | None = None,
        identity: str = "d1-v12",
        eager_start: bool = False,
    ) -> None:
        self.model_id = "mock/d1-Omni-2B" if mock else model_id
        self.adapter_path = adapter_path
        self.preferred_device = device
        self.rank = int(rank)
        self.alpha = float(alpha)
        self.temperature = float(temperature)
        self.seed = int(seed)
        self.mock = bool(mock)
        self.local_files_only = bool(local_files_only)
        self.persist_dir = persist_dir
        self.identity = identity

        self._lock = threading.Lock()
        self._backend: BaseD1Backend | None = None
        self._policy: MemoryAugmentedPolicy | None = None
        self._ready = False
        self._error = ""
        self._calls = 0
        self._active_world_seed: int | None = None
        self._active_generation: int | None = None
        self._active_session_id: str = ""
        self._latest_time_h = -math.inf
        self._answered: dict[str, tuple[dict[str, Any], dict[str, Any] | None]] = {}

        if eager_start:
            self.start()

    def _make_mem_cfg(self, session_id: str = "") -> LadybugMemoryConfig:
        db_path = ":memory:"
        if self.persist_dir is not None and session_id:
            self.persist_dir.mkdir(parents=True, exist_ok=True)
            db_path = str(self.persist_dir / f"{session_id}.lbdb")
        return LadybugMemoryConfig(
            mode="context",
            db_path=db_path,
            sym_lambda=0.0,
            max_packet_tokens=PACKET_V2_MAX_TOKENS,
            bio_plasticity=True,
        )

    def _ensure_loaded_locked(self) -> None:
        if self._ready and self._backend is not None and self._policy is not None:
            return
        if self.mock:
            backend: BaseD1Backend = MockD1OmniBackend(self.model_id)
        else:
            backend = D1OmniBackend(
                model_id=self.model_id,
                rank=self.rank,
                alpha=self.alpha,
                seed=self.seed,
                device=self.preferred_device,
                local_files_only=self.local_files_only,
            )
        if self.adapter_path:
            ap = Path(self.adapter_path)
            if not ap.exists():
                raise FileNotFoundError(f"Adapter path not found: {ap}")
            backend.load_adapter(ap)
        self._backend = backend
        self._policy = MemoryAugmentedPolicy(
            backend,
            self._make_mem_cfg(self._active_session_id),
            temperature=self.temperature,
            seed=self.seed,
        )
        self._ready = True
        self._error = ""

    @property
    def active_device(self) -> str:
        if self.mock:
            return "cpu-mock"
        if self._backend is not None and hasattr(self._backend, "device"):
            return str(getattr(self._backend, "device"))
        return self.preferred_device

    def status(self) -> dict[str, Any]:
        with self._lock:
            return self._status_locked()

    def _status_locked(self) -> dict[str, Any]:
        graph = self._policy.graph_summary() if self._policy is not None else {}
        return {
            "ok": not bool(self._error),
            "ready": self._ready,
            "phase": "ready" if self._ready else ("error" if self._error else "idle"),
            "model": self.model_id,
            "adapter": self.adapter_path,
            "device": self.active_device,
            "identity": self.identity,
            "mode": "context",
            "mock": self.mock,
            "error": self._error,
            "calls": self._calls,
            "activeWorldSeed": self._active_world_seed,
            "activeGeneration": self._active_generation,
            "ladybugSessionId": self._active_session_id or None,
            "graph": graph,
        }

    def start(self) -> dict[str, Any]:
        with self._lock:
            try:
                self._ensure_loaded_locked()
            except Exception as exc:
                self._error = str(exc)
                self._ready = False
            return self._status_locked()

    def reset(self, payload: dict[str, Any]) -> dict[str, Any]:
        world_seed = payload.get("worldSeed")
        generation = payload.get("generation")
        session_id = _safe_session_id(payload.get("ladybugSessionId"))
        if type(world_seed) is not int or type(generation) is not int or generation < 0:
            raise ValueError("Invalid reset world seed or generation")
        with self._lock:
            if self._active_generation is not None and generation < self._active_generation:
                raise ValueError("Stale reset generation")
            if generation == self._active_generation:
                if (world_seed, session_id) != (self._active_world_seed, self._active_session_id):
                    raise ValueError("Reset generation already belongs to a different world or session")
            else:
                if self._policy is not None:
                    self._policy.mem_cfg = self._make_mem_cfg(session_id)
                    self._policy.reset_world()
                self._active_world_seed = world_seed
                self._active_generation = generation
                self._active_session_id = session_id
                self._latest_time_h = -math.inf
                self._answered.clear()
            return {
                "ok": True,
                "reset": True,
                "worldSeed": self._active_world_seed,
                "generation": self._active_generation,
                "ladybugSessionId": self._active_session_id or None,
                "identity": self.identity,
            }

    def decide(self, payload: dict[str, Any]) -> dict[str, Any]:
        if not isinstance(payload, dict):
            raise ValueError("Payload must be a JSON object")
        packet = payload.get("packet")
        if not isinstance(packet, dict) or not isinstance(packet.get("state"), dict):
            raise ValueError("Missing or invalid packet.state")
        questions = packet.get("questions")
        action_q = questions.get("action") if isinstance(questions, dict) else None
        if not isinstance(action_q, dict) or not isinstance(action_q.get("criteria"), dict) or not action_q["criteria"]:
            raise ValueError("Missing or empty packet.questions.action.criteria")

        keys = list(action_q["criteria"])
        if keys != [f"c{i}" for i in range(len(keys))]:
            raise ValueError("Non-contiguous criteria keys")
        world_seed = payload.get("worldSeed")
        generation = payload.get("generation")
        chimp_id = payload.get("chimpId")
        stage = payload.get("stage")
        time_h = payload.get("timeH")
        if any(type(v) is not int or v < 0 for v in (world_seed, generation, chimp_id)):
            raise ValueError("Invalid world seed, generation or chimp id")
        if stage not in ("kind", "target", "flat") or type(time_h) not in (int, float) or not math.isfinite(time_h) or time_h < 0:
            raise ValueError("Invalid decision stage or time")
        bio_meta = payload.get("bioMeta")
        if bio_meta is not None and not isinstance(bio_meta, dict):
            raise ValueError("bioMeta must be an object or null")
        key = payload.get("decisionKey")
        legacy_payload = key is None
        if legacy_payload:
            key = f"{world_seed}:{time_h}:{chimp_id}:{stage}"
        elif (not isinstance(key, str) or len(key) > 100
              or not re.fullmatch(rf"{world_seed}:[0-9]+:{chimp_id}:[0-9]+:{stage}", key)):
            raise ValueError("Invalid decision key")
        elif abs(int(key.split(":")[1]) / _TICKS_PER_HOUR - time_h) > 1e-9:
            raise ValueError("Decision key does not match decision time")

        t0 = time.perf_counter()
        with self._lock:
            if self._active_generation is None and legacy_payload:
                self._active_world_seed, self._active_generation = world_seed, generation
            if (world_seed, generation) != (self._active_world_seed, self._active_generation):
                raise ValueError("Decision generation requires matching reset")
            if time_h < self._latest_time_h:
                raise ValueError("Stale decision time")
            if time_h > self._latest_time_h:
                self._latest_time_h = time_h
                self._answered.clear()
            if key in self._answered:
                original, answer = self._answered[key]
                if payload != original:
                    raise ValueError("Decision key reused with different payload")
                if answer is None:
                    raise ValueError("Previous decision failed after it began")
                return deepcopy(answer)
            self._ensure_loaded_locked()
            assert self._policy is not None
            self._answered[key] = (deepcopy(payload), None)
            res = self._policy.decide_single_with_trace(
                world_seed=world_seed,
                chimp_id=chimp_id,
                stage=stage,
                time_h=time_h,
                packet=packet,
                bio_meta=bio_meta,
                decision_key=key,
            )
            self._calls += 1
            latency_ms = round((time.perf_counter() - t0) * 1000.0, 2)
            response = {
                "index": int(res["index"]),
                "choice": str(res["choice"]),
                "probabilities": list(res["probabilities"]),
                "latencyMs": latency_ms,
                "inputTokens": int(res["inputTokens"]),
                "model": self.model_id,
                "device": self.active_device,
                "identity": self.identity,
                "bioTrace": res["bioTrace"],
            }
            self._answered[key] = (self._answered[key][0], deepcopy(response))
            return response

    def close(self) -> None:
        with self._lock:
            if self._policy is not None:
                self._policy.close()
                self._policy = None
            self._ready = False


def create_server(
    service: D1V12Service,
    *,
    host: str = "127.0.0.1",
    port: int = 8712,
) -> ThreadingHTTPServer:
    if host not in _LOOPBACK_HOSTS:
        raise ValueError(f"serve_d1_v12.py is strictly loopback-only; refusing bind host={host!r}")

    class _Handler(BaseHTTPRequestHandler):
        protocol_version = "HTTP/1.1"

        def log_message(self, format: str, *args: Any) -> None:
            return

        def _send_json(self, code: int, obj: dict[str, Any]) -> None:
            raw = json.dumps(obj, ensure_ascii=False).encode("utf-8")
            self.send_response(code)
            self.send_header("Content-Type", "application/json")
            self.send_header("Cache-Control", "no-store")
            self.send_header("Content-Length", str(len(raw)))
            self.end_headers()
            self.wfile.write(raw)

        def _check_loopback(self) -> bool:
            client_ip = self.client_address[0] if self.client_address else ""
            if client_ip not in _LOOPBACK_CLIENTS:
                self._send_json(403, {"ok": False, "error": "Loopback clients only"})
                return False
            return True

        def _read_json_body(self) -> dict[str, Any]:
            raw_len = self.headers.get("Content-Length", "0")
            try:
                length = int(raw_len)
            except ValueError:
                raise ValueError("Invalid Content-Length")
            if length < 0 or length > _MAX_BODY_BYTES:
                raise ValueError(f"Request body exceeds {_MAX_BODY_BYTES} bytes")
            if length == 0:
                return {}
            body = self.rfile.read(length)
            parsed = json.loads(body.decode("utf-8"))
            if not isinstance(parsed, dict):
                raise ValueError("JSON body must be an object")
            return parsed

        def do_GET(self) -> None:
            if not self._check_loopback():
                return
            route = self.path.split("?", 1)[0]
            if route == "/status":
                self._send_json(200, service.status())
                return
            self._send_json(404, {"ok": False, "error": f"Unknown route: {route}"})

        def do_POST(self) -> None:
            if not self._check_loopback():
                return
            route = self.path.split("?", 1)[0]
            try:
                body = self._read_json_body()
            except ValueError as exc:
                self._send_json(400, {"ok": False, "error": str(exc)})
                return
            except Exception:
                self._send_json(400, {"ok": False, "error": "Invalid JSON"})
                return

            if route == "/start":
                st = service.start()
                self._send_json(200 if st.get("ready") else 503, st)
                return
            if route == "/reset":
                try:
                    result = service.reset(body)
                except ValueError as exc:
                    self._send_json(400, {"ok": False, "error": str(exc)})
                    return
                self._send_json(200, result)
                return
            if route == "/decide":
                try:
                    ans = service.decide(body)
                except ValueError as exc:
                    self._send_json(400, {"ok": False, "error": str(exc)})
                    return
                except Exception as exc:
                    self._send_json(500, {"ok": False, "error": str(exc)})
                    return
                self._send_json(200, ans)
                return
            self._send_json(404, {"ok": False, "error": f"Unknown route: {route}"})

    return ThreadingHTTPServer((host, int(port)), _Handler)


def build_arg_parser() -> argparse.ArgumentParser:
    p = argparse.ArgumentParser(description="Loopback HTTP JSON inference worker for ChimpBench v12 d1-v12 provider")
    p.add_argument("--host", default="127.0.0.1", help="Loopback bind host (127.0.0.1 only)")
    p.add_argument("--port", type=int, default=8712)
    p.add_argument("--model", default="LiquidAI/d1-Omni-2B")
    p.add_argument("--adapter", default="", help="Optional promoted LoRA adapter directory")
    p.add_argument("--device", default="auto")
    p.add_argument("--rank", type=int, default=16)
    p.add_argument("--alpha", type=float, default=32.0)
    p.add_argument("--temperature", type=float, default=0.8)
    p.add_argument("--seed", type=int, default=42)
    p.add_argument("--persist-dir", default="", help="Optional directory for persisted per-session .lbdb files")
    p.add_argument("--local-files-only", action="store_true")
    p.add_argument("--mock", action="store_true", help="Run with MockD1OmniBackend for fast CPU parity tests")
    p.add_argument("--eager", action="store_true", help="Load model weights immediately on startup")
    return p


def main() -> None:
    args = build_arg_parser().parse_args()
    persist_dir = Path(args.persist_dir) if args.persist_dir else None
    svc = D1V12Service(
        model_id=args.model,
        adapter_path=args.adapter,
        device=args.device,
        rank=args.rank,
        alpha=args.alpha,
        temperature=args.temperature,
        seed=args.seed,
        mock=args.mock,
        local_files_only=args.local_files_only,
        persist_dir=persist_dir,
        eager_start=args.eager,
    )
    server = create_server(svc, host=args.host, port=args.port)
    bind_host, bind_port = server.server_address[:2]
    print(
        json.dumps({
            "ready": svc.status()["ready"],
            "url": f"http://{bind_host}:{bind_port}",
            "model": svc.model_id,
            "adapter": svc.adapter_path,
            "mock": svc.mock,
            "identity": svc.identity,
        }),
        flush=True,
    )
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        pass
    finally:
        server.server_close()
        svc.close()


if __name__ == "__main__":
    main()
