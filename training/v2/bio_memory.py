"""
Lean Sim-Grounded Bio-Plasticity Layer for ChimpBench v11.

Architectural invariant (reconciled Phase 1 Subtract + Phase 3 Build):
  - ZERO duplicate ODE state variables for physiology already integrated inside frozen `src/sim/`
    (energyLedger, waterLedger, Forger circadian pacemaker, Process S sleep, stress/cortisol,
    affiliation/oxytocin, arousal/testosterone, fast/catecholamine). Those are read directly from
    `bioMeta` (`BodyPercept`).
  - Maintains ONLY the 4 missing slow bio-plasticity variables per chimp:
      1. `allostatic_load`       : multi-day wear-and-tear with continuous sleep & affiliation recovery
                                   (no binary out-group cutoff; Samuni et al. 2017; Wittig et al. 2016)
      2. `da_phasic` & `delta_aversive` : drive-delta RPE (`dDrive - ema_d_drive`) plus score-blind
                                   near-miss threat aversive learning signal (fires even when dDrive == 0)
      3. `endocannabinoid_ext`   : safe-reexposure extinction plasticity (`w_ext` modulation)
      4. Continuous PFC-vs-amygdala arbitration (`pfc_weight`, `amyg_weight`, `g_hipp`, `g_str`, `g_amyg`)
         computed directly from `BodyPercept.{acute, stress, sleepPressure, affiliation}` + `allostatic_load`.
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


@dataclass
class BioPlasticityConfig:
    enabled: bool = True
    allostatic_build_tau_h: float = 48.0
    allostatic_recover_tau_h: float = 120.0
    rpe_ema_alpha: float = 0.15
    kappa_threat: float = 0.85
    ecb_safe_gain: float = 0.35
    ecb_decay_tau_h: float = 6.0


@dataclass
class ChimpBioState:
    """Strictly the 4 missing slow bio-plasticity variables (zero duplicated src/sim/ states)."""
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


class BioPlasticityLayer:
    """Per-chimp slow bio-plasticity & PFC/amygdala arbitration layer grounded directly in BodyPercept."""

    def __init__(self, cfg: BioPlasticityConfig | None = None) -> None:
        self.cfg = cfg or BioPlasticityConfig()
        self._states: dict[int, ChimpBioState] = {}

    def get(self, chimp_id: int, stage: str = "adult") -> ChimpBioState:
        st = self._states.get(chimp_id)
        if st is None:
            floor = _STAGE_ALLOSTATIC_FLOOR.get(stage, 0.12)
            st = ChimpBioState(allostatic_load=floor)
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
    ) -> None:
        floor = _STAGE_ALLOSTATIC_FLOOR.get(stage, 0.12)
        pfc_mat = _STAGE_PFC_MATURITY.get(stage, 0.90)
        a_excess = max(0.0, st.allostatic_load - floor)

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

        # Amygdala aversive learning & vigilance gain
        st.g_amyg = round(_clamp(0.18 + 0.75 * acute * (0.6 + 0.5 * stress) + 0.45 * a_excess * social_buf, 0.08, 1.0), 4)

    def update(
        self,
        chimp_id: int,
        time_h: float,
        bio: dict[str, Any],
        *,
        live_threat_active: bool = False,
        safe_reexposure: bool = False,
    ) -> ChimpBioState:
        """Update the 4 slow bio-plasticity variables directly from frozen src/sim/ BodyPercept + bioDelta."""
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
        )

        # 2. Phasic dopamine RPE & score-blind near-miss delta_aversive
        if delta:
            d_drive = _safe_float(delta.get("dDrive", 0.0))
            st.da_phasic = round(_clamp(d_drive - st.ema_d_drive, -1.0, 1.0), 4)
            a = self.cfg.rpe_ema_alpha
            st.ema_d_drive = st.ema_d_drive + a * (d_drive - st.ema_d_drive)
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
                "mean_pfc_weight": 0.0,
            }
        n = len(self._states)
        return {
            "enabled": self.cfg.enabled,
            "tracked_chimps": n,
            "state_fields": list(PERSISTENT_STATE_FIELDS),
            "mean_allostatic_load": round(sum(s.allostatic_load for s in self._states.values()) / n, 4),
            "mean_pfc_weight": round(sum(s.pfc_weight for s in self._states.values()) / n, 4),
            "mean_g_amyg": round(sum(s.g_amyg for s in self._states.values()) / n, 4),
            "mean_endocannabinoid_ext": round(sum(s.endocannabinoid_ext for s in self._states.values()) / n, 4),
        }
