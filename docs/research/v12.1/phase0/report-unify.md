Resolved and staged all 13 conflicts on `unify-main`. The merge is open for the coordinator to commit. Render and asset files match `origin/main`, the frozen paths have zero diff, and the protocol hash is `215ed6ab282a57de`.

### Conflict resolutions

- `public/decision-providers.json` keeps auto-detection, Local D1, Saved Replay, and the local D1 v12 route.
- `src/decision.ts` preserves v11 batching, stale-decision re-asks, and deterministic replay alongside v12 sequential settlement, newborn guarding, fenced resets, and retry deduplication.
- `src/main.ts` preserves the WebGPU startup path and wires onboarding, provider switching, and v12 save-session restoration together.
- `src/providers/config.ts` combines v11 and replay settings with the local-only v12 proxy configuration.
- `src/providers/http.ts` keeps the v11 batch API and the v12 decision and generation-reset API.
- `src/providers/types.ts` carries both the v11 LadybugDB telemetry and the v12 bio-state readout.
- `src/ui/app.ts` mounts D1 onboarding and setup alongside the existing graphics controls.
- `src/ui/contracts.ts` exposes both sets of telemetry to the Mind inspector.
- `src/ui/mind-card.ts` identifies live v11, recorded replay, and v12 decisions.
- `src/ui/mind.ts` displays replay probabilities and LadybugDB memory alongside the v12 Bio-State & Symbolic Memory card.
- `src/ui/model-panel.ts` combines provider selection, v12 readiness, and replay controls.
- `tests/providers.test.ts` checks the three live modes and tests the v12 proxy contract with mocked HTTP.
- `vite.config.ts` restores the v12 middleware alongside the existing build plugins. V12 settings use exported environment variables.

The browser and worker providers stay removed. Legacy gateways, including Endor, are outside the live web selector. The research seed exclusion list remains available to its callers.

### Verification

- **Type check and production build passed** on Node 22.22.3. Yardstick and field metrics had **61 passes and one fixture-dependent skip**.
- **TypeScript full suite:** `pnpm test` was blocked by tsx’s IPC socket. The same suite through Node’s tsx loader had **1,700 passes, 18 failures, and 7 skips**. The bundled seed 211 replay completed with zero desyncs or fallbacks. The 1,000-decision v12 train/serve parity test passed.
- **TypeScript failures:** 12 graphics tests lacked the pinned asset cache or toolchain lock. Six loopback tests were blocked: Live D1 HTTP, v12 Gate 7, and four Endor gateway tests covering call caps, wide menus, request validation, and busy-lock handling.
- **Python full suite:** **74 of 77 passed**. The v12 loopback parity test and the v11 HTTP/CORS test were blocked from binding sockets. The v12 CPU smoke test exceeded its 60-second limit in the combined run at 104.4 seconds, then passed separately in **31.3 seconds**. Requests to run outside the sandbox were rejected.