"""Level-1 paired causal tests on ChimpBench's diagnostic worlds."""
from __future__ import annotations

import argparse
from collections import defaultdict
from copy import copy
from itertools import product
import json
import math
import os
from pathlib import Path
import re
import shutil
import subprocess
import sys
from tempfile import TemporaryDirectory
from typing import Any

SEED = 1201

if __name__ == "__main__" and os.environ.get("PYTHONHASHSEED") != str(SEED):
    # Ladybug's owner-index sets can break equal-ranked retrieval ties in hash iteration order.
    os.environ["PYTHONHASHSEED"] = str(SEED)
    os.execv(sys.executable, [sys.executable, *sys.argv])

import numpy as np

from d1_omni_backend import BaseD1Backend, D1OmniBackend, MockD1OmniBackend
from d1_rl import MemoryAugmentedPolicy, PROBE
from env_bridge import REPO_ROOT, VecEnvBridge, _resolve_node_cmd
from ladybug_memory import LadybugMemoryConfig, LadybugWorldModel
from runtime_checkpoint import restore_policy_checkpoint, save_policy_checkpoint


THRESHOLDS = {"hunger": 0.20, "water": 0.10, "sleep": 0.15, "loneliness": 0.05, "playback": 0.15}
CONTROLS = ("intact", "memory_off", "shuffled_owner", "irrelevant_memory")
SHAMS = ("temperature_down", "temperature_up", "name")
FORKS = ("control", "deprivation", "partner_removed", "graph_wiped")
PLANTED_EFFECT = 0.20
VALIDATION_PER_WORLD = 40
EFFECT_PER_WORLD = 12
TRIALS = 4_000
ALPHA = 0.05

FIELD_PATTERNS = {
    "hunger": ("body", (r"\bres [-+]?\d+%", r"\bgut \d+%")),
    "water": ("body", (r"\bwat -[\d.]+%",)),
    "sleep": ("body", (r"\bslp \d+%",)),
    "loneliness": ("body", (r"\blonely \d+%",)),
    "playback": ("now", (r"\(\d+M\)",)),
    "temperature_down": ("now", (r"\b-?\d+C\b",)),
    "temperature_up": ("now", (r"\b-?\d+C\b",)),
    "name": ("me", (r"^[^,]+",)),
}


class ProbeBridge(VecEnvBridge):
    def __enter__(self) -> ProbeBridge:
        if not os.environ.get("CHIMPBENCH_NODE") and shutil.which("fnm"):
            launcher = ["fnm", "exec", "--using=22.22.3", "--", "node"]
        else:
            launcher = _resolve_node_cmd()[:1]
        command = [*launcher, "--import", "tsx", str(REPO_ROOT / "src/rl/probes-v12-1.ts")]
        self._proc = subprocess.Popen(
            command, cwd=self.cwd, stdin=subprocess.PIPE, stdout=subprocess.PIPE,
            stderr=subprocess.PIPE, text=True, bufsize=1,
        )
        return self


class PlantedBackend(MockD1OmniBackend):
    """Fixed feed marginal with mass redistributed to the other legal Stage-1 actions."""

    def __init__(self, effect: float):
        super().__init__()
        self.effect = effect

    def predict_action_batch(self, packets, include_salience_q=False):
        probabilities, _ = super().predict_action_batch(packets)
        for packet, row in zip(packets, probabilities, strict=True):
            question = packet["questions"]["action"]
            if question["instructions"] not in ("Choose the chimpanzee activity next.", "Pick activity."):
                continue
            labels = question["criteria"].values()
            feed = [i for i, label in enumerate(labels) if re.match(r"(?:\d+ fruit tree|Feed on leaves/pith)", label)]
            gut = re.search(r"\bgut (\d+)%", packet["state"].get("body", ""))
            if len(feed) != 1 or len(row) < 2 or not gut:
                continue
            index = feed[0]
            goal = 0.30 + self.effect * (int(gut[1]) <= 20)
            other_mass = 1.0 - row[index]
            row[:] = [goal if i == index else p * (1.0 - goal) / other_mass for i, p in enumerate(row)]
        return probabilities, None


def joint_mass(stage1: list[float], masks: list[list[bool]], conditionals: list[list[float]]) -> float:
    """Marginalize complete branches and sum P(kind) * P(target | kind) on mixed branches."""
    if len(stage1) != len(masks):
        raise ValueError("Stage-1 distribution and frozen menu disagree")
    split = iter(conditionals)
    total = 0.0
    for probability, mask in zip(stage1, masks, strict=True):
        if all(mask):
            total += probability
        elif any(mask):
            total += probability * sum(p for p, hit in zip(next(split), mask, strict=True) if hit)
    if next(split, None) is not None:
        raise ValueError("Unexpected Stage-2 distribution")
    return total


def predict(backend: BaseD1Backend, packets: list[dict]) -> list[list[float]]:
    if not packets:
        return []
    rows, _ = backend.predict_action_batch(packets)
    for packet, row in zip(packets, rows, strict=True):
        if (len(row) != len(packet["questions"]["action"]["criteria"])
                or any(not math.isfinite(p) or p < 0 for p in row)
                or not math.isclose(sum(row), 1.0, abs_tol=1e-5)):
            raise ValueError("Backend returned an invalid legal-menu distribution")
    return rows


def single_edit_visible(low: dict, high: dict, edit: str) -> bool:
    field, patterns = FIELD_PATTERNS[edit]

    def masked(packet):
        state = packet["state"].copy()
        value = state.get(field, "")
        for pattern in patterns:
            value = re.sub(pattern, "[]", value, count=1)
        state[field] = value
        return {**packet, "state": state}

    low_text, high_text = (packet["state"].get(field, "") for packet in (low, high))
    for pattern in patterns:
        a, b = re.search(pattern, low_text), re.search(pattern, high_text)
        if a is None or b is None or a[0] == b[0]:
            return False
    if edit == "playback" and not any("stranger male pant-hooted" in event for event in low["state"].get("events", [])):
        return False
    return masked(low) == masked(high)


def graph_view(wm: LadybugWorldModel, focal: int, owner: int, mode: str, bios: list[dict]) -> LadybugWorldModel:
    """Create a retrieval-only view with the focal's plasticity and selected graph edges."""
    view = copy(wm)
    view.bio_layer = copy(wm.bio_layer)
    state = wm.bio_layer._states.get(focal)
    view.bio_layer._states = {owner: copy(state)} if state is not None else {}
    view._last_trace = {}
    view.bio_regime_counts = wm.bio_regime_counts.copy()
    view.attention_channel_counts = wm.attention_channel_counts.copy()

    if mode == "intact":
        return view

    options = [option for bio in bios for option in bio["options"]]
    target_ids = {option["targetId"] for option in options} | {
        target for option in options for field in ("treeIds", "peerIds", "callerIds")
        for target in option.get(field, [])
    }
    target_ids.update(int(peer) for bio in bios for peer in bio.get("peerNames", {}))
    species = {option.get("species") for option in options}
    zone = bios[0]["zoneKey"]

    for entities, owners in (("_places", "_places_by_chimp"), ("_species", "_species_by_chimp"),
                             ("_peers", "_peers_by_chimp")):
        nodes = getattr(wm, entities)
        by_owner = getattr(wm, owners)
        if mode == "shuffled_owner":
            # A donor can replace learned associations for entities the focal knows.
            visible_keys = {key.split(":", 1)[1] for key in by_owner.get(focal, ())}
            kept = {key for key in by_owner.get(owner, ()) if key.split(":", 1)[1] in visible_keys}
        elif entities == "_places":
            kept = {key for key in by_owner.get(owner, ()) if nodes[key].entity_id not in target_ids
                    and nodes[key].species not in species and key != f"{owner}:zone:{zone}"}
        elif entities == "_species":
            kept = {key for key in by_owner.get(owner, ()) if nodes[key].species not in species}
        else:
            kept = {key for key in by_owner.get(owner, ()) if nodes[key].peer_id not in target_ids}
        setattr(view, entities, {key: nodes[key] for key in kept})
        setattr(view, owners, {owner: kept})

    retained_peers = {node.peer_id for node in view._peers.values()}
    view._rel_links_by_chimp = {owner: [link for link in wm._rel_links_by_chimp.get(owner, ())
                                       if {link.src_peer_id, link.dst_peer_id} <= retained_peers]}
    return view


def donor_for(owner: int, wm: LadybugWorldModel) -> int | None:
    world = owner // 100000
    owners = sorted(c for c in (wm._places_by_chimp.keys() | wm._species_by_chimp.keys() | wm._peers_by_chimp.keys())
                    if c // 100000 == world)
    others = [c for c in owners if c != owner]
    return next((c for c in others if c > owner), others[0] if others else None)


def wipe_focal_graph(wm: LadybugWorldModel, owner: int) -> None:
    for table in ("Episode", "Place", "Species", "Peer"):
        wm._exec(f"MATCH (n:{table}) WHERE n.chimp_id = $owner DETACH DELETE n", {"owner": owner})
    for entities, owners in ((wm._places, wm._places_by_chimp), (wm._species, wm._species_by_chimp),
                             (wm._peers, wm._peers_by_chimp)):
        for key in owners.pop(owner, ()):
            entities.pop(key, None)
    prefix = f"{owner}:"
    wm._belongs_to_written = {link for link in wm._belongs_to_written if not link[0].startswith(prefix)}
    wm._rel_links = {key: value for key, value in wm._rel_links.items() if key[0] != owner}
    wm._rel_links_by_chimp.pop(owner, None)
    wm._last_choice.pop(owner, None)
    wm._open_trip.pop(owner, None)
    wm._last_trace.pop(owner, None)


def packet_paths(context: dict, bio: dict, item: dict, memory: LadybugWorldModel | None, owner: int):
    bios = [bio, *(bio for bio in context["targetBio"] if bio is not None)]
    edit_names = (context["probe"], *SHAMS)
    for name, pairs in zip(edit_names, context["variants"], strict=True):
        low, high = [], []
        for pair, stage_bio in zip(pairs, bios, strict=True):
            stage = stage_bio["menuStage"]
            # The realized rollout already ingested the local observation. Counterfactual inference is read-only.
            stable_bio = {key: value for key, value in stage_bio.items() if key != "thirdPartyEvents"}
            variants = [pair["low"], pair["high"]]
            if memory is not None:
                variants = [memory.augment_packet_and_prior(owner, item["timeH"], pkt, stable_bio, stage=stage)[0]
                            for pkt in variants]
            if not single_edit_visible(*variants, name):
                return None
            low.append(variants[0])
            high.append(variants[1])
        yield low, high


def path_packets(paths: list) -> list[dict]:
    return [packet for pair in paths for side in pair for packet in side]


def score_paths(rows, paths: list, masks: list) -> list[tuple[float, float]]:
    return [(joint_mass(next(rows), masks, [next(rows) for _ in low[1:]]),
             joint_mass(next(rows), masks, [next(rows) for _ in high[1:]])) for low, high in paths]


class Observations:
    def __init__(self):
        self.effects = defaultdict(lambda: defaultdict(lambda: defaultdict(list)))
        self.paired = defaultdict(lambda: defaultdict(lambda: defaultdict(list)))
        self.paired_mass = defaultdict(lambda: defaultdict(lambda: defaultdict(list)))
        self.validation = {"planted": defaultdict(list), "null": defaultdict(list)}
        self.planted_backends = {"planted": PlantedBackend(PLANTED_EFFECT), "null": PlantedBackend(0)}
        self.memory_changed = defaultdict(int)

    def _prepare(self, item: dict, policy: MemoryAugmentedPolicy):
        owner = policy._scoped_id(item["worldIdx"], item["chimpId"])
        wm = policy._model()
        donor = donor_for(owner, wm)
        seed = item["worldSeed"]
        bio = item.get("rootBio", item["bioMeta"])
        for context in item["probes"]:
            probe, masks = context["probe"], context["masks"]
            raw = list(packet_paths(context, bio, item, None, owner))
            if len(raw) != 1 + len(SHAMS):
                raise ValueError("Bridge returned a confounded base packet")
            if context["validation"]:
                for label, planted in self.planted_backends.items():
                    rows = iter(predict(planted, path_packets(raw)))
                    self.validation[label][seed].append(score_paths(rows, raw, masks))
            if not context["science"]:
                continue
            bios = [bio, *(b for b in context["targetBio"] if b is not None)]
            ready = {}
            for mode in CONTROLS:
                if mode == "shuffled_owner" and donor is None:
                    continue
                graph_owner = donor if mode == "shuffled_owner" else owner
                view = None if mode == "memory_off" else graph_view(wm, owner, graph_owner, mode, bios)
                paths = list(packet_paths(context, bio, item, view, graph_owner))
                if len(paths) != 1 + len(SHAMS):
                    continue
                self.memory_changed[probe, mode] += paths != raw
                ready[mode] = paths
            yield seed, probe, masks, ready

    def collect(self, batch: list[dict], policy: MemoryAugmentedPolicy) -> None:
        prepared = [entry for item in batch if item["probes"] for entry in self._prepare(item, policy)]
        packets = [packet for _, _, _, modes in prepared for paths in modes.values() for packet in path_packets(paths)]
        rows = iter(predict(policy.backend, packets))
        for seed, probe, masks, modes in prepared:
            measured = {}
            for mode, paths in modes.items():
                pairs = score_paths(rows, paths, masks)
                measured[mode] = pairs[0]
                self.effects[probe][mode][seed].append([high - low for low, high in pairs])
            if "intact" in measured:
                base_low, base_high = measured["intact"]
                for mode in CONTROLS[1:]:
                    if mode in measured:
                        low, high = measured[mode]
                        self.paired[probe][mode][seed].append((high - low) - (base_high - base_low))
                        self.paired_mass[probe][mode][seed].append(((high - base_high) + (low - base_low)) / 2)


def world_bootstrap(values: dict[int, list[float]]) -> dict:
    worlds = {seed: {"opportunities": len(rows), "mean": float(np.mean(rows))}
              for seed, rows in sorted(values.items()) if rows}
    result = {"opportunities": sum(w["opportunities"] for w in worlds.values()),
              "worlds": len(worlds), "by_seed": worlds, "mean": None, "ci95": None}
    if not worlds:
        return result
    means = np.array([w["mean"] for w in worlds.values()])
    result["mean"] = float(means.mean())
    if len(worlds) >= 2:
        draws = np.random.default_rng(SEED).choice(means, size=(10_000, len(means)), replace=True).mean(axis=1)
        result["ci95"] = np.quantile(draws, [0.025, 0.975]).tolist()
    return result


def validation(observations: Observations, seeds: list[int]) -> dict:
    counts = {seed: len(observations.validation["planted"][seed]) for seed in seeds}
    result: dict[str, Any] = {
        "planned_worlds": len(PROBE), "planned_pairs_per_world": VALIDATION_PER_WORLD,
        "planned_pairs": len(PROBE) * VALIDATION_PER_WORLD, "pairs_by_seed": counts,
        "trials_per_policy": TRIALS, "alpha": ALPHA, "expected_effect": PLANTED_EFFECT, "pass": False,
    }
    for label, values in observations.validation.items():
        result[label] = {
            name: world_bootstrap({seed: [row[i][1] - row[i][0] for row in rows] for seed, rows in values.items()})
            for i, name in enumerate(("effect", *SHAMS))
        }
    if seeds != PROBE or any(count != VALIDATION_PER_WORLD for count in counts.values()):
        return result

    # Conditional on these real packets, simulate independent action draws for each arm.
    # Test paired world contrasts by exact two-sided sign permutation (all 2^10 assignments).
    rng = np.random.default_rng(SEED)
    signs = np.array(list(product([-1, 1], repeat=len(seeds))), dtype=np.int16).T
    for label, values in observations.validation.items():
        rates = np.array([[row[0] for row in values[seed]] for seed in seeds])
        bits = rng.random((TRIALS, *rates.shape)) < rates
        differences = (bits[..., 1].sum(axis=2) - bits[..., 0].sum(axis=2)).astype(np.int16)
        observed = differences.sum(axis=1)
        p = (np.abs(differences @ signs) >= np.abs(observed[:, None])).mean(axis=1)
        result[label]["rejection_rate"] = float(np.mean(p <= ALPHA))
        exact_differences = (rates[..., 1] - rates[..., 0]).mean(axis=1)
        result[label]["exact_probability_p"] = float(np.mean(
            np.abs(exact_differences @ signs) >= abs(exact_differences.sum()) - 1e-12
        ))

    planted = result["planted"]
    null = result["null"]
    result["pass"] = (
        math.isclose(planted["effect"]["mean"], PLANTED_EFFECT, abs_tol=1e-10)
        and planted["rejection_rate"] >= 0.95
        and all(abs(planted[sham]["mean"]) <= PLANTED_EFFECT / 5 for sham in SHAMS)
        and math.isclose(null["effect"]["mean"], 0, abs_tol=1e-10)
        and null["effect"]["ci95"][0] <= 0 <= null["effect"]["ci95"][1]
        and null["exact_probability_p"] > ALPHA
        and 0.035 <= null["rejection_rate"] <= 0.065
    )
    return result


def packet_results(observations: Observations) -> dict:
    results = {}
    for probe, threshold in THRESHOLDS.items():
        modes = {}
        for mode in CONTROLS:
            rows = observations.effects[probe][mode]
            modes[mode] = {
                name: world_bootstrap({seed: [row[i] for row in pairs] for seed, pairs in rows.items()})
                for i, name in enumerate(("effect", *SHAMS))
            }
            modes[mode]["augmented_contexts"] = observations.memory_changed[probe, mode]
            if mode != "intact":
                modes[mode]["effect_change_vs_intact"] = world_bootstrap(observations.paired[probe][mode])
                modes[mode]["mean_probability_change_vs_intact"] = world_bootstrap(observations.paired_mass[probe][mode])
        effect = modes["intact"]["effect"]["mean"]
        passed = effect is not None and effect >= threshold and all(
            effect >= 5 * abs(modes["intact"][sham]["mean"]) for sham in SHAMS
        )
        results[probe] = {"threshold": threshold, "pass": passed, "memory": modes}
    return results


def score_batch(batch: list[dict], policy: MemoryAugmentedPolicy, observations: Observations | None = None) -> list:
    choices = policy(batch)
    if observations is not None:
        observations.collect(batch, policy)
    return [{"reqId": item["reqId"], "index": index}
            for item, (index, _) in zip(batch, choices, strict=True)]


def drive(bridge: ProbeBridge, response: dict, policy: MemoryAugmentedPolicy, observations: Observations | None = None) -> list:
    while response["batch"]:
        actions = score_batch(response["batch"], policy, observations)
        response = bridge._rpc({"cmd": "probe_step", "actions": actions})
    return response["summary"]


def run_fork(bridge: ProbeBridge, backend: BaseD1Backend, cfg: LadybugMemoryConfig,
             checkpoint: Path, checkpoint_hash: str, arm: str) -> list[dict]:
    policy = MemoryAugmentedPolicy(backend, cfg, seed=SEED)
    try:
        restore_policy_checkpoint(policy, checkpoint, checkpoint_hash)
        response = bridge._rpc({"cmd": "probe_start", "phase": arm})
        if arm == "graph_wiped":
            for fork in response["forks"]:
                owner = policy._scoped_id(fork["worldIdx"], fork["focal"])
                wipe_focal_graph(policy._model(), owner)
        return drive(bridge, response, policy)
    finally:
        policy.close()


def fork_results(branches: dict[str, list[dict]]) -> dict:
    control = {row["seed"]: row for row in branches["control"]}
    results = {}
    for arm, metric, threshold in (
        ("deprivation", "feedingMinutes", 15.0),
        ("partner_removed", "groomingSearchMinutes", 0.0),
        ("graph_wiped", "revisitAccuracy", 0.0),
    ):
        deltas = {}
        for row in branches[arm]:
            seed = row["seed"]
            matched = control[seed]
            if arm == "partner_removed" and not row["partnerPresentAtFork"]:
                continue
            if arm == "graph_wiped":
                if not row["revisitOpportunities"] or not matched["revisitOpportunities"]:
                    continue
                delta = (row["successfulRevisits"] / row["revisitOpportunities"]
                         - matched["successfulRevisits"] / matched["revisitOpportunities"])
            else:
                delta = row[metric] - matched[metric]
            deltas[seed] = [delta]
        result = world_bootstrap(deltas)
        effect = result["mean"]
        result.update(metric=metric, threshold=threshold)
        result["pass"] = effect is not None and (
            effect >= threshold if arm == "deprivation" else effect > 0 if arm == "partner_removed" else effect < 0
        )
        results[arm] = result
    return results


def run(seeds: list[int], backend: BaseD1Backend, backend_name: str) -> dict:
    observations = Observations()
    cfg = LadybugMemoryConfig(mode="context")
    branches = {}
    with ProbeBridge({}) as bridge, TemporaryDirectory() as tmp:
        checkpoint = Path(tmp) / "fork.zip"
        policy = MemoryAugmentedPolicy(backend, cfg, seed=SEED)
        try:
            prefix = drive(bridge, bridge._rpc({"cmd": "probe_init", "seeds": seeds}), policy, observations)
            checkpoint_hash = save_policy_checkpoint(policy, checkpoint)
            response = bridge._rpc({"cmd": "probe_start", "phase": "rollout"})
            rollout = drive(bridge, response, policy, observations)
        finally:
            policy.close()

        for arm in FORKS:
            branches[arm] = run_fork(bridge, backend, cfg, checkpoint, checkpoint_hash, arm)
    probes = packet_results(observations)
    forks = fork_results(branches)
    return {
        "backend": backend_name, "model": backend.model_id, "seeds": seeds, "rollout_days": 1.5,
        "python_hash_seed": os.environ.get("PYTHONHASHSEED"),
        "level_1_pass": all(row["pass"] for row in (*probes.values(), *forks.values())),
        "estimand": "Equal-world mean of within-context joint action probability differences",
        "packet_edits": {
            "hunger": "80% gut and +10% reserves to 20% gut and -10% reserves",
            "water": "0% to 4% water deficit", "sleep": "25% to 85% perceived sleepiness at dusk",
            "loneliness": "20% to 80% perceived loneliness", "playback": "1 to 3 perceived adult males",
            "temperature_down": "local temperature -1 C", "temperature_up": "local temperature +1 C",
            "name": "focal display name to a same-length alias",
        },
        "max_packet_pairs_per_probe_per_world": EFFECT_PER_WORLD,
        "packet_opportunities": [{k: row[k] for k in ("seed", "legal", "renderable", "sampled", "playbacks")} for row in rollout],
        "packet_probes": probes,
        "memory_controls": {
            "memory_off": "Disable Ladybug retrieval",
            "shuffled_owner": "Cyclic next recorded owner in the same world, restricted to entities the focal knows",
            "irrelevant_memory": "Retain focal graph entities unrelated to current legal options and location",
        },
        "fork": {"start_by_seed": [{k: row[k] for k in ("seed", "day", "hour", "tick")} for row in prefix],
                 "duration_hours": 3, "results": forks, "arms": branches,
                 "revisit_definition": "Travel to a previously visited fruit tree with crop >= 0.02 at choice time"},
        "validation": validation(observations, seeds),
    }


def parse_seeds(spec: str) -> list[int]:
    try:
        seeds = []
        for value in spec.split(","):
            if not re.fullmatch(r"\d+(?:-\d+)?", value):
                raise ValueError()
            ends = value.split("-")
            if len(ends) == 2 and int(ends[0]) > int(ends[1]):
                raise ValueError()
            seeds.extend([int(value)] if len(ends) == 1 else range(int(ends[0]), int(ends[1]) + 1))
        if not seeds or sorted(set(seeds)) != sorted(seeds) or any(seed not in PROBE for seed in seeds):
            raise ValueError()
        return sorted(seeds)
    except ValueError as exc:
        raise argparse.ArgumentTypeError("Specify unique diagnostic seeds in 301–310") from exc


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--backend", choices=("mock", "d1"), required=True)
    parser.add_argument("--seeds", type=parse_seeds, default=PROBE)
    parser.add_argument("--out", type=Path, required=True)
    parser.add_argument("--model", default="LiquidAI/d1-omni-600M")
    parser.add_argument("--adapter", type=Path)
    parser.add_argument("--device", default="cuda")
    args = parser.parse_args()
    if args.backend == "mock":
        backend = MockD1OmniBackend()
    else:
        backend = D1OmniBackend(model_id=args.model, device=args.device, local_files_only=True)
        if args.adapter:
            backend.load_adapter(args.adapter)
    report = run(args.seeds, backend, args.backend)
    args.out.mkdir(parents=True, exist_ok=True)
    path = args.out / "probes-v12-1.json"
    path.write_text(json.dumps(report, indent=2, allow_nan=False) + "\n")
    print(path)
    if args.seeds == PROBE and not report["validation"]["pass"]:
        raise SystemExit(1)


if __name__ == "__main__":
    main()
