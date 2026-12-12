# ChimpBench

[Open the simulator](https://chimpbench.pages.dev) or read [About and field data](https://chimpbench.pages.dev/about). ChimpBench simulates eastern chimpanzees in a forest modeled on Kibale National Park, Uganda. A memoryless policy makes one choice at a time. The simulation keeps each animal's physiology, perception, memories, and relationships between choices.

## Run locally

Use pnpm 8.15.9 and the repository's Node version.

```sh
pnpm install --frozen-lockfile
pnpm dev
pnpm build
pnpm test
```

The [local app](http://127.0.0.1:5173) opens new worlds at field scale, 8,000 m across. Open [a compressed scratch world](http://127.0.0.1:5173/?profile=compressed) for an unsaved 160 m map. Saved worlds keep their profile.

Toggle **Food** on the range map, even while paused. Filled diamonds show trees with at least 8% of their published crop capacity. At wide field views, each diamond summarizes one 250 m square. Hollow gold diamonds mark locations the selected living chimp remembers, even after the fruit runs out. Zoom to see individual trees. The grid starts at the map edge and adapts to the view.

## Choose a provider

Press **M** to open **Model**. Browser GLiNER is the default. Server GLiNER uses a local worker. Jev uses its server gateway. R15 opens a separate scratch demo and handles the adult drive mode. A build can fix the provider and hide the picker.

**Endor can cost money.** The local development app accepts Endor on localhost, 127.0.0.1, or [::1]. Static hosting has no local proxy. Endor stays disabled unless the server explicitly opts in for the session with `MGOGO_ENDOR_ENABLED=1` and has a server credential. Paid use requires separate approval and an active spend guard. A saved provider choice can trigger calls on resume. Fresh ordinary simulations start in **Async**. Select **Off** to keep every animal under rules.

The panel shows server readiness, model, and errors. **Start / retry provider** checks availability. The server defaults to `cb-v5-bio-2b`. Only the server can override it with `MGOGO_ENDOR_MODEL`. The historical roster also lists `cb-v6-multiday-2b` and `cb-v3-flat-4b-v2`. Current hosted availability is unverified.

The app sends one flat menu of concrete actions to the local proxy. The proxy checks the peer, host, origin, request size, and menu. It sends only the model, state, and ordered questions upstream. The simulation rechecks the choice against the original decision version and the current legal actions. Rules take over when the provider is unavailable or the session cap runs out.

- The proxy rejects packets above **256 estimated tokens** before reserving a call. Actual billing can differ.
- `MGOGO_ENDOR_MAX_CALLS` limits upstream attempts per server session. It defaults to 200. Invalid values disable calls. Neither limit bounds dollars.
- A disconnect, provider switch, or client timeout can still leave a billable call running until the 15-second upstream deadline. The proxy allows one call at a time, with no automatic retry or refund.
- The menu prioritizes perceived partners named in the options. Before this fix, 35 of 304 sampled compressed menus failed validation. Afterward, 0 of 304 failed on each profile. The sample used seed 48, living animals aged 8 or older, and every 300th tick through 2,400 on Node v22.19.0. A locally invalid menu sends only that chimp to rules.

## Run Experiment 3 offline

Use the [v2 Python environment](training/v2/README.md). The second command requires PyTorch and a trusted local Micro-MLP checkpoint. Pass `--checkpoint PATH` if the file lives elsewhere.

```sh
training/v2/.venv/bin/python training/v2/eval_ablations.py --policy rules --days 0.5 --seeds 48,7
training/v2/.venv/bin/python training/v2/eval_ablations.py --policy mlp --checkpoint artifacts/v2/micro-mlp-hyp2/micro_mlp_best.pt --burn-in-days 0.02 --horizon-days 0.02 --seeds 48 7
```

Each command emits one JSON report at $0. Defaults are Dev seeds 48, 7, 13, and 29, a 0.25-day rules burn-in, and a 1-day horizon. Compare each treatment with the same seed and policy. The report records the worker's Node version because runtimes can produce different trajectories. The rules policy chooses the exact rules argmax at controlled decisions. The CPU MLP takes the first maximum at each of two possible stages. The evaluator refuses Endor even with live flags.

| Arm | Change from baseline |
| --- | --- |
| `baseline` | Event-driven decisions after burn-in on M6-W50. |
| `noEndocrine` | Disables endocrine dynamics before burn-in. Legacy stress relaxation remains. Compare `meanRewardNoEndoTerms` across arms. The raw reward and its delta lose affiliation and arousal terms here. |
| `noMemory` | Withholds episodic lines and unseen fruit destinations after burn-in. This also removes joining a leader's unseen tree trip without substituting a follow action. Animals still learn and retain water knowledge, social history, and physiology. |
| `periodicPollingTicks` | Polls all controlled animals every 20 ticks by default, or 5 simulated minutes. Perception refreshes at polls and interrupts. Finished, expired, or invalid acts rest until the next poll. Reported rest includes voluntary rest. |

Synchronized choices can invalidate later answers. Each arm flags fallback rates above 2% of decisions plus fallbacks. Model rows count both stages. Forced choices do not require a model query. Ratios with zero denominators are null.

## Architecture and research

The single-writer contract reserves changes to `World` for `src/sim/`. The engine determines eligibility. [Legal menus](src/sim/legal.ts) group and order that pool without rule scores. [Requests](src/sim/request.ts) re-export the builder. The app uses the current world's parameters, which can differ from the research preset.

`src/render/` draws the 3D scene. `src/ui/` owns the HUD, Mind, and range map. `src/persist/` handles saved simulations. `src/kernel/` builds the compact packet. `src/rl/` runs the Dev worlds and measures physiological reward. `src/field/` and `src/compare/` support the frozen scientific evaluation. Of 150 targets, 38 are fitted and 112 are held out, including 104 clean held-out targets.

[Historical results](docs/V2-RESEARCH-RESULTS.md) cover behavior cloning, two-stage homeostatic reinforcement learning and the numeric Micro-MLP in v2, flat menus in v3, signal corrections in v4, additional drives in v5, multi-day training in v6, and experimental online DAgger in v7. The [sealed](training/v2/eval_sealed.py), [perturbation](training/v2/eval_perturb.py), and [closed-loop threat](training/v2/eval_closed_loop_threats.py) evaluators are separate from Dev.

See the [handoff](HANDOFF.md), [historical research plan](docs/REFACTOR-AND-RESEARCH-V2.md), and [autoresearch map](docs/AUTORESEARCH-MAP.md). The v1 archive is tagged `legacy-v1` at `ee239e7d`.
