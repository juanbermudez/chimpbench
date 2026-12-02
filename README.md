# ChimpBench

An unscripted 3D simulation of wild eastern chimpanzees (modeled on Kibale National Park, Uganda) and a closed-loop benchmark for tiny memoryless decision models looped with multi-timescale internal state and egocentric perception.

- **Live simulator:** [chimpbench.pages.dev](https://chimpbench.pages.dev) · [About & field data](https://chimpbench.pages.dev/about)
- **v1 historical archive:** Permanently preserved at git tag `legacy-v1` (`ee239e7d`).

## Architecture

Only `src/sim/` mutates world state. Everything else (`src/render/`, `src/audio/`, `src/ui/`, `src/persist/`, `src/field/`) is read-only.

```text
src/
  sim/        Mechanistic ecology, conserved energy/water/sleep/heat/endocrine physiology, perception, legal actions
  kernel/     Memoryless decision-kernel contract, neutral compact v2 packet (<= 256 tokens), decoder
  rl/         Vectorized multi-world rollout engine (vec-env.ts), physiological homeostatic rewards, numeric tensor
  field/      Virtual field observer & 150-target wild-chimpanzee verifier (38 fitted / 104 clean sealed held-out)
  compare/    Empirical movement, ranging, and patrol comparison tools (Ngogo, Gombe, Taï)
  yardstick/  Scorecard and wild-band readers for the UI
  render/     3D forest, procedural chimps, HUD, Mind tab
server/       Local dev bridges (GLiNER, Jev, and Endor 0.9.0 /v1/systemone serving proxy)
training/v2/  Endor >= 0.9.0 closed-loop MPO/AWR RL trainer & local Micro-MLP baseline
data/         Parameter registry (params.json), frozen targets (targets.json), phenology, working base (presets/M6-W50.json)
```

## Quick Start

```bash
pnpm install --frozen-lockfile
pnpm dev          # Run the 3D simulator locally (http://127.0.0.1:5173)
pnpm build        # Typecheck + Vite production build
pnpm test         # Run the active core test suite
```

## v2 Research & Training

See [docs/REFACTOR-AND-RESEARCH-V2.md](docs/REFACTOR-AND-RESEARCH-V2.md), [docs/AUTORESEARCH-MAP.md](docs/AUTORESEARCH-MAP.md), and [training/v2/README.md](training/v2/README.md).
