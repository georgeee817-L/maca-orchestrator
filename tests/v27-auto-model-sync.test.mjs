import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';
import test from 'node:test';
import { DEFAULT_DEEPSEEK_ADAPTER_CONFIG } from '../src/adapters/deepseek-harness.mjs';
import { DEFAULT_DSH_ADAPTER_CONFIG } from '../src/adapters/dsh-cli.mjs';
import { BUILTIN_OPENAI_COMPAT_PROVIDERS } from '../src/adapters/openai-compat.mjs';
import { ORCH_ROOT } from '../src/config.mjs';
import {
  pickLatestCodexFamilyModels,
  pickLatestDeepSeekFlashModel,
  syncModelConfigs,
} from '../src/model-sync.mjs';
import { DEFAULT_MODEL_ALIASES } from '../src/models.mjs';
import { startUiServer } from '../src/ui-server.mjs';
import { loadTestRuntime } from './helpers/test-runtime.mjs';

const realRuntime = loadTestRuntime();

function writeSyncMockCodex(dir) {
  const mockPath = path.join(dir, 'mock-codex-sync.mjs');
  const script = `
const args = process.argv.slice(2);
if (args[0] === 'debug' && args[1] === 'models') {
  const payload = {
    models: [
      { slug: 'gpt-6.4-astra', visibility: 'list', priority: 0, supported_reasoning_levels: [{ effort: 'medium' }, { effort: 'high' }] },
      { slug: 'gpt-6.3-astra', visibility: 'list', priority: 1, supported_reasoning_levels: [{ effort: 'medium' }, { effort: 'high' }] },
      { slug: 'gpt-6.3-sol', visibility: 'list', priority: 2, supported_reasoning_levels: [{ effort: 'high' }, { effort: 'xhigh' }] },
      { slug: 'gpt-9.9-astra', visibility: 'hide', priority: 0, supported_reasoning_levels: [{ effort: 'medium' }] }
    ]
  };
  process.stdout.write(JSON.stringify(payload) + '\\n');
  process.exitCode = 0;
}
`;
  fs.writeFileSync(mockPath, script, 'utf8');
  return mockPath;
}

test('V27.1: built-in DeepSeek 1214 defaults and family/flash version pickers select newest visible builds', () => {
  assert.ok(DEFAULT_DSH_ADAPTER_CONFIG.allowed_models.includes('deepseek-flash'));
  assert.ok(DEFAULT_DSH_ADAPTER_CONFIG.allowed_models.includes('deepseek-v4.1-flash-1214'));
  assert.ok(DEFAULT_DEEPSEEK_ADAPTER_CONFIG.allowed_models.includes('deepseek-flash'));
  assert.ok(DEFAULT_DEEPSEEK_ADAPTER_CONFIG.allowed_models.includes('deepseek-v4.1-flash-1214'));
  assert.ok(BUILTIN_OPENAI_COMPAT_PROVIDERS.deepseek.allowed_models.includes('deepseek-v4.1-flash-1214'));
  assert.equal(DEFAULT_MODEL_ALIASES.flash, 'deepseek-flash');
  assert.equal(DEFAULT_MODEL_ALIASES['flash-1214'], 'deepseek-v4.1-flash-1214');

  const bestCodex = pickLatestCodexFamilyModels([
    { slug: 'gpt-6.2-astra', visibility: 'list', priority: 2 },
    { slug: 'gpt-6.4-astra', visibility: 'list', priority: 1 },
    { slug: 'gpt-6.3-astra', visibility: 'list', priority: 0 },
    { slug: 'gpt-7.0-astra', visibility: 'hide', priority: 0 },
    { slug: 'gpt-6.3-sol', visibility: 'list', priority: 1 },
  ]);
  assert.equal(bestCodex.astra.slug, 'gpt-6.4-astra');
  assert.equal(bestCodex.sol.slug, 'gpt-6.3-sol');

  const bestFlash = pickLatestDeepSeekFlashModel([
    'deepseek-chat',
    'deepseek-v4.1-flash-1017',
    'deepseek-v4.1-flash-1214',
    'deepseek-v4.2-flash-0201',
  ]);
  assert.equal(bestFlash.slug, 'deepseek-v4.2-flash-0201');
  assert.equal(bestFlash.buildStr, '0201');
});

test('V27.2: syncModelConfigs discovers Codex & HTTP /models non-destructively, filters bad slugs, upgrades profiles opt-in, and redacts secrets', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'maca-v27-sync-'));
  const rtPath = path.join(tmp, 'runtime.json');
  const mockCodex = writeSyncMockCodex(tmp);

  const secretKeyVal = 'sk-v27-super-secret-token-998877';
  const prevDsKey = process.env.TEST_V27_DS_KEY;
  const prevErrKey = process.env.TEST_V27_ERR_KEY;
  process.env.TEST_V27_DS_KEY = secretKeyVal;
  process.env.TEST_V27_ERR_KEY = secretKeyVal;

  const server = http.createServer((req, res) => {
    if (req.url === '/ds/models') {
      res.writeHead(200, { 'Content-Type': 'application/json', Connection: 'close' });
      res.end(
        JSON.stringify({
          data: [
            { id: 'deepseek-chat' },
            { id: 'deepseek-v4.1-flash-1214' },
            { id: 'deepseek-v4.2-flash-0315' },
            { id: 'deepseek-r2-preview' },
            { id: '--bad-injected-flag' },
            { id: 'bad space model' },
          ],
        })
      );
      return;
    }
    res.writeHead(500, { 'Content-Type': 'text/plain', Connection: 'close' });
    res.end(`Upstream auth rejected token ${secretKeyVal}`);
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const port = server.address().port;

  try {
    const initialDisk = {
      node_exe: realRuntime.node_exe,
      git_exe: realRuntime.git_exe,
      codex_exe: realRuntime.node_exe,
      codex_prefix_args: [mockCodex],
      state_dir: path.join(tmp, 'state'),
      model_aliases: {
        astra: 'gpt-6.3-astra',
        sol: 'gpt-6.2-sol',
        'my-pinned': 'gpt-6-luna',
      },
      profiles: {
        standard: {
          model: 'gpt-6.2-sol',
          review: { model: 'gpt-6.3-astra', reasoning_effort: 'medium' },
          implement: { model: 'gpt-6.2-sol', reasoning_effort: 'xhigh' },
        },
        deep: {
          model: 'gpt-6.3-astra',
          review: { model: 'gpt-6.3-astra', reasoning_effort: 'high' },
          implement: { model: 'gpt-6.3-astra', reasoning_effort: 'medium' },
        },
      },
      adapters: {
        dsh_cli: {
          allowed_models: ['my-custom-deepseek', 'deepseek-chat'],
        },
        openai_compat: {
          providers: {
            deepseek: {
              enabled: true,
              base_url: `http://127.0.0.1:${port}/ds`,
              api_key_env_var: 'TEST_V27_DS_KEY',
              allow_private_endpoint: true,
              allowed_models: ['my-custom-deepseek', 'deepseek-chat'],
            },
            broken: {
              enabled: true,
              base_url: `http://127.0.0.1:${port}/broken`,
              api_key_env_var: 'TEST_V27_ERR_KEY',
              allow_private_endpoint: true,
              allowed_models: ['broken-v1'],
            },
          },
        },
      },
    };
    fs.writeFileSync(rtPath, JSON.stringify(initialDisk, null, 2), 'utf8');

    // 1. Dry-run preview (apply: false) leaves disk file unchanged and redacts secret in broken provider error
    const preview = await syncModelConfigs({
      runtime: JSON.parse(JSON.stringify(initialDisk)),
      runtimePath: rtPath,
      apply: false,
      upgradeProfiles: false,
      providers: ['codex-cli', 'deepseek', 'broken'],
    });
    assert.equal(preview.ok, true);
    assert.equal(preview.applied, false);
    assert.equal(preview.has_changes, true);
    assert.equal(preview.updated_aliases.astra.to, 'gpt-6.4-astra');
    assert.equal(preview.updated_aliases.sol.to, 'gpt-6.3-sol');
    assert.equal(preview.updated_aliases['flash-0315'].to, 'deepseek-v4.2-flash-0315');
    assert.ok(preview.added_models.openai_compat.deepseek.includes('deepseek-v4.2-flash-0315'));
    assert.ok(preview.added_models.openai_compat.deepseek.includes('deepseek-r2-preview'));
    assert.equal(preview.added_models.openai_compat.deepseek.includes('--bad-injected-flag'), false);
    assert.equal(preview.sources['openai-compat:broken'].ok, false);
    assert.equal(preview.sources['openai-compat:broken'].error.includes(secretKeyVal), false, 'Must redact secret');

    const diskAfterPreview = JSON.parse(fs.readFileSync(rtPath, 'utf8'));
    assert.equal(diskAfterPreview.model_aliases.astra, 'gpt-6.3-astra');

    // 2. Apply + upgradeProfiles writes atomically while preserving user custom entries
    const applied = await syncModelConfigs({
      runtime: JSON.parse(JSON.stringify(initialDisk)),
      runtimePath: rtPath,
      apply: true,
      upgradeProfiles: true,
      providers: ['codex-cli', 'deepseek'],
    });
    assert.equal(applied.ok, true);
    assert.equal(applied.applied, true);
    assert.ok(applied.updated_profiles.length >= 3);

    const diskAfterApply = JSON.parse(fs.readFileSync(rtPath, 'utf8'));
    assert.equal(diskAfterApply.model_aliases.astra, 'gpt-6.4-astra');
    assert.equal(diskAfterApply.model_aliases.sol, 'gpt-6.3-sol');
    assert.equal(diskAfterApply.model_aliases['my-pinned'], 'gpt-6-luna', 'Custom alias must be preserved');
    assert.ok(diskAfterApply.adapters.dsh_cli.allowed_models.includes('my-custom-deepseek'), 'Custom model preserved');
    assert.ok(diskAfterApply.adapters.dsh_cli.allowed_models.includes('deepseek-v4.2-flash-0315'));
    assert.equal(diskAfterApply.profiles.standard.review.model, 'gpt-6.4-astra');
    assert.equal(diskAfterApply.profiles.standard.implement.model, 'gpt-6.3-sol');
    assert.equal(diskAfterApply.profiles.deep.model, 'gpt-6.4-astra');
  } finally {
    if (prevDsKey === undefined) delete process.env.TEST_V27_DS_KEY;
    else process.env.TEST_V27_DS_KEY = prevDsKey;
    if (prevErrKey === undefined) delete process.env.TEST_V27_ERR_KEY;
    else process.env.TEST_V27_ERR_KEY = prevErrKey;
    server.closeAllConnections?.();
    await new Promise((r) => server.close(r));
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('V27.3: UI POST /api/models/sync enforces X-MACA-Token and MCP exposes maca_sync_models / codex_sync_models', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'maca-v27-ui-mcp-'));
  const cfgDir = path.join(tmp, 'config');
  const stateDir = path.join(tmp, 'state');
  fs.mkdirSync(cfgDir, { recursive: true });
  fs.mkdirSync(stateDir, { recursive: true });

  const mockCodex = writeSyncMockCodex(tmp);
  const rtPath = path.join(cfgDir, 'runtime.json');
  const pjPath = path.join(cfgDir, 'projects.json');
  const runtime = {
    node_exe: realRuntime.node_exe,
    git_exe: realRuntime.git_exe,
    codex_exe: realRuntime.node_exe,
    codex_prefix_args: [mockCodex],
    state_dir: stateDir,
  };
  fs.writeFileSync(rtPath, JSON.stringify(runtime), 'utf8');
  fs.writeFileSync(pjPath, JSON.stringify({ projects: [] }), 'utf8');

  const srv = await startUiServer({
    port: 0,
    runtimePath: rtPath,
    projectsPath: pjPath,
    runtime: { ...runtime },
    projectsConfig: { projects: [] },
  });
  let child;
  try {
    const html = await fetch(`${srv.url}/`).then((r) => r.text());
    assert.ok(html.includes('id="btnSyncModels"'));
    assert.ok(html.includes('/api/models/sync'));

    // Missing token -> 403
    const unauth = await fetch(`${srv.url}/api/models/sync`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ apply: false }),
    });
    assert.equal(unauth.status, 403);

    // Authorized sync via UI
    const syncRes = await fetch(`${srv.url}/api/models/sync`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-MACA-Token': srv.token },
      body: JSON.stringify({ apply: true, providers: ['codex-cli'] }),
    }).then((r) => r.json());
    assert.equal(syncRes.ok, true);
    assert.equal(syncRes.applied, true);
    assert.equal(syncRes.sources['codex-cli'].latest_families.astra, 'gpt-6.4-astra');

    // MCP maca_sync_models dry-run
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
    assert.ok(toolNames.includes('maca_sync_models'));
    assert.ok(toolNames.includes('codex_sync_models'));

    const callRes = await rpc(3, 'tools/call', {
      name: 'maca_sync_models',
      arguments: { apply: false, providers: ['codex-cli'] },
    });
    assert.equal(callRes.result.isError, false, callRes.result.content?.[0]?.text);
    const body = JSON.parse(callRes.result.content[0].text);
    assert.equal(body.ok, true);
    assert.equal(body.applied, false);

    child.stdin.end();
    await new Promise((r) => child.on('close', r));
  } finally {
    if (child) child.kill();
    await srv.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
