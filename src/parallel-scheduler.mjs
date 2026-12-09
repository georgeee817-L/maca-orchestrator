import fs from 'node:fs';
import path from 'node:path';
import { executeApplyTask, executeRunOrder } from './cli.mjs';
import { normalizeRelPath } from './path-guard.mjs';
import { booleanFlag } from './policy.mjs';
import { buildCompactResult } from './summary.mjs';
import {
  acquireWorkspaceLock,
  atomicWriteJson,
  releaseWorkspaceLock,
  validateTaskId,
} from './workspace-manager.mjs';

export const DEFAULT_PARALLEL_CONCURRENCY = 3;
export const MAX_PARALLEL_CONCURRENCY = 6;
export const MAX_BATCH_ORDERS = 20;

export function batchRecordPath(stateDir, batchId) {
  const safe = validateTaskId(batchId);
  return path.join(stateDir, 'batches', `${safe}.json`);
}

export function readBatchRecord(stateDir, batchId) {
  const p = batchRecordPath(stateDir, batchId);
  if (!fs.existsSync(p)) return null;
  return JSON.parse(fs.readFileSync(p, 'utf8'));
}

export function writeBatchRecord(stateDir, record) {
  validateTaskId(record.batch_id);
  atomicWriteJson(batchRecordPath(stateDir, record.batch_id), record);
}

/**
 * Normalize and collect all declared allowlist paths for an order.
 */
export function collectOrderScopePaths(order) {
  const ac = order?.allowed_changes || {};
  const raw = [
    ...(Array.isArray(ac.modify) ? ac.modify : []),
    ...(Array.isArray(ac.create) ? ac.create : []),
    ...(Array.isArray(ac.delete) ? ac.delete : []),
  ];
  const seen = new Map();
  for (const p of raw) {
    const norm = normalizeRelPath(p);
    const key = norm.toLowerCase();
    if (!seen.has(key)) {
      seen.set(key, norm);
    }
  }
  return Array.from(seen.values()).sort();
}

function pathsConflict(aNorm, bNorm) {
  const a = aNorm.toLowerCase();
  const b = bNorm.toLowerCase();
  return a === b || a.startsWith(`${b}/`) || b.startsWith(`${a}/`);
}

/**
 * Preflight check for a parallel batch before acquiring any locks or spawning workers.
 *
 * Enforces:
 * - Unique valid task_id for every order
 * - Every `implement` order declares at least one path in allowed_changes
 * - No two `implement` orders on the same project_id overlap on any path (case-insensitive)
 *   or parent/child path prefix
 *
 * Read-only `review` orders never conflict with each other or with `implement` orders.
 */
export function detectScopeConflicts(orders) {
  const conflicts = [];
  if (!Array.isArray(orders) || orders.length === 0) {
    return { ok: false, conflicts: [{ kind: 'invalid_batch', reason: 'orders must be a non-empty array' }] };
  }
  if (orders.length > MAX_BATCH_ORDERS) {
    return {
      ok: false,
      conflicts: [{ kind: 'batch_too_large', reason: `Batch exceeds maximum of ${MAX_BATCH_ORDERS} orders` }],
    };
  }

  const seenTaskIds = new Set();
  const implScopesByProject = new Map();

  for (let i = 0; i < orders.length; i++) {
    const o = orders[i];
    if (!o || typeof o !== 'object') {
      conflicts.push({ kind: 'invalid_order', index: i, reason: 'Order entry must be an object' });
      continue;
    }
    try {
      validateTaskId(o.task_id);
    } catch (err) {
      conflicts.push({ kind: 'invalid_task_id', index: i, task_id: o.task_id, reason: err.message });
      continue;
    }
    if (seenTaskIds.has(o.task_id)) {
      conflicts.push({
        kind: 'duplicate_task_id',
        task_id: o.task_id,
        reason: `Duplicate task_id '${o.task_id}' in parallel batch`,
      });
      continue;
    }
    seenTaskIds.add(o.task_id);

    if (typeof o.project_id !== 'string' || !o.project_id.trim()) {
      conflicts.push({ kind: 'missing_project_id', task_id: o.task_id, reason: 'project_id is required' });
      continue;
    }
    const mode = o.mode || 'review';
    if (mode !== 'review' && mode !== 'implement') {
      conflicts.push({
        kind: 'unsupported_mode',
        task_id: o.task_id,
        reason: `Parallel batch only supports 'review' or 'implement' (got '${mode}')`,
      });
      continue;
    }

    if (mode === 'implement') {
      let paths;
      try {
        paths = collectOrderScopePaths(o);
      } catch (err) {
        conflicts.push({ kind: 'invalid_scope_path', task_id: o.task_id, reason: err.message });
        continue;
      }
      if (paths.length === 0) {
        conflicts.push({
          kind: 'empty_scope',
          task_id: o.task_id,
          project_id: o.project_id,
          reason: `Parallel implement task '${o.task_id}' must declare non-empty allowed_changes`,
        });
        continue;
      }
      const list = implScopesByProject.get(o.project_id) || [];
      for (const prev of list) {
        const overlapping = [];
        for (const p1 of prev.paths) {
          for (const p2 of paths) {
            if (pathsConflict(p1, p2)) {
              overlapping.push(p1 === p2 ? p1 : `${p1} <-> ${p2}`);
            }
          }
        }
        if (overlapping.length > 0) {
          conflicts.push({
            kind: 'scope_overlap',
            project_id: o.project_id,
            task_a: prev.task_id,
            task_b: o.task_id,
            paths: overlapping,
            reason: `Overlapping allowed_changes on project '${o.project_id}' between '${prev.task_id}' and '${o.task_id}': ${overlapping.join(', ')}`,
          });
        }
      }
      list.push({ task_id: o.task_id, paths });
      implScopesByProject.set(o.project_id, list);
    }
  }

  return { ok: conflicts.length === 0, conflicts };
}

function clampConcurrency(raw) {
  if (raw === undefined || raw === null) return DEFAULT_PARALLEL_CONCURRENCY;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 1) {
    throw new Error(`max_concurrency must be a positive integer (got ${raw})`);
  }
  return Math.min(n, MAX_PARALLEL_CONCURRENCY);
}

/**
 * Execute a batch of disjoint-scope work orders concurrently in isolated git worktrees.
 */
export async function executeParallelBatch(
  batchSpec,
  { runtime, projectsConfig, onProgress = null, approveElevated = false } = {}
) {
  if (!batchSpec || typeof batchSpec !== 'object') {
    throw new Error('batchSpec must be an object');
  }
  const batchId = batchSpec.batch_id || `BATCH-${Date.now()}`;
  validateTaskId(batchId);

  const autoApply = booleanFlag(batchSpec.auto_apply, 'auto_apply') === true;
  const failFast = booleanFlag(batchSpec.fail_fast, 'fail_fast') === true;
  const compact = booleanFlag(batchSpec.compact, 'compact') === true;
  const maxConcurrency = clampConcurrency(batchSpec.max_concurrency);

  const orders = Array.isArray(batchSpec.orders) ? batchSpec.orders : [];
  const conflictCheck = detectScopeConflicts(orders);
  if (!conflictCheck.ok) {
    return {
      ok: false,
      batch_id: batchId,
      conflict_detected: true,
      conflicts: conflictCheck.conflicts,
      results: [],
    };
  }

  const stateDir = runtime.state_dir;
  const projectIds = Array.from(new Set(orders.map((o) => o.project_id))).sort();
  const acquiredLocks = new Map();

  // Acquire exclusive project locks in sorted order to avoid deadlocks
  for (const projectId of projectIds) {
    const lockRes = acquireWorkspaceLock(stateDir, projectId, batchId, 'parallel_batch');
    if (!lockRes.acquired) {
      for (const [heldProj, held] of acquiredLocks.entries()) {
        try {
          releaseWorkspaceLock(stateDir, heldProj, batchId, held.run_token);
        } catch {
          // best-effort rollback
        }
      }
      return {
        ok: false,
        batch_id: batchId,
        busy: true,
        project_id: projectId,
        reconcile_required: lockRes.reconcile_required,
        holder: lockRes.holder,
        results: [],
      };
    }
    acquiredLocks.set(projectId, {
      project_id: projectId,
      task_id: batchId,
      run_token: lockRes.run_token,
    });
  }

  const startedAt = new Date().toISOString();
  const startedMs = Date.now();
  const ordersScratchDir = path.join(stateDir, 'batches', `${batchId}.orders`);
  fs.mkdirSync(ordersScratchDir, { recursive: true });

  const results = new Array(orders.length);
  let reconcileRequired = false;
  let hasFailure = false;
  let nextIndex = 0;

  try {
    const runOne = async (idx) => {
      const order = orders[idx];
      if (failFast && hasFailure) {
        results[idx] = {
          task_id: order.task_id,
          project_id: order.project_id,
          mode: order.mode || 'review',
          status: 'skipped_fail_fast',
          skipped: true,
        };
        return;
      }

      const orderFilePath = path.join(ordersScratchDir, `${order.task_id}.order.json`);
      atomicWriteJson(orderFilePath, { ...order, mode: order.mode || 'review' });
      const heldLock = acquiredLocks.get(order.project_id);

      try {
        const res = await executeRunOrder(orderFilePath, {
          runtime,
          projectsConfig,
          onProgress: onProgress
            ? (ev) => onProgress({ ...ev, batch_id: batchId, task_id: order.task_id })
            : null,
          approveElevated,
          heldLock,
        });
        const recStatus = res.record?.status || (res.controller_self_review ? 'controller_self_review' : 'blocked');
        const passed =
          res.controller_self_review === true ||
          recStatus === 'verified_ready_to_apply' ||
          recStatus === 'applied';
        if (recStatus === 'unknown_needs_reconcile') {
          reconcileRequired = true;
        }
        if (!passed) {
          hasFailure = true;
        }
        results[idx] = {
          task_id: order.task_id,
          project_id: order.project_id,
          mode: order.mode || 'review',
          adapter: res.record?.adapter || res.adapter || null,
          status: recStatus,
          passed,
          result: compact ? buildCompactResult(res) : res,
        };
      } catch (err) {
        hasFailure = true;
        results[idx] = {
          task_id: order.task_id,
          project_id: order.project_id,
          mode: order.mode || 'review',
          status: 'failed',
          passed: false,
          error: String(err?.message || err),
        };
      }
    };

    const workerCount = Math.min(maxConcurrency, orders.length);
    const workers = [];
    for (let w = 0; w < workerCount; w++) {
      workers.push(
        (async () => {
          while (true) {
            const idx = nextIndex++;
            if (idx >= orders.length) break;
            await runOne(idx);
          }
        })()
      );
    }
    await Promise.all(workers);

    // Optional serialized all-or-nothing apply under the held batch locks
    const appliedTasks = [];
    let applySkippedReason = null;
    if (autoApply) {
      const implResults = results.filter((r) => r && r.mode === 'implement');
      const allImplReady =
        implResults.length > 0 &&
        implResults.every((r) => r.status === 'verified_ready_to_apply');

      if (!allImplReady) {
        applySkippedReason =
          implResults.length === 0
            ? 'no_implement_tasks'
            : 'not_all_implement_tasks_verified';
      } else {
        for (const r of implResults) {
          const heldLock = acquiredLocks.get(r.project_id);
          const appRes = executeApplyTask(r.task_id, { runtime, projectsConfig, heldLock });
          if (appRes.busy) {
            throw new Error(`Unexpected busy lock while applying batch task '${r.task_id}'`);
          }
          r.status = 'applied';
          r.applied = appRes.applied;
          appliedTasks.push(r.task_id);
        }
      }
    }

    const passedCount = results.filter((r) => r?.passed).length;
    const failedCount = results.filter((r) => r && !r.passed && !r.skipped).length;
    const skippedCount = results.filter((r) => r?.skipped).length;
    const batchRecord = {
      ok: failedCount === 0 && skippedCount === 0 && !reconcileRequired,
      batch_id: batchId,
      started_at: startedAt,
      finished_at: new Date().toISOString(),
      duration_ms: Date.now() - startedMs,
      max_concurrency: maxConcurrency,
      auto_apply: autoApply,
      fail_fast: failFast,
      reconcile_required: reconcileRequired,
      summary: {
        total: orders.length,
        passed: passedCount,
        failed: failedCount,
        skipped: skippedCount,
        applied: appliedTasks.length,
      },
      applied_tasks: appliedTasks,
      apply_skipped_reason: applySkippedReason,
      results,
    };
    writeBatchRecord(stateDir, batchRecord);
    return batchRecord;
  } finally {
    if (!reconcileRequired) {
      for (const [projectId, held] of acquiredLocks.entries()) {
        try {
          releaseWorkspaceLock(stateDir, projectId, batchId, held.run_token);
        } catch {
          // best-effort release
        }
      }
    }
  }
}
