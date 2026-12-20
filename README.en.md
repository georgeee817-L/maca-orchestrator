# MACA — Mix & Match Any Coding AIs with a Built-In Delivery Gate (`maca-orchestrator` v2.9)
[![Indexed on TensorBlock MCP Index](https://mcp-index.tensorblock.co/v1/servers/github-georgeee817-l-maca-orchestrator-900d1580/badge.svg)](https://www.tensorblock.co/mcp/servers/github-georgeee817-l-maca-orchestrator-900d1580)


[![CI](https://github.com/georgeee817-L/maca-orchestrator/actions/workflows/ci.yml/badge.svg)](https://github.com/georgeee817-L/maca-orchestrator/actions/workflows/ci.yml)
[![npm version](https://img.shields.io/npm/v/maca-orchestrator.svg)](https://www.npmjs.com/package/maca-orchestrator)
[![Glama MCP Server](https://glama.ai/mcp/servers/georgeee817-L/maca-orchestrator/badges/score.svg)](https://glama.ai/mcp/servers/georgeee817-L/maca-orchestrator)

[简体中文](README.md) | **English**

> **In plain English: Mix & match any coding AIs — with a real verification gate built in.**
> Let **GPT-6.3-Astra** review architecture while **DeepSeek, Claude, Sol, Qwen, or Ollama** code separate modules in parallel. Every AI works inside an isolated `git worktree`, and nothing touches your main repo until automated audits and tests actually pass.

Zero-dependency Node.js **Multi-Agent Delivery Gate**, independent verifier, and MCP orchestrator that lets **any MCP controller host** (Codex / GPT, Claude Code, Cursor, Google Antigravity) safely coordinate **7 native review & execution backends** (`codex-cli`, `claude-code`, `gemini-cli`, `opencode-cli`, DeepSeek Harness `dsh-cli`, and `openai-compat` for DeepSeek/Qwen/GLM/Ollama) — with offline-verifiable **PR Verification Receipts** (`maca receipt`).

<p align="center">
  <img src="docs/assets/maca-demo.svg" alt="MACA v2.8 Animated Demo — Preflight Conflict Gate, 4x Parallel Worktrees, Independent Delivery Gate &amp; PR Verification Receipt" width="100%" />
</p>

<p align="center">
  <img src="docs/assets/ui-overview.png" alt="MACA Local Dashboard — Three-Role Model Pairing Overview" width="49%" />
  <img src="docs/assets/ui-parallel.png" alt="MACA Local Dashboard — Parallel Worktree Batches & Workspaces" width="49%" />
</p>

Every coding delegation runs inside an isolated `git worktree` (including multi-agent parallel batches via `maca parallel` / `maca_parallel_run`), followed by an independent filesystem-vs-baseline audit, snapshot verification, transactional allowlist patching, and a real cross-module integration gate.

---

## Architecture

```text
MCP Controller Host (Codex / Claude Code / Cursor / Antigravity)
   │  uses Skill / Rules + thin stdio MCP (`src/mcp-adapter.mjs`, timeoutSeconds: 960)
   ▼
Core Runner & Guards (`src/*.mjs`)
   ├─ M1 Registry & Path Guard      : project whitelist, git toplevel check, symlink/junction & ADS guard
   ├─ M2 Workspace Manager          : atomic run_token locks, disabled git hooks, detached worktree
   ├─ M3 Multi-Adapter Runner       : direct binary spawn, UTF-8 stdin, `--ignore-user-config`, process-tree kill
   ├─ M4 Verifier & Patch Applier   : filesystem-vs-baseline audit, snapshot test run, wx create + rollback
   ├─ M5 Integration Gate           : full-tree content digest + real cross-module smoke/integration tests
   └─ P2 Parallel Scheduler         : preflight scope conflict gate, concurrent worktrees, all-or-nothing apply
```

### Why `--ignore-user-config --ignore-rules`?
When Codex CLI runs on a machine that also has the Codex Desktop App installed, default invocations inherit desktop MCP servers and memory stores outside the CLI sandbox. Passing `--ignore-user-config --ignore-rules` (with `-c windows.sandbox="elevated"` on Windows) keeps your ChatGPT Plus OAuth login while isolating each worker run cleanly.

---

## Prerequisites

1. **OS**: **Windows**, **macOS**, or **Linux** (continuously verified on all 3 platforms via GitHub Actions).
2. **Node.js** `>= 20` (tested on Node 20, 22, and 26; zero third-party npm dependencies).
3. **Git** (on Windows, portable **MinGit** or **Git for Windows**; on macOS/Linux, system `git`).
4. **Worker CLI / API** (pick any combination): OpenAI Codex CLI (`npm install -g @openai/codex` + `codex login`), Claude Code (`claude`), DeepSeek Harness (`dsh`), or any OpenAI-compatible API (DeepSeek / Qwen / GLM / Ollama).

---

## Quick Start (Zero-Clone via `npx` / Global Install, or Git Clone)

### Option A: Zero-Clone CLI (`npm` / `npx`)

```bash
# Install globally (or run directly via `npx maca-orchestrator <cmd>`)
npm install -g maca-orchestrator

# Try the zero-quota contract-mismatch verification demo immediately (no Codex login required)
maca demo

# 1. One-command onboarding inside your Git repo (auto-detects installed CLIs & registers current repo)
maca init
#    Or step-by-step: maca setup / maca register my-app /path/to/my-app
#    Generate host MCP config: maca host codex|claude|cursor|antigravity

# 3. Verify environment & launch the local bilingual dashboard
maca doctor
maca ui
```

> When installed via `npm`/`npx`, MACA stores writable config & state cleanly under `~/.maca/` (override with `MACA_HOME=/custom/dir`), keeping the package directory read-only.

### Option B: Local Git Checkout

```bash
git clone https://github.com/georgeee817-L/maca-orchestrator.git
cd maca-orchestrator

# Optional: verify everything works on a fresh clone (no Codex login or config/runtime.json required)
npm test
npm run demo:contract

# 1. Auto-detect node/git/codex, generate local config/*.json, and install the host MCP config
node scripts/setup.mjs
#    Or generate configs for Codex / Claude Code / Cursor:
#    node scripts/setup.mjs host codex|claude|cursor

# 2. Register a Git repository you want MACA to orchestrate
node scripts/setup.mjs register my-app /path/to/my-app --modes review,implement,integrate --shared-dep node_modules

# 3. Verify environment & launch the local bilingual dashboard
node scripts/setup.mjs doctor
npm run ui
```

> **Note**: Local machine files (`config/runtime.json`, `config/projects.json`, `config/secrets.env`, `state/`, `scratch/`) are gitignored so your personal paths and task logs are never committed. Templates live in `config/runtime.example.json` and `config/projects.example.json`.

---

## Key Capabilities

- **Parallel Multi-Agent Worktree Scheduling (v2.3)**: `maca parallel <batch.json>` and MCP `maca_parallel_run` run up to 6 disjoint-scope worktrees concurrently across the same or mixed worker adapters, rejecting overlapping or parent/child `allowed_changes` before spawning any worker, with optional all-or-nothing `--auto-apply`.
- **Three-Role Decoupling & Multi-Adapter Routing**: Bind controller, reviewer, and executor roles independently across `codex-cli`, `claude-code`, `dsh-cli`, `deepseek-harness`, and `openai-compat` (DeepSeek / Qwen / GLM / Ollama).
- **Auto Model Discovery & Non-Destructive Sync (`maca models sync` / `maca_sync_models` v2.7)**: Probes Codex CLI, DeepSeek (built-in `deepseek-v4.1-flash-1214` / `deepseek-flash` support), Qwen, GLM, Ollama, and Claude `/models` endpoints with HTTPS/SSRF guards and credential redaction, union-merging newly released models and family aliases into `config/runtime.json` via CLI, MCP, or one-click UI sync without overwriting custom entries.
- **Dynamic Codex Model Catalog, Routing Tiers & Quota Circuit Breaker (`gpt-6.3-astra` Ready)**: Separated review (`gpt-6.3-astra/medium` or `high`) vs. execution (`gpt-6.2-sol/high` or `xhigh`, escalating to `gpt-6.3-astra/medium` on `deep`) tiers, aliases (`astra`/`astra-6.3` → `gpt-6.3-astra`, `astra-6.2` → `gpt-6.2-astra`), 24h `deep` atomic cap, L4 `--approve-elevated` gate, hard-blocked `ultra`, automatic `429` cooldown, and opt-in API fallback (disabled by default).
- **Compact Return Summaries & Per-Attempt Log Index**: Deterministic local `--compact` summaries (~75% smaller UTF-8 payloads) with credential redaction and independent per-attempt logs under `state/tasks/<task_id>.attempts/`.
- **Account Window Calibration & Estimation**: `maca estimate` / `codex_estimate_usage` calibrates 5h/7d ChatGPT Plus window deltas (stripping all account identifiers) for single-order and multi-milestone planning.
- **Zero-Dependency Local Bilingual Dashboard (`maca ui` v2.4)**: Loopback-only (`127.0.0.1`) status UI with role presets, **Parallel Batches & Workspaces inspector**, **dry-run & one-click safe worktree cleanup**, one-click AI auto-setup prompts, and a write-only local API key vault (`config/secrets.env`).

---

## CLI Usage

```bash
maca run orders/my-task.order.json
maca parallel orders/my-batch.json --concurrency 3 --auto-apply
maca estimate orders/my-task.order.json [--live-account]
maca verify <task_id>
maca apply <task_id>
maca integrate <project_id> orders/integration.json
maca status <task_id> [--compact] [--attempt <id>]
maca receipt <task_id|batch_id> [--batch] [--collapsible] [--json] [--out receipt.json]
maca receipt --verify receipt.json
maca cancel <task_id>
maca models
maca models sync [--apply] [--upgrade-profiles]
maca quota [--live-account | --reset]
maca doctor
maca cleanup [--project <id>] [--include-failed] [--dry-run]
maca ui
maca host codex|claude|cursor|antigravity
maca demo
maca showcase
```

---

## Reproducible Benchmark: Serial vs. Parallel Worktrees (Zero-Quota)

Run `maca showcase` (or `npm run demo:parallel`) on any machine with zero API keys or Codex login to reproduce this 3-phase comparison across a 3-module repo (`inventory`, `billing`, `notifications`). Measured on Windows x64 / Node `v26.8.1` (`1200ms` simulated worker latency):

| Phase | Workload | Outcome | Measured Time | Notes |
| :--- | :--- | :--- | :--- | :--- |
| **Preflight Conflict Gate** | 2 orders touching `src/billing.mjs` vs `src/Billing.mjs` | ✅ Blocked | `2 ms` | Rejected before locking or spawning any worker |
| **Serial Baseline (`concurrency=1`)** | 3 disjoint implement orders + M4 verify + apply + M5 integration | ✅ Passed | `25.8 s` | Includes local `git worktree` & isolated snapshot verification overhead |
| **Parallel Batch (`concurrency=4`)** | 3 disjoint implement + 1 concurrent review + atomic apply + M5 integration | ✅ Passed | `21.9 s` | All `6/6` worker pairs overlapped (`4,843 ms` worker compute in `1,321 ms` wall-clock = **`3.67x` worker concurrency speedup**; real 30–60s LLM calls approach this end-to-end) |

---

## Repository Layout

- `bin/maca.mjs` — Unified CLI entrypoint (`maca` / `maca-orchestrator`)
- `src/` — Core orchestrator modules, worker adapters (`adapters/`), parallel scheduler (`parallel-scheduler.mjs`), local UI (`ui-server.mjs`), CLI, and MCP server
- `plugin/` — Portable Antigravity Plugin source (`plugin.json`, `mcp_config.template.json`, `SKILL.md`)
- `scripts/` — Setup & host config generator (`setup.mjs`), portable test runner (`run-tests.mjs`), metrics & workflow comparison tools
- `examples/` — Zero-quota contract-mismatch demo (`contract-mismatch-demo/`) & parallel worktree showcase (`parallel-worktree-showcase/`)
- `tests/` — Automated unit, integration, security, parallel scheduling, UI, and tarball smoke tests (75 tests, `npm test`)

## Glama MCP Server Listing

MACA is listed on [Glama MCP Servers](https://glama.ai/mcp/servers/georgeee817-L/maca-orchestrator), where you can try it before installing:
- Browse the server's MCP tools and check its quality score
- Inspect and test the server online using [MCP Inspector](https://glama.ai/mcp/inspector)

## License

[MIT](LICENSE)
