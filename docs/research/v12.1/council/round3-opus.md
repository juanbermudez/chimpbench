**Verdict: BLOCK**, on one item only. Everything else I can sign.

**Blocking item**

- **§1 row 1, "Numeric CPU gate" column.** This gate cannot pass as written.
  - **Replace with:** "0 undeclared overlaps across train / DEV6 / THREAT_CLEAN_10 / PROBE / VAL / e-bench calibration seeds / SEALED_V11 / smoke fixtures. The only declared overlap is DEV6 ∩ e-bench calibration = {48, 7}. It stays for v12 continuity and is printed in every run record. 100 randomised Tier-C substitutions → 0 promotion flips."
  - **Reason:** DEV6 is "unchanged" and is `[48, 7, 13, 29, 31, 37]` (`training/v2/d1_rl.py:40`). The e-bench calibration seeds include 48 and 7 (`scripts/e-bench.ts:33–37`; `scripts/r7-card.ts:33`). So "0 overlaps" fails by construction. §0 already records the conflict ("DEV seeds 48 and 7 are sim calibration seeds"). My Round-2 gate said "zero *undeclared* overlaps", and that wording was lost when the rows were merged.

**Non-blocking notes**

- **G4 order and budget.** The DAgger snapshots need student-visited states, so the student year has to run on CPU first, before G4. At 12 monthly snapshots × 0.5 d, five student seeds add about 30 world-days, roughly 36 min. That pushes G4 past its 165 min. Either run the snapshots on one student seed, or move them into their own pod session after the CPU student year (about 29–36 min, ≈ $0.50).
- **The clean-start arm has no budget line.** The start rule calls for a 2-iteration clean arm and a 2-iteration warm arm to compare against. That is up to 4 × 52 min, and nothing says whether it counts against G2's 6 iterations. Suggested wording: "the clean arm's 2 iterations count against G2's 6." Either way the $17 guard still holds.
- **G5 can be skipped by accident.** As written, G5 requires "finalist rule passed", so if no finalist passes, no sealed run happens. Suggested wording: "finalist rule *applied* (champion = passing finalist, else incumbent v12-2a)". Then the sealed exam always tests whoever is champion.
- **Seed ranges.** Training seeds start at 1001 and are globally distinct, so they must never reach VAL (5001–5010) or the fixtures (≥ 9001). State a cap, e.g. training seeds in 1001–4999. The overlap gate already catches a collision, but a stated range prevents a mid-run abort.
- **Sealed set.** I accept the resolution: SEALED_V11 as primary, the fresh commit-reveal set as G6. G6 should be labelled the independent test in the write-up, because v11's sealed scorecard (`V11-AUTORESEARCH-RESULTS.md:85+`) informed v12's design. The draft's disclosure line covers this; just keep it next to the headline G5 number.

Arithmetic check: 842 min and $12.81 at $0.913/h both match the per-row costs.
