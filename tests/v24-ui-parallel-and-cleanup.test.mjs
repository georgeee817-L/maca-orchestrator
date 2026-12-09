import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { writeBatchRecord } from '../src/parallel-scheduler.mjs';
import { startUiServer } from '../src/ui-server.mjs';
import {
  prepareWorkspace,
  runGit,
  writeTaskRecord,
} from '../src/workspace-manager.mjs';
import { loadTestRuntime } from './helpers/test-runtime.mjs';

const realRuntime = loadTestRuntime();

function initTempGitRepo(dir) {
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'index.mjs'), 'export const x = 1;\n', 'utf8');
  assert.equal(runGit(realRuntime.git_exe, dir, ['init', '-q']).status, 0);
  assert.equal(runGit(realRuntime.git_exe, dir, ['config', 'user.name', 'Test']).status, 0);
  assert.equal(runGit(realRuntime.git_exe, dir, ['config', 'user.email', 'test@local']).status, 0);
  assert.equal(runGit(realRuntime.git_exe, dir, ['add', '-A']).status, 0);
  assert.equal(runGit(realRuntime.git_exe, dir, ['commit', '-q', '-m', 'init']).status, 0);
  return runGit(realRuntime.git_exe, dir, ['rev-parse', 'HEAD']).stdout.trim();
}

test('V24.1: UI server exposes /api/batches list and detail while rejecting invalid batchId', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'maca-v24-batches-'));
  const stateDir = path.join(tmp, 'state');
  const cfgDir = path.join(tmp, 'config');
  fs.mkdirSync(stateDir, { recursive: true });
  fs.mkdirSync(cfgDir, { recursive: true });

  const rtPath = path.join(cfgDir, 'runtime.json');
  const pjPath = path.join(cfgDir, 'projects.json');
  const runtime = { ...realRuntime, state_dir: stateDir };
  const projectsConfig = { projects: [] };
  fs.writeFileSync(rtPath, JSON.stringify(runtime), 'utf8');
  fs.writeFileSync(pjPath, JSON.stringify(projectsConfig), 'utf8');

  writeBatchRecord(stateDir, {
    batch_id: 'BATCH-OLD',
    ok: true,
    started_at: '2026-12-01T10:00:00.000Z',
    finished_at: '2026-12-01T10:00:05.000Z',
    duration_ms: 5000,
    max_concurrency: 2,
    auto_apply: false,
    fail_fast: false,
    reconcile_required: false,
    summary: { total: 1, passed: 1, failed: 0, skipped: 0, applied: 0 },
    applied_tasks: [],
    results: [{ task_id: 'T-1', project_id: 'p1', mode: 'review', adapter: 'codex-cli', status: 'verified_ready_to_apply', passed: true }],
  });
  writeBatchRecord(stateDir, {
    batch_id: 'BATCH-NEW',
    ok: true,
    started_at: '2026-12-09T10:00:00.000Z',
    finished_at: '2026-12-09T10:00:08.000Z',
    duration_ms: 8000,
    max_concurrency: 3,
    auto_apply: true,
    fail_fast: false,
    reconcile_required: false,
    summary: { total: 2, passed: 2, failed: 0, skipped: 0, applied: 2 },
    applied_tasks: ['T-A', 'T-B'],
    results: [
      { task_id: 'T-A', project_id: 'p1', mode: 'implement', adapter: 'codex-cli', status: 'applied', passed: true },
      { task_id: 'T-B', project_id: 'p1', mode: 'implement', adapter: 'dsh-cli', status: 'applied', passed: true },
    ],
  });

  const srv = await startUiServer({ port: 0, runtimePath: rtPath, projectsPath: pjPath, runtime, projectsConfig });
  try {
    const listRes = await fetch(`${srv.url}/api/batches`).then((r) => r.json());
    assert.equal(listRes.batches.length, 2);
    assert.equal(listRes.batches[0].batch_id, 'BATCH-NEW');
    assert.equal(listRes.batches[0].tasks.length, 2);
    assert.equal(listRes.batches[1].batch_id, 'BATCH-OLD');

    const detailRes = await fetch(`${srv.url}/api/batches/BATCH-NEW`).then((r) => r.json());
    assert.equal(detailRes.ok, true);
    assert.deepEqual(detailRes.batch.applied_tasks, ['T-A', 'T-B']);

    const missing = await fetch(`${srv.url}/api/batches/BATCH-MISSING`);
    assert.equal(missing.status, 404);

    const traversal = await fetch(`${srv.url}/api/batches/${encodeURIComponent('../evil')}`);
    assert.equal(traversal.status, 400);
  } finally {
    await srv.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('V24.2: /api/workspaces & POST /api/cleanup enforce X-MACA-Token and protect running/reconcile worktrees', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'maca-v24-clean-'));
  const repoDir = path.join(tmp, 'repo');
  const stateDir = path.join(tmp, 'state');
  const cfgDir = path.join(tmp, 'config');
  fs.mkdirSync(stateDir, { recursive: true });
  fs.mkdirSync(cfgDir, { recursive: true });

  const head = initTempGitRepo(repoDir);
  const runtime = { ...realRuntime, state_dir: stateDir };
  const projectsConfig = {
    projects: [{ project_id: 'ui-clean', root_path: repoDir, allowed_modes: ['review', 'implement'] }],
  };
  const rtPath = path.join(cfgDir, 'runtime.json');
  const pjPath = path.join(cfgDir, 'projects.json');
  fs.writeFileSync(rtPath, JSON.stringify(runtime), 'utf8');
  fs.writeFileSync(pjPath, JSON.stringify(projectsConfig), 'utf8');

  const mkWs = (taskId, status) => {
    const ws = prepareWorkspace({
      gitExe: realRuntime.git_exe,
      projectRoot: repoDir,
      stateDir,
      taskId,
      mode: 'implement',
      baseCommit: head,
      allowDirtyTarget: true,
    });
    writeTaskRecord(stateDir, {
      task_id: taskId,
      project_id: 'ui-clean',
      mode: 'implement',
      base_commit: head,
      workspace_dir: ws.workspace_dir,
      status,
    });
    return ws.workspace_dir;
  };

  const wsApplied = mkWs('T-UI-APPLIED', 'applied');
  const wsRunning = mkWs('T-UI-RUNNING', 'running');
  const wsRecon = mkWs('T-UI-RECON', 'unknown_needs_reconcile');

  const srv = await startUiServer({ port: 0, runtimePath: rtPath, projectsPath: pjPath, runtime, projectsConfig });
  try {
    const wsInfo = await fetch(`${srv.url}/api/workspaces`).then((r) => r.json());
    assert.equal(wsInfo.workspaces.length, 3);
    assert.equal(wsInfo.cleanable_count, 1);

    // Missing token -> 403
    const unauth = await fetch(`${srv.url}/api/cleanup`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ dry_run: true }),
    });
    assert.equal(unauth.status, 403);

    // Dry-run preview does not delete anything
    const dryRes = await fetch(`${srv.url}/api/cleanup`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-MACA-Token': srv.token },
      body: JSON.stringify({ dry_run: true }),
    }).then((r) => r.json());
    assert.equal(dryRes.ok, true);
    assert.equal(dryRes.candidates.length, 1);
    assert.equal(fs.existsSync(wsApplied), true);

    // Real cleanup removes applied worktree and strictly protects running & reconcile
    const cleanRes = await fetch(`${srv.url}/api/cleanup`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-MACA-Token': srv.token },
      body: JSON.stringify({ dry_run: false }),
    }).then((r) => r.json());
    assert.equal(cleanRes.ok, true);
    assert.equal(cleanRes.cleaned.length, 1);
    assert.equal(fs.existsSync(wsApplied), false);
    assert.equal(fs.existsSync(wsRunning), true);
    assert.equal(fs.existsSync(wsRecon), true);
  } finally {
    await srv.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('V24.3: UI dashboard HTML renders the Parallel & Workspaces tab and cleanup controls', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'maca-v24-html-'));
  const rtPath = path.join(tmp, 'runtime.json');
  const pjPath = path.join(tmp, 'projects.json');
  const runtime = { ...realRuntime, state_dir: path.join(tmp, 'state') };
  const projectsConfig = { projects: [] };
  fs.writeFileSync(rtPath, JSON.stringify(runtime), 'utf8');
  fs.writeFileSync(pjPath, JSON.stringify(projectsConfig), 'utf8');

  const srv = await startUiServer({ port: 0, runtimePath: rtPath, projectsPath: pjPath, runtime, projectsConfig });
  try {
    const html = await fetch(`${srv.url}/`).then((r) => r.text());
    assert.ok(html.includes('id="tab-parallel"'));
    assert.ok(html.includes('id="tParallel"'));
    assert.ok(html.includes('id="btnCleanupDry"'));
    assert.ok(html.includes('id="btnCleanupRun"'));
    assert.ok(html.includes('/api/batches'));
    assert.ok(html.includes('/api/cleanup'));
  } finally {
    await srv.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
