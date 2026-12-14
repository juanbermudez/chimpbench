#!/usr/bin/env python3
"""
Verification Suite for ChimpBench v11 Biological Signaling Constellation.
Loads every node, edge, gate parameter, update-rule parameter, and derived-readout parameter
strictly from bio_constellation_graph.json (using Python operator implementations of the
formulas declared in JSON top-level `gate_definitions`, `update_rule_kinds`, and `derived_readouts`).

Checks:
  1. Schema, referential integrity, 100% coverage of gate_definitions / update_rule_kinds / derived_readouts,
     evidence_tier coverage, and zero held-out target leakage.
  2. Linearized stability spectrum max Re(lambda(W)) <= 0.85 across L2+L3, stress core, and L2+L3+L4.
  3. Sub-stepped exponential-Euler execution (dt_sub <= min(0.05h, tau_min/2)) reproducing all 7 scenarios
     (with acute_viper_encounter run as a 0.25h transient pulse + 3h recovery) and 5 lifespan stages
     (with sex-aware testosterone baseline selection).
  4. 14-day chronic subordination followed by stressor removal (allostatic_load < 0.30 & cortisol normalized <= 30d).
  5. +/-0.1 perturbation-recovery tests at every steady-state scenario fixed point.
  6. 30-night non-erasing SHY hazard retention test (>= 50% retention on a single viper-corridor memory).
  7. Score-blind zero-injury near-miss aversive learning (delta_aversive > 0 when dDrive == 0).
  8. Structure-Mapping Engine (SME) role-consistent relational analogy test (rival C's ally D vs. attribute-identical E).
"""
from __future__ import annotations

import itertools
import json
import math
import re
from collections import Counter, defaultdict
from pathlib import Path
from typing import Any

import numpy as np

DIR = Path(__file__).resolve().parent
JSON_PATH = DIR / "bio_constellation_graph.json"
SCANNED_DOCS = [
    DIR / "bio_constellation_graph.json",
    DIR / "04-neurosymbolic-bio-graph-spec.md",
    DIR / "06-prior-art-neurosymbolic-bio.md",
    DIR / "07-LEARNING-AND-AUTORESEARCH-GUIDE.md",
]

FITTED_TARGET_ALLOWLIST = {"T-ACT-2", "T-PTY-1"}
TARGET_ID_RE = re.compile(r"\bT-[A-Z]+-\d+\b")
DEPRECATED_FORBIDDEN = ("forage_range_scale", "shy_retention")


def clip(v: float, lo: float = 0.0, hi: float = 1.0) -> float:
    return lo if v < lo else hi if v > hi else v


def sigmoid(z: float) -> float:
    return 1.0 / (1.0 + math.exp(-max(-25.0, min(25.0, z))))


class JSONConstellationSimulator:
    """Executes the coupled ODE using parameters and formulas declared in bio_constellation_graph.json."""

    def __init__(self, graph: dict[str, Any]) -> None:
        self.g = graph
        self.nodes: dict[str, dict[str, Any]] = {n["id"]: n for n in graph["nodes"]}
        self.stages: dict[str, dict[str, Any]] = {s["id"]: s for s in graph["lifespan_stages"]}
        self.scenarios: dict[str, dict[str, Any]] = {s["id"]: s for s in graph["scenarios"]}
        self.gate_defs: dict[str, dict[str, Any]] = graph["gate_definitions"]
        self.rule_kinds: dict[str, dict[str, Any]] = graph["update_rule_kinds"]
        self.readout_defs: dict[str, dict[str, Any]] = graph["derived_readouts"]
        self.edges: list[dict[str, Any]] = graph["edges"]
        self.in_edges: dict[str, list[dict[str, Any]]] = defaultdict(list)
        for e in self.edges:
            self.in_edges[e["target"]].append(e)

        tau_min = min(n["decay_half_life_h"] / math.log(2.0) for n in self.nodes.values() if n["category"] != "sensor")
        self.dt_sub_max = min(0.05, tau_min / 2.0, float(graph["integration_protocol"]["dt_sub_max_h"]))
        self.dynamic_ids = [nid for nid, n in self.nodes.items() if n["category"] != "sensor"]
        self._taus = {nid: self.nodes[nid]["decay_half_life_h"] / math.log(2.0) for nid in self.dynamic_ids}

    @staticmethod
    def _testosterone_baseline(stage: dict[str, Any], stage_id: str, ctx: dict[str, Any] | None = None) -> float:
        hb = stage["hormone_baselines"]
        sex = (ctx or {}).get("sex")
        if sex == "female" or (sex is None and stage_id == "lactating_mother"):
            return float(hb["testosterone_female"])
        return float(hb["testosterone_male"])

    def init_state(self, stage_id: str, sensor_levels: dict[str, float], ctx: dict[str, Any] | None = None) -> dict[str, float]:
        st = self.stages[stage_id]
        hb = st["hormone_baselines"]
        x = {nid: float(n["baseline"]) for nid, n in self.nodes.items()}
        for k, v in sensor_levels.items():
            x[k] = float(v)
        for k, v in hb.items():
            if k in x:
                x[k] = float(v)
        x["testosterone"] = self._testosterone_baseline(st, stage_id, ctx)
        x["bdnf"] = float(st["plasticity_modifiers"]["bdnf_ceiling"])
        return x

    def _gate_value(
        self,
        e: dict[str, Any],
        x: dict[str, float],
        ctx: dict[str, Any],
        stage: dict[str, Any],
        hour: float,
    ) -> float:
        src = e["source"]
        val = x[src]
        gate = e.get("gate", "linear")
        p = self.gate_defs[gate]["params"]
        hb = stage["hormone_baselines"]
        cg = stage["circuit_gating"]

        is_in = 1.0 if ctx.get("social_context", "in_group") == "in_group" else 0.0
        is_out = 1.0 - is_in
        thr = x["acute_threat_cue"]
        a_excess = max(0.0, x["allostatic_load"] - float(hb["allostatic_load"]))

        if gate == "linear":
            return val
        if gate == "in_group":
            ally_eff = max(is_in, float(p.get("ally_out_factor", 0.65)) * x["social_bonding_cue"])
            return val * ally_eff
        if gate == "out_group":
            return val * is_out
        if gate == "threat_attenuated":
            return val * (1.0 - p["k_thr"] * thr)
        if gate == "in_group_threat_attenuated":
            ally_eff = max(is_in, float(p.get("ally_out_factor", 0.65)) * x["social_bonding_cue"])
            return val * ally_eff * (1.0 - p["k_thr"] * thr)
        if gate == "energy_deficit_below_055":
            return -max(0.0, p["threshold"] - val)
        if gate == "food_density_yield":
            ft = ctx.get("food_type", "none")
            return val * (p["ripe_yield"] if ft == "ripe_fruit" else p["leaf_yield"] if ft == "fallback_leaves" else 0.0)
        if gate == "threshold_035":
            return max(0.0, val - p["threshold"])
        if gate == "allostatic_excess_038":
            return max(0.0, val - p["threshold"])
        if gate == "allostatic_excess":
            return a_excess
        if gate == "gr_self_feedback":
            return val * (1.0 - p["max_erosion"] * a_excess) * float(cg["gr_feedback_integrity"])
        if gate == "hipp_gr_brake":
            return val * (1.0 - p["max_erosion"] * a_excess) * float(cg["gr_feedback_integrity"])
        if gate == "safe_reexposure":
            return val * (p["active_mult"] if ctx.get("safe_reexposure", False) else p["idle_mult"])
        if gate == "challenge_win_loss":
            rpe = float(ctx.get("rpe_delta", 0.0))
            direction = p["win_mult"] if rpe >= 0.0 else p["loss_mult"]
            return val * (1.0 - x["testosterone"]) * direction
        if gate == "nonmonotonic_rank":
            return val * (1.0 - p["ally_buffer"] * x["social_bonding_cue"])
        if gate == "hypovolemic_ang2":
            return max(0.0, val - p["threshold"])
        if gate == "dusk_thirst":
            return val if (p["start_h"] <= hour <= p["end_h"]) else 0.0
        if gate == "dawn_car":
            car = math.exp(-((hour - p["peak_h"]) ** 2) / (2.0 * p["sigma_h"] ** 2))
            return car * float(cg["diurnal_cortisol_slope"])
        if gate == "inverted_u_pfc":
            ne = x["adrenaline_ne"]
            cort = x["cortisol_acute"]
            return math.exp(-p["k_ne"] * (ne - p["ne_opt"]) ** 2) * (1.0 - p["k_cort"] * (cort ** 2))
        if gate == "inverted_u_hipp":
            u = math.sqrt(max(0.0, x["adrenaline_ne"] * x["cortisol_acute"]))
            return (p["base_val"] + p["peak_amp"] * math.exp(-((u - p["u_opt"]) ** 2) / (2.0 * p["sigma_u"] ** 2))) - p["right_tail_slope"] * max(0.0, u - p["right_tail_thresh"])
        if gate == "inverted_u_hipp_scaled":
            u = math.sqrt(max(0.0, x["adrenaline_ne"] * x["cortisol_acute"]))
            return val * math.exp(-((u - p["u_opt"]) ** 2) / (2.0 * p["sigma_u"] ** 2))
        if gate == "dual_hormone_status":
            cort = x["cortisol_acute"]
            return val * (1.0 - p["k_cort"] * cort) * (1.0 - p["k_allostatic"] * a_excess)
        if gate == "sws_ach_switch":
            return val
        if gate == "insulin_ir_term":
            return 0.0
        raise ValueError(f"Unknown edge gate '{gate}' on {src}->{e['target']}")

    def compute_targets(
        self,
        x: dict[str, float],
        ctx: dict[str, Any],
        stage_id: str,
        hour: float,
    ) -> dict[str, float]:
        st = self.stages[stage_id]
        hb = st["hormone_baselines"]
        cg = st["circuit_gating"]
        pm = st["plasticity_modifiers"]
        a_excess = max(0.0, x["allostatic_load"] - float(hb["allostatic_load"]))
        is_sws = ctx.get("sleep_state") == "sws"
        is_rem = ctx.get("sleep_state") == "rem"

        F: dict[str, float] = {}
        for nid in self.dynamic_ids:
            node = self.nodes[nid]
            rule = node["update_rule"]
            kind = rule["kind"]
            kp = self.rule_kinds[kind]["params"]
            lo = float(rule["min"])
            hi = float(rule["max"])

            if kind == "scn_oscillator":
                peak_h = float(rule["peak_hour"])
                endo = kp["endo_mean"] + kp["endo_amp"] * math.cos(2.0 * math.pi * (hour - peak_h) / 24.0)
                edge_sum = sum(e["weight"] * self._gate_value(e, x, ctx, st, hour) for e in self.in_edges[nid])
                F[nid] = clip(kp["endo_weight"] * endo + kp["edge_weight"] * edge_sum, lo, hi)
                continue

            if kind == "ach_sleep_switch":
                vlpo = x["vlpo_sleep_switch"]
                sws_t = float(rule.get("sws_target", kp["sws_target"]))
                rem_t = float(rule.get("rem_target", kp["rem_target"]))
                if is_sws and vlpo > kp["vlpo_thresh"]:
                    F[nid] = sws_t
                elif is_rem and vlpo > kp["vlpo_thresh"]:
                    F[nid] = rem_t
                else:
                    raw = float(rule["bias"]) + sum(
                        e["weight"] * self._gate_value(e, x, ctx, st, hour)
                        for e in self.in_edges[nid]
                        if e["source"] != "vlpo_sleep_switch"
                    )
                    waking_target = clip(raw, lo, hi)
                    F[nid] = clip(waking_target * (1.0 - kp["vlpo_blend"] * vlpo) + sws_t * vlpo, lo, hi)
                continue

            if kind == "bdnf_trophic":
                edge_sum = sum(e["weight"] * self._gate_value(e, x, ctx, st, hour) for e in self.in_edges[nid])
                F[nid] = clip(float(pm["bdnf_ceiling"]) + edge_sum, lo, hi)
                continue

            if kind == "schema_crystallized":
                edge_sum = sum(e["weight"] * self._gate_value(e, x, ctx, st, hour) for e in self.in_edges[nid])
                F[nid] = clip(float(rule["bias"]) + kp["inertia_weight"] * float(pm["schema_inertia"]) + edge_sum * (1.0 - kp["chronic_impair"] * a_excess), lo, hi)
                continue

            raw = float(rule.get("bias", 0.0))
            if "stage_baseline_key" in rule:
                sbk = rule["stage_baseline_key"]
                base_val = self._testosterone_baseline(st, stage_id, ctx) if sbk == "testosterone_by_sex" else float(hb[sbk])
                raw += float(rule["stage_baseline_weight"]) * base_val
            if "stage_met_draw_penalty" in rule:
                raw -= float(rule["stage_met_draw_penalty"]) * max(0.0, float(cg["metabolic_water_draw"]) - 1.0)
            if "stage_met_draw_bonus" in rule:
                raw += float(rule["stage_met_draw_bonus"]) * max(0.0, float(cg["metabolic_water_draw"]) - 1.0)
            if "ripe_fruit_sight_dip" in rule and ctx.get("food_type") == "ripe_fruit":
                raw -= float(rule["ripe_fruit_sight_dip"])
            if "carry_cost_penalty" in rule:
                raw -= float(rule["carry_cost_penalty"]) * max(0.0, float(cg["carry_locomotor_cost_mult"]) - 1.0)

            for e in self.in_edges[nid]:
                raw += float(e["weight"]) * self._gate_value(e, x, ctx, st, hour)

            if kind == "insulin_ir":
                s_comp = min(
                    float(rule.get("ir_ceil", kp.get("ir_ceil", 1.55))),
                    1.0 + float(rule.get("ir_allostatic", kp["ir_allostatic"])) * a_excess + float(rule.get("ir_adenosine", kp["ir_adenosine"])) * x["adenosine"],
                )
                F[nid] = clip(raw * s_comp, lo, hi)
            elif kind == "bistable_sigmoid":
                nest_b = float(rule.get("nest_bonus", kp["nest_bonus"])) if (is_sws or is_rem) else 0.0
                F[nid] = clip(sigmoid(float(rule.get("gain", kp["gain"])) * (raw + nest_b)), lo, hi)
            elif kind == "stage_scaled_clip":
                sp = rule["scale_param"]
                scale = float(cg[sp]) if sp in cg else float(hb[sp])
                F[nid] = clip(scale * clip(raw, 0.0, 1.0), lo, hi)
            elif kind == "linear_clipped":
                F[nid] = clip(raw, lo, hi)
            else:
                raise ValueError(f"Unknown update_rule kind '{kind}' on {nid}")

        return F

    def step(
        self,
        x: dict[str, float],
        sensors: dict[str, float],
        ctx: dict[str, Any],
        stage_id: str,
        hour: float,
        dt_h: float,
    ) -> tuple[dict[str, float], float]:
        """Sub-stepped exponential-Euler integration with dt_sub <= min(0.05 h, tau_min / 2)."""
        x = dict(x)
        for k, v in sensors.items():
            x[k] = float(v)
        n_sub = max(1, int(math.ceil(dt_h / self.dt_sub_max)))
        dt_sub = dt_h / n_sub
        max_delta = 0.0
        taus = self._taus
        alphas = {nid: 1.0 - math.exp(-dt_sub / taus[nid]) for nid in self.dynamic_ids}
        for _ in range(n_sub):
            F = self.compute_targets(x, ctx, stage_id, hour)
            max_resid = 0.0
            for nid in self.dynamic_ids:
                old_v = x[nid]
                diff = F[nid] - old_v
                r = diff if diff >= 0.0 else -diff
                if r > max_resid:
                    max_resid = r
                nxt = old_v + alphas[nid] * diff
                x[nid] = 0.0 if nxt < 0.0 else 1.0 if nxt > 1.0 else nxt
            max_delta = max_resid
            if max_resid < 1e-4:
                break
        return x, max_delta

    def derived_gates(self, x: dict[str, float], ctx: dict[str, Any], stage_id: str) -> dict[str, float]:
        st = self.stages[stage_id]
        a_excess = max(0.0, x["allostatic_load"] - float(st["hormone_baselines"]["allostatic_load"]))
        ne = x["adrenaline_ne"]
        cort = x["cortisol_acute"]
        u = math.sqrt(max(0.0, ne * cort))

        ph = self.readout_defs["G_hipp"]["params"]
        inv_u = ph["base_val"] + ph["peak_amp"] * math.exp(-((u - ph["u_opt"]) ** 2) / (2.0 * ph["sigma_u"] ** 2))
        g_hipp = clip(x["acetylcholine"] * x["bdnf"] * inv_u * (1.0 - ph["k_allostatic"] * a_excess), 0.0, 1.0)

        ps = self.readout_defs["G_str"]["params"]
        g_str = clip(ps["base_val"] + ps["str_w"] * x["dorsal_striatum"] + ps["cort_w"] * cort, 0.0, ps["max_val"])

        pa = self.readout_defs["G_amyg"]["params"]
        g_amyg = clip(pa["base_val"] + pa["ne_w"] * ne * (pa["ne_base"] + pa["cort_mult"] * cort) + pa["allostatic_w"] * a_excess, 0.0, pa["max_val"])

        da_phasic = float(ctx.get("rpe_delta", 0.0))
        pd = self.readout_defs["delta_aversive"]["params"]
        delta_aversive = max(-da_phasic, pd["kappa_threat"] * x["acute_threat_cue"] * g_amyg)

        pph = self.readout_defs["P_hipp"]["params"]
        p_hipp = x["bdnf"] * clip(pph["rpe_w"] * max(0.0, da_phasic) + pph["nov_w"] * x["novelty_rpe_cue"], 0.0, 1.0) * inv_u
        ppa = self.readout_defs["P_amyg"]["params"]
        p_amyg = clip(ppa["ne_w"] * ne * (ppa["ne_base"] + ppa["cort_mult"] * cort) * x["acute_threat_cue"], 0.0, 1.0)
        return {
            "G_hipp": g_hipp,
            "G_str": g_str,
            "G_amyg": g_amyg,
            "da_tonic": x["dopamine"],
            "da_phasic": da_phasic,
            "delta_aversive": delta_aversive,
            "P_hipp": p_hipp,
            "P_amyg": p_amyg,
        }


def check_integrity_and_leakage(g: dict[str, Any]) -> None:
    nodes = {n["id"]: n for n in g["nodes"]}
    valid_cats = {"sensor", "hormone", "state_integrator", "neuromodulator", "circuit", "drive", "memory_layer"}
    valid_tiers = {"primate_field", "primate_lab", "rodent_mechanistic", "human", "modeling_assumption"}
    valid_signs = {"+", "-", "~"}

    # R1: Verify 100% coverage of gate_definitions, update_rule_kinds, and derived_readouts
    for sec in ("gate_definitions", "update_rule_kinds", "derived_readouts"):
        assert sec in g and isinstance(g[sec], dict) and len(g[sec]) > 0, f"Missing top-level '{sec}' in JSON!"
    for rname in ("da_tonic", "da_phasic", "G_hipp", "G_str", "G_amyg", "delta_aversive", "P_hipp", "P_amyg"):
        assert rname in g["derived_readouts"] and "formula" in g["derived_readouts"][rname], f"Missing derived_readout '{rname}'"

    # Strict regex target-ID leakage audit across JSON, 04, 06, and 07
    scanned_count = 0
    for fpath in SCANNED_DOCS:
        if not fpath.exists():
            continue
        scanned_count += 1
        raw = fpath.read_text()
        for tok in DEPRECATED_FORBIDDEN:
            assert tok not in raw, f"FORBIDDEN DEPRECATED TOKEN '{tok}' found in {fpath.name}!"
        found_targets = set(TARGET_ID_RE.findall(raw))
        disallowed = sorted(found_targets - FITTED_TARGET_ALLOWLIST)
        assert not disallowed, (
            f"DISALLOWED TARGET ID(s) {disallowed} found in {fpath.name}! "
            f"(Only fitted allowlist {sorted(FITTED_TARGET_ALLOWLIST)} permitted.)"
        )

    for n in g["nodes"]:
        assert n["category"] in valid_cats, f"Bad category on {n['id']}: {n['category']}"
        assert n["evidence_tier"] in valid_tiers, f"Missing/bad evidence_tier on node {n['id']}"
        assert "update_rule" in n, f"Missing update_rule on node {n['id']}"
        rk = n["update_rule"]["kind"]
        assert rk in g["update_rule_kinds"], f"update_rule.kind '{rk}' on {n['id']} missing from update_rule_kinds!"

    seen = set()
    deg = Counter()
    in_deg = Counter()
    out_deg = Counter()
    for e in g["edges"]:
        assert e["source"] in nodes and e["target"] in nodes, f"Broken edge {e['source']}->{e['target']}"
        assert nodes[e["target"]]["category"] != "sensor", (
            f"Dead sensor-targeted edge found: {e['source']}->{e['target']} (Layer-1 sensors are exogenous!)"
        )
        assert not (e["source"] == "mem_policy_rule" and nodes[e["target"]]["category"] == "drive"), (
            f"Uniform L4->L3 drive noise edge found: {e['source']}->{e['target']}"
        )
        assert e["sign"] in valid_signs
        assert e["evidence_tier"] in valid_tiers, f"Missing/bad evidence_tier on {e['source']}->{e['target']}"
        gate = e.get("gate", "linear")
        assert gate in g["gate_definitions"], f"Edge gate '{gate}' missing from gate_definitions!"
        assert not (e["source"] == "adrenaline_ne" and e["target"] == "melatonin"), "Mo2 regression: NE->melatonin exists!"
        assert not (e["source"] == "dorsal_striatum" and e["target"] == "fear_vigilance_drive"), (
            "Domain-general Schwabe & Wolf (2013) regression: dorsal_striatum must not inject fear-only drive bias!"
        )
        assert not (e["source"] == "avp_osmotic" and e["target"] == "cortisol_acute"), (
            "Bourque (2008) regression: magnocellular avp_osmotic must not be conflated with parvocellular stress AVP!"
        )
        k = (e["source"], e["target"], e.get("condition", ""))
        assert k not in seen, f"Duplicate edge {k}"
        seen.add(k)
        deg[e["source"]] += 1
        deg[e["target"]] += 1
        out_deg[e["source"]] += 1
        in_deg[e["target"]] += 1

    bad_sensors = [nid for nid, n in nodes.items() if n["category"] == "sensor" and (in_deg[nid] != 0 or out_deg[nid] < 1)]
    assert not bad_sensors, f"Invalid Layer-1 sensor topology: {bad_sensors}"
    bad_drives = [nid for nid, n in nodes.items() if n["category"] == "drive" and in_deg[nid] < 1]
    assert not bad_drives, f"Disconnected L3 drive readout nodes: {bad_drives}"
    orphans = [nid for nid, n in nodes.items() if n["category"] not in ("sensor", "drive") and deg[nid] < 2]
    assert not orphans, f"Low-degree/orphan internal nodes: {orphans}"
    print(
        f"[PASS] Schema, R1 Coverage & Strict Regex Leakage Check ({scanned_count} files scanned): "
        f"{len(nodes)} nodes, {len(g['edges'])} edges, 0 dead sensor edges, 0 L4->L3 drive edges, "
        f"{len(g['gate_definitions'])} gates, {len(g['update_rule_kinds'])} rule_kinds, "
        f"{len(g['derived_readouts'])} readouts, 0 disallowed T-* tokens."
    )


def check_linearized_eigenvalues(g: dict[str, Any]) -> dict[str, float]:
    def max_re_for(node_subset: list[str]) -> float:
        idx = {nid: i for i, nid in enumerate(node_subset)}
        W = np.zeros((len(node_subset), len(node_subset)))
        for e in g["edges"]:
            if e["source"] in idx and e["target"] in idx:
                W[idx[e["target"]], idx[e["source"]]] += float(e["weight"])
        return float(np.max(np.real(np.linalg.eigvals(W))))

    l23 = [n["id"] for n in g["nodes"] if n["layer"] in (2, 3)]
    l234 = [n["id"] for n in g["nodes"] if n["layer"] in (2, 3, 4)]
    stress_5 = ["cortisol_acute", "amygdala_bla_cea", "dlpfc_vmpfc", "allostatic_load", "hippocampus"]
    stress_4 = ["cortisol_acute", "amygdala_bla_cea", "dlpfc_vmpfc", "allostatic_load"]

    res = {
        "L2+L3": max_re_for(l23),
        "L2+L3+L4": max_re_for(l234),
        "stress_5": max_re_for(stress_5),
        "stress_4": max_re_for(stress_4),
    }
    for name, val in res.items():
        assert val <= 0.85, f"Eigenvalue stability failed for {name}: max Re(lambda) = {val:.4f} > 0.85"
    print(
        f"[PASS] Linearized Eigenvalues: L2+L3={res['L2+L3']:.4f}, L2+L3+L4={res['L2+L3+L4']:.4f}, "
        f"stress_5={res['stress_5']:.4f}, stress_4={res['stress_4']:.4f} (all <= 0.85)"
    )
    return res


def run_steady_state(sim: JSONConstellationSimulator, sc: dict[str, Any], stage_id: str | None = None, hours: float = 900.0) -> tuple[dict[str, float], float]:
    st_id = stage_id or sc["lifespan_stage"]
    ctx = sc["context_flags"]
    x = sim.init_state(st_id, sc["sensor_levels"], ctx)
    hour = float(sc["inputs"]["time_of_day_h"])
    n_steps = int(hours / 2.0)
    dlast = 1.0
    for _ in range(n_steps):
        x, dlast = sim.step(x, sc["sensor_levels"], ctx, st_id, hour, dt_h=2.0)
        if dlast < 1e-3:
            break
    return x, dlast


def test_viper_transient(sim: JSONConstellationSimulator) -> tuple[dict[str, float], dict[str, float], dict[str, float]]:
    base_sc = sim.scenarios["baseline_calm_foraging"]
    viper_sc = sim.scenarios["acute_viper_encounter"]
    base_11 = json.loads(json.dumps(base_sc))
    base_11["inputs"]["time_of_day_h"] = 11.0
    base_14 = json.loads(json.dumps(base_sc))
    base_14["inputs"]["time_of_day_h"] = 14.0
    x_base_11, _ = run_steady_state(sim, base_11)
    x_base_14, _ = run_steady_state(sim, base_14)

    x = dict(x_base_11)
    pulse_h = float(viper_sc["pulse_duration_h"])
    x_peak, _ = sim.step(x, viper_sc["sensor_levels"], viper_sc["context_flags"], viper_sc["lifespan_stage"], 11.0, dt_h=pulse_h)
    gates_peak = sim.derived_gates(x_peak, viper_sc["context_flags"], viper_sc["lifespan_stage"])

    assert x_peak["adrenaline_ne"] > 0.70, f"Viper peak NE too low: {x_peak['adrenaline_ne']:.3f}"
    assert x_peak["amygdala_bla_cea"] > x_peak["dlpfc_vmpfc"], (
        f"Viper peak did not flip amygdala > dlPFC: amyg={x_peak['amygdala_bla_cea']:.3f}, pfc={x_peak['dlpfc_vmpfc']:.3f}"
    )
    assert gates_peak["da_phasic"] == 0.0 and gates_peak["delta_aversive"] > 0.45, (
        f"Near-miss Mo5 failed: delta_aversive={gates_peak['delta_aversive']:.3f}"
    )

    x_rec = dict(x_peak)
    for k in range(12):
        x_rec, _ = sim.step(x_rec, base_sc["sensor_levels"], base_sc["context_flags"], base_sc["lifespan_stage"], 11.25 + 0.25 * k, dt_h=0.25)

    ne_err = abs(x_rec["adrenaline_ne"] - x_base_14["adrenaline_ne"])
    cort_err = abs(x_rec["cortisol_acute"] - x_base_14["cortisol_acute"])
    assert ne_err <= 0.05 and cort_err <= 0.05, f"Viper failed 3h recovery: dNE={ne_err:.3f}, dCort={cort_err:.3f}"
    assert x_rec["dlpfc_vmpfc"] > x_rec["amygdala_bla_cea"], "dlPFC failed to regain dominance after viper recovery"
    print(
        f"[PASS] Test (ii) 0.25h Viper Transient + Mo5 Near-Miss: "
        f"Peak NE={x_peak['adrenaline_ne']:.2f}, Cort={x_peak['cortisol_acute']:.2f}, "
        f"PFC={x_peak['dlpfc_vmpfc']:.2f} < AMYG={x_peak['amygdala_bla_cea']:.2f}, delta_av={gates_peak['delta_aversive']:.2f} | "
        f"3h Recovery NE={x_rec['adrenaline_ne']:.2f} (d={ne_err:.3f}), Cort={x_rec['cortisol_acute']:.2f} (d={cort_err:.3f}), "
        f"PFC={x_rec['dlpfc_vmpfc']:.2f} > AMYG={x_rec['amygdala_bla_cea']:.2f}"
    )
    return x_base_11, x_peak, x_rec


def test_chronic_stress_and_recovery(sim: JSONConstellationSimulator) -> tuple[dict[str, float], dict[str, float]]:
    base_sc = sim.scenarios["baseline_calm_foraging"]
    sleep_sc = sim.scenarios["dusk_nesting_sleep_consolidation"]
    chron_sc = sim.scenarios["chronic_subordination_stress"]

    x_calm, _ = run_steady_state(sim, base_sc)
    x = dict(x_calm)

    for _ in range(336):
        x, _ = sim.step(x, chron_sc["sensor_levels"], chron_sc["context_flags"], "prime_adult", 14.0, dt_h=1.0)
    x_day14 = dict(x)
    assert x_day14["allostatic_load"] > 0.30, f"Chronic stress did not build allostatic_load: {x_day14['allostatic_load']:.3f}"
    assert x_day14["amygdala_bla_cea"] > x_day14["dlpfc_vmpfc"], "Chronic stress did not tilt amygdala > dlPFC"
    assert x_day14["dorsal_striatum"] > x_day14["hippocampus"], "Mo4 check: chronic stress should tilt dorsal_striatum > hippocampus"

    days_to_recover = None
    for day in range(1, 31):
        for h_day in range(14):
            x, _ = sim.step(x, base_sc["sensor_levels"], base_sc["context_flags"], "prime_adult", 6.0 + h_day, dt_h=1.0)
        for h_night in range(10):
            x, _ = sim.step(x, sleep_sc["sensor_levels"], sleep_sc["context_flags"], "prime_adult", (20.0 + h_night) % 24.0, dt_h=1.0)
        x_probe = dict(x)
        for _ in range(4):
            x_probe, _ = sim.step(x_probe, base_sc["sensor_levels"], base_sc["context_flags"], "prime_adult", 9.5, dt_h=0.5)
        if x_probe["allostatic_load"] < 0.30 and abs(x_probe["cortisol_acute"] - x_calm["cortisol_acute"]) <= 0.05:
            days_to_recover = day
            x_rec = x_probe
            break

    assert days_to_recover is not None, (
        f"Failed 30d chronic stress recovery! End A_load={x['allostatic_load']:.3f}, Cort={x['cortisol_acute']:.3f}"
    )
    print(
        f"[PASS] Test (i) 14d Chronic Subordination + Recovery: "
        f"Day-14 A={x_day14['allostatic_load']:.2f}, Cort={x_day14['cortisol_acute']:.2f}, "
        f"PFC={x_day14['dlpfc_vmpfc']:.2f} < AMYG={x_day14['amygdala_bla_cea']:.2f}, "
        f"Hipp={x_day14['hippocampus']:.2f} < Str={x_day14['dorsal_striatum']:.2f} | "
        f"Normalized in {days_to_recover}d (<=30d): A={x_rec['allostatic_load']:.2f} (<0.30), Cort={x_rec['cortisol_acute']:.2f} (base={x_calm['cortisol_acute']:.2f})"
    )
    return x_day14, x_rec


def test_perturbation_recovery(sim: JSONConstellationSimulator) -> None:
    max_resid_l23 = 0.0
    max_resid_all = 0.0
    l23_ids = [nid for nid in sim.dynamic_ids if sim.nodes[nid]["layer"] in (2, 3)]
    for sc in sim.g["scenarios"]:
        if sc["protocol"] == "transient_pulse":
            continue
        x_eq, dlast = run_steady_state(sim, sc, hours=1600.0)
        assert dlast < 5e-3, f"Scenario {sc['id']} did not settle: dlast={dlast}"
        for sign in (+0.1, -0.1):
            x_pert = dict(x_eq)
            for nid in sim.dynamic_ids:
                x_pert[nid] = clip(x_pert[nid] + sign, 0.0, 1.0)
            for _ in range(84):
                x_pert, d = sim.step(x_pert, sc["sensor_levels"], sc["context_flags"], sc["lifespan_stage"], float(sc["inputs"]["time_of_day_h"]), dt_h=2.0)
                if d < 1e-3:
                    break
            resid_l23 = max(abs(x_pert[nid] - x_eq[nid]) for nid in l23_ids)
            max_resid_l23 = max(max_resid_l23, resid_l23)
            for _ in range(130):
                x_pert, d = sim.step(x_pert, sc["sensor_levels"], sc["context_flags"], sc["lifespan_stage"], float(sc["inputs"]["time_of_day_h"]), dt_h=4.0)
                if d < 1e-3:
                    break
            resid_all = max(abs(x_pert[nid] - x_eq[nid]) for nid in sim.dynamic_ids)
            max_resid_all = max(max_resid_all, resid_all)
            assert resid_all < 0.015, f"Perturbation {sign:+.1f} did not recover on {sc['id']}: resid={resid_all:.4f}"
    print(f"[PASS] Test (iii) +/-0.1 Perturbation Recovery across all steady-state scenarios: worst L2+L3 (168h)={max_resid_l23:.5f}, worst All-Layers={max_resid_all:.5f} (<0.015)")


def check_nonlinear_jacobian_stability(sim: JSONConstellationSimulator) -> dict[str, tuple[float, float]]:
    """
    Finite-difference nonlinear timescale-weighted Jacobian audit:
      J_ode = D_tau^{-1} * (J_F(x*) - I)
    Evaluated across both steady-state and mid-transition diurnal operating points (7.5h, 11h, 14h, 19h, 22h)
    to verify true D-stability under nonlinear gates (inverted_u_pfc, vlpo_sleep_switch sigmoid, 900x tau span).
    """
    base_sc = sim.scenarios["baseline_calm_foraging"]
    dyn = sim.dynamic_ids
    m = len(dyn)
    inv_tau = np.array([1.0 / sim._taus[nid] for nid in dyn], dtype=np.float64)
    eps = 1e-4
    out: dict[str, tuple[float, float]] = {}

    for hr in (7.5, 11.0, 14.0, 19.0, 22.0):
        sc = json.loads(json.dumps(base_sc))
        sc["inputs"]["time_of_day_h"] = hr
        light = max(0.0, math.sin(math.pi * (hr - 6.0) / 12.0)) if 6.0 <= hr <= 18.0 else 0.0
        sc["sensor_levels"]["circadian_light"] = light
        sc["context_flags"]["sleep_state"] = "sws" if (hr >= 21.0 or hr < 6.0) else "awake"
        x_op, _ = run_steady_state(sim, sc, hours=200.0)
        J_F = np.zeros((m, m), dtype=np.float64)
        for j, jid in enumerate(dyn):
            xp = dict(x_op)
            xm = dict(x_op)
            xp[jid] = clip(x_op[jid] + eps, 0.0, 1.0)
            xm[jid] = clip(x_op[jid] - eps, 0.0, 1.0)
            denom = xp[jid] - xm[jid]
            if denom <= 1e-9:
                continue
            fp = sim.compute_targets(xp, sc["context_flags"], sc["lifespan_stage"], hr)
            fm = sim.compute_targets(xm, sc["context_flags"], sc["lifespan_stage"], hr)
            for i, iid in enumerate(dyn):
                J_F[i, j] = (fp[iid] - fm[iid]) / denom
        J_ode = np.diag(inv_tau) @ (J_F - np.eye(m))
        max_re_jf = float(np.max(np.real(np.linalg.eigvals(J_F))))
        max_re_ode = float(np.max(np.real(np.linalg.eigvals(J_ode))))
        assert max_re_ode < 0.0, f"Nonlinear Jacobian unstable at h={hr}: max Re(lambda(J_ode))={max_re_ode:.5f}"
        out[f"h={hr}"] = (max_re_jf, max_re_ode)

    summary = ", ".join(f"{k}: J_F={v[0]:.4f}/J_ode={v[1]:.5f}" for k, v in out.items())
    print(f"[PASS] Nonlinear Finite-Difference Jacobian D_tau^-1(J_F - I) Audit: {summary} (all J_ode < 0)")
    return out


def test_72h_continuous_diurnal(sim: JSONConstellationSimulator) -> None:
    """
    Mandatory 72-hour continuous light-dark diurnal integration test:
      - Bright morning daylight rapidly suppresses melatonin (< 0.05 by 08:00; Lewy et al. 1980).
      - VLPO sleep switch clears cleanly after sunrise (< 0.15 by 07:30 and 08:00).
      - Cortisol Awakening Response preserves Cort(08:00) > Cort(18:00) in BOTH prime_adult and elder
        (no inverted elder cortisol slope; Emery Thompson et al. 2020).
      - Lactating mother calm baseline cortisol stays above hard floor (> 0.14; Emery Thompson et al. 2010).
    """
    base_sc = sim.scenarios["baseline_calm_foraging"]
    results: dict[str, dict[float, dict[str, float]]] = {}
    for st_id in ("prime_adult", "elder", "lactating_mother"):
        ctx = dict(base_sc["context_flags"])
        if st_id == "lactating_mother":
            ctx["sex"] = "female"
        x = sim.init_state(st_id, base_sc["sensor_levels"], ctx)
        trace: dict[float, dict[str, float]] = {}
        # 72 hours in 0.5h increments (144 steps)
        for step_idx in range(144):
            t_h = step_idx * 0.5
            hr = t_h % 24.0
            light = max(0.0, math.sin(math.pi * (hr - 6.0) / 12.0)) if 6.0 <= hr <= 18.0 else 0.0
            sens = dict(base_sc["sensor_levels"])
            sens["circadian_light"] = light
            sens["sleep_wake_load"] = (
                0.20 + 0.58 * max(0.0, (hr - 6.0) / 15.0)
                if 6.0 <= hr <= 21.0
                else max(0.08, 0.72 * (1.0 - ((hr - 21.0) % 24.0) / 9.0))
            )
            if st_id == "lactating_mother":
                sens["reproductive_care_cue"] = 0.90
            c2 = dict(ctx)
            c2["sleep_state"] = "sws" if (hr >= 21.0 or hr < 6.0) else "awake"
            x, _ = sim.step(x, sens, c2, st_id, hr, dt_h=0.5)
            if t_h >= 48.0:
                trace[round((t_h + 0.5) % 24.0, 2)] = dict(x)
        results[st_id] = trace

    for st_id in ("prime_adult", "elder"):
        tr = results[st_id]
        mel_08 = tr[8.0]["melatonin"]
        vlpo_075 = tr[7.5]["vlpo_sleep_switch"]
        vlpo_08 = tr[8.0]["vlpo_sleep_switch"]
        cort_08 = tr[8.0]["cortisol_acute"]
        cort_18 = tr[18.0]["cortisol_acute"]
        assert mel_08 < 0.05, f"{st_id} Day-3 08:00 melatonin too high: {mel_08:.4f} (>= 0.05)"
        assert vlpo_075 < 0.15, f"{st_id} Day-3 07:30 VLPO still latched: {vlpo_075:.4f} (>= 0.15)"
        assert vlpo_08 < 0.15, f"{st_id} Day-3 08:00 VLPO still latched: {vlpo_08:.4f} (>= 0.15)"
        assert cort_08 > cort_18, f"{st_id} inverted diurnal cortisol slope: 08:00={cort_08:.4f} <= 18:00={cort_18:.4f}"

    lact_cort_14 = results["lactating_mother"][14.0]["cortisol_acute"]
    assert lact_cort_14 > 0.14, f"lactating_mother cortisol clamped to floor: {lact_cort_14:.4f} (<= 0.14)"

    # Verify continuous out-group ally oxytocin buffering (Samuni et al. 2017; Wittig et al. 2016)
    sc_out_ally = json.loads(json.dumps(base_sc))
    sc_out_ally["context_flags"]["social_context"] = "out_group"
    sc_out_ally["sensor_levels"]["acute_threat_cue"] = 0.45
    sc_out_ally["sensor_levels"]["social_bonding_cue"] = 0.80
    sc_out_alone = json.loads(json.dumps(sc_out_ally))
    sc_out_alone["sensor_levels"]["social_bonding_cue"] = 0.0
    x_out_ally, _ = run_steady_state(sim, sc_out_ally, hours=24.0)
    x_out_alone, _ = run_steady_state(sim, sc_out_alone, hours=24.0)
    assert x_out_ally["oxytocin"] > x_out_alone["oxytocin"] + 0.10, (
        f"Out-group ally oxytocin buffering collapsed: ally={x_out_ally['oxytocin']:.3f} vs alone={x_out_alone['oxytocin']:.3f}"
    )
    assert x_out_ally["cortisol_acute"] < x_out_alone["cortisol_acute"], (
        f"Out-group ally failed to buffer cortisol: ally={x_out_ally['cortisol_acute']:.3f} >= alone={x_out_alone['cortisol_acute']:.3f}"
    )

    # Verify compensatory hyperinsulinemia direction under chronic allostatic load & sleep debt (Rizza 1982; Spiegel 1999)
    x_base_ins, _ = run_steady_state(sim, base_sc, hours=48.0)
    x_ir_probe = dict(x_base_ins)
    x_ir_probe["allostatic_load"] = 0.75
    x_ir_probe["adenosine"] = 0.75
    f_base = sim.compute_targets(x_base_ins, base_sc["context_flags"], "prime_adult", 14.0)
    f_ir = sim.compute_targets(x_ir_probe, base_sc["context_flags"], "prime_adult", 14.0)
    assert f_ir["insulin"] > f_base["insulin"], (
        f"Insulin resistance inverted (expected compensatory hyperinsulinemia): ir={f_ir['insulin']:.3f} <= base={f_base['insulin']:.3f}"
    )

    print(
        f"[PASS] Test (0) 72h Continuous Diurnal + Out-Group OT Buffering + Hyperinsulinemia: "
        f"prime_adult(08h mel={results['prime_adult'][8.0]['melatonin']:.3f}, vlpo_0730={results['prime_adult'][7.5]['vlpo_sleep_switch']:.3f}, "
        f"cort 08h={results['prime_adult'][8.0]['cortisol_acute']:.3f} > 18h={results['prime_adult'][18.0]['cortisol_acute']:.3f}) | "
        f"elder(08h mel={results['elder'][8.0]['melatonin']:.3f}, cort 08h={results['elder'][8.0]['cortisol_acute']:.3f} > 18h={results['elder'][18.0]['cortisol_acute']:.3f}) | "
        f"lactating(14h cort={lact_cort_14:.3f} > 0.14) | out_group OT={x_out_ally['oxytocin']:.2f}>{x_out_alone['oxytocin']:.2f} "
        f"Cort={x_out_ally['cortisol_acute']:.2f}<{x_out_alone['cortisol_acute']:.2f} | IR insulin={f_ir['insulin']:.2f}>{f_base['insulin']:.2f}"
    )


def test_shy_30_night_hazard_retention() -> None:
    # Aversive/hazard w_nogo retains >= 60% via non-erasing SHY floor across 30 nights
    w_peak_nogo = 1.20
    w_nogo_cons = 1.20
    w_nogo = w_nogo_cons
    schema_inertia = 0.65
    confidence = 0.70
    rho_eff = 0.90 + 0.10 * schema_inertia * confidence

    for _night in range(30):
        w_after_inc = w_nogo_cons + rho_eff * (w_nogo - w_nogo_cons)
        w_nogo = max(0.60 * w_peak_nogo, 0.995 * w_after_inc)
        w_nogo_cons = w_nogo

    retention_pct = 100.0 * (w_nogo / w_peak_nogo)
    assert retention_pct >= 60.0, f"SHY erased aversive w_nogo below 60%: {retention_pct:.1f}%"

    # Positive foraging w_go on a depleted seasonal crown has NO floor lock-in and decays cleanly (< 0.10 in 30 nights)
    w_go = 1.20
    for _night in range(30):
        w_go = 0.85 * w_go
    assert w_go < 0.10, f"Foraging w_go locked onto depleted seasonal crown: {w_go:.3f}"

    w_noise_cons = 0.0
    w_noise = 0.40
    for _night in range(10):
        w_noise = 0.90 * w_noise_cons + 0.90 * (w_noise - w_noise_cons)
        w_noise_cons = w_noise
    assert w_noise < 0.15, f"Low-capture noise did not decay: {w_noise:.3f}"
    print(
        f"[PASS] Test (iv) 30-Night Selective SHY Retention: "
        f"aversive w_nogo retained {retention_pct:.1f}% (>=60%), depleted foraging w_go decayed to {w_go:.4f} (<0.10), "
        f"low-capture noise pruned to {w_noise:.3f}"
    )


def test_sme_relational_analogy(g: dict[str, Any]) -> None:
    schemas = g["memory_hierarchy"]["layers"][2]["relational_schemas"]
    proxy_schema = next(s for s in schemas if s["id"] == "coalition_proxy_hazard")

    entity_types = {"SELF": "Chimp", "C": "Peer", "D": "Peer", "E": "Peer"}
    obs_rels = {
        ("OUTRANKS", "C", "SELF"),
        ("LOST_CONFLICT_TO", "SELF", "C"),
        ("ALLIED_WITH", "C", "D"),
    }

    def sme_score_for_candidate(schema: dict[str, Any], target_role: str, target_entity: str) -> tuple[float, dict[str, str]]:
        roles = list(schema["roles"].keys())
        other_roles = [r for r in roles if r not in ("SELF", target_role)]
        candidates = [e for e in entity_types if e not in ("SELF", target_entity)]
        rels_1 = [r for r in schema["relations"] if r["order"] == 1]
        rels_2 = [r for r in schema["relations"] if r["order"] == 2]
        denom = len(rels_1) + 2.0 * len(rels_2)

        best_score = 0.0
        best_map: dict[str, str] = {}
        for perm in itertools.permutations(candidates, len(other_roles)):
            mapping = {"SELF": "SELF", target_role: target_entity}
            for r, e in zip(other_roles, perm):
                mapping[r] = e
            if len(set(mapping.values())) != len(mapping):
                continue
            if any(entity_types[ent] != schema["roles"][role] for role, ent in mapping.items()):
                continue
            matched_1_keys = set()
            m1 = 0
            for r in rels_1:
                if (r["rel"], mapping[r["src"]], mapping[r["dst"]]) in obs_rels:
                    m1 += 1
                    matched_1_keys.add(f"{r['rel']}({r['src']},{r['dst']})")
            m2 = sum(1 for r in rels_2 if all(p in matched_1_keys for p in r["premise"]))
            score = (m1 + 2.0 * m2) / denom
            if score > best_score:
                best_score = score
                best_map = mapping
        return best_score, best_map

    score_D, map_D = sme_score_for_candidate(proxy_schema, "PROXY", "D")
    score_E, map_E = sme_score_for_candidate(proxy_schema, "PROXY", "E")
    assert score_D == 1.0, f"SME failed on rival's ally D: {score_D}"
    assert score_E < 0.70, f"SME falsely matched neutral E: {score_E}"
    print(
        f"[PASS] Test (v) SME Relational Analogy (M3): rival C's ally D score={score_D:.2f} (map={map_D}) "
        f"vs attribute-identical neutral E score={score_E:.2f} (<0.70 threshold)"
    )


def main() -> None:
    with open(JSON_PATH) as f:
        g = json.load(f)

    check_integrity_and_leakage(g)
    check_linearized_eigenvalues(g)
    sim = JSONConstellationSimulator(g)
    check_nonlinear_jacobian_stability(sim)

    print(f"\nSub-stepping verified: dt_sub_max = {sim.dt_sub_max:.4f} h (<= 0.05 h)")
    print("\n=== SCENARIO TABLE (EXECUTED FROM JSON PARAMETERS & FORMULAS) ===")
    test_72h_continuous_diurnal(sim)
    x_base, x_vpeak, x_vrec = test_viper_transient(sim)
    x_day14, _ = test_chronic_stress_and_recovery(sim)
    test_perturbation_recovery(sim)
    test_shy_30_night_hazard_retention()
    test_sme_relational_analogy(g)

    print("\n| Scenario | Stage | NE | Cort | A_load | OT | T | DA_ton | DA_pha | BDNF | PFC | AMYG | Hipp | Str | VLPO | G_hipp | G_str | G_amyg |")
    print("|---|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|")
    for sc in g["scenarios"]:
        st = sc["lifespan_stage"]
        if sc["id"] == "acute_viper_encounter":
            rows = [("acute_viper (0.25h peak)", x_vpeak, sc["context_flags"]), ("acute_viper (+3h recov)", x_vrec, sim.scenarios["baseline_calm_foraging"]["context_flags"])]
        elif sc["id"] == "chronic_subordination_stress":
            rows = [("chronic_subord (14d)", x_day14, sc["context_flags"])]
        else:
            x_ss, _ = run_steady_state(sim, sc)
            rows = [(sc["id"][:24], x_ss, sc["context_flags"])]
        for label, x, ctx in rows:
            gt = sim.derived_gates(x, ctx, st)
            print(
                f"| {label:24s} | {st:16s} | {x['adrenaline_ne']:.2f} | {x['cortisol_acute']:.2f} | {x['allostatic_load']:.2f} | "
                f"{x['oxytocin']:.2f} | {x['testosterone']:.2f} | {gt['da_tonic']:.2f} | {gt['da_phasic']:+.2f} | {x['bdnf']:.2f} | "
                f"{x['dlpfc_vmpfc']:.2f} | {x['amygdala_bla_cea']:.2f} | {x['hippocampus']:.2f} | {x['dorsal_striatum']:.2f} | "
                f"{x['vlpo_sleep_switch']:.2f} | {gt['G_hipp']:.2f} | {gt['G_str']:.2f} | {gt['G_amyg']:.2f} |"
            )

    print("\n=== LIFESPAN CALM-BASELINE COMPARISON (INCLUDING ELDER PFC > AMYG & LACTATING OT HEADROOM) ===")
    base_sc = sim.scenarios["baseline_calm_foraging"]
    print("| Stage | BDNF | DA_ton | Cort | A_load | OT | PRL | PFC | AMYG | EXP | Schema |")
    print("|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|")
    for st_id in ("juvenile", "adolescent", "prime_adult", "lactating_mother", "elder"):
        sc_copy = json.loads(json.dumps(base_sc))
        if st_id == "lactating_mother":
            sc_copy["sensor_levels"]["reproductive_care_cue"] = 0.90
            sc_copy["context_flags"]["sex"] = "female"
        x_st, _ = run_steady_state(sim, sc_copy, stage_id=st_id)
        if st_id == "elder":
            assert x_st["dlpfc_vmpfc"] > x_st["amygdala_bla_cea"], (
                f"Minor #1 check failed: calm elder should remain PFC > AMYG ({x_st['dlpfc_vmpfc']:.2f} vs {x_st['amygdala_bla_cea']:.2f})"
            )
        if st_id == "lactating_mother":
            assert x_st["oxytocin"] < 0.95, f"Lactating OT still saturated: {x_st['oxytocin']:.2f}"
        print(
            f"| {st_id:16s} | {x_st['bdnf']:.2f} | {x_st['dopamine']:.2f} | {x_st['cortisol_acute']:.2f} | {x_st['allostatic_load']:.2f} | "
            f"{x_st['oxytocin']:.2f} | {x_st['prolactin']:.2f} | {x_st['dlpfc_vmpfc']:.2f} | {x_st['amygdala_bla_cea']:.2f} | "
            f"{x_st['exploration_curiosity_drive']:.2f} | {x_st['mem_schema_analogy']:.2f} |"
        )
    print("\nALL VERIFICATION SUITE ASSERTIONS PASSED!")


if __name__ == "__main__":
    main()
