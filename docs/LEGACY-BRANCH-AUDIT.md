# Legacy Branch & Worktree Audit (2026-12-02)

Before pruning obsolete remote branches on `origin`, git tag **`legacy-v1`** was pushed to `ee239e7d` (the exact tip of `origin/main` and `origin/track-e` on 19 October 2026). Every historical v1 staging document, script, test, and training file remains permanently recoverable via `git checkout legacy-v1`.

## Unmerged Remote Branches Audited Against `origin/main` (`ee239e7d`)

All 8 unmerged branches are abandoned development or migration snapshots from 30 September – 5 October 2026, more than **2,100 commits behind `origin/main`**. None contain newer code or unmerged fixes needed for v2.

| Remote Branch | Tip Commit | Date | Ahead / Behind `main` | Contents & Verdict |
| :--- | :--- | :--- | :--- | :--- |
| `origin/c11-calibration` | `ca7c1963` | 2026-09-30 | `+2 / -2258` | Legacy C11 seed-set calibration helper (`scripts/lib/c11-plan.ts`). Superseded by Track E & v2. **Pruned.** |
| `origin/c15-foraging` | `c8a6ac74` | 2026-10-05 | `+8 / -2104` | Oct 5 pre-migration WIP snapshot of C15 foraging. Superseded by S39 (`M6-W50`). **Pruned.** |
| `origin/c17-fusion` | `b8636ea6` | 2026-10-01 | `+4 / -2104` | Legacy C17 provisional fit (`fruitWaterRelief`, `joinLoneW`). Superseded by Track E water/cohesion ledgers. **Pruned.** |
| `origin/gfx-next` | `1746a1f1` | 2026-10-05 | `+1 / -2104` | Partial paused graphics note (`docs/graphics-next-level.md`). Superseded by W14 merges. **Pruned.** |
| `origin/jev-free-arms` | `6c3077c6` | 2026-10-01 | `+11 / -2249` | Oct 1 Jev decisive-test harness (`scripts/jev-test.ts`). Legacy static test superseded by v2 Endor scaling ladder. **Pruned.** |
| `origin/main-wip-2026-10-05` | `d8b60472` | 2026-10-05 | `+1 / -2104` | Oct 5 uncommitted-work snapshot before computer move. Superseded by 2,104 later commits on `main`. **Pruned.** |
| `origin/worktree-agent-a954b443db4b6f22a` | `d019042e` | 2026-10-01 | `+7 / -2104` | Stale agent worktree from Oct 1 hunting/determinism hash check. Superseded by `main`. **Pruned.** |
| `origin/worktree-agent-ad2ed4f57e19b309a` | `7ac379a4` | 2026-10-05 | `+1 / -2110` | Stale agent worktree WIP snapshot of early `e1` energy ledger. Superseded by `main`. **Pruned.** |

## Merged Remote Branches Pruned

- **119 merged stage/agent branches** (`c8-*..c17-*`, `e0b-*..e5g-*`, `eA-*..eR-*`, `guide-s5..s39`, `r0-framing`, `cosmetic2`, `feat-realtime`, `fix-shape`, `lean-proof`, `rename-chimpbench`, `seeds-replace`, `site-about`, `track-e`, `ui-minimap`, `ui-redesign`, and 8 merged `worktree-agent-*` branches) were verified as strict ancestors of `legacy-v1` (`ee239e7d`) and deleted from `origin`.
- **`origin/site`** (`ff6b548b`, 2026-10-05, merged ancestor of `main`) was **kept** on `origin` as a precaution in case Cloudflare Pages (`chimpbench.pages.dev`) tracks `site` instead of `main`. Delete manually once Cloudflare Pages is confirmed pointed at `main`.

## Worktrees

- Verified `git worktree list` contains only the primary checkout `/Users/juanbermudez/Desktop/chimpbench` (no stray worktrees or `.claude/worktrees/` entries).
