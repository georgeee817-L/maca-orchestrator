import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { executeIntegrateProject } from '../../src/cli.mjs';
import { executeParallelBatch } from '../../src/parallel-scheduler.mjs';
import { loadTestRuntime } from '../../src/runtime-detect.mjs';
import { runGit } from '../../src/workspace-manager.mjs';

function writeShowcaseMockWorker(dir) {
  const mockPath = path.join(dir, 'showcase-mock-worker.mjs');
  const script = `
import fs from 'node:fs';
import path from 'node:path';

let prompt = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (c) => { prompt += c; });
process.stdin.on('end', () => {
  const traceFile = process.env.SHOWCASE_TRACE_FILE;
  const delayMs = Number(process.env.SHOWCASE_WORK_MS || 450);
  const tag = prompt.trim();
  const startTs = Date.now();
  if (traceFile) {
    fs.appendFileSync(traceFile, JSON.stringify({ tag, event: 'start', ts: startTs }) + '\\n', 'utf8');
  }
  setTimeout(() => {
    console.log(JSON.stringify({ type: 'thread.started', thread_id: 'thr-' + tag.toLowerCase().replace(/[^a-z0-9]/g, '').slice(0, 12) }));
    console.log(JSON.stringify({ type: 'turn.started' }));

    if (tag === 'MODULE_INVENTORY') {
      fs.writeFileSync(
        path.join(process.cwd(), 'src', 'inventory.mjs'),
        'export function reserveStock(sku, qty) {\\n  if (qty <= 0) throw new Error("qty must be positive");\\n  return { sku, reserved: qty, ok: true };\\n}\\n',
        'utf8'
      );
    } else if (tag === 'MODULE_BILLING') {
      fs.writeFileSync(
        path.join(process.cwd(), 'src', 'billing.mjs'),
        'export function chargeOrder(unitCents, qty) {\\n  return { totalCents: unitCents * qty, currency: "USD" };\\n}\\n',
        'utf8'
      );
    } else if (tag === 'MODULE_NOTIFICATIONS') {
      fs.writeFileSync(
        path.join(process.cwd(), 'src', 'notifications.mjs'),
        'export function buildReceipt(sku, qty, totalCents) {\\n  return sku + " x" + qty + " = $" + (totalCents / 100).toFixed(2);\\n}\\n',
        'utf8'
      );
    }

    if (traceFile) {
      fs.appendFileSync(traceFile, JSON.stringify({ tag, event: 'end', ts: Date.now() }) + '\\n', 'utf8');
    }
    console.log(JSON.stringify({ type: 'item.completed', item: { id: '1', type: 'agent_message', text: 'SHOWCASE_OK:' + tag } }));
    console.log(JSON.stringify({ type: 'turn.completed', usage: { input_tokens: 180, cached_input_tokens: 90, output_tokens: 60 } }));
    process.exitCode = 0;
  }, delayMs);
});
`;
  fs.writeFileSync(mockPath, script, 'utf8');
  return mockPath;
}

function initShowcaseRepo(repoDir, gitExe) {
  fs.mkdirSync(path.join(repoDir, 'src'), { recursive: true });
  fs.mkdirSync(path.join(repoDir, 'tests'), { recursive: true });

  fs.writeFileSync(path.join(repoDir, 'src', 'inventory.mjs'), 'export function reserveStock() { return { ok: false }; }\n', 'utf8');
  fs.writeFileSync(path.join(repoDir, 'src', 'billing.mjs'), 'export function chargeOrder() { return { totalCents: 0 }; }\n', 'utf8');
  fs.writeFileSync(path.join(repoDir, 'src', 'notifications.mjs'), 'export function buildReceipt() { return ""; }\n', 'utf8');

  fs.writeFileSync(
    path.join(repoDir, 'tests', 'inventory.test.mjs'),
    'import assert from "node:assert/strict";\nimport { reserveStock } from "../src/inventory.mjs";\nassert.deepEqual(reserveStock("SKU-1", 3), { sku: "SKU-1", reserved: 3, ok: true });\n',
    'utf8'
  );
  fs.writeFileSync(
    path.join(repoDir, 'tests', 'billing.test.mjs'),
    'import assert from "node:assert/strict";\nimport { chargeOrder } from "../src/billing.mjs";\nassert.deepEqual(chargeOrder(500, 3), { totalCents: 1500, currency: "USD" });\n',
    'utf8'
  );
  fs.writeFileSync(
    path.join(repoDir, 'tests', 'notifications.test.mjs'),
    'import assert from "node:assert/strict";\nimport { buildReceipt } from "../src/notifications.mjs";\nassert.equal(buildReceipt("SKU-1", 3, 1500), "SKU-1 x3 = $15.00");\n',
    'utf8'
  );
  fs.writeFileSync(
    path.join(repoDir, 'tests', 'integration.test.mjs'),
    `import assert from 'node:assert/strict';
import { reserveStock } from '../src/inventory.mjs';
import { chargeOrder } from '../src/billing.mjs';
import { buildReceipt } from '../src/notifications.mjs';

const stock = reserveStock('MACA-PRO', 2);
assert.equal(stock.ok, true);
const bill = chargeOrder(1250, stock.reserved);
const receipt = buildReceipt(stock.sku, stock.reserved, bill.totalCents);
assert.equal(receipt, 'MACA-PRO x2 = $25.00');
`,
    'utf8'
  );

  assert.equal(runGit(gitExe, repoDir, ['init', '-q']).status, 0);
  assert.equal(runGit(gitExe, repoDir, ['config', 'user.name', 'MACA Showcase']).status, 0);
  assert.equal(runGit(gitExe, repoDir, ['config', 'user.email', 'showcase@local']).status, 0);
  assert.equal(runGit(gitExe, repoDir, ['add', '-A']).status, 0);
  assert.equal(runGit(gitExe, repoDir, ['commit', '-q', '-m', 'initial 3-module scaffold']).status, 0);
  return runGit(gitExe, repoDir, ['rev-parse', 'HEAD']).stdout.trim();
}

function makeOrders(prefix, projectId, head, nodeExe, includeReview = false) {
  const list = [
    {
      task_id: `${prefix}-INV`,
      project_id: projectId,
      mode: 'implement',
      profile: 'light',
      base_commit: head,
      prompt: 'MODULE_INVENTORY',
      allowed_changes: { modify: ['src/inventory.mjs'], create: [], delete: [] },
      verify_commands: [{ name: 'inventory', argv: [nodeExe, 'tests/inventory.test.mjs'] }],
    },
    {
      task_id: `${prefix}-BILL`,
      project_id: projectId,
      mode: 'implement',
      profile: 'light',
      base_commit: head,
      prompt: 'MODULE_BILLING',
      allowed_changes: { modify: ['src/billing.mjs'], create: [], delete: [] },
      verify_commands: [{ name: 'billing', argv: [nodeExe, 'tests/billing.test.mjs'] }],
    },
    {
      task_id: `${prefix}-NOTIF`,
      project_id: projectId,
      mode: 'implement',
      profile: 'light',
      base_commit: head,
      prompt: 'MODULE_NOTIFICATIONS',
      allowed_changes: { modify: ['src/notifications.mjs'], create: [], delete: [] },
      verify_commands: [{ name: 'notifications', argv: [nodeExe, 'tests/notifications.test.mjs'] }],
    },
  ];
  if (includeReview) {
    list.push({
      task_id: `${prefix}-REV`,
      project_id: projectId,
      mode: 'review',
      profile: 'light',
      base_commit: head,
      prompt: 'ARCH_REVIEW_READONLY',
    });
  }
  return list;
}

function analyzeTrace(traceFile) {
  if (!fs.existsSync(traceFile)) return { overlapping_pairs: 0, worker_wall_ms: 0, sum_worker_ms: 0 };
  const events = fs
    .readFileSync(traceFile, 'utf8')
    .trim()
    .split(/\r?\n/)
    .filter(Boolean)
    .map((l) => JSON.parse(l));
  const spans = new Map();
  for (const ev of events) {
    const cur = spans.get(ev.tag) || {};
    cur[ev.event] = ev.ts;
    spans.set(ev.tag, cur);
  }
  const list = Array.from(spans.values()).filter((s) => s.start && s.end);
  let pairs = 0;
  let minStart = Infinity;
  let maxEnd = 0;
  let sumMs = 0;
  for (let i = 0; i < list.length; i++) {
    minStart = Math.min(minStart, list[i].start);
    maxEnd = Math.max(maxEnd, list[i].end);
    sumMs += Math.max(0, list[i].end - list[i].start);
    for (let j = i + 1; j < list.length; j++) {
      if (list[i].start < list[j].end && list[j].start < list[i].end) {
        pairs += 1;
      }
    }
  }
  return {
    overlapping_pairs: pairs,
    worker_wall_ms: list.length ? Math.max(1, maxEnd - minStart) : 0,
    sum_worker_ms: sumMs,
  };
}

export async function runParallelShowcase({ runtime = null, workMs = 1200 } = {}) {
  const realRuntime = runtime || loadTestRuntime();
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'maca-parallel-showcase-'));
  const serialRepo = path.join(tmp, 'repo-serial');
  const parallelRepo = path.join(tmp, 'repo-parallel');
  const stateDir = path.join(tmp, 'state');
  const traceFile = path.join(tmp, 'parallel-trace.jsonl');
  const intSpec = path.join(tmp, 'integration.json');
  fs.mkdirSync(stateDir, { recursive: true });

  try {
    const serialHead = initShowcaseRepo(serialRepo, realRuntime.git_exe);
    const parallelHead = initShowcaseRepo(parallelRepo, realRuntime.git_exe);
    const mockWorker = writeShowcaseMockWorker(tmp);

    fs.writeFileSync(
      intSpec,
      JSON.stringify({
        integration_cases: [
          { name: 'cross_module_e2e', argv: [realRuntime.node_exe, 'tests/integration.test.mjs'], timeout_sec: 30 },
        ],
      }),
      'utf8'
    );

    const projectsConfig = {
      projects: [
        {
          project_id: 'showcase-serial',
          root_path: serialRepo,
          allowed_modes: ['review', 'implement', 'integrate'],
          sandbox_mode: 'workspace-write',
          allowed_command_bins: [realRuntime.node_exe],
          allowed_prompt_roots: [tmp],
        },
        {
          project_id: 'showcase-parallel',
          root_path: parallelRepo,
          allowed_modes: ['review', 'implement', 'integrate'],
          sandbox_mode: 'workspace-write',
          allowed_command_bins: [realRuntime.node_exe],
          allowed_prompt_roots: [tmp],
        },
      ],
    };

    const makeRuntime = (extraEnv = {}) => ({
      ...realRuntime,
      codex_exe: realRuntime.node_exe,
      codex_prefix_args: [mockWorker],
      state_dir: stateDir,
      codex_env_extra: { SHOWCASE_WORK_MS: String(workMs), ...extraEnv },
    });

    // Phase 1: Conflict gate rejects overlapping case-insensitive scopes before spawning any worker
    const conflictT0 = Date.now();
    const conflictRes = await executeParallelBatch(
      {
        batch_id: 'SHOWCASE-CONFLICT',
        max_concurrency: 2,
        orders: [
          {
            task_id: 'CONF-1',
            project_id: 'showcase-parallel',
            mode: 'implement',
            base_commit: parallelHead,
            prompt: 'MODULE_BILLING',
            allowed_changes: { modify: ['src/billing.mjs'], create: [], delete: [] },
          },
          {
            task_id: 'CONF-2',
            project_id: 'showcase-parallel',
            mode: 'implement',
            base_commit: parallelHead,
            prompt: 'MODULE_BILLING',
            allowed_changes: { modify: ['src/Billing.mjs'], create: [], delete: [] },
          },
        ],
      },
      { runtime: makeRuntime(), projectsConfig }
    );
    const conflictDurationMs = Date.now() - conflictT0;
    assert.equal(conflictRes.ok, false);
    assert.equal(conflictRes.conflict_detected, true);

    // Phase 2: Serial baseline (max_concurrency = 1)
    const serialRes = await executeParallelBatch(
      {
        batch_id: 'SHOWCASE-SERIAL',
        max_concurrency: 1,
        auto_apply: true,
        orders: makeOrders('SER', 'showcase-serial', serialHead, realRuntime.node_exe, false),
      },
      { runtime: makeRuntime(), projectsConfig }
    );
    assert.equal(serialRes.ok, true);
    assert.equal(serialRes.summary.applied, 3);
    const serialInt = await executeIntegrateProject('showcase-serial', intSpec, {
      runtime: makeRuntime(),
      projectsConfig,
    });
    assert.equal(serialInt.confirm.confirmed, true);

    // Phase 3: Parallel batch (max_concurrency = 4: 3 disjoint implement worktrees + 1 concurrent review)
    const parallelRes = await executeParallelBatch(
      {
        batch_id: 'SHOWCASE-PARALLEL',
        max_concurrency: 4,
        auto_apply: true,
        orders: makeOrders('PAR', 'showcase-parallel', parallelHead, realRuntime.node_exe, true),
      },
      { runtime: makeRuntime({ SHOWCASE_TRACE_FILE: traceFile }), projectsConfig }
    );
    assert.equal(parallelRes.ok, true);
    assert.equal(parallelRes.summary.passed, 4);
    assert.equal(parallelRes.summary.applied, 3);
    const parallelInt = await executeIntegrateProject('showcase-parallel', intSpec, {
      runtime: makeRuntime(),
      projectsConfig,
    });
    assert.equal(parallelInt.confirm.confirmed, true);

    const traceStats = analyzeTrace(traceFile);
    assert.ok(
      traceStats.overlapping_pairs >= 1,
      `Expected concurrent overlap pairs >= 1, got ${traceStats.overlapping_pairs}`
    );

    const speedup = Number((serialRes.duration_ms / Math.max(1, parallelRes.duration_ms)).toFixed(2));
    const workerSpeedup = Number((traceStats.sum_worker_ms / Math.max(1, traceStats.worker_wall_ms)).toFixed(2));
    return {
      ok: true,
      environment: {
        platform: process.platform,
        arch: process.arch,
        node: process.version,
        simulated_worker_ms: workMs,
      },
      conflict_gate: {
        blocked: conflictRes.conflict_detected,
        duration_ms: conflictDurationMs,
        reason: conflictRes.conflicts?.[0]?.reason || null,
      },
      serial: {
        tasks: serialRes.summary.total,
        applied: serialRes.summary.applied,
        duration_ms: serialRes.duration_ms,
        integration_confirmed: serialInt.confirm.confirmed,
      },
      parallel: {
        tasks: parallelRes.summary.total,
        applied: parallelRes.summary.applied,
        max_concurrency: parallelRes.max_concurrency,
        overlapping_pairs: traceStats.overlapping_pairs,
        worker_wall_ms: traceStats.worker_wall_ms,
        sum_worker_ms: traceStats.sum_worker_ms,
        worker_speedup_x: workerSpeedup,
        duration_ms: parallelRes.duration_ms,
        integration_confirmed: parallelInt.confirm.confirmed,
      },
      end_to_end_speedup_x: speedup,
    };
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));
if (isMain) {
  const workIdx = process.argv.indexOf('--work-ms');
  const workMs = workIdx >= 0 && process.argv[workIdx + 1] ? Number(process.argv[workIdx + 1]) : 1200;
  runParallelShowcase({ workMs })
    .then((report) => {
      process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
    })
    .catch((err) => {
      process.stderr.write(`${err?.stack || err}\n`);
      process.exitCode = 1;
    });
}
