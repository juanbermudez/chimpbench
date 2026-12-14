"""
Lean Sim-Grounded Bio-Plasticity Layer for ChimpBench v12.

Architectural invariant (reconciled Phase 1 Subtract + Phase 3 Build + v12 Unified s_bio):
  - ZERO duplicate ODE state variables for physiology already integrated inside frozen `src/sim/`
    (energyLedger, waterLedger, Forger circadian pacemaker, Process S sleep, stress/cortisol,
    affiliation/oxytocin, arousal/testosterone, fast/catecholamine). Those are read directly from
    `bioMeta` (`BodyPercept`).
  - Maintains ONLY the 5 slow persistent bio-plasticity fields per chimp:
      1. `allostatic_load`       : multi-day wear-and-tear with continuous sleep & affiliation recovery
                                   (no binary out-group cutoff; Samuni et al. 2017; Wittig et al. 2016)
      2. `ema_d_drive`, `da_phasic`, `delta_aversive` : double-count-safe glycemic `dEFast` + drive-delta
                                   RPE plus score-blind near-miss threat aversive learning signal
      3. `endocannabinoid_ext`   : safe-reexposure extinction plasticity (`w_ext` modulation)
  - Computes strictly stateless derived arbitration & attention readouts on every update:
      - Continuous dlPFC-vs-amygdala arbitration (`pfc_weight`, `amyg_weight`, `g_hipp`, `g_str`,
        threat-gated lactating `g_amyg`),
      - Life-stage plasticity gains (`bdnf_gain`, `bdnf_eff`, `d1_go_gain`, `d2_nogo_gain`),
      - Three continuous working-memory attention weights `(w_def, w_for, w_soc)`,
        4-state diagnostic `bio_regime`, and `dominant_attention_channel`.
"""
from __future__ import annotations

from dataclasses import dataclass
import math
from typing import Any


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


# Explicit audit inventory: strictly NO duplicate sim ODE states (no cortisol/melatonin/scn/insulin/water/energy ODEs).
PERSISTENT_STATE_FIELDS: tuple[str, ...] = (
    "allostatic_load",
    "ema_d_drive",
    "da_phasic",
    "delta_aversive",
    "endocannabinoid_ext",
)

FORBIDDEN_DUPLICATE_SIM_STATES: frozenset[str] = frozenset({
    "cortisol_acute",
    "adrenaline_ne",
    "oxytocin",
    "testosterone",
    "melatonin",
    "scn_clock",
    "vlpo_sleep_switch",
    "adenosine",
    "insulin",
    "ghrelin",
    "leptin",
    "avp_osmotic",
    "energy_reserves",
    "plasma_osmolality",
})

_STAGE_ALLOSTATIC_FLOOR: dict[str, float] = {
    "infant": 0.04,
    "juvenile": 0.06,
    "adolescent": 0.09,
    "adult": 0.12,
    "elder": 0.24,
}

_STAGE_PFC_MATURITY: dict[str, float] = {
    "infant": 0.40,
    "juvenile": 0.55,
    "adolescent": 0.72,
    "adult": 0.92,
    "elder": 0.85,
}

# Lifespan BDNF / synaptic plasticity & striatal D1/D2 gains (stateless readouts; Smith 1995, Tapia-Arancibia 2008, Rosati 2020/2023)
_STAGE_BDNF_GAIN: dict[str, float] = {
    "infant": 1.25,
    "juvenile": 1.20,
    "adolescent": 1.10,
    "adult": 1.00,
    "elder": 0.72,
}

_STAGE_D1_GO_GAIN: dict[str, float] = {
    "infant": 1.15,
    "juvenile": 1.15,
    "adolescent": 1.25,
    "adult": 1.00,
    "elder": 0.82,
}

_STAGE_D2_NOGO_GAIN: dict[str, float] = {
    "infant": 0.90,
    "juvenile": 0.95,
    "adolescent": 0.88,
    "adult": 1.00,
    "elder": 1.08,
}


@dataclass
class BioPlasticityConfig:
    enabled: bool = True
    allostatic_build_tau_h: float = 48.0
    allostatic_recover_tau_h: float = 120.0
    rpe_ema_alpha: float = 0.15
    d_efast_weight: float = 1.8          # double-count-safe glycemic dEFast RPE weight (set 0.0 if dDrive absorbs c_buf)
    kappa_threat: float = 0.85
    ecb_safe_gain: float = 0.35
    ecb_decay_tau_h: float = 6.0


@dataclass
class ChimpBioState:
    """Strictly the 5 slow persistent bio-plasticity fields + stateless derived readouts (zero duplicated src/sim/ ODEs)."""
    allostatic_load: float = 0.12
    ema_d_drive: float = 0.0
    da_phasic: float = 0.0
    delta_aversive: float = 0.0
    endocannabinoid_ext: float = 0.15
    last_time_h: float = -1e9
    # Instantaneous derived arbitration gates (readouts from BodyPercept + allostatic_load, not shadow ODEs)
    pfc_weight: float = 0.75
    amyg_weight: float = 0.25
    g_hipp: float = 0.65
    g_str: float = 0.35
    g_amyg: float = 0.25
    # v12 stateless derived life-stage plasticity & continuous working-memory attention readouts
    stage: str = "adult"
    bdnf_gain: float = 1.0
    bdnf_eff: float = 1.0
    d1_go_gain: float = 1.0
    d2_nogo_gain: float = 1.0
    w_def: float = 0.10
    w_for: float = 0.30
    w_soc: float = 0.20
    bio_regime: str = "calm_forage"
    dominant_attention_channel: str = "foraging"


def compute_attention_weights(
    st: ChimpBioState,
    bio: dict[str, Any],
    live_threat_active: bool = False,
) -> dict[str, Any]:
    """
    Compute v12 continuous working-memory attention weights `(w_def, w_for, w_soc)`,
    4-state diagnostic `bio_regime`, and `dominant_attention_channel` verbatim per §1.2 & §1.3.
    Updates the stateless readout fields on `st` in-place and returns them as a dict.
    """
    acute_sim = _clamp(_safe_float(bio.get("acute", 0.0)), 0.0, 1.0)
    acute = max(acute_sim, 0.80 if live_threat_active else 0.0)
    stress = _clamp(_safe_float(bio.get("stress", 0.0)), 0.0, 1.0)
    near_border = 1.0 if bool(bio.get("nearBorder", False)) else 0.0
    mat_sep = _clamp(_safe_float(bio.get("matSep", 0.0)), 0.0, 1.0)

    # Defensive / Threat Attention (w_def)
    w_def = float(st.amyg_weight) * (
        0.40 + 0.60 * max(acute, stress, near_border, 1.0 if mat_sep > 0.10 else 0.0)
    )

    # Metabolic / Foraging Attention (w_for)
    if bio.get("cBuf") is not None:
        c_buf = max(0.0, _safe_float(bio.get("cBuf"), 0.0))
    elif bio.get("fastBufDays") is not None:
        c_buf = max(0.0, 1.25 - _safe_float(bio.get("fastBufDays"), 1.25)) ** 2
    else:
        c_buf = 0.0
    u_edef = max(0.0, _safe_float(bio.get("energyDeficit", 0.0)))
    c_bulk = max(0.0, _safe_float(bio.get("cBulk", 0.0)))
    is_dawn = 1.0 if str(bio.get("phase", "")) == "dawn" else 0.0
    w_for = float(st.pfc_weight) * _clamp(
        0.35 + 0.65 * max(c_buf, u_edef, c_bulk, is_dawn),
        0.10,
        1.0,
    )

    # Social / Coalition Attention (w_soc)
    if "affiliation" in bio and bio["affiliation"] is not None:
        affil = _clamp(_safe_float(bio.get("affiliation"), 0.35), 0.0, 1.0)
    else:
        affil = 0.35
    c_affil = max(0.0, 0.35 - affil)
    loneliness = _clamp(_safe_float(bio.get("loneliness", 0.0)), 0.0, 1.0)
    border_staleness = _clamp(_safe_float(bio.get("borderStaleness", 0.0)), 0.0, 1.0)
    oestrus_latch = 1.0 if bool(bio.get("oestrusLatch", False)) else 0.0
    w_soc = float(st.pfc_weight) * _clamp(
        0.25 + 0.75 * max(c_affil / 0.35, loneliness, border_staleness, oestrus_latch),
        0.10,
        1.0,
    )

    # Dominant attention channel
    if w_def >= w_for and w_def >= w_soc:
        dom_channel = "defensive"
    elif w_for >= w_soc:
        dom_channel = "foraging"
    else:
        dom_channel = "social"

    # 4-state diagnostic biological regime tag (§1.3): argmax over normalized metabolic,
    # social, and defensive urgencies, defaulting to 'calm_forage' when all drives are low.
    def_urg = max(
        acute,
        0.85 * stress,
        1.0 if live_threat_active else 0.0,
        mat_sep,
        0.90 if float(st.amyg_weight) >= 0.50 else 0.0,
    )
    met_urg = max(u_edef, min(1.0, c_buf), c_bulk)
    soc_urg = max(
        c_affil / 0.35,
        max(0.0, loneliness - 0.15) / 0.85,
        0.75 * oestrus_latch,
        0.70 * border_staleness,
    )
    if max(def_urg, met_urg, soc_urg) < 0.35:
        bio_regime = "calm_forage"
    elif live_threat_active or (def_urg >= met_urg and def_urg >= soc_urg):
        bio_regime = "acute_threat"
    elif met_urg >= soc_urg:
        bio_regime = "energy_deficit"
    else:
        bio_regime = "social_need"

    st.w_def = round(w_def, 4)
    st.w_for = round(w_for, 4)
    st.w_soc = round(w_soc, 4)
    st.bio_regime = bio_regime
    st.dominant_attention_channel = dom_channel
    return {
        "w_def": st.w_def,
        "w_for": st.w_for,
        "w_soc": st.w_soc,
        "bio_regime": bio_regime,
        "dominant_attention_channel": dom_channel,
    }


class BioPlasticityLayer:
    """Per-chimp slow bio-plasticity & PFC/amygdala arbitration layer grounded directly in BodyPercept."""

    def __init__(self, cfg: BioPlasticityConfig | None = None) -> None:
        self.cfg = cfg or BioPlasticityConfig()
        self._states: dict[int, ChimpBioState] = {}

    def get(self, chimp_id: int, stage: str = "adult") -> ChimpBioState:
        st = self._states.get(chimp_id)
        if st is None:
            floor = _STAGE_ALLOSTATIC_FLOOR.get(stage, 0.12)
            bdnf_g = _STAGE_BDNF_GAIN.get(stage, 1.0)
            st = ChimpBioState(
                allostatic_load=floor,
                stage=stage,
                bdnf_gain=round(bdnf_g, 4),
                bdnf_eff=round(bdnf_g, 4),
                d1_go_gain=round(_STAGE_D1_GO_GAIN.get(stage, 1.0), 4),
                d2_nogo_gain=round(_STAGE_D2_NOGO_GAIN.get(stage, 1.0), 4),
            )
            self._states[chimp_id] = st
        return st

    def _compute_arbitration(
        self,
        st: ChimpBioState,
        *,
        acute: float,
        stress: float,
        sleep_pressure: float,
        affiliation: float,
        stage: str,
        lactating: bool = False,
        live_threat_active: bool = False,
    ) -> None:
        floor = _STAGE_ALLOSTATIC_FLOOR.get(stage, 0.12)
        pfc_mat = _STAGE_PFC_MATURITY.get(stage, 0.90)
        a_excess = max(0.0, st.allostatic_load - floor)
        st.stage = stage

        # Continuous social affiliation buffering (NO binary out_group cutoff; Samuni 2017 / Wittig 2016)
        social_buf = 1.0 - 0.30 * _clamp(affiliation, 0.0, 1.0)

        # Yerkes-Dodson inverted-U on dlPFC control driven directly by sim BodyPercept.acute/stress/sleepPressure
        ne_opt = 0.30
        inv_u = math.exp(-3.2 * (acute - ne_opt) ** 2) * (1.0 - 0.55 * (stress ** 2))
        sleep_damp = 1.0 - 0.45 * max(0.0, sleep_pressure - 0.45)
        pfc_raw = pfc_mat * inv_u * sleep_damp * (1.0 - 0.60 * a_excess)
        pfc_w = _clamp(pfc_raw, 0.05, 0.98)

        # Amygdala salience/defensive gain rises with acute threat + stress + allostatic excess, buffered by affiliation
        amyg_raw = (0.12 + 0.78 * acute * (0.65 + 0.55 * stress) + 0.55 * a_excess) * social_buf
        amyg_w = _clamp(amyg_raw, 0.04, 0.98)

        # Normalize relative PFC vs Amygdala arbitration weights onto [0, 1] summing to 1
        denom = pfc_w + amyg_w
        st.pfc_weight = round(pfc_w / denom, 4) if denom > 1e-6 else 0.5
        st.amyg_weight = round(amyg_w / denom, 4) if denom > 1e-6 else 0.5

        # Hippocampal episodic capture gate (moderate arousal optimal, degraded by chronic allostatic load & sleep debt)
        u = math.sqrt(max(0.0, acute * max(0.05, stress)))
        hipp_u = 0.45 + 0.55 * math.exp(-((u - 0.35) ** 2) / (2.0 * 0.28 ** 2))
        st.g_hipp = round(_clamp(hipp_u * (1.0 - 0.50 * a_excess) * (1.0 - 0.40 * max(0.0, sleep_pressure - 0.5)), 0.05, 1.0), 4)

        # Domain-general dorsal striatal habit reliance (Schwabe & Wolf 2013: rises under stress + allostatic wear)
        st.g_str = round(_clamp(0.25 + 0.45 * stress + 0.55 * a_excess, 0.10, 0.98), 4)

        # Amygdala aversive learning & vigilance gain with threat-gated lactating maternal boost (§3.2)
        g_amyg = _clamp(0.18 + 0.75 * acute * (0.6 + 0.5 * stress) + 0.45 * a_excess * social_buf, 0.08, 1.0)
        if lactating and (live_threat_active or acute > 0.25):
            g_amyg = _clamp(g_amyg * 1.22, 0.08, 1.0)
        st.g_amyg = round(g_amyg, 4)

        # Lifespan BDNF plasticity & striatal D1/D2 stateless readouts (§3.2)
        bdnf_g = _STAGE_BDNF_GAIN.get(stage, 1.0)
        st.bdnf_gain = round(bdnf_g, 4)
        st.bdnf_eff = round(_clamp(bdnf_g * (1.0 - 0.45 * a_excess), 0.20, 1.50), 4)
        st.d1_go_gain = round(_STAGE_D1_GO_GAIN.get(stage, 1.0), 4)
        st.d2_nogo_gain = round(_STAGE_D2_NOGO_GAIN.get(stage, 1.0), 4)

    def update(
        self,
        chimp_id: int,
        time_h: float,
        bio: dict[str, Any],
        *,
        live_threat_active: bool = False,
        safe_reexposure: bool = False,
    ) -> ChimpBioState:
        """Update the 5 slow bio-plasticity fields & stateless readouts directly from frozen src/sim/ BodyPercept + bioDelta."""
        stage = str(bio.get("stage", "adult"))
        st = self.get(chimp_id, stage)
        if not self.cfg.enabled:
            return st

        # Direct readouts of src/sim/ physiology (zero parallel ODE duplication)
        stress = _clamp(_safe_float(bio.get("stress", 0.0)), 0.0, 1.0)
        acute_sim = _clamp(_safe_float(bio.get("acute", 0.0)), 0.0, 1.0)
        acute = max(acute_sim, 0.80 if live_threat_active else 0.0)
        affiliation = _clamp(_safe_float(bio.get("affiliation", 0.0)), 0.0, 1.0)
        sleep_pressure = _clamp(_safe_float(bio.get("sleepPressure", bio.get("sleepDebt", 0.0))), 0.0, 1.0)
        lactating = bool(bio.get("lactating", False))
        # Read BodyPercept.deficit (physically scaled energetic deficit drive) as well as energyDeficit
        energy_def = max(
            0.0,
            _safe_float(bio.get("deficit", 0.0)),
            _safe_float(bio.get("energyDeficit", 0.0)),
        )
        injury = _clamp(_safe_float(bio.get("injury", 0.0)), 0.0, 1.0)

        delta = bio.get("bioDelta") or {}
        bout = bio.get("boutIntegral") or {}
        dt_h = _safe_float(bout.get("dtH", delta.get("dtH", 0.0)))
        if dt_h <= 0.0 and st.last_time_h > -1e8:
            dt_h = max(0.0, min(12.0, time_h - st.last_time_h))
        st.last_time_h = time_h

        # 1. Allostatic load: multi-day wear with continuous sleep + continuous affiliation buffering
        floor = _STAGE_ALLOSTATIC_FLOOR.get(stage, 0.12)
        if dt_h > 0.0:
            if isinstance(bout, dict) and "sleepH" in bout:
                sleep_h = max(0.0, _safe_float(bout.get("sleepH", 0.0)))
            elif str(bio.get("endedAction", "")) == "nest":
                sleep_h = min(dt_h, 8.0)
            else:
                sleep_h = 0.0
            strain = (
                0.65 * max(0.0, stress - 0.30)
                + 0.45 * max(0.0, energy_def - 0.20)
                + 0.70 * injury
            )
            # Continuous social buffering reduces effective strain even during intergroup stress
            strain_eff = strain * (1.0 - 0.35 * affiliation)
            target_high = _clamp(floor + strain_eff * 1.15, floor, 1.0)
            if target_high > st.allostatic_load:
                alpha_up = 1.0 - math.exp(-dt_h / max(1.0, self.cfg.allostatic_build_tau_h))
                st.allostatic_load = _clamp(st.allostatic_load + alpha_up * (target_high - st.allostatic_load), floor, 1.0)
            else:
                # Sleep + social affiliation accelerate allostatic recovery smoothly
                rec_rate = (dt_h + 1.5 * sleep_h) * (1.0 + 0.50 * affiliation)
                alpha_dn = 1.0 - math.exp(-rec_rate / max(1.0, self.cfg.allostatic_recover_tau_h))
                st.allostatic_load = _clamp(st.allostatic_load + alpha_dn * (floor - st.allostatic_load), floor, 1.0)

        # Update PFC/amygdala arbitration gates BEFORE computing delta_aversive (which depends on g_amyg)
        self._compute_arbitration(
            st,
            acute=acute,
            stress=stress,
            sleep_pressure=sleep_pressure,
            affiliation=affiliation,
            stage=stage,
            lactating=lactating,
            live_threat_active=live_threat_active,
        )

        # Compute v12 continuous working-memory attention weights & diagnostic regime
        compute_attention_weights(st, bio, live_threat_active=live_threat_active)

        # 2. Double-count-safe glycemic dEFast + drive-delta phasic dopamine RPE & score-blind near-miss delta_aversive (§3.2)
        if delta:
            d_drive = _safe_float(delta.get("dDrive", 0.0))
            d_efast = _safe_float(delta.get("dEFast", 0.0))
            delta_raw = _clamp(d_drive + float(self.cfg.d_efast_weight) * d_efast, -1.5, 1.5)
            st.da_phasic = round(_clamp(delta_raw - st.ema_d_drive, -1.0, 1.0), 4)
            a = self.cfg.rpe_ema_alpha
            st.ema_d_drive = st.ema_d_drive + a * (delta_raw - st.ema_d_drive)
        else:
            st.da_phasic = 0.0

        threat_cue = 1.0 if live_threat_active else acute_sim
        st.delta_aversive = round(
            _clamp(max(0.0, -st.da_phasic, self.cfg.kappa_threat * threat_cue * st.g_amyg), 0.0, 1.0),
            4,
        )

        # 3. Endocannabinoid extinction plasticity (rises on safe re-exposure to previously hazardous zone)
        if safe_reexposure and not live_threat_active and injury < 0.02:
            st.endocannabinoid_ext = round(_clamp(st.endocannabinoid_ext + self.cfg.ecb_safe_gain * (1.0 - st.endocannabinoid_ext), 0.10, 1.0), 4)
        elif dt_h > 0.0:
            alpha_ecb = 1.0 - math.exp(-dt_h / max(0.5, self.cfg.ecb_decay_tau_h))
            st.endocannabinoid_ext = round(_clamp(st.endocannabinoid_ext + alpha_ecb * (0.15 - st.endocannabinoid_ext), 0.10, 1.0), 4)

        return st

    def consolidate_sleep(self, chimp_id: int, sleep_h: float = 8.0, stage: str = "adult", affiliation: float = 0.3) -> ChimpBioState:
        """Overnight allostatic recovery during sleep consolidation."""
        st = self.get(chimp_id, stage)
        floor = _STAGE_ALLOSTATIC_FLOOR.get(stage, 0.12)
        eff_h = max(0.0, _safe_float(sleep_h, 0.0)) * (1.0 + 0.4 * _clamp(_safe_float(affiliation, 0.3), 0.0, 1.0))
        alpha = 1.0 - math.exp(-eff_h / max(1.0, self.cfg.allostatic_recover_tau_h))
        st.allostatic_load = round(_clamp(st.allostatic_load + alpha * (floor - st.allostatic_load), floor, 1.0), 4)
        st.da_phasic = 0.0
        st.delta_aversive = 0.0
        return st

    def summary(self) -> dict[str, Any]:
        if not self._states:
            return {
                "enabled": self.cfg.enabled,
                "tracked_chimps": 0,
                "state_fields": list(PERSISTENT_STATE_FIELDS),
                "mean_allostatic_load": 0.0,
                "mean_allostatic_load_by_stage": {},
                "mean_pfc_weight": 0.0,
                "mean_amyg_weight": 0.0,
                "mean_g_amyg": 0.0,
                "mean_da_phasic": 0.0,
                "mean_bdnf_eff": 0.0,
                "mean_w_def": 0.0,
                "mean_w_for": 0.0,
                "mean_w_soc": 0.0,
                "mean_endocannabinoid_ext": 0.0,
            }
        n = len(self._states)
        by_stage: dict[str, list[float]] = {}
        for s in self._states.values():
            by_stage.setdefault(s.stage, []).append(s.allostatic_load)
        return {
            "enabled": self.cfg.enabled,
            "tracked_chimps": n,
            "state_fields": list(PERSISTENT_STATE_FIELDS),
            "mean_allostatic_load": round(sum(s.allostatic_load for s in self._states.values()) / n, 4),
            "mean_allostatic_load_by_stage": {
                k: round(sum(vs) / len(vs), 4) for k, vs in sorted(by_stage.items())
            },
            "mean_pfc_weight": round(sum(s.pfc_weight for s in self._states.values()) / n, 4),
            "mean_amyg_weight": round(sum(s.amyg_weight for s in self._states.values()) / n, 4),
            "mean_g_amyg": round(sum(s.g_amyg for s in self._states.values()) / n, 4),
            "mean_da_phasic": round(sum(s.da_phasic for s in self._states.values()) / n, 4),
            "mean_bdnf_eff": round(sum(s.bdnf_eff for s in self._states.values()) / n, 4),
            "mean_w_def": round(sum(s.w_def for s in self._states.values()) / n, 4),
            "mean_w_for": round(sum(s.w_for for s in self._states.values()) / n, 4),
            "mean_w_soc": round(sum(s.w_soc for s in self._states.values()) / n, 4),
            "mean_endocannabinoid_ext": round(sum(s.endocannabinoid_ext for s in self._states.values()) / n, 4),
        }
