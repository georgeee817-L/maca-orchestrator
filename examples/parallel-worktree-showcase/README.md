# Parallel Worktree Showcase (Zero-Quota Reproducible Benchmark)

Run this self-contained benchmark on any machine (Windows / macOS / Linux, no Codex login or API keys required):

```bash
# Via global install / npx
maca showcase

# Or from a local repo checkout
npm run demo:parallel
```

## What It Demonstrates

1. **Preflight Conflict Gate (`< 5ms`)**: Rejects two `implement` orders touching `src/billing.mjs` vs `src/Billing.mjs` before locking or spawning any worker.
2. **Serial Baseline (`max_concurrency: 1`)**: Runs 3 feature modules (`inventory`, `billing`, `notifications`) sequentially through isolated worktrees, M4 verification, atomic apply, and the M5 Integration Gate.
3. **Parallel Worktree Batch (`max_concurrency: 4`)**: Runs the exact same 3 disjoint feature modules **plus** 1 concurrent read-only architectural review simultaneously in isolated worktrees, proves overlapping execution timestamps, auto-applies all 3 modules atomically, and passes the M5 Integration Gate.
