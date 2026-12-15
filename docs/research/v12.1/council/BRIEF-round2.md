# Council Round 2: adversarial cross-examination

Same hard rules as Round 1 (`BRIEF.md`): the repo `/Volumes/Drive/chimpbench/MGOGO` is READ-ONLY, scratch only under your own `scratch-<name>/`, no Runpod, no keys, no held-out per-target scores.

Read all three Round 1 reports:
- `/Volumes/Drive/chimpbench/council-2026-12-15/round1-astra.md`
- `/Volumes/Drive/chimpbench/council-2026-12-15/round1-carbon.md`
- `/Volumes/Drive/chimpbench/council-2026-12-15/round1-opus.md`

## Part A: verify the other members' new factual claims (CONFIRMED / WRONG / PARTLY + file:line or probe output)

Check at least the ones outside your own report; run a probe where cheap.
- A1 (Astra) Newborns start under rules and can decide before model-membership sync, with fallback count staying 0 (`generation.ts:101`, `reproduction.ts:173–175`, `tick.ts:45–68`, `vec-env.ts:810–811`). Also: invalid requests execute rules instead of failing closed (`vec-env.ts:743–757,865–867`).
- A2 (Astra) Critic Q trains on other folds' residuals whose V fit includes the evaluation world; global residual standardisation leaks; nested-CV refit kills the fast-Q gain on a common target.
- A3 (Astra) Smoke test uses two sealed seeds (`autoresearch_v12.py:478–481,954–962`); fusion promotion reads threat scores (`:880–890`); training seed sequences restart every stage (`d1_rl.py:1594–1597`); maternal separation reads unseen relatives' coordinates (`reward.ts:304–334`); browser/sealed/threat paths omit bout integrals (train/serve divergence).
- A4 (Carbon) `dispatchOneWaiting` serialises inference to ≤1 chimp per world per call (mean batch 1.96 on 2 worlds); batching all waiting chimps would give ~2.2× GPU speedup without changing behaviour. Is the speedup real, and does batching change decision order or RNG consumption (behavioural equivalence)?
- A5 (Carbon) 3.58% of mixed `eat_here` menus already have 8 options, so a split overflows `A..H` / `MAX_OPTIONS=8`, and duplicate `'eat_here'` in `resourceKinds` fails `decisionContextError` (`context-check.ts:35,167`).
- A6 (Carbon) Male self-subtraction off-by-one for 12–14.9 y males (`hierarchy.ts:16`, `perception.ts:112`); `lonelinessH` billed during sleep; `meatBegEvents` counts plant begs.
- A7 (Opus) The snake score marks alarm-calling-without-moving as unsafe (`closed-loop-threats.ts:510–512`), contrary to the cited Crockford et al. 2012; all runs start on day-of-year 271 (`params.gen.ts:1982`); T-ENE-7 swollen flag is troop-level (`telemetry-v12.ts:552`); DEV seeds 48 and 7 are calibration seeds (`e-bench.ts:36`).
- A8 (Carbon) Year runs need `ageRate=1` under `energyLedger=1` (`energy.ts:607–609`), and a CPU MicroMlp student runs 395 d in ~38 min on 10 cores with live LadybugDB. Also check Carbon's GPU line "RTX PRO 6000 96GB @ $0.913/hr" against the v12 results doc.
- A9 Count of `NEEDS_YEAR` targets: Astra says 37, the brief said 41.

## Part B: take a position on each dispute (KEEP / CUT / DEFER / MODIFY + one-paragraph reason). Concede explicitly where another member is right.

- D1 Male coalitionary vigilance term (Carbon keep with off-by-one fix; Astra isolate-and-test; Opus cut as target shaping on T-PTY).
- D2 A perceived-hazard cost `c_haz` from snake distance / stranger calls (Carbon add; Opus cut as stimulus-defined reward). Related: should the threat score be re-specified (alarm/monitor counts as safe) before any threat-driven decision, with the old score reported alongside?
- D3 Two-timescale Q: adopt now (Carbon common-unit blend), or first fix fold leakage with nested CV and adopt a blend only if it beats the slow critic on a common target (Astra/Opus)?
- D4 Sealed exam window: keep 10 × 7 d for v11 comparability, or 10 × 10 d with a 7 d slice (Carbon)? Note SEALED_SEEDS_V11 is already "touched" by the smoke test (A3) and by 72 minutes of a cut-off run; does that compromise one-shot integrity, and should a fresh sealed set be drawn?
- D5 Long-horizon method: what exactly is claimable from (a) direct d1 30 d checkpointed runs, (b) a distilled student over a year, (c) demographic T-DEM rows at all? What fidelity gate must a student pass (Opus: per-decision KL < 0.10 and TOST-equivalent 7 d metrics; Astra: per-stage mean TV ≤ 0.05, rare-context ≤ 0.10; Carbon: top-1 ≥ 88%)? Pick one.
- D6 Clean start vs warm start: decision rule.
- D7 Promotion rule (Opus: ≥5/6 seeds or Δ > 2 SE; Astra: beat −0.3892 by ≥ 0.01 and ≥ 4/6 wins; plus a fresh validation set 5001–5010 or 301–310 because DEV6 has been reused ~10 times).
- D8 Truth rows: 25 of 26 are held-out. Blind them until after the sealed run (Opus), or count non-n/a only during dev (Carbon)?
- D9 Should Phase 3 optimise "fitted band distance on DEV6 × 10 d" (Carbon) instead of the existing tier-1 score?
- D10 Opus's premise: success at Level 2 should be judged by pre-registered elasticities (party size vs patch crop, males vs swollen females, etc.), and no new cost term may be added for a lagging macro target. Agree or not, and what is the consequence for the ladder?

## Part C: your revised plan in one block

After A and B, write your revised position on: Phase 0 ordered list (each with a numeric CPU gate), the evaluation harness (micro, macro, long horizon), and the ≤ $20 ladder with gates. Mark what you changed from Round 1 and why.

Deliverable: markdown, at most ~1,500 words, as your final response.
