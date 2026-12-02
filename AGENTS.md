# ChimpBench Agent Guidelines (v2)

## Core Invariants

1. **Single-writer simulation:** Only `src/sim/` mutates `World`. Rendering, audio, UI, persistence, and field observers are strictly read-only.
2. **The model only chooses:** Code builds the legal action space, validates every returned pick, and executes physics. In v2 training paths (`buildLegalRequest`), hand-written rule scores must never influence menu membership or option order.
3. **Local perception only:** `observe()` and packet builders expose only what the focal chimp sees, hears, remembers, and feels. Never leak global world state, unseen entities, internal IDs, or rule valuations.
4. **Scientific evaluation freeze:** Never modify `src/field/`, `src/compare/`, `data/targets.json`, `data/targets.e.json`, `data/targets.c8.json`, or the 7 evaluator scripts hashed by `scripts/lib/protocol-hash.ts` (`scripts/lib/field-worker.ts`, `scripts/compare-*.ts`, `scripts/c9-scenario.ts`, `scripts/field-scenario.ts`). Verify `tests/yardstick.test.ts` and `tests/field-metrics.test.ts` stay green after any repo change.
5. **Sealed held-out target hygiene:** `data/targets.json` contains 150 targets: 38 fitted and 112 held-out (104 clean/uncompromised). Never tune on, reward against, or inspect per-iteration scores from the 104 clean held-out targets during training or autoresearch.
6. **Budget & secret safety:** Never read, print, log, or commit `.env`, `ENDOR_API_KEY`, or `TYPESAFE_API_KEY`. Never run paid Endor calls without explicit user budget approval and an active spend guard.

## Verification Commands

```bash
pnpm build   # tsc --noEmit && vite build
pnpm test    # tsx --test tests/*.test.ts
```

Historical v1 files (stages C, E, EM, R, RW, W) live on git tag `legacy-v1` (`ee239e7d`).
