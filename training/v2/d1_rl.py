"""
Closed-loop Homeostatic Soft-Target MPO trainer & evaluator for LiquidAI d1-Omni + Ladybug v11 World Model.

Reconciled Phase 1 (Subtract) -> Phase 2 (Fix) -> Phase 3 (Build) training & eval pipeline:
  - Score-blind two-stage menu parity (`flatMenu=False`, matching production `src/drive/loop.ts`),
    full-population lockstep (`minAge=0`, `burnInDays=0`), and zero wait-rest/collision batching (`batchWindowTicks=0`).
  - Zero action-conditioned `rare_action_boost` and zero `max_train_samples=2048` data discard (trains on 100% of rollout).
  - Unfused, un-tempered neural probabilities (`pi_theta`) stored in `tr.probs` (and tempered `action_probs`
    in `behavior_probs`) for off-policy-safe full-menu Q-critic / zero-Jensen-drift MPO updates.
  - Semi-MDP continuous-time physiological critic using per-tick bout integrals (`boutIntegral`),
    physically scaled energy deficit + `hindFill` fiber load, undiluted terminal `death_pen`,
    terminal value bootstrapping, full demographic/environmental/distance covariates, and
    strictly grouped 5-fold CV by `(world_idx, chimp_id)` (or `world_idx`).
  - Tightened `0.002` monotonic rollback deadband.
  - Strictly disjoint Dev / Threat / Sealed v11 (10 fresh prime seeds) evaluation splits.
"""
from __future__ import annotations

import argparse
import hashlib
from dataclasses import asdict
from hashlib import sha256
import json
import math
import os
from pathlib import Path
import random
import shutil
import subprocess
import time
from typing import Any

import numpy as np

from d1_omni_backend import BaseD1Backend, D1OmniBackend, MockD1OmniBackend
from endor_rl import compute_bout_advantages, mpo_soft_target
from env_bridge import REPO_ROOT, RolloutResult, Transition, VecEnvBridge, collect_rollout
from ladybug_memory import LadybugMemoryConfig, LadybugWorldModel, PACKET_V2_MAX_TOKENS, estimate_packet_tokens


DEV_SEEDS = [48, 7, 13, 29]
DEV_SEEDS_6 = [48, 7, 13, 29, 31, 37]
THREAT_CLEAN_10 = [41, 43, 53, 59, 61, 67, 71, 73, 79, 83]
THREAT_SEEDS = THREAT_CLEAN_10
PROBE = list(range(301, 311))
VAL = list(range(5001, 5011))
E_BENCH_CALIBRATION = [48, 7, 21, 5, 11]
DECLARED_SEED_OVERLAP = sorted(set(DEV_SEEDS_6) & set(E_BENCH_CALIBRATION))
# Retired legacy 3-seed split (reused across v8-v10; never use for fresh sealed claims)
LEGACY_RETIRED_SEEDS_7D = [101, 107, 113]
SEALED_SEEDS_V11 = [211, 223, 227, 229, 233, 239, 241, 251, 257, 263]
SEALED_SEEDS_7D = SEALED_SEEDS_V11
RESERVED_SEEDS = {
    1111, 1212, 1313, 1414, 1515, *range(1717, 2627, 101),
    707, 808, 909, 1013, 1014, 5303, 5404, 5505, 5606, 5707,
    *range(7004, 7024), *range(8101, 8506, 101), *range(8606, 9011, 101), *range(9202, 9607, 101),
    606, 1010, 1616, 5101, 5202, 7001, 7002, 7003, 9101,
}
DRIVE_REFUSED_SEEDS = {3613, 4111, 4222, 3457, 3823, 4333, 4444, 3011, 3643, 3701, 3187, 3079, 3517}
REFUSED_SEEDS = RESERVED_SEEDS | DRIVE_REFUSED_SEEDS
FT_CONTEXT_SEEDS = {*range(1001, 1013), 2001, 2002, *range(3001, 3005)}
TRAIN_SEEDS = tuple(seed for seed in range(1001, 5000) if seed not in REFUSED_SEEDS | FT_CONTEXT_SEEDS)
SMOKE_FIXTURE_SEEDS = tuple(seed for seed in range(9001, 9101) if seed not in REFUSED_SEEDS)


def g6_seeds(commitment: str, reveal: bytes) -> list[int]:
    if sha256(reveal).hexdigest() != commitment:
        raise ValueError("G6 reveal does not match its SHA-256 commitment")
    seeds: list[int] = []
    counter = 0
    while len(seeds) < 10:
        digest = sha256(b"chimpbench-g6:" + counter.to_bytes(8, "big") + reveal).digest()
        seed = int.from_bytes(digest[:4], "big")
        if seed >= 10_001 and seed not in REFUSED_SEEDS and seed not in seeds:
            seeds.append(seed)
        counter += 1
    return seeds


def allocate_training_seeds(offset: int, iters: int, worlds_per_iter: int, *, smoke: bool = False) -> list[tuple[int, ...]]:
    pool = SMOKE_FIXTURE_SEEDS[6:] if smoke else TRAIN_SEEDS
    end = offset + iters * worlds_per_iter
    if offset < 0 or iters < 0 or worlds_per_iter < 1 or end > len(pool):
        raise ValueError("Training seed allocation exceeds its pool")
    return [pool[i:i + worlds_per_iter] for i in range(offset, end, worlds_per_iter)]


def temper_probs(probs: list[float], temperature: float) -> list[float]:
    """Compute exact tempered categorical distribution p_T(a) proportional to p(a)^(1/T)."""
    if len(probs) <= 1:
        return [1.0] if len(probs) == 1 else []
    if temperature <= 1e-6:
        best = max(range(len(probs)), key=probs.__getitem__)
        out = [1e-6] * len(probs)
        out[best] = 1.0 - 1e-6 * (len(probs) - 1)
        return out
    if abs(float(temperature) - 1.0) <= 1e-6:
        s = sum(max(1e-8, float(p)) for p in probs) or 1.0
        return [max(1e-8, float(p)) / s for p in probs]
    inv_t = 1.0 / float(temperature)
    logs = [math.log(max(1e-8, float(p))) * inv_t for p in probs]
    m = max(logs)
    ws = [math.exp(z - m) for z in logs]
    total = sum(ws) or 1.0
    return [w / total for w in ws]


def sample_with_temperature(probs: list[float], temperature: float, rng: random.Random) -> int:
    if len(probs) <= 1:
        return 0
    if temperature <= 1e-6:
        return max(range(len(probs)), key=probs.__getitem__)
    ws = temper_probs(probs, temperature)
    r = rng.random()
    acc = 0.0
    for i, w in enumerate(ws):
        acc += w
        if r <= acc:
            return i
    return len(probs) - 1


class MemoryAugmentedPolicy:
    """
    Stateful rollout policy pairing a d1-Omni backend with ONE partitioned LadybugWorldModel
    (keying every individual chimp by world_idx * 100000 + chimp_id).
    Stores UNFUSED, UN-TEMPERED neural probabilities (`pi_theta`) in `tr.probs` and exact
    tempered sampling probabilities (`behavior_probs`) for off-policy-safe MPO updates.
    """

    def __init__(
        self,
        backend: BaseD1Backend,
        mem_cfg: LadybugMemoryConfig,
        temperature: float = 0.8,
        seed: int = 42,
        persist_dir: Path | None = None,
    ) -> None:
        self.backend = backend
        self.mem_cfg = mem_cfg
        self.temperature = temperature
        self.seed = seed
        self.rng = random.Random(seed)
        self.persist_dir = persist_dir
        self._wm: LadybugWorldModel | None = None
        self._worlds_seen: set[int] = set()
        self.last_batch_records: list[dict[str, Any]] = []
        self.max_packet_tokens: int = 0
        self.stage1_token_sum: int = 0
        self.stage1_token_n: int = 0
        self.stage2_token_sum: int = 0
        self.stage2_token_n: int = 0

    def _model(self) -> LadybugWorldModel:
        if self._wm is None:
            cfg = LadybugMemoryConfig(**asdict(self.mem_cfg))
            if self.persist_dir is not None and cfg.mode != "off":
                self.persist_dir.mkdir(parents=True, exist_ok=True)
                cfg.db_path = str(self.persist_dir / "chimp_world_model.lbdb")
            self._wm = LadybugWorldModel(cfg)
        return self._wm

    @staticmethod
    def _scoped_id(world_idx: int, chimp_id: int) -> int:
        return int(world_idx) * 100000 + int(chimp_id)

    def _record_packet_tokens(self, stage: str | None, tok_n: int) -> None:
        if tok_n > self.max_packet_tokens:
            self.max_packet_tokens = tok_n
        if str(stage or "") == "target":
            self.stage2_token_sum += tok_n
            self.stage2_token_n += 1
        else:
            self.stage1_token_sum += tok_n
            self.stage1_token_n += 1

    def reset_world(self, *, persist_path: Path | None = None, seed: int | None = None) -> None:
        """Close and reset LadybugWorldModel & BioPlasticityLayer cleanly with zero cross-world leakage."""
        self.close()
        self.max_packet_tokens = 0
        self.stage1_token_sum = 0
        self.stage1_token_n = 0
        self.stage2_token_sum = 0
        self.stage2_token_n = 0
        if persist_path is not None:
            self.persist_dir = None
            self.mem_cfg = LadybugMemoryConfig(**{**asdict(self.mem_cfg), "db_path": str(persist_path)})
        if seed is not None:
            self.rng = random.Random(seed)
        else:
            self.rng = random.Random(self.seed)

    def decide_single_with_trace(
        self,
        world_seed: int,
        chimp_id: int,
        stage: str,
        time_h: float,
        packet: dict[str, Any],
        bio_meta: dict[str, Any] | None,
        decision_key: str | None = None,
    ) -> dict[str, Any]:
        keys = list(packet["questions"]["action"]["criteria"])
        item = {
            "worldIdx": 0,
            "worldSeed": world_seed,
            "chimpId": chimp_id,
            "stage": stage,
            "timeH": time_h,
            "packet": packet,
            "bioMeta": bio_meta,
            "decisionKey": decision_key,
        }
        [(chosen, neural)] = self([item])
        record = self.last_batch_records[0]
        return {
            "index": chosen,
            "choice": keys[chosen],
            "probabilities": record["action_probs"],
            "neural_probabilities": neural,
            "inputTokens": estimate_packet_tokens(item["packet"]),
            "bioTrace": self._wm.last_trace_info(chimp_id) if self._wm is not None and bio_meta is not None else {},
        }

    def __call__(self, batch: list[dict[str, Any]]) -> list[tuple[int, list[float]]]:
        if not batch:
            return []

        aug_packets: list[dict[str, Any]] = []
        psis: list[list[float]] = []

        # 1. Ingest biological outcomes from previous bout & query each chimp's Ladybug subgraph
        for item in batch:
            if not item["packet"]["questions"]["action"]["criteria"]:
                raise ValueError("Packet action.criteria is empty")
        for item in batch:
            w_idx = int(item.get("worldIdx", item.get("epIdx", 0)))
            c_id = self._scoped_id(w_idx, int(item["chimpId"]))
            time_h = float(item.get("timeH", 0.0))
            pkt = item["packet"]
            bio = item.get("bioMeta")
            item_stage = item.get("stage")

            if self.mem_cfg.mode != "off" and bio is not None:
                self._worlds_seen.add(w_idx)
                wm = self._model()
                wm.observe_outcome(c_id, time_h, bio, stage=item_stage)
                aug_pkt, psi = wm.augment_packet_and_prior(c_id, time_h, pkt, bio, stage=item_stage)
                aug_packets.append(aug_pkt)
                psis.append(psi)
            else:
                aug_packets.append(pkt)
                psis.append([0.0] * int(item.get("numOptions", len(pkt["questions"]["action"]["criteria"]))))
            tok_n = estimate_packet_tokens(aug_packets[-1])
            self._record_packet_tokens(item_stage, tok_n)

        # 2. Batched d1-omni inference (plus optional multi-question salience gate)
        include_sal = self.mem_cfg.mode != "off" and self.mem_cfg.use_neural_salience
        neural_probs_list, sal_list = self.backend.predict_action_batch(aug_packets, include_salience_q=include_sal)

        # 3. Optional entity/SME fusion for action selection; store UNFUSED UN-TEMPERED neural probs (`pi_theta`) in tr.probs!
        decisions: list[tuple[int, list[float]]] = []
        self.last_batch_records = []
        for idx, (item, aug_pkt, n_probs, psi) in enumerate(zip(batch, aug_packets, neural_probs_list, psis)):
            w_idx = int(item.get("worldIdx", item.get("epIdx", 0)))
            c_id = self._scoped_id(w_idx, int(item["chimpId"]))
            time_h = float(item.get("timeH", 0.0))
            bio = item.get("bioMeta")
            sal = sal_list[idx] if sal_list is not None else None

            if self.mem_cfg.mode == "fusion":
                wm = self._model()
                threat_act = bool(bio is not None and wm.is_threat_active(c_id, time_h, bio))
                amyg_w = wm.bio_layer.get(c_id, str((bio or {}).get("stage", "adult"))).amyg_weight
                action_probs = wm.fuse_probabilities(n_probs, psi, threat_active=threat_act, amyg_weight=amyg_w)
            else:
                action_probs = n_probs

            # Off-policy-safe:
            #   - `tr.probs` stores UNFUSED, UN-TEMPERED neural policy `pi_theta = n_probs` so zero-advantage
            #     MPO targets satisfy exact stationarity `q == pi_theta` (no runaway temperature-sharpening collapse
            #     and zero symbolic `psi` leakage into neural targets).
            #   - `behavior_probs` stores the exact sampling distribution `mu = temper_probs(action_probs, T)` so
            #     training applies bounded importance weighting `clip(pi_theta(a) / mu(a), 0.2, 2.0)`.
            behavior_probs = temper_probs(action_probs, self.temperature)
            key = item.get("decisionKey")
            if key:
                digest = hashlib.sha256(f"chimpbench-v12:{key}".encode("utf-8")).digest()
                rng = random.Random(int.from_bytes(digest, "big"))
            else:
                rng = self.rng
            chosen = sample_with_temperature(action_probs, self.temperature, rng)
            if self.mem_cfg.mode != "off" and bio is not None:
                self._model().record_choice(c_id, time_h, bio, chosen, neural_salience=sal)

            # Mutate item["packet"] in-place so env_bridge records the exact augmented packet d1-omni saw
            item["packet"] = aug_pkt
            decisions.append((chosen, list(n_probs)))
            self.last_batch_records.append({
                "neural_probs": list(n_probs),
                "behavior_probs": behavior_probs,
                "action_probs": action_probs,
                "sym_prior": psi,
                "neural_salience": sal,
            })

        return decisions

    def graph_summary(self) -> dict[str, Any]:
        mean_s1 = round(self.stage1_token_sum / max(1, self.stage1_token_n), 2) if self.stage1_token_n else 0.0
        mean_s2 = round(self.stage2_token_sum / max(1, self.stage2_token_n), 2) if self.stage2_token_n else 0.0
        if self._wm is None:
            return {
                "mode": self.mem_cfg.mode, "worlds": 0, "places": 0, "species": 0,
                "peers": 0, "episodes": 0, "episodes_direct": 0, "episodes_observational": 0,
                "eat_fruit_episodes": 0, "danger_zones": 0, "sme_matches": 0,
                "consolidations": 0, "memory_attempted": 0, "memory_survived": 0,
                "memory_survived_budget_rate": 1.0,
                "bio_regime_counts": {"calm_forage": 0, "energy_deficit": 0, "social_need": 0, "acute_threat": 0},
                "attention_channel_counts": {"defensive": 0, "foraging": 0, "social": 0},
                "max_packet_tokens": self.max_packet_tokens,
                "mean_packet_tokens_stage1": mean_s1,
                "mean_packet_tokens_stage2": mean_s2,
            }
        s = self._wm.summary()
        s["worlds"] = len(self._worlds_seen)
        s["max_packet_tokens"] = self.max_packet_tokens
        s["mean_packet_tokens_stage1"] = mean_s1
        s["mean_packet_tokens_stage2"] = mean_s2
        return s

    def close(self) -> None:
        if self._wm is not None:
            self._wm.close()
            self._wm = None
        self._worlds_seen.clear()


_TELEMETRY_COUNT_FIELDS: dict[str, frozenset[str]] = {
    "foraging": frozenset({"repeatTreeVisits"}),
    "social": frozenset({"reconciliationsCount", "consolationsCount", "callerJoinsCount"}),
    "territorial": frozenset({
        "patrolBoutsStarted", "igeVisualCount", "igeAuditoryOnlyCount",
        "intergroupAggressionCount", "intergroupKillingsCount",
    }),
    "hunting": frozenset({
        "colobusEncounters", "huntsInitiated", "totalCaptures",
        "meatShareEvents", "meatBegEvents",
    }),
    "matingAndRepro": frozenset({"copulationsTotal"}),
    "ontogeny": frozenset({"unweanedInfantCount", "infantNightNurseBouts", "observationalForageEvents"}),
}

_TELEMETRY_SCHEMA_DEFAULTS: dict[str, dict[str, Any]] = {
    "foraging": {
        "fruitShareTotal": 0.0, "fruitShareDrupe": 0.0, "fruitShareFig": 0.0, "fallbackShare": 0.0,
        "meanDistinctTreesPerChimpDay": 0.0, "meanRevisitIntervalH": 0.0, "repeatTreeVisits": 0,
        "dawnPreSunriseFruitShare": 0.0, "meanRelReserve": 0.0, "meanFastBufferDays": 0.0,
        "meanGutFill": 0.0, "meanGutDensityKcalG": 0.0, "meanHindFill": 0.0,
        "nightArborealNestShare": 0.0, "nightGroundRestShare": 0.0, "drinkEventsPerChimpDay": 0.0,
    },
    "social": {
        "meanPartySizeAll": 0.0, "meanPartySizeAdultMale": 0.0, "meanPartySizeAdultFemale": 0.0,
        "meanPartyAdultMales": 0.0, "shareTicksMalesGe3": 0.0, "femaleSolitaryShare": 0.0,
        "fissionFusionTransitionsPerChimpDay": 0.0, "groomShareBySex": {"male": 0.0, "female": 0.0},
        "groomReciprocityCorr": 0.0, "pantGruntsPerDay": 0.0, "pantGruntTop3MaleShare": 0.0,
        "displaysPerMaleDay": 0.0, "contactAggressionShare": 0.0, "reconciliationsCount": 0,
        "consolationsCount": 0, "pantHootsPerMaleHour": 0.0, "callerJoinsCount": 0,
        "meanAffiliation": 0.0, "meanStress": 0.0,
    },
    "territorial": {
        "patrolBoutsStarted": 0, "patrolsPerCommunityWeek": 0.0, "patrolMeanAdultMales": 0.0,
        "patrolMeanDurationMin": 0.0, "patrolIncursionShare": 0.0, "patrolBorderCallRate": 0.0,
        "coreCallRate": 0.0, "igeVisualCount": 0, "igeAuditoryOnlyCount": 0,
        "igeSmallPartyRetreatRate": 0.0, "igeLargePartyApproachRate": 0.0,
        "intergroupAggressionCount": 0, "intergroupKillingsCount": 0,
    },
    "hunting": {
        "colobusEncounters": 0, "huntsInitiated": 0, "huntsPerCommunityWeek": 0.0,
        "huntAttemptPerEncounter": 0.0, "huntSuccessRate": 0.0, "totalCaptures": 0,
        "meanHuntersPerHunt": 0.0, "meatShareEvents": 0, "meatBegEvents": 0, "meatEatersPerCapture": 0.0,
    },
    "matingAndRepro": {
        "swollenParousFemaleDays": 0.0, "copulationsTotal": 0, "copulationsPerSwollenDay": 0.0,
        "mateGuardHours": 0.0, "consortHours": 0.0, "maleMeanArousalSwollenDay": 0.0,
        "maleMeanArousalNoSwollenDay": 0.0, "maleForageShareSwollenDay": 0.0,
        "maleForageShareNoSwollenDay": 0.0, "lactatingMeanDailyKm": 0.0,
        "adultMaleMeanDailyKm": 0.0, "lactatingMeanStress": 0.0,
    },
    "ontogeny": {
        "unweanedInfantCount": 0, "infantSuckleShareDay": 0.0, "infantSolidForageShareDay": 0.0,
        "infantNightNurseBouts": 0, "infantMeanDistToMotherM": 0.0, "infantShareWithin5mMother": 0.0,
        "motherGroomOwnInfantShare": 0.0, "juvenilePlayShareDay": 0.0, "juvenileForageShareDay": 0.0,
        "observationalForageEvents": 0,
    },
}


def aggregate_telemetry(
    stats: list[dict[str, Any]],
    graph_summary: dict[str, Any] | None = None,
    critic_stats: dict[str, Any] | None = None,
) -> dict[str, Any]:
    """
    Strictly read-only Tier-C aggregator for `WorldTelemetryV12` (§5.2).
    NEVER enters rewards, critic advantages, memory scoring, or dev promotion gates.
    Produces complete non-NaN 6-domain ecological dashboard + `systemHealth`.
    """
    per_world = [
        s["telemetry"] for s in (stats or [])
        if isinstance(s, dict) and isinstance(s.get("telemetry"), dict)
    ]
    out: dict[str, Any] = {}
    for domain, defaults in _TELEMETRY_SCHEMA_DEFAULTS.items():
        dom_out: dict[str, Any] = {}
        count_keys = _TELEMETRY_COUNT_FIELDS.get(domain, frozenset())
        for k, default_val in defaults.items():
            if isinstance(default_val, dict):
                sub_out: dict[str, float] = {}
                for sk in default_val:
                    vals = [
                        _safe_float((w.get(domain) or {}).get(k, {}).get(sk), 0.0)
                        for w in per_world
                        if isinstance((w.get(domain) or {}).get(k), dict)
                    ]
                    sub_out[sk] = round(sum(vals) / len(vals), 4) if vals else 0.0
                dom_out[k] = sub_out
            elif k in count_keys:
                vals_i = [
                    int(round(_safe_float((w.get(domain) or {}).get(k), 0.0)))
                    for w in per_world
                    if isinstance(w.get(domain), dict) and k in w[domain]
                ]
                dom_out[k] = int(sum(vals_i))
            else:
                vals_f = [
                    _safe_float((w.get(domain) or {}).get(k), 0.0)
                    for w in per_world
                    if isinstance(w.get(domain), dict) and k in w[domain]
                ]
                dom_out[k] = round(sum(vals_f) / len(vals_f), 4) if vals_f else 0.0
        out[domain] = dom_out

    gs = graph_summary or {}
    cs = critic_stats or {}
    bio_sum = gs.get("bio_plasticity") if isinstance(gs.get("bio_plasticity"), dict) else {}

    reg_counts = gs.get("bio_regime_counts") if isinstance(gs.get("bio_regime_counts"), dict) else {}
    reg_tot = sum(int(reg_counts.get(k, 0)) for k in ("calm_forage", "energy_deficit", "social_need", "acute_threat"))
    reg_shares = {
        k: round(int(reg_counts.get(k, 0)) / reg_tot, 4) if reg_tot > 0 else (1.0 if k == "calm_forage" else 0.0)
        for k in ("calm_forage", "energy_deficit", "social_need", "acute_threat")
    }

    ch_counts = gs.get("attention_channel_counts") if isinstance(gs.get("attention_channel_counts"), dict) else {}
    ch_tot = sum(int(ch_counts.get(k, 0)) for k in ("defensive", "foraging", "social"))
    ch_shares = {
        k: round(int(ch_counts.get(k, 0)) / ch_tot, 4) if ch_tot > 0 else (1.0 if k == "foraging" else 0.0)
        for k in ("defensive", "foraging", "social")
    }

    adv_grp = cs.get("mean_adv_by_group") if isinstance(cs.get("mean_adv_by_group"), dict) else {}
    out["systemHealth"] = {
        "maxPacketTokens": int(gs.get("max_packet_tokens", 0)),
        "meanPacketTokensStage1": round(_safe_float(gs.get("mean_packet_tokens_stage1"), 0.0), 2),
        "meanPacketTokensStage2": round(_safe_float(gs.get("mean_packet_tokens_stage2"), 0.0), 2),
        "memorySurvivedBudgetRate": round(_safe_float(gs.get("memory_survived_budget_rate"), 1.0), 4),
        "bioRegimeShares": reg_shares,
        "dominantAttentionChannelShares": ch_shares,
        "ladybugPlaces": int(gs.get("places", 0)),
        "ladybugSyncSpecies": int(gs.get("species", 0)),
        "ladybugPeers": int(gs.get("peers", 0)),
        "ladybugEpisodesDirect": int(gs.get("episodes_direct", gs.get("episodes", 0))),
        "ladybugEpisodesObservational": int(gs.get("episodes_observational", 0)),
        "ladybugSmeMatches": int(gs.get("sme_matches", 0)),
        "meanAllostaticLoadByStage": dict(bio_sum.get("mean_allostatic_load_by_stage") or {}),
        "meanPfcWeight": round(_safe_float(bio_sum.get("mean_pfc_weight"), 0.0), 4),
        "meanAmygWeight": round(_safe_float(bio_sum.get("mean_amyg_weight"), 0.0), 4),
        "meanGAmyg": round(_safe_float(bio_sum.get("mean_g_amyg"), 0.0), 4),
        "meanDaPhasic": round(_safe_float(bio_sum.get("mean_da_phasic"), 0.0), 4),
        "criticR2": round(_safe_float(cs.get("critic_r2"), 0.0), 4),
        "initCorr": round(_safe_float(cs.get("init_corr"), 0.0), 4),
        "meanAdvByGroup": {
            "adultMale": round(_safe_float(adv_grp.get("adultMale", cs.get("male_mean_adv", 0.0)), 0.0), 4),
            "lactating": round(_safe_float(adv_grp.get("lactating", cs.get("lactating_mean_adv", 0.0)), 0.0), 4),
            "infant": round(_safe_float(adv_grp.get("infant", 0.0), 0.0), 4),
            "juvenile": round(_safe_float(adv_grp.get("juvenile", 0.0), 0.0), 4),
        },
    }
    return out


def _finite_metric(value: Any) -> bool:
    return type(value) in (int, float) and math.isfinite(value)


def passes_v12_viability(
    dev: dict[str, Any],
    *,
    strict_bio: bool = True,
    max_abs_init_corr: float | None = None,
    require_init_corr: bool = False,
    check_memory_survival: bool = True,
) -> tuple[bool, str]:
    required = {"deaths": (0, 0), "fallbacks": (0, 0), "waiting_rest_share": (0, 0),
                "tier1_score": (-math.inf, math.inf)}
    if strict_bio:
        required.update(day_groom=(0.020, 1), mean_daily_km=(1.35, math.inf),
                        night_nest_share=(0.65, 1), energy_deficit=(0, 0.05), water_deficit=(0, 0.08))
    for metric, (lo, hi) in required.items():
        value = dev.get(metric)
        if not _finite_metric(value) or not lo <= value <= hi:
            return False, f"{metric}={value}"

    waits = dev.get("waiting_rest_ticks_by_world")
    worlds = dev.get("worlds")
    if (type(worlds) is not int or worlds < 1 or not isinstance(waits, list)
            or len(waits) != worlds or any(type(ticks) is not int or ticks != 0 for ticks in waits)):
        return False, "waitingRestTicks must be zero in every world"
    if dev.get("tier_b_world_metrics_complete") is not True:
        return False, "missing or non-finite Tier-B world metric"

    graph = dev.get("graph")
    if not isinstance(graph, dict) or graph.get("mode") not in ("off", "context", "fusion"):
        return False, "missing graph mode"
    max_tok = graph.get("max_packet_tokens")
    if not _finite_metric(max_tok) or not 0 <= max_tok <= PACKET_V2_MAX_TOKENS:
        return False, f"max_packet_tokens={max_tok}"
    if check_memory_survival and graph["mode"] != "off":
        attempted = graph.get("memory_attempted")
        survived = graph.get("memory_survived_budget_rate")
        if not _finite_metric(attempted) or attempted < 0:
            return False, f"memory_attempted={attempted}"
        if not _finite_metric(survived) or not 0 <= survived <= 1 or (attempted > 0 and survived < 0.90):
            return False, f"memory_survived_budget_rate={survived}"
    if require_init_corr or max_abs_init_corr is not None:
        if not _finite_metric(max_abs_init_corr) or abs(max_abs_init_corr) > 0.05:
            return False, f"init_corr={max_abs_init_corr}"
    return True, "ok"


def passes_v12_promotion(
    candidate: dict[str, Any],
    incumbent: dict[str, Any],
    init_corr: float | None,
    *,
    smoke: bool = False,
) -> tuple[bool, str]:
    viable, reason = passes_v12_viability(candidate, strict_bio=not smoke, max_abs_init_corr=init_corr,
                                         require_init_corr=True)
    if not viable:
        return False, reason
    seeds = list(SMOKE_FIXTURE_SEEDS[:2]) if smoke else DEV_SEEDS_6
    scores = []
    for result in (candidate, incumbent):
        by_seed = result.get("per_seed_tier1")
        if (result.get("seeds") != seeds or not isinstance(by_seed, list) or len(by_seed) != len(seeds)
                or not all(_finite_metric(value) for value in by_seed)):
            return False, "missing or non-finite paired Tier-B scores"
        scores.append(by_seed)
    delta = np.subtract(*scores)
    mean_delta = float(delta.mean())
    se = float(delta.std(ddof=1) / math.sqrt(len(delta)))
    wins = int(np.count_nonzero(delta > 0))
    if wins >= (2 if smoke else 5) and (mean_delta >= 0.010 or mean_delta > 2 * se):
        return True, "ok"
    return False, f"paired wins={wins}/{len(seeds)}, delta={mean_delta:.4f}, SE={se:.4f}"


def aggregate_stats(stats: list[dict[str, Any]]) -> dict[str, Any]:
    if not stats:
        return {}
    n = len(stats)
    total_dec = sum(int(s.get("decisions", 0)) for s in stats)
    total_fb = sum(int(_safe_float(s.get("fallbacks"))) for s in stats)
    day = [s["daytimeShares"] if isinstance(s.get("daytimeShares"), dict) else {} for s in stats]
    death_details: list[dict[str, Any]] = []
    for s in stats:
        for dd in s.get("deathDetails") or []:
            death_details.append({"seed": s.get("seed"), **dd})
    return {
        "worlds": n,
        "deaths": sum(int(_safe_float(s.get("deaths"))) for s in stats),
        "death_details": death_details,
        "decisions": total_dec,
        "fallbacks": total_fb,
        "fallback_rate": round(total_fb / max(1, total_dec + total_fb), 5),
        "waiting_rest_share": round(sum(_safe_float(s.get("waitingRestShare")) for s in stats) / n, 5),
        "waiting_rest_ticks_by_world": [s.get("waitingRestTicks") for s in stats],
        "tier_b_world_metrics_complete": all(
            all(_finite_metric(s.get(key)) for key in (
                "deaths", "fallbacks", "waitingRestShare", "tier1Score", "meanDailyKm",
                "nightNestShare", "meanEnergyDeficit", "meanWaterDeficit",
            ))
            and all(type(s[key]) is int and s[key] >= 0 for key in ("deaths", "fallbacks"))
            and _finite_metric(shares.get("groom"))
            for s, shares in zip(stats, day)
        ),
        "mean_reward": round(sum(float(s["meanReward"]) for s in stats) / n, 4),
        "mean_daily_km": round(sum(_safe_float(s.get("meanDailyKm")) for s in stats) / n, 3),
        "straightness": round(sum(float(s["pathStraightness"]) for s in stats) / n, 3),
        "night_nest_share": round(sum(_safe_float(s.get("nightNestShare")) for s in stats) / n, 3),
        "fruit_share": round(sum(float(s.get("fruitShare", 0.0)) for s in stats) / n, 3),
        "mean_party_size": round(sum(float(s.get("meanPartySize", 1.0)) for s in stats) / n, 3),
        "energy_deficit": round(sum(_safe_float(s.get("meanEnergyDeficit")) for s in stats) / n, 4),
        "water_deficit": round(sum(_safe_float(s.get("meanWaterDeficit")) for s in stats) / n, 4),
        "day_forage": round(sum(_safe_float(shares.get("forage")) for shares in day) / n, 3),
        "day_travel": round(sum(_safe_float(shares.get("travel")) for shares in day) / n, 3),
        "day_groom": round(sum(_safe_float(shares.get("groom")) for shares in day) / n, 3),
        "day_rest_only": round(sum(_safe_float(shares.get("restOnly", shares.get("restInclGroom"))) for shares in day) / n, 3),
        "day_rest": round(sum(_safe_float(shares.get("restInclGroom")) for shares in day) / n, 3),
        "tier1_score": round(sum(_safe_float(s.get("tier1Score")) for s in stats) / n, 4),
        "seeds": [s.get("seed") for s in stats],
        "per_seed_tier1": [s.get("tier1Score") for s in stats],
        "dev6_calibration_overlap": DECLARED_SEED_OVERLAP,
    }


def run_dev_eval(
    backend: BaseD1Backend,
    mem_cfg: LadybugMemoryConfig,
    seeds: list[int] = DEV_SEEDS,
    burn_in_days: float = 0.0,
    horizon_days: float = 1.0,
    min_age: float = 0.0,
    temperature: float = 0.8,
    batch_window_ticks: int = 0,
    flat_menu: bool = False,
    persist_dir: Path | None = None,
    v12_disambiguate: bool = False,
    base_max_tokens: int = 256,
    include_telemetry_v12: bool = False,
) -> dict[str, Any]:
    t0 = time.monotonic()
    cfg: dict[str, Any] = {
        "seeds": seeds,
        "burnInDays": burn_in_days,
        "horizonDays": horizon_days,
        "minAge": min_age,
        "includeTensor": False,
        "includePacket": True,
        "includeBioMeta": True,
        "phaseMenu": False,
        "flatMenu": flat_menu,
        "maxBatchSize": 256,
        "batchWindowTicks": 0,
    }
    if v12_disambiguate:
        cfg["v12Disambiguate"] = True
    if base_max_tokens != 256:
        cfg["baseMaxTokens"] = int(base_max_tokens)
    if include_telemetry_v12:
        cfg["includeTelemetryV12"] = True
    policy = MemoryAugmentedPolicy(backend, mem_cfg, temperature=temperature, seed=101, persist_dir=persist_dir)
    try:
        with VecEnvBridge(cfg) as bridge:
            rollout = collect_rollout(bridge, policy)
        agg = aggregate_stats(rollout.stats)
        graph_sum = policy.graph_summary()
        agg["graph"] = graph_sum
        if include_telemetry_v12:
            agg["telemetry"] = aggregate_telemetry(rollout.stats, graph_summary=graph_sum)
        agg["elapsed_sec"] = round(time.monotonic() - t0, 2)
        agg["transitions"] = len(rollout.transitions)
        return agg
    finally:
        policy.close()


DEFAULT_CRITIC_COST_WEIGHTS: dict[str, float] = {
    "energy_deficit": 2.4,
    "deficit_drive": 1.4,
    "need_kcal": 0.6,
    "hind_fiber": 0.8,
    "water": 2.8,
    "sleep": 2.2,
    "thermal": 1.0,
    "injury": 4.0,
    "loneliness": 1.1,
    "stress": 0.7,
    "vigilance": 1.2,
    "dominance": 1.0,
    "night_exposed": 0.75,
}

# ChimpBench v12 strictly non-negative conserved-physics critic cost weights (§3.1A verbatim)
V12_CRITIC_COST_WEIGHTS: dict[str, float] = {
    "energy_deficit": 2.40,
    "deficit_drive": 0.0,
    "need_kcal": 0.0,
    "c_buf": 0.50,
    "c_bulk": 0.65,
    "hind_fiber": 0.65,
    "hind_deadband": 0.70,
    "water": 2.80,
    "sleep": 2.20,
    "thermal": 1.00,
    "injury": 4.00,
    "loneliness": 1.10,
    "stress": 0.70,
    "affil_def": 0.45,
    "vigilance": 1.20,
    "sub_tension": 0.45,
    "arousal_tension": 0.45,
    "proceptive": 0.30,
    "border_staleness": 0.25,
    "mat_sep": 1.30,
    "guard_sep": 0.70,
    "night_exposed": 0.90,
}


def _safe_float(val: Any, default: float = 0.0) -> float:
    if val is None:
        return default
    try:
        f = float(val)
        return f if math.isfinite(f) else default
    except (TypeError, ValueError):
        return default


def _f(d: dict[str, Any] | None, key: str, default: float = 0.0) -> float:
    if not d:
        return default
    return _safe_float(d.get(key, default), default)


def _i(d: dict[str, Any] | None, key: str, default: int = 0) -> int:
    return int(_f(d, key, float(default)))


def _v12_c_buf(bio: dict[str, Any]) -> float:
    if bio.get("cBuf") is not None:
        return max(0.0, _f(bio, "cBuf", 0.0))
    if bio.get("fastBufDays") is not None:
        return max(0.0, 1.25 - _f(bio, "fastBufDays", 1.25)) ** 2
    return 0.0


def _v12_c_bulk(bio: dict[str, Any]) -> float:
    if bio.get("cBulk") is not None:
        return max(0.0, _f(bio, "cBulk", 0.0))
    if bio.get("gutDensity") is not None:
        gut_fill = max(0.0, _f(bio, "gutFill", 0.0))
        rho = max(0.0, _f(bio, "gutDensity", 1.80))
        return max(0.0, gut_fill - 0.50) * max(0.0, 1.0 - rho / 1.25)
    return 0.0


def compute_v12_instant_cost_rate(
    bio: dict[str, Any],
    w_cfg: dict[str, float] | None = None,
) -> float:
    """
    ChimpBench v12 strictly non-negative per-tick instantaneous cost rate c(s_bio) >= 0.0 (§3.1A).
    Mirrors `vec-env.ts` BoutAcc identically at snapshots so alive cost can never flip negative
    relative to V_terminal(dead) = 0.
    """
    w = {**V12_CRITIC_COST_WEIGHTS, **(w_cfg or {})}
    hind_db = max(0.0, _safe_float(w.get("hind_deadband", 0.70), 0.70))

    en_def = max(0.0, _f(bio, "energyDeficit", 0.0))
    def_drv = max(0.0, _f(bio, "deficit", 0.0))
    need_norm = max(0.0, _f(bio, "needKcal", 0.0)) / 1500.0
    c_buf = _v12_c_buf(bio)
    c_bulk = _v12_c_bulk(bio)
    c_hind = max(0.0, _f(bio, "hindFill", 0.0) - hind_db)
    w_def = max(0.0, _f(bio, "waterDeficit", 0.0))
    slp = max(0.0, _f(bio, "sleepDebt", 0.0))
    thm = max(0.0, _f(bio, "thermalDebt", 0.0))
    inj = max(0.0, _f(bio, "injury", 0.0))
    lon = max(0.0, _f(bio, "loneliness", 0.0) - 0.15)
    st = max(0.0, _f(bio, "stress", 0.0))
    affil = max(0.0, min(1.0, _f(bio, "affiliation", 0.0)))
    c_affil = max(0.0, 0.35 - affil)
    vig = max(0.0, _f(bio, "vigilanceDebt", 0.0))
    sub_t = max(0.0, _f(bio, "subTension", 0.0)) if bio.get("subTension") is not None else max(0.0, _f(bio, "dominanceTerm", 0.0))
    arous_t = max(0.0, _f(bio, "arousalTension", 0.0))
    proc_t = max(0.0, _f(bio, "proceptiveTension", 0.0))
    brd_s = max(0.0, _f(bio, "borderStaleness", 0.0))
    msep = max(0.0, _f(bio, "matSep", 0.0))
    gsep = max(0.0, _f(bio, "guardSep", 0.0))

    if bio.get("inArborealNest") is not None:
        in_nest = bool(bio["inArborealNest"])
    else:
        cur_act = bio.get("currentAction") or bio.get("endedAction")
        in_nest = cur_act == "nest"
    if bio.get("daylight") is not None:
        is_dark = _f(bio, "daylight", 1.0) <= 0.03
    else:
        is_dark = str(bio.get("phase") or "day") == "night"
    night_exp = 1.0 if (is_dark and not in_nest) else 0.0

    total = (
        max(0.0, _safe_float(w.get("energy_deficit", 2.40), 2.40)) * en_def
        + max(0.0, _safe_float(w.get("deficit_drive", 0.0), 0.0)) * def_drv
        + max(0.0, _safe_float(w.get("need_kcal", 0.0), 0.0)) * need_norm
        + max(0.0, _safe_float(w.get("c_buf", 0.50), 0.50)) * c_buf
        + max(0.0, _safe_float(w.get("c_bulk", 0.65), 0.65)) * c_bulk
        + max(0.0, _safe_float(w.get("hind_fiber", 0.65), 0.65)) * c_hind
        + max(0.0, _safe_float(w.get("water", 2.80), 2.80)) * w_def
        + max(0.0, _safe_float(w.get("sleep", 2.20), 2.20)) * slp
        + max(0.0, _safe_float(w.get("thermal", 1.00), 1.00)) * thm
        + max(0.0, _safe_float(w.get("injury", 4.00), 4.00)) * inj
        + max(0.0, _safe_float(w.get("loneliness", 1.10), 1.10)) * lon
        + max(0.0, _safe_float(w.get("stress", 0.70), 0.70)) * st
        + max(0.0, _safe_float(w.get("affil_def", 0.45), 0.45)) * c_affil
        + max(0.0, _safe_float(w.get("vigilance", 1.20), 1.20)) * vig
        + max(0.0, _safe_float(w.get("sub_tension", 0.45), 0.45)) * sub_t
        + max(0.0, _safe_float(w.get("arousal_tension", 0.45), 0.45)) * arous_t
        + max(0.0, _safe_float(w.get("proceptive", 0.30), 0.30)) * proc_t
        + max(0.0, _safe_float(w.get("border_staleness", 0.25), 0.25)) * brd_s
        + max(0.0, _safe_float(w.get("mat_sep", 1.30), 1.30)) * msep
        + max(0.0, _safe_float(w.get("guard_sep", 0.70), 0.70)) * gsep
        + max(0.0, _safe_float(w.get("night_exposed", 0.90), 0.90)) * night_exp
    )
    return max(0.0, total)


def compute_v12_bout_cost_rate(
    bio: dict[str, Any],
    bi: dict[str, Any] | None,
    w_cfg: dict[str, float] | None = None,
) -> tuple[float, float]:
    """
    ChimpBench v12 per-bout mean cost rate (strictly >= 0.0) and duration `dt_h` from `boutIntegral`,
    falling back seamlessly to `compute_v12_instant_cost_rate(bio, w_cfg)` when `boutIntegral` is absent.
    """
    w = {**V12_CRITIC_COST_WEIGHTS, **(w_cfg or {})}
    hind_db = max(0.0, _safe_float(w.get("hind_deadband", 0.70), 0.70))
    dt_bi = _f(bi, "dtH", 0.0) if isinstance(bi, dict) else 0.0
    if isinstance(bi, dict) and dt_bi > 1e-6:
        dt = dt_bi
        en_rate = max(0.0, _f(bi, "energyDefH", 0.0) / dt)
        def_rate = max(0.0, _f(bi, "deficitH", 0.0) / dt) if bi.get("deficitH") is not None else max(0.0, _f(bio, "deficit", 0.0))
        need_rate = (max(0.0, _f(bi, "needKcalH", 0.0) / dt) / 1500.0) if bi.get("needKcalH") is not None else (max(0.0, _f(bio, "needKcal", 0.0)) / 1500.0)
        c_buf_rate = max(0.0, _f(bi, "cBufH", 0.0) / dt) if bi.get("cBufH") is not None else _v12_c_buf(bio)
        c_bulk_rate = max(0.0, _f(bi, "cBulkH", 0.0) / dt) if bi.get("cBulkH") is not None else _v12_c_bulk(bio)
        if bi.get("cHindH") is not None:
            c_hind_rate = max(0.0, _f(bi, "cHindH", 0.0) / dt)
        else:
            c_hind_rate = max(0.0, (_f(bi, "hindFillH", 0.0) / dt) - hind_db)
        w_rate = max(0.0, _f(bi, "waterDefH", 0.0) / dt)
        slp_rate = max(0.0, _f(bi, "sleepDebtH", 0.0) / dt)
        thm_rate = max(0.0, _f(bi, "thermalDebtH", 0.0) / dt)
        inj_rate = max(0.0, _f(bi, "injuryH", 0.0) / dt)
        lon_rate = max(0.0, _f(bi, "lonelinessH", 0.0) / dt)
        str_rate = max(0.0, _f(bi, "stressH", 0.0) / dt)
        if bi.get("affilDefH") is not None:
            affil_rate = max(0.0, _f(bi, "affilDefH", 0.0) / dt)
        else:
            affil_rate = max(0.0, 0.35 - max(0.0, min(1.0, _f(bio, "affiliation", 0.0))))
        vig_rate = max(0.0, _f(bi, "vigilanceH", 0.0) / dt)
        if bi.get("subTensionH") is not None:
            sub_rate = max(0.0, _f(bi, "subTensionH", 0.0) / dt)
        elif bi.get("dominanceH") is not None:
            sub_rate = max(0.0, _f(bi, "dominanceH", 0.0) / dt)
        else:
            sub_rate = max(0.0, _f(bio, "subTension", _f(bio, "dominanceTerm", 0.0)))
        arous_rate = max(0.0, _f(bi, "arousalTensionH", 0.0) / dt) if bi.get("arousalTensionH") is not None else max(0.0, _f(bio, "arousalTension", 0.0))
        proc_rate = max(0.0, _f(bi, "proceptiveH", 0.0) / dt) if bi.get("proceptiveH") is not None else max(0.0, _f(bio, "proceptiveTension", 0.0))
        brd_rate = max(0.0, _f(bi, "borderStalenessH", 0.0) / dt) if bi.get("borderStalenessH") is not None else max(0.0, _f(bio, "borderStaleness", 0.0))
        msep_rate = max(0.0, _f(bi, "matSepH", 0.0) / dt) if bi.get("matSepH") is not None else max(0.0, _f(bio, "matSep", 0.0))
        gsep_rate = max(0.0, _f(bi, "guardSepH", 0.0) / dt) if bi.get("guardSepH") is not None else max(0.0, _f(bio, "guardSep", 0.0))
        nexp_rate = max(0.0, _f(bi, "nightExposedH", 0.0) / dt)

        rate = (
            max(0.0, _safe_float(w.get("energy_deficit", 2.40), 2.40)) * en_rate
            + max(0.0, _safe_float(w.get("deficit_drive", 0.0), 0.0)) * def_rate
            + max(0.0, _safe_float(w.get("need_kcal", 0.0), 0.0)) * need_rate
            + max(0.0, _safe_float(w.get("c_buf", 0.50), 0.50)) * c_buf_rate
            + max(0.0, _safe_float(w.get("c_bulk", 0.65), 0.65)) * c_bulk_rate
            + max(0.0, _safe_float(w.get("hind_fiber", 0.65), 0.65)) * c_hind_rate
            + max(0.0, _safe_float(w.get("water", 2.80), 2.80)) * w_rate
            + max(0.0, _safe_float(w.get("sleep", 2.20), 2.20)) * slp_rate
            + max(0.0, _safe_float(w.get("thermal", 1.00), 1.00)) * thm_rate
            + max(0.0, _safe_float(w.get("injury", 4.00), 4.00)) * inj_rate
            + max(0.0, _safe_float(w.get("loneliness", 1.10), 1.10)) * lon_rate
            + max(0.0, _safe_float(w.get("stress", 0.70), 0.70)) * str_rate
            + max(0.0, _safe_float(w.get("affil_def", 0.45), 0.45)) * affil_rate
            + max(0.0, _safe_float(w.get("vigilance", 1.20), 1.20)) * vig_rate
            + max(0.0, _safe_float(w.get("sub_tension", 0.45), 0.45)) * sub_rate
            + max(0.0, _safe_float(w.get("arousal_tension", 0.45), 0.45)) * arous_rate
            + max(0.0, _safe_float(w.get("proceptive", 0.30), 0.30)) * proc_rate
            + max(0.0, _safe_float(w.get("border_staleness", 0.25), 0.25)) * brd_rate
            + max(0.0, _safe_float(w.get("mat_sep", 1.30), 1.30)) * msep_rate
            + max(0.0, _safe_float(w.get("guard_sep", 0.70), 0.70)) * gsep_rate
            + max(0.0, _safe_float(w.get("night_exposed", 0.90), 0.90)) * nexp_rate
        )
        return max(0.0, rate), dt
    dt_fallback = max(0.01, _f(bio.get("bioDelta"), "dtH", 0.25))
    return compute_v12_instant_cost_rate(bio, w), dt_fallback


def _ridge_fit_predict(X_tr: np.ndarray, y_tr: np.ndarray, X_val: np.ndarray, lam_scale: float = 0.005, lam_min: float = 0.5, lam_max: float = 6.0) -> np.ndarray:
    """Standardized Ridge regression fitted strictly inside the training fold."""
    mu = X_tr[:, 1:].mean(axis=0)
    sd = X_tr[:, 1:].std(axis=0)
    sd = np.where(sd > 1e-8, sd, 1.0)
    Z_tr = np.empty_like(X_tr)
    Z_tr[:, 0] = 1.0
    Z_tr[:, 1:] = (X_tr[:, 1:] - mu) / sd
    Z_val = np.empty_like(X_val)
    Z_val[:, 0] = 1.0
    Z_val[:, 1:] = (X_val[:, 1:] - mu) / sd
    lam_eff = max(lam_min, min(lam_max, lam_scale * len(y_tr)))
    reg = np.eye(Z_tr.shape[1], dtype=np.float64) * lam_eff
    reg[0, 0] = 0.0
    w = np.linalg.solve(Z_tr.T @ Z_tr + reg, Z_tr.T @ y_tr)
    return Z_val @ w


def _make_group_folds(transitions: list[Any]) -> tuple[int, np.ndarray]:
    n = len(transitions)
    worlds = sorted({tr.world_idx for tr in transitions})
    if len(worlds) >= 5:
        group_keys: list[Any] = [tr.world_idx for tr in transitions]
    else:
        group_keys = [(tr.world_idx, tr.chimp_id) for tr in transitions]
    unique_groups = sorted(set(group_keys))
    folds = min(5, len(unique_groups)) if n >= 20 else 1
    group_to_fold = {g: idx % folds for idx, g in enumerate(unique_groups)} if folds > 1 else {}
    fold_ids = np.array([group_to_fold.get(g, 0) for g in group_keys], dtype=np.int64)
    return folds, fold_ids


def _compute_critic(
    transitions: list[Any],
    horizon_h: float = 4.0,
    tau_h: float = 2.0,
    cost_weights: dict[str, float] | None = None,
    clip_adv: float = 3.0,
    death_pen: float = 12.0,
    critic_version: str = "v11",
    require_min_worlds_cv: int = 0,
    *,
    nested: bool = False,
    min_q_r2: float = 0.01,
) -> tuple[list[float], list[list[float] | None], dict[str, Any]]:
    """
    Semi-MDP Continuous-Time Physiological Critic Advantage Estimator (`v11` & `v12`):
      - `critic_version="v11"` (default): preserves exact v11 cost formula & 44-dim `_feat`.
      - `critic_version="v12"`: strictly non-negative conserved-physics cost (`c_buf`, `1.25 kcal/g`
        `c_bulk`, `0.70` congestion `hindFill`, capped `c_affil`, `subTension`, sticky `arousalTension`,
        `proceptive`, local `borderStaleness`, exact `inArborealNest`),
        43-dim `_feat(bio)` dropping collinear `deficit`/`needKcal`/`hunger`, and
        optional `require_min_worlds_cv` guard (e.g. `>= 5` distinct worlds for 5-fold `world_idx` CV).
      - Strictly score-blind (zero held-out targets, zero rules leakage).
    """
    n = len(transitions)
    if nested:
        require_min_worlds_cv = max(5, require_min_worlds_cv)
        n_worlds = len({tr.world_idx for tr in transitions})
        if n_worlds < require_min_worlds_cv:
            raise ValueError(f"Grouped world_idx CV requires >= {require_min_worlds_cv} distinct worlds, got {n_worlds}")
        if any(not isinstance(tr.bio_meta, dict) for tr in transitions):
            raise ValueError("Nested critic requires local bio_meta on every transition")
        horizon_h, tau_h = 6.0, 3.0
    if n == 0:
        return [], [], {
            "critic_r2": 0.0, "init_corr": 0.0, "group_folds": 0,
            "mean_adv_by_group": {"adultMale": 0.0, "lactating": 0.0, "infant": 0.0, "juvenile": 0.0},
        }
    if any(getattr(tr, "bio_meta", None) is None for tr in transitions):
        return compute_bout_advantages(transitions, gamma=0.97, phase_center=True), [None] * n, {
            "critic_r2": 0.0, "init_corr": 0.0, "group_folds": 0,
            "mean_adv_by_group": {"adultMale": 0.0, "lactating": 0.0, "infant": 0.0, "juvenile": 0.0},
        }

    if not nested and require_min_worlds_cv > 0:
        n_worlds = len({tr.world_idx for tr in transitions})
        if n_worlds < require_min_worlds_cv:
            raise ValueError(
                f"Grouped world_idx CV requires >= {require_min_worlds_cv} distinct worlds, got {n_worlds}"
            )

    use_v12 = str(critic_version).lower() == "v12"
    base_weights = V12_CRITIC_COST_WEIGHTS if use_v12 else DEFAULT_CRITIC_COST_WEIGHTS
    w_cfg = {**base_weights, **(cost_weights or {})}
    hind_db = _safe_float(w_cfg.get("hind_deadband", 0.70 if use_v12 else 0.65), 0.70 if use_v12 else 0.65)
    hind_lin = max(0.0, min(1.0, _safe_float(w_cfg.get("hind_linear", 0.0), 0.0)))
    tau = max(0.25, _safe_float(tau_h, 2.0))

    def _instant_cost_rate(bio: dict[str, Any]) -> float:
        if use_v12:
            return compute_v12_instant_cost_rate(bio, w_cfg)
        en_def = max(0.0, _f(bio, "energyDeficit", 0.0))
        def_drv = max(0.0, _f(bio, "deficit", 0.0))
        need_norm = max(0.0, _f(bio, "needKcal", 0.0)) / 1500.0
        hind = max(0.0, _f(bio, "hindFill", 0.0))
        hind_pen = max(0.0, hind - hind_db) * (hind_lin + (1.0 - hind_lin) * (0.25 + en_def + def_drv))
        w_def = max(0.0, _f(bio, "waterDeficit", 0.0))
        slp = max(0.0, _f(bio, "sleepDebt", 0.0))
        thm = max(0.0, _f(bio, "thermalDebt", 0.0))
        inj = max(0.0, _f(bio, "injury", 0.0))
        lon = max(0.0, _f(bio, "loneliness", 0.0) - 0.15)
        st = max(0.0, _f(bio, "stress", 0.0))
        vig = max(0.0, _f(bio, "vigilanceDebt", 0.0))
        dom = max(0.0, _f(bio, "dominanceTerm", 0.0))
        cur_act = bio.get("currentAction") or bio.get("endedAction")
        night_exp = 1.0 if (bio.get("phase") == "night" and cur_act not in ("nest", "rest", "shelter")) else 0.0
        return (
            w_cfg["energy_deficit"] * en_def
            + w_cfg["deficit_drive"] * def_drv
            + w_cfg["need_kcal"] * need_norm
            + w_cfg["hind_fiber"] * hind_pen
            + w_cfg["water"] * w_def
            + w_cfg["sleep"] * slp
            + w_cfg["thermal"] * thm
            + w_cfg["injury"] * inj
            + w_cfg["loneliness"] * lon
            + w_cfg["stress"] * st
            + w_cfg["vigilance"] * vig
            + w_cfg["dominance"] * dom
            + w_cfg["night_exposed"] * night_exp
        )

    def _bout_cost_rate(bio: dict[str, Any], bi: dict[str, Any] | None) -> tuple[float, float]:
        """Return (mean_cost_rate_over_bout, dt_h) from per-tick boutIntegral when present, else snapshot."""
        if use_v12:
            return compute_v12_bout_cost_rate(bio, bi, w_cfg)
        dt_bi = _f(bi, "dtH", 0.0) if isinstance(bi, dict) else 0.0
        if isinstance(bi, dict) and dt_bi > 1e-6:
            dt = dt_bi
            en_rate = _f(bi, "energyDefH", 0.0) / dt
            hind_rate = _f(bi, "hindFillH", 0.0) / dt
            if "deficitH" in bi and bi["deficitH"] is not None:
                def_drv = max(0.0, _f(bi, "deficitH", 0.0) / dt)
            else:
                def_drv = max(0.0, _f(bio, "deficit", 0.0))
            if "needKcalH" in bi and bi["needKcalH"] is not None:
                need_norm = max(0.0, _f(bi, "needKcalH", 0.0) / dt) / 1500.0
            else:
                need_norm = max(0.0, _f(bio, "needKcal", 0.0)) / 1500.0
            hind_pen = max(0.0, hind_rate - hind_db) * (hind_lin + (1.0 - hind_lin) * (0.25 + en_rate + def_drv))
            rate = (
                w_cfg["energy_deficit"] * en_rate
                + w_cfg["deficit_drive"] * def_drv
                + w_cfg["need_kcal"] * need_norm
                + w_cfg["hind_fiber"] * hind_pen
                + w_cfg["water"] * (_f(bi, "waterDefH", 0.0) / dt)
                + w_cfg["sleep"] * (_f(bi, "sleepDebtH", 0.0) / dt)
                + w_cfg["thermal"] * (_f(bi, "thermalDebtH", 0.0) / dt)
                + w_cfg["injury"] * (_f(bi, "injuryH", 0.0) / dt)
                + w_cfg["loneliness"] * (_f(bi, "lonelinessH", 0.0) / dt)
                + w_cfg["stress"] * (_f(bi, "stressH", 0.0) / dt)
                + w_cfg["vigilance"] * (_f(bi, "vigilanceH", 0.0) / dt)
                + w_cfg["dominance"] * (_f(bi, "dominanceH", 0.0) / dt)
                + w_cfg["night_exposed"] * (_f(bi, "nightExposedH", 0.0) / dt)
            )
            return rate, dt
        dt_fallback = max(0.01, _f(bio.get("bioDelta"), "dtH", 0.25))
        return _instant_cost_rate(bio), dt_fallback

    def _feat(bio: dict[str, Any], c_val: float) -> list[float]:
        ph = str(bio.get("phase") or "day")
        stage = str(bio.get("stage") or "adult")
        hour = _f(bio, "hour", 12.0)
        rad = 2.0 * math.pi * hour / 24.0
        opts = bio.get("options") or []
        dists = [_f(o, "distM", 0.0) for o in opts if isinstance(o, dict) and _f(o, "distM", 0.0) > 0.0]
        min_d = min(dists) / 1000.0 if dists else 0.0
        mean_d = (sum(dists) / len(dists)) / 1000.0 if dists else 0.0
        stimuli = bio.get("stimuli") or []
        live_thr = 1.0 if (stimuli or _i(bio, "strangersSeen", 0) > 0 or _i(bio, "strangersHeard", 0) > 0) else 0.0
        acute = max(_f(bio, "acute", 0.0), live_thr)

        if use_v12:
            fast_buf = max(-2.0, min(3.0, _f(bio, "fastBufDays", 0.0)))
            sub_t = _f(bio, "subTension", _f(bio, "dominanceTerm", 0.0))
            in_nest = (
                1.0 if bool(bio["inArborealNest"]) else 0.0
                if bio.get("inArborealNest") is not None
                else (1.0 if (bio.get("currentAction") or bio.get("endedAction")) == "nest" else 0.0)
            )
            return [
                1.0,
                _safe_float(c_val, 0.0),
                max(0.0, _f(bio, "energyDeficit", 0.0)),
                _v12_c_buf(bio),
                _v12_c_bulk(bio),
                fast_buf,
                _f(bio, "gutFill", 0.0),
                max(0.0, _f(bio, "hindFill", 0.0) - 0.70),
                _f(bio, "waterDeficit", 0.0),
                _f(bio, "sleepDebt", 0.0),
                _f(bio, "thermalDebt", 0.0),
                _f(bio, "injury", 0.0),
                max(0.0, _f(bio, "loneliness", 0.0) - 0.15),
                _f(bio, "stress", 0.0),
                acute,
                max(0.0, 0.35 - max(0.0, min(1.0, _f(bio, "affiliation", 0.0)))),
                _f(bio, "arousalTension", _f(bio, "arousal", 0.0)),
                1.0 if bool(bio.get("oestrusLatch", False)) else 0.0,
                1.0 if bool(bio.get("recentMateRelief", False)) else 0.0,
                _f(bio, "proceptiveTension", 0.0),
                _f(bio, "vigilanceDebt", 0.0),
                sub_t,
                _f(bio, "borderStaleness", 0.0),
                in_nest,
                1.0 if str(bio.get("sex") or "female") == "male" else 0.0,
                1.0 if bool(bio.get("lactating", False)) else 0.0,
                1.0 if bool(bio.get("hasDependentInfant", False)) else 0.0,
                min(55.0, max(0.0, _f(bio, "age", 20.0))) / 40.0,
                1.0 if stage == "infant" else 0.0,
                1.0 if stage == "juvenile" else 0.0,
                1.0 if stage == "adolescent" else 0.0,
                1.0 if stage == "elder" else 0.0,
                min(20.0, max(0.0, _f(bio, "rankOrder", 0.0))) / 10.0,
                1.0 if bool(bio.get("isAlpha", False)) else 0.0,
                _f(bio, "swelling", 0.0),
                math.sin(rad),
                math.cos(rad),
                _f(bio, "clock", 0.0),
                min(10.0, max(0.0, _f(bio, "fruitNearby", 0.0))) / 5.0,
                1.0 if bool(bio.get("nearBorder", False)) else 0.0,
                min(15.0, max(0.0, _f(bio, "partySize", 1.0))) / 10.0,
                min(2.0, min_d),
                min(2.0, mean_d),
            ]

        return [
            1.0,
            _safe_float(c_val, 0.0),
            max(0.0, _f(bio, "energyDeficit", 0.0)),
            max(0.0, _f(bio, "deficit", 0.0)),
            max(0.0, _f(bio, "needKcal", 0.0)) / 1500.0,
            _f(bio, "relReserve", 0.0),
            max(0.0, _f(bio, "hunger", 0.0) - 0.20),
            _f(bio, "gutFill", 0.0),
            _f(bio, "hindFill", 0.0),
            _f(bio, "waterDeficit", 0.0),
            _f(bio, "sleepDebt", 0.0),
            _f(bio, "sleepPressure", _f(bio, "sleepDebt", 0.0)),
            _f(bio, "thermalDebt", 0.0),
            _f(bio, "injury", 0.0),
            max(0.0, _f(bio, "loneliness", 0.0) - 0.15),
            _f(bio, "stress", 0.0),
            acute,
            _f(bio, "affiliation", 0.0),
            _f(bio, "arousal", 0.0),
            _f(bio, "vigilanceDebt", 0.0),
            _f(bio, "dominanceTerm", 0.0),
            # Demographic & reproductive covariates (fixes lactating mother bias!)
            1.0 if str(bio.get("sex") or "female") == "male" else 0.0,
            1.0 if bool(bio.get("lactating", False)) else 0.0,
            min(55.0, max(0.0, _f(bio, "age", 20.0))) / 40.0,
            1.0 if stage == "infant" else 0.0,
            1.0 if stage == "juvenile" else 0.0,
            1.0 if stage == "adolescent" else 0.0,
            1.0 if stage == "adult" else 0.0,
            1.0 if stage == "elder" else 0.0,
            min(20.0, max(0.0, _f(bio, "rankOrder", 0.0))) / 10.0,
            1.0 if bool(bio.get("isAlpha", False)) else 0.0,
            _f(bio, "swelling", 0.0),
            # Circadian, ecological & spatial distance covariates
            math.sin(rad),
            math.cos(rad),
            _f(bio, "clock", 0.0),
            min(10.0, max(0.0, _f(bio, "fruitNearby", 0.0))) / 5.0,
            1.0 if bool(bio.get("nearBorder", False)) else 0.0,
            min(15.0, max(0.0, _f(bio, "partySize", 1.0))) / 10.0,
            min(2.0, min_d),
            min(2.0, mean_d),
            1.0 if ph == "dawn" else 0.0,
            1.0 if ph == "day" else 0.0,
            1.0 if ph == "dusk" else 0.0,
            1.0 if ph == "night" else 0.0,
        ]

    inst_costs = [_instant_cost_rate(tr.bio_meta) for tr in transitions]
    bout_rates = [_bout_cost_rate(tr.bio_meta, tr.bio_meta.get("boutIntegral"))[0] for tr in transitions]
    by_agent: dict[tuple[int, int], list[int]] = {}
    for i, tr in enumerate(transitions):
        by_agent.setdefault((tr.world_idx, tr.chimp_id), []).append(i)

    # Exact continuous-time discounted semi-MDP return integration over bouts
    norm_full = tau * (1.0 - math.exp(-horizon_h / tau))
    raw_returns = np.zeros(n, dtype=np.float64)
    tail_info: list[tuple[int, float]] = [(-1, 0.0)] * n  # (ext_feat_idx, remaining_discount_weight)
    term_feat_rows: list[list[float]] = []

    for idxs in by_agent.values():
        m = len(idxs)
        last_tr = transitions[idxs[-1]]
        last_t = _safe_float(last_tr.time_h, 0.0)
        raw_term_t = getattr(last_tr, "terminal_time_h", None)
        t_end_raw = _safe_float(raw_term_t, last_t) if raw_term_t is not None else last_t
        term_bi = getattr(last_tr, "terminal_bout_integral", None)
        term_dt = _f(term_bi, "dtH", 0.0) if isinstance(term_bi, dict) else 0.0
        # Clamp terminal bout end to last_t + term_dt when boutIntegral is present so post-mortem
        # horizon padding never smears a short terminal bout across hours after death.
        if term_dt > 1e-6:
            t_end_traj = min(t_end_raw, last_t + term_dt) if t_end_raw > last_t + 1e-6 else last_t + term_dt
        else:
            t_end_traj = t_end_raw

        # Trust terminal_alive whenever terminal_time_h is tracked (reward.ts clamps live bouts to [-5, 5],
        # so reward <= -4.0 can happen on severe non-fatal live bouts!). Keep -4.0 heuristic only for legacy rows.
        has_terminal_tracking = raw_term_t is not None
        if has_terminal_tracking:
            died_in_traj = not bool(getattr(last_tr, "terminal_alive", True))
            death_time_h: float | None = t_end_traj if died_in_traj else None
        elif not nested:
            last_group_rew = sum(
                _safe_float(transitions[k].reward, 0.0)
                for k in idxs
                if abs(_safe_float(transitions[k].time_h, 0.0) - last_t) < 1e-6
            )
            died_in_traj = (not bool(getattr(last_tr, "terminal_alive", True))) or (last_group_rew <= -4.0)
            death_time_h = t_end_traj if died_in_traj else None
        else:
            died_in_traj = not bool(last_tr.terminal_alive)
            death_time_h = t_end_traj if died_in_traj else None

        # Post-bout terminal state feature row for accurate horizon-end bootstrapping (never self-bootstraps pre-bout state)
        term_bio_post = getattr(last_tr, "terminal_bio_meta", None)
        post_term_ext_idx = -1
        if isinstance(term_bio_post, dict) and not died_in_traj:
            # Inherit last decision's spatial option distances when buildTerminalBioMeta omits options[]
            # so X_term's min_d/mean_d covariates stay on the same distribution as training rows X.
            feat_bio_term = (
                {**term_bio_post, "options": last_tr.bio_meta.get("options") or []}
                if not term_bio_post.get("options") and last_tr.bio_meta.get("options")
                else term_bio_post
            )
            post_term_ext_idx = n + len(term_feat_rows)
            term_feat_rows.append(_feat(feat_bio_term, _instant_cost_rate(term_bio_post)))

        rate_term = _bout_cost_rate(last_tr.bio_meta, term_bi)[0] if isinstance(term_bi, dict) else inst_costs[idxs[-1]]
        for pos in range(m):
            i = idxs[pos]
            t0 = _safe_float(transitions[i].time_h, 0.0)
            cost_int = 0.0
            disc_den = 0.0
            cur_t = t0

            for nxt_pos in range(pos + 1, m):
                j = idxs[nxt_pos]
                tj = _safe_float(transitions[j].time_h, 0.0)
                if tj <= cur_t + 1e-9:
                    continue
                if cur_t - t0 >= horizon_h:
                    break
                seg_cap = t0 + horizon_h
                if death_time_h is not None:
                    seg_cap = min(seg_cap, death_time_h)
                seg_end = min(tj, seg_cap)
                seg_dt = seg_end - cur_t
                if seg_dt <= 1e-9:
                    continue
                # Exact continuous-time exponential integral of constant rate over [cur_t - t0, seg_end - t0]
                e0 = math.exp(-(cur_t - t0) / tau)
                e1 = math.exp(-(seg_end - t0) / tau)
                w_int = tau * (e0 - e1)
                cost_int += w_int * bout_rates[j]
                disc_den += w_int
                cur_t = seg_end

            # Include terminal bout integral after the last decision up to horizon end (or death).
            # When term_bi is absent on a dying trajectory (legacy/synthetic rows), still integrate
            # [cur_t, death_time_h] at the pre-death instant cost rate so reached_death normalizes by norm_full.
            if (isinstance(term_bi, dict) or died_in_traj) and cur_t < t0 + horizon_h and t_end_traj > cur_t + 1e-9:
                seg_cap = t0 + horizon_h
                if death_time_h is not None:
                    seg_cap = min(seg_cap, death_time_h)
                seg_end = min(t_end_traj, seg_cap)
                if seg_end > cur_t + 1e-9:
                    e0 = math.exp(-(cur_t - t0) / tau)
                    e1 = math.exp(-(seg_end - t0) / tau)
                    w_int = tau * (e0 - e1)
                    cost_int += w_int * rate_term
                    disc_den += w_int
                    cur_t = seg_end

            # Undiluted death penalty (NEVER shrunk by dt/den!)
            d_pen = 0.0
            if death_time_h is not None and death_time_h >= t0 - 1e-6:
                dt_death = max(0.0, death_time_h - t0)
                if dt_death <= horizon_h + 1.0:
                    d_pen = float(death_pen) * math.exp(-dt_death / tau)

            reached_death = death_time_h is not None and cur_t >= death_time_h - 1e-6
            if disc_den <= 1e-9:
                raw_returns[i] = -d_pen if reached_death else -(inst_costs[i] + d_pen)
                tail_info[i] = (-1, 0.0)
            elif reached_death:
                # Strict terminal bootstrap V_terminal(dead) == 0: normalize pre-death cost by norm_full
                # rather than disc_den so post-death running cost is 0 (no norm_full/disc_den cost amplification).
                raw_returns[i] = -(cost_int / max(1e-9, norm_full)) - d_pen
                tail_info[i] = (-1, 0.0)
            else:
                elapsed_cov = max(0.0, cur_t - t0)
                if elapsed_cov < horizon_h - 0.05 and not died_in_traj:
                    rem_w = max(0.0, norm_full - disc_den) / max(1e-9, norm_full)
                    if post_term_ext_idx >= 0:
                        tail_info[i] = (post_term_ext_idx, rem_w)
                    elif abs(t0 - last_t) > 1e-6:
                        # Strictly later state at idxs[-1]; never self-bootstrap pre-bout state at last_t
                        tail_info[i] = (idxs[-1], rem_w)
                    else:
                        tail_info[i] = (-1, 0.0)
                raw_returns[i] = -(cost_int / disc_den) - d_pen

    X = np.array([_feat(tr.bio_meta, c_val) for tr, c_val in zip(transitions, inst_costs)], dtype=np.float64)
    X = np.nan_to_num(X, nan=0.0, posinf=0.0, neginf=0.0)
    raw_returns = np.nan_to_num(raw_returns, nan=0.0, posinf=0.0, neginf=0.0)
    if term_feat_rows:
        X_term = np.nan_to_num(np.array(term_feat_rows, dtype=np.float64), nan=0.0, posinf=0.0, neginf=0.0)
        X_ext = np.vstack([X, X_term])
    else:
        X_ext = X

    q_menus: list[list[float] | None] = [None] * n
    q_stats: dict[str, Any] = {}
    if nested:
        worlds = np.array([tr.world_idx for tr in transitions])
        folds = len(np.unique(worlds))
        adv_arr, v0_oof, q_menus, q_stats = _fit_nested_critic(
            transitions, X, X_ext, raw_returns, tail_info, worlds, clip_adv, min_q_r2,
        )
    else:
        folds, fold_ids = _make_group_folds(transitions)
        adv_arr, v0_oof = _fit_legacy_value(X, X_ext, raw_returns, tail_info, folds, fold_ids, clip_adv)

    var_raw = float(np.var(raw_returns))
    r2 = 1.0 - float(np.mean((raw_returns - v0_oof) ** 2)) / (var_raw + 1e-9) if folds > 1 and var_raw > 1e-9 else 0.0
    c_arr = np.nan_to_num(np.array(inst_costs, dtype=np.float64), nan=0.0, posinf=0.0, neginf=0.0)
    init_corr = float(np.corrcoef(c_arr, adv_arr)[0, 1]) if float(np.std(c_arr)) > 1e-9 and float(np.std(adv_arr)) > 1e-9 else 0.0

    lact_advs = [float(adv_arr[i]) for i, tr in enumerate(transitions) if bool(tr.bio_meta.get("lactating", False))]
    male_advs = [float(adv_arr[i]) for i, tr in enumerate(transitions) if str(tr.bio_meta.get("sex") or "") == "male"]
    adult_male_advs = [
        float(adv_arr[i]) for i, tr in enumerate(transitions)
        if str(tr.bio_meta.get("sex") or "") == "male"
        and (str(tr.bio_meta.get("stage") or "adult") in ("adult", "elder") or _f(tr.bio_meta, "age", 20.0) >= 10.0)
    ]
    infant_advs = [float(adv_arr[i]) for i, tr in enumerate(transitions) if str(tr.bio_meta.get("stage") or "") == "infant"]
    juv_advs = [float(adv_arr[i]) for i, tr in enumerate(transitions) if str(tr.bio_meta.get("stage") or "") == "juvenile"]
    stats: dict[str, Any] = {
        **q_stats,
        "critic_version": "v12" if use_v12 else "v11",
        "feat_dim": int(X.shape[1]),
        "critic_r2": round(r2, 4),
        "init_corr": init_corr,
        "group_folds": folds,
        "lactating_mean_adv": round(sum(lact_advs) / len(lact_advs), 4) if lact_advs else 0.0,
        "male_mean_adv": round(sum(male_advs) / len(male_advs), 4) if male_advs else 0.0,
        "mean_adv_by_group": {
            "adultMale": round(sum(adult_male_advs) / len(adult_male_advs), 4) if adult_male_advs else 0.0,
            "lactating": round(sum(lact_advs) / len(lact_advs), 4) if lact_advs else 0.0,
            "infant": round(sum(infant_advs) / len(infant_advs), 4) if infant_advs else 0.0,
            "juvenile": round(sum(juv_advs) / len(juv_advs), 4) if juv_advs else 0.0,
        },
    }
    return adv_arr.tolist(), q_menus, stats


def _fit_legacy_value(
    X: np.ndarray, X_ext: np.ndarray, raw_returns: np.ndarray, tail_info: list[tuple[int, float]],
    folds: int, fold_ids: np.ndarray, clip_adv: float,
) -> tuple[np.ndarray, np.ndarray]:
    n = len(X)
    v0_oof = np.zeros(n, dtype=np.float64)
    returns_oof = raw_returns.copy()
    v_hat = np.zeros(n, dtype=np.float64)

    if folds > 1:
        for f in range(folds):
            val_mask = fold_ids == f
            tr_mask = ~val_mask
            if not np.any(tr_mask):
                mean_y = float(np.mean(raw_returns))
                v0_oof[val_mask] = mean_y
                v_hat[val_mask] = mean_y
                continue
            # 1. Pass-1 Ridge fitted strictly on tr_mask -> predict v0 on X_ext (tr, val, and terminal rows)
            v0_ext = _ridge_fit_predict(X[tr_mask], raw_returns[tr_mask], X_ext)
            v0_oof[val_mask] = v0_ext[:n][val_mask]
            # 2. Build fold-local bootstrapped targets strictly from fold-f's out-of-fold v0_ext
            ret_fold = raw_returns.copy()
            for idx_i in range(n):
                term_idx, rem_w = tail_info[idx_i]
                if term_idx >= 0 and rem_w > 0.02:
                    ret_fold[idx_i] = (1.0 - rem_w) * raw_returns[idx_i] + rem_w * float(v0_ext[term_idx])
            returns_oof[val_mask] = ret_fold[val_mask]
            # 3. Pass-2 Ridge fitted strictly on (X[tr_mask], ret_fold[tr_mask]) -> predict v_hat[val_mask]
            v_hat[val_mask] = _ridge_fit_predict(X[tr_mask], ret_fold[tr_mask], X[val_mask])
    else:
        v0_ext = _ridge_fit_predict(X, raw_returns, X_ext)
        for idx_i in range(n):
            term_idx, rem_w = tail_info[idx_i]
            if term_idx >= 0 and rem_w > 0.02:
                returns_oof[idx_i] = (1.0 - rem_w) * raw_returns[idx_i] + rem_w * float(v0_ext[term_idx])
        v_hat = _ridge_fit_predict(X, returns_oof, X)

    raw_adv = np.nan_to_num(returns_oof - v_hat, nan=0.0, posinf=0.0, neginf=0.0)
    std = float(np.std(raw_adv)) + 1e-6
    mean = float(np.mean(raw_adv))
    adv_arr = np.nan_to_num(np.clip((raw_adv - mean) / std, -clip_adv, clip_adv), nan=0.0, posinf=0.0, neginf=0.0)

    return adv_arr, v0_oof


def compute_critic_advantages(
    transitions: list[Any],
    horizon_h: float = 4.0,
    tau_h: float = 2.0,
    cost_weights: dict[str, float] | None = None,
    clip_adv: float = 3.0,
    death_pen: float = 12.0,
    critic_version: str = "v11",
    require_min_worlds_cv: int = 0,
) -> tuple[list[float], dict[str, Any]]:
    advs, _, stats = _compute_critic(
        transitions, horizon_h, tau_h, cost_weights, clip_adv, death_pen, critic_version,
        require_min_worlds_cv, nested=critic_version.lower() == "v12",
    )
    return advs, stats


# Expanded 21-kind option vocabulary (§3.1B: adds court, nurse, hunt, call, go_home, back_ally_or_defend)
_OPT_KINDS: tuple[str, ...] = (
    "go_to_food", "eat_here", "drink", "rest", "nest", "groom", "keep_with_party",
    "greet_or_appease", "contest", "escape", "avoid_strangers", "confront_strangers",
    "make_up", "share_food", "play",
    "court", "nurse", "hunt", "call", "go_home", "back_ally_or_defend",
)


def _opt_feat(bio: dict[str, Any], opt: dict[str, Any], stage: str = "") -> list[float]:
    kind = str(opt.get("kind") or "other")
    action = str(opt.get("action") or "")
    t_kind = str(opt.get("targetKind") or "self")
    rel = str(opt.get("relation") or "")
    group_size = max(1, int(_f(opt, "groupSize", 1.0)))
    # On Stage-1 (`kind`), multi-target kinds (`groupSize > 1`) carry arbitrary `group[0]` target attributes
    # (which belong to Stage-2 target selection). Zero target-specific fields on multi-target Stage-1 options,
    # while permitting strictly permutation-invariant Stage-1 `groups[idx]` reductions (`minDistM`, `allTree`, etc.).
    is_stage1_group = (stage == "kind") and (group_size > 1)
    if is_stage1_group:
        dist_n = min(2.0, max(0.0, _f(opt, "minDistM", 0.0)) / 1000.0) if opt.get("minDistM") is not None else 0.0
        kcal_n = 0.0
        share = 0.0
        company = 0.0
        crop_n = 0.0
        rank_n = 0.0
        is_alpha = 0.0
        is_ally = 0.0
        is_rival = 0.0
        fruit_count = _f(opt, "fruitTreeCount", float(bool(opt.get("allTree", False))) * group_size)
        is_eat_fruit = min(1.0, max(0.0, fruit_count / group_size)) if kind == "eat_here" else 0.0
        is_eat_leaves = 1.0 if (kind == "eat_here" and bool(opt.get("allLeaves", False))) else 0.0
        is_patrol = 1.0 if (kind == "confront_strangers" and bool(opt.get("allBorderPatrol", False))) else 0.0
        is_caller = 1.0 if (kind == "keep_with_party" and bool(opt.get("allCaller", False))) else 0.0
    else:
        dist_n = min(2.0, max(0.0, _f(opt, "distM", 0.0)) / 1000.0)
        kcal_n = min(2.0, max(0.0, _f(opt, "kcalH", 0.0)) / 500.0)
        share = min(1.0, max(0.0, _f(opt, "share", 0.0)))
        company = min(2.0, max(0.0, _f(opt, "company", 0.0)))
        crop_n = min(2.0, max(0.0, _f(opt, "cropKcal", 0.0)) / 2000.0)
        rank_n = min(2.0, max(0.0, _f(opt, "rankOrder", 0.0)) / 10.0)
        is_alpha = 1.0 if bool(opt.get("isAlpha", False)) else 0.0
        is_ally = 1.0 if rel in ("ally", "mother", "offspring", "maternal-sibling") else 0.0
        is_rival = 1.0 if rel in ("rival", "stranger") else 0.0
        is_eat_fruit = 1.0 if (kind == "eat_here" and (t_kind == "tree" or bool(opt.get("allTree", False)))) else 0.0
        is_eat_leaves = 1.0 if (kind == "eat_here" and ((t_kind != "tree" and not bool(opt.get("allTree", False))) or bool(opt.get("allLeaves", False)))) else 0.0
        is_patrol = 1.0 if (action == "patrol" or bool(opt.get("allBorderPatrol", False))) else 0.0
        is_caller = 1.0 if (opt.get("callerId") is not None or bool(opt.get("allCaller", False))) else 0.0

    is_food = 1.0 if kind in ("go_to_food", "eat_here", "hunt") else 0.0
    is_drink = 1.0 if kind == "drink" else 0.0
    is_rest = 1.0 if kind == "rest" else 0.0
    is_nest = 1.0 if kind == "nest" else 0.0
    is_nurse = 1.0 if kind == "nurse" else 0.0
    is_rest_nest = 1.0 if kind in ("rest", "nest") else 0.0
    is_social = 1.0 if kind in ("groom", "keep_with_party", "make_up", "share_food", "play", "call", "back_ally_or_defend") else 0.0
    is_court = 1.0 if kind == "court" else 0.0
    is_escape = 1.0 if (kind in ("escape", "avoid_strangers") or action in ("flee", "alarm")) else 0.0

    bio_stage = str(bio.get("stage") or "adult")
    is_infant = 1.0 if bio_stage == "infant" else 0.0
    is_dep_young = bio_stage in ("infant", "juvenile")
    is_follow_or_nurse = 1.0 if (kind == "nurse" or (is_dep_young and kind in ("keep_with_party", "nest"))) else 0.0
    is_night = 1.0 if (
        (_f(bio, "daylight", 1.0) <= 0.03) if bio.get("daylight") is not None else (str(bio.get("phase") or "day") == "night")
    ) else 0.0
    en_def = max(_f(bio, "energyDeficit", 0.0), _f(bio, "deficit", 0.0))
    c_buf = _v12_c_buf(bio)
    c_bulk = _v12_c_bulk(bio)
    wat_def = max(0.0, _f(bio, "waterDeficit", 0.0))
    slp_def = max(0.0, _f(bio, "sleepDebt", 0.0))
    lon = max(0.0, _f(bio, "loneliness", 0.0) - 0.15)
    affil_def = max(0.0, 0.35 - max(0.0, min(1.0, _f(bio, "affiliation", 0.0))))
    arous_or_swell = max(_f(bio, "arousal", 0.0), _f(bio, "swelling", 0.0))
    brd_stale = max(0.0, _f(bio, "borderStaleness", 0.0))
    mat_sep = max(0.0, _f(bio, "matSep", 0.0))
    acute = max(_f(bio, "acute", 0.0), 1.0 if (bio.get("stimuli") or _i(bio, "strangersSeen", 0) > 0) else 0.0)

    feats: list[float] = [1.0]
    feats.extend(1.0 if kind == k else 0.0 for k in _OPT_KINDS)
    feats.extend([
        1.0 if action == "flee" else 0.0,
        1.0 if action == "alarm" else 0.0,
        1.0 if t_kind == "tree" else 0.0,
        1.0 if t_kind == "chimp" else 0.0,
        1.0 if t_kind == "zone" else 0.0,
        1.0 if t_kind == "self" else 0.0,
        math.log1p(group_size) / 3.0,
        dist_n,
        kcal_n,
        share,
        company,
        crop_n,
        is_alpha,
        rank_n,
        is_ally,
        is_rival,
        # Permutation-invariant Stage-1 / Stage-2 disambiguation flags
        is_eat_fruit,
        is_eat_leaves,
        is_patrol,
        is_caller,
        # Biological state x option interactions (split is_nest*is_night vs is_rest*is_night vs is_nurse*is_night*is_infant)
        is_food * en_def,
        is_food * c_buf,
        is_eat_leaves * c_bulk,
        is_drink * wat_def,
        is_rest_nest * slp_def,
        is_nest * is_night,
        is_rest * is_night,
        is_nurse * is_night * is_infant,
        is_social * lon,
        is_social * affil_def,
        is_court * arous_or_swell,
        is_patrol * brd_stale,
        is_follow_or_nurse * mat_sep,
        is_escape * acute,
    ])
    return feats


def _fit_stage_option_q(
    transitions: list[Any],
    advs: list[float],
    stage_indices: list[int],
    stage_label: str,
    clip_q: float,
    min_oof_r2: float,
) -> tuple[dict[int, list[float]], float, bool]:
    valid_idx: list[int] = []
    chosen_feats: list[list[float]] = []
    for i in stage_indices:
        tr = transitions[i]
        bio = getattr(tr, "bio_meta", None)
        if not isinstance(bio, dict):
            continue
        opts = bio.get("options") or []
        if len(opts) != tr.num_options or not (0 <= tr.chosen_idx < len(opts)):
            continue
        if not isinstance(opts[tr.chosen_idx], dict):
            continue
        valid_idx.append(i)
        chosen_feats.append(_opt_feat(bio, opts[tr.chosen_idx], stage=stage_label))

    if len(valid_idx) < 20:
        return {}, 0.0, False

    valid_trs = [transitions[i] for i in valid_idx]
    folds, fold_ids = _make_group_folds(valid_trs)
    if folds <= 1:
        return {}, 0.0, False

    X_q = np.nan_to_num(np.array(chosen_feats, dtype=np.float64), nan=0.0, posinf=0.0, neginf=0.0)
    y_q = np.nan_to_num(np.array([advs[i] for i in valid_idx], dtype=np.float64), nan=0.0, posinf=0.0, neginf=0.0)
    q_chosen_oof = np.zeros(len(valid_idx), dtype=np.float64)
    stage_menus: dict[int, list[float]] = {}

    for f in range(folds):
        val_mask = fold_ids == f
        tr_mask = ~val_mask
        if not np.any(tr_mask) or not np.any(val_mask):
            continue
        val_positions = np.where(val_mask)[0]
        menu_feats: list[list[float]] = []
        menu_slices: list[tuple[int, int, int]] = []
        for pos in val_positions:
            orig_i = valid_idx[int(pos)]
            tr = transitions[orig_i]
            bio = tr.bio_meta
            opts = bio["options"]
            start = len(menu_feats)
            for opt in opts:
                menu_feats.append(_opt_feat(bio, opt if isinstance(opt, dict) else {}, stage=stage_label))
            menu_slices.append((int(pos), orig_i, start))
        X_val_menu = np.nan_to_num(np.array(menu_feats, dtype=np.float64), nan=0.0, posinf=0.0, neginf=0.0)
        preds_all = _ridge_fit_predict(X_q[tr_mask], y_q[tr_mask], X_val_menu, lam_scale=0.02, lam_min=4.0, lam_max=40.0)
        preds_all = np.nan_to_num(np.clip(preds_all, -clip_q, clip_q), nan=0.0, posinf=0.0, neginf=0.0)
        for pos, orig_i, start in menu_slices:
            k = transitions[orig_i].num_options
            qm = [float(x) for x in preds_all[start : start + k]]
            stage_menus[orig_i] = qm
            q_chosen_oof[pos] = qm[transitions[orig_i].chosen_idx]

    var_y = float(np.var(y_q))
    q_r2 = 1.0 - float(np.mean((y_q - q_chosen_oof) ** 2)) / (var_y + 1e-9) if var_y > 1e-9 else 0.0
    if q_r2 <= min_oof_r2:
        return {}, q_r2, False
    return stage_menus, q_r2, True


def compute_option_q_values(
    transitions: list[Any],
    advs: list[float],
    clip_q: float = 3.0,
    min_oof_r2: float = 0.01,
) -> tuple[list[list[float] | None], dict[str, float]]:
    """
    Fit stage-separated out-of-fold option-conditioned Q-advantage critics Q(s, a) over `bio_meta.options`
    (Stage-1 `kind` without `group[0]` target leakage; Stage-2 `target` over concrete target attributes)
    using grouped K-fold CV. Each stage activates full-menu MPO E-steps independently when its OOF
    `q_r2 > min_oof_r2`; otherwise falls back cleanly to exact unbiased clipped-IS policy gradient + KL.
    """
    n = len(transitions)
    if n < 20 or len(advs) != n:
        return [None] * n, {"q_critic_r2": 0.0, "q_s1_r2": 0.0, "q_s2_r2": 0.0, "q_menu_active": 0.0}

    s1_indices = [i for i, tr in enumerate(transitions) if str(getattr(tr, "stage", "kind")) != "target"]
    s2_indices = [i for i, tr in enumerate(transitions) if str(getattr(tr, "stage", "kind")) == "target"]

    s1_menus, s1_r2, s1_active = _fit_stage_option_q(transitions, advs, s1_indices, "kind", clip_q, min_oof_r2)
    s2_menus, s2_r2, s2_active = _fit_stage_option_q(transitions, advs, s2_indices, "target", clip_q, min_oof_r2)

    q_menus: list[list[float] | None] = [None] * n
    for orig_i, qm in s1_menus.items():
        q_menus[orig_i] = qm
    for orig_i, qm in s2_menus.items():
        q_menus[orig_i] = qm

    active_frac = sum(1 for m in q_menus if m is not None) / max(1, n)
    # Weighted summary R^2 across stages with >= 20 valid samples
    w_s1 = len(s1_indices) if len(s1_indices) >= 20 else 0
    w_s2 = len(s2_indices) if len(s2_indices) >= 20 else 0
    if w_s1 + w_s2 > 0:
        q_r2 = (w_s1 * s1_r2 + w_s2 * s2_r2) / float(w_s1 + w_s2)
    else:
        q_r2 = 0.0
    return q_menus, {
        "q_critic_r2": round(q_r2, 4),
        "q_s1_r2": round(s1_r2, 4),
        "q_s2_r2": round(s2_r2, 4),
        "q_menu_active": round(active_frac, 4),
    }


def _fit_nested_critic(
    transitions: list[Any],
    X: np.ndarray,
    X_ext: np.ndarray,
    raw_returns: np.ndarray,
    tail_info: list[tuple[int, float]],
    worlds: np.ndarray,
    clip_adv: float,
    min_q_r2: float,
) -> tuple[np.ndarray, np.ndarray, list[list[float] | None], dict[str, Any]]:
    n = len(X)
    tail_rows, tail_weights = np.array(tail_info).T
    tail_rows = tail_rows.astype(np.intp)
    tail_weights[tail_weights <= 0.02] = 0.0

    def fit_value(train: np.ndarray, held: np.ndarray) -> tuple[np.ndarray, np.ndarray]:
        base_v = _ridge_fit_predict(X[train], raw_returns[train], X_ext)
        targets = (1 - tail_weights) * raw_returns + tail_weights * base_v[tail_rows]
        value = _ridge_fit_predict(X[train], targets[train], X[held])
        return targets[held] - value, base_v[:n][held]

    option_features = []
    transition_indices = []
    chosen_rows = []
    options_per_transition = []
    stages = []
    for i, tr in enumerate(transitions):
        opts = tr.bio_meta.get("options") or []
        if len(opts) != tr.num_options or not 0 <= tr.chosen_idx < len(opts):
            continue
        if not all(isinstance(opt, dict) for opt in opts):
            continue
        stage = "target" if tr.stage == "target" else "kind"
        chosen_rows.append(len(option_features) + tr.chosen_idx)
        options_per_transition.append(len(opts))
        bio = {**tr.bio_meta, "matSep": 0.0, "guardSep": 0.0}
        option_features.extend(_opt_feat(bio, opt, stage=stage) for opt in opts)
        transition_indices.append(i)
        stages.append(stage)
    menu_X = np.nan_to_num(np.array(option_features, dtype=np.float64), nan=0, posinf=0, neginf=0)
    chosen_rows = np.array(chosen_rows, dtype=np.intp)
    decision_rows = np.array(transition_indices, dtype=np.intp)
    chosen_X = menu_X[chosen_rows]
    stage_labels = np.array(stages, dtype=str)
    chosen_worlds = worlds[decision_rows]
    menu_starts = chosen_rows - np.array([transitions[i].chosen_idx for i in decision_rows], dtype=np.intp)
    counts = np.array(options_per_transition, dtype=np.intp)
    menu_worlds = np.repeat(chosen_worlds, counts)
    menu_stages = np.repeat(stage_labels, counts)

    def fit_q(train: np.ndarray, y: np.ndarray, predict_X: np.ndarray) -> np.ndarray:
        pred = _ridge_fit_predict(chosen_X[train], y[train], predict_X, lam_scale=0.02, lam_min=4, lam_max=40)
        return np.clip(pred, -clip_adv, clip_adv)

    def r2(y: np.ndarray, pred: np.ndarray) -> float:
        var = float(y.var())
        return 1 - float(np.mean((y - pred) ** 2)) / var if var > 1e-9 else 0.0

    advs = np.empty(n)
    value_predictions = np.empty(n)
    q_menus: list[list[float] | None] = [None] * n
    q_chosen = np.full(len(decision_rows), np.nan)
    unique_worlds = np.unique(worlds)
    for outer in unique_worlds:
        test = worlds == outer
        train = ~test
        inner_residuals = np.zeros(n)
        for inner in unique_worlds[unique_worlds != outer]:
            held = worlds == inner
            inner_residuals[held], _ = fit_value(train & ~held, held)
        center = inner_residuals[train].mean()
        scale = inner_residuals[train].std() + 1e-6
        y_q = np.clip((inner_residuals[decision_rows] - center) / scale, -clip_adv, clip_adv)
        residuals, base_v = fit_value(train, test)
        value_predictions[test] = base_v
        advs[test] = np.clip((residuals - center) / scale, -clip_adv, clip_adv)

        for stage in ("kind", "target"):
            chosen_stage = stage_labels == stage
            fit = chosen_stage & (chosen_worlds != outer)
            held = chosen_stage & (chosen_worlds == outer)
            inner_worlds = np.unique(chosen_worlds[fit])
            if fit.sum() < 20 or not held.any() or len(inner_worlds) < 2:
                continue
            inner_pred = np.zeros(len(decision_rows))
            for inner in inner_worlds:
                inner_held = fit & (chosen_worlds == inner)
                inner_pred[inner_held] = fit_q(fit & ~inner_held, y_q, chosen_X[inner_held])
            if r2(y_q[fit], inner_pred[fit]) <= min_q_r2:
                continue

            menu_mask = (menu_worlds == outer) & (menu_stages == stage)
            menu_preds = np.empty(len(menu_X))
            menu_preds[menu_mask] = fit_q(fit, y_q, menu_X[menu_mask])
            q_chosen[held] = menu_preds[chosen_rows[held]]
            for pos in np.flatnonzero(held):
                start = menu_starts[pos]
                q_menus[decision_rows[pos]] = menu_preds[start:start + options_per_transition[pos]].tolist()

    q_stats = {}
    for name, mask in (
        ("q_critic_r2", np.isfinite(q_chosen)),
        ("q_s1_r2", np.isfinite(q_chosen) & (stage_labels == "kind")),
        ("q_s2_r2", np.isfinite(q_chosen) & (stage_labels == "target")),
    ):
        q_stats[name] = round(r2(advs[decision_rows[mask]], q_chosen[mask]), 4) if mask.any() else 0.0
    q_stats["q_menu_active"] = round(float(np.isfinite(q_chosen).sum() / n), 4)
    q_stats["horizon_h"] = 6.0
    q_stats["tau_h"] = 3.0
    return advs, value_predictions, q_menus, q_stats


def save_critic_transitions(
    path: Path,
    transitions: list[Transition],
    seeds: tuple[int, ...],
    critic_version: str,
    cost_weights: dict[str, float] | None,
) -> None:
    fields = ("world_idx", "chimp_id", "stage", "time_h", "num_options", "chosen_idx", "terminal_alive")
    np.savez_compressed(
        path,
        seeds=np.array(seeds, dtype=np.int64),
        critic_version=critic_version,
        cost_weights=json.dumps(cost_weights, sort_keys=True),
        horizon_h=6.0,
        tau_h=3.0,
        **{key: np.array([getattr(tr, key) for tr in transitions]) for key in fields},
        terminal_time_h=np.array([tr.terminal_time_h for tr in transitions], dtype=np.float64),
        **{key: np.array([json.dumps(getattr(tr, key), separators=(",", ":")) for tr in transitions])
           for key in ("bio_meta", "terminal_bio_meta", "terminal_bout_integral")},
    )


def run_rl_training(
    backend: BaseD1Backend,
    mem_cfg: LadybugMemoryConfig,
    out_dir: Path,
    iters: int = 8,
    worlds_per_iter: int = 4,
    burn_in_days: float = 0.0,
    horizon_days: float = 1.0,
    min_age: float = 0.0,
    flat_menu: bool = False,
    temperature: float = 0.85,
    eta: float = 0.65,
    kl_alpha_start: float = 0.12,
    kl_alpha_end: float = 0.02,
    kl_anchor: str = "base",
    gamma: float = 0.97,
    lr: float = 1e-4,
    lr_end: float | None = None,
    epochs: int = 1,
    train_batch_size: int = 32,
    brier_weight: float = 0.0,
    max_train_samples: int = 0,          # 0 = train over 100% of rollout transitions (zero discard!)
    batch_window_ticks: int = 0,         # 0 = eliminate wait-rest inflation & version collisions
    dev_every: int = 2,
    dev_horizon_days: float = 1.0,
    dev_temperature: float = 0.8,
    dev_seeds: list[int] | None = None,
    reward_weights: dict[str, float] | None = None,
    advantage_mode: str = "critic",
    critic_horizon_h: float = 4.0,
    critic_tau_h: float = 2.0,
    critic_cost_weights: dict[str, float] | None = None,
    critic_version: str = "v11",
    require_min_worlds_cv: int = 0,
    v12_disambiguate: bool = False,
    base_max_tokens: int = 256,
    include_telemetry_v12: bool = False,
    monotonic_rollback: bool = False,
    rollback_deadband: float = 0.002,    # tightened from 0.020 -> 0.002
    initial_best_dev: float = -1e9,
    seed: int = 42,
    train_seed_offset: int = 0,
    smoke: bool = False,
    nested_cv: bool = False,
    incumbent_dev: dict[str, Any] | None = None,
) -> dict[str, Any]:
    nested = nested_cv or critic_version.lower() == "v12"
    seed_schedule = allocate_training_seeds(train_seed_offset, iters, worlds_per_iter, smoke=smoke)
    out_dir.mkdir(parents=True, exist_ok=True)
    history_path = out_dir / "history.jsonl"
    rng = random.Random(seed)
    best_dev = float(initial_best_dev)
    best_iter = -1
    best_dev_agg: dict[str, Any] | None = None
    best_stage_dev = -1e9
    best_stage_iter = -1
    best_stage_dev_agg: dict[str, Any] | None = None
    history: list[dict[str, Any]] = []
    t_start = time.monotonic()

    ref_state = backend.clone_adapter_state() if kl_anchor == "champion" else None
    if monotonic_rollback or nested:
        backend.save_adapter(out_dir / "best_adapter", meta={"iter": -1, "initial_best_dev": best_dev, "mem_cfg": asdict(mem_cfg)})

    def eval_dev() -> dict[str, Any]:
        return run_dev_eval(
            backend=backend,
            mem_cfg=mem_cfg,
            seeds=list(dev_seeds) if dev_seeds else (DEV_SEEDS_6 if nested else DEV_SEEDS),
            burn_in_days=burn_in_days,
            horizon_days=dev_horizon_days,
            min_age=min_age,
            temperature=dev_temperature,
            flat_menu=flat_menu,
            v12_disambiguate=v12_disambiguate,
            base_max_tokens=base_max_tokens,
            include_telemetry_v12=include_telemetry_v12,
        )

    if nested and dev_every > 0 and incumbent_dev is None:
        incumbent_dev = eval_dev()
    for it, train_seeds in enumerate(seed_schedule):
        it_t0 = time.monotonic()
        frac = it / max(1, iters - 1)
        kl_alpha = kl_alpha_start + frac * (kl_alpha_end - kl_alpha_start)
        if lr_end is not None:
            cur_lr = lr_end + 0.5 * (lr - lr_end) * (1.0 + math.cos(math.pi * frac))
        else:
            cur_lr = lr

        env_cfg: dict[str, Any] = {
            "seeds": train_seeds,
            "burnInDays": burn_in_days,
            "horizonDays": horizon_days,
            "minAge": min_age,
            "includeTensor": False,
            "includePacket": True,
            "includeBioMeta": True,
            "phaseMenu": False,
            "flatMenu": flat_menu,
            "maxBatchSize": 256,
            "batchWindowTicks": 0,
        }
        if v12_disambiguate:
            env_cfg["v12Disambiguate"] = True
        if base_max_tokens != 256:
            env_cfg["baseMaxTokens"] = int(base_max_tokens)
        if include_telemetry_v12:
            env_cfg["includeTelemetryV12"] = True
        if reward_weights:
            env_cfg["rewardWeights"] = dict(reward_weights)
        policy = MemoryAugmentedPolicy(backend, mem_cfg, temperature=temperature, seed=seed + it)
        try:
            with VecEnvBridge(env_cfg) as bridge:
                rollout: RolloutResult = collect_rollout(bridge, policy)
            train_agg = aggregate_stats(rollout.stats)
            graph_agg = policy.graph_summary()
        finally:
            policy.close()

        transitions = [tr for tr in rollout.transitions if tr.packet is not None and tr.num_options >= 2]
        critic_stats: dict[str, Any] = {}
        q_menus: list[list[float] | None] = [None] * len(transitions)
        if advantage_mode == "critic":
            if nested:
                save_critic_transitions(
                    out_dir / f"transitions-{it:03d}.npz", transitions, train_seeds, critic_version, critic_cost_weights,
                )
            advs, q_menus, critic_stats = _compute_critic(
                transitions,
                horizon_h=critic_horizon_h,
                tau_h=critic_tau_h,
                cost_weights=critic_cost_weights,
                critic_version=critic_version,
                require_min_worlds_cv=require_min_worlds_cv,
                nested=nested,
            )
            if not nested:
                q_menus, q_stats = compute_option_q_values(transitions, advs)
                critic_stats.update(q_stats)
        else:
            advs = compute_bout_advantages(transitions, gamma=gamma, phase_center=True)

        # Train on 100% of rollout transitions by default (max_train_samples <= 0); uniform shuffle only (no action-conditioned rare_action_boost)
        idxs = list(range(len(transitions)))
        rng.shuffle(idxs)
        if max_train_samples > 0 and len(idxs) > max_train_samples:
            idxs = idxs[:max_train_samples]

        sel_packets = [transitions[i].packet for i in idxs]
        sel_trans = [transitions[i] for i in idxs]
        sel_advs = [advs[i] for i in idxs]
        sel_q_menus = [q_menus[i] for i in idxs]

        # Compute exact reference probabilities for KL anchor (base model OR champion adapter)
        base_probs_list: list[list[float] | None] = [None] * len(sel_packets)
        if kl_alpha > 1e-6:
            ctx_mgr = backend.ref_weights(ref_state) if kl_anchor == "champion" else backend.base_weights()
            with ctx_mgr:
                bp, _ = backend.predict_action_batch(sel_packets, include_salience_q=False)
                base_probs_list = bp

        # Build doubly-robust MPO + unbiased clipped-IS policy gradient targets:
        targets: list[list[float]] = []
        weights: list[float] = []
        pg_chosen_idxs: list[int] = []
        pg_weights: list[float] = []
        pg_old_probs: list[float] = []
        for tr, adv, bp, qm in zip(sel_trans, sel_advs, base_probs_list, sel_q_menus):
            p_pi = float(tr.probs[tr.chosen_idx]) if 0 <= tr.chosen_idx < len(tr.probs) else 1.0
            beh = tr.behavior_probs
            p_mu = float(beh[tr.chosen_idx]) if (beh is not None and 0 <= tr.chosen_idx < len(beh)) else p_pi
            is_w = max(0.2, min(2.0, p_pi / max(1e-6, p_mu)))
            if qm is not None and len(qm) == len(tr.probs):
                q = mpo_soft_target(
                    probs=tr.probs,
                    chosen_idx=tr.chosen_idx,
                    advantage=0.0,
                    eta=eta,
                    base_probs=bp,
                    kl_alpha=kl_alpha,
                    q_values=qm,
                    residual_advantage=0.0,
                )
                pg_adv = float(adv) - float(qm[tr.chosen_idx])
            else:
                q = mpo_soft_target(
                    probs=tr.probs,
                    chosen_idx=tr.chosen_idx,
                    advantage=0.0,
                    eta=0.0,
                    base_probs=bp,
                    kl_alpha=kl_alpha,
                )
                pg_adv = float(adv)
            targets.append(q)
            weights.append(1.0)
            pg_chosen_idxs.append(int(tr.chosen_idx))
            pg_weights.append(is_w * float(eta) * pg_adv)
            pg_old_probs.append(max(1e-7, p_pi))

        train_info = backend.train_soft_targets(
            packets=sel_packets,
            targets=targets,
            weights=weights,
            lr=cur_lr,
            batch_size=train_batch_size,
            brier_weight=brier_weight,
            epochs=epochs,
            pg_chosen_idxs=pg_chosen_idxs,
            pg_weights=pg_weights,
            pg_old_probs=pg_old_probs,
        )

        rec: dict[str, Any] = {
            "iter": it,
            "train_seeds": train_seeds,
            "dev6_calibration_overlap": DECLARED_SEED_OVERLAP,
            "lr": round(cur_lr, 8),
            "kl_alpha": round(kl_alpha, 4),
            "kl_anchor": kl_anchor,
            "advantage_mode": advantage_mode,
            "critic_version": critic_version,
            "critic": critic_stats,
            "transitions": len(transitions),
            "trained_items": len(sel_packets),
            "loss": train_info["loss"],
            "train": train_agg,
            "graph": graph_agg,
            "iter_sec": round(time.monotonic() - it_t0, 2),
        }
        if include_telemetry_v12:
            rec["telemetry"] = aggregate_telemetry(rollout.stats, graph_summary=graph_agg, critic_stats=critic_stats)

        if dev_every > 0 and (nested or (it + 1) % dev_every == 0 or it == iters - 1):
            dev_agg = eval_dev()
            rec["dev"] = dev_agg
            s_dev = float(dev_agg["tier1_score"])
            deaths = int(dev_agg["deaths"])
            promote = deaths == 0 and s_dev > best_dev
            if nested:
                assert incumbent_dev is not None
                promote, reason = passes_v12_promotion(dev_agg, incumbent_dev, critic_stats.get("init_corr"), smoke=smoke)
                rec["promotion_reason"] = reason
            if not nested and deaths == 0 and s_dev > best_stage_dev:
                best_stage_dev = s_dev
                best_stage_iter = it
                best_stage_dev_agg = dev_agg
                backend.save_adapter(out_dir / "best_stage_adapter", meta={"iter": it, "dev": dev_agg, "mem_cfg": asdict(mem_cfg)})
            if promote:
                best_dev = s_dev
                best_iter = it
                best_dev_agg = dev_agg
                incumbent_dev = dev_agg
                backend.save_adapter(out_dir / "best_adapter", meta={"iter": it, "dev": dev_agg, "mem_cfg": asdict(mem_cfg)})
                if kl_anchor == "champion":
                    ref_state = backend.clone_adapter_state()
            elif nested or (monotonic_rollback and (deaths > 0 or s_dev < best_dev - rollback_deadband)):
                backend.load_adapter(out_dir / "best_adapter")
                rec["rolled_back"] = True

        backend.save_adapter(out_dir / "latest_adapter", meta={"iter": it, "train": train_agg, "mem_cfg": asdict(mem_cfg)})
        history.append(rec)
        with history_path.open("a", encoding="utf-8") as f:
            f.write(json.dumps(rec) + "\n")
        print(json.dumps({
            "iter": it,
            "train_seeds": train_seeds,
            "dev6_calibration_overlap": DECLARED_SEED_OVERLAP,
            "lr": round(cur_lr, 7),
            "loss": rec["loss"],
            "train_t1": train_agg["tier1_score"],
            "train_fruit": train_agg["fruit_share"],
            "train_party": train_agg["mean_party_size"],
            "train_fb": train_agg["fallbacks"],
            "dev_t1": rec.get("dev", {}).get("tier1_score"),
            "dev_fruit": rec.get("dev", {}).get("fruit_share"),
            "dev_party": rec.get("dev", {}).get("mean_party_size"),
            "dev_fb": rec.get("dev", {}).get("fallbacks"),
            "critic_r2": critic_stats.get("critic_r2"),
            "init_corr": critic_stats.get("init_corr"),
            "rolled_back": rec.get("rolled_back", False),
            "graph_eps": graph_agg.get("episodes", 0),
            "eat_fruit_eps": graph_agg.get("eat_fruit_episodes", 0),
            "mem_surv": graph_agg.get("memory_survived_budget_rate", 1.0),
            "sec": rec["iter_sec"],
        }), flush=True)

    max_abs_ic = max((abs(_safe_float(r.get("critic", {}).get("init_corr"), 0.0)) for r in history), default=0.0)
    kept_ics = [abs(_safe_float(r.get("critic", {}).get("init_corr"), 0.0)) for r in history if not r.get("rolled_back")]
    max_kept_ic = max(kept_ics, default=max_abs_ic)
    summary = {
        "model_id": backend.model_id,
        "mem_cfg": asdict(mem_cfg),
        "critic_version": critic_version,
        "train_seed_schedule": seed_schedule,
        "dev6_calibration_overlap": DECLARED_SEED_OVERLAP,
        "iters": iters,
        "best_iter": best_iter,
        "best_dev_tier1": round(best_dev, 4) if best_iter >= 0 else None,
        "best_dev": best_dev_agg,
        "best_stage_iter": best_stage_iter,
        "best_stage_dev_tier1": round(best_stage_dev, 4) if best_stage_iter >= 0 else None,
        "best_stage_dev": best_stage_dev_agg,
        "final_dev": history[-1].get("dev") if history else None,
        "final_promotion_reason": history[-1].get("promotion_reason") if history else None,
        "final_critic": history[-1].get("critic") if history else None,
        "max_abs_init_corr": max_abs_ic,
        "max_kept_abs_init_corr": max_kept_ic,
        "total_sec": round(time.monotonic() - t_start, 2),
    }
    (out_dir / "summary.json").write_text(json.dumps(summary, indent=2), encoding="utf-8")
    return summary


def run_closed_loop_threats(
    backend: BaseD1Backend,
    mem_cfg: LadybugMemoryConfig,
    seeds: list[int] = THREAT_SEEDS,
    temperature: float = 0.4,
    flat_menu: bool = False,
    control_min_age: float = 0.0,
    v12_disambiguate: bool = False,
    base_max_tokens: int = 256,
) -> dict[str, Any]:
    """Run live 15-minute closed-loop snake & stranger-playback episodes via src/rl/closed-loop-threats.ts."""
    node = os.environ.get("CHIMPBENCH_NODE") or shutil.which("node")
    if not node:
        raise RuntimeError("node executable not found")
    proc = subprocess.Popen(
        [node, "--import", "tsx", str(REPO_ROOT / "src/rl/closed-loop-threats.ts")],
        cwd=str(REPO_ROOT),
        stdin=subprocess.PIPE,
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        text=True,
        bufsize=1,
    )
    policy = MemoryAugmentedPolicy(backend, mem_cfg, temperature=temperature, seed=77)
    try:
        def rpc(msg: dict[str, Any]) -> dict[str, Any]:
            assert proc.stdin and proc.stdout
            proc.stdin.write(json.dumps(msg) + "\n")
            proc.stdin.flush()
            line = proc.stdout.readline()
            if not line:
                err = proc.stderr.read() if proc.stderr else ""
                raise RuntimeError(f"closed-loop-threats exited: {err}")
            resp = json.loads(line)
            if not resp.get("ok"):
                raise RuntimeError(f"closed-loop-threats error: {resp.get('error')}")
            return resp

        init_cfg: dict[str, Any] = {
            "seeds": seeds,
            "durationTicks": 60,
            "batchWindowTicks": 0,
            "flatMenu": flat_menu,
            "controlMinAge": control_min_age,
            "includePacket": True,
            "includeTensor": False,
            "includeBioMeta": True,
            "rulesOnly": False,
        }
        if v12_disambiguate:
            init_cfg["v12Disambiguate"] = True
        if base_max_tokens != 256:
            init_cfg["baseMaxTokens"] = int(base_max_tokens)
        resp = rpc({"cmd": "init", "config": init_cfg})
        batch = resp.get("batch", [])
        done = bool(resp.get("done", False))
        while not done and batch:
            decs = policy(batch)
            acts = [{"reqId": int(item["reqId"]), "index": int(ci)} for item, (ci, _) in zip(batch, decs)]
            resp = rpc({"cmd": "step", "actions": acts})
            batch = resp.get("batch", [])
            done = bool(resp.get("done", False))
        result = resp.get("summary") or rpc({"cmd": "summary"}).get("summary", {})
        result["graph"] = policy.graph_summary()
        try:
            rpc({"cmd": "close"})
        except Exception:
            pass
        return result
    finally:
        policy.close()
        if proc.poll() is None:
            proc.kill()
            proc.wait(timeout=2)
        for s in (proc.stdin, proc.stdout, proc.stderr):
            if s is not None:
                try:
                    s.close()
                except Exception:
                    pass


def run_sealed_eval(
    backend: BaseD1Backend,
    mem_cfg: LadybugMemoryConfig,
    seeds: list[int] = SEALED_SEEDS_V11,
    days: float = 7.0,
    burn_in_days: float = 0.0,
    min_age: float = 0.0,
    flat_menu: bool = False,
    temperature: float = 0.8,
    batch_window_ticks: int = 0,
    persist_dir: Path | None = None,
    v12_disambiguate: bool = False,
    base_max_tokens: int = 256,
    include_telemetry_v12: bool = False,
    smoke_fixture: bool = False,
    phase: str = "G1",
    blinded_file: Path | None = None,
    checkpoint_prefix: Path | None = None,
    resume: Path | None = None,
) -> dict[str, Any]:
    """Run the frozen Tier-3 evaluation with phase-gated results and periodic checkpoints."""
    from runtime_checkpoint import policy_checkpoint_file, restore_policy_checkpoint, save_policy_checkpoint

    policy = MemoryAugmentedPolicy(backend, mem_cfg, temperature=temperature, seed=303, persist_dir=persist_dir)
    resume_hash = ""
    if resume is not None:
        resume = resume.resolve()
        header = json.loads(resume.with_suffix("").with_suffix(".json").read_text(encoding="utf-8"))
        resume_hash = header["policyCheckpointHash"]
        restore_policy_checkpoint(policy, policy_checkpoint_file(Path(f"{resume}.policy.zip"), resume_hash), resume_hash)
    if days >= 30 and checkpoint_prefix is None:
        if persist_dir is None:
            raise ValueError("A checkpoint prefix is required for runs of 30 days or longer")
        checkpoint_prefix = persist_dir / "simulation"
    node = os.environ.get("CHIMPBENCH_NODE") or shutil.which("node")
    if not node:
        raise RuntimeError("node executable not found")
    if smoke_fixture:
        if not seeds or not set(seeds) <= set(SMOKE_FIXTURE_SEEDS):
            raise ValueError("Smoke requires dedicated fixture seeds")
        stats = run_dev_eval(
            backend, mem_cfg, seeds=seeds, burn_in_days=burn_in_days, horizon_days=days, min_age=min_age,
            temperature=temperature, flat_menu=flat_menu, persist_dir=persist_dir,
            v12_disambiguate=v12_disambiguate, base_max_tokens=base_max_tokens,
            include_telemetry_v12=include_telemetry_v12,
        )
        protocol_hash = subprocess.check_output(
            [node, "--import", "tsx", "--input-type=module", "-e",
             "import { protocolHash } from './scripts/lib/protocol-hash.ts'; console.log(protocolHash());"],
            cwd=REPO_ROOT, text=True,
        ).strip()
        return {
            "protocolHash": protocol_hash,
            "protocolHashMatch": protocol_hash == "215ed6ab282a57de",
            "waitingRestShare": stats["waiting_rest_share"],
            "waitingRestTicksByWorld": stats["waiting_rest_ticks_by_world"],
            **{key: stats[key] for key in ("fallbacks", "decisions", "deaths", "graph")},
        }
    proc = subprocess.Popen(
        [node, "--import", "tsx", str(REPO_ROOT / "src/rl/sealed-field.ts")],
        cwd=str(REPO_ROOT),
        stdin=subprocess.PIPE,
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        text=True,
        bufsize=1,
    )
    try:
        def rpc(msg: dict[str, Any]) -> dict[str, Any]:
            assert proc.stdin and proc.stdout
            proc.stdin.write(json.dumps(msg) + "\n")
            proc.stdin.flush()
            line = proc.stdout.readline()
            if not line:
                err = proc.stderr.read() if proc.stderr else ""
                raise RuntimeError(f"sealed-field exited: {err}")
            resp = json.loads(line)
            if not resp.get("ok"):
                raise RuntimeError(f"sealed-field error: {resp.get('error')}")
            return resp

        init_cfg: dict[str, Any] = {
            "seeds": seeds,
            "days": days,
            "burnInDays": burn_in_days,
            "minAge": min_age,
            "phaseMenu": False,
            "flatMenu": flat_menu,
            "includeTensor": False,
            "includePacket": True,
            "includeBioMeta": True,
            "maxBatchSize": 256,
            "batchWindowTicks": 0,
            "rulesOnly": False,
            "phase": phase,
            "blindedFile": str(blinded_file.resolve()) if blinded_file else "",
            "checkpointPrefix": str(checkpoint_prefix.resolve()) if checkpoint_prefix else "",
            "resume": str(resume) if resume else "",
            "policyCheckpointHash": resume_hash,
        }
        if v12_disambiguate:
            init_cfg["v12Disambiguate"] = True
        if base_max_tokens != 256:
            init_cfg["baseMaxTokens"] = int(base_max_tokens)
        if include_telemetry_v12:
            init_cfg["includeTelemetryV12"] = True
        resp = rpc({"cmd": "init", "config": init_cfg})
        while not resp.get("done", False):
            if "checkpointFile" in resp:
                file = Path(resp["checkpointFile"])
                sha256 = save_policy_checkpoint(policy, Path(f"{file}.policy.zip"), content_addressed=True)
                resp = rpc({"cmd": "checkpoint", "policyCheckpointHash": sha256})
                continue
            batch = resp["batch"]
            if not batch:
                raise RuntimeError("sealed-field stopped without a decision or checkpoint")
            decs = policy(batch)
            acts = [{"reqId": int(item["reqId"]), "index": int(ci)} for item, (ci, _) in zip(batch, decs)]
            resp = rpc({"cmd": "step", "actions": acts})
        result = resp.get("scorecard") or resp.get("result") or {}
        graph_sum = policy.graph_summary()
        result["graph"] = graph_sum
        if include_telemetry_v12 and isinstance(resp.get("stats"), list):
            result["telemetry"] = aggregate_telemetry(resp["stats"], graph_summary=graph_sum)
        try:
            rpc({"cmd": "close"})
        except Exception:
            pass
        return result
    finally:
        policy.close()
        if proc.poll() is None:
            proc.kill()
            proc.wait(timeout=2)
        for s in (proc.stdin, proc.stdout, proc.stderr):
            if s is not None:
                try:
                    s.close()
                except Exception:
                    pass


def make_backend(args: argparse.Namespace) -> BaseD1Backend:
    if args.model == "mock":
        backend: BaseD1Backend = MockD1OmniBackend()
    else:
        backend = D1OmniBackend(
            model_id=args.model,
            rank=args.rank,
            alpha=args.alpha,
            seed=args.seed,
            device=args.device,
            local_files_only=args.local_files_only,
        )
    if args.adapter:
        backend.load_adapter(Path(args.adapter))
    return backend


def make_mem_cfg(args: argparse.Namespace) -> LadybugMemoryConfig:
    return LadybugMemoryConfig(
        mode=args.memory_mode,
        salience_threshold=args.salience_threshold,
        lr_pos=args.lr_pos,
        lr_neg=args.lr_neg,
        negativity_boost=args.negativity_boost,
        sym_lambda=args.sym_lambda,
        amyg_gated_aversive_fusion=bool(getattr(args, "amyg_gated_aversive_fusion", False)),
        use_neural_salience=args.use_neural_salience,
        bio_plasticity=not getattr(args, "no_bio_plasticity", False),
    )


def build_arg_parser() -> argparse.ArgumentParser:
    p = argparse.ArgumentParser(description="ChimpBench v12 d1-Omni + Entity-Relational Ladybug RL Trainer")
    p.add_argument("cmd", choices=["train", "eval-dev", "eval-threats", "eval-sealed", "g6-seeds"])
    p.add_argument("--model", default="LiquidAI/d1-omni-600M")
    p.add_argument("--adapter", default="")
    p.add_argument("--device", default="auto")
    p.add_argument("--local-files-only", action="store_true")
    p.add_argument("--rank", type=int, default=16)
    p.add_argument("--alpha", type=float, default=32.0)
    p.add_argument("--seed", type=int, default=42)
    p.add_argument("--out", default="artifacts/v12/run")
    # Memory / Ladybug axes
    p.add_argument("--memory-mode", choices=["off", "context", "fusion"], default="context")
    p.add_argument("--sym-lambda", type=float, default=0.0)
    p.add_argument("--amyg-gated-aversive-fusion", action="store_true")
    p.add_argument("--salience-threshold", type=float, default=0.12)
    p.add_argument("--lr-pos", type=float, default=0.22)
    p.add_argument("--lr-neg", type=float, default=0.42)
    p.add_argument("--negativity-boost", type=float, default=1.6)
    p.add_argument("--use-neural-salience", action="store_true")
    p.add_argument("--no-bio-plasticity", action="store_true")
    p.add_argument("--persist-graph-dir", default="")
    # v12 packet / critic / telemetry flags
    p.add_argument("--critic-version", choices=["v11", "v12"], default="v11")
    p.add_argument("--v12-disambiguate", action="store_true")
    p.add_argument("--base-max-tokens", type=int, default=256)
    p.add_argument("--include-telemetry-v12", action="store_true")
    p.add_argument("--require-min-worlds-cv", type=int, default=0)
    # RL axes
    p.add_argument("--iters", type=int, default=8)
    p.add_argument("--worlds", type=int, help="Worlds per iteration (default: 5 for v12, 4 for v11)")
    p.add_argument("--train-seed-offset", type=int, default=0)
    p.add_argument("--g6-commitment", help="Published SHA-256 commitment for the G6 reveal")
    p.add_argument("--g6-reveal", help="Revealed UTF-8 text for the G6 seed draw")
    p.add_argument("--burn-in-days", type=float, default=0.0)
    p.add_argument("--horizon-days", type=float, default=1.0)
    p.add_argument("--min-age", type=float, default=0.0)
    p.add_argument("--flat-menu", action="store_true")
    p.add_argument("--dev-horizon-days", type=float, default=1.0)
    p.add_argument("--dev-every", type=int, default=2)
    p.add_argument("--temperature", type=float, default=0.85)
    p.add_argument("--eta", type=float, default=0.65)
    p.add_argument("--kl-start", type=float, default=0.12)
    p.add_argument("--kl-end", type=float, default=0.02)
    p.add_argument("--lr", type=float, default=1e-4)
    p.add_argument("--batch-size", type=int, default=32)
    p.add_argument("--brier-weight", type=float, default=0.0)
    p.add_argument("--max-train-samples", type=int, default=0)
    p.add_argument("--batch-window-ticks", type=int, default=0)
    # Eval overrides
    p.add_argument("--dev-seeds", default="", help="Dev seed preset ('dev4', 'dev6', '4', '6') or comma-separated ints (default: dev6 for eval-dev, dev4 for train)")
    p.add_argument("--sealed-days", type=float, default=7.0)
    p.add_argument("--sealed-phase", choices=("G1", "G2", "G3", "G4", "G5", "G6"), default="G1")
    p.add_argument("--sealed-seeds", type=int, nargs="+")
    p.add_argument("--checkpoint-prefix", type=Path)
    p.add_argument("--resume", type=Path)
    return p


def _resolve_dev_seeds(spec: str, default_six: bool = False) -> list[int]:
    s = spec.strip().lower()
    if not s:
        return list(DEV_SEEDS_6 if default_six else DEV_SEEDS)
    if s in ("6", "dev6", "dev_seeds_6"):
        return list(DEV_SEEDS_6)
    if s in ("4", "dev4", "dev_seeds"):
        return list(DEV_SEEDS)
    return [int(x.strip()) for x in s.split(",") if x.strip()]


def main() -> None:
    parser = build_arg_parser()
    args = parser.parse_args()
    if args.cmd == "g6-seeds":
        if args.g6_commitment is None or args.g6_reveal is None:
            parser.error("g6-seeds requires --g6-commitment and --g6-reveal")
        try:
            seeds = g6_seeds(args.g6_commitment, args.g6_reveal.encode("utf-8"))
        except ValueError as exc:
            parser.error(str(exc))
        print(json.dumps({"seeds": seeds, "dev6_calibration_overlap": DECLARED_SEED_OVERLAP}))
        return
    backend = make_backend(args)
    mem_cfg = make_mem_cfg(args)
    out_dir = Path(args.out)
    persist_dir = Path(args.persist_graph_dir) if args.persist_graph_dir else None

    if args.cmd == "train":
        res = run_rl_training(
            backend=backend,
            mem_cfg=mem_cfg,
            out_dir=out_dir,
            iters=args.iters,
            worlds_per_iter=args.worlds if args.worlds is not None else (5 if args.critic_version == "v12" else 4),
            burn_in_days=args.burn_in_days,
            horizon_days=args.horizon_days,
            min_age=args.min_age,
            flat_menu=args.flat_menu,
            temperature=args.temperature,
            eta=args.eta,
            kl_alpha_start=args.kl_start,
            kl_alpha_end=args.kl_end,
            lr=args.lr,
            train_batch_size=args.batch_size,
            brier_weight=args.brier_weight,
            max_train_samples=args.max_train_samples,
            batch_window_ticks=0,
            dev_every=args.dev_every,
            dev_horizon_days=args.dev_horizon_days,
            dev_seeds=_resolve_dev_seeds(args.dev_seeds, default_six=args.critic_version == "v12"),
            critic_version=args.critic_version,
            require_min_worlds_cv=args.require_min_worlds_cv,
            v12_disambiguate=args.v12_disambiguate,
            base_max_tokens=args.base_max_tokens,
            include_telemetry_v12=args.include_telemetry_v12,
            seed=args.seed,
            train_seed_offset=args.train_seed_offset,
        )
    elif args.cmd == "eval-dev":
        res = run_dev_eval(
            backend=backend,
            mem_cfg=mem_cfg,
            seeds=_resolve_dev_seeds(args.dev_seeds, default_six=True),
            burn_in_days=args.burn_in_days,
            horizon_days=args.dev_horizon_days,
            min_age=args.min_age,
            flat_menu=args.flat_menu,
            temperature=args.temperature,
            persist_dir=persist_dir,
            v12_disambiguate=args.v12_disambiguate,
            base_max_tokens=args.base_max_tokens,
            include_telemetry_v12=args.include_telemetry_v12,
        )
        out_dir.mkdir(parents=True, exist_ok=True)
        (out_dir / "dev_eval.json").write_text(json.dumps(res, indent=2), encoding="utf-8")
    elif args.cmd == "eval-threats":
        res = run_closed_loop_threats(
            backend=backend, mem_cfg=mem_cfg, temperature=0.4,
            flat_menu=args.flat_menu, control_min_age=args.min_age,
            v12_disambiguate=args.v12_disambiguate, base_max_tokens=args.base_max_tokens,
        )
        out_dir.mkdir(parents=True, exist_ok=True)
        (out_dir / "threats_eval.json").write_text(json.dumps(res, indent=2), encoding="utf-8")
    else:
        res = run_sealed_eval(
            backend=backend,
            mem_cfg=mem_cfg,
            days=args.sealed_days,
            burn_in_days=args.burn_in_days,
            min_age=args.min_age,
            flat_menu=args.flat_menu,
            temperature=0.8,
            persist_dir=persist_dir,
            v12_disambiguate=args.v12_disambiguate,
            base_max_tokens=args.base_max_tokens,
            include_telemetry_v12=args.include_telemetry_v12,
            seeds=args.sealed_seeds or SEALED_SEEDS_V11,
            phase=args.sealed_phase,
            blinded_file=out_dir / "blinded.json",
            checkpoint_prefix=args.checkpoint_prefix or out_dir / "simulation",
            resume=args.resume,
        )
        out_dir.mkdir(parents=True, exist_ok=True)
        (out_dir / f"sealed_{int(args.sealed_days)}d.json").write_text(json.dumps(res, indent=2), encoding="utf-8")

    print(json.dumps(res, indent=2))


if __name__ == "__main__":
    main()
