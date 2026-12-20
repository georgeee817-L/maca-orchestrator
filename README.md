# MACA — AI 编程模型随心配 · 多智能体协同与安全交付门禁（v2.9）
[![Indexed on TensorBlock MCP Index](https://mcp-index.tensorblock.co/v1/servers/github-georgeee817-l-maca-orchestrator-900d1580/badge.svg)](https://www.tensorblock.co/mcp/servers/github-georgeee817-l-maca-orchestrator-900d1580)


[![CI](https://github.com/georgeee817-L/maca-orchestrator/actions/workflows/ci.yml/badge.svg)](https://github.com/georgeee817-L/maca-orchestrator/actions/workflows/ci.yml)
[![npm version](https://img.shields.io/npm/v/maca-orchestrator.svg)](https://www.npmjs.com/package/maca-orchestrator)
[![Glama MCP Server](https://glama.ai/mcp/servers/georgeee817-L/maca-orchestrator/badges/score.svg)](https://glama.ai/mcp/servers/georgeee817-L/maca-orchestrator)

**简体中文** | [English](README.en.md)

> **一句话说人话：AI 编程模型随心配，还自带“验收门禁”。**
> 想让 **GPT-6.3-Astra** 当审稿人、**DeepSeek / Claude / Sol** 同时并行写不同模块、本地 **Ollama / Qwen / GLM** 跑日常任务？随你混搭。每个 AI 都在独立隔离副本（`git worktree`）里干活，**不信口头自夸，真跑完测试、核对过改动清单才允许落盘到你的主仓库。**

MACA（Multi-Agent Cooperative Architects）是一个零第三方依赖的 Node.js 工具，可挂载到任意支持 MCP 的主控端（Codex / GPT、Claude Code、Cursor、Google Antigravity），安全调度 **7 种原生审查与编码后端**（`codex-cli`、`claude-code`、`gemini-cli`、`opencode-cli`、DeepSeek Harness `dsh-cli`，以及覆盖 DeepSeek / Qwen / GLM / Ollama 的 `openai-compat`），并输出可离线防篡改校验的 **PR 交付验收单（`maca receipt`）**。

<p align="center">
  <img src="docs/assets/maca-demo.svg" alt="MACA v2.8 动态演示 — 写前冲突拦截、4 并发隔离 Worktree、独立交付门禁与 PR 验收单" width="100%" />
</p>

<p align="center">
  <img src="docs/assets/ui-overview.png" alt="MACA 本地双语面板 — 三角色模型随心配总览" width="49%" />
  <img src="docs/assets/ui-parallel.png" alt="MACA 本地双语面板 — 多智能体并行批次与工作区明细" width="49%" />
</p>

---

## 核心工作流与安全边界

```text
主控端（Codex / Claude Code / Cursor / Antigravity）
   │  通过 stdio MCP（src/mcp-adapter.mjs）或 CLI（maca）下发工单
   ▼
编排与交付门禁（src/*.mjs）
   ├─ M1 注册表与路径防护      ：仓库白名单、Git 顶层校验、软链 / NTFS 联接点与 ADS 拦截
   ├─ M2 工作区与并发锁        ：run_token 原子锁、禁用 Git Hook、独立 detached worktree
   ├─ M3 多后端运行器          ：直接拉起二进制（shell: false）、UTF-8 stdin、跨平台进程树终止
   ├─ M4 独立验收与事务落盘    ：文件系统基线审计、受测快照绑定、独占创建与失败自动回滚
   ├─ M5 跨模块集成门禁        ：全树内容摘要校验 + 真实跨模块集成测试
   └─ P2 并行 Worktree 调度    ：写前作用域冲突检测、多并发隔离工作区与全通过落盘门禁
```

### 为什么调用 Codex CLI 时强制传 `--ignore-user-config --ignore-rules`？
如果本机同时装了 Codex 桌面端，直接跑 `codex` 会默认继承桌面端的 MCP 服务和记忆存储，绕开 CLI 沙箱。加上 `--ignore-user-config --ignore-rules`（Windows 下配合 `-c windows.sandbox="elevated"`）后，ChatGPT Plus 登录态照常保留，每次子任务执行彼此干净隔离。

---

## 运行环境

1. **系统**：Windows、macOS、Linux（GitHub Actions 三平台持续验证）。
2. **Node.js**：`>= 20`（已在 Node 20 / 22 / 26 通过验证，零第三方 npm 依赖）。
3. **Git**：Windows 可用 MinGit 或 Git for Windows；macOS / Linux 用系统自带 `git`。
4. **审查 / 执行后端（按需任选）**：OpenAI Codex CLI（`npm install -g @openai/codex` 并 `codex login`）、Claude Code（`claude`）、DeepSeek Harness（`dsh`），或任意 OpenAI 兼容接口（DeepSeek / Qwen / GLM / Ollama）。

---

## 快速开始

### 方式一：通过 `npm` / `npx` 直接运行（免克隆）

```bash
# 全局安装（也可以不安装，直接用 `npx maca-orchestrator <子命令>`）
npm install -g maca-orchestrator

# 零额度试跑跨模块契约冲突拦截演示（无需先登录 Codex）
maca demo

# 1. 在你的 Git 仓库里一键初始化（自动探测本机 CLI 后端 + 自动注册当前仓库到白名单）
maca init
#    或分步执行：maca setup / maca register my-app /path/to/my-app
#    为指定主控端生成接入配置：maca host codex|claude|cursor|antigravity

# 3. 检查环境并打开本地中英双语面板
maca doctor
maca ui
```

> 通过 `npm` 或 `npx` 运行时，配置、密钥与任务状态默认存放在 `~/.maca/`（可用环境变量 `MACA_HOME` 指定其他目录），不会写入包安装目录。

### 方式二：源码克隆运行

```bash
git clone https://github.com/georgeee817-L/maca-orchestrator.git
cd maca-orchestrator

# 全新克隆即可直接跑通全部测试与零额度演示（无需预先准备 config/runtime.json）
npm test
npm run demo:contract

# 初始化本机配置、注册仓库并启动本地面板
node scripts/setup.mjs
node scripts/setup.mjs register my-app /path/to/my-app --modes review,implement,integrate --shared-dep node_modules
node scripts/setup.mjs doctor
npm run ui
```

> 本机配置文件与运行数据（`config/runtime.json`、`config/projects.json`、`config/secrets.env`、`state/`、`scratch/`）均在 `.gitignore` 中，不会被误提交。模板文件见 `config/runtime.example.json` 和 `config/projects.example.json`。

---

## 主要能力

- **三角色解耦与多后端混跑**：支持在本地面板（`maca ui`）或配置中分别指定主控端、审查后端与执行后端。例如用 GPT / Codex 做架构评审，把隔离 worktree 编码交给 DeepSeek Harness（`dsh-cli` / `deepseek-harness`）、Claude Code（`claude-code`）或 Qwen / GLM / Ollama（`openai-compat`）。
- **多智能体并行 Worktree 调度（v2.3）**：通过 `maca parallel <batch.json>` 或 MCP 工具 `maca_parallel_run` 同时跑最多 6 个隔离 worktree（默认 3 并发）。运行前会先做大小写不敏感的路径重叠与父子前缀检测，存在写冲突时直接拦截；开启 `--auto-apply` 后仅在所有 `implement` 任务全部通过验收时才顺序落盘。
- **自动模型探测与无损同步（v2.7 新增 `maca models sync`）**：支持一键探测 Codex CLI、DeepSeek（内置支持 `deepseek-v4.1-flash-1214` / `deepseek-flash`）、Qwen、GLM、本地 Ollama 与 Claude 的线上最新模型列表，走 HTTPS/SSRF 防护与密钥脱敏，默认 `--dry-run` 预览、传入 `--apply`（或在面板点 **「🔄 同步最新模型」** / 调用 MCP `maca_sync_models`）即可增量并集写入 `allowed_models` 与家族别名，绝不覆盖手动自定义项。
- **评审层与执行层分级路由（已全局接入 `gpt-6.3-astra`）**：
  - 评审层（`maca_review` / `codex_review`）：`light` 与 `standard` 默认走 **`gpt-6.3-astra`**（`medium`），重度审查（`deep`）走 **`gpt-6.3-astra`**（`high`）。
  - 执行层（`maca_implement` / `codex_implement`）：`light` 走 `gpt-6.2-sol`（`high`），`standard` 走 `gpt-6.2-sol`（`xhigh`，500k 上下文主力），`deep` 升级为 **`gpt-6.3-astra`**（`medium`）。
  - 模型别名：`astra` / `astra-6.3` 指向 `gpt-6.3-astra`，同时保留 `astra-6.2` 指向 `gpt-6.2-astra` 便于按需固定旧版。24 小时重度 `deep` 次数默认上限为 4 次（跨项目原子占槽）；`astra/xhigh`、任意模型 `max` 及超限调用需要人工通过本地 CLI `--approve-elevated` 放行；策略层硬禁用 `ultra`。
- **额度熔断、窗口校准与用量预估**：遇到 `429 / rate_limited` 自动进入冷却熔断且不扣代码重试次数；`maca estimate` / `codex_estimate_usage` 可基于历史工单和账户窗口采样（自动剥离账号标识）估算单工单或多里程碑消耗。API Key 回退默认关闭（`auth.allow_api_key_fallback: false`），避免产生意外账单。
- **紧凑摘要与按次日志留档**：传入 `--compact` 或 `compact: true` 时在本地确定性裁剪返回结果（实测平均减少约 75% UTF-8 传输体积），自动脱敏 `Bearer` / `sk-` 凭证；每次尝试独立保存在 `state/tasks/<task_id>.attempts/`，随时可按 `attempt_id` 回查。
- **本地双语面板与只写密钥库（v2.4 新增并行批次可视化）**：`maca ui` 启动仅监听 `127.0.0.1` 的零依赖状态面板，提供三角色配方切换、**并行批次进度与单任务明细查看**、**隔离 Worktree 预览与一键安全清理**、一键复制给 AI 自动完成主控端接入的提示词，以及只写不回显的本地 API Key 录入（写入 `config/secrets.env`）。

---

## 常用命令

```bash
# 单工单与并行批次
maca run orders/my-task.order.json
maca parallel orders/my-batch.json --concurrency 3 --auto-apply
maca verify <task_id>
maca apply <task_id>
maca integrate <project_id> orders/integration.json

# 状态、验收单、取消、清理与健康检查
maca status <task_id> [--compact] [--attempt <id>]
maca receipt <task_id|batch_id> [--batch] [--collapsible] [--json] [--out receipt.json]
maca receipt --verify receipt.json
maca cancel <task_id>
maca models
maca models sync [--apply] [--upgrade-profiles]
maca quota [--live-account | --reset]
maca estimate orders/my-task.order.json [--live-account]
maca doctor
maca cleanup [--project <id>] [--include-failed] [--dry-run]

# 本地面板、宿主配置与零额度演示
maca ui
maca host codex          # 可选：codex | claude | cursor | antigravity
maca demo                # 跨模块契约冲突拦截演示
maca showcase            # 串行 vs 并行 Worktree 基准对比演示
```

---

## 实测对比：串行 vs 并行 Worktree（零额度可复现）

任意机器无需登录模型，运行 `maca showcase`（或 `npm run demo:parallel`）即可在临时 3 模块仓库（`inventory` / `billing` / `notifications`）中复现以下 3 阶段对比（以下为 Windows x64 / Node `v26.8.1`、单任务模拟模型耗时 `1200ms` 实测结果）：

| 阶段 | 任务构成 | 结果 | 实测耗时 | 说明 |
| :--- | :--- | :--- | :--- | :--- |
| **写前冲突拦截** | 2 个写 `src/billing.mjs` vs `src/Billing.mjs` 的并发工单 | ✅ 拦截 | `2 ms` | 加锁与拉起 Worker 前直接拒绝大小写重叠路径 |
| **串行基线（`concurrency=1`）** | 3 个独立实现工单 + M4 验收 + 自动落盘 + M5 集成 | ✅ 通过 | `25.8 s` | 含 Windows `git worktree` 创建与独立快照单测开销 |
| **并行批次（`concurrency=4`）** | 3 个独立实现 + 1 个并发只读评审 + 原子落盘 + M5 集成 | ✅ 通过 | `21.9 s` | 4 个 Worker 两两全部重叠（`6/6` 对），Worker 并发窗口 `1,321 ms` 跑完 `4,843 ms` 工作量（**`3.67x` 并发加速比**；真实 30–60s 模型调用下端到端收益更接近该值） |

---

## 目录结构

- `bin/maca.mjs` — 统一 CLI 入口（支持 `maca` 与 `maca-orchestrator`）
- `src/` — 核心运行器、安全防护、多后端适配器（`adapters/`）、并行调度器（`parallel-scheduler.mjs`）、本地面板（`ui-server.mjs`）、CLI 与 MCP 服务端
- `scripts/` — 自动安装与宿主配置生成（`setup.mjs`）、跨版本测试入口（`run-tests.mjs`）、指标统计与对照实验脚本
- `plugin/` — Antigravity 可移植插件源码（`plugin.json`、`mcp_config.template.json`、`SKILL.md`）
- `examples/` — 零额度跨模块契约冲突演示（`contract-mismatch-demo/`）与串行/并行基准演示（`parallel-worktree-showcase/`）
- `tests/` — 自动化单元、集成、安全边界、并行调度与打包解包测试（共 75 项，`npm test`）

## 在线查看与 MCP 目录（Glama）

你也可以在 [Glama MCP Server 目录](https://glama.ai/mcp/servers/georgeee817-L/maca-orchestrator) 中提前查看 MACA 的收录信息：
- 浏览全部 MCP 工具定义与评分报告（Quality Score）
- 在本地安装前，直接通过 [MCP Inspector](https://glama.ai/mcp/inspector) 在线了解和调试工具接口

## 开源协议

[MIT](LICENSE)
