import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { redactText, sanitizeValue } from './summary.mjs';
import { readTaskRecord, validateTaskId } from './workspace-manager.mjs';

const RECEIPT_SCHEMA_VERSION = 1;

export function canonicalJson(value) {
  if (value === null || typeof value !== 'object') {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => canonicalJson(item)).join(',')}]`;
  }
  const keys = Object.keys(value).sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalJson(value[k])}`).join(',')}}`;
}

export function computeReceiptDigest(payload) {
  const hash = crypto.createHash('sha256').update(canonicalJson(payload), 'utf8').digest('hex');
  return `sha256:${hash}`;
}

function safeBinName(cmd) {
  if (!cmd || typeof cmd !== 'string') return 'cmd';
  const base = path.basename(cmd.trim());
  return base || 'cmd';
}

function formatDuration(ms) {
  const n = Number(ms);
  if (!Number.isFinite(n) || n < 0) return '—';
  if (n < 1000) return `${Math.round(n)} ms`;
  return `${(n / 1000).toFixed(2)} s`;
}

function statusBadge(status, passed) {
  if (status === 'applied') return '✅ Applied';
  if (status === 'verified_ready_to_apply' || passed === true) return '✅ Verified';
  if (status === 'verify_failed' || status === 'failed' || passed === false) return '❌ Failed';
  if (status === 'timed_out') return '⏱️ Timed Out';
  if (status === 'cancelled') return '🚫 Cancelled';
  return `ℹ️ ${status || 'unknown'}`;
}

function extractTaskPayload(rec) {
  const changes = Array.isArray(rec?.audit?.changes)
    ? rec.audit.changes.map((c) => ({ kind: c.kind || 'modify', path: c.path || '' })).filter((c) => c.path)
    : [];
  const violations = Array.isArray(rec?.audit?.violations)
    ? rec.audit.violations.map((v) => ({
        reason: redactText(String(v.reason || 'violation')),
        path: String(v.path || ''),
      }))
    : [];
  const verifyResults = Array.isArray(rec?.verify?.results)
    ? rec.verify.results.map((r) => ({
        name: redactText(String(r.name || safeBinName(r.command))),
        command: safeBinName(r.command),
        passed: Boolean(r.passed),
        exit_code: r.exit_code ?? null,
        duration_ms: Number.isFinite(Number(r.duration_ms)) ? Number(r.duration_ms) : null,
      }))
    : [];

  return sanitizeValue({
    kind: 'task',
    task_id: rec.task_id,
    project_id: rec.project_id || null,
    mode: rec.mode || 'implement',
    status: rec.status || 'unknown',
    adapter: rec.adapter || 'codex-cli',
    provider: rec.provider || null,
    profile: rec.profile || null,
    model: rec.model || null,
    reasoning_effort: rec.reasoning_effort || null,
    base_commit: rec.base_commit ? String(rec.base_commit).slice(0, 12) : null,
    candidate_ref: rec.candidate_ref || null,
    started_at: rec.started_at || null,
    finished_at: rec.finished_at || null,
    duration_ms: Number.isFinite(Number(rec.duration_ms)) ? Number(rec.duration_ms) : null,
    audit: rec.audit
      ? {
          passed: Boolean(rec.audit.passed),
          changed_files: changes,
          violations_count: violations.length,
        }
      : null,
    verify: rec.verify
      ? {
          passed: Boolean(rec.verify.passed),
          passed_count: verifyResults.filter((r) => r.passed).length,
          total_count: verifyResults.length,
          results: verifyResults,
        }
      : null,
  });
}

function renderTaskMarkdown(payload, digest, { collapsible = false } = {}) {
  const lines = [];
  lines.push(`### 🛡️ MACA Verification Receipt — \`${payload.task_id}\``);
  lines.push('');
  lines.push('| Field | Value |');
  lines.push('| :--- | :--- |');
  lines.push(`| **Outcome** | ${statusBadge(payload.status, payload.verify?.passed)} (\`${payload.status}\`) |`);
  lines.push(`| **Project / Mode** | \`${payload.project_id || '—'}\` / \`${payload.mode}\` |`);
  const modelLabel = [payload.adapter, payload.provider, payload.model, payload.reasoning_effort]
    .filter(Boolean)
    .join(' · ');
  lines.push(`| **Worker / Model** | \`${modelLabel || '—'}\` |`);
  lines.push(`| **Duration** | ${formatDuration(payload.duration_ms)} |`);
  if (payload.base_commit) {
    lines.push(`| **Base Commit** | \`${payload.base_commit}\` |`);
  }
  if (payload.candidate_ref) {
    lines.push(`| **Candidate Snapshot** | \`${payload.candidate_ref}\` |`);
  }

  if (payload.audit) {
    lines.push('');
    const auditTitle = `Filesystem Baseline Audit: ${payload.audit.passed ? '✅ Passed' : '❌ Failed'} (${payload.audit.changed_files.length} changed file(s), ${payload.audit.violations_count} violation(s))`;
    if (collapsible && payload.audit.changed_files.length > 0) {
      lines.push(`<details><summary><strong>${auditTitle}</strong></summary>`);
      lines.push('');
    } else {
      lines.push(`**${auditTitle}**`);
    }
    if (payload.audit.changed_files.length > 0) {
      for (const f of payload.audit.changed_files.slice(0, 25)) {
        lines.push(`- \`[${f.kind}]\` \`${f.path}\``);
      }
      if (payload.audit.changed_files.length > 25) {
        lines.push(`- _...and ${payload.audit.changed_files.length - 25} more file(s)_`);
      }
    }
    if (collapsible && payload.audit.changed_files.length > 0) {
      lines.push('');
      lines.push('</details>');
    }
  }

  if (payload.verify) {
    lines.push('');
    const verifyTitle = `Isolated Snapshot Verification: ${payload.verify.passed ? '✅ Passed' : '❌ Failed'} (${payload.verify.passed_count}/${payload.verify.total_count})`;
    if (collapsible && payload.verify.results.length > 0) {
      lines.push(`<details><summary><strong>${verifyTitle}</strong></summary>`);
    } else {
      lines.push(`**${verifyTitle}**`);
    }
    if (payload.verify.results.length > 0) {
      lines.push('');
      lines.push('| Check | Status | Exit | Duration |');
      lines.push('| :--- | :---: | :---: | ---: |');
      for (const r of payload.verify.results) {
        lines.push(
          `| \`${r.name}\` | ${r.passed ? '✅' : '❌'} | \`${r.exit_code ?? '—'}\` | ${formatDuration(r.duration_ms)} |`
        );
      }
    }
    if (collapsible && payload.verify.results.length > 0) {
      lines.push('');
      lines.push('</details>');
    }
  }

  lines.push('');
  lines.push(`> **Receipt Integrity:** \`${digest}\`  `);
  lines.push('> Generated by [MACA (`maca-orchestrator`)](https://github.com/georgeee817-L/maca-orchestrator)');
  return lines.join('\n');
}

function renderBatchMarkdown(payload, digest, { collapsible = false } = {}) {
  const lines = [];
  lines.push(`### 🛡️ MACA Parallel Batch Verification Receipt — \`${payload.batch_id}\``);
  lines.push('');
  lines.push('| Metric | Value |');
  lines.push('| :--- | :--- |');
  lines.push(`| **Batch Gate** | ${payload.ok ? '✅ Passed' : '❌ Blocked / Failed'} |`);
  lines.push(`| **Tasks** | ${payload.summary.passed}/${payload.summary.total} passed · ${payload.summary.applied} applied · ${payload.summary.failed} failed |`);
  lines.push(`| **Max Concurrency** | \`${payload.max_concurrency ?? '—'}\` |`);
  lines.push(`| **Wall Duration** | ${formatDuration(payload.duration_ms)} |`);
  lines.push(`| **Auto-Apply (All-or-Nothing)** | \`${payload.auto_apply ? 'enabled' : 'disabled'}\` |`);

  if (payload.tasks.length > 0) {
    lines.push('');
    if (collapsible) {
      lines.push(`<details><summary><strong>Task Breakdown (${payload.tasks.length} task(s))</strong></summary>`);
      lines.push('');
    }
    lines.push('| Task | Mode | Worker / Model | Status | Changed Files |');
    lines.push('| :--- | :--- | :--- | :---: | :---: |');
    for (const t of payload.tasks) {
      const worker = [t.adapter, t.model].filter(Boolean).join(' · ') || '—';
      lines.push(
        `| \`${t.task_id}\` | \`${t.mode || '—'}\` | \`${worker}\` | ${statusBadge(t.status, t.passed)} | ${t.changed_files_count ?? '—'} |`
      );
    }
    if (collapsible) {
      lines.push('');
      lines.push('</details>');
    }
  }

  lines.push('');
  lines.push(`> **Receipt Integrity:** \`${digest}\`  `);
  lines.push('> Generated by [MACA (`maca-orchestrator`)](https://github.com/georgeee817-L/maca-orchestrator)');
  return lines.join('\n');
}

export function generateTaskReceipt({ stateDir, taskId, collapsible = false }) {
  validateTaskId(taskId);
  const rec = readTaskRecord(stateDir, taskId);
  if (!rec) {
    return {
      ok: false,
      error: `Task record not found: ${taskId}`,
    };
  }
  const payload = extractTaskPayload(rec);
  const digest = computeReceiptDigest(payload);
  const markdown = renderTaskMarkdown(payload, digest, { collapsible: Boolean(collapsible) });
  return {
    ok: true,
    schema_version: RECEIPT_SCHEMA_VERSION,
    kind: 'task',
    id: taskId,
    receipt_digest_sha256: digest,
    generated_at: new Date().toISOString(),
    payload,
    markdown,
  };
}

export function generateBatchReceipt({ stateDir, batchId, collapsible = false }) {
  validateTaskId(batchId);
  const batchPath = path.join(stateDir, 'batches', `${batchId}.json`);
  if (!fs.existsSync(batchPath)) {
    return {
      ok: false,
      error: `Batch record not found: ${batchId}`,
    };
  }
  const batch = JSON.parse(fs.readFileSync(batchPath, 'utf8'));
  const rawResults = Array.isArray(batch.results) ? batch.results : [];
  const tasks = rawResults.map((r) => {
    let taskRec = null;
    if (r?.task_id) {
      try {
        taskRec = readTaskRecord(stateDir, r.task_id);
      } catch {
        taskRec = null;
      }
    }
    return {
      task_id: r?.task_id || null,
      project_id: r?.project_id || taskRec?.project_id || null,
      mode: r?.mode || taskRec?.mode || null,
      adapter: r?.adapter || taskRec?.adapter || 'codex-cli',
      model: taskRec?.model || null,
      status: r?.status || taskRec?.status || 'unknown',
      passed: Boolean(r?.passed),
      changed_files_count: Array.isArray(taskRec?.audit?.changes) ? taskRec.audit.changes.length : null,
      verify_passed: taskRec?.verify ? Boolean(taskRec.verify.passed) : null,
    };
  });

  const payload = sanitizeValue({
    kind: 'batch',
    batch_id: batch.batch_id || batchId,
    ok: Boolean(batch.ok),
    started_at: batch.started_at || null,
    finished_at: batch.finished_at || null,
    duration_ms: Number.isFinite(Number(batch.duration_ms)) ? Number(batch.duration_ms) : null,
    max_concurrency: batch.max_concurrency ?? null,
    auto_apply: Boolean(batch.auto_apply),
    summary: batch.summary || {
      total: tasks.length,
      passed: tasks.filter((t) => t.passed).length,
      failed: tasks.filter((t) => !t.passed).length,
      skipped: 0,
      applied: Array.isArray(batch.applied_tasks) ? batch.applied_tasks.length : 0,
    },
    applied_tasks: Array.isArray(batch.applied_tasks) ? batch.applied_tasks : [],
    tasks,
  });

  const digest = computeReceiptDigest(payload);
  const markdown = renderBatchMarkdown(payload, digest, { collapsible: Boolean(collapsible) });
  return {
    ok: true,
    schema_version: RECEIPT_SCHEMA_VERSION,
    kind: 'batch',
    id: batchId,
    receipt_digest_sha256: digest,
    generated_at: new Date().toISOString(),
    payload,
    markdown,
  };
}

export function generateReceipt({ stateDir, id, type = 'auto', collapsible = false }) {
  validateTaskId(id);
  if (type === 'batch') {
    return generateBatchReceipt({ stateDir, batchId: id, collapsible });
  }
  if (type === 'task') {
    return generateTaskReceipt({ stateDir, taskId: id, collapsible });
  }
  const taskRes = generateTaskReceipt({ stateDir, taskId: id, collapsible });
  if (taskRes.ok) return taskRes;
  const batchRes = generateBatchReceipt({ stateDir, batchId: id, collapsible });
  if (batchRes.ok) return batchRes;
  return {
    ok: false,
    error: `No task or batch record found for '${id}'`,
  };
}

export function verifyReceiptIntegrity(receiptDoc) {
  if (!receiptDoc || typeof receiptDoc !== 'object' || !receiptDoc.payload || typeof receiptDoc.receipt_digest_sha256 !== 'string') {
    return {
      ok: false,
      valid: false,
      status: 'INVALID_RECEIPT',
      error: 'Receipt JSON must contain payload and receipt_digest_sha256',
    };
  }
  const expected = receiptDoc.receipt_digest_sha256.trim();
  const actual = computeReceiptDigest(receiptDoc.payload);
  const valid = expected === actual;
  return {
    ok: valid,
    valid,
    status: valid ? 'VERIFIED' : 'TAMPER_DETECTED',
    kind: receiptDoc.kind || receiptDoc.payload?.kind || null,
    id: receiptDoc.id || receiptDoc.payload?.task_id || receiptDoc.payload?.batch_id || null,
    expected_digest: expected,
    actual_digest: actual,
  };
}
