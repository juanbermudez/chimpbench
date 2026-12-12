# ChimpBench v2 handoff

The [autoresearch map](docs/AUTORESEARCH-MAP.md) records approval on 2026-12-02. The [research results](docs/V2-RESEARCH-RESULTS.md) describe completed work through v7. The [legacy audit](docs/LEGACY-BRANCH-AUDIT.md) covers the archive at tag `legacy-v1`, commit `ee239e7d`.

## Local implementation

1. **Simulation and menus.** The single-writer contract puts world changes in `src/sim/`. [legal.ts](src/sim/legal.ts) implements the score-blind two-stage and flat menus over eligible actions. [request.ts](src/sim/request.ts) re-exports the builder. The rollout engine uses M6-W50 with `pithFibreSwallowed` set to 0.5. App worlds retain their own settings.
2. **Endor.** The Model panel uses a loopback-only development proxy, disabled by default. It validates the local request and checks ordered choices and the 256-token estimate before reserving one upstream attempt. The server default is `cb-v5-bio-2b`. The single-flight lock and session cap cannot enforce a dollar budget. Local tests use fake responses. Live service and hosted availability remain unverified.
3. **Experiment 3.** The [offline evaluator](training/v2/eval_ablations.py) runs matched baseline, endocrine, memory, and polling arms. Local checks covered seeds 48 and 7 for 0.5 days under rules and 0.02 days under the CPU Micro-MLP. Both cost $0. See the [commands and interpretation](README.md#run-experiment-3-offline). The winning-model experiment still requires separate authorization and an active serving spend guard.
4. **Range map.** C5b grid spacing lives in [map-view.ts](src/ui/map-view.ts). The 2D E9 overlay uses the existing Food toggle, published fruit, and the selected chimp's tree memories. Local checks covered paused toggles in both profiles. 3D fallen fruit and the `512^2` distant field canopy tint shipped in the Stage 4 graphics pass.
5. **Graphics and camera.** Stage 4 integration (`post.ts`, `sky.ts`, `weather.ts`, `terrain.ts`, `water.ts`, `vegetation.ts`, `fruit.ts`, `overview.ts`, `creatures/`, `camera*.ts`, `scene.ts`) is recorded in [graphics-camera-plan.md](docs/graphics-camera-plan.md) §10 and [visual-plan.md](docs/visual-plan.md) §10.

## Historical evidence

V2 introduced two-stage homeostatic RL and the numeric Micro-MLP. V3 used flat concrete menus. V4 corrected biological signals. V5 added drives and recorded 6 clean passes and 13 failures on the 14-day exam. V6 used multi-day training and recorded 11.1% grooming and 72.7% fruit diet. V7 explored online DAgger and closed-loop threats. It remains experimental.

The final recorded server slots were `cb-v5-bio-2b`, `cb-v6-multiday-2b`, and `cb-v3-flat-4b-v2`. At report close, spend was $21.08 of $30.00, the balance was $74.5742, and 0 runs were open. Those figures are historical. They grant no new spending authority.

Keep the October 7 protocol freeze intact. It covers the targets, field and comparison code, and seven hashed evaluators. Keep the 104 clean held-out targets out of training, tuning, and Dev evaluation. The [training program](training/v2/program.md) describes the research protocol.
