import assert from 'node:assert/strict';
import test from 'node:test';
import { runParallelShowcase } from '../examples/parallel-worktree-showcase/run-showcase.mjs';
import { loadTestRuntime } from './helpers/test-runtime.mjs';

const realRuntime = loadTestRuntime();

test('V25.1: parallel worktree showcase blocks case conflict, proves concurrent overlap, and passes M5 integration', async () => {
  const report = await runParallelShowcase({ runtime: realRuntime, workMs: 300 });
  assert.equal(report.ok, true);
  assert.equal(report.conflict_gate.blocked, true);
  assert.equal(report.serial.applied, 3);
  assert.equal(report.serial.integration_confirmed, true);
  assert.equal(report.parallel.tasks, 4);
  assert.equal(report.parallel.applied, 3);
  assert.equal(report.parallel.integration_confirmed, true);
  assert.ok(report.parallel.overlapping_pairs >= 3, `Expected >= 3 overlapping worker pairs, got ${report.parallel.overlapping_pairs}`);
  assert.ok(report.parallel.worker_speedup_x > 1.5, `Expected worker concurrency speedup > 1.5x, got ${report.parallel.worker_speedup_x}x`);
});
