import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';
import test from 'node:test';
import { executeIntegrateProject } from '../src/cli.mjs';
import { ORCH_ROOT } from '../src/config.mjs';
import {
  detectScopeConflicts,
  executeParallelBatch,
  readBatchRecord,
} from '../src/parallel-scheduler.mjs';
import { readLockHolder, runGit } from '../src/workspace-manager.mjs';
import { loadTestRuntime } from './helpers/test-runtime.mjs';

const realRuntime = loadTestRuntime();

function initParallelRepo(dir) {
  fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
  fs.mkdirSync(path.join(dir, 'tests'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'src', 'modA.mjs'), 'export const a = 0;\n', 'utf8');
  fs.writeFileSync(path.join(dir, 'src', 'modB.mjs'), 'export const b = 0;\n', 'utf8');
  fs.writeFileSync(
    path.join(dir, 'tests', 'modA.test.mjs'),
    'import assert from "node:assert/strict";\nimport { a } from "../src/modA.mjs";\nassert.equal(a, 10);\n',
    'utf8'
  );
  fs.writeFileSync(
    path.join(dir, 'tests', 'modB.test.mjs'),
    'import assert from "node:assert/strict";\nimport { b } from "../src/modB.mjs";\nassert.equal(b, 20);\n',
    'utf8'
  );
  fs.writeFileSync(
    path.join(dir, 'tests', 'integration.test.mjs'),
    'import assert from "node:assert/strict";\nimport { a } from "../src/modA.mjs";\nimport { b } from "../src/modB.mjs";\nassert.equal(a + b, 30);\n',
    'utf8'
  );
  assert.equal(runGit(realRuntime.git_exe, dir, ['init', '-q']).status, 0);
  assert.equal(runGit(realRuntime.git_exe, dir, ['config', 'user.name', 'Test']).status, 0);
  assert.equal(runGit(realRuntime.git_exe, dir, ['config', 'user.email', 'test@local']).status, 0);
  assert.equal(runGit(realRuntime.git_exe, dir, ['add', '-A']).status, 0);
  assert.equal(runGit(realRuntime.git_exe, dir, ['commit', '-q', '-m', 'init']).status, 0);
  return runGit(realRuntime.git_exe, dir, ['rev-parse', 'HEAD']).stdout.trim();
}

function writeParallelMockWorker(dir) {
  const mockPath = path.join(dir, 'mock-parallel-codex.mjs');
  const script = `
import fs from 'node:fs';
import path from 'node:path';

let prompt = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (c) => { prompt += c; });
process.stdin.on('end', () => {
  const traceFile = process.env.PARALLEL_TRACE_FILE;
  const tag = prompt.trim();
  const start = Date.now();
  if (traceFile) {
    fs.appendFileSync(traceFile, JSON.stringify({ tag, event: 'start', ts: start }) + '\\n', 'utf8');
  }
  const delayMs = tag.includes('SLOW') ? 250 : 80;
  setTimeout(() => {
    console.log(JSON.stringify({ type: 'thread.started', thread_id: 'thr-' + tag.replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 12) }));
    console.log(JSON.stringify({ type: 'turn.started' }));

    if (tag.includes('WRITE_A')) {
      fs.writeFileSync(path.join(process.cwd(), 'src', 'modA.mjs'), 'export const a = 10;\\n', 'utf8');
    } else if (tag.includes('WRITE_B_BAD')) {
      fs.writeFileSync(path.join(process.cwd(), 'src', 'modB.mjs'), 'export const b = 999;\\n', 'utf8');
    } else if (tag.includes('WRITE_B')) {
      fs.writeFileSync(path.join(process.cwd(), 'src', 'modB.mjs'), 'export const b = 20;\\n', 'utf8');
    }

    if (traceFile) {
      fs.appendFileSync(traceFile, JSON.stringify({ tag, event: 'end', ts: Date.now() }) + '\\n', 'utf8');
    }
    console.log(JSON.stringify({ type: 'item.completed', item: { id: '1', type: 'agent_message', text: 'DONE:' + tag } }));
    console.log(JSON.stringify({ type: 'turn.completed', usage: { input_tokens: 20, output_tokens: 10 } }));
    process.exitCode = 0;
  }, delayMs);
});
`;
  fs.writeFileSync(mockPath, script, 'utf8');
  return mockPath;
}

test('V23.1: detectScopeConflicts catches duplicate IDs, empty scope, case-insensitive overlap, and parent/child prefix collisions', () => {
  const okDisjoint = detectScopeConflicts([
    { task_id: 'T-A', project_id: 'p1', mode: 'implement', allowed_changes: { modify: ['src/modA.mjs'] } },
    { task_id: 'T-B', project_id: 'p1', mode: 'implement', allowed_changes: { modify: ['src/modB.mjs'] } },
    { task_id: 'T-REV-1', project_id: 'p1', mode: 'review' },
    { task_id: 'T-REV-2', project_id: 'p1', mode: 'review' },
  ]);
  assert.equal(okDisjoint.ok, true);
  assert.deepEqual(okDisjoint.conflicts, []);

  // Duplicate task_id
  const dup = detectScopeConflicts([
    { task_id: 'T-DUP', project_id: 'p1', mode: 'review' },
    { task_id: 'T-DUP', project_id: 'p1', mode: 'review' },
  ]);
  assert.equal(dup.ok, false);
  assert.equal(dup.conflicts[0].kind, 'duplicate_task_id');

  // Empty allowed_changes on implement
  const empty = detectScopeConflicts([
    { task_id: 'T-EMPTY', project_id: 'p1', mode: 'implement', allowed_changes: { modify: [] } },
  ]);
  assert.equal(empty.ok, false);
  assert.equal(empty.conflicts[0].kind, 'empty_scope');

  // Case-insensitive overlap on same project
  const caseOverlap = detectScopeConflicts([
    { task_id: 'T-1', project_id: 'p1', mode: 'implement', allowed_changes: { modify: ['src/ModA.mjs'] } },
    { task_id: 'T-2', project_id: 'p1', mode: 'implement', allowed_changes: { delete: ['src/moda.mjs'] } },
  ]);
  assert.equal(caseOverlap.ok, false);
  assert.equal(caseOverlap.conflicts[0].kind, 'scope_overlap');

  // Parent/child path prefix collision
  const prefixOverlap = detectScopeConflicts([
    { task_id: 'T-1', project_id: 'p1', mode: 'implement', allowed_changes: { create: ['src/foo'] } },
    { task_id: 'T-2', project_id: 'p1', mode: 'implement', allowed_changes: { create: ['src/foo/bar.mjs'] } },
  ]);
  assert.equal(prefixOverlap.ok, false);
  assert.equal(prefixOverlap.conflicts[0].kind, 'scope_overlap');
});

test('V23.2: executeParallelBatch runs disjoint worktrees concurrently, auto-applies atomically, and passes M5 integration', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'maca-v23-par-'));
  const repoDir = path.join(tmp, 'repo');
  const stateDir = path.join(tmp, 'state');
  const traceFile = path.join(tmp, 'trace.jsonl');
  fs.mkdirSync(stateDir, { recursive: true });

  try {
    const head = initParallelRepo(repoDir);
    const mockPath = writeParallelMockWorker(tmp);
    const runtime = {
      ...realRuntime,
      codex_exe: realRuntime.node_exe,
      codex_prefix_args: [mockPath],
      state_dir: stateDir,
      codex_env_extra: { PARALLEL_TRACE_FILE: traceFile },
    };
    const projectsConfig = {
      projects: [
        {
          project_id: 'par-demo',
          root_path: repoDir,
          allowed_modes: ['review', 'implement', 'integrate'],
          sandbox_mode: 'workspace-write',
          allowed_command_bins: [realRuntime.node_exe],
          allowed_prompt_roots: [tmp],
        },
      ],
    };

    const batchRes = await executeParallelBatch(
      {
        batch_id: 'BATCH-V23-OK',
        max_concurrency: 3,
        auto_apply: true,
        orders: [
          {
            task_id: 'WO-PAR-A',
            project_id: 'par-demo',
            mode: 'implement',
            profile: 'light',
            base_commit: head,
            prompt: 'SLOW WRITE_A',
            allowed_changes: { modify: ['src/modA.mjs'], create: [], delete: [] },
            verify_commands: [{ name: 'modA', argv: [realRuntime.node_exe, 'tests/modA.test.mjs'] }],
          },
          {
            task_id: 'WO-PAR-B',
            project_id: 'par-demo',
            mode: 'implement',
            profile: 'light',
            base_commit: head,
            prompt: 'SLOW WRITE_B',
            allowed_changes: { modify: ['src/modB.mjs'], create: [], delete: [] },
            verify_commands: [{ name: 'modB', argv: [realRuntime.node_exe, 'tests/modB.test.mjs'] }],
          },
          {
            task_id: 'WO-PAR-REV',
            project_id: 'par-demo',
            mode: 'review',
            profile: 'light',
            base_commit: head,
            prompt: 'SLOW REVIEW_ONLY',
          },
        ],
      },
      { runtime, projectsConfig }
    );

    assert.equal(batchRes.ok, true, JSON.stringify(batchRes, null, 2));
    assert.equal(batchRes.summary.total, 3);
    assert.equal(batchRes.summary.passed, 3);
    assert.equal(batchRes.summary.applied, 2);
    assert.deepEqual(batchRes.applied_tasks, ['WO-PAR-A', 'WO-PAR-B']);
    assert.equal(readLockHolder(stateDir, 'par-demo'), null, 'Batch lock must be released');

    // Verify batch record persisted cleanly
    const saved = readBatchRecord(stateDir, 'BATCH-V23-OK');
    assert.equal(saved.batch_id, 'BATCH-V23-OK');
    assert.equal(saved.summary.applied, 2);

    // Verify genuine overlapping concurrency from trace timestamps
    const events = fs
      .readFileSync(traceFile, 'utf8')
      .trim()
      .split(/\r?\n/)
      .map((l) => JSON.parse(l));
    const startA = events.find((e) => e.tag === 'SLOW WRITE_A' && e.event === 'start').ts;
    const endA = events.find((e) => e.tag === 'SLOW WRITE_A' && e.event === 'end').ts;
    const startB = events.find((e) => e.tag === 'SLOW WRITE_B' && e.event === 'start').ts;
    const endB = events.find((e) => e.tag === 'SLOW WRITE_B' && e.event === 'end').ts;
    assert.ok(startA < endB && startB < endA, `Expected concurrent overlap between A [${startA},${endA}] and B [${startB},${endB}]`);

    // Verify combined changes pass M5 Integration Gate on projectRoot
    const intSpec = path.join(tmp, 'integration.json');
    fs.writeFileSync(
      intSpec,
      JSON.stringify({
        integration_cases: [{ name: 'sum_ab', argv: [realRuntime.node_exe, 'tests/integration.test.mjs'] }],
      }),
      'utf8'
    );
    const intRes = await executeIntegrateProject('par-demo', intSpec, { runtime, projectsConfig });
    assert.equal(intRes.confirm.confirmed, true);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('V23.3: auto_apply skips all applies when one parallel task fails verification, and fail_fast skips queued tasks', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'maca-v23-fail-'));
  const repoDir = path.join(tmp, 'repo');
  const stateDir = path.join(tmp, 'state');
  fs.mkdirSync(stateDir, { recursive: true });

  try {
    const head = initParallelRepo(repoDir);
    const mockPath = writeParallelMockWorker(tmp);
    const runtime = {
      ...realRuntime,
      codex_exe: realRuntime.node_exe,
      codex_prefix_args: [mockPath],
      state_dir: stateDir,
    };
    const projectsConfig = {
      projects: [
        {
          project_id: 'par-fail',
          root_path: repoDir,
          allowed_modes: ['review', 'implement'],
          sandbox_mode: 'workspace-write',
          allowed_command_bins: [realRuntime.node_exe],
          allowed_prompt_roots: [tmp],
        },
      ],
    };

    const batchRes = await executeParallelBatch(
      {
        batch_id: 'BATCH-V23-ALLORNOTHING',
        max_concurrency: 1,
        auto_apply: true,
        fail_fast: true,
        orders: [
          {
            task_id: 'WO-FAIL-B',
            project_id: 'par-fail',
            mode: 'implement',
            profile: 'light',
            base_commit: head,
            prompt: 'WRITE_B_BAD',
            allowed_changes: { modify: ['src/modB.mjs'], create: [], delete: [] },
            verify_commands: [{ name: 'modB', argv: [realRuntime.node_exe, 'tests/modB.test.mjs'] }],
          },
          {
            task_id: 'WO-SKIP-A',
            project_id: 'par-fail',
            mode: 'implement',
            profile: 'light',
            base_commit: head,
            prompt: 'WRITE_A',
            allowed_changes: { modify: ['src/modA.mjs'], create: [], delete: [] },
            verify_commands: [{ name: 'modA', argv: [realRuntime.node_exe, 'tests/modA.test.mjs'] }],
          },
        ],
      },
      { runtime, projectsConfig }
    );

    assert.equal(batchRes.ok, false);
    assert.equal(batchRes.summary.failed, 1);
    assert.equal(batchRes.summary.skipped, 1);
    assert.equal(batchRes.summary.applied, 0);
    assert.equal(batchRes.apply_skipped_reason, 'not_all_implement_tasks_verified');
    // projectRoot must remain completely untouched
    assert.equal(fs.readFileSync(path.join(repoDir, 'src', 'modA.mjs'), 'utf8'), 'export const a = 0;\n');
    assert.equal(fs.readFileSync(path.join(repoDir, 'src', 'modB.mjs'), 'utf8'), 'export const b = 0;\n');
    assert.equal(readLockHolder(stateDir, 'par-fail'), null);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('V23.4: MCP exposes maca_parallel_run / codex_parallel_run, blocks conflicts with isError=true, and runs disjoint batch', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'maca-v23-mcp-'));
  const cfgDir = path.join(tmp, 'config');
  const stateDir = path.join(tmp, 'state');
  const repoDir = path.join(tmp, 'repo');
  fs.mkdirSync(cfgDir, { recursive: true });
  fs.mkdirSync(stateDir, { recursive: true });

  let child;
  try {
    initParallelRepo(repoDir);
    const mockPath = writeParallelMockWorker(tmp);
    fs.writeFileSync(
      path.join(cfgDir, 'runtime.json'),
      JSON.stringify({
        node_exe: realRuntime.node_exe,
        git_exe: realRuntime.git_exe,
        codex_exe: realRuntime.node_exe,
        codex_prefix_args: [mockPath],
        state_dir: stateDir,
      }),
      'utf8'
    );
    fs.writeFileSync(
      path.join(cfgDir, 'projects.json'),
      JSON.stringify({
        projects: [
          {
            project_id: 'par-mcp',
            root_path: repoDir,
            allowed_modes: ['review', 'implement'],
            sandbox_mode: 'workspace-write',
            allowed_command_bins: [realRuntime.node_exe],
            mcp_check_argv: [
              [realRuntime.node_exe, 'tests/modA.test.mjs'],
              [realRuntime.node_exe, 'tests/modB.test.mjs'],
            ],
          },
        ],
      }),
      'utf8'
    );

    child = spawn(
      realRuntime.node_exe,
      [path.join(ORCH_ROOT, 'src', 'mcp-adapter.mjs'), '--config-dir', cfgDir, '--state-dir', stateDir],
      { cwd: ORCH_ROOT, shell: false, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] }
    );
    const rl = readline.createInterface({ input: child.stdout });
    const pending = new Map();
    rl.on('line', (line) => {
      const msg = JSON.parse(line);
      const resolver = pending.get(msg.id);
      if (resolver) {
        pending.delete(msg.id);
        resolver(msg);
      }
    });
    const rpc = (id, method, params) =>
      new Promise((resolve) => {
        pending.set(id, resolve);
        child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
      });

    await rpc(1, 'initialize', { protocolVersion: '2024-11-05', capabilities: {} });
    const listRes = await rpc(2, 'tools/list', {});
    const toolNames = listRes.result.tools.map((t) => t.name);
    assert.ok(toolNames.includes('maca_parallel_run'));
    assert.ok(toolNames.includes('codex_parallel_run'));

    // Overlapping scope rejected before execution
    const conflictCall = await rpc(3, 'tools/call', {
      name: 'maca_parallel_run',
      arguments: {
        batch_id: 'MCP-CONFLICT',
        orders: [
          {
            task_id: 'MCP-C1',
            project_id: 'par-mcp',
            mode: 'implement',
            prompt: 'WRITE_A',
            allowed_changes: { modify: ['src/modA.mjs'] },
            verify_commands: [{ name: 'modA', argv: [realRuntime.node_exe, 'tests/modA.test.mjs'] }],
          },
          {
            task_id: 'MCP-C2',
            project_id: 'par-mcp',
            mode: 'implement',
            prompt: 'WRITE_A',
            allowed_changes: { modify: ['src/MODA.mjs'] },
            verify_commands: [{ name: 'modA', argv: [realRuntime.node_exe, 'tests/modA.test.mjs'] }],
          },
        ],
      },
    });
    assert.equal(conflictCall.result.isError, true);
    const conflictBody = JSON.parse(conflictCall.result.content[0].text);
    assert.equal(conflictBody.conflict_detected, true);

    // Disjoint batch succeeds via maca_parallel_run
    const okCall = await rpc(4, 'tools/call', {
      name: 'maca_parallel_run',
      arguments: {
        batch_id: 'MCP-PAR-OK',
        max_concurrency: 2,
        compact: true,
        orders: [
          {
            task_id: 'MCP-OK-A',
            project_id: 'par-mcp',
            mode: 'implement',
            profile: 'light',
            prompt: 'WRITE_A',
            allowed_changes: { modify: ['src/modA.mjs'] },
            verify_commands: [{ name: 'modA', argv: [realRuntime.node_exe, 'tests/modA.test.mjs'] }],
          },
          {
            task_id: 'MCP-OK-B',
            project_id: 'par-mcp',
            mode: 'implement',
            profile: 'light',
            prompt: 'WRITE_B',
            allowed_changes: { modify: ['src/modB.mjs'] },
            verify_commands: [{ name: 'modB', argv: [realRuntime.node_exe, 'tests/modB.test.mjs'] }],
          },
        ],
      },
    });
    assert.equal(okCall.result.isError, false, okCall.result.content?.[0]?.text);
    const okBody = JSON.parse(okCall.result.content[0].text);
    assert.equal(okBody.ok, true);
    assert.equal(okBody.summary.passed, 2);

    child.stdin.end();
    await new Promise((r) => child.on('close', r));
  } finally {
    if (child) child.kill();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
