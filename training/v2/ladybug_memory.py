"""
Per-Chimp Neurosymbolic World Model backed by LadybugDB (ChimpBench v12).

Unified State-Based Neurosymbolic Architecture (`s_bio -> World Model -> Policy`):
  - Locked primary coupling mode: State-Gated Graph-as-Context (`mode = "context"`, `sym_lambda = 0.0`),
    with optional `amyg_weight`-gated aversive-only fusion (`amyg_gated_aversive_fusion=True`) and full
    backward compatibility for explicit `mode = "fusion", sym_lambda > 0`.
  - Zero combinatorial `PolicyRule` string buckets, zero hardcoded zero-shot threat overrides (`psi == 0`
    at 0 episodes), zero shadow ODE duplication (`BioPlasticityLayer` reads `src/sim/` directly).
  - Entity-anchored learned predictive biological outcomes `E[Delta s_bio | entity]` stored directly on
    `Place` (`ema_d_efast`, `ema_d_water`, `ema_d_stress_haz`, `dawn_hits`, `is_fig`),
    `Species` (strictly non-`Ficus` synchronous drupes, `ema_d_efast`),
    `Peer` (`ema_d_affil`, `ema_d_stress_buf`, `w_ext`, `groom_given`, `groom_recv`, `call_joins`,
    `call_hits`, `patrols_together`, `hunts_together`), and
    `Episode` (`bio_regime`, `d_efast`, `d_affil`, `source`: `'direct' | 'observational'`).
  - Dynamic working-memory gating via `(w_def, w_for, w_soc)` + `pfc_weight * w_ext` fear renewal,
    ultra-compact semantic outcome tags (`[E+19%,85%]`, `[dry 6h]`, `[sp:E+16%]`, `[ally,str-14%,rec+]`,
    `[call+75%]`, `[rival,str+24%]`, `[proxy:Name]`, `[vol]`, `[haz:viper]`), priority-ranked `graph_mem`
    (`<= 2` clauses, `<= 48` chars), and reordered `<= 256`-token budget enforcement preserving memory.
"""
from __future__ import annotations

from copy import deepcopy
from dataclasses import dataclass, field
import json
import math
from pathlib import Path
import re
from typing import Any

import ladybug as lb

from bio_memory import (
    BioPlasticityConfig,
    BioPlasticityLayer,
    ChimpBioState,
    compute_attention_weights,
)


PACKET_V2_MAX_TOKENS = 256
_TOK_SPLIT = re.compile(r'[\s,.:;{}\[\]"()]+')
_OPT_MEM_TAG_RE = re.compile(
    r"\s*\[(?:mem:|E[+-]\d|dry\s|sp:|sp\d|ally\b|rival\b|call\+|proxy:|vol\b|haz:|obs\b|\+\d+m|fed \d|allies \d|rivals \d|callers \d)[^\]]*\]$"
)
_BODY_CIRC_RE = re.compile(r",?\s*\b(?:awk|clk)\s+[^,]+")
_RATE_RE = re.compile(r"^\d+k/h ")


def _memory_clauses(value: str) -> list[str]:
    return [clause.strip() for clause in value.split(";") if clause.strip()]


def _option_memory_clauses(label: str) -> list[str]:
    match = _OPT_MEM_TAG_RE.search(label)
    return _memory_clauses(match[0].strip()[1:-1].removeprefix("mem:")) if match else []


def _clamp(v: float, lo: float, hi: float) -> float:
    return lo if v < lo else hi if v > hi else v


def _safe_float(val: Any, default: float = 0.0) -> float:
    if val is None:
        return default
    try:
        f = float(val)
        return f if math.isfinite(f) else default
    except (TypeError, ValueError):
        return default


def _is_fig_species(species: str) -> bool:
    """True for asynchronous Ficus spp., which must be excluded from Janmaat synchronous drupe phenology."""
    return species.strip().lower().startswith("ficus")


def _short_entity_name(name: str, max_len: int = 16) -> str:
    s = str(name or "").strip()
    if not s:
        return "entity"
    if "#" in s:
        prefix, ident = s.split("#", 1)
        head = prefix.strip().split()[0] if prefix.strip() else "tree"
        s = f"{head}#{ident.strip()}"
    return _trim_str(s, max_len)


def _short_species_name(species: str, max_len: int = 12) -> str:
    s = str(species or "").strip()
    if not s:
        return "sp"
    return _trim_str(s.split()[0], max_len)


def estimate_packet_tokens(packet: dict[str, Any]) -> int:
    """Conservative upper-bound token estimator matching src/kernel/packet-v2.ts estimateTokensV2()."""
    questions = packet["questions"] if "questions" in packet else {"action": packet["question"]}
    raw = json.dumps({"state": packet["state"], "questions": questions}, ensure_ascii=False, separators=(",", ":"))
    by_chars = math.ceil(len(raw) / 3.2)
    by_words = math.ceil(len([t for t in _TOK_SPLIT.split(raw) if t]) * 1.35)
    return max(by_chars, by_words)


def _trim_str(s: str, max_len: int) -> str:
    if len(s) <= max_len:
        return s
    if max_len <= 1:
        return s[: max(1, max_len)]
    return f"{s[: max_len - 1]}…"


def enforce_packet_token_budget(packet: dict[str, Any], max_tokens: int = PACKET_V2_MAX_TOKENS) -> dict[str, Any]:
    """
    Deterministically enforce <= max_tokens AFTER LadybugDB context injection without dropping options.
    Reordered per ChimpBench v12 §3.4B so metadata (`mem`, `why`, `doing`, redundant Stage-2 `act`,
    excess `near` beyond `near[0]`, verbose circadian `body` suffixes) is trimmed BEFORE touching
    highest-salience `graph_mem` or option outcome tags.
    """
    if estimate_packet_tokens(packet) <= max_tokens:
        return packet
    state = packet.get("state", {})
    action_q = packet.get("questions", {}).get("action", {})
    crit = action_q.get("criteria", {})

    def _shorten_body_circadian() -> bool:
        body = state.get("body")
        if not isinstance(body, str) or not body:
            return False
        shortened = _BODY_CIRC_RE.sub("", body)
        shortened = re.sub(r"\s*,\s*,+", ", ", shortened).strip(" ,")
        if shortened != body and shortened:
            state["body"] = shortened
            return True
        return False

    def _keep_top_graph_mem_clause() -> bool:
        gm = state.get("graph_mem")
        if not isinstance(gm, str) or not gm:
            return False
        clauses = _memory_clauses(gm)
        top = _trim_str(clauses[0], 44) if clauses else _trim_str(gm, 44)
        if top != gm:
            state["graph_mem"] = top
            return True
        return False

    def _strip_opt_mem() -> bool:
        changed = False
        for k, v in list(crit.items()):
            s = str(v)
            nv = _OPT_MEM_TAG_RE.sub("", s)
            if nv != s:
                crit[k] = nv
                changed = True
        return changed

    def _trim_crit(max_len: int) -> bool:
        for k, v in list(crit.items()):
            crit[k] = _trim_str(str(v), max_len)
        return True

    def _trim_state_fields(body_len: int, now_len: int, me_len: int) -> bool:
        changed = False
        for fld, lim in (("body", body_len), ("now", now_len), ("me", me_len)):
            if isinstance(state.get(fld), str) and len(state[fld]) > lim:
                state[fld] = _trim_str(state[fld], lim)
                changed = True
        return changed

    def _shorten_instr(short: str) -> bool:
        if isinstance(action_q.get("instructions"), str) and len(action_q["instructions"]) > len(short):
            action_q["instructions"] = short
            return True
        return False

    def _trim_target_labels(length: int) -> None:
        for k, label in crit.items():
            match = _OPT_MEM_TAG_RE.search(label)
            suffix = match[0] if match else ""
            base = label[:-len(suffix)] if suffix else label
            rate_match = _RATE_RE.match(base)
            rate = rate_match[0] if rate_match else ""
            crit[k] = rate + _trim_str(base[len(rate):], length) + suffix

    def _drop_last_memory_clause() -> bool:
        clauses = _memory_clauses(state.get("graph_mem", ""))
        if clauses:
            if len(clauses) == 1:
                del state["graph_mem"]
            else:
                state["graph_mem"] = "; ".join(clauses[:-1])
            return True
        for k, label in reversed(crit.items()):
            tags = _option_memory_clauses(label)
            if tags:
                base = _OPT_MEM_TAG_RE.sub("", label)
                prefix = "mem: " if label[len(base):].lstrip().startswith("[mem:") else ""
                crit[k] = f"{base} [{prefix}{'; '.join(tags[:-1])}]" if len(tags) > 1 else base
                return True
        return False

    body = str(state.get("body", "")).split(", ")
    if body[0].startswith("aff ") and len(body) > 1 and body[1].startswith("str "):
        for field in ("mem", "why", "doing", "act", "near", "events"):
            if estimate_packet_tokens(packet) <= max_tokens:
                return packet
            state.pop(field, None)

        target = "target" in action_q.get("instructions", "") or any(_RATE_RE.match(label) for label in crit.values())
        for step in (
            lambda: _trim_target_labels(24) if target else None,
            _shorten_body_circadian,
            lambda: _shorten_instr("Pick target." if target else "Pick activity."),
            lambda: _trim_target_labels(16) if target else None,
            lambda: state.__setitem__("me", ", ".join(str(state.get("me", "")).split(", ")[:2])),
            lambda: state.__setitem__("now", ", ".join(str(state.get("now", "")).split(", ")[:4])),
            lambda: state.__setitem__("body", ", ".join(body[:2])),
            lambda: _trim_target_labels(10) if target else None,
        ):
            if estimate_packet_tokens(packet) <= max_tokens:
                return packet
            step()

        while estimate_packet_tokens(packet) > max_tokens:
            if not _drop_last_memory_clause():
                break
        return packet

    steps = [
        # Steps 1-3: drop low-priority metadata
        lambda: state.pop("mem", None) is not None,
        lambda: state.pop("why", None) is not None,
        lambda: state.pop("doing", None) is not None,
        # Step 4: drop redundant Stage-2 `act`
        lambda: state.pop("act", None) is not None,
        # Steps 5-6: trim `near` 4 -> 2 -> 1 (preserving `near[0]` mother pin) BEFORE touching memory tags
        lambda: (
            state.__setitem__("near", state["near"][:2]) or True
            if isinstance(state.get("near"), list) and len(state["near"]) > 2
            else False
        ),
        lambda: (
            state.__setitem__("near", state["near"][:1]) or True
            if isinstance(state.get("near"), list) and len(state["near"]) > 1
            else False
        ),
        # Step 7: shorten verbose `body` circadian suffixes (`awk`, `clk`)
        _shorten_body_circadian,
        # Step 8: drop lowest-salience `graph_mem` clause (keeping highest w_def/w_for/w_soc clause <= 44 chars)
        _keep_top_graph_mem_clause,
        # Additional metadata trims before touching option memory tags
        lambda: state.pop("near", None) is not None,
        lambda: (
            state.__setitem__("events", state["events"][:1]) or True
            if isinstance(state.get("events"), list) and len(state["events"]) > 1
            else False
        ),
        # Steps 9-10 (last resort only): drop `graph_mem`, strip option memory tags, then terminal fallbacks
        lambda: state.pop("graph_mem", None) is not None,
        _strip_opt_mem,
        lambda: _trim_crit(22),
        lambda: _trim_crit(16),
        lambda: state.pop("events", None) is not None,
        lambda: _trim_crit(12),
        lambda: _shorten_instr("Pick next."),
        lambda: _trim_state_fields(48, 28, 24),
        lambda: _trim_crit(8),
        lambda: _trim_state_fields(24, 16, 14),
        lambda: _shorten_instr("Pick"),
        lambda: _trim_crit(4),
        lambda: _trim_state_fields(8, 8, 8),
        lambda: _trim_crit(2),
    ]
    for step in steps:
        if estimate_packet_tokens(packet) <= max_tokens:
            break
        step()
    return packet


_DIST_M_RE = re.compile(r"(\d+(?:\.\d+)?)\s*m\b", re.IGNORECASE)


def _perceived_hazard(bio: dict[str, Any]) -> tuple[str, str, str]:
    live_tag, spatial_tag, spatial_zone = "", "", ""
    zone = str(bio.get("zoneKey", "sec:0,0"))
    for stimulus in bio.get("stimuli") or []:
        text = str(stimulus).lower()
        match = _DIST_M_RE.search(text)
        distance = float(match[1]) if match else None
        if any(word in text for word in ("snake", "viper", "python")):
            tag = "viper"
        elif "leopard" in text or "predator" in text:
            tag = "predator"
        elif any(word in text for word in ("stranger", "playback", "chorus")):
            if any(word in text for word in ("heard", "playback", "pant-hoot", "chorus")):
                if distance is not None and distance <= 1000 and not bio.get("heardThreat"):
                    live_tag = live_tag or "stranger"
                continue
            tag = "stranger"
        else:
            continue
        live_tag = tag
        if distance is None or distance <= 350:
            spatial_tag, spatial_zone = tag, zone

    heard = bio.get("heardThreat") or {}
    heard_distance = _safe_float(heard.get("distM"), math.inf)
    caller_zone = heard.get("zoneKey")
    if heard_distance <= 1000:
        live_tag = live_tag or "stranger"
        if (
            heard_distance <= 350 and isinstance(caller_zone, str)
            and re.fullmatch(r"sec:-?\d+,-?\d+", caller_zone)
            and spatial_tag not in ("viper", "predator")
        ):
            spatial_tag, spatial_zone = "stranger", caller_zone
    if _safe_float(bio.get("strangersSeen")) > 0:
        live_tag = live_tag or "stranger"
        if not spatial_tag:
            spatial_tag, spatial_zone = "stranger", zone
    return live_tag, spatial_tag, spatial_zone


def _extract_species(opt: dict[str, Any]) -> str:
    sp = str(opt.get("species", "")).strip()
    if sp:
        return sp
    tname = str(opt.get("targetName", "")).strip()
    if "#" in tname:
        prefix = tname.split("#", 1)[0].strip()
        if prefix and prefix.lower() != "tree":
            return prefix
    return ""


def _symbolic_action_key(act_kind: str, t_kind: str, action: str = "") -> str:
    if act_kind == "eat_here":
        return "eat_fruit" if t_kind == "tree" else "eat_leaves"
    if act_kind == "escape" and action in ("flee", "alarm"):
        return action
    return act_kind


@dataclass
class LadybugMemoryConfig:
    """Hyperparameters for ChimpBench v12 entity-relational LadybugDB + lean bio-plasticity memory."""
    mode: str = "context"          # Locked primary mode: "context" | optional "off" | "fusion"
    db_path: str = ":memory:"      # ":memory:" for fast parallel rollouts, or file path for persistence
    salience_threshold: float = 0.12
    lr_pos: float = 0.22
    lr_neg: float = 0.42           # asymmetric negativity bias (empty/trauma/hazard sticks harder)
    negativity_boost: float = 1.6
    sym_lambda: float = 0.0        # 0.0 in locked primary mode="context"; >0 only in explicit mode="fusion"
    amyg_gated_aversive_fusion: bool = False  # Optional Stage 3a-Abl: aversive-only w_nogo fusion gated by amyg_weight
    place_lambda: float = 0.35
    peer_lambda: float = 0.35
    species_lambda: float = 0.25
    sme_lambda: float = 0.40
    max_psi: float = 1.2
    use_neural_salience: bool = False
    empty_revisit_hours: float = 18.0
    crop_recovery_tau_h: float = 12.0    # smooth exponential crop recovery: 0.85 * exp(-age / 12.0)
    phenology_half_life_h: float = 72.0
    hazard_decay_hours: float = 24.0
    shy_nogo_floor_ratio: float = 0.60   # non-erasing SHY floor strictly on aversive w_nogo
    shy_go_decay: float = 0.85           # clean seasonal decay on w_go foraging weights (no floor!)
    max_place_mem_in_prompt: int = 2
    max_packet_tokens: int = PACKET_V2_MAX_TOKENS
    consolidation_interval_h: float = 12.0
    bio_plasticity: bool = True
    bio_cfg: BioPlasticityConfig = field(default_factory=BioPlasticityConfig)
    # v12 defaults (resolved automatically in __post_init__ when None to preserve legacy v8/v11 fusion tests)
    skip_ficus_phenology: bool | None = None
    compact_outcome_tags: bool | None = None

    def __post_init__(self) -> None:
        if isinstance(self.bio_cfg, dict):
            self.bio_cfg = BioPlasticityConfig(**self.bio_cfg)
        v12_default = (self.mode != "fusion") or bool(self.amyg_gated_aversive_fusion)
        if self.skip_ficus_phenology is None:
            self.skip_ficus_phenology = v12_default
        if self.compact_outcome_tags is None:
            self.compact_outcome_tags = v12_default


@dataclass
class _PlaceCache:
    key: str
    chimp_id: int
    entity_id: int
    kind: str
    name: str
    species: str = ""
    is_fig: bool = False
    x: float = 0.0
    z: float = 0.0
    visits: int = 0
    empty_hits: int = 0
    meal_hits: int = 0
    dawn_hits: int = 0
    reliability: float = 0.5
    w_go: float = 0.0
    w_nogo: float = 0.0
    w_peak_nogo: float = 0.0
    w_ext: float = 0.0
    avg_d_drive: float = 0.0
    ema_d_efast: float = 0.0
    ema_d_water: float = 0.0
    ema_d_stress_haz: float = 0.0
    last_h: float = -1e9
    last_empty_h: float = -1e9
    hazard_score: float = 0.0
    hazard_tag: str = ""
    hazard_h: float = -1e9


@dataclass
class _SpeciesCache:
    key: str
    chimp_id: int
    species: str
    fruit_hits: int = 0
    empty_hits: int = 0
    phenology_score: float = 0.5
    ema_d_efast: float = 0.0
    last_h: float = -1e9


@dataclass
class _PeerCache:
    key: str
    chimp_id: int
    peer_id: int
    name: str
    relation: str = "community"
    interactions: int = 0
    groom_pos: int = 0
    groom_given: int = 0
    groom_recv: int = 0
    call_joins: int = 0
    call_hits: int = 0
    patrols_together: int = 0
    hunts_together: int = 0
    conflict_wins: int = 0
    conflict_losses: int = 0
    trust: float = 0.0
    threat: float = 0.0
    w_nogo: float = 0.0
    w_peak_nogo: float = 0.0
    w_ext: float = 0.0
    rank_order: int = 0
    is_alpha: bool = False
    avg_d_drive: float = 0.0
    ema_d_affil: float = 0.0
    ema_d_stress_buf: float = 0.0
    last_h: float = -1e9


@dataclass
class _RelLinkCache:
    chimp_id: int
    src_peer_id: int
    dst_peer_id: int
    rel_type: str   # "GROOMED" | "SUPPORTED" | "CHARGED" | "OUTRANKS"
    weight: float = 1.0
    count: int = 1
    last_h: float = 0.0


@dataclass
class _LastChoice:
    time_h: float
    phase: str
    zone_key: str
    option: dict[str, Any]
    neural_salience: float | None = None


class LadybugWorldModel:
    """
    Embedded LadybugDB neurosymbolic world model storing individual entity-relational graphs
    for every chimp in a simulation world (keyed by chimp_id).
    """

    def __init__(self, cfg: LadybugMemoryConfig | None = None) -> None:
        self.cfg = cfg or LadybugMemoryConfig()
        db_target = self.cfg.db_path
        if db_target != ":memory:":
            Path(db_target).parent.mkdir(parents=True, exist_ok=True)
        self._is_persistent = db_target != ":memory:"
        self.db = lb.Database(db_target, buffer_pool_size=512 * 1024 * 1024, max_db_size=4 * 1024 * 1024 * 1024)
        self.conn = lb.Connection(self.db)
        self._writes_since_ckpt = 0
        self._init_schema()

        # Synchronized write-through entity/relational lookup mirrors
        self._places: dict[str, _PlaceCache] = {}
        self._places_by_chimp: dict[int, set[str]] = {}
        self._species: dict[str, _SpeciesCache] = {}
        self._species_by_chimp: dict[int, set[str]] = {}
        self._belongs_to_written: set[tuple[str, str]] = set()
        self._peers: dict[str, _PeerCache] = {}
        self._peers_by_chimp: dict[int, set[str]] = {}
        # Observed third-party relational links: (chimp_id, rel_type, src_peer_id, dst_peer_id) -> _RelLinkCache
        self._rel_links: dict[tuple[int, str, int, int], _RelLinkCache] = {}
        self._rel_links_by_chimp: dict[int, list[_RelLinkCache]] = {}
        self._last_choice: dict[int, _LastChoice] = {}
        self._last_outcome_h: dict[int, float] = {}
        # chimp_id -> (tree_id, tree_name, species, start_h, target_x, target_z)
        self._open_trip: dict[int, tuple[int, str, str, float, float, float]] = {}
        self._last_consolidated_h: dict[int, float] = {}
        self._last_obs_forage_h: dict[tuple[int, int], float] = {}
        self._last_groom_recv_h: dict[tuple[int, int], float] = {}
        self._last_trace: dict[int, dict[str, Any]] = {}
        self._episode_seq = 0

        # Lean 5-field bio-plasticity layer reading src/sim/ BodyPercept directly (zero duplicate ODEs)
        bio_cfg = BioPlasticityConfig(
            enabled=self.cfg.bio_plasticity and self.cfg.bio_cfg.enabled,
            allostatic_build_tau_h=self.cfg.bio_cfg.allostatic_build_tau_h,
            allostatic_recover_tau_h=self.cfg.bio_cfg.allostatic_recover_tau_h,
            rpe_ema_alpha=self.cfg.bio_cfg.rpe_ema_alpha,
            d_efast_weight=self.cfg.bio_cfg.d_efast_weight,
            kappa_threat=self.cfg.bio_cfg.kappa_threat,
            ecb_safe_gain=self.cfg.bio_cfg.ecb_safe_gain,
            ecb_decay_tau_h=self.cfg.bio_cfg.ecb_decay_tau_h,
        )
        self.bio_layer = BioPlasticityLayer(bio_cfg)

        # Telemetry counters
        self.episodes_written = 0
        self.episodes_direct = 0
        self.episodes_observational = 0
        self.eat_fruit_episodes = 0
        self.consolidations = 0
        self.context_injections = 0
        self.memory_attempted = 0
        self.memory_survived = 0
        self.fusion_calls = 0
        self.sme_matches = 0
        self.rel_links_observed = 0
        self.psi_abs_sum = 0.0
        self.psi_count = 0
        self.bio_regime_counts: dict[str, int] = {
            "calm_forage": 0,
            "energy_deficit": 0,
            "social_need": 0,
            "acute_threat": 0,
        }
        self.attention_channel_counts: dict[str, int] = {
            "defensive": 0,
            "foraging": 0,
            "social": 0,
        }

        if db_target != ":memory:":
            self._hydrate_from_db()

    def _init_schema(self) -> None:
        stmts = [
            """CREATE NODE TABLE IF NOT EXISTS Place(
                key STRING PRIMARY KEY,
                chimp_id INT64,
                entity_id INT64,
                kind STRING,
                name STRING,
                species STRING,
                is_fig BOOLEAN DEFAULT false,
                x DOUBLE,
                z DOUBLE,
                visits INT64,
                empty_hits INT64,
                meal_hits INT64,
                dawn_hits INT64 DEFAULT 0,
                reliability DOUBLE,
                w_go DOUBLE,
                w_nogo DOUBLE,
                w_peak_nogo DOUBLE,
                w_ext DOUBLE,
                avg_d_drive DOUBLE,
                ema_d_efast DOUBLE DEFAULT 0.0,
                ema_d_water DOUBLE DEFAULT 0.0,
                ema_d_stress_haz DOUBLE DEFAULT 0.0,
                last_h DOUBLE,
                last_empty_h DOUBLE,
                hazard_score DOUBLE,
                hazard_tag STRING,
                hazard_h DOUBLE
            );""",
            """CREATE NODE TABLE IF NOT EXISTS Species(
                key STRING PRIMARY KEY,
                chimp_id INT64,
                species STRING,
                fruit_hits INT64,
                empty_hits INT64,
                phenology_score DOUBLE,
                ema_d_efast DOUBLE DEFAULT 0.0,
                last_h DOUBLE
            );""",
            """CREATE NODE TABLE IF NOT EXISTS Peer(
                key STRING PRIMARY KEY,
                chimp_id INT64,
                peer_id INT64,
                name STRING,
                relation STRING,
                interactions INT64,
                groom_pos INT64,
                groom_given INT64 DEFAULT 0,
                groom_recv INT64 DEFAULT 0,
                call_joins INT64 DEFAULT 0,
                call_hits INT64 DEFAULT 0,
                patrols_together INT64 DEFAULT 0,
                hunts_together INT64 DEFAULT 0,
                conflict_wins INT64,
                conflict_losses INT64,
                trust DOUBLE,
                threat DOUBLE,
                w_nogo DOUBLE,
                w_peak_nogo DOUBLE,
                w_ext DOUBLE DEFAULT 0.0,
                rank_order INT64,
                is_alpha BOOLEAN,
                avg_d_drive DOUBLE,
                ema_d_affil DOUBLE DEFAULT 0.0,
                ema_d_stress_buf DOUBLE DEFAULT 0.0,
                last_h DOUBLE
            );""",
            """CREATE NODE TABLE IF NOT EXISTS Episode(
                id STRING PRIMARY KEY,
                chimp_id INT64,
                time_h DOUBLE,
                phase STRING,
                bio_regime STRING DEFAULT 'calm_forage',
                action_kind STRING,
                target_key STRING,
                d_drive DOUBLE,
                d_energy DOUBLE,
                d_efast DOUBLE DEFAULT 0.0,
                d_affil DOUBLE DEFAULT 0.0,
                d_water DOUBLE,
                d_injury DOUBLE,
                d_stress DOUBLE,
                d_vigilance DOUBLE,
                d_dominance DOUBLE,
                da_phasic DOUBLE,
                delta_aversive DOUBLE,
                allostatic_load DOUBLE,
                valence DOUBLE,
                salience DOUBLE,
                neural_salience DOUBLE,
                source STRING DEFAULT 'direct',
                consolidated BOOLEAN
            );""",
            "CREATE REL TABLE IF NOT EXISTS BELONGS_TO(FROM Place TO Species);",
            "CREATE REL TABLE IF NOT EXISTS REL_LINK(FROM Peer TO Peer, chimp_id INT64, rel_type STRING, weight DOUBLE, count INT64, last_h DOUBLE);",
            "CREATE REL TABLE IF NOT EXISTS EP_PLACE(FROM Episode TO Place, valence DOUBLE);",
            "CREATE REL TABLE IF NOT EXISTS EP_PEER(FROM Episode TO Peer, valence DOUBLE);",
            # Additive v12 schema upgrades for persisted legacy v11 .lbdb databases (§3.3)
            "ALTER TABLE Place ADD IF NOT EXISTS is_fig BOOLEAN DEFAULT false;",
            "ALTER TABLE Place ADD IF NOT EXISTS dawn_hits INT64 DEFAULT 0;",
            "ALTER TABLE Place ADD IF NOT EXISTS ema_d_efast DOUBLE DEFAULT 0.0;",
            "ALTER TABLE Place ADD IF NOT EXISTS ema_d_water DOUBLE DEFAULT 0.0;",
            "ALTER TABLE Place ADD IF NOT EXISTS ema_d_stress_haz DOUBLE DEFAULT 0.0;",
            "ALTER TABLE Species ADD IF NOT EXISTS ema_d_efast DOUBLE DEFAULT 0.0;",
            "ALTER TABLE Peer ADD IF NOT EXISTS ema_d_affil DOUBLE DEFAULT 0.0;",
            "ALTER TABLE Peer ADD IF NOT EXISTS ema_d_stress_buf DOUBLE DEFAULT 0.0;",
            "ALTER TABLE Peer ADD IF NOT EXISTS w_ext DOUBLE DEFAULT 0.0;",
            "ALTER TABLE Peer ADD IF NOT EXISTS groom_given INT64 DEFAULT 0;",
            "ALTER TABLE Peer ADD IF NOT EXISTS groom_recv INT64 DEFAULT 0;",
            "ALTER TABLE Peer ADD IF NOT EXISTS call_joins INT64 DEFAULT 0;",
            "ALTER TABLE Peer ADD IF NOT EXISTS call_hits INT64 DEFAULT 0;",
            "ALTER TABLE Peer ADD IF NOT EXISTS patrols_together INT64 DEFAULT 0;",
            "ALTER TABLE Peer ADD IF NOT EXISTS hunts_together INT64 DEFAULT 0;",
            "ALTER TABLE Episode ADD IF NOT EXISTS bio_regime STRING DEFAULT 'calm_forage';",
            "ALTER TABLE Episode ADD IF NOT EXISTS d_efast DOUBLE DEFAULT 0.0;",
            "ALTER TABLE Episode ADD IF NOT EXISTS d_affil DOUBLE DEFAULT 0.0;",
            "ALTER TABLE Episode ADD IF NOT EXISTS source STRING DEFAULT 'direct';",
        ]
        for s in stmts:
            self._exec(s)

    def _exec(self, query: str, params: dict[str, Any] | None = None) -> None:
        res = self.conn.execute(query, params) if params is not None else self.conn.execute(query)
        res.close()
        self._writes_since_ckpt += 1

    def _maybe_checkpoint(self, force: bool = False) -> None:
        if not self._is_persistent:
            return
        if force or self._writes_since_ckpt >= 2000:
            res = self.conn.execute("CHECKPOINT;")
            res.close()
            self._writes_since_ckpt = 0

    def _hydrate_from_db(self) -> None:
        res = self.conn.execute(
            "MATCH (p:Place) RETURN p.key, p.chimp_id, p.entity_id, p.kind, p.name, p.species, p.is_fig, "
            "p.x, p.z, p.visits, p.empty_hits, p.meal_hits, p.dawn_hits, p.reliability, p.w_go, p.w_nogo, "
            "p.w_peak_nogo, p.w_ext, p.avg_d_drive, p.ema_d_efast, p.ema_d_water, p.ema_d_stress_haz, "
            "p.last_h, p.last_empty_h, p.hazard_score, p.hazard_tag, p.hazard_h"
        )
        while res.has_next():
            r = res.get_next()
            sp = str(r[5] or "")
            pc = _PlaceCache(
                key=r[0], chimp_id=int(r[1]), entity_id=int(r[2]), kind=r[3], name=r[4], species=sp,
                is_fig=bool(r[6]) if r[6] is not None else _is_fig_species(sp),
                x=_safe_float(r[7]), z=_safe_float(r[8]), visits=int(r[9] or 0), empty_hits=int(r[10] or 0),
                meal_hits=int(r[11] or 0), dawn_hits=int(r[12] or 0),
                reliability=_safe_float(r[13], 0.5), w_go=_safe_float(r[14]), w_nogo=_safe_float(r[15]),
                w_peak_nogo=_safe_float(r[16]), w_ext=_safe_float(r[17]), avg_d_drive=_safe_float(r[18]),
                ema_d_efast=_safe_float(r[19]), ema_d_water=_safe_float(r[20]), ema_d_stress_haz=_safe_float(r[21]),
                last_h=_safe_float(r[22], -1e9), last_empty_h=_safe_float(r[23], -1e9),
                hazard_score=_safe_float(r[24]), hazard_tag=str(r[25] or ""), hazard_h=_safe_float(r[26], -1e9),
            )
            self._places[pc.key] = pc
            self._places_by_chimp.setdefault(pc.chimp_id, set()).add(pc.key)
        res.close()

        res = self.conn.execute(
            "MATCH (s:Species) RETURN s.key, s.chimp_id, s.species, s.fruit_hits, s.empty_hits, "
            "s.phenology_score, s.ema_d_efast, s.last_h"
        )
        while res.has_next():
            r = res.get_next()
            sc = _SpeciesCache(
                key=r[0], chimp_id=int(r[1]), species=str(r[2]), fruit_hits=int(r[3] or 0),
                empty_hits=int(r[4] or 0), phenology_score=_safe_float(r[5], 0.5),
                ema_d_efast=_safe_float(r[6]), last_h=_safe_float(r[7], -1e9),
            )
            self._species[sc.key] = sc
            self._species_by_chimp.setdefault(sc.chimp_id, set()).add(sc.key)
        res.close()

        res = self.conn.execute(
            "MATCH (p:Peer) RETURN p.key, p.chimp_id, p.peer_id, p.name, p.relation, "
            "p.interactions, p.groom_pos, p.groom_given, p.groom_recv, p.call_joins, p.call_hits, "
            "p.patrols_together, p.hunts_together, p.conflict_wins, p.conflict_losses, p.trust, "
            "p.threat, p.w_nogo, p.w_peak_nogo, p.w_ext, p.rank_order, p.is_alpha, "
            "p.avg_d_drive, p.ema_d_affil, p.ema_d_stress_buf, p.last_h"
        )
        while res.has_next():
            r = res.get_next()
            pr = _PeerCache(
                key=r[0], chimp_id=int(r[1]), peer_id=int(r[2]), name=r[3], relation=r[4],
                interactions=int(r[5] or 0), groom_pos=int(r[6] or 0),
                groom_given=int(r[7] or 0), groom_recv=int(r[8] or 0),
                call_joins=int(r[9] or 0), call_hits=int(r[10] or 0),
                patrols_together=int(r[11] or 0), hunts_together=int(r[12] or 0),
                conflict_wins=int(r[13] or 0), conflict_losses=int(r[14] or 0),
                trust=_safe_float(r[15]), threat=_safe_float(r[16]),
                w_nogo=_safe_float(r[17]), w_peak_nogo=_safe_float(r[18]), w_ext=_safe_float(r[19]),
                rank_order=int(r[20] or 0), is_alpha=bool(r[21]),
                avg_d_drive=_safe_float(r[22]), ema_d_affil=_safe_float(r[23]),
                ema_d_stress_buf=_safe_float(r[24]), last_h=_safe_float(r[25], -1e9),
            )
            self._peers[pr.key] = pr
            self._peers_by_chimp.setdefault(pr.chimp_id, set()).add(pr.key)
        res.close()

        res = self.conn.execute(
            "MATCH (p:Place)-[:BELONGS_TO]->(s:Species) RETURN p.key, s.key"
        )
        while res.has_next():
            r = res.get_next()
            self._belongs_to_written.add((str(r[0]), str(r[1])))
        res.close()

        res = self.conn.execute(
            "MATCH (a:Peer)-[e:REL_LINK]->(b:Peer) RETURN e.chimp_id, a.peer_id, b.peer_id, e.rel_type, e.weight, e.count, e.last_h"
        )
        while res.has_next():
            r = res.get_next()
            lk = _RelLinkCache(
                chimp_id=int(r[0]), src_peer_id=int(r[1]), dst_peer_id=int(r[2]),
                rel_type=str(r[3]), weight=_safe_float(r[4], 1.0), count=int(r[5] or 1), last_h=_safe_float(r[6]),
            )
            self._rel_links[(lk.chimp_id, lk.rel_type, lk.src_peer_id, lk.dst_peer_id)] = lk
            self._rel_links_by_chimp.setdefault(lk.chimp_id, []).append(lk)
        res.close()

        res = self.conn.execute(
            "MATCH (e:Episode) RETURN e.id, e.action_kind, e.source"
        )
        max_seq = 0
        ep_count = 0
        direct_eps = 0
        obs_eps = 0
        fruit_eps = 0
        while res.has_next():
            r = res.get_next()
            ep_count += 1
            src = str(r[2] or "direct")
            if src == "observational":
                obs_eps += 1
            else:
                direct_eps += 1
            if str(r[1]) == "eat_fruit":
                fruit_eps += 1
            parts = str(r[0]).rsplit(":", 1)
            if len(parts) == 2 and parts[1].isdigit():
                max_seq = max(max_seq, int(parts[1]))
        res.close()
        self._episode_seq = max(max_seq, ep_count)
        self.episodes_written = ep_count
        self.episodes_direct = direct_eps
        self.episodes_observational = obs_eps
        self.eat_fruit_episodes = fruit_eps

    # ------------------------------------------------------------------ Ladybug Persistence Helpers

    def _upsert_place(self, p: _PlaceCache) -> None:
        if p.species:
            p.is_fig = _is_fig_species(p.species)
        self._exec(
            """MERGE (n:Place {key: $key})
               SET n.chimp_id = $chimp_id, n.entity_id = $entity_id, n.kind = $kind,
                   n.name = $name, n.species = $species, n.is_fig = $is_fig, n.x = $x, n.z = $z,
                   n.visits = $visits, n.empty_hits = $empty_hits, n.meal_hits = $meal_hits,
                   n.dawn_hits = $dawn_hits, n.reliability = $reliability, n.w_go = $w_go,
                   n.w_nogo = $w_nogo, n.w_peak_nogo = $w_peak_nogo, n.w_ext = $w_ext,
                   n.avg_d_drive = $avg_d_drive, n.ema_d_efast = $ema_d_efast,
                   n.ema_d_water = $ema_d_water, n.ema_d_stress_haz = $ema_d_stress_haz,
                   n.last_h = $last_h, n.last_empty_h = $last_empty_h,
                   n.hazard_score = $hazard_score, n.hazard_tag = $hazard_tag,
                   n.hazard_h = $hazard_h""",
            {
                "key": p.key, "chimp_id": p.chimp_id, "entity_id": p.entity_id,
                "kind": p.kind, "name": p.name, "species": p.species, "is_fig": p.is_fig,
                "x": p.x, "z": p.z, "visits": p.visits, "empty_hits": p.empty_hits,
                "meal_hits": p.meal_hits, "dawn_hits": p.dawn_hits,
                "reliability": p.reliability, "w_go": p.w_go, "w_nogo": p.w_nogo,
                "w_peak_nogo": p.w_peak_nogo, "w_ext": p.w_ext, "avg_d_drive": p.avg_d_drive,
                "ema_d_efast": p.ema_d_efast, "ema_d_water": p.ema_d_water,
                "ema_d_stress_haz": p.ema_d_stress_haz,
                "last_h": p.last_h, "last_empty_h": p.last_empty_h,
                "hazard_score": p.hazard_score, "hazard_tag": p.hazard_tag,
                "hazard_h": p.hazard_h,
            },
        )
        self._places[p.key] = p
        self._places_by_chimp.setdefault(p.chimp_id, set()).add(p.key)

    def _upsert_species(self, sc: _SpeciesCache, place_key: str | None = None) -> None:
        self._exec(
            """MERGE (s:Species {key: $key})
               SET s.chimp_id = $chimp_id, s.species = $species,
                   s.fruit_hits = $fruit_hits, s.empty_hits = $empty_hits,
                   s.phenology_score = $phenology_score, s.ema_d_efast = $ema_d_efast,
                   s.last_h = $last_h""",
            {
                "key": sc.key, "chimp_id": sc.chimp_id, "species": sc.species,
                "fruit_hits": sc.fruit_hits, "empty_hits": sc.empty_hits,
                "phenology_score": sc.phenology_score, "ema_d_efast": sc.ema_d_efast,
                "last_h": sc.last_h,
            },
        )
        self._species[sc.key] = sc
        self._species_by_chimp.setdefault(sc.chimp_id, set()).add(sc.key)
        if place_key is not None and (place_key, sc.key) not in self._belongs_to_written:
            self._exec(
                "MATCH (p:Place {key: $pkey}), (s:Species {key: $skey}) CREATE (p)-[:BELONGS_TO]->(s);",
                {"pkey": place_key, "skey": sc.key},
            )
            self._belongs_to_written.add((place_key, sc.key))

    def _upsert_peer(self, pr: _PeerCache) -> None:
        self._exec(
            """MERGE (n:Peer {key: $key})
               SET n.chimp_id = $chimp_id, n.peer_id = $peer_id, n.name = $name,
                   n.relation = $relation, n.interactions = $interactions,
                   n.groom_pos = $groom_pos, n.groom_given = $groom_given,
                   n.groom_recv = $groom_recv, n.call_joins = $call_joins,
                   n.call_hits = $call_hits, n.patrols_together = $patrols_together,
                   n.hunts_together = $hunts_together, n.conflict_wins = $conflict_wins,
                   n.conflict_losses = $conflict_losses, n.trust = $trust,
                   n.threat = $threat, n.w_nogo = $w_nogo, n.w_peak_nogo = $w_peak_nogo,
                   n.w_ext = $w_ext, n.rank_order = $rank_order, n.is_alpha = $is_alpha,
                   n.avg_d_drive = $avg_d_drive, n.ema_d_affil = $ema_d_affil,
                   n.ema_d_stress_buf = $ema_d_stress_buf, n.last_h = $last_h""",
            {
                "key": pr.key, "chimp_id": pr.chimp_id, "peer_id": pr.peer_id,
                "name": pr.name, "relation": pr.relation, "interactions": pr.interactions,
                "groom_pos": pr.groom_pos, "groom_given": pr.groom_given,
                "groom_recv": pr.groom_recv, "call_joins": pr.call_joins,
                "call_hits": pr.call_hits, "patrols_together": pr.patrols_together,
                "hunts_together": pr.hunts_together, "conflict_wins": pr.conflict_wins,
                "conflict_losses": pr.conflict_losses, "trust": pr.trust,
                "threat": pr.threat, "w_nogo": pr.w_nogo, "w_peak_nogo": pr.w_peak_nogo,
                "w_ext": pr.w_ext, "rank_order": pr.rank_order, "is_alpha": pr.is_alpha,
                "avg_d_drive": pr.avg_d_drive, "ema_d_affil": pr.ema_d_affil,
                "ema_d_stress_buf": pr.ema_d_stress_buf, "last_h": pr.last_h,
            },
        )
        self._peers[pr.key] = pr
        self._peers_by_chimp.setdefault(pr.chimp_id, set()).add(pr.key)

    def _record_species_phenology(
        self,
        chimp_id: int,
        species: str,
        fruiting: bool,
        time_h: float,
        place_key: str | None = None,
        *,
        d_efast: float = 0.0,
        bdnf_eff: float = 1.0,
    ) -> None:
        if not species:
            return
        # Non-Ficus Janmaat synchrony guard (§3.3): asynchronous figs do NOT generalize across trees
        if self.cfg.skip_ficus_phenology and _is_fig_species(species):
            return
        skey = f"{chimp_id}:species:{species}"
        sc = self._species.get(skey) or _SpeciesCache(key=skey, chimp_id=chimp_id, species=species)
        # Apply recency decay toward neutral 0.5 before integrating new observation
        if sc.last_h > -1e8 and time_h > sc.last_h:
            decay = math.exp(-(time_h - sc.last_h) * math.log(2.0) / max(1.0, self.cfg.phenology_half_life_h))
            sc.phenology_score = 0.5 + (sc.phenology_score - 0.5) * decay
        alpha_eff = _clamp(0.25 * bdnf_eff, 0.08, 0.45)
        if fruiting:
            sc.fruit_hits += 1
            sc.phenology_score = _clamp(sc.phenology_score + 0.32 * (1.0 - sc.phenology_score), 0.0, 1.0)
            if d_efast > 0.0:
                sc.ema_d_efast = _clamp(sc.ema_d_efast + alpha_eff * (d_efast - sc.ema_d_efast), 0.0, 1.5)
        else:
            sc.empty_hits += 1
            sc.phenology_score = _clamp(sc.phenology_score * 0.65, 0.0, 1.0)
            sc.ema_d_efast = max(0.0, sc.ema_d_efast * 0.70)
        sc.last_h = time_h
        self._upsert_species(sc, place_key=place_key)

    def _effective_species_phenology(self, chimp_id: int, species: str, time_h: float) -> tuple[float, int]:
        if not species:
            return 0.5, 0
        if self.cfg.skip_ficus_phenology and _is_fig_species(species):
            return 0.5, 0
        sc = self._species.get(f"{chimp_id}:species:{species}")
        if sc is None or (sc.fruit_hits + sc.empty_hits) == 0:
            return 0.5, 0
        age_h = max(0.0, time_h - sc.last_h)
        decay = math.exp(-age_h * math.log(2.0) / max(1.0, self.cfg.phenology_half_life_h))
        eff = 0.5 + (sc.phenology_score - 0.5) * decay
        return eff, sc.fruit_hits + sc.empty_hits

    def _effective_species_efast(self, chimp_id: int, species: str, time_h: float) -> float:
        if not species or (self.cfg.skip_ficus_phenology and _is_fig_species(species)):
            return 0.0
        sc = self._species.get(f"{chimp_id}:species:{species}")
        if sc is None or sc.fruit_hits <= 0:
            return 0.0
        age_h = max(0.0, time_h - sc.last_h)
        decay = math.exp(-age_h * math.log(2.0) / max(1.0, self.cfg.phenology_half_life_h))
        return max(0.0, sc.ema_d_efast * decay)

    def ingest_third_party_events(self, chimp_id: int, time_h: float, events: list[dict[str, Any]]) -> int:
        """Ingest strictly local visible third-party interaction tuples (both in x.seen) into Peer & REL_LINK."""
        if not events:
            return 0
        added = 0
        for ev in events:
            a_id = int(ev.get("actorId", -1))
            t_id = int(ev.get("targetId", -1))
            rel_type = str(ev.get("relType", "")).upper()
            if a_id < 0 or t_id < 0 or a_id == t_id or rel_type not in ("GROOMED", "SUPPORTED", "CHARGED", "OUTRANKS"):
                continue
            a_key = f"{chimp_id}:peer:{a_id}"
            t_key = f"{chimp_id}:peer:{t_id}"
            if a_key not in self._peers:
                self._upsert_peer(_PeerCache(
                    key=a_key, chimp_id=chimp_id, peer_id=a_id,
                    name=str(ev.get("actorName", f"chimp#{a_id}")),
                    rank_order=int(ev.get("actorRank", 0)),
                    is_alpha=int(ev.get("actorRank", 0)) == 1,
                    last_h=time_h,
                ))
            elif ev.get("actorRank"):
                new_r = int(ev["actorRank"])
                if self._peers[a_key].rank_order != new_r:
                    self._peers[a_key].rank_order = new_r
                    if new_r == 1:
                        self._peers[a_key].is_alpha = True
                    self._upsert_peer(self._peers[a_key])
            if t_key not in self._peers:
                self._upsert_peer(_PeerCache(
                    key=t_key, chimp_id=chimp_id, peer_id=t_id,
                    name=str(ev.get("targetName", f"chimp#{t_id}")),
                    rank_order=int(ev.get("targetRank", 0)),
                    is_alpha=int(ev.get("targetRank", 0)) == 1,
                    last_h=time_h,
                ))
            elif ev.get("targetRank"):
                new_r = int(ev["targetRank"])
                if self._peers[t_key].rank_order != new_r:
                    self._peers[t_key].rank_order = new_r
                    if new_r == 1:
                        self._peers[t_key].is_alpha = True
                    self._upsert_peer(self._peers[t_key])

            lk_key = (chimp_id, rel_type, a_id, t_id)
            existing = self._rel_links.get(lk_key)
            if existing is None:
                lk = _RelLinkCache(
                    chimp_id=chimp_id, src_peer_id=a_id, dst_peer_id=t_id,
                    rel_type=rel_type, weight=1.0, count=1, last_h=time_h,
                )
                self._rel_links[lk_key] = lk
                self._rel_links_by_chimp.setdefault(chimp_id, []).append(lk)
                self._exec(
                    """MATCH (a:Peer {key: $akey}), (b:Peer {key: $bkey})
                       CREATE (a)-[:REL_LINK {chimp_id: $cid, rel_type: $rt, weight: $w, count: $cnt, last_h: $lh}]->(b);""",
                    {"akey": a_key, "bkey": t_key, "cid": chimp_id, "rt": rel_type, "w": 1.0, "cnt": 1, "lh": time_h},
                )
                self.rel_links_observed += 1
                added += 1
            else:
                if time_h - existing.last_h >= 0.05:
                    existing.count += 1
                    existing.weight = _clamp(existing.weight + 0.25, 0.0, 3.0)
                    existing.last_h = time_h
                    self._exec(
                        """MATCH (a:Peer {key: $akey})-[e:REL_LINK]->(b:Peer {key: $bkey})
                           WHERE e.chimp_id = $cid AND e.rel_type = $rt
                           SET e.count = $cnt, e.weight = $w, e.last_h = $lh;""",
                        {"akey": a_key, "bkey": t_key, "cid": chimp_id, "rt": rel_type, "cnt": existing.count, "w": existing.weight, "lh": existing.last_h},
                    )
                    added += 1
        return added

    # ------------------------------------------------------------------ Structure-Mapping Engine (SME)

    def sme_proxy_hazard_score(self, chimp_id: int, candidate_peer_id: int, focal_rank: int = 0) -> tuple[float, int | None]:
        """
        Role-consistent Structure-Mapping Engine (SME) schema: `coalition_proxy_hazard`.
        Matches when there exists a distinct rival peer R (!= candidate_peer_id) such that:
          1st-order predicates:
            - R is a known rival of SELF (conflict_losses > 0 or threat >= 0.45)
            - R outranks SELF (higher rank_order than focal, or alpha when focal_rank unknown)
            - R is ALLIED_WITH candidate_peer_id (observed SUPPORTED or GROOMED REL_LINK in either direction)
          2nd-order systematicity bonus when both rivalry and alliance co-occur cleanly.
        Returns (score in [0, 1], matched_rival_id or None).
        Attribute-identical neutral peers without an alliance link to a rival score < 0.70 (0.0).
        """
        best_score = 0.0
        best_rival: int | None = None
        for pk in self._peers_by_chimp.get(chimp_id, ()):
            rival = self._peers.get(pk)
            if rival is None or rival.peer_id == candidate_peer_id:
                continue
            r_id = rival.peer_id
            lost_to_r = rival.conflict_losses > 0 or rival.threat >= 0.45
            if focal_rank > 0 and rival.rank_order > 0:
                outranks_self = rival.rank_order < focal_rank
            else:
                outranks_self = rival.is_alpha or (rival.rank_order == 1) or rival.threat >= 0.55
            allied = (
                (chimp_id, "SUPPORTED", r_id, candidate_peer_id) in self._rel_links
                or (chimp_id, "SUPPORTED", candidate_peer_id, r_id) in self._rel_links
                or (chimp_id, "GROOMED", r_id, candidate_peer_id) in self._rel_links
                or (chimp_id, "GROOMED", candidate_peer_id, r_id) in self._rel_links
            )
            if not allied:
                # Without an observed alliance edge to rival R, proxy mapping fails role-consistency
                continue
            m1 = (1 if allied else 0) + (1 if lost_to_r else 0) + (1 if outranks_self else 0)
            m2 = 1 if (allied and lost_to_r and outranks_self) else 0
            score = (m1 + 2.0 * m2) / 5.0
            if score > best_score:
                best_score = score
                best_rival = r_id
        return best_score, best_rival

    def sme_volatile_challenger_score(self, chimp_id: int, candidate_peer_id: int) -> float:
        """SME schema: `volatile_alpha_challenger` — peer observed charging an alpha / top-ranked peer."""
        for lk in self._rel_links_by_chimp.get(chimp_id, ()):
            if lk.rel_type == "CHARGED" and lk.src_peer_id == candidate_peer_id:
                dst = self._peers.get(f"{chimp_id}:peer:{lk.dst_peer_id}")
                if dst is not None and (dst.is_alpha or dst.rank_order == 1):
                    return _clamp(0.75 + 0.10 * lk.count, 0.0, 1.0)
        return 0.0

    def sme_coalition_trust_score(self, chimp_id: int, candidate_peer_id: int) -> tuple[float, int]:
        """
        SME schema: `coalition_trust_partner` (§1.4, gated by w_soc).
        Matches when peer has mutual grooming / established bond AND `patrols_together + hunts_together >= 2`.
        Returns (score in [0, 1], total_coalition_bouts).
        """
        pr = self._peers.get(f"{chimp_id}:peer:{candidate_peer_id}")
        if pr is None:
            return 0.0, 0
        coal_n = int(pr.patrols_together) + int(pr.hunts_together)
        if coal_n < 2:
            return 0.0, coal_n
        mutual_groom = (pr.groom_given >= 1 and pr.groom_recv >= 1) or (pr.trust >= 0.25)
        if not mutual_groom:
            return 0.0, coal_n
        score = _clamp(0.70 + 0.08 * min(4, coal_n - 1) + 0.12 * max(0.0, pr.trust), 0.0, 1.0)
        return score, coal_n

    # ------------------------------------------------------------------ Biological Experience Encoding

    def _record_observational_forage(
        self,
        chimp_id: int,
        time_h: float,
        bio: dict[str, Any],
        bio_state: ChimpBioState,
    ) -> None:
        """
        Strictly local Lonsdorf observational foraging (`age < 8`; §3.3 #7).
        Applies gentle `0.5 * lr_pos * bdnf_eff * (1 - w_go)` to `Place.w_go` and logs an
        `Episode(source='observational')` WITHOUT incrementing personal `meal_hits`.
        """
        if _safe_float(bio.get("age", 20.0), 20.0) >= 8.0:
            return
        obs = bio.get("observedCarerTree")
        if not isinstance(obs, dict):
            return
        tid = int(_safe_float(obs.get("treeId"), -1.0))
        if tid < 0:
            return
        last_obs_h = self._last_obs_forage_h.get((chimp_id, tid), -1e9)
        if time_h - last_obs_h < 0.5:
            return
        self._last_obs_forage_h[(chimp_id, tid)] = time_h

        sp = str(obs.get("species", "")).strip()
        tname = str(obs.get("targetName", "")).strip() or (f"{sp}#{tid}" if sp else f"tree#{tid}")
        tx = _safe_float(obs.get("x"), _safe_float(bio.get("x"), 0.0))
        tz = _safe_float(obs.get("z"), _safe_float(bio.get("z"), 0.0))
        pkey = f"{chimp_id}:tree:{tid}"
        pc = self._places.get(pkey) or _PlaceCache(
            key=pkey, chimp_id=chimp_id, entity_id=tid, kind="tree",
            name=tname, species=sp, is_fig=_is_fig_species(sp), x=tx, z=tz,
        )
        if not pc.species and sp:
            pc.species = sp
            pc.is_fig = _is_fig_species(sp)
        pc.x = tx
        pc.z = tz
        # Strictly gentle observational w_go update without incrementing personal meal_hits
        pc.w_go = _clamp(pc.w_go + 0.5 * self.cfg.lr_pos * bio_state.bdnf_eff * max(0.0, 1.0 - pc.w_go), 0.0, 2.0)
        pc.last_h = max(pc.last_h, time_h)
        self._upsert_place(pc)

        self._episode_seq += 1
        ep_id = f"ep:{chimp_id}:{self._episode_seq}"
        self._exec(
            """CREATE (:Episode {
                id: $id, chimp_id: $chimp_id, time_h: $time_h, phase: $phase,
                bio_regime: $bio_regime, action_kind: $action_kind, target_key: $target_key,
                d_drive: 0.0, d_energy: 0.0, d_efast: 0.0, d_affil: 0.0, d_water: 0.0,
                d_injury: 0.0, d_stress: 0.0, d_vigilance: 0.0, d_dominance: 0.0,
                da_phasic: $da_phasic, delta_aversive: 0.0,
                allostatic_load: $allostatic_load, valence: 0.25, salience: 0.35,
                neural_salience: 0.35, source: 'observational', consolidated: false
            });""",
            {
                "id": ep_id, "chimp_id": chimp_id, "time_h": time_h,
                "phase": str(bio.get("phase", "day")), "bio_regime": bio_state.bio_regime,
                "action_kind": "obs_forage", "target_key": pkey,
                "da_phasic": bio_state.da_phasic, "allostatic_load": bio_state.allostatic_load,
            },
        )
        self._exec(
            "MATCH (e:Episode {id: $eid}), (p:Place {key: $pkey}) CREATE (e)-[:EP_PLACE {valence: 0.25}]->(p);",
            {"eid": ep_id, "pkey": pkey},
        )
        self.episodes_written += 1
        self.episodes_observational += 1

    def _record_received_grooming(self, chimp_id: int, time_h: float, bio: dict[str, Any]) -> None:
        """Track received grooming (`Peer.groom_recv`) strictly from local visible cues (rate-limited)."""
        focal_raw_id = chimp_id % 100000
        groomers: list[tuple[int, str]] = []
        names = bio.get("peerNames") or {}
        for ev in (bio.get("thirdPartyEvents") or []):
            if str(ev.get("relType", "")).upper() == "GROOMED" and int(ev.get("targetId", -1)) == focal_raw_id:
                aid = int(ev.get("actorId", -1))
                if aid >= 0:
                    groomers.append((aid, str(ev.get("actorName", f"chimp#{aid}"))))
        for pid in (bio.get("groomedByPeerIds") or []):
            if isinstance(pid, (int, float)) and int(pid) >= 0:
                groomers.append((int(pid), str(names.get(str(int(pid)), "companion"))))
        for opt in (bio.get("options") or []):
            if not isinstance(opt, dict):
                continue
            if (str(opt.get("targetKind", "")) == "chimp" and opt.get("relation") != "stranger"
                    and opt.get("groomedByH") is not None):
                gb_h = _safe_float(opt.get("groomedByH"), 999.0)
                if 0.0 <= gb_h <= 1.0:
                    pid = int(_safe_float(opt.get("targetId"), -1.0))
                    if pid >= 0:
                        groomers.append((pid, str(opt.get("targetName", f"chimp#{pid}"))))

        strangers = {opt.get("targetId") for opt in bio.get("options") or [] if opt.get("relation") == "stranger"}
        for pid, pname in groomers:
            pkey = f"{chimp_id}:peer:{pid}"
            existing = self._peers.get(pkey)
            if pid == focal_raw_id or pid in strangers or (existing is not None and existing.relation == "stranger"):
                continue
            prev_h = self._last_groom_recv_h.get((chimp_id, pid), -1e9)
            if time_h - prev_h < 2.0:
                continue
            self._last_groom_recv_h[(chimp_id, pid)] = time_h
            pr = existing or _PeerCache(
                key=pkey, chimp_id=chimp_id, peer_id=pid, name=pname, last_h=time_h,
            )
            pr.groom_recv += 1
            pr.last_h = max(pr.last_h, time_h)
            self._upsert_peer(pr)

    def observe_outcome(self, chimp_id: int, time_h: float, bio: dict[str, Any], *, stage: str | None = None) -> None:
        """
        Ingest realized biological outcomes and strictly local third-party observations into LadybugDB.
        Updates `Place`, `Species`, `Peer`, `REL_LINK`, `Episode`, and the lean 5-field `BioPlasticityLayer`.
        """
        if self.cfg.mode == "off":
            return

        # Skip same-tick Stage-2 continuations (no bioDelta): Stage-1 already updated bio_layer,
        # third-party REL_LINKs, safe_reexposure extinction, and bout outcomes on this exact tick.
        eff_stage = stage or str(bio.get("menuStage", ""))
        if eff_stage == "target" and not bio.get("bioDelta") and self._last_outcome_h.get(chimp_id) == time_h:
            return
        self._last_outcome_h[chimp_id] = time_h

        # 0. Ingest strictly local visible third-party interactions into Peer + REL_LINK
        tp_events = bio.get("thirdPartyEvents")
        if tp_events:
            self.ingest_third_party_events(chimp_id, time_h, tp_events)
        self._record_received_grooming(chimp_id, time_h, bio)

        live_htag, htag, hazard_zone = _perceived_hazard(bio)
        zone_key = str(bio.get("zoneKey", "sec:0,0"))
        z_key = f"{chimp_id}:zone:{zone_key}"
        zp_existing = self._places.get(z_key)

        # 1. Check overnight sleep-consolidation BEFORE bio_layer.update() so:
        #    (a) prior-day episodes consolidate on wake without wiping the waking bout's da_phasic/delta_aversive,
        #    (b) allostatic_load is NOT double-recovered (bio_layer.update() integrates this bout's exact sleepH once),
        #    (c) sleepH == 0.0 is preserved faithfully (never defaulted to 8.0h, and 0h sleep skips SHY consolidation).
        last = self._last_choice.get(chimp_id)
        if last is not None:
            last_cons = self._last_consolidated_h.get(chimp_id, -1e9)
            woke_from_night = last.phase == "night" and str(bio.get("phase", "day")) in ("dawn", "day")
            if (woke_from_night or (time_h - last_cons >= self.cfg.consolidation_interval_h and last.option.get("kind") == "nest")) and (time_h - last_cons >= 4.0):
                bout = bio.get("boutIntegral")
                if isinstance(bout, dict) and "sleepH" in bout:
                    sleep_h = max(0.0, _safe_float(bout.get("sleepH"), 0.0))
                elif str(bio.get("endedAction", "")) == "nest" or last.option.get("kind") == "nest":
                    dt_fb = _safe_float((bio.get("bioDelta") or {}).get("dtH"), 8.0)
                    sleep_h = max(0.0, min(dt_fb, 8.0)) if dt_fb > 0.0 else 8.0
                else:
                    sleep_h = 0.0
                if sleep_h >= 0.25:
                    self.consolidate_sleep(
                        chimp_id, time_h,
                        sleep_h=sleep_h,
                        stage=str(bio.get("stage", "adult")),
                        affiliation=_safe_float(bio.get("affiliation"), 0.3),
                        recover_bio=False,
                    )

        # Safe re-exposure occurs when revisiting a previously hazardous zone with no live threat
        safe_reexposure = bool(
            not live_htag
            and zp_existing is not None
            and zp_existing.w_nogo > 0.15
            and (time_h - zp_existing.hazard_h) > 0.5
        )
        bio_state: ChimpBioState = self.bio_layer.update(
            chimp_id, time_h, bio,
            live_threat_active=bool(live_htag),
            safe_reexposure=safe_reexposure,
        )

        # Strictly local Lonsdorf observational foraging (age < 8; runs even before first personal choice)
        self._record_observational_forage(chimp_id, time_h, bio, bio_state)

        hazard_key = None
        if htag:
            hazard_key = f"{chimp_id}:zone:{hazard_zone}"
            if hazard_zone == zone_key:
                zx, zz = _safe_float(bio.get("x")), _safe_float(bio.get("z"))
            else:
                zx, zz = (int(v) * 200 + 100 for v in hazard_zone.removeprefix("sec:").split(","))
            zp = self._places.get(hazard_key) or _PlaceCache(
                key=hazard_key, chimp_id=chimp_id, entity_id=0, kind="zone",
                name=hazard_zone, x=zx, z=zz,
            )
            if zp.hazard_h != time_h or zp.hazard_tag != htag:
                zp.visits += 1
                zp.last_h = time_h
                zp.hazard_score = _clamp(max(zp.hazard_score, 0.65) + 0.25 * max(0.2, bio_state.delta_aversive), 0.0, 1.0)
                zp.hazard_tag = htag
                zp.hazard_h = time_h
                zp.w_nogo = _clamp(zp.w_nogo + self.cfg.lr_neg * bio_state.d2_nogo_gain * max(0.35, bio_state.delta_aversive), 0.0, 2.0)
                zp.w_peak_nogo = max(zp.w_peak_nogo, zp.w_nogo)
                zp.w_ext = max(0.0, zp.w_ext * 0.5)
                d_stress = _safe_float((bio.get("bioDelta") or {}).get("dStress"))
                stress_spike = max(0.0, -d_stress, 0.35 * bio_state.delta_aversive)
                alpha_eff = _clamp(0.25 * bio_state.bdnf_eff, 0.08, 0.45)
                zp.ema_d_stress_haz = _clamp(zp.ema_d_stress_haz + alpha_eff * (stress_spike - zp.ema_d_stress_haz), 0.0, 1.5)
                self._upsert_place(zp)

        # If safe re-exposure, advance endocannabinoid extinction trace `w_ext` without erasing `w_nogo`!
        if safe_reexposure and zp_existing is not None:
            zp_existing.w_ext = _clamp(zp_existing.w_ext + 0.20 * bio_state.endocannabinoid_ext, 0.0, zp_existing.w_nogo)
            zp_existing.last_h = time_h
            self._upsert_place(zp_existing)

        if last is None:
            return
        delta = bio.get("bioDelta")
        if not delta:
            return

        d_drive = _safe_float(delta.get("dDrive"), 0.0)
        d_energy = _safe_float(delta.get("dEnergy"), 0.0)
        d_e_fast = _safe_float(delta.get("dEFast"), 0.0)
        d_affil = _safe_float(delta.get("dAffil"), 0.0)
        d_water = _safe_float(delta.get("dWater"), 0.0)
        d_sleep = _safe_float(delta.get("dSleep"), 0.0)
        d_injury = _safe_float(delta.get("dInjury"), 0.0)
        d_stress = _safe_float(delta.get("dStress"), 0.0)
        d_vig = _safe_float(delta.get("dVigilance"), 0.0)
        d_dom = _safe_float(delta.get("dDominance"), 0.0)

        alpha_eff = _clamp(0.25 * bio_state.bdnf_eff, 0.08, 0.45)
        eff_efast_gain = d_e_fast if abs(d_e_fast) > 1e-6 else max(0.0, d_energy)

        opt = last.option
        act_kind = str(opt.get("kind", "other"))
        act_name = str(opt.get("action", ""))
        t_kind = str(opt.get("targetKind", "self"))
        sym_act = _symbolic_action_key(act_kind, t_kind, act_name)
        t_id = int(_safe_float(opt.get("targetId"), -1.0))
        t_name = str(opt.get("targetName", ""))
        t_species = _extract_species(opt)
        bio_x = _safe_float(bio.get("x"), 0.0)
        bio_z = _safe_float(bio.get("z"), 0.0)
        opt_x = _safe_float(opt.get("targetX"), bio_x)
        opt_z = _safe_float(opt.get("targetZ"), bio_z)
        ended = str(bio.get("ended") or "")
        ended_action = str(bio.get("endedAction") or "")
        is_dawn_meal = last.phase == "dawn" or _safe_float(bio.get("hour", 12.0), 12.0) < 7.5

        got_injured = d_injury < -0.02
        conflict = bio.get("lastConflict")
        conflict_lost = bool(conflict and conflict.get("won") is False)
        conflict_won = bool(conflict and conflict.get("won") is True)

        # v12 Fix #1: `dEFast > 0.02` meal closure fix (prevents healthy-chimp L.res >= 0 fruit meals
        # from being misclassified as empty_crown!).
        trip_auto_foraged = (
            t_kind == "tree"
            and act_kind == "go_to_food"
            and not got_injured
            and ended not in ("crop-finished", "not-possible", "lost")
            and (ended == "full" or ended_action == "forage" or d_energy > 0.01 or d_e_fast > 0.02)
        )
        # Only defer scoring when the trip genuinely just arrived without having eaten yet
        trip_arrived_pending = (
            t_kind == "tree"
            and act_kind == "go_to_food"
            and not trip_auto_foraged
            and ended == "arrived"
            and not got_injured
        )
        if trip_arrived_pending and t_id >= 0:
            self._open_trip[chimp_id] = (t_id, t_name or f"tree#{t_id}", t_species, last.time_h, opt_x, opt_z)

        # Resolve any open fruit trip ONLY when a matching tree `eat_here` bout finishes (strictly t_kind == "tree" and t_id == tr_id!)
        trip_credited_tree: int | None = None
        open_trip = self._open_trip.get(chimp_id)
        if open_trip is not None and not trip_arrived_pending:
            tr_id, tr_name, tr_species, tr_h, tr_x, tr_z = open_trip
            if time_h - tr_h <= 2.5 and act_kind == "eat_here" and t_kind == "tree" and t_id == tr_id:
                del self._open_trip[chimp_id]
                trip_credited_tree = tr_id
                trip_pk = f"{chimp_id}:tree:{tr_id}"
                tpc = self._places.get(trip_pk) or _PlaceCache(
                    key=trip_pk, chimp_id=chimp_id, entity_id=tr_id, kind="tree",
                    name=tr_name, species=tr_species or t_species, x=tr_x, z=tr_z,
                )
                if not tpc.species and (tr_species or t_species):
                    tpc.species = tr_species or t_species
                tpc.is_fig = _is_fig_species(tpc.species)
                tpc.visits += 1
                tpc.last_h = time_h
                tpc.ema_d_water = tpc.ema_d_water + alpha_eff * (d_water - tpc.ema_d_water)
                if d_energy > 0.01 or d_e_fast > 0.02 or d_water > 0.008 or ended == "full":
                    tpc.meal_hits += 1
                    if is_dawn_meal:
                        tpc.dawn_hits += 1
                    tpc.reliability = _clamp(tpc.reliability + 0.35 * (1.0 - tpc.reliability), 0.0, 1.0)
                    tpc.w_go = _clamp(tpc.w_go + self.cfg.lr_pos * bio_state.d1_go_gain * (1.0 + 0.3 * bio_state.g_hipp), 0.0, 2.0)
                    if eff_efast_gain > 0.0:
                        tpc.ema_d_efast = _clamp(tpc.ema_d_efast + alpha_eff * (eff_efast_gain - tpc.ema_d_efast), 0.0, 1.5)
                    self._upsert_place(tpc)
                    self._record_species_phenology(
                        chimp_id, tpc.species, True, time_h, place_key=trip_pk,
                        d_efast=eff_efast_gain, bdnf_eff=bio_state.bdnf_eff,
                    )
                else:
                    tpc.empty_hits += 1
                    tpc.last_empty_h = time_h
                    tpc.reliability = _clamp(tpc.reliability * 0.50, 0.0, 1.0)
                    tpc.w_go = _clamp(tpc.w_go * 0.45, 0.0, 2.0)
                    tpc.ema_d_efast = max(0.0, tpc.ema_d_efast * 0.65)
                    self._upsert_place(tpc)
                    self._record_species_phenology(
                        chimp_id, tpc.species, False, time_h, place_key=trip_pk,
                        bdnf_eff=bio_state.bdnf_eff,
                    )
            elif time_h - tr_h > 2.5:
                del self._open_trip[chimp_id]

        if trip_arrived_pending:
            return

        if act_kind in ("drink", "keep_with_party") and ended == "arrived" and not got_injured and -0.15 < d_drive < 0.0 and opt.get("callerId") is None:
            return

        moved_m = _safe_float(delta.get("movedM"), 0.0)
        opt_dist_m = _safe_float(opt.get("distM"), 0.0)
        near_arrival_empty = (
            ended in ("not-possible", "lost")
            and opt_dist_m > 0.0
            and moved_m >= 0.75 * opt_dist_m
        )
        mid_transit_abort = (
            t_kind == "tree"
            and act_kind == "go_to_food"
            and not trip_auto_foraged
            and ended != "crop-finished"
            and ended_action != "forage"
            and not near_arrival_empty
        )
        if act_kind == "go_to_food":
            empty_crown = (
                t_kind == "tree"
                and not trip_auto_foraged
                and (
                    ended == "crop-finished"
                    or (not got_injured and ended_action == "forage" and d_energy <= 0.01 and d_e_fast <= 0.02)
                    or near_arrival_empty
                )
            )
        else:
            empty_crown = (
                t_kind == "tree"
                and act_kind == "eat_here"
                and not trip_auto_foraged
                and (
                    ended in ("crop-finished", "not-possible", "lost")
                    or (d_energy <= -0.005 and d_e_fast <= 0.02 and d_drive <= 0.01)
                )
            )
        good_meal = trip_auto_foraged or (
            t_kind == "tree"
            and not empty_crown
            and (
                ended == "full"
                or (ended_action == "forage" and (d_energy > 0.01 or d_e_fast > 0.02))
                or (act_kind == "eat_here" and (d_energy > 0.015 or d_e_fast > 0.02 or (d_energy > 0.005 and d_water > 0.005)))
            )
        )
        if trip_auto_foraged:
            # Auto-foraged fruit trip via loopGate() IS an eat_fruit outcome!
            sym_act = "eat_fruit"

        good_drink = act_kind == "drink" and d_water > 0.02
        good_nest = act_kind == "nest" and (d_sleep > 0.02 or last.phase in ("dusk", "night"))
        good_rejoin = act_kind == "keep_with_party" and d_vig > 0.03
        good_greet = act_kind == "greet_or_appease" and d_dom > 0.03
        good_groom = t_kind == "chimp" and act_kind in ("groom", "make_up", "share_food") and (d_stress > 0.015 or d_affil > 0.03 or d_drive > 0.04)
        good_escape = act_kind in ("escape", "avoid_strangers") and bool(live_htag) and not got_injured

        raw_val = math.tanh((d_drive + 0.5 * d_e_fast) * 1.5)
        if got_injured:
            raw_val = min(raw_val, -0.85)
        elif conflict_lost:
            raw_val = min(raw_val, -0.65)
        elif empty_crown:
            raw_val = min(raw_val, -0.45)
        elif good_drink:
            raw_val = max(raw_val, 0.55)
        elif good_meal:
            raw_val = max(raw_val, 0.50 if d_water > 0.005 else 0.45)
        elif good_escape:
            raw_val = max(raw_val, 0.50)
        elif good_nest:
            raw_val = max(raw_val, 0.45)
        elif good_rejoin:
            raw_val = max(raw_val, 0.40)
        elif good_greet:
            raw_val = max(raw_val, 0.40)
        elif good_groom:
            raw_val = max(raw_val, 0.40)
        elif conflict_won:
            raw_val = max(raw_val, 0.35)

        if raw_val < 0:
            valence = _clamp(raw_val * self.cfg.negativity_boost, -1.0, 0.0)
        else:
            valence = _clamp(raw_val, 0.0, 1.0)

        event_flag = (
            got_injured or conflict_lost or conflict_won or empty_crown
            or good_meal or good_drink or good_nest or good_rejoin or good_greet
            or good_groom or good_escape or bool(live_htag)
        )
        bio_sal = _clamp(
            abs(d_drive) * 1.3 + 0.5 * abs(d_e_fast) + 0.35 * bio_state.delta_aversive + (0.50 if event_flag else 0.0),
            0.0, 1.0,
        )
        n_sal = float(last.neural_salience) if (self.cfg.use_neural_salience and last.neural_salience is not None) else bio_sal
        salience = _clamp(0.55 * bio_sal + 0.45 * n_sal, 0.0, 1.0)

        # 2. Update Place / Species / Peer nodes in LadybugDB
        place_key: str | None = None
        peer_key: str | None = None

        if t_kind == "tree" and t_id >= 0:
            if mid_transit_abort:
                # Mid-transit interruption or dropped target before reaching the tree:
                # leave tree reliability, species phenology, and EP_PLACE edges completely untouched.
                place_key = None
            else:
                place_key = f"{chimp_id}:tree:{t_id}"
                if trip_credited_tree != t_id:
                    pc = self._places.get(place_key) or _PlaceCache(
                        key=place_key, chimp_id=chimp_id, entity_id=t_id, kind="tree",
                        name=t_name or f"tree#{t_id}", species=t_species, is_fig=_is_fig_species(t_species),
                        x=opt_x, z=opt_z,
                    )
                    if not pc.species and t_species:
                        pc.species = t_species
                    pc.is_fig = _is_fig_species(pc.species)
                    pc.x = opt_x
                    pc.z = opt_z
                    pc.visits += 1
                    pc.last_h = time_h
                    pc.avg_d_drive = pc.avg_d_drive + 0.3 * (d_drive - pc.avg_d_drive)
                    pc.ema_d_water = pc.ema_d_water + alpha_eff * (d_water - pc.ema_d_water)
                    if empty_crown:
                        pc.empty_hits += 1
                        pc.last_empty_h = time_h
                        ate_before_crop_finished = (ended == "crop-finished" and (d_energy > 0.01 or d_e_fast > 0.02))
                        if ate_before_crop_finished:
                            # Chimp ate a real fruit meal before emptying the crown: mark this specific crown
                            # depleted for revisit avoidance, but record fruiting=True for conspecific phenology!
                            pc.meal_hits += 1
                            if is_dawn_meal:
                                pc.dawn_hits += 1
                            if eff_efast_gain > 0.0:
                                pc.ema_d_efast = _clamp(pc.ema_d_efast + alpha_eff * (eff_efast_gain - pc.ema_d_efast), 0.0, 1.5)
                            self._upsert_place(pc)
                            self._record_species_phenology(
                                chimp_id, pc.species, True, time_h, place_key=place_key,
                                d_efast=eff_efast_gain, bdnf_eff=bio_state.bdnf_eff,
                            )
                        else:
                            pc.reliability = _clamp(pc.reliability * 0.55, 0.0, 1.0)
                            pc.w_go = _clamp(pc.w_go * 0.50, 0.0, 2.0)
                            pc.ema_d_efast = max(0.0, pc.ema_d_efast * 0.65)
                            self._upsert_place(pc)
                            self._record_species_phenology(
                                chimp_id, pc.species, False, time_h, place_key=place_key,
                                bdnf_eff=bio_state.bdnf_eff,
                            )
                    elif good_meal:
                        pc.meal_hits += 1
                        if is_dawn_meal:
                            pc.dawn_hits += 1
                        pc.reliability = _clamp(pc.reliability + 0.30 * (1.0 - pc.reliability), 0.0, 1.0)
                        pc.w_go = _clamp(pc.w_go + self.cfg.lr_pos * bio_state.d1_go_gain * (1.0 + 0.3 * bio_state.g_hipp), 0.0, 2.0)
                        if eff_efast_gain > 0.0:
                            pc.ema_d_efast = _clamp(pc.ema_d_efast + alpha_eff * (eff_efast_gain - pc.ema_d_efast), 0.0, 1.5)
                        self._upsert_place(pc)
                        self._record_species_phenology(
                            chimp_id, pc.species, True, time_h, place_key=place_key,
                            d_efast=eff_efast_gain, bdnf_eff=bio_state.bdnf_eff,
                        )
                    else:
                        target_rel = 1.0 if valence >= 0 else 0.0
                        pc.reliability = _clamp(pc.reliability + 0.15 * (target_rel - pc.reliability), 0.0, 1.0)
                        self._upsert_place(pc)

        elif t_kind == "chimp" and t_id >= 0:
            peer_key = f"{chimp_id}:peer:{t_id}"
            pr = self._peers.get(peer_key) or _PeerCache(
                key=peer_key, chimp_id=chimp_id, peer_id=t_id,
                name=t_name or f"chimp#{t_id}", relation=str(opt.get("relation", "community")),
                rank_order=int(_safe_float(opt.get("rankOrder"), 0.0)), is_alpha=bool(opt.get("isAlpha", False)),
            )
            pr.interactions += 1
            pr.last_h = time_h
            pr.avg_d_drive = pr.avg_d_drive + 0.3 * (d_drive - pr.avg_d_drive)
            # Entity-anchored learned predictive social outcomes:
            # dStress = prev.stress - curr.stress, so signed delta_stress = -d_stress (negative = calming buffer, positive = rival stressor)
            delta_stress_signed = -d_stress
            pr.ema_d_affil = _clamp(pr.ema_d_affil + alpha_eff * (d_affil - pr.ema_d_affil), -1.0, 1.0)
            pr.ema_d_stress_buf = _clamp(pr.ema_d_stress_buf + alpha_eff * (delta_stress_signed - pr.ema_d_stress_buf), -1.0, 1.0)

            if act_kind in ("groom", "make_up") or act_name in ("groom", "reconcile", "console"):
                pr.groom_given += 1
            if good_groom:
                pr.groom_pos += 1
                pr.trust = _clamp(pr.trust + self.cfg.lr_pos * bio_state.d1_go_gain * (1.0 - pr.trust), -1.0, 1.0)

            safe_close_peer = bool(
                not got_injured
                and not conflict_lost
                and not live_htag
                and (
                    act_kind in ("groom", "make_up", "share_food")
                    or act_name in ("groom", "reconcile", "console", "share_food")
                    or (act_kind in ("eat_here", "forage") and opt_dist_m < 15.0)
                )
            )
            if got_injured or conflict_lost:
                pr.conflict_losses += 1
                pr.threat = _clamp(pr.threat + self.cfg.lr_neg * (1.0 - pr.threat), 0.0, 1.0)
                pr.trust = _clamp(pr.trust - 0.35, -1.0, 1.0)
                pr.w_nogo = _clamp(pr.w_nogo + self.cfg.lr_neg * bio_state.d2_nogo_gain * (0.5 + 0.5 * bio_state.g_amyg), 0.0, 2.0)
                pr.w_peak_nogo = max(pr.w_peak_nogo, pr.w_nogo)
                pr.w_ext = max(0.0, pr.w_ext * 0.5)  # Renewal/reinstatement upon real conflict loss/aggression
            elif conflict_won:
                pr.conflict_wins += 1
                pr.threat = _clamp(pr.threat * 0.7, 0.0, 1.0)
            else:
                if safe_close_peer and max(pr.w_nogo, pr.threat) > 0.05:
                    # Strictly safe close interactions advance Peer.w_ext without erasing w_nogo!
                    pr.w_ext = _clamp(pr.w_ext + 0.20 * bio_state.endocannabinoid_ext, 0.0, max(pr.w_nogo, pr.threat))
                if valence > 0.1:
                    pr.trust = _clamp(pr.trust + 0.12 * valence, -1.0, 1.0)
            self._upsert_peer(pr)

        # Caller reliability (`V.CALLER` `callerId` from `candidateMeta(c).aux`; §3.3 #6)
        raw_caller = opt.get("callerId")
        if raw_caller is not None:
            caller_id = int(_safe_float(raw_caller, -1.0))
            if caller_id >= 0:
                ck = f"{chimp_id}:peer:{caller_id}"
                cpr = self._peers.get(ck) or _PeerCache(
                    key=ck, chimp_id=chimp_id, peer_id=caller_id,
                    name=t_name if (t_kind == "chimp" and t_id == caller_id and t_name) else f"chimp#{caller_id}",
                    last_h=time_h,
                )
                cpr.call_joins += 1
                call_hit = bool(
                    not got_injured
                    and not conflict_lost
                    and (
                        d_e_fast > 0.01
                        or d_energy > 0.01
                        or d_vig > 0.02
                        or d_drive > 0.02
                        or int(_safe_float(bio.get("fruitNearby"), 0.0)) > 0
                        or int(_safe_float(bio.get("partySize"), 1.0)) >= 3
                    )
                )
                if call_hit:
                    cpr.call_hits += 1
                cpr.last_h = max(cpr.last_h, time_h)
                self._upsert_peer(cpr)
                if peer_key is None:
                    peer_key = ck

        # Coalition tracking across patrol / hunt companions when provided
        coalition_ids = bio.get("coalitionPeerIds")
        if isinstance(coalition_ids, list) and act_name in ("patrol", "hunt"):
            names = bio.get("peerNames") or {}
            for pid in sorted({int(_safe_float(cid, -1.0)) for cid in coalition_ids}):
                if pid < 0 or pid == (chimp_id % 100000) or (pid == t_id and opt.get("relation") == "stranger"):
                    continue
                pk_c = f"{chimp_id}:peer:{pid}"
                cpr = self._peers.get(pk_c) or _PeerCache(
                    key=pk_c, chimp_id=chimp_id, peer_id=pid, name=str(names.get(str(pid), "companion")), last_h=time_h,
                )
                if cpr.relation == "stranger":
                    continue
                if act_name == "patrol":
                    cpr.patrols_together += 1
                else:
                    cpr.hunts_together += 1
                cpr.last_h = max(cpr.last_h, time_h)
                self._upsert_peer(cpr)

        # 3. Write Episode node + causal entity edges into LadybugDB
        if salience < self.cfg.salience_threshold:
            return

        self._episode_seq += 1
        ep_id = f"ep:{chimp_id}:{self._episode_seq}"
        if place_key is None and peer_key is None:
            place_key = hazard_key
        target_key = place_key or peer_key or f"{chimp_id}:zone:{last.zone_key}"
        self._exec(
            """CREATE (:Episode {
                id: $id, chimp_id: $chimp_id, time_h: $time_h, phase: $phase,
                bio_regime: $bio_regime, action_kind: $action_kind, target_key: $target_key,
                d_drive: $d_drive, d_energy: $d_energy, d_efast: $d_efast, d_affil: $d_affil,
                d_water: $d_water, d_injury: $d_injury, d_stress: $d_stress,
                d_vigilance: $d_vigilance, d_dominance: $d_dominance, da_phasic: $da_phasic,
                delta_aversive: $delta_aversive, allostatic_load: $allostatic_load,
                valence: $valence, salience: $salience,
                neural_salience: $neural_salience, source: 'direct', consolidated: false
            });""",
            {
                "id": ep_id, "chimp_id": chimp_id, "time_h": time_h, "phase": last.phase,
                "bio_regime": bio_state.bio_regime, "action_kind": sym_act, "target_key": target_key,
                "d_drive": d_drive, "d_energy": d_energy, "d_efast": d_e_fast, "d_affil": d_affil,
                "d_water": d_water, "d_injury": d_injury, "d_stress": d_stress,
                "d_vigilance": d_vig, "d_dominance": d_dom, "da_phasic": bio_state.da_phasic,
                "delta_aversive": bio_state.delta_aversive,
                "allostatic_load": bio_state.allostatic_load,
                "valence": valence, "salience": salience, "neural_salience": n_sal,
            },
        )
        self.episodes_written += 1
        self.episodes_direct += 1
        if sym_act == "eat_fruit":
            self.eat_fruit_episodes += 1

        if place_key is not None:
            self._exec(
                "MATCH (e:Episode {id: $eid}), (p:Place {key: $pkey}) CREATE (e)-[:EP_PLACE {valence: $val}]->(p);",
                {"eid": ep_id, "pkey": place_key, "val": valence},
            )
        if peer_key is not None:
            self._exec(
                "MATCH (e:Episode {id: $eid}), (p:Peer {key: $pkey}) CREATE (e)-[:EP_PEER {valence: $val}]->(p);",
                {"eid": ep_id, "pkey": peer_key, "val": valence},
            )
        self._maybe_checkpoint()

    # ------------------------------------------------------------------ Sleep Consolidation (3-Stage SWS/REM/SHY)

    def consolidate_sleep(
        self,
        chimp_id: int,
        time_h: float,
        *,
        sleep_h: float = 8.0,
        stage: str = "adult",
        affiliation: float = 0.3,
        recover_bio: bool = True,
    ) -> int:
        """
        Three-Stage Overnight Sleep Consolidation (§1.4):
          1. SWS Prioritized Replay: ranks unconsolidated episodes by
             `R_e = (|da_phasic| + delta_aversive) * g_hipp * bdnf_eff`; reinforces consistent
             `Place` / non-`Ficus` `Species` / `Peer` outcome expectations. Observational episodes
             (`source='observational'`) replay at `0.5x` gain and NEVER increment `meal_hits`.
          2. REM Emotional Depotentiation & Allostatic Recovery (when `recover_bio=True`).
          3. Selective Non-Erasing SHY Downscaling: `w_go *= 0.85` & `ema_d_efast *= 0.90` on unvisited
             trees; `w_nogo = max(0.60 * w_peak_nogo, 0.995 * w_nogo)` on hazards and rival threats.
        """
        updated = 0
        bio_state = self.bio_layer.get(chimp_id, stage)
        replay_gate = max(0.25, bio_state.g_hipp * bio_state.bdnf_eff)

        res = self.conn.execute(
            """MATCH (e:Episode)-[:EP_PLACE]->(p:Place)
               WHERE e.chimp_id = $cid AND e.consolidated = false
               RETURN p.key, e.valence, e.salience, e.da_phasic, e.delta_aversive, e.d_efast, e.source""",
            {"cid": chimp_id},
        )
        place_eps: dict[str, list[tuple[float, float, float, float, float, str]]] = {}
        while res.has_next():
            r = res.get_next()
            place_eps.setdefault(str(r[0]), []).append((
                _safe_float(r[1]), _safe_float(r[2]), _safe_float(r[3]),
                _safe_float(r[4]), _safe_float(r[5]), str(r[6] or "direct"),
            ))
        res.close()

        for p_key, rows in place_eps.items():
            pc = self._places.get(p_key)
            if pc is None or not rows:
                continue
            # SWS prioritized replay weighted by R_e = (|da_phasic| + delta_aversive) * g_hipp * bdnf_eff
            direct_rows = [r for r in rows if r[5] != "observational"]
            obs_rows = [r for r in rows if r[5] == "observational"]

            if direct_rows:
                weights = [max(0.15, (abs(r[2]) + max(0.0, r[3])) * replay_gate) for r in direct_rows]
                w_sum = sum(weights) or 1.0
                avg_val = sum(w * r[0] for w, r in zip(weights, direct_rows)) / w_sum
                avg_sal = sum(w * r[1] for w, r in zip(weights, direct_rows)) / w_sum
                avg_efast = sum(w * max(0.0, r[4]) for w, r in zip(weights, direct_rows)) / w_sum
                if avg_val >= 0.0:
                    pc.w_go = _clamp(pc.w_go + 0.10 * avg_val * avg_sal * math.log1p(len(direct_rows)), 0.0, 2.0)
                    if avg_efast > 0.005:
                        pc.ema_d_efast = _clamp(pc.ema_d_efast + 0.12 * (avg_efast - pc.ema_d_efast), 0.0, 1.5)
                        if pc.kind == "tree" and pc.species:
                            self._record_species_phenology(
                                chimp_id, pc.species, True, time_h, place_key=p_key,
                                d_efast=avg_efast, bdnf_eff=bio_state.bdnf_eff,
                            )
                elif pc.kind == "zone" and pc.hazard_tag:
                    # Non-erasing aversive w_nogo applies STRICTLY to real ecological hazard zones,
                    # NEVER to seasonally depleted fruit trees!
                    pc.w_nogo = _clamp(pc.w_nogo + 0.12 * abs(avg_val) * avg_sal, 0.0, 2.0)
                    pc.w_peak_nogo = max(pc.w_peak_nogo, pc.w_nogo)
                elif pc.kind == "tree":
                    pc.w_go = _clamp(pc.w_go * 0.80, 0.0, 2.0)
                updated += 1

            if obs_rows and pc.kind == "tree":
                # Observational replay operates at 0.5x gain and NEVER increments personal meal_hits
                pc.w_go = _clamp(pc.w_go + 0.05 * replay_gate * math.log1p(len(obs_rows)) * max(0.0, 1.0 - pc.w_go), 0.0, 2.0)
                updated += 1

        # Peer SWS prioritized replay
        res_p = self.conn.execute(
            """MATCH (e:Episode)-[:EP_PEER]->(p:Peer)
               WHERE e.chimp_id = $cid AND e.consolidated = false
               RETURN p.key, e.valence, e.salience, e.d_affil, e.d_stress""",
            {"cid": chimp_id},
        )
        peer_eps: dict[str, list[tuple[float, float, float, float]]] = {}
        while res_p.has_next():
            r = res_p.get_next()
            peer_eps.setdefault(str(r[0]), []).append((
                _safe_float(r[1]), _safe_float(r[2]), _safe_float(r[3]), _safe_float(r[4]),
            ))
        res_p.close()
        for pr_key, rows in peer_eps.items():
            pr = self._peers.get(pr_key)
            if pr is None or not rows:
                continue
            avg_aff = sum(r[2] for r in rows) / len(rows)
            avg_str_buf = sum(-r[3] for r in rows) / len(rows)
            pr.ema_d_affil = _clamp(pr.ema_d_affil + 0.10 * (avg_aff - pr.ema_d_affil), -1.0, 1.0)
            pr.ema_d_stress_buf = _clamp(pr.ema_d_stress_buf + 0.10 * (avg_str_buf - pr.ema_d_stress_buf), -1.0, 1.0)
            self._upsert_peer(pr)
            updated += 1

        self._exec(
            "MATCH (e:Episode) WHERE e.chimp_id = $cid AND e.consolidated = false SET e.consolidated = true;",
            {"cid": chimp_id},
        )

        # Selective SHY synaptic downscaling:
        #   - w_nogo (aversive/hazard): non-erasing floor at `shy_nogo_floor_ratio * w_peak_nogo` (0.60)
        #   - w_go (foraging habit): clean decay (`shy_go_decay = 0.85`), NO non-erasing floor!
        #   - ema_d_efast on unvisited trees: decays cleanly (*= 0.90)
        floor_ratio = float(self.cfg.shy_nogo_floor_ratio)
        go_decay = float(self.cfg.shy_go_decay)
        for pk in list(self._places_by_chimp.get(chimp_id, ())):
            pc = self._places.get(pk)
            if pc is None:
                continue
            changed = False
            if pc.w_go > 1e-4:
                pc.w_go = round(pc.w_go * go_decay, 5)
                if pc.empty_hits > pc.meal_hits:
                    pc.reliability = round(0.5 + (pc.reliability - 0.5) * 0.85, 5)
                changed = True
            if pc.kind == "tree" and pc.ema_d_efast > 1e-4 and (time_h - pc.last_h) >= 12.0:
                pc.ema_d_efast = round(pc.ema_d_efast * 0.90, 5)
                changed = True
            if pc.w_peak_nogo > 1e-4:
                pc.w_nogo = round(max(floor_ratio * pc.w_peak_nogo, 0.995 * pc.w_nogo), 5)
                changed = True
            if pc.hazard_score > 0.05 and (time_h - pc.hazard_h) > self.cfg.hazard_decay_hours:
                pc.hazard_score = round(max(0.30 * pc.w_nogo, pc.hazard_score * 0.85), 4)
                changed = True
            if changed:
                self._upsert_place(pc)
                updated += 1

        for prk in list(self._peers_by_chimp.get(chimp_id, ())):
            pr = self._peers.get(prk)
            if pr is None or pr.w_peak_nogo <= 1e-4:
                continue
            pr.w_nogo = round(max(floor_ratio * pr.w_peak_nogo, 0.995 * pr.w_nogo), 5)
            self._upsert_peer(pr)

        if recover_bio:
            self.bio_layer.consolidate_sleep(chimp_id, sleep_h=sleep_h, stage=stage, affiliation=affiliation)
        self._last_consolidated_h[chimp_id] = time_h
        self.consolidations += 1
        self._maybe_checkpoint()
        return updated

    # ------------------------------------------------------------------ Retrieval & State-Gated Context

    def augment_packet_and_prior(
        self,
        chimp_id: int,
        time_h: float,
        packet: dict[str, Any],
        bio: dict[str, Any],
        *,
        stage: str | None = None,
    ) -> tuple[dict[str, Any], list[float]]:
        """
        Query this chimp's Ladybug entity-relational world model (`Place`, `Species`, `Peer`, `REL_LINK`/SME):
          1. Strictly ZERO hardcoded zero-shot threat rules (`psi == [0.0, ...]` when 0 episodes/relations exist).
          2. State-gated working-memory retrieval via `(w_def, w_for, w_soc)` + `pfc_weight * w_ext` fear renewal.
          3. Smooth exponential crop recovery (`0.85 * exp(-empty_age / 12.0)`), non-`Ficus` synchronous drupe
             generalization, dawn breakfast tree retrieval, caller reliability, and coalition SME.
          4. Ultra-compact semantic outcome rendering (`[E+19%,85%]`, `[dry 6h]`, `[sp:E+16%]`, `[ally,str-14%,rec+]`,
             `[call+75%]`, `[rival,str+24%]`, `[proxy:Name]`, `[vol]`, `[haz:viper]`) & priority-ranked `graph_mem`.
          5. Reordered `<= 256`-token budget enforcement tracking exact `memory_survived_budget_rate`.
        """
        opts = bio.get("options") or []
        n_opts = len(opts)
        if self.cfg.mode == "off" or n_opts == 0:
            return packet, [0.0] * n_opts

        eff_stage = stage or str(bio.get("menuStage", ""))
        is_kind_stage = eff_stage == "kind"

        # Ingest any visible third-party tuples even before first choice (skip redundant same-tick Stage-2)
        tp_events = bio.get("thirdPartyEvents")
        if tp_events and not (eff_stage == "target" and not bio.get("bioDelta")):
            self.ingest_third_party_events(chimp_id, time_h, tp_events)

        cur_x = _safe_float(bio.get("x"), 0.0)
        cur_z = _safe_float(bio.get("z"), 0.0)
        focal_rank = int(_safe_float(bio.get("rankOrder"), 0.0))
        zone_key = str(bio.get("zoneKey", "sec:0,0"))
        zone_place = self._places.get(f"{chimp_id}:zone:{zone_key}")
        bio_state = self.bio_layer.get(chimp_id, str(bio.get("stage", "adult")))

        live_htag, _, _ = _perceived_hazard(bio)

        # Live continuous working-memory attention weights `(w_def, w_for, w_soc)` & diagnostic regime (§1.2)
        attn = compute_attention_weights(bio_state, bio, live_threat_active=bool(live_htag))
        w_def = float(attn["w_def"])
        w_for = float(attn["w_for"])
        w_soc = float(attn["w_soc"])
        bio_regime = str(attn["bio_regime"])
        dom_channel = str(attn["dominant_attention_channel"])
        self.bio_regime_counts[bio_regime] = self.bio_regime_counts.get(bio_regime, 0) + 1
        self.attention_channel_counts[dom_channel] = self.attention_channel_counts.get(dom_channel, 0) + 1

        # Learned spatial hazard exists ONLY from PRIOR experienced hazard episodes (`hazard_h < time_h`),
        # with stress-induced fear renewal gated by `bio_state.pfc_weight * w_ext` (§3.3 #5)!
        learned_zone_nogo = 0.0
        learned_zone_tag = ""
        if (
            zone_place is not None
            and zone_place.visits > 0
            and zone_place.w_nogo > 0.05
            and zone_place.hazard_h < time_h - 1e-6
        ):
            eff_nogo = max(0.0, zone_place.w_nogo - bio_state.pfc_weight * zone_place.w_ext)
            if eff_nogo > 0.05:
                learned_zone_nogo = eff_nogo
                learned_zone_tag = zone_place.hazard_tag

        aug = deepcopy(packet)
        criteria = aug["questions"]["action"]["criteria"]
        keys = list(criteria.keys())
        orig_criteria = {k: str(v) for k, v in criteria.items()}
        psi = [0.0] * n_opts
        option_tags_map: dict[str, list[str]] = {}
        compact = bool(self.cfg.compact_outcome_tags)
        aversive_only_psi = bool(self.cfg.amyg_gated_aversive_fusion)
        is_border_or_coal_ctx = bool(bio.get("nearBorder", False)) or str(bio.get("phase", "")) in ("day", "dawn")

        for i, opt in enumerate(opts):
            if i >= len(keys):
                break
            ckey = keys[i]
            act_kind = str(opt.get("kind", "other"))
            t_kind = str(opt.get("targetKind", "self"))
            t_id = int(_safe_float(opt.get("targetId"), -1.0))
            t_species = _extract_species(opt)

            score_place = 0.0
            score_species = 0.0
            score_peer = 0.0
            score_sme = 0.0
            aversive_psi = 0.0
            # (priority, tag_str) so highest-salience biological tags win the 2-tag slot per option
            ranked_tags: list[tuple[float, str]] = []

            # On Stage-1 (`kind`), multi-target kinds (`groupSize > 1`) are generic categories whose
            # concrete entities will be selected in Stage-2; never slap `group[0]` entity priors onto them!
            group_size = int(_safe_float(opt.get("groupSize"), 2.0 if (is_kind_stage and t_kind in ("tree", "chimp")) else 1.0))
            concrete_target = (not is_kind_stage) or (group_size <= 1)

            if not concrete_target:
                fed = dry = allies = rivals = callers = 0
                for tid in set(opt.get("treeIds") or []):
                    place = self._places.get(f"{chimp_id}:tree:{tid}")
                    if place is None:
                        continue
                    empty_age = max(0.0, time_h - place.last_empty_h)
                    if (place.empty_hits > 0 and place.last_empty_h >= place.last_h - 0.1
                            and 0.85 * math.exp(-empty_age / max(1.0, self.cfg.crop_recovery_tau_h)) >= 0.30):
                        dry += 1
                    elif place.meal_hits > 0:
                        fed += 1
                for pid in set(opt.get("peerIds") or []):
                    peer = self._peers.get(f"{chimp_id}:peer:{pid}")
                    if peer is None:
                        continue
                    threat = max(
                        peer.threat - 0.5 * bio_state.pfc_weight * peer.w_ext,
                        0.5 * (peer.w_nogo - bio_state.pfc_weight * peer.w_ext),
                    )
                    if threat >= 0.35:
                        rivals += 1
                    elif peer.trust >= 0.25 or self.sme_coalition_trust_score(chimp_id, pid)[0] >= 0.70:
                        allies += 1
                for pid in set(opt.get("callerIds") or []):
                    peer = self._peers.get(f"{chimp_id}:peer:{pid}")
                    if peer is not None and peer.call_hits > 0:
                        callers += 1
                ranked_tags.extend((priority, f"{label} {count}") for priority, label, count in (
                    (w_for, "fed", fed), (w_for, "dry", dry), (w_soc, "allies", allies),
                    (w_def, "rivals", rivals), (w_soc, "callers", callers),
                ) if count)

            # A. Tree Place memory + smooth exponential crop recovery + non-Ficus Species phenology
            if concrete_target and t_kind == "tree" and t_id >= 0:
                pc = self._places.get(f"{chimp_id}:tree:{t_id}")
                dist_m = _safe_float(opt.get("distM"), 0.0)
                if dist_m <= 0.0 and pc is not None:
                    dist_m = math.hypot(pc.x - cur_x, pc.z - cur_z)
                elif dist_m <= 0.0 and opt.get("targetX") is not None and opt.get("targetZ") is not None:
                    dist_m = math.hypot(_safe_float(opt.get("targetX"), cur_x) - cur_x, _safe_float(opt.get("targetZ"), cur_z) - cur_z)
                route_scale = 1.0 / (1.0 + max(0.0, dist_m) / 400.0)

                if pc is not None and (pc.visits > 0 or pc.w_go > 0.08):
                    empty_age = max(0.0, time_h - pc.last_empty_h)
                    empty_pen = (
                        0.85 * math.exp(-empty_age / max(1.0, float(self.cfg.crop_recovery_tau_h)))
                        if (pc.empty_hits > 0 and pc.last_empty_h >= pc.last_h - 0.1)
                        else 0.0
                    )
                    if empty_pen >= 0.08:
                        score_place -= empty_pen
                        if empty_pen >= 0.30:
                            hrs = max(1, round(empty_age))
                            t_str = f"dry {hrs}h" if compact else f"EMPTY {hrs}h"
                            ranked_tags.append((w_for * empty_pen + 0.10, t_str))
                    elif pc.meal_hits > 0:
                        score_place += (0.45 * (pc.reliability - 0.35) + 0.25 * pc.w_go) * (0.65 + 0.35 * route_scale)
                        rel_pct = int(round(pc.reliability * 100))
                        if compact:
                            if pc.ema_d_efast > 0.005:
                                t_str = f"E+{int(round(pc.ema_d_efast * 100))}%,{rel_pct}%"
                            else:
                                t_str = f"+{pc.meal_hits}m,{rel_pct}%"
                        else:
                            t_str = f"+{pc.meal_hits}m {rel_pct}%"
                        ranked_tags.append((w_for * (0.5 + 0.5 * pc.reliability), t_str))
                    elif pc.w_go > 0.08:
                        # Lonsdorf observational foraging trace (zero personal meal_hits)
                        score_place += 0.20 * pc.w_go * (0.65 + 0.35 * route_scale)
                        t_str = f"obs,{int(round(pc.w_go * 100))}%" if compact else f"obs {int(round(pc.w_go * 100))}%"
                        ranked_tags.append((w_for * 0.40 * pc.w_go, t_str))
                elif t_species:
                    # SME Schema 3: botanical_synchrony_transfer (strictly non-Ficus when skip_ficus_phenology=True)
                    pheno, sp_n = self._effective_species_phenology(chimp_id, t_species, time_h)
                    if sp_n >= 1 and abs(pheno - 0.5) >= 0.08:
                        score_species += 0.55 * (pheno - 0.5) * (0.65 + 0.35 * route_scale)
                        sp_ef = self._effective_species_efast(chimp_id, t_species, time_h)
                        if compact:
                            if sp_ef > 0.005:
                                t_str = f"sp:E+{int(round(sp_ef * 100))}%"
                            else:
                                t_str = f"sp{int(round(pheno * 100))}"
                        else:
                            t_str = f"sp:{int(round(pheno * 100))}%"
                        ranked_tags.append((w_for * abs(pheno - 0.5) * 1.4, t_str))

            # B. Peer relationship memory + stress-induced fear renewal + Observable SME
            elif concrete_target and t_kind == "chimp" and t_id >= 0:
                pr = self._peers.get(f"{chimp_id}:peer:{t_id}")
                coal_score, coal_n = self.sme_coalition_trust_score(chimp_id, t_id)
                if pr is not None and pr.interactions > 0:
                    eff_peer_nogo = max(0.0, pr.w_nogo - bio_state.pfc_weight * pr.w_ext)
                    eff_threat = max(0.0, max(pr.threat - 0.5 * bio_state.pfc_weight * pr.w_ext, 0.5 * eff_peer_nogo))
                    if act_kind in ("groom", "keep_with_party", "make_up", "share_food", "play"):
                        score_peer += 0.55 * pr.trust - 0.35 * eff_threat
                    elif act_kind in ("greet_or_appease", "avoid_strangers"):
                        score_peer += 0.55 * eff_threat
                    elif act_kind in ("contest", "back_ally_or_defend"):
                        score_peer -= 0.60 * eff_threat
                    if eff_peer_nogo > 0.05 and act_kind in ("groom", "keep_with_party", "contest", "play"):
                        aversive_psi -= float(self.cfg.peer_lambda) * 0.50 * eff_peer_nogo

                    if eff_threat >= 0.35:
                        if compact:
                            if pr.ema_d_stress_buf > 0.01:
                                t_str = f"rival,str+{int(round(pr.ema_d_stress_buf * 100))}%"
                            else:
                                t_str = f"rival,-{int(round(eff_threat * 100))}%"
                        else:
                            t_str = f"rival -{int(round(eff_threat * 100))}%"
                        ranked_tags.append((w_def * (0.6 + 0.4 * eff_threat) + 0.10, t_str))
                    elif pr.trust >= 0.25 or coal_score >= 0.70:
                        if compact:
                            parts = ["ally"]
                            if pr.ema_d_stress_buf < -0.01:
                                parts.append(f"str{int(round(pr.ema_d_stress_buf * 100))}%")
                            if coal_n >= 2:
                                parts.append(f"pat{coal_n}")
                            elif pr.groom_given >= 1 and pr.groom_recv >= 1:
                                parts.append("rec+")
                            elif len(parts) == 1:
                                parts.append(f"+{int(round(max(0.0, pr.trust) * 100))}%")
                            t_str = ",".join(parts)
                        else:
                            t_str = f"ally +{int(round(max(0.0, pr.trust) * 100))}%"
                        ranked_tags.append((w_soc * (0.5 + 0.5 * max(pr.trust, coal_score)), t_str))

                # SME Schema 4: coalition_trust_partner (gated by w_soc)
                if coal_score >= 0.70 and (w_soc >= 0.08 or not compact):
                    self.sme_matches += 1
                    if is_border_or_coal_ctx and act_kind in ("confront_strangers", "hunt", "back_ally_or_defend", "keep_with_party"):
                        score_sme += 0.35 * coal_score
                    if pr is None or (pr.interactions == 0):
                        ranked_tags.append((w_soc * coal_score, f"ally,pat{coal_n}"))

                # SME Schema 1: coalition_proxy_hazard (gated by w_def)
                proxy_score, rival_id = self.sme_proxy_hazard_score(chimp_id, t_id, focal_rank=focal_rank)
                if proxy_score >= 0.70 and (w_def >= 0.04 or not compact):
                    self.sme_matches += 1
                    if act_kind in ("contest", "play"):
                        score_sme -= 0.65 * proxy_score
                    elif act_kind in ("greet_or_appease", "avoid_strangers"):
                        score_sme += 0.55 * proxy_score
                    elif act_kind in ("groom", "keep_with_party"):
                        score_sme -= 0.25 * proxy_score
                    rival_pr = self._peers.get(f"{chimp_id}:peer:{rival_id}") if rival_id is not None else None
                    rlabel = _short_entity_name(rival_pr.name, 10) if rival_pr else f"#{rival_id}"
                    ranked_tags.append((w_def * proxy_score + 0.12, f"proxy:{rlabel}"))

                # SME Schema 2: volatile_alpha_challenger (gated by w_def)
                vol_score = self.sme_volatile_challenger_score(chimp_id, t_id)
                if vol_score >= 0.70 and (w_def >= 0.04 or not compact):
                    self.sme_matches += 1
                    if act_kind in ("contest",):
                        score_sme -= 0.40 * vol_score
                    elif act_kind in ("greet_or_appease", "avoid_strangers"):
                        score_sme += 0.35 * vol_score
                    ranked_tags.append((w_def * vol_score + 0.08, "vol" if compact else "volatile"))

            # B2. Caller reliability tag (`V.CALLER` `callerId`, works on targetKind="zone"|"chimp"|"self")
            raw_caller = opt.get("callerId")
            if concrete_target and raw_caller is not None:
                caller_id = int(_safe_float(raw_caller, -1.0))
                caller_pr = self._peers.get(f"{chimp_id}:peer:{caller_id}") if caller_id >= 0 else None
                if caller_pr is not None and caller_pr.call_joins >= 1:
                    hit_rate = caller_pr.call_hits / max(1, caller_pr.call_joins)
                    score_peer += 0.40 * (hit_rate - 0.5)
                    ranked_tags.append((w_soc * 0.75 + w_for * 0.25, f"call+{int(round(hit_rate * 100))}%"))

            # C. Learned spatial hazard memory (ONLY from prior experienced episodes — NEVER zero-shot!)
            if learned_zone_nogo > 0.0 and act_kind in ("eat_here", "rest", "groom", "play"):
                haz_pen = 0.45 * learned_zone_nogo * (0.6 + 0.4 * bio_state.g_amyg)
                score_place -= haz_pen
                aversive_psi -= float(self.cfg.place_lambda) * haz_pen
                t_str = f"haz:{learned_zone_tag}" if compact else f"mem:{learned_zone_tag}"
                ranked_tags.append((w_def * (0.75 + 0.25 * min(1.0, learned_zone_nogo)) + 0.15, t_str))

            # Combine strictly learned entity/phenology/SME scores (NO hardcoded zero-shot threat rules!)
            if aversive_only_psi:
                raw_psi = min(0.0, aversive_psi)
            else:
                raw_psi = (
                    float(self.cfg.place_lambda) * score_place
                    + float(self.cfg.species_lambda) * score_species
                    + float(self.cfg.peer_lambda) * score_peer
                    + float(self.cfg.sme_lambda) * score_sme
                )
                # Continuous striatal modulation only scales non-zero learned memories (0 * anything == 0)
                if abs(raw_psi) > 1e-9 and self.cfg.bio_plasticity:
                    raw_psi *= 0.85 + 0.30 * bio_state.g_str
            psi[i] = _clamp(raw_psi, -self.cfg.max_psi, self.cfg.max_psi)

            if ranked_tags:
                ranked_tags.sort(key=lambda pair: pair[0], reverse=True)
                chosen_tags: list[str] = []
                for _, t_str in ranked_tags:
                    if t_str not in chosen_tags:
                        chosen_tags.append(t_str)
                    if len(chosen_tags) >= 2:
                        break
                if compact:
                    tag_blob = f"[{';'.join(chosen_tags)}]"
                else:
                    tag_blob = f"[mem: {'; '.join(chosen_tags)}]"
                criteria[ckey] = f"{criteria[ckey]} {tag_blob}"
                option_tags_map[ckey] = chosen_tags

        # D. Priority-ranked `graph_mem` (`<= 2` clauses, `<= 48` chars total) gated by `(w_def, w_for, w_soc)` (§1.2)
        graph_candidates: list[tuple[float, str, str]] = []  # (priority, kind_key, clause)

        # D1. Defensive channel (`w_def`): learned spatial hazards + high-threat rivals
        if learned_zone_nogo > 0.0 and learned_zone_tag and zone_place is not None:
            age_h = max(0, round(time_h - zone_place.hazard_h))
            clause = f"haz:{learned_zone_tag}({age_h}h)" if compact else f"hazard:{learned_zone_tag}({age_h}h ago)"
            graph_candidates.append((w_def * (0.85 + 0.15 * min(1.0, learned_zone_nogo)), "haz", clause))

        chimp_peers = [
            self._peers[pk]
            for pk in self._peers_by_chimp.get(chimp_id, ())
            if pk in self._peers
        ]
        worst_rivals = sorted(
            (
                (
                    max(0.0, max(p.threat - 0.5 * bio_state.pfc_weight * p.w_ext, 0.5 * max(0.0, p.w_nogo - bio_state.pfc_weight * p.w_ext))),
                    p,
                )
                for p in chimp_peers
                if p.interactions > 0
            ),
            key=lambda pair: pair[0],
            reverse=True,
        )
        if worst_rivals and worst_rivals[0][0] >= 0.40:
            r_thr, r_pr = worst_rivals[0]
            rname = _short_entity_name(r_pr.name, 10)
            if r_pr.ema_d_stress_buf > 0.01:
                clause = f"rival:{rname}(str+{int(round(r_pr.ema_d_stress_buf * 100))}%)"
            else:
                clause = f"rival:{rname}(-{int(round(r_thr * 100))}%)"
            graph_candidates.append((w_def * (0.65 + 0.35 * min(1.0, r_thr)), "rival", clause))

        # D2. Foraging channel (`w_for`): dawn breakfast tree (§3.3 #4), best known tree, ripe non-Ficus species
        is_dawn_ctx = str(bio.get("phase", "")) == "dawn" or _safe_float(bio.get("hour", 12.0), 12.0) < 7.5
        productive_trees = [
            self._places[pk]
            for pk in self._places_by_chimp.get(chimp_id, ())
            if pk in self._places and self._places[pk].kind == "tree" and self._places[pk].meal_hits > 0
        ]
        if is_dawn_ctx and productive_trees:
            dawn_cands = [
                p for p in productive_trees
                if (time_h - p.last_h) <= 72.0
                and not (
                    p.empty_hits > 0
                    and p.last_empty_h >= p.last_h - 0.1
                    and 0.85 * math.exp(-max(0.0, time_h - p.last_empty_h) / max(1.0, float(self.cfg.crop_recovery_tau_h))) >= 0.30
                )
            ]
            if dawn_cands:
                dawn_cands.sort(
                    key=lambda p: (
                        (p.reliability + 0.25 * p.w_go + 0.35 * max(0.0, p.ema_d_efast) + 0.05 * min(4, p.dawn_hits))
                        / (1.0 + math.hypot(p.x - cur_x, p.z - cur_z) / 500.0)
                    ),
                    reverse=True,
                )
                dp = dawn_cands[0]
                d_m = int(round(math.hypot(dp.x - cur_x, dp.z - cur_z)))
                sname = _short_entity_name(dp.name, 14)
                if dp.ema_d_efast > 0.005:
                    clause = f"dawn:{sname}(E+{int(round(dp.ema_d_efast * 100))}%,{d_m}m)"
                else:
                    clause = f"dawn:{sname}({int(round(dp.reliability * 100))}%,{d_m}m)"
                graph_candidates.append((w_for * (0.90 + 0.10 * dp.reliability), "dawn", clause))

        if productive_trees:
            best_trees = sorted(
                productive_trees,
                key=lambda p: (
                    (p.reliability + 0.25 * p.w_go + 0.30 * max(0.0, p.ema_d_efast))
                    / (1.0 + math.hypot(p.x - cur_x, p.z - cur_z) / 500.0),
                    p.meal_hits,
                    -abs(time_h - p.last_h),
                ),
                reverse=True,
            )[: self.cfg.max_place_mem_in_prompt]
            bt = best_trees[0]
            d_m = int(round(math.hypot(bt.x - cur_x, bt.z - cur_z)))
            if compact:
                sname = _short_entity_name(bt.name, 14)
                if bt.ema_d_efast > 0.005:
                    clause = f"tree:{sname}(E+{int(round(bt.ema_d_efast * 100))}%,{d_m}m)"
                else:
                    clause = f"tree:{sname}(+{bt.meal_hits},{d_m}m)"
            else:
                t_str = ", ".join(
                    f"{p.name}(+{p.meal_hits},{int(round(math.hypot(p.x - cur_x, p.z - cur_z)))}m)"
                    for p in best_trees
                )
                clause = f"known:{t_str}"
            if not any(k == "dawn" for _, k, _ in graph_candidates):
                graph_candidates.append((w_for * (0.70 + 0.30 * bt.reliability), "tree", clause))

        best_sp = sorted(
            (
                (self._effective_species_phenology(chimp_id, self._species[sk].species, time_h)[0], self._species[sk])
                for sk in self._species_by_chimp.get(chimp_id, ())
                if sk in self._species
                and self._species[sk].fruit_hits > 0
                and not (self.cfg.skip_ficus_phenology and _is_fig_species(self._species[sk].species))
            ),
            key=lambda pair: pair[0],
            reverse=True,
        )[:1]
        if best_sp and best_sp[0][0] >= 0.62:
            sp_score, sp_node = best_sp[0]
            sp_ef = self._effective_species_efast(chimp_id, sp_node.species, time_h)
            sp_lbl = _short_species_name(sp_node.species, 12) if compact else sp_node.species
            if compact and sp_ef > 0.005:
                clause = f"ripe:{sp_lbl}(E+{int(round(sp_ef * 100))}%)"
            else:
                clause = f"ripe:{sp_lbl}({int(round(sp_score * 100))}%)"
            graph_candidates.append((w_for * (0.50 + 0.50 * (sp_score - 0.5) * 2.0), "ripe", clause))

        # D3. Social / Coalition channel (`w_soc` + protective ally under `w_def`)
        best_allies = sorted(
            (
                (max(p.trust, 0.35 if (p.patrols_together + p.hunts_together) >= 2 else 0.0, max(0.0, -p.ema_d_stress_buf) * 2.0), p)
                for p in chimp_peers
                if p.trust >= 0.25 or (p.patrols_together + p.hunts_together) >= 2
            ),
            key=lambda pair: pair[0],
            reverse=True,
        )
        if best_allies:
            a_score, a_pr = best_allies[0]
            aname = _short_entity_name(a_pr.name, 10)
            parts: list[str] = []
            if a_pr.ema_d_stress_buf < -0.01:
                parts.append(f"str{int(round(a_pr.ema_d_stress_buf * 100))}%")
            coal_n = int(a_pr.patrols_together) + int(a_pr.hunts_together)
            if coal_n >= 2:
                parts.append(f"pat{coal_n}")
            elif a_pr.groom_given >= 1 and a_pr.groom_recv >= 1:
                parts.append("rec+")
            if not parts:
                parts.append(f"+{int(round(max(0.0, a_pr.trust) * 100))}%")
            clause = f"ally:{aname}({','.join(parts)})"
            graph_candidates.append((max(w_soc, 0.50 * w_def) * (0.60 + 0.40 * min(1.0, a_score)), "ally", clause))

        selected_clauses: list[str] = []
        if graph_candidates:
            graph_candidates.sort(key=lambda item: (-item[0], item[1], item[2]))
            for _, _, cl in graph_candidates:
                if not selected_clauses:
                    selected_clauses.append(_trim_str(cl, 48) if compact else cl)
                elif len(selected_clauses) < 2:
                    joined_try = f"{selected_clauses[0]}; {cl}"
                    if (not compact) or len(joined_try) <= 48:
                        selected_clauses.append(cl)
                if len(selected_clauses) >= 2:
                    break
            aug["state"]["graph_mem"] = "; ".join(selected_clauses)

        attempted = len(selected_clauses) + sum(len(tags) for tags in option_tags_map.values())
        self.memory_attempted += attempted

        # Strict post-injection <= 256 conservative token guard (0% overflow guaranteed!)
        enforce_packet_token_budget(aug, max_tokens=self.cfg.max_packet_tokens)
        final_tokens = estimate_packet_tokens(aug)

        # Measure exact memory survival after budget enforcement
        final_criteria = aug.get("questions", {}).get("action", {}).get("criteria", {})
        graph_mem_final = aug.get("state", {}).get("graph_mem")
        survived_opt_tags: dict[str, str] = {}
        survived = sum(clause in _memory_clauses(graph_mem_final or "") for clause in selected_clauses)
        for k, tags in option_tags_map.items():
            cur_v = str(final_criteria.get(k, ""))
            match = _OPT_MEM_TAG_RE.search(cur_v)
            if cur_v != orig_criteria.get(k, "") and match:
                survived_tags = _option_memory_clauses(cur_v)
                survived += sum(tag in survived_tags for tag in tags)
                survived_opt_tags[k] = match[0].strip()
        self.memory_survived += survived
        if attempted:
            self.context_injections += 1

        # Store read-only trace for browser UI inspector (`serve_d1_v12.py`)
        self._last_trace[chimp_id] = {
            "regime": bio_regime,
            "attentionChannel": dom_channel,
            "sBio": {
                "energyDeficit": round(_safe_float(bio.get("energyDeficit"), 0.0), 4),
                "cBuf": round(_safe_float(bio.get("cBuf"), 0.0), 4),
                "fastBufDays": round(_safe_float(bio.get("fastBufDays"), 0.0), 4),
                "gutDensity": round(_safe_float(bio.get("gutDensity"), 1.8), 4),
                "cBulk": round(_safe_float(bio.get("cBulk"), 0.0), 4),
                "hindFill": round(_safe_float(bio.get("hindFill"), 0.0), 4),
                "waterDeficit": round(_safe_float(bio.get("waterDeficit"), 0.0), 4),
                "sleepDebt": round(_safe_float(bio.get("sleepDebt"), 0.0), 4),
                "affiliation": round(_safe_float(bio.get("affiliation"), 0.0), 4),
                "stress": round(_safe_float(bio.get("stress"), 0.0), 4),
                "arousal": round(_safe_float(bio.get("arousal"), 0.0), 4),
                "oestrusLatch": bool(bio.get("oestrusLatch", False)),
                "borderStaleness": round(_safe_float(bio.get("borderStaleness"), 0.0), 4),
                "matSep": round(_safe_float(bio.get("matSep"), 0.0), 4),
                "inArborealNest": bool(bio.get("inArborealNest", False)),
            },
            "allostaticLoad": round(bio_state.allostatic_load, 4),
            "pfcWeight": round(bio_state.pfc_weight, 4),
            "amygWeight": round(bio_state.amyg_weight, 4),
            "daPhasic": round(bio_state.da_phasic, 4),
            "wDef": round(w_def, 4),
            "wFor": round(w_for, 4),
            "wSoc": round(w_soc, 4),
            "graphMem": graph_mem_final if isinstance(graph_mem_final, str) else "",
            "optionTags": survived_opt_tags,
            "inputTokens": final_tokens,
            "memorySurvivedBudget": survived == attempted,
        }
        return aug, psi

    def last_trace_info(self, chimp_id: int) -> dict[str, Any]:
        """Return latest read-only bioTrace snapshot for browser UI inspector."""
        tr = self._last_trace.get(chimp_id)
        if tr is not None:
            return dict(tr)
        st = self.bio_layer.get(chimp_id)
        return {
            "regime": st.bio_regime,
            "attentionChannel": st.dominant_attention_channel,
            "sBio": {},
            "allostaticLoad": round(st.allostatic_load, 4),
            "pfcWeight": round(st.pfc_weight, 4),
            "amygWeight": round(st.amyg_weight, 4),
            "daPhasic": round(st.da_phasic, 4),
            "wDef": round(st.w_def, 4),
            "wFor": round(st.w_for, 4),
            "wSoc": round(st.w_soc, 4),
            "graphMem": "",
            "optionTags": {},
            "inputTokens": 0,
            "memorySurvivedBudget": True,
        }

    def is_threat_active(self, chimp_id: int, time_h: float, bio: dict[str, Any]) -> bool:
        """True when a perceived threat or experienced hazardous zone is active."""
        if _perceived_hazard(bio)[0]:
            return True
        zone_key = str(bio.get("zoneKey", "sec:0,0"))
        zp = self._places.get(f"{chimp_id}:zone:{zone_key}")
        return bool(zp is not None and zp.visits > 0 and zp.w_nogo > 0.15 and (time_h - zp.hazard_h) <= self.cfg.hazard_decay_hours)

    def fuse_probabilities(
        self,
        neural_probs: list[float],
        psi: list[float],
        threat_active: bool = False,
        amyg_weight: float | None = None,
    ) -> list[float]:
        """
        Fuse neural probabilities with bounded entity/phenology/SME log-prior `psi` in `mode == 'fusion'`.
        With zero prior experience (`psi == [0.0, ...]`), returns `neural_probs` identically.
        When `amyg_gated_aversive_fusion=True` (optional Stage 3a-Abl), restricts `psi` strictly to
        aversive `<= 0` entries scaled by `sym_lambda * amyg_weight`.
        """
        if len(neural_probs) != len(psi):
            return list(neural_probs)
        if self.cfg.mode != "fusion":
            return list(neural_probs)
        eff_psi = [min(0.0, float(x)) for x in psi] if self.cfg.amyg_gated_aversive_fusion else [float(x) for x in psi]
        if not any(abs(x) > 1e-9 for x in eff_psi):
            return list(neural_probs)
        lam = float(self.cfg.sym_lambda)
        if self.cfg.amyg_gated_aversive_fusion and amyg_weight is not None:
            lam *= _clamp(float(amyg_weight), 0.0, 1.0)
        if lam <= 0.0:
            return list(neural_probs)
        self.fusion_calls += 1
        self.psi_abs_sum += sum(abs(x) for x in eff_psi)
        self.psi_count += len(eff_psi)
        scores = [math.log(max(1e-7, float(p))) + lam * s for p, s in zip(neural_probs, eff_psi)]
        m = max(scores)
        exps = [math.exp(z - m) for z in scores]
        total = sum(exps) or 1.0
        return [e / total for e in exps]

    def record_choice(
        self,
        chimp_id: int,
        time_h: float,
        bio: dict[str, Any],
        chosen_idx: int,
        neural_salience: float | None = None,
    ) -> None:
        """Remember the chimp's chosen option so the next biological delta updates the right entity nodes."""
        if self.cfg.mode == "off":
            return
        opts = bio.get("options") or []
        if not (0 <= chosen_idx < len(opts)):
            return
        self._last_choice[chimp_id] = _LastChoice(
            time_h=time_h,
            phase=str(bio.get("phase", "day")),
            zone_key=str(bio.get("zoneKey", "sec:0,0")),
            option=opts[chosen_idx],
            neural_salience=neural_salience,
        )

    def summary(self) -> dict[str, Any]:
        """Query live LadybugDB counts via Cypher to verify persistence and inspect graph growth."""
        def _count(label: str) -> int:
            res = self.conn.execute(f"MATCH (n:{label}) RETURN COUNT(n)")
            val = int(res.get_next()[0]) if res.has_next() else 0
            res.close()
            return val

        def _rel_count(rel: str) -> int:
            res = self.conn.execute(f"MATCH ()-[r:{rel}]->() RETURN COUNT(r)")
            val = int(res.get_next()[0]) if res.has_next() else 0
            res.close()
            return val

        danger_zones = sum(
            1 for p in self._places.values()
            if p.kind == "zone" and p.hazard_tag == "danger"
        )
        survival_rate = (
            round(self.memory_survived / self.memory_attempted, 4)
            if self.memory_attempted > 0
            else 1.0
        )
        return {
            "mode": self.cfg.mode,
            "places": _count("Place"),
            "species": _count("Species"),
            "peers": _count("Peer"),
            "episodes": _count("Episode"),
            "episodes_direct": self.episodes_direct,
            "episodes_observational": self.episodes_observational,
            "eat_fruit_episodes": self.eat_fruit_episodes,
            "belongs_to_edges": _rel_count("BELONGS_TO"),
            "rel_link_edges": _rel_count("REL_LINK"),
            "danger_zones": danger_zones,
            "sme_matches": self.sme_matches,
            "consolidations": self.consolidations,
            "context_injections": self.context_injections,
            "memory_attempted": self.memory_attempted,
            "memory_survived": self.memory_survived,
            "memory_survived_budget_rate": survival_rate,
            "bio_regime_counts": dict(self.bio_regime_counts),
            "attention_channel_counts": dict(self.attention_channel_counts),
            "fusion_calls": self.fusion_calls,
            "mean_abs_psi": round(self.psi_abs_sum / max(1, self.psi_count), 4),
            "bio_plasticity": self.bio_layer.summary(),
        }

    def close(self) -> None:
        try:
            self._maybe_checkpoint(force=True)
        except Exception:
            pass
        self.conn.close()
        self.db.close()
