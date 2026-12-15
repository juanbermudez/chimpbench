# ChimpBench Research Council: Round 1 brief (independent audit)

You are one of three members of a research council for ChimpBench, a simulation of a wild chimpanzee community (~49 individuals, infants to elders) in which every living chimp is driven by its own closed loop:
local perception → conserved physiological/endocrine state (`s_bio`) → individual symbolic memory graph (LadybugDB + 5-field BioPlasticityLayer) → policy (`LiquidAI/d1-Omni-2B` LoRA). No rules fallback, no hand-coded action scoring.

Repository: `/Volumes/Drive/chimpbench/MGOGO`, branch `v12-neurosymbolic`, HEAD `085abe08`, clean tree.

## HARD RULES FOR THIS ROUND (read-only)

- Do NOT edit, create, delete, stage or commit anything inside `/Volumes/Drive/chimpbench/MGOGO`. No `git checkout`, `git stash`, `pnpm install`, or anything that writes into the repo. Read files and run read-only commands only.
- Do NOT touch `/Volumes/Drive/chimpbench/MGOGO/.claude/worktrees/web-d1-only-replay`, `.env`, or any API key.
- Do NOT call `runpodctl` or spend any money.
- You MAY write scratch scripts and outputs only under `/Volumes/Drive/chimpbench/council-2026-12-15/scratch-<your-name>/`, and run them with paths pointing into the repo read-only. Python: `/Volumes/Drive/chimpbench/MGOGO/training/v2/.venv/bin/python`. Node: `fnm exec --using=22.22.3 -- <cmd>` (the shell default is Node 24; a prior note says 22.19.0 breaks benchmark worker threads, while the v12 docs say tests passed on 22.19.0 — verify if it matters). Pass `CHIMPBENCH_NODE` for TS↔Python bridge runs. Keep any CPU probe under ~10 minutes.
- Never read or print `.env` or keys. Never inspect per-target scores of the 104 clean held-out targets in `data/targets.json`; reading target IDs, names and roles is fine.

## Read first

1. `docs/research/V12-BIO-BEHAVIORAL-DESIGN.md` (canonical v12 blueprint)
2. `docs/V12-AUTORESEARCH-RESULTS.md` (v12 GPU results; champion `v12-2a`, dev6_tier1 −0.3892)
3. `/Users/zef/.gemini/antigravity/brain/6c073e93-6e1d-42dc-8df6-e9ad361d7763/v12_scientific_review_and_roadmap.md` (latest multi-model review and roadmap; CROSS-EXAMINE it, do not accept it)
4. `docs/V11-AUTORESEARCH-RESULTS.md` (v11 baseline)
5. Code: `src/rl/{reward.ts,bio-meta.ts,telemetry-v12.ts,vec-env.ts,sealed-field.ts,closed-loop-threats.ts}`, `src/kernel/packet-v2.ts`, `training/v2/{bio_memory.py,ladybug_memory.py,d1_rl.py,d1_omni_backend.py,autoresearch_v12.py}`, tests `tests/v12-framework.test.ts`, `training/v2/test_v12_framework.py`. Frozen (read-only forever): `src/sim/`, `src/field/`, `src/compare/`, `data/targets.json`, `data/presets/M6-W50.json`, `scripts/lib/truth-rows.ts`.
6. Artifacts: `artifacts/v12/campaign-2b/` (ledger.jsonl, threats_v12_champion.json, v12_campaign.log), `artifacts/v11/campaign-2b/`.

## Facts the coordinator has already verified (do not re-derive)

- `protocolHash()` = `215ed6ab282a57de`; tree clean; no frozen-path diff.
- Runpod balance $19.89; no running pods.
- In `training/v2/d1_rl.py`: `DEV_SEEDS_6 = [48, 7, 13, 29, 31, 37]`, `THREAT_SEEDS = [48, 7, 13, 29, 31, 37, 41, ... 83]` (n=16), `SEALED_SEEDS_V11 = [211, ... 263]`. NOTE: THREAT_SEEDS contains all six DEV seeds. `docs/V12-AUTORESEARCH-RESULTS.md` prints dev seeds as `[101, 107, ...]` (doc typo).
- Direct d1-Omni-2B inference: ~85 min for 10 worlds × 7 days on one RTX 4090 (~$0.91/h Secure).
- The previous sealed-run attempt on v12-2a was cut off before its result file was written; sealed integrity is considered intact.

## Claims to cross-examine (verify against code, mark each CONFIRMED / WRONG / PARTLY, with file:line evidence)

From the latest review:
1. Ten "$0 CPU" bugs: dead `"tired"/"heat"` keys (`autoresearch_v12.py:259`); stale cBulk fallback (`d1_rl.py:665`); nocturnal `c_affil` charged during sleep (`vec-env.ts:579`); interoceptive blindness (`packet-v2.ts:70` hides aff<20% and str<20%); 91.2% Stage-1 `eat_here` aliasing; 14.8% Stage-2 `brief` k/h truncation; ≤200 m playback filter + `ladybug_memory.py:1204` tick-0 hazard early return + 0.5 h eCB gate; dead `Peer.{groom_recv,patrols_together,hunts_together}` + SME-4; Stage-1 Ladybug tag stripping on ≥2 targets (`ladybug_memory.py:1904`); `V.PLANT` counted as meat share (`telemetry-v12.ts:343`); infant-milk gutDensity inflation; 1.0 d rollouts ending 06:30 (wdef artifact); 26 scorable Track-E truth rows (`scripts/lib/truth-rows.ts`) omitted from `sealed-field.ts`.
2. cBulk threshold 1.25 kcal/g ODE argument (`src/sim/energy.ts:588-590`) and normalised `cBuf = clip((0.45 − fastBufDays)/0.45, 0, 1.5)^2`.
3. 2-timescale doubly-robust closed-form ridge Q (q_s1_r2 0.0097 → 0.1209 on a 16,281-transition CPU probe). Is the DR identity correct? Is the gain real or an artefact (leakage across folds, target definition change)?
4. Consumer-side Stage-1 `eat_here` split must keep `kind === 'eat_here'` and splice `null` into `request.targetSocial` (`src/sim/legal.ts:321`).
5. Unconditional male coalitionary `vigilanceDebt` (`otherMales = max(0, ownMales − 1)`).
6. Clean-start hypothesis: base d1-Omni-2B zero-shot (fruit 45.8%) was never run on THREAT_SEEDS; v11/v12 RL damaged threat behaviour. Snake model applies 0 stress/injury in frozen sim; playback-stranger applies action-invariant stress.

## The central question for the council

When each chimp is governed strictly by its own closed loop, does that micro loop reliably generate realistic MACRO collective and population dynamics? Design ways to evaluate AND hill-climb at both levels, protocol-safe:

- **Level 1 — individual state-and-memory loop fidelity (1.5–7 d):** are actions causally shaped by internal state (energy buffer, gut density, hydration, stress, affiliation, reproductive state, rank/conflict, sleep pressure) and acquired individual memory (tree revisits, dawn breakfast planning, reciprocity, allies/rivals, hazard avoidance/extinction, infant observational learning) rather than static action biases? Propose counterfactual/ablation probes (memory on/off, hungry/satiated, threatened/safe, alone/coalition) that show decisions shift causally. Surface the 26 omitted Track-E truth targets (T-END, T-ENE, T-RHY, T-INF, T-SOC-14..16).
- **Level 2 — emergent collective & population dynamics (7 d → months → years):** party-size distribution and male-biased gregariousness (T-PTY-1/3), ≥3-male coalitions, hierarchy steepness and directional pant-grunts (T-SOC-5/6), aggression/reconciliation/consolation networks (T-SOC-10), vocal recruitment vs border silence (T-COM-1..3), patrols (T-PAT-*), intergroup encounters and lethal aggression (T-IGE-*, T-LET-*), cooperative hunting and meat sharing (T-HUN-*), mating skew, guarding, consortships, swollen-day feeding trade-off (T-ENE-7), lactating range contraction (T-RNG-5), mother-infant bonding and vertical foraging transfer (T-INF-*), and the 41 `NEEDS_YEAR` targets (growth rate, age/sex mortality and causes, interbirth intervals, fertility T-DEM-*, annual home range T-RNG-1, seasonal fruiting/fallback T-FOOD-1/3/11, multi-year stability).
- **Key engineering question:** direct d1-Omni-2B inference is ~73 GPU-hours per 10-seed simulated year. What is the most rigorous, leakage-free way to evaluate months/years? (checkpointed 30 d runs; distilled student policy verified for behavioural fidelity against d1-Omni-2B on 7 d overlap; steady-state vs burn-in demographic probes; batched/quantised serving; something else?) Be explicit about what each option can and cannot claim scientifically.

## Guardrails any proposal must respect

1. Never modify `src/sim/`, `src/field/`, `src/compare/`, `data/targets.json`. `protocolHash()` must stay `215ed6ab282a57de`.
2. Anti-leakage: Tier-A (RL critic & memory) uses only local conserved `s_bio` (no `candidate.score/reason`, no target-band shaping, no rules imitation). Tier-B promotion = fitted dev gate + viability (`deaths==0`, `fallbacks==0`, `waiting_rest_share==0`, `max_packet_tokens<=256`, `memory_survived_budget_rate>=0.90`, `|init_corr|<=0.05`). Tier-C telemetry + Track-E truth rows + population metrics are diagnostic only, never read by reward, critic or promotion.
3. No shadow ODEs (`FORBIDDEN_DUPLICATE_SIM_STATES` in `bio_memory.py`), no `resolveByRules()` fallback.
4. Training seeds ≥ 1001 only. `SEALED_SEEDS_V11` (10 × 7 d) is a one-shot final exam after permanent freeze.
5. GPU budget ≤ $20 total, ≥ $2 reserved for the final sealed run; no GPU until every Phase 0 CPU gate is green.

## Your deliverable (write it to the file path given in your launch message)

Markdown, at most ~1,800 words, in this order:
1. **Verdicts on claims 1–6** (one line each, CONFIRMED/WRONG/PARTLY + file:line evidence). Add any new bugs you find with evidence.
2. **Attack the premise:** the single biggest thing the previous review and roadmap got wrong or missed, in your specialty.
3. **Phase 0 ($0 CPU) spec:** the exact changes, ordered, each with the CPU gate (a runnable test or probe with a numeric pass threshold) that proves it. Mark anything you'd cut (subtract before you add).
4. **Micro + macro evaluation harness:** concrete metrics, probes, durations, seeds, and how long-horizon population results are produced and what they can claim.
5. **≤ $20 Runpod ladder:** phases, cost estimate per phase (show arithmetic), stop/go gates, rollback rules, and the holdback criteria for the one-shot sealed run.
6. **Open disagreements / risks** you expect the other members to dispute.

Cite file:line for every code claim. Say "unverified" where you could not check something. No marketing language.
