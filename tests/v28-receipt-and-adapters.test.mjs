import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { getAdapter, listAdapters } from '../src/adapters/index.mjs';
import { ORCH_ROOT } from '../src/config.mjs';
import { generateReceipt, verifyReceiptIntegrity } from '../src/receipt.mjs';
import { startUiServer } from '../src/ui-server.mjs';
import { atomicWriteJson } from '../src/workspace-manager.mjs';

function makeTmpDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

test('V28.1: task & batch PR receipts compute deterministic SHA-256 digest, redact secrets, and detect tampering', () => {
  const stateDir = makeTmpDir('maca-v28-receipt-');
  try {
    atomicWriteJson(path.join(stateDir, 'tasks', 'task-auth-1.json'), {
      task_id: 'task-auth-1',
      project_id: 'demo-app',
      mode: 'implement',
      status: 'applied',
      adapter: 'codex-cli',
      profile: 'standard',
      model: 'gpt-6.2-sol',
      reasoning_effort: 'xhigh',
      base_commit: 'abcdef1234567890abcdef1234567890abcdef12',
      candidate_ref: 'sha256:11223344',
      started_at: '2026-12-19T00:00:00.000Z',
      finished_at: '2026-12-19T00:00:04.200Z',
      duration_ms: 4200,
      audit: {
        passed: true,
        changes: [{ kind: 'modify', path: 'src/auth.mjs' }],
        violations: [],
      },
      verify: {
        passed: true,
        results: [
          {
            name: 'unit-tests with sk-secret1234567890123456',
            command: '/usr/local/bin/node',
            passed: true,
            exit_code: 0,
            duration_ms: 810,
          },
        ],
      },
    });

    const receipt1 = generateReceipt({ stateDir, id: 'task-auth-1', type: 'task' });
    const receipt2 = generateReceipt({ stateDir, id: 'task-auth-1', type: 'auto' });
    assert.equal(receipt1.ok, true);
    assert.equal(receipt1.receipt_digest_sha256, receipt2.receipt_digest_sha256);
    assert.match(receipt1.receipt_digest_sha256, /^sha256:[a-f0-9]{64}$/);
    assert.ok(receipt1.markdown.includes('MACA Verification Receipt'));
    assert.ok(receipt1.markdown.includes('src/auth.mjs'));
    assert.ok(!receipt1.markdown.includes('sk-secret1234567890123456'));
    assert.ok(receipt1.markdown.includes('[REDACTED]'));
    assert.equal(receipt1.payload.verify.results[0].command, 'node');

    const okCheck = verifyReceiptIntegrity(receipt1);
    assert.equal(okCheck.valid, true);
    assert.equal(okCheck.status, 'VERIFIED');

    const tampered = structuredClone(receipt1);
    tampered.payload.status = 'verified_ready_to_apply';
    const badCheck = verifyReceiptIntegrity(tampered);
    assert.equal(badCheck.valid, false);
    assert.equal(badCheck.status, 'TAMPER_DETECTED');

    atomicWriteJson(path.join(stateDir, 'batches', 'batch-1.json'), {
      batch_id: 'batch-1',
      ok: true,
      max_concurrency: 4,
      auto_apply: true,
      duration_ms: 21900,
      summary: { total: 1, passed: 1, failed: 0, skipped: 0, applied: 1 },
      applied_tasks: ['task-auth-1'],
      results: [{ task_id: 'task-auth-1', project_id: 'demo-app', mode: 'implement', adapter: 'codex-cli', status: 'applied', passed: true }],
    });

    const batchReceipt = generateReceipt({ stateDir, id: 'batch-1', type: 'batch' });
    assert.equal(batchReceipt.ok, true);
    assert.equal(batchReceipt.kind, 'batch');
    assert.ok(batchReceipt.markdown.includes('MACA Parallel Batch Verification Receipt'));
    assert.equal(verifyReceiptIntegrity(batchReceipt).valid, true);
  } finally {
    fs.rmSync(stateDir, { recursive: true, force: true });
  }
});

test('V28.2: gemini-cli and opencode-cli adapters register cleanly and execute mock CLI workers', async () => {
  const ids = listAdapters().map((a) => a.id);
  assert.ok(ids.includes('gemini-cli'));
  assert.ok(ids.includes('opencode-cli'));

  const tmp = makeTmpDir('maca-v28-adapters-');
  try {
    const mockGemini = path.join(tmp, 'mock-gemini.mjs');
    fs.writeFileSync(
      mockGemini,
      `import fs from 'node:fs';
const prompt = fs.readFileSync(0, 'utf8');
process.stdout.write(JSON.stringify({
  session_id: 'gem-sess-1',
  response: 'GEMINI_OK:' + prompt.slice(0, 20),
  stats: { models: { 'gemini-2.5-pro': { tokens: { prompt: 120, candidates: 45, cached: 10 } } } }
}) + '\\n');
process.exitCode = 0;
`,
      'utf8'
    );

    const mockOpenCode = path.join(tmp, 'mock-opencode.mjs');
    fs.writeFileSync(
      mockOpenCode,
      `import fs from 'node:fs';
const prompt = fs.readFileSync(0, 'utf8');
process.stdout.write(JSON.stringify({ type: 'text', sessionID: 'oc-sess-9', part: { text: 'OC_OK:' + prompt.slice(0, 20), tokens: { input: 80, output: 30 } } }) + '\\n');
process.exitCode = 0;
`,
      'utf8'
    );

    const gemAdapter = getAdapter('gemini-cli');
    const gemMissing = await gemAdapter.run({ runtime: {}, cwd: tmp, promptText: 'hi', mode: 'review', profile: 'standard' });
    assert.equal(gemMissing.status, 'auth_required');

    const gemUnsupported = await gemAdapter.run({
      runtime: { adapters: { gemini_cli: { gemini_exe: process.execPath, gemini_prefix_args: [mockGemini] } } },
      cwd: tmp,
      promptText: 'hi',
      mode: 'review',
      model: 'not-a-model',
    });
    assert.equal(gemUnsupported.status, 'model_unsupported');

    const gemOk = await gemAdapter.run({
      runtime: { adapters: { gemini_cli: { gemini_exe: process.execPath, gemini_prefix_args: [mockGemini] } } },
      cwd: tmp,
      promptText: 'Review auth module',
      mode: 'review',
      profile: 'standard',
    });
    assert.equal(gemOk.status, 'succeeded_pending_verify');
    assert.equal(gemOk.session_id, 'gem-sess-1');
    assert.ok(gemOk.final_text.includes('GEMINI_OK:'));
    assert.equal(gemOk.usage.input_tokens, 120);
    assert.equal(gemOk.usage.output_tokens, 45);

    const ocAdapter = getAdapter('opencode-cli');
    const ocOk = await ocAdapter.run({
      runtime: { adapters: { opencode_cli: { opencode_exe: process.execPath, opencode_prefix_args: [mockOpenCode] } } },
      cwd: tmp,
      promptText: 'Implement cache',
      mode: 'implement',
      profile: 'light',
    });
    assert.equal(ocOk.status, 'succeeded_pending_verify');
    assert.equal(ocOk.session_id, 'oc-sess-9');
    assert.ok(ocOk.final_text.includes('OC_OK:'));
    assert.equal(ocOk.usage.input_tokens, 80);
    assert.equal(ocOk.usage.output_tokens, 30);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('V28.3: UI GET /api/receipt/:id and CLI maca receipt --verify work end-to-end', async () => {
  const tmp = makeTmpDir('maca-v28-e2e-');
  const stateDir = path.join(tmp, 'state');
  atomicWriteJson(path.join(stateDir, 'tasks', 't-ui-1.json'), {
    task_id: 't-ui-1',
    project_id: 'demo',
    mode: 'review',
    status: 'verified_ready_to_apply',
    adapter: 'gemini-cli',
    model: 'gemini-2.5-pro',
    duration_ms: 950,
  });

  const runtime = {
    node_exe: process.execPath,
    git_exe: 'git',
    codex_exe: process.execPath,
    state_dir: stateDir,
    adapters: {},
  };
  const ui = await startUiServer({
    port: 0,
    runtime,
    projectsConfig: { projects: {} },
  });
  try {
    const resp = await fetch(`${ui.url}/api/receipt/t-ui-1`);
    assert.equal(resp.status, 200);
    const data = await resp.json();
    assert.equal(data.ok, true);
    assert.equal(data.id, 't-ui-1');
    assert.ok(data.markdown.includes('t-ui-1'));

    const receiptFile = path.join(tmp, 'receipt.json');
    fs.writeFileSync(receiptFile, JSON.stringify(data, null, 2), 'utf8');

    const cliOk = spawnSync(process.execPath, [path.join(ORCH_ROOT, 'src', 'cli.mjs'), 'receipt', '--verify', receiptFile], {
      encoding: 'utf8',
      env: { ...process.env, MACA_HOME: tmp },
      windowsHide: true,
    });
    assert.equal(cliOk.status, 0);
    assert.equal(JSON.parse(cliOk.stdout).status, 'VERIFIED');

    const bad = structuredClone(data);
    bad.payload.model = 'tampered-model';
    fs.writeFileSync(receiptFile, JSON.stringify(bad, null, 2), 'utf8');
    const cliBad = spawnSync(process.execPath, [path.join(ORCH_ROOT, 'src', 'cli.mjs'), 'receipt', '--verify', receiptFile], {
      encoding: 'utf8',
      env: { ...process.env, MACA_HOME: tmp },
      windowsHide: true,
    });
    assert.equal(cliBad.status, 2);
    assert.equal(JSON.parse(cliBad.stdout).status, 'TAMPER_DETECTED');
  } finally {
    await ui.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
