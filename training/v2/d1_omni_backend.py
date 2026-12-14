"""
Unified PyTorch LoRA inference & Soft-Target MPO training backend for LiquidAI d1-Omni checkpoints:
  - LiquidAI/d1-omni-600M  (LFM2.5-Encoder-350M bidirectional trunk + DecisionHead, model_type == "d1_omni")
  - LiquidAI/d1-Omni-2B    (LFM3-Omni-2B SystemOneModel + SlotReader, model_type == "lfm3_omni" / "lfm3")

Key design features:
  1. Single-copy KL anchor: toggling LoRA scale to 0.0 computes exact base-model probabilities p_base(a)
     with zero extra VRAM overhead (no second model copy needed).
  2. Exact differentiable option log-probabilities for Soft-Target MPO (cross-entropy against simplex
     q(a) plus optional Brier calibration term) matching ChimpBench v5-v6 recipe bit-for-bit.
  3. Multi-question support: can evaluate both `action` (choice) and `salience` (noul) memory-write
     gating in one call.
  4. MockD1OmniBackend for fast deterministic unit testing without downloading weights.
"""
from __future__ import annotations

from contextlib import contextmanager
import hashlib
import importlib
import json
import math
from pathlib import Path
from typing import Any, Iterator, Sequence

import torch
import torch.nn as nn
import torch.nn.functional as F


LORA_TARGET_NAMES = frozenset({
    "q_proj", "k_proj", "v_proj", "o_proj", "out_proj", "in_proj", "w1", "w2", "w3",
})


class LoRALinear(nn.Module):
    """Low-rank float32 LoRA wrapper with runtime enable/disable toggle for exact base-model KL anchoring."""

    def __init__(self, base: nn.Linear, rank: int, alpha: float, generator: torch.Generator) -> None:
        super().__init__()
        self.base = base
        self.rank = rank
        self.scale = float(alpha) / float(rank)
        self.enabled = True
        a = torch.empty(rank, base.in_features, dtype=torch.float32, device="cpu")
        nn.init.kaiming_uniform_(a, a=math.sqrt(5), generator=generator)
        self.a = nn.Parameter(a.to(base.weight.device))
        self.b = nn.Parameter(torch.zeros(base.out_features, rank, dtype=torch.float32, device=base.weight.device))

    def forward(self, x: torch.Tensor) -> torch.Tensor:
        out = self.base(x)
        if not self.enabled:
            return out
        delta = (x.float() @ self.a.T) @ self.b.T
        return out + (self.scale * delta).to(out.dtype)


def resolve_device(preferred: str = "auto") -> str:
    if preferred != "auto":
        return preferred
    if torch.cuda.is_available():
        return "cuda"
    if getattr(torch.backends, "mps", None) is not None and torch.backends.mps.is_available():
        return "mps"
    return "cpu"


def _normalize_probs(raw: Sequence[float], min_prob: float = 1e-6) -> list[float]:
    clamped = [max(min_prob, float(p)) for p in raw]
    s = sum(clamped)
    if s <= 0 or not math.isfinite(s):
        return [1.0 / len(clamped)] * len(clamped)
    return [p / s for p in clamped]


class BaseD1Backend:
    """Protocol implemented by D1OmniBackend and MockD1OmniBackend."""

    model_id: str = "mock"

    @contextmanager
    def base_weights(self) -> Iterator[None]:
        yield

    def clone_adapter_state(self) -> Any:
        return None

    @contextmanager
    def ref_weights(self, ref_state: Any) -> Iterator[None]:
        yield

    def reset_optimizer(self) -> None:
        pass

    def predict_action_batch(
        self,
        packets: Sequence[dict[str, Any]],
        include_salience_q: bool = False,
    ) -> tuple[list[list[float]], list[float] | None]:
        raise NotImplementedError

    def train_soft_targets(
        self,
        packets: Sequence[dict[str, Any]],
        targets: Sequence[Sequence[float]],
        weights: Sequence[float],
        lr: float = 1e-4,
        batch_size: int = 32,
        grad_clip: float = 1.0,
        brier_weight: float = 0.0,
        epochs: int = 1,
        pg_chosen_idxs: Sequence[int] | None = None,
        pg_weights: Sequence[float] | None = None,
        pg_old_probs: Sequence[float] | None = None,
        pg_clip_eps: float = 0.2,
    ) -> dict[str, float]:
        raise NotImplementedError

    def save_adapter(self, out_dir: Path, meta: dict[str, Any] | None = None) -> Path:
        raise NotImplementedError

    def load_adapter(self, adapter_dir: Path) -> None:
        raise NotImplementedError


SALIENCE_QUESTION: dict[str, Any] = {
    "type": "noul",
    "instructions": "Is the chimpanzee's current situation biologically salient (threat, conflict, windfall, empty patch, or key social bond) worth consolidating into long-term memory?",
    "criteria": {
        "true": "yes, salient biological or social experience to remember",
        "false": "no, routine low-salience state",
    },
}


class D1OmniBackend(BaseD1Backend):
    """Unified LoRA inference & training engine for LiquidAI/d1-omni-600M and LiquidAI/d1-Omni-2B."""

    def __init__(
        self,
        model_id: str = "LiquidAI/d1-omni-600M",
        rank: int = 16,
        alpha: float = 32.0,
        seed: int = 42,
        device: str = "auto",
        train_head: bool = True,
        max_tokens_per_batch: int = 32768,
        train_micro_batch_size: int = 8,
        local_files_only: bool = False,
    ) -> None:
        from transformers import AutoModel

        self.model_id = model_id
        self.rank = rank
        self.alpha = alpha
        self.seed = seed
        self.device = resolve_device(device)
        self.dtype = torch.bfloat16 if self.device in ("cuda", "mps") else torch.float32
        self.max_tokens_per_batch = max_tokens_per_batch
        self.train_micro_batch_size = max(1, int(train_micro_batch_size))

        self.model = AutoModel.from_pretrained(
            model_id,
            trust_remote_code=True,
            local_files_only=local_files_only,
            dtype=self.dtype,
        ).to(self.device)
        self.model.eval()
        self.model.requires_grad_(False)

        self.model_type = str(getattr(self.model.config, "model_type", ""))
        self.family = "d1_omni_600m" if self.model_type == "d1_omni" else "d1_omni_2b"
        self._lora_modules: list[LoRALinear] = []
        self._trainable_params: dict[str, nn.Parameter] = {}
        self._attach_lora(train_head=train_head)
        self._optimizer: torch.optim.Optimizer | None = None
        self.step = 0

        if self.family == "d1_omni_600m":
            mod_prefix = type(self.model).__module__.rsplit(".", 1)[0]
            self._prompt_mod = importlib.import_module(f"{mod_prefix}.prompt")
            self._engine = None
        else:
            self._engine = self.model.engine
            mod_prefix = type(self._engine).__module__.rsplit(".", 1)[0]
            self._prompt_mod = importlib.import_module(f"{mod_prefix}.prompt")

    def _attach_lora(self, train_head: bool = True) -> None:
        gen = torch.Generator().manual_seed(self.seed)
        if self.family == "d1_omni_600m":
            root = self.model.encoder
            targets = [
                (name, mod)
                for name, mod in root.named_modules()
                if isinstance(mod, nn.Linear)
                and name.startswith("layers.")
                and name.rsplit(".", 1)[-1] in LORA_TARGET_NAMES
            ]
            for name, mod in sorted(targets):
                wrapped = LoRALinear(mod, self.rank, self.alpha, gen)
                root.set_submodule(name, wrapped)
                self._lora_modules.append(wrapped)
                self._trainable_params[f"encoder.{name}.a"] = wrapped.a
                self._trainable_params[f"encoder.{name}.b"] = wrapped.b
            if train_head and hasattr(self.model, "head"):
                # Attach LoRA to DecisionHead scorer linears only (PyTorch's TransformerEncoderLayer
                # C++ fast-path accesses self_attn/linear1/linear2 .weight directly).
                head_targets = [
                    (name, mod)
                    for name, mod in self.model.head.named_modules()
                    if isinstance(mod, nn.Linear)
                    and name.startswith("scorer.")
                    and min(mod.in_features, mod.out_features) >= self.rank
                ]
                for name, mod in sorted(head_targets):
                    wrapped = LoRALinear(mod, min(self.rank, 8), min(self.alpha, 16.0), gen)
                    self.model.head.set_submodule(name, wrapped)
                    self._lora_modules.append(wrapped)
                    self._trainable_params[f"head.{name}.a"] = wrapped.a
                    self._trainable_params[f"head.{name}.b"] = wrapped.b
        else:
            root = getattr(self.model, "model", self.model)
            lm = getattr(root, "language_model", root)
            targets = [
                (name, mod)
                for name, mod in lm.named_modules()
                if isinstance(mod, nn.Linear)
                and name.startswith("layers.")
                and name.rsplit(".", 1)[-1] in LORA_TARGET_NAMES
            ]
            for name, mod in sorted(targets):
                wrapped = LoRALinear(mod, self.rank, self.alpha, gen)
                lm.set_submodule(name, wrapped)
                self._lora_modules.append(wrapped)
                self._trainable_params[f"lm.{name}.a"] = wrapped.a
                self._trainable_params[f"lm.{name}.b"] = wrapped.b

        if not self._lora_modules:
            raise RuntimeError(f"No LoRA target Linear modules found for {self.model_id} (family={self.family})")

    def set_lora_enabled(self, enabled: bool) -> None:
        for mod in self._lora_modules:
            mod.enabled = enabled

    @contextmanager
    def base_weights(self) -> Iterator[None]:
        prev = [m.enabled for m in self._lora_modules]
        self.set_lora_enabled(False)
        try:
            yield
        finally:
            for m, flag in zip(self._lora_modules, prev):
                m.enabled = flag

    def num_trainable_params(self) -> int:
        return sum(p.numel() for p in self._trainable_params.values())

    # ------------------------------------------------------------------ 600M differentiable logits

    def _encode_600m_rows(self, pairs: Sequence[tuple[dict[str, Any], dict[str, Any]]]) -> list[tuple[list[int], list[int], Any]]:
        tok = self.model.tokenizer
        max_len = int(self.model.config.max_length)
        rows = []
        for state, q_dict in pairs:
            q = self._prompt_mod.as_question(q_dict)
            ids, markers = self._prompt_mod.encode(tok, state, q, max_len, None, False)
            rows.append((ids, markers, q))
        return rows

    def _forward_600m_logits(self, rows: Sequence[tuple[list[int], list[int], Any]]) -> list[torch.Tensor]:
        device = self.device
        seqs = [self.model.encoder.embed_tokens(torch.tensor(ids, device=device, dtype=torch.long)) for ids, _, _ in rows]
        lengths = [len(ids) for ids, _, _ in rows]
        h = torch.nn.utils.rnn.pad_sequence(seqs, batch_first=True)
        total = torch.tensor(lengths, device=device, dtype=torch.long)
        pad = torch.arange(h.shape[1], device=device)[None] < total[:, None]
        offsets = torch.zeros(len(rows), device=device, dtype=torch.long)
        h = self.model.encoder(h, pad, offsets)

        k = max(len(markers) for _, markers, _ in rows)
        marker_pos = torch.zeros(len(rows), k, dtype=torch.long, device=device)
        marker_mask = torch.zeros(len(rows), k, dtype=torch.bool, device=device)
        for i, (_, markers, _) in enumerate(rows):
            marker_pos[i, : len(markers)] = torch.tensor(markers, device=device, dtype=torch.long)
            marker_mask[i, : len(markers)] = True
        qtype = torch.tensor([self._prompt_mod.QTYPES[q.type] for _, _, q in rows], device=device, dtype=torch.long)
        logits = self.model.head(h, pad, marker_pos, marker_mask, qtype)

        out: list[torch.Tensor] = []
        temps = getattr(self.model.config, "temperatures", {}) or {}
        for (_, _, q), z in zip(rows, logits):
            zq = z[: q.options]
            tkey = self._prompt_mod.temperature_key(q)
            temp = float(temps.get(tkey, temps.get(q.type, 1.0)))
            zq = zq / max(1e-4, temp)
            if q.type == "noul":
                # 600M reads noul internally as [false, true]; reverse to [true, false]
                zq = torch.flip(zq, dims=[0])
            out.append(zq)
        return out

    # ------------------------------------------------------------------ 2B differentiable logits

    def _forward_2b_logits_batch(
        self,
        items: Sequence[tuple[Any, Sequence[dict[str, Any]]]],
    ) -> list[list[torch.Tensor]]:
        """Batched differentiable forward pass for d1-Omni-2B matching system_one_batch prompt serialization."""
        if not items:
            return []
        engine = self._engine
        req_tuples: list[tuple[Any, list[Any], list[Any]]] = []
        questions_per_item: list[list[Any]] = []
        for state, q_dicts in items:
            named = engine.named({f"q{i}": q for i, q in enumerate(q_dicts)})
            questions = list(named.values())
            # Pass `state` unchanged (dict stays dict -> prompt.state_block uses indent=2 matching system_one_batch!)
            req_tuples.append((state, questions, []))
            questions_per_item.append(questions)

        # Use engine's default set_size (matching system_one_batch) so multi-question packs stay in-distribution
        seqs = engine._sequences(req_tuples)
        order = list(range(len(seqs)))
        slots = []
        slot_item_idx: list[int] = []
        slot_questions: list[Any] = []
        for r_idx, sequence in enumerate(seqs):
            req_idx, first_q = int(sequence[0]), int(sequence[1])
            for k_off, ends in enumerate(sequence[5]):
                q_idx = first_q + k_off
                question = questions_per_item[req_idx][q_idx]
                [end] = ends
                slots.append((r_idx, (req_idx, q_idx), question, end))
                slot_item_idx.append(req_idx)
                slot_questions.append(question)

        logz, _ = engine._slot_logits(seqs, order, slots, None)
        grouped: list[list[torch.Tensor]] = [[] for _ in range(len(items))]
        for req_idx, question, row in zip(slot_item_idx, slot_questions, logz):
            _, forms, tokens = self._prompt_mod.readout_table(engine.tokenizer, question)
            scores = row[torch.as_tensor(tokens, device=row.device)][torch.as_tensor(forms, device=row.device)]
            temperature = float(engine.calibration.temperature(question)) if getattr(engine, "calibration", None) else 1.0
            grouped[req_idx].append(scores.max(dim=-1).values.float() / max(1e-4, temperature))
        return grouped

    def _forward_2b_logits_one(self, state: Any, q_dicts: Sequence[dict[str, Any]]) -> list[torch.Tensor]:
        return self._forward_2b_logits_batch([(state, q_dicts)])[0]

    # ------------------------------------------------------------------ Inference

    @torch.no_grad()
    def predict_action_batch(
        self,
        packets: Sequence[dict[str, Any]],
        include_salience_q: bool = False,
    ) -> tuple[list[list[float]], list[float] | None]:
        if not packets:
            return [], ([] if include_salience_q else None)

        self.model.eval()
        if self.family == "d1_omni_600m":
            pairs: list[tuple[dict[str, Any], dict[str, Any]]] = []
            for p in packets:
                pairs.append((p["state"], p["questions"]["action"]))
                if include_salience_q:
                    pairs.append((p["state"], SALIENCE_QUESTION))

            rows = self._encode_600m_rows(pairs)
            results: list[list[float] | None] = [None] * len(rows)
            order = sorted(range(len(rows)), key=lambda i: len(rows[i][0]), reverse=True)
            while order:
                longest = max(1, len(rows[order[0]][0]))
                size = 1
                while size < len(order) and (size + 1) * longest <= self.max_tokens_per_batch:
                    size += 1
                batch_idx, order = order[:size], order[size:]
                logits_list = self._forward_600m_logits([rows[i] for i in batch_idx])
                for i, z in zip(batch_idx, logits_list):
                    results[i] = _normalize_probs(F.softmax(z, dim=-1).tolist())

            if not include_salience_q:
                return [r for r in results if r is not None], None
            action_probs: list[list[float]] = []
            salience_probs: list[float] = []
            for i in range(0, len(results), 2):
                action_probs.append(results[i] or [])
                s_dist = results[i + 1] or [0.5, 0.5]
                salience_probs.append(float(s_dist[0]))  # [true, false]
            return action_probs, salience_probs

        # d1-Omni-2B: score action separately from optional SALIENCE_QUESTION (matching 600M) so
        # action prompts remain strictly <= 256 tokens and invariant to `include_salience_q`.
        action_probs = []
        reqs_act = [(p["state"], {"action": p["questions"]["action"]}) for p in packets]
        batch_out = self.model.system_one_batch(reqs_act)
        for p, res in zip(packets, batch_out):
            keys = list(p["questions"]["action"]["criteria"].keys())
            ans = res["answers"]["action"]
            dist = ans.get("probabilities", {})
            action_probs.append(_normalize_probs([float(dist.get(k, 0.0)) for k in keys]))
        if not include_salience_q:
            return action_probs, None
        reqs_sal = [(p["state"], {"salience": SALIENCE_QUESTION}) for p in packets]
        sal_out = self.model.system_one_batch(reqs_sal)
        salience_probs_2b = [float(res["answers"]["salience"].get("noul", 0.5)) for res in sal_out]
        return action_probs, salience_probs_2b

    # ------------------------------------------------------------------ Training

    def _ensure_optimizer(self, lr: float) -> torch.optim.Optimizer:
        if self._optimizer is None:
            self._optimizer = torch.optim.AdamW(
                list(self._trainable_params.values()),
                lr=lr,
                weight_decay=0.01,
            )
        else:
            for g in self._optimizer.param_groups:
                g["lr"] = lr
        return self._optimizer

    def reset_optimizer(self) -> None:
        self._optimizer = None

    def clone_adapter_state(self) -> dict[str, torch.Tensor]:
        return {k: v.detach().cpu().clone() for k, v in self._trainable_params.items()}

    @contextmanager
    def ref_weights(self, ref_state: dict[str, torch.Tensor] | None) -> Iterator[None]:
        if ref_state is None:
            with self.base_weights():
                yield
            return
        prev_enabled = [m.enabled for m in self._lora_modules]
        saved = {k: v.detach().cpu().clone() for k, v in self._trainable_params.items()}
        self.set_lora_enabled(True)
        with torch.no_grad():
            for k, param in self._trainable_params.items():
                if k in ref_state:
                    param.copy_(ref_state[k].to(device=param.device, dtype=param.dtype))
        try:
            yield
        finally:
            with torch.no_grad():
                for k, param in self._trainable_params.items():
                    param.copy_(saved[k].to(device=param.device, dtype=param.dtype))
            for m, flag in zip(self._lora_modules, prev_enabled):
                m.enabled = flag

    def train_soft_targets(
        self,
        packets: Sequence[dict[str, Any]],
        targets: Sequence[Sequence[float]],
        weights: Sequence[float],
        lr: float = 1e-4,
        batch_size: int = 32,
        grad_clip: float = 1.0,
        brier_weight: float = 0.0,
        epochs: int = 1,
        pg_chosen_idxs: Sequence[int] | None = None,
        pg_weights: Sequence[float] | None = None,
        pg_old_probs: Sequence[float] | None = None,
        pg_clip_eps: float = 0.2,
    ) -> dict[str, float]:
        n = len(packets)
        if n == 0:
            return {"loss": 0.0, "steps": 0, "items": 0}

        opt = self._ensure_optimizer(lr)
        self.set_lora_enabled(True)
        for p in self._trainable_params.values():
            p.requires_grad_(True)

        total_loss = 0.0
        total_items = 0
        steps = 0
        n_epochs = max(1, int(epochs))
        use_pg = pg_chosen_idxs is not None and pg_weights is not None
        clip_eps = max(0.01, float(pg_clip_eps))

        def _item_loss(z: torch.Tensor, idx: int) -> torch.Tensor:
            t_vec = torch.tensor(targets[idx], device=z.device, dtype=torch.float32)
            log_p = F.log_softmax(z, dim=-1)
            ce = -(t_vec * log_p).sum()
            if brier_weight > 0.0:
                probs = log_p.exp()
                ce = ce + brier_weight * ((probs - t_vec) ** 2).mean()
            loss_val = ce * float(weights[idx])
            if use_pg:
                assert pg_chosen_idxs is not None and pg_weights is not None
                a_idx = int(pg_chosen_idxs[idx])
                pg_w = float(pg_weights[idx])
                if 0 <= a_idx < z.shape[-1] and math.isfinite(pg_w) and abs(pg_w) > 1e-12:
                    log_p_a = log_p[a_idx]
                    if pg_old_probs is not None:
                        log_old = math.log(max(1e-7, float(pg_old_probs[idx])))
                    else:
                        log_old = float(log_p_a.detach())
                    ratio = torch.exp((log_p_a - log_old).clamp(-10.0, 10.0))
                    pg_surr = torch.minimum(
                        ratio * pg_w,
                        torch.clamp(ratio, 1.0 - clip_eps, 1.0 + clip_eps) * pg_w,
                    )
                    loss_val = loss_val - pg_surr
            return loss_val

        if self.family == "d1_omni_600m":
            pairs = [(p["state"], p["questions"]["action"]) for p in packets]
            encoded = self._encode_600m_rows(pairs)
            for ep in range(n_epochs):
                order = list(range(n))
                if ep > 0:
                    order = torch.randperm(n).tolist()
                for start in range(0, n, batch_size):
                    idx_chunk = order[start : start + batch_size]
                    sub_rows = [encoded[i] for i in idx_chunk]

                    opt.zero_grad(set_to_none=True)
                    with torch.enable_grad():
                        logits_list = self._forward_600m_logits(sub_rows)
                        losses = [_item_loss(z, idx) for z, idx in zip(logits_list, idx_chunk)]
                        batch_loss = torch.stack(losses).mean()
                        batch_loss.backward()

                    torch.nn.utils.clip_grad_norm_(self._trainable_params.values(), grad_clip)
                    opt.step()
                    self.step += 1
                    steps += 1
                    total_loss += float(batch_loss.detach()) * len(sub_rows)
                    total_items += len(sub_rows)
        else:
            # d1-Omni-2B: batched forward/backward micro-batches respecting configured train_micro_batch_size
            mb_size = max(1, min(batch_size, int(getattr(self, "train_micro_batch_size", 8))))
            for ep in range(n_epochs):
                order = list(range(n))
                if ep > 0:
                    order = torch.randperm(n).tolist()
                for start in range(0, n, batch_size):
                    idx_chunk = order[start : start + batch_size]
                    chunk = len(idx_chunk)
                    while True:
                        opt.zero_grad(set_to_none=True)
                        chunk_loss = 0.0
                        oom_retry = False
                        with torch.enable_grad():
                            for pos in range(0, chunk, mb_size):
                                mb_idxs = idx_chunk[pos : pos + mb_size]
                                mb_items = [(packets[i]["state"], [packets[i]["questions"]["action"]]) for i in mb_idxs]
                                try:
                                    logits_groups = self._forward_2b_logits_batch(mb_items)
                                    mb_losses = [_item_loss(z, idx) for idx, [z] in zip(mb_idxs, logits_groups)]
                                    mb_sum = torch.stack(mb_losses).sum()
                                    (mb_sum / float(chunk)).backward()
                                    chunk_loss += float(mb_sum.detach())
                                except RuntimeError as exc:
                                    if "out of memory" in str(exc).lower() and mb_size > 1:
                                        opt.zero_grad(set_to_none=True)
                                        if self.device == "cuda":
                                            torch.cuda.empty_cache()
                                        elif self.device == "mps" and hasattr(torch, "mps") and hasattr(torch.mps, "empty_cache"):
                                            torch.mps.empty_cache()
                                        mb_size = max(1, mb_size // 2)
                                        self.train_micro_batch_size = mb_size
                                        oom_retry = True
                                        break
                                    raise
                        if not oom_retry:
                            break

                    torch.nn.utils.clip_grad_norm_(self._trainable_params.values(), grad_clip)
                    opt.step()
                    self.step += 1
                    steps += 1
                    total_loss += chunk_loss
                    total_items += chunk

        if self.device == "cuda":
            torch.cuda.empty_cache()
        elif self.device == "mps" and hasattr(torch, "mps") and hasattr(torch.mps, "empty_cache"):
            torch.mps.empty_cache()

        return {
            "loss": round(total_loss / max(1, total_items), 6),
            "steps": steps,
            "items": total_items,
            "total_step": self.step,
        }

    # ------------------------------------------------------------------ Checkpoints

    def save_adapter(self, out_dir: Path, meta: dict[str, Any] | None = None) -> Path:
        out_dir.mkdir(parents=True, exist_ok=True)
        tensors = {k: v.detach().cpu().contiguous() for k, v in self._trainable_params.items()}
        weights_path = out_dir / "adapter.pt"
        torch.save(tensors, weights_path)
        info = {
            "model_id": self.model_id,
            "family": self.family,
            "rank": self.rank,
            "alpha": self.alpha,
            "step": self.step,
            "num_params": self.num_trainable_params(),
            **(meta or {}),
        }
        (out_dir / "adapter_meta.json").write_text(json.dumps(info, indent=2), encoding="utf-8")
        return out_dir

    def load_adapter(self, adapter_dir: Path) -> None:
        weights_path = adapter_dir / "adapter.pt"
        state = torch.load(weights_path, map_location=self.device, weights_only=True)
        with torch.no_grad():
            for k, param in self._trainable_params.items():
                if k not in state:
                    raise KeyError(f"Missing LoRA tensor {k} in {weights_path}")
                param.copy_(state[k].to(device=param.device, dtype=param.dtype))
        meta_path = adapter_dir / "adapter_meta.json"
        if meta_path.is_file():
            meta = json.loads(meta_path.read_text(encoding="utf-8"))
            self.step = int(meta.get("step", self.step))
        # Reset AdamW moments so rollbacks / branch switches never leak stale momentum
        self._optimizer = None


class MockD1OmniBackend(BaseD1Backend):
    """Deterministic zero-download mock backend for CPU unit tests of v8a/v8b/v8c RL & Ladybug graph loops."""

    def __init__(self, model_id: str = "mock/d1-omni-600M") -> None:
        self.model_id = model_id
        self.step = 0
        self._bias: dict[str, float] = {}
        self._lora_enabled = True

    @contextmanager
    def base_weights(self) -> Iterator[None]:
        prev = self._lora_enabled
        self._lora_enabled = False
        try:
            yield
        finally:
            self._lora_enabled = prev

    def clone_adapter_state(self) -> dict[str, float]:
        return dict(self._bias)

    @contextmanager
    def ref_weights(self, ref_state: dict[str, float] | None) -> Iterator[None]:
        if ref_state is None:
            with self.base_weights():
                yield
            return
        prev_enabled = self._lora_enabled
        saved = dict(self._bias)
        self._lora_enabled = True
        self._bias = dict(ref_state)
        try:
            yield
        finally:
            self._bias = saved
            self._lora_enabled = prev_enabled

    def _score_option(self, state: dict[str, Any], label: str) -> float:
        h = hashlib.sha256(f"{label}".encode("utf-8")).digest()
        base = ((h[0] / 255.0) - 0.5) * 0.25
        if self._lora_enabled:
            key = label.split("(")[0].strip()[:24]
            base += self._bias.get(key, 0.0)
        # Mild semantic sensitivity to graph memory annotations so tests verify context usage
        if "[mem: EMPTY" in label or "[mem: HAZARD" in label:
            base -= 0.45
        elif "[mem: +" in label:
            base += 0.35
        return base

    def predict_action_batch(
        self,
        packets: Sequence[dict[str, Any]],
        include_salience_q: bool = False,
    ) -> tuple[list[list[float]], list[float] | None]:
        out_probs: list[list[float]] = []
        out_sal: list[float] = []
        for pkt in packets:
            state = pkt.get("state", {})
            crit = pkt["questions"]["action"]["criteria"]
            logits = [self._score_option(state, str(v)) for v in crit.values()]
            m = max(logits)
            exps = [math.exp(z - m) for z in logits]
            s = sum(exps)
            out_probs.append([e / s for e in exps])
            if include_salience_q:
                events = state.get("events") or []
                body = str(state.get("body", ""))
                sal = 0.85 if (events or "inj " in body or "str " in body) else 0.35
                out_sal.append(sal)
        return out_probs, (out_sal if include_salience_q else None)

    def train_soft_targets(
        self,
        packets: Sequence[dict[str, Any]],
        targets: Sequence[Sequence[float]],
        weights: Sequence[float],
        lr: float = 1e-4,
        batch_size: int = 32,
        grad_clip: float = 1.0,
        brier_weight: float = 0.0,
        epochs: int = 1,
        pg_chosen_idxs: Sequence[int] | None = None,
        pg_weights: Sequence[float] | None = None,
        pg_old_probs: Sequence[float] | None = None,
        pg_clip_eps: float = 0.2,
    ) -> dict[str, float]:
        total_loss = 0.0
        n_epochs = max(1, int(epochs))
        use_pg = pg_chosen_idxs is not None and pg_weights is not None
        clip_eps = max(0.01, float(pg_clip_eps))
        for _ in range(n_epochs):
            for item_idx, (pkt, tgt, w) in enumerate(zip(packets, targets, weights)):
                crit = list(pkt["questions"]["action"]["criteria"].values())
                probs, _ = self.predict_action_batch([pkt])
                p = probs[0]
                ce = -sum(t * math.log(max(1e-7, pi)) for t, pi in zip(tgt, p))
                loss_i = ce * float(w)
                pg_eff = 0.0
                a_idx = -1
                if use_pg:
                    assert pg_chosen_idxs is not None and pg_weights is not None
                    a_idx = int(pg_chosen_idxs[item_idx])
                    pg_w = float(pg_weights[item_idx])
                    if 0 <= a_idx < len(p) and math.isfinite(pg_w) and abs(pg_w) > 1e-12:
                        old_p = max(1e-7, float(pg_old_probs[item_idx])) if pg_old_probs is not None else max(1e-7, p[a_idx])
                        ratio = min(10.0, max(1e-4, p[a_idx] / old_p))
                        clamped_r = max(1.0 - clip_eps, min(1.0 + clip_eps, ratio))
                        loss_i -= min(ratio * pg_w, clamped_r * pg_w)
                        if not ((pg_w > 0.0 and ratio > 1.0 + clip_eps) or (pg_w < 0.0 and ratio < 1.0 - clip_eps)):
                            pg_eff = ratio * pg_w
                total_loss += loss_i
                for opt_i, (label, t, pi) in enumerate(zip(crit, tgt, p)):
                    key = str(label).split("(")[0].strip()[:24]
                    grad_i = float(w) * (t - pi)
                    if pg_eff != 0.0 and 0 <= a_idx < len(p):
                        grad_i += pg_eff * ((1.0 if opt_i == a_idx else 0.0) - pi)
                    self._bias[key] = max(-2.0, min(2.0, self._bias.get(key, 0.0) + 0.05 * grad_i))
        self.step += max(1, (len(packets) * n_epochs + batch_size - 1) // batch_size)
        return {"loss": round(total_loss / max(1, len(packets) * n_epochs), 6), "steps": n_epochs, "items": len(packets) * n_epochs, "total_step": self.step}

    def save_adapter(self, out_dir: Path, meta: dict[str, Any] | None = None) -> Path:
        out_dir.mkdir(parents=True, exist_ok=True)
        (out_dir / "mock_bias.json").write_text(json.dumps({"bias": self._bias, "step": self.step, **(meta or {})}, indent=2))
        return out_dir

    def load_adapter(self, adapter_dir: Path) -> None:
        data = json.loads((adapter_dir / "mock_bias.json").read_text())
        self._bias = dict(data.get("bias", {}))
        self.step = int(data.get("step", 0))
