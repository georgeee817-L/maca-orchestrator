import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { ORCH_ROOT } from '../src/config.mjs';

test('V24.4: release.yml enforces 3-OS verify gate, OIDC id-token: write, tag-version parity, and provenance publish', () => {
  const wfPath = path.join(ORCH_ROOT, '.github', 'workflows', 'release.yml');
  assert.ok(fs.existsSync(wfPath), 'Missing .github/workflows/release.yml');
  const yml = fs.readFileSync(wfPath, 'utf8');

  assert.ok(yml.includes('types: [published]'), 'Must trigger on release published');
  assert.ok(yml.includes('id-token: write'), 'Must declare id-token: write for npm OIDC Trusted Publishing');
  assert.ok(yml.includes('needs: [verify]'), 'Publish job must depend on 3-OS verify matrix');
  assert.ok(yml.includes('ubuntu-latest') && yml.includes('macos-latest') && yml.includes('windows-latest'));
  assert.ok(yml.includes('npm publish --provenance --access public'), 'Must publish with --provenance');
  assert.ok(yml.includes("require('./package.json').version"), 'Must verify tag matches package.json version');
});
