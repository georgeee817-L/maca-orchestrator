import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { initCurrentRepo } from '../scripts/setup.mjs';
import { ORCH_ROOT } from '../src/config.mjs';
import { generateReceipt, verifyReceiptIntegrity } from '../src/receipt.mjs';
import { loadTestRuntime } from '../src/runtime-detect.mjs';
import { startUiServer } from '../src/ui-server.mjs';
import { atomicWriteJson } from '../src/workspace-manager.mjs';

function makeTmpDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

test('V29.1: maca init (initCurrentRepo) initializes home, detects adapters, and registers current Git repo with node_modules', () => {
  const tmp = makeTmpDir('maca-v29-init-');
  const fakeHome = path.join(tmp, 'maca-home');
  const fakePlugin = path.join(tmp, 'plugins');
  const repoDir = path.join(tmp, 'My Sample App');
  fs.mkdirSync(path.join(repoDir, 'node_modules'), { recursive: true });

  const rt = loadTestRuntime();
  const g1 = spawnSync(rt.git_exe, ['init'], { cwd: repoDir, encoding: 'utf8', windowsHide: true });
  assert.equal(g1.status, 0);

  try {
    const res = initCurrentRepo({
      cwd: repoDir,
      homeDir: fakeHome,
      pluginBaseDir: fakePlugin,
    });
    assert.equal(res.initialized, true);
    assert.ok(fs.existsSync(res.setup.runtime_path));
    assert.ok(fs.existsSync(res.setup.projects_path));
    assert.equal(typeof res.setup.detected_adapters['gemini-cli'], 'boolean');
    assert.equal(typeof res.setup.detected_adapters['opencode-cli'], 'boolean');
    assert.ok(res.registered);
    assert.equal(res.registered.project_id, 'my-sample-app');
    assert.deepEqual(res.registered.shared_readonly_dirs, ['node_modules']);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('V29.2: collapsible PR receipts preserve canonical digest and UI /api/overview reports all 7 adapters including gemini-cli and opencode-cli', async () => {
  const tmp = makeTmpDir('maca-v29-ui-');
  const stateDir = path.join(tmp, 'state');
  atomicWriteJson(path.join(stateDir, 'tasks', 't-coll-1.json'), {
    task_id: 't-coll-1',
    project_id: 'demo',
    mode: 'implement',
    status: 'applied',
    adapter: 'gemini-cli',
    model: 'gemini-2.5-pro',
    duration_ms: 1500,
    audit: {
      passed: true,
      changes: [{ kind: 'modify', path: 'src/app.mjs' }],
      violations: [],
    },
    verify: {
      passed: true,
      results: [{ name: 'unit', command: process.execPath, passed: true, exit_code: 0, duration_ms: 210 }],
    },
  });

  const plain = generateReceipt({ stateDir, id: 't-coll-1', collapsible: false });
  const coll = generateReceipt({ stateDir, id: 't-coll-1', collapsible: true });
  assert.equal(plain.receipt_digest_sha256, coll.receipt_digest_sha256);
  assert.equal(verifyReceiptIntegrity(coll).valid, true);
  assert.ok(coll.markdown.includes('<details><summary>'));
  assert.ok(coll.markdown.includes('</details>'));

  const runtime = {
    node_exe: process.execPath,
    git_exe: 'git',
    codex_exe: process.execPath,
    state_dir: stateDir,
    adapters: {
      gemini_cli: { gemini_exe: process.execPath },
      opencode_cli: { opencode_exe: process.execPath },
    },
  };
  const ui = await startUiServer({
    port: 0,
    runtime,
    projectsConfig: { projects: [] },
  });
  try {
    const ov = await fetch(`${ui.url}/api/overview`).then((r) => r.json());
    assert.equal(ov.adapters.length, 7);
    const gem = ov.adapters.find((a) => a.id === 'gemini-cli');
    const oc = ov.adapters.find((a) => a.id === 'opencode-cli');
    assert.equal(gem.configured, true);
    assert.match(gem.auth_summary, /Gemini CLI/);
    assert.equal(oc.configured, true);
    assert.match(oc.auth_summary, /OpenCode CLI/);

    const rc = await fetch(`${ui.url}/api/receipt/t-coll-1?collapsible=1`).then((r) => r.json());
    assert.equal(rc.ok, true);
    assert.ok(rc.markdown.includes('<details><summary>'));
  } finally {
    await ui.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('V29.3: server.json matches package.json version, mcpName, and official MCP Registry stdio schema', () => {
  const pkg = JSON.parse(fs.readFileSync(path.join(ORCH_ROOT, 'package.json'), 'utf8'));
  const srv = JSON.parse(fs.readFileSync(path.join(ORCH_ROOT, 'server.json'), 'utf8'));

  assert.match(srv.$schema, /^https:\/\/static\.modelcontextprotocol\.io\/schemas\//);
  assert.equal(srv.name, pkg.mcpName);
  assert.equal(srv.version, pkg.version);
  assert.ok(Array.isArray(srv.packages) && srv.packages.length >= 1);
  assert.equal(srv.packages[0].registryType, 'npm');
  assert.equal(srv.packages[0].identifier, pkg.name);
  assert.equal(srv.packages[0].version, pkg.version);
  assert.equal(srv.packages[0].transport.type, 'stdio');
  assert.ok(pkg.files.includes('server.json'));
});
