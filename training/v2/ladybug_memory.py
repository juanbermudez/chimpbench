"""
Per-Chimp Neurosymbolic World Model backed by LadybugDB (ChimpBench v11).

Reconciled Phase 1 (Subtract) -> Phase 2 (Fix) -> Phase 3 (Build) architecture:
  Subtracted:
    - NO tabular `PolicyRule` string buckets (`context_key_of` deleted).
    - NO zero-shot hardcoded `score_threat` if-else overrides (with 0 episodes, toggling memory
      yields strictly 0.0 logit shift on unseen threats; threat policy is learned by RL).
    - NO 50-node shadow endocrine ODE (paired with lean 4-state `BioPlasticityLayer` reading
      `src/sim/` `BodyPercept` directly).
  Fixed:
    - `_open_trip` x `loopGate()` meal swallowing: credits completed fruit meals when
      `ended == "full"` or `endedAction == "forage"` or `d_energy > 0.01`, and requires
      `t_kind == "tree" and t_id == tr_id` on manual `eat_here` closure.
    - Fight-zone `"danger"` poisoning: spatial zone hazard tags are restricted strictly to
      `_parse_hazard_tag(stimuli)` (`viper`, `stranger`, `predator`), never `got_injured`.
    - Strict post-injection `<= 256` conservative token budget (`estimate_packet_tokens`),
      guaranteeing 0/N packet overflows after LadybugDB augmentation.
  Built:
    - Nodes: `Place` (Euclidean `(x, z)`, `w_go`, `w_nogo`, `w_peak_nogo`, `w_ext`),
             `Species` (botanical phenology generalization; Janmaat et al. 2013),
             `Peer` (individual trust/threat/dominance dossier),
             `Episode` (salient biological experiences with `da_phasic`, `delta_aversive`, `allostatic_load`).
    - Edges: `BELONGS_TO` (`Place -> Species`),
             `REL_LINK` (`Peer -> Peer`: observed local `GROOMED`, `SUPPORTED`, `CHARGED`, `OUTRANKS`),
             `EP_PLACE`, `EP_PEER`.
    - Non-erasing SHY floor (`0.60 * w_peak_nogo`) applied strictly to aversive `w_nogo` traces
      while positive foraging `w_go` decays cleanly on seasonally depleted crowns.
    - Observable Structure-Mapping Engine (SME) over `REL_LINK` (`coalition_proxy_hazard`,
      `volatile_alpha_challenger`) populated strictly from local visible `x.seen` third-party tuples.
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

from bio_memory import BioPlasticityConfig, BioPlasticityLayer, ChimpBioState


PACKET_V2_MAX_TOKENS = 256
_TOK_SPLIT = re.compile(r'[\s,.:;{}\[\]"()]+')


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
    """Deterministically enforce <= max_tokens AFTER LadybugDB context injection without dropping options."""
    if estimate_packet_tokens(packet) <= max_tokens:
        return packet
    state = packet.get("state", {})
    action_q = packet.get("questions", {}).get("action", {})
    crit = action_q.get("criteria", {})

    def _strip_opt_mem() -> bool:
        changed = False
        for k, v in list(crit.items()):
            nv = re.sub(r"\s*\[mem:[^\]]*\]$", "", str(v))
            if nv != v:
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

    steps = [
        lambda: state.pop("mem", None) is not None,
        lambda: state.pop("why", None) is not None,
        lambda: state.pop("doing", None) is not None,
        lambda: (
            state.__setitem__("graph_mem", _trim_str(str(state["graph_mem"]), 48)) or True
            if isinstance(state.get("graph_mem"), str) and len(str(state["graph_mem"])) > 48
            else False
        ),
        _strip_opt_mem,
        lambda: state.pop("graph_mem", None) is not None,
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
        lambda: state.pop("near", None) is not None,
        lambda: (
            state.__setitem__("events", state["events"][:1]) or True
            if isinstance(state.get("events"), list) and len(state["events"]) > 1
            else False
        ),
        lambda: _trim_crit(22),
        lambda: _trim_crit(16),
        # Terminal fallback trims for dense menus (preserving all option keys, never dropping options)
        lambda: state.pop("act", None) is not None,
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


def _is_local_stranger_stimulus(stim: str) -> bool:
    """True only for local stranger/playback encounters (<= 200 m), excluding distant heard-only calls."""
    s = str(stim).lower()
    if not any(tok in s for tok in ("stranger", "playback", "chorus")):
        return False
    m = _DIST_M_RE.search(s)
    if m is not None:
        return float(m.group(1)) <= 200.0
    # Without an explicit distance, exclude generic distant "heard ... stranger" stimuli
    return "heard" not in s


def _parse_hazard_tag(stimuli: list[str], strangers_seen: int = 0) -> str:
    joined = " ".join(str(s) for s in stimuli).lower()
    if "snake" in joined or "viper" in joined or "python" in joined:
        return "viper"
    if "leopard" in joined or "predator" in joined:
        return "predator"
    if strangers_seen > 0 or any(_is_local_stranger_stimulus(str(s)) for s in stimuli):
        return "stranger"
    return ""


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
    """Hyperparameters for ChimpBench v11 entity-relational LadybugDB + lean bio-plasticity memory."""
    mode: str = "context"          # "off" | "context" | "fusion"
    db_path: str = ":memory:"      # ":memory:" for fast parallel rollouts, or file path for persistence
    salience_threshold: float = 0.12
    lr_pos: float = 0.22
    lr_neg: float = 0.42           # asymmetric negativity bias (empty/trauma/hazard sticks harder)
    negativity_boost: float = 1.6
    sym_lambda: float = 0.35       # entity/phenology/SME logit-fusion strength (only active in mode="fusion")
    place_lambda: float = 0.35
    peer_lambda: float = 0.35
    species_lambda: float = 0.25
    sme_lambda: float = 0.40
    max_psi: float = 1.2
    use_neural_salience: bool = False
    empty_revisit_hours: float = 18.0
    phenology_half_life_h: float = 72.0
    hazard_decay_hours: float = 24.0
    shy_nogo_floor_ratio: float = 0.60   # non-erasing SHY floor strictly on aversive w_nogo
    shy_go_decay: float = 0.85           # clean seasonal decay on w_go foraging weights (no floor!)
    max_place_mem_in_prompt: int = 2
    max_packet_tokens: int = PACKET_V2_MAX_TOKENS
    consolidation_interval_h: float = 12.0
    bio_plasticity: bool = True
    bio_cfg: BioPlasticityConfig = field(default_factory=BioPlasticityConfig)

    def __post_init__(self) -> None:
        if isinstance(self.bio_cfg, dict):
            self.bio_cfg = BioPlasticityConfig(**self.bio_cfg)


@dataclass
class _PlaceCache:
    key: str
    chimp_id: int
    entity_id: int
    kind: str
    name: str
    species: str = ""
    x: float = 0.0
    z: float = 0.0
    visits: int = 0
    empty_hits: int = 0
    meal_hits: int = 0
    reliability: float = 0.5
    w_go: float = 0.0
    w_nogo: float = 0.0
    w_peak_nogo: float = 0.0
    w_ext: float = 0.0
    avg_d_drive: float = 0.0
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
    conflict_wins: int = 0
    conflict_losses: int = 0
    trust: float = 0.0
    threat: float = 0.0
    w_nogo: float = 0.0
    w_peak_nogo: float = 0.0
    rank_order: int = 0
    is_alpha: bool = False
    avg_d_drive: float = 0.0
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
        # chimp_id -> (tree_id, tree_name, species, start_h, target_x, target_z)
        self._open_trip: dict[int, tuple[int, str, str, float, float, float]] = {}
        self._last_consolidated_h: dict[int, float] = {}
        self._episode_seq = 0

        # Lean 4-state bio-plasticity layer reading src/sim/ BodyPercept directly (zero duplicate ODEs)
        bio_cfg = BioPlasticityConfig(
            enabled=self.cfg.bio_plasticity and self.cfg.bio_cfg.enabled,
            allostatic_build_tau_h=self.cfg.bio_cfg.allostatic_build_tau_h,
            allostatic_recover_tau_h=self.cfg.bio_cfg.allostatic_recover_tau_h,
            rpe_ema_alpha=self.cfg.bio_cfg.rpe_ema_alpha,
            kappa_threat=self.cfg.bio_cfg.kappa_threat,
            ecb_safe_gain=self.cfg.bio_cfg.ecb_safe_gain,
            ecb_decay_tau_h=self.cfg.bio_cfg.ecb_decay_tau_h,
        )
        self.bio_layer = BioPlasticityLayer(bio_cfg)

        # Telemetry counters
        self.episodes_written = 0
        self.eat_fruit_episodes = 0
        self.consolidations = 0
        self.context_injections = 0
        self.fusion_calls = 0
        self.sme_matches = 0
        self.rel_links_observed = 0
        self.psi_abs_sum = 0.0
        self.psi_count = 0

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
                x DOUBLE,
                z DOUBLE,
                visits INT64,
                empty_hits INT64,
                meal_hits INT64,
                reliability DOUBLE,
                w_go DOUBLE,
                w_nogo DOUBLE,
                w_peak_nogo DOUBLE,
                w_ext DOUBLE,
                avg_d_drive DOUBLE,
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
                conflict_wins INT64,
                conflict_losses INT64,
                trust DOUBLE,
                threat DOUBLE,
                w_nogo DOUBLE,
                w_peak_nogo DOUBLE,
                rank_order INT64,
                is_alpha BOOLEAN,
                avg_d_drive DOUBLE,
                last_h DOUBLE
            );""",
            """CREATE NODE TABLE IF NOT EXISTS Episode(
                id STRING PRIMARY KEY,
                chimp_id INT64,
                time_h DOUBLE,
                phase STRING,
                action_kind STRING,
                target_key STRING,
                d_drive DOUBLE,
                d_energy DOUBLE,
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
                consolidated BOOLEAN
            );""",
            "CREATE REL TABLE IF NOT EXISTS BELONGS_TO(FROM Place TO Species);",
            "CREATE REL TABLE IF NOT EXISTS REL_LINK(FROM Peer TO Peer, chimp_id INT64, rel_type STRING, weight DOUBLE, count INT64, last_h DOUBLE);",
            "CREATE REL TABLE IF NOT EXISTS EP_PLACE(FROM Episode TO Place, valence DOUBLE);",
            "CREATE REL TABLE IF NOT EXISTS EP_PEER(FROM Episode TO Peer, valence DOUBLE);",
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
            "MATCH (p:Place) RETURN p.key, p.chimp_id, p.entity_id, p.kind, p.name, p.species, p.x, p.z, "
            "p.visits, p.empty_hits, p.meal_hits, p.reliability, p.w_go, p.w_nogo, p.w_peak_nogo, p.w_ext, "
            "p.avg_d_drive, p.last_h, p.last_empty_h, p.hazard_score, p.hazard_tag, p.hazard_h"
        )
        while res.has_next():
            r = res.get_next()
            pc = _PlaceCache(
                key=r[0], chimp_id=int(r[1]), entity_id=int(r[2]), kind=r[3], name=r[4], species=str(r[5]),
                x=float(r[6]), z=float(r[7]), visits=int(r[8]), empty_hits=int(r[9]), meal_hits=int(r[10]),
                reliability=float(r[11]), w_go=float(r[12]), w_nogo=float(r[13]), w_peak_nogo=float(r[14]),
                w_ext=float(r[15]), avg_d_drive=float(r[16]), last_h=float(r[17]), last_empty_h=float(r[18]),
                hazard_score=float(r[19]), hazard_tag=str(r[20]), hazard_h=float(r[21]),
            )
            self._places[pc.key] = pc
            self._places_by_chimp.setdefault(pc.chimp_id, set()).add(pc.key)
        res.close()

        res = self.conn.execute(
            "MATCH (s:Species) RETURN s.key, s.chimp_id, s.species, s.fruit_hits, s.empty_hits, s.phenology_score, s.last_h"
        )
        while res.has_next():
            r = res.get_next()
            sc = _SpeciesCache(
                key=r[0], chimp_id=int(r[1]), species=str(r[2]), fruit_hits=int(r[3]),
                empty_hits=int(r[4]), phenology_score=float(r[5]), last_h=float(r[6]),
            )
            self._species[sc.key] = sc
            self._species_by_chimp.setdefault(sc.chimp_id, set()).add(sc.key)
        res.close()

        res = self.conn.execute(
            "MATCH (p:Peer) RETURN p.key, p.chimp_id, p.peer_id, p.name, p.relation, "
            "p.interactions, p.groom_pos, p.conflict_wins, p.conflict_losses, p.trust, "
            "p.threat, p.w_nogo, p.w_peak_nogo, p.rank_order, p.is_alpha, p.avg_d_drive, p.last_h"
        )
        while res.has_next():
            r = res.get_next()
            pr = _PeerCache(
                key=r[0], chimp_id=int(r[1]), peer_id=int(r[2]), name=r[3], relation=r[4],
                interactions=int(r[5]), groom_pos=int(r[6]), conflict_wins=int(r[7]),
                conflict_losses=int(r[8]), trust=float(r[9]), threat=float(r[10]),
                w_nogo=float(r[11]), w_peak_nogo=float(r[12]), rank_order=int(r[13]),
                is_alpha=bool(r[14]), avg_d_drive=float(r[15]), last_h=float(r[16]),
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
                rel_type=str(r[3]), weight=float(r[4]), count=int(r[5]), last_h=float(r[6]),
            )
            self._rel_links[(lk.chimp_id, lk.rel_type, lk.src_peer_id, lk.dst_peer_id)] = lk
            self._rel_links_by_chimp.setdefault(lk.chimp_id, []).append(lk)
        res.close()

        res = self.conn.execute(
            "MATCH (e:Episode) RETURN e.id, e.action_kind"
        )
        max_seq = 0
        ep_count = 0
        fruit_eps = 0
        while res.has_next():
            r = res.get_next()
            ep_count += 1
            if str(r[1]) == "eat_fruit":
                fruit_eps += 1
            parts = str(r[0]).rsplit(":", 1)
            if len(parts) == 2 and parts[1].isdigit():
                max_seq = max(max_seq, int(parts[1]))
        res.close()
        self._episode_seq = max(max_seq, ep_count)
        self.episodes_written = ep_count
        self.eat_fruit_episodes = fruit_eps

    # ------------------------------------------------------------------ Ladybug Persistence Helpers

    def _upsert_place(self, p: _PlaceCache) -> None:
        self._exec(
            """MERGE (n:Place {key: $key})
               SET n.chimp_id = $chimp_id, n.entity_id = $entity_id, n.kind = $kind,
                   n.name = $name, n.species = $species, n.x = $x, n.z = $z,
                   n.visits = $visits, n.empty_hits = $empty_hits, n.meal_hits = $meal_hits,
                   n.reliability = $reliability, n.w_go = $w_go, n.w_nogo = $w_nogo,
                   n.w_peak_nogo = $w_peak_nogo, n.w_ext = $w_ext, n.avg_d_drive = $avg_d_drive,
                   n.last_h = $last_h, n.last_empty_h = $last_empty_h,
                   n.hazard_score = $hazard_score, n.hazard_tag = $hazard_tag,
                   n.hazard_h = $hazard_h""",
            {
                "key": p.key, "chimp_id": p.chimp_id, "entity_id": p.entity_id,
                "kind": p.kind, "name": p.name, "species": p.species, "x": p.x, "z": p.z,
                "visits": p.visits, "empty_hits": p.empty_hits, "meal_hits": p.meal_hits,
                "reliability": p.reliability, "w_go": p.w_go, "w_nogo": p.w_nogo,
                "w_peak_nogo": p.w_peak_nogo, "w_ext": p.w_ext, "avg_d_drive": p.avg_d_drive,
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
                   s.phenology_score = $phenology_score, s.last_h = $last_h""",
            {
                "key": sc.key, "chimp_id": sc.chimp_id, "species": sc.species,
                "fruit_hits": sc.fruit_hits, "empty_hits": sc.empty_hits,
                "phenology_score": sc.phenology_score, "last_h": sc.last_h,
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
                   n.groom_pos = $groom_pos, n.conflict_wins = $conflict_wins,
                   n.conflict_losses = $conflict_losses, n.trust = $trust,
                   n.threat = $threat, n.w_nogo = $w_nogo, n.w_peak_nogo = $w_peak_nogo,
                   n.rank_order = $rank_order, n.is_alpha = $is_alpha,
                   n.avg_d_drive = $avg_d_drive, n.last_h = $last_h""",
            {
                "key": pr.key, "chimp_id": pr.chimp_id, "peer_id": pr.peer_id,
                "name": pr.name, "relation": pr.relation, "interactions": pr.interactions,
                "groom_pos": pr.groom_pos, "conflict_wins": pr.conflict_wins,
                "conflict_losses": pr.conflict_losses, "trust": pr.trust,
                "threat": pr.threat, "w_nogo": pr.w_nogo, "w_peak_nogo": pr.w_peak_nogo,
                "rank_order": pr.rank_order, "is_alpha": pr.is_alpha,
                "avg_d_drive": pr.avg_d_drive, "last_h": pr.last_h,
            },
        )
        self._peers[pr.key] = pr
        self._peers_by_chimp.setdefault(pr.chimp_id, set()).add(pr.key)

    def _record_species_phenology(self, chimp_id: int, species: str, fruiting: bool, time_h: float, place_key: str | None = None) -> None:
        if not species:
            return
        skey = f"{chimp_id}:species:{species}"
        sc = self._species.get(skey) or _SpeciesCache(key=skey, chimp_id=chimp_id, species=species)
        # Apply recency decay toward neutral 0.5 before integrating new observation
        if sc.last_h > -1e8 and time_h > sc.last_h:
            decay = math.exp(-(time_h - sc.last_h) * math.log(2.0) / max(1.0, self.cfg.phenology_half_life_h))
            sc.phenology_score = 0.5 + (sc.phenology_score - 0.5) * decay
        if fruiting:
            sc.fruit_hits += 1
            sc.phenology_score = _clamp(sc.phenology_score + 0.32 * (1.0 - sc.phenology_score), 0.0, 1.0)
        else:
            sc.empty_hits += 1
            sc.phenology_score = _clamp(sc.phenology_score * 0.65, 0.0, 1.0)
        sc.last_h = time_h
        self._upsert_species(sc, place_key=place_key)

    def _effective_species_phenology(self, chimp_id: int, species: str, time_h: float) -> tuple[float, int]:
        if not species:
            return 0.5, 0
        sc = self._species.get(f"{chimp_id}:species:{species}")
        if sc is None or (sc.fruit_hits + sc.empty_hits) == 0:
            return 0.5, 0
        age_h = max(0.0, time_h - sc.last_h)
        decay = math.exp(-age_h * math.log(2.0) / max(1.0, self.cfg.phenology_half_life_h))
        eff = 0.5 + (sc.phenology_score - 0.5) * decay
        return eff, sc.fruit_hits + sc.empty_hits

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

    # ------------------------------------------------------------------ Biological Experience Encoding

    def observe_outcome(self, chimp_id: int, time_h: float, bio: dict[str, Any], *, stage: str | None = None) -> None:
        """
        Ingest realized biological outcomes and strictly local third-party observations into LadybugDB.
        Updates `Place`, `Species`, `Peer`, `REL_LINK`, `Episode`, and the lean 4-state `BioPlasticityLayer`.
        """
        if self.cfg.mode == "off":
            return

        # Skip same-tick Stage-2 continuations (no bioDelta): Stage-1 already updated bio_layer,
        # third-party REL_LINKs, safe_reexposure extinction, and bout outcomes on this exact tick.
        eff_stage = stage or str(bio.get("menuStage", ""))
        if eff_stage == "target" and not bio.get("bioDelta"):
            return

        # 0. Ingest strictly local visible third-party interactions into Peer + REL_LINK
        tp_events = bio.get("thirdPartyEvents")
        if tp_events:
            self.ingest_third_party_events(chimp_id, time_h, tp_events)

        stimuli = bio.get("stimuli") or []
        strangers_seen = int(bio.get("strangersSeen", 0) or 0)
        htag = _parse_hazard_tag(stimuli, strangers_seen=strangers_seen)
        live_htag = htag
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
        d_water = _safe_float(delta.get("dWater"), 0.0)
        d_sleep = _safe_float(delta.get("dSleep"), 0.0)
        d_injury = _safe_float(delta.get("dInjury"), 0.0)
        d_stress = _safe_float(delta.get("dStress"), 0.0)
        d_vig = _safe_float(delta.get("dVigilance"), 0.0)
        d_dom = _safe_float(delta.get("dDominance"), 0.0)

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

        got_injured = d_injury < -0.02
        conflict = bio.get("lastConflict")
        conflict_lost = bool(conflict and conflict.get("won") is False)
        conflict_won = bool(conflict and conflict.get("won") is True)

        # Phase 2 Fix #4: Fix `_open_trip` x `loopGate()` meal swallowing!
        # Under kernelGate=1, loopGate() auto-converts arrived `go_to_food(tree)` into `forage(tree)` until
        # satiated (`ended == "full"`, `endedAction == "forage"`, or positive `d_energy > 0.01`).
        trip_auto_foraged = (
            t_kind == "tree"
            and act_kind == "go_to_food"
            and not got_injured
            and ended not in ("crop-finished", "not-possible", "lost")
            and (ended == "full" or ended_action == "forage" or d_energy > 0.01)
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
                tpc.visits += 1
                tpc.last_h = time_h
                if d_energy > 0.01 or d_water > 0.008:
                    tpc.meal_hits += 1
                    tpc.reliability = _clamp(tpc.reliability + 0.35 * (1.0 - tpc.reliability), 0.0, 1.0)
                    tpc.w_go = _clamp(tpc.w_go + self.cfg.lr_pos * (1.0 + 0.3 * bio_state.g_hipp), 0.0, 2.0)
                    self._upsert_place(tpc)
                    self._record_species_phenology(chimp_id, tpc.species, True, time_h, place_key=trip_pk)
                else:
                    tpc.empty_hits += 1
                    tpc.last_empty_h = time_h
                    tpc.reliability = _clamp(tpc.reliability * 0.50, 0.0, 1.0)
                    tpc.w_go = _clamp(tpc.w_go * 0.45, 0.0, 2.0)
                    self._upsert_place(tpc)
                    self._record_species_phenology(chimp_id, tpc.species, False, time_h, place_key=trip_pk)
            elif time_h - tr_h > 2.5:
                del self._open_trip[chimp_id]

        if trip_arrived_pending:
            return

        if act_kind in ("drink", "keep_with_party") and ended == "arrived" and not got_injured and -0.15 < d_drive < 0.0:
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
                    or (not got_injured and ended_action == "forage" and d_energy <= 0.01)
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
                    or (d_energy <= -0.005 and d_drive <= 0.01)
                )
            )
        good_meal = trip_auto_foraged or (
            t_kind == "tree" and act_kind == "eat_here" and (d_energy > 0.015 or (d_energy > 0.005 and d_water > 0.005))
        )
        if trip_auto_foraged:
            # Auto-foraged fruit trip via loopGate() IS an eat_fruit outcome!
            sym_act = "eat_fruit"

        good_drink = act_kind == "drink" and d_water > 0.02
        good_nest = act_kind == "nest" and (d_sleep > 0.02 or last.phase in ("dusk", "night"))
        good_rejoin = act_kind == "keep_with_party" and d_vig > 0.03
        good_greet = act_kind == "greet_or_appease" and d_dom > 0.03
        good_groom = t_kind == "chimp" and act_kind in ("groom", "make_up") and (d_stress > 0.015 or d_drive > 0.04)
        good_escape = act_kind in ("escape", "avoid_strangers") and bool(live_htag) and not got_injured

        raw_val = math.tanh(d_drive * 1.5)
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
            abs(d_drive) * 1.3 + 0.35 * bio_state.delta_aversive + (0.50 if event_flag else 0.0),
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
                        name=t_name or f"tree#{t_id}", species=t_species, x=opt_x, z=opt_z,
                    )
                    if not pc.species and t_species:
                        pc.species = t_species
                    pc.x = opt_x
                    pc.z = opt_z
                    pc.visits += 1
                    pc.last_h = time_h
                    pc.avg_d_drive = pc.avg_d_drive + 0.3 * (d_drive - pc.avg_d_drive)
                    if empty_crown:
                        pc.empty_hits += 1
                        pc.last_empty_h = time_h
                        ate_before_crop_finished = (ended == "crop-finished" and d_energy > 0.01)
                        if ate_before_crop_finished:
                            # Chimp ate a real fruit meal before emptying the crown: mark this specific crown
                            # depleted for revisit avoidance, but record fruiting=True for conspecific phenology!
                            pc.meal_hits += 1
                            self._upsert_place(pc)
                            self._record_species_phenology(chimp_id, pc.species, True, time_h, place_key=place_key)
                        else:
                            pc.reliability = _clamp(pc.reliability * 0.55, 0.0, 1.0)
                            pc.w_go = _clamp(pc.w_go * 0.50, 0.0, 2.0)
                            self._upsert_place(pc)
                            self._record_species_phenology(chimp_id, pc.species, False, time_h, place_key=place_key)
                    elif good_meal:
                        pc.meal_hits += 1
                        pc.reliability = _clamp(pc.reliability + 0.30 * (1.0 - pc.reliability), 0.0, 1.0)
                        pc.w_go = _clamp(pc.w_go + self.cfg.lr_pos * (1.0 + 0.3 * bio_state.g_hipp), 0.0, 2.0)
                        self._upsert_place(pc)
                        self._record_species_phenology(chimp_id, pc.species, True, time_h, place_key=place_key)
                    else:
                        target_rel = 1.0 if valence >= 0 else 0.0
                        pc.reliability = _clamp(pc.reliability + 0.15 * (target_rel - pc.reliability), 0.0, 1.0)
                        self._upsert_place(pc)

        elif t_kind == "chimp" and t_id >= 0:
            peer_key = f"{chimp_id}:peer:{t_id}"
            pr = self._peers.get(peer_key) or _PeerCache(
                key=peer_key, chimp_id=chimp_id, peer_id=t_id,
                name=t_name or f"chimp#{t_id}", relation=str(opt.get("relation", "community")),
                rank_order=int(opt.get("rankOrder", 0)), is_alpha=bool(opt.get("isAlpha", False)),
            )
            pr.interactions += 1
            pr.last_h = time_h
            pr.avg_d_drive = pr.avg_d_drive + 0.3 * (d_drive - pr.avg_d_drive)
            if good_groom:
                pr.groom_pos += 1
                pr.trust = _clamp(pr.trust + self.cfg.lr_pos * (1.0 - pr.trust), -1.0, 1.0)
            if got_injured or conflict_lost:
                pr.conflict_losses += 1
                pr.threat = _clamp(pr.threat + self.cfg.lr_neg * (1.0 - pr.threat), 0.0, 1.0)
                pr.trust = _clamp(pr.trust - 0.35, -1.0, 1.0)
                pr.w_nogo = _clamp(pr.w_nogo + self.cfg.lr_neg * (0.5 + 0.5 * bio_state.g_amyg), 0.0, 2.0)
                pr.w_peak_nogo = max(pr.w_peak_nogo, pr.w_nogo)
            elif conflict_won:
                pr.conflict_wins += 1
                pr.threat = _clamp(pr.threat * 0.7, 0.0, 1.0)
            elif valence > 0.1:
                pr.trust = _clamp(pr.trust + 0.12 * valence, -1.0, 1.0)
            self._upsert_peer(pr)

        # Phase 2 Fix #4: Restrict spatial zone hazard tags STRICTLY to `_parse_hazard_tag(stimuli)`!
        # NEVER tag a core feeding/resting sector as `"danger"` from intraspecific `got_injured`.
        if htag:
            place_key = z_key
            zp = self._places.get(z_key) or _PlaceCache(
                key=z_key, chimp_id=chimp_id, entity_id=0, kind="zone",
                name=zone_key, x=bio_x, z=bio_z,
            )
            zp.visits += 1
            zp.last_h = time_h
            zp.hazard_score = _clamp(max(zp.hazard_score, 0.65) + 0.25 * max(0.2, bio_state.delta_aversive), 0.0, 1.0)
            zp.hazard_tag = htag
            zp.hazard_h = time_h
            zp.w_nogo = _clamp(zp.w_nogo + self.cfg.lr_neg * max(0.35, bio_state.delta_aversive), 0.0, 2.0)
            zp.w_peak_nogo = max(zp.w_peak_nogo, zp.w_nogo)
            zp.w_ext = max(0.0, zp.w_ext * 0.5)  # Renewal/reinstatement upon real threat re-encounter
            self._upsert_place(zp)

        # 3. Write Episode node + causal entity edges into LadybugDB
        if salience < self.cfg.salience_threshold:
            return

        self._episode_seq += 1
        ep_id = f"ep:{chimp_id}:{self._episode_seq}"
        target_key = place_key or peer_key or f"{chimp_id}:zone:{last.zone_key}"
        self._exec(
            """CREATE (:Episode {
                id: $id, chimp_id: $chimp_id, time_h: $time_h, phase: $phase,
                action_kind: $action_kind, target_key: $target_key,
                d_drive: $d_drive, d_energy: $d_energy, d_water: $d_water,
                d_injury: $d_injury, d_stress: $d_stress, d_vigilance: $d_vigilance,
                d_dominance: $d_dominance, da_phasic: $da_phasic,
                delta_aversive: $delta_aversive, allostatic_load: $allostatic_load,
                valence: $valence, salience: $salience,
                neural_salience: $neural_salience, consolidated: false
            });""",
            {
                "id": ep_id, "chimp_id": chimp_id, "time_h": time_h, "phase": last.phase,
                "action_kind": sym_act, "target_key": target_key,
                "d_drive": d_drive, "d_energy": d_energy, "d_water": d_water,
                "d_injury": d_injury, "d_stress": d_stress, "d_vigilance": d_vig,
                "d_dominance": d_dom, "da_phasic": bio_state.da_phasic,
                "delta_aversive": bio_state.delta_aversive,
                "allostatic_load": bio_state.allostatic_load,
                "valence": valence, "salience": salience, "neural_salience": n_sal,
            },
        )
        self.episodes_written += 1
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

    # ------------------------------------------------------------------ Sleep Consolidation (Non-Erasing Hazard SHY)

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
        Overnight hippocampal -> entity-graph consolidation via Ladybug Cypher:
          1. Aggregates unconsolidated Episode -> Place / Peer evidence via Cypher.
          2. Applies non-erasing SHY floor (`0.60 * w_peak_nogo`) STRICTLY to aversive `w_nogo`
             hazard traces (retaining viper/predator avoidance across 30+ nights).
          3. Allows positive foraging `w_go` and seasonal crown reliability to decay cleanly
             with zero floor lock-in so depleted crowns are abandoned naturally.
          4. Recovers `allostatic_load` in the lean bio-plasticity layer.
        """
        updated = 0
        res = self.conn.execute(
            """MATCH (e:Episode)-[:EP_PLACE]->(p:Place)
               WHERE e.chimp_id = $cid AND e.consolidated = false
               RETURN p.key, COUNT(e), AVG(e.valence), AVG(e.salience)""",
            {"cid": chimp_id},
        )
        place_rows = []
        while res.has_next():
            place_rows.append(res.get_next())
        res.close()

        for p_key, cnt, avg_val, avg_sal in place_rows:
            pc = self._places.get(str(p_key))
            if pc is not None and int(cnt) >= 1:
                if float(avg_val) >= 0:
                    pc.w_go = _clamp(pc.w_go + 0.10 * float(avg_val) * float(avg_sal) * math.log1p(int(cnt)), 0.0, 2.0)
                elif pc.kind == "zone" and pc.hazard_tag:
                    # Non-erasing aversive w_nogo applies STRICTLY to real ecological hazard zones,
                    # NEVER to seasonally depleted fruit trees!
                    pc.w_nogo = _clamp(pc.w_nogo + 0.12 * abs(float(avg_val)) * float(avg_sal), 0.0, 2.0)
                    pc.w_peak_nogo = max(pc.w_peak_nogo, pc.w_nogo)
                elif pc.kind == "tree":
                    pc.w_go = _clamp(pc.w_go * 0.80, 0.0, 2.0)
                updated += 1

        self._exec(
            "MATCH (e:Episode) WHERE e.chimp_id = $cid AND e.consolidated = false SET e.consolidated = true;",
            {"cid": chimp_id},
        )

        # Selective SHY synaptic downscaling:
        #   - w_nogo (aversive/hazard): non-erasing floor at `shy_nogo_floor_ratio * w_peak_nogo` (0.60)
        #   - w_go (foraging habit): clean decay (`shy_go_decay = 0.85`), NO non-erasing floor!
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

    # ------------------------------------------------------------------ Retrieval & Entity-Relational Fusion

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
          2. Uses Euclidean `(x, z)` distances and `Species` phenology generalization for concrete tree options.
          3. Runs observable SME (`coalition_proxy_hazard`, `volatile_alpha_challenger`) over `REL_LINK`.
          4. On two-stage Stage-1 (`stage == 'kind'`), never corrupts multi-target activity kinds (`groupSize > 1`)
             with single `group[0]` entity priors/tags; concrete target memory is applied on Stage-2 (`stage == 'target'`)
             or single-target Stage-1 options (`groupSize == 1`).
          5. Enforces `estimate_packet_tokens(aug) <= max_packet_tokens` (256) AFTER injection.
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

        # Learned spatial hazard exists ONLY from PRIOR experienced hazard episodes (`hazard_h < time_h`),
        # NEVER zero-shot on the current unseen tick!
        learned_zone_nogo = 0.0
        learned_zone_tag = ""
        if (
            zone_place is not None
            and zone_place.visits > 0
            and zone_place.w_nogo > 0.05
            and zone_place.hazard_h < time_h - 1e-6
        ):
            eff_nogo = max(0.0, zone_place.w_nogo - 0.55 * zone_place.w_ext)
            if eff_nogo > 0.05:
                learned_zone_nogo = eff_nogo
                learned_zone_tag = zone_place.hazard_tag

        aug = deepcopy(packet)
        criteria = aug["questions"]["action"]["criteria"]
        keys = list(criteria.keys())
        psi = [0.0] * n_opts
        injected_any = False

        for i, opt in enumerate(opts):
            if i >= len(keys):
                break
            ckey = keys[i]
            act_kind = str(opt.get("kind", "other"))
            t_kind = str(opt.get("targetKind", "self"))
            t_id = int(opt.get("targetId", -1))
            t_species = _extract_species(opt)

            score_place = 0.0
            score_species = 0.0
            score_peer = 0.0
            score_sme = 0.0
            tags: list[str] = []

            # On Stage-1 (`kind`), multi-target kinds (`groupSize > 1`) are generic categories whose
            # concrete entities will be selected in Stage-2; never slap `group[0]` entity priors onto them!
            group_size = int(opt.get("groupSize", 2 if (is_kind_stage and t_kind in ("tree", "chimp")) else 1))
            concrete_target = (not is_kind_stage) or (group_size <= 1)

            # A. Tree Place memory + Euclidean route weighting + Species phenology generalization
            if concrete_target and t_kind == "tree" and t_id >= 0:
                pc = self._places.get(f"{chimp_id}:tree:{t_id}")
                dist_m = _safe_float(opt.get("distM"), 0.0)
                if dist_m <= 0.0 and pc is not None:
                    dist_m = math.hypot(pc.x - cur_x, pc.z - cur_z)
                elif dist_m <= 0.0 and opt.get("targetX") is not None and opt.get("targetZ") is not None:
                    dist_m = math.hypot(_safe_float(opt.get("targetX"), cur_x) - cur_x, _safe_float(opt.get("targetZ"), cur_z) - cur_z)
                # Distance utility weighting (Normand & Boesch 2009: Euclidean route cost)
                route_scale = 1.0 / (1.0 + max(0.0, dist_m) / 400.0)

                if pc is not None and pc.visits > 0:
                    empty_age = time_h - pc.last_empty_h
                    if pc.empty_hits > 0 and empty_age <= self.cfg.empty_revisit_hours and pc.last_empty_h >= pc.last_h - 0.1:
                        score_place -= 0.85
                        tags.append(f"EMPTY {max(1, round(empty_age))}h")
                    elif pc.meal_hits > 0:
                        score_place += (0.45 * (pc.reliability - 0.35) + 0.25 * pc.w_go) * (0.65 + 0.35 * route_scale)
                        tags.append(f"+{pc.meal_hits}m {int(pc.reliability * 100)}%")
                elif t_species:
                    # Generalize from conspecific Species phenology dossier (Janmaat et al. 2013)
                    pheno, sp_n = self._effective_species_phenology(chimp_id, t_species, time_h)
                    if sp_n >= 1 and abs(pheno - 0.5) >= 0.08:
                        score_species += 0.55 * (pheno - 0.5) * (0.65 + 0.35 * route_scale)
                        tags.append(f"sp:{int(pheno * 100)}%")

            # B. Peer relationship memory + Observable SME over REL_LINK
            elif concrete_target and t_kind == "chimp" and t_id >= 0:
                pr = self._peers.get(f"{chimp_id}:peer:{t_id}")
                if pr is not None and pr.interactions > 0:
                    eff_threat = max(pr.threat, 0.5 * pr.w_nogo)
                    if act_kind in ("groom", "keep_with_party", "make_up", "share_food", "play"):
                        score_peer += 0.55 * pr.trust - 0.35 * eff_threat
                    elif act_kind in ("greet_or_appease", "avoid_strangers"):
                        score_peer += 0.55 * eff_threat
                    elif act_kind in ("contest", "back_ally_or_defend"):
                        score_peer -= 0.60 * eff_threat
                    if eff_threat >= 0.35:
                        tags.append(f"rival -{int(eff_threat * 100)}%")
                    elif pr.trust >= 0.25:
                        tags.append(f"ally +{int(pr.trust * 100)}%")

                # SME Schema 1: coalition_proxy_hazard (rival's ally D vs neutral E)
                proxy_score, rival_id = self.sme_proxy_hazard_score(chimp_id, t_id, focal_rank=focal_rank)
                if proxy_score >= 0.70:
                    self.sme_matches += 1
                    if act_kind in ("contest", "play"):
                        score_sme -= 0.65 * proxy_score
                    elif act_kind in ("greet_or_appease", "avoid_strangers"):
                        score_sme += 0.55 * proxy_score
                    elif act_kind in ("groom", "keep_with_party"):
                        score_sme -= 0.25 * proxy_score
                    rival_pr = self._peers.get(f"{chimp_id}:peer:{rival_id}") if rival_id is not None else None
                    rlabel = rival_pr.name if rival_pr else f"#{rival_id}"
                    tags.append(f"proxy:{rlabel}")

                # SME Schema 2: volatile_alpha_challenger
                vol_score = self.sme_volatile_challenger_score(chimp_id, t_id)
                if vol_score >= 0.70:
                    self.sme_matches += 1
                    if act_kind in ("contest",):
                        score_sme -= 0.40 * vol_score
                    elif act_kind in ("greet_or_appease", "avoid_strangers"):
                        score_sme += 0.35 * vol_score
                    tags.append("volatile")

            # C. Learned spatial hazard memory (ONLY from prior experienced episodes — NEVER zero-shot!)
            if learned_zone_nogo > 0.0 and act_kind in ("eat_here", "rest", "groom", "play"):
                score_place -= 0.45 * learned_zone_nogo * (0.6 + 0.4 * bio_state.g_amyg)
                tags.append(f"mem:{learned_zone_tag}")

            # Combine strictly learned entity/phenology/SME scores (NO hardcoded zero-shot threat rules!)
            raw_psi = (
                float(self.cfg.place_lambda) * score_place
                + float(self.cfg.species_lambda) * score_species
                + float(self.cfg.peer_lambda) * score_peer
                + float(self.cfg.sme_lambda) * score_sme
            )
            # Continuous striatal/amygdala modulation only scales non-zero learned memories (0 * anything == 0)
            if abs(raw_psi) > 1e-9 and self.cfg.bio_plasticity:
                raw_psi *= 0.85 + 0.30 * bio_state.g_str
            psi[i] = _clamp(raw_psi, -self.cfg.max_psi, self.cfg.max_psi)

            if tags:
                criteria[ckey] = f"{criteria[ckey]} [mem: {'; '.join(tags[:2])}]"
                injected_any = True

        # D. Compact entity/spatial summary in state.graph_mem (strictly from real experiences!)
        graph_lines: list[str] = []
        best_trees = sorted(
            (
                self._places[pk]
                for pk in self._places_by_chimp.get(chimp_id, ())
                if pk in self._places and self._places[pk].kind == "tree" and self._places[pk].meal_hits > 0
            ),
            key=lambda p: (
                (p.reliability + 0.25 * p.w_go) / (1.0 + math.hypot(p.x - cur_x, p.z - cur_z) / 500.0),
                p.meal_hits,
                -abs(time_h - p.last_h),
            ),
            reverse=True,
        )[: self.cfg.max_place_mem_in_prompt]
        if best_trees:
            t_str = ", ".join(
                f"{p.name}(+{p.meal_hits},{int(round(math.hypot(p.x - cur_x, p.z - cur_z)))}m)"
                for p in best_trees
            )
            graph_lines.append(f"known:{t_str}")

        # Top fruiting species learned by this chimp
        best_sp = sorted(
            (
                (self._effective_species_phenology(chimp_id, self._species[sk].species, time_h)[0], self._species[sk])
                for sk in self._species_by_chimp.get(chimp_id, ())
                if sk in self._species and self._species[sk].fruit_hits > 0
            ),
            key=lambda pair: pair[0],
            reverse=True,
        )[:1]
        if best_sp and best_sp[0][0] >= 0.62:
            graph_lines.append(f"ripe:{best_sp[0][1].species}({int(best_sp[0][0] * 100)}%)")

        if learned_zone_nogo > 0.0 and learned_zone_tag and zone_place is not None:
            age_h = max(0, round(time_h - zone_place.hazard_h))
            graph_lines.append(f"hazard:{learned_zone_tag}({age_h}h ago)")

        if graph_lines:
            aug["state"]["graph_mem"] = "; ".join(graph_lines)
            injected_any = True

        # Strict post-injection <= 256 conservative token guard (0% overflow guaranteed!)
        enforce_packet_token_budget(aug, max_tokens=self.cfg.max_packet_tokens)

        if injected_any:
            self.context_injections += 1
        return aug, psi

    def is_threat_active(self, chimp_id: int, time_h: float, bio: dict[str, Any]) -> bool:
        """True when a local threat stimulus (excluding distant heard-only calls) or experienced hazardous zone is active."""
        stimuli = bio.get("stimuli") or []
        strangers_seen = int(bio.get("strangersSeen", 0) or 0)
        if _parse_hazard_tag(stimuli, strangers_seen=strangers_seen):
            return True
        zone_key = str(bio.get("zoneKey", "sec:0,0"))
        zp = self._places.get(f"{chimp_id}:zone:{zone_key}")
        return bool(zp is not None and zp.visits > 0 and zp.w_nogo > 0.15 and (time_h - zp.hazard_h) <= self.cfg.hazard_decay_hours)

    def fuse_probabilities(
        self,
        neural_probs: list[float],
        psi: list[float],
        threat_active: bool = False,
    ) -> list[float]:
        """
        Fuse neural probabilities with bounded entity/phenology/SME log-prior `psi` in `mode == 'fusion'`.
        With zero prior experience (`psi == [0.0, ...]`), returns `neural_probs` identically.
        """
        if len(neural_probs) != len(psi):
            return list(neural_probs)
        if self.cfg.mode != "fusion":
            return list(neural_probs)
        if not any(abs(x) > 1e-9 for x in psi):
            return list(neural_probs)
        lam = float(self.cfg.sym_lambda)
        if lam <= 0.0:
            return list(neural_probs)
        self.fusion_calls += 1
        self.psi_abs_sum += sum(abs(x) for x in psi)
        self.psi_count += len(psi)
        scores = [math.log(max(1e-7, float(p))) + lam * float(s) for p, s in zip(neural_probs, psi)]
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
        return {
            "mode": self.cfg.mode,
            "places": _count("Place"),
            "species": _count("Species"),
            "peers": _count("Peer"),
            "episodes": _count("Episode"),
            "eat_fruit_episodes": self.eat_fruit_episodes,
            "belongs_to_edges": _rel_count("BELONGS_TO"),
            "rel_link_edges": _rel_count("REL_LINK"),
            "danger_zones": danger_zones,
            "sme_matches": self.sme_matches,
            "consolidations": self.consolidations,
            "context_injections": self.context_injections,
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
