import fs from 'node:fs';
import path from 'node:path';
import { resolveClaudeConfig } from './adapters/claude-code.mjs';
import { resolveDeepSeekConfig, validateEndpointUrl } from './adapters/deepseek-harness.mjs';
import { resolveDshConfig } from './adapters/dsh-cli.mjs';
import { BUILTIN_OPENAI_COMPAT_PROVIDERS, resolveOpenAiCompatConfig } from './adapters/openai-compat.mjs';
import { loadLocalSecretsEnv, resolveDefaultConfigDir } from './config.mjs';
import { DEFAULT_MODEL_ALIASES, discoverCodexModels, MODEL_SLUG_RE } from './models.mjs';
import { DEFAULT_PROFILES } from './policy.mjs';
import { redactText } from './summary.mjs';
import { atomicWriteJson } from './workspace-manager.mjs';

const MAX_MODELS_RESPONSE_BYTES = 512 * 1024;
const CODEX_FAMILIES = ['astra', 'sol', 'terra', 'luna'];

function parseVersionParts(verStr) {
  return String(verStr || '')
    .split('.')
    .map((n) => Number(n) || 0);
}

function compareVersionParts(a, b) {
  const len = Math.max(a.length, b.length);
  for (let i = 0; i < len; i++) {
    const av = a[i] ?? 0;
    const bv = b[i] ?? 0;
    if (av !== bv) return av - bv;
  }
  return 0;
}

function parseCodexFamilyVersion(slug, family) {
  const re = new RegExp(`^gpt-(\\d+(?:\\.\\d+)*)-${family}$`, 'i');
  const m = String(slug || '').trim().match(re);
  if (!m) return null;
  return { versionStr: m[1], parts: parseVersionParts(m[1]) };
}

function parseDeepSeekFlashVersion(slug) {
  const m = String(slug || '').trim().match(/^deepseek-v(\d+(?:\.\d+)*)-flash-(\d{4,8})$/i);
  if (!m) return null;
  return {
    versionParts: parseVersionParts(m[1]),
    buildCode: Number(m[2]) || 0,
    buildStr: m[2],
  };
}

/**
 * Pick the latest visible Codex model per family (astra, sol, terra, luna),
 * preferring higher numeric generation first and lower priority index as tiebreaker.
 */
export function pickLatestCodexFamilyModels(models = []) {
  const best = {};
  for (const family of CODEX_FAMILIES) {
    const candidates = [];
    for (const m of models) {
      if (!m || typeof m.slug !== 'string') continue;
      if (m.visibility && m.visibility !== 'list') continue;
      const parsed = parseCodexFamilyVersion(m.slug, family);
      if (!parsed) continue;
      candidates.push({
        slug: m.slug.trim(),
        versionStr: parsed.versionStr,
        parts: parsed.parts,
        priority: Number.isFinite(Number(m.priority)) ? Number(m.priority) : 999,
      });
    }
    if (candidates.length > 0) {
      candidates.sort((a, b) => {
        const vCmp = compareVersionParts(b.parts, a.parts);
        if (vCmp !== 0) return vCmp;
        return a.priority - b.priority;
      });
      best[family] = candidates[0];
    }
  }
  return best;
}

export function pickLatestDeepSeekFlashModel(slugs = []) {
  const candidates = [];
  for (const raw of slugs) {
    const slug = String(raw || '').trim();
    const parsed = parseDeepSeekFlashVersion(slug);
    if (parsed) {
      candidates.push({ slug, ...parsed });
    }
  }
  if (!candidates.length) return null;
  candidates.sort((a, b) => {
    const vCmp = compareVersionParts(b.versionParts, a.versionParts);
    if (vCmp !== 0) return vCmp;
    return b.buildCode - a.buildCode;
  });
  return candidates[0];
}

async function readBoundedText(res, maxBytes = MAX_MODELS_RESPONSE_BYTES) {
  if (!res.body) {
    const txt = await res.text();
    if (Buffer.byteLength(txt, 'utf8') > maxBytes) {
      throw new Error(`Models response exceeded ${maxBytes} bytes`);
    }
    return txt;
  }
  const chunks = [];
  let total = 0;
  for await (const chunk of res.body) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    total += buf.length;
    if (total > maxBytes) {
      throw new Error(`Models response exceeded ${maxBytes} bytes`);
    }
    chunks.push(buf);
  }
  return Buffer.concat(chunks).toString('utf8');
}

function extractModelSlugsFromPayload(payload) {
  const rawList = Array.isArray(payload?.data)
    ? payload.data
    : Array.isArray(payload?.models)
      ? payload.models
      : [];
  const seen = new Set();
  const out = [];
  for (const item of rawList) {
    const candidate =
      typeof item === 'string'
        ? item
        : (item?.id || item?.slug || item?.model || item?.name || '');
    const slug = String(candidate || '').trim();
    if (!slug || !MODEL_SLUG_RE.test(slug) || seen.has(slug)) continue;
    seen.add(slug);
    out.push(slug);
  }
  return out;
}

export async function probeHttpModelsEndpoint({
  baseUrl,
  modelsSuffix = '/models',
  allowPrivate = false,
  headers = {},
  timeoutMs = 8000,
  secretValues = [],
}) {
  try {
    const chatEndpoint = await validateEndpointUrl(baseUrl, { allowPrivate });
    const modelsUrl = chatEndpoint.replace(/\/chat\/completions$/, modelsSuffix);
    const res = await fetch(modelsUrl, {
      method: 'GET',
      headers: { Accept: 'application/json', ...headers },
      redirect: 'error',
      signal: AbortSignal.timeout(Math.max(500, Number(timeoutMs) || 8000)),
    });
    const rawText = await readBoundedText(res);
    if (!res.ok) {
      return {
        ok: false,
        status: `http_${res.status}`,
        models: [],
        error: redactText(`HTTP ${res.status}: ${rawText.slice(0, 240)}`, secretValues),
      };
    }
    const parsed = JSON.parse(rawText);
    const models = extractModelSlugsFromPayload(parsed);
    return {
      ok: true,
      status: 'live',
      models,
      error: null,
    };
  } catch (err) {
    return {
      ok: false,
      status: 'probe_failed',
      models: [],
      error: redactText(String(err?.message || err), secretValues),
    };
  }
}

function unionModels(existingList = [], discoveredList = [], filterFn = null) {
  const base = Array.isArray(existingList)
    ? existingList.map((s) => String(s || '').trim()).filter(Boolean)
    : [];
  const seen = new Set(base);
  const added = [];
  for (const raw of discoveredList) {
    const slug = String(raw || '').trim();
    if (!slug || !MODEL_SLUG_RE.test(slug) || seen.has(slug)) continue;
    if (filterFn && !filterFn(slug)) continue;
    seen.add(slug);
    base.push(slug);
    added.push(slug);
  }
  return { merged: base, added };
}

/**
 * Discover available models across configured adapters/providers and optionally
 * persist non-destructive updates to `config/runtime.json`.
 */
export async function syncModelConfigs({
  runtime = {},
  runtimePath = null,
  apply = false,
  upgradeProfiles = false,
  providers = null,
  timeoutMs = 8000,
} = {}) {
  const defaultCfgDir = runtimePath ? path.dirname(path.resolve(runtimePath)) : resolveDefaultConfigDir();
  loadLocalSecretsEnv(defaultCfgDir);
  const targetPath = runtimePath ? path.resolve(runtimePath) : path.join(defaultCfgDir, 'runtime.json');

  let diskCfg = {};
  const fileExists = fs.existsSync(targetPath);
  if (fileExists) {
    diskCfg = JSON.parse(fs.readFileSync(targetPath, 'utf8'));
  }

  const filterSet =
    Array.isArray(providers) && providers.length > 0
      ? new Set(providers.map((p) => String(p || '').trim().toLowerCase()).filter(Boolean))
      : null;
  const shouldProbe = (key) => !filterSet || filterSet.has(key.toLowerCase());

  const sources = {};
  const addedModels = {
    dsh_cli: [],
    deepseek_harness: [],
    claude_code: [],
    openai_compat: {},
  };
  const updatedAliases = {};
  const updatedProfiles = [];

  const nextAliases = {
    ...DEFAULT_MODEL_ALIASES,
    ...(runtime?.model_aliases && typeof runtime.model_aliases === 'object' ? runtime.model_aliases : {}),
    ...(diskCfg?.model_aliases && typeof diskCfg.model_aliases === 'object' ? diskCfg.model_aliases : {}),
  };

  // 1. Codex CLI model catalog discovery
  let latestCodexFamilies = {};
  if (shouldProbe('codex-cli') || shouldProbe('codex')) {
    const codexCat = discoverCodexModels({ runtime, includeHidden: false });
    if (codexCat.ok) {
      latestCodexFamilies = pickLatestCodexFamilyModels(codexCat.models);
      sources['codex-cli'] = {
        ok: true,
        source: codexCat.source,
        discovered_count: codexCat.models.length,
        latest_families: Object.fromEntries(
          Object.entries(latestCodexFamilies).map(([fam, info]) => [fam, info.slug])
        ),
      };

      for (const [family, info] of Object.entries(latestCodexFamilies)) {
        const versionAlias = `${family}-${info.versionStr}`;
        if (nextAliases[versionAlias] !== info.slug) {
          updatedAliases[versionAlias] = { from: nextAliases[versionAlias] || null, to: info.slug };
          nextAliases[versionAlias] = info.slug;
        }
        const curAliasTarget = nextAliases[family];
        const curParsed = curAliasTarget ? parseCodexFamilyVersion(curAliasTarget, family) : null;
        // Only auto-advance canonical alias if unset or pointing to an older GPT generation in the same family
        if (!curAliasTarget || (curParsed && compareVersionParts(info.parts, curParsed.parts) > 0)) {
          if (curAliasTarget !== info.slug) {
            updatedAliases[family] = { from: curAliasTarget || null, to: info.slug };
            nextAliases[family] = info.slug;
          }
        }
      }
    } else {
      sources['codex-cli'] = {
        ok: false,
        status: codexCat.source || 'unavailable',
        discovered_count: 0,
        error: codexCat.error || codexCat.live_error || 'Codex catalog unavailable',
      };
    }
  }

  // 2. OpenAI-compatible providers (DeepSeek, Qwen, GLM, Ollama, + any user-defined providers)
  const configuredProviders = Object.keys(runtime?.adapters?.openai_compat?.providers || {});
  const diskProviders = Object.keys(diskCfg?.adapters?.openai_compat?.providers || {});
  const allProviderNames = Array.from(
    new Set([...Object.keys(BUILTIN_OPENAI_COMPAT_PROVIDERS), ...configuredProviders, ...diskProviders])
  );

  let discoveredDeepSeekSlugs = [];
  const nextAdapters = {
    ...(diskCfg.adapters && typeof diskCfg.adapters === 'object' ? JSON.parse(JSON.stringify(diskCfg.adapters)) : {}),
  };

  for (const providerName of allProviderNames) {
    if (!shouldProbe('openai-compat') && !shouldProbe(providerName)) continue;
    const compatCfg = resolveOpenAiCompatConfig(runtime, providerName);
    const apiKey =
      typeof process.env[compatCfg.api_key_env_var] === 'string'
        ? process.env[compatCfg.api_key_env_var].trim()
        : '';
    const canProbeWithoutKey = Boolean(compatCfg.allow_private_endpoint);
    if (!apiKey && !canProbeWithoutKey) {
      sources[`openai-compat:${providerName}`] = {
        ok: false,
        status: 'skipped_no_credentials',
        discovered_count: 0,
      };
      continue;
    }

    const headers = apiKey ? { Authorization: `Bearer ${apiKey}` } : {};
    const probe = await probeHttpModelsEndpoint({
      baseUrl: compatCfg.base_url,
      allowPrivate: compatCfg.allow_private_endpoint,
      headers,
      timeoutMs,
      secretValues: apiKey ? [apiKey] : [],
    });
    sources[`openai-compat:${providerName}`] = {
      ok: probe.ok,
      status: probe.status,
      discovered_count: probe.models.length,
      ...(probe.error ? { error: probe.error } : {}),
    };

    if (probe.ok && probe.models.length > 0) {
      if (providerName === 'deepseek') {
        discoveredDeepSeekSlugs = probe.models;
      }
      const existingList =
        nextAdapters?.openai_compat?.providers?.[providerName]?.allowed_models ||
        compatCfg.allowed_models ||
        [];
      const { merged, added } = unionModels(existingList, probe.models);
      if (added.length > 0) {
        nextAdapters.openai_compat = nextAdapters.openai_compat || {};
        nextAdapters.openai_compat.providers = nextAdapters.openai_compat.providers || {};
        nextAdapters.openai_compat.providers[providerName] = {
          ...(nextAdapters.openai_compat.providers[providerName] || {}),
          allowed_models: merged,
        };
        addedModels.openai_compat[providerName] = added;
      }
    }
  }

  // 3. DeepSeek Harness HTTP + DSH CLI sync (reusing DeepSeek probe if available, or probing deepseek_harness directly)
  if (
    discoveredDeepSeekSlugs.length === 0 &&
    (shouldProbe('deepseek-harness') || shouldProbe('dsh-cli') || shouldProbe('deepseek'))
  ) {
    const dsCfg = resolveDeepSeekConfig(runtime);
    const dsKey =
      typeof process.env[dsCfg.api_key_env_var] === 'string'
        ? process.env[dsCfg.api_key_env_var].trim()
        : '';
    if (dsKey || dsCfg.allow_private_endpoint) {
      const probe = await probeHttpModelsEndpoint({
        baseUrl: dsCfg.base_url,
        allowPrivate: dsCfg.allow_private_endpoint,
        headers: dsKey ? { Authorization: `Bearer ${dsKey}` } : {},
        timeoutMs,
        secretValues: dsKey ? [dsKey] : [],
      });
      sources['deepseek-harness'] = {
        ok: probe.ok,
        status: probe.status,
        discovered_count: probe.models.length,
        ...(probe.error ? { error: probe.error } : {}),
      };
      if (probe.ok) {
        discoveredDeepSeekSlugs = probe.models;
      }
    }
  }

  if (discoveredDeepSeekSlugs.length > 0) {
    const dsFilter = (s) => /^deepseek/i.test(s);
    const dsBase = nextAdapters?.deepseek_harness?.allowed_models || resolveDeepSeekConfig(runtime).allowed_models;
    const dsMerged = unionModels(dsBase, discoveredDeepSeekSlugs, dsFilter);
    if (dsMerged.added.length > 0) {
      nextAdapters.deepseek_harness = {
        ...(nextAdapters.deepseek_harness || {}),
        allowed_models: dsMerged.merged,
      };
      addedModels.deepseek_harness = dsMerged.added;
    }

    const dshBase = nextAdapters?.dsh_cli?.allowed_models || resolveDshConfig(runtime).allowed_models;
    const dshMerged = unionModels(dshBase, discoveredDeepSeekSlugs, dsFilter);
    if (dshMerged.added.length > 0) {
      nextAdapters.dsh_cli = {
        ...(nextAdapters.dsh_cli || {}),
        allowed_models: dshMerged.merged,
      };
      addedModels.dsh_cli = dshMerged.added;
    }

    const latestFlash = pickLatestDeepSeekFlashModel(discoveredDeepSeekSlugs);
    if (latestFlash) {
      const buildAlias = `flash-${latestFlash.buildStr}`;
      if (nextAliases[buildAlias] !== latestFlash.slug) {
        updatedAliases[buildAlias] = { from: nextAliases[buildAlias] || null, to: latestFlash.slug };
        nextAliases[buildAlias] = latestFlash.slug;
      }
    }
  }

  // 4. Claude Code / Anthropic models probe (when ANTHROPIC_API_KEY is configured)
  if (shouldProbe('claude-code') || shouldProbe('claude')) {
    const claudeCfg = resolveClaudeConfig(runtime);
    const rawClaude = runtime?.adapters?.claude_code || {};
    const anthropicBaseUrl =
      typeof rawClaude.base_url === 'string' && rawClaude.base_url.trim()
        ? rawClaude.base_url.trim()
        : 'https://api.anthropic.com/v1';
    const allowPrivateClaude = Boolean(rawClaude.allow_private_endpoint);
    const claudeKey =
      typeof process.env[claudeCfg.api_key_env_var] === 'string'
        ? process.env[claudeCfg.api_key_env_var].trim()
        : '';

    if (!claudeKey && !allowPrivateClaude) {
      sources['claude-code'] = {
        ok: false,
        status: 'skipped_no_credentials',
        discovered_count: 0,
      };
    } else {
      const probe = await probeHttpModelsEndpoint({
        baseUrl: anthropicBaseUrl,
        allowPrivate: allowPrivateClaude,
        headers: {
          ...(claudeKey ? { 'x-api-key': claudeKey } : {}),
          'anthropic-version': '2023-06-01',
        },
        timeoutMs,
        secretValues: claudeKey ? [claudeKey] : [],
      });
      sources['claude-code'] = {
        ok: probe.ok,
        status: probe.status,
        discovered_count: probe.models.length,
        ...(probe.error ? { error: probe.error } : {}),
      };
      if (probe.ok && probe.models.length > 0) {
        const claudeBase = nextAdapters?.claude_code?.allowed_models || claudeCfg.allowed_models;
        const claudeMerged = unionModels(claudeBase, probe.models, (s) => /^claude-/i.test(s));
        if (claudeMerged.added.length > 0) {
          nextAdapters.claude_code = {
            ...(nextAdapters.claude_code || {}),
            allowed_models: claudeMerged.merged,
          };
          addedModels.claude_code = claudeMerged.added;
        }
      }
    }
  }

  // 5. Optional profile auto-upgrade within GPT Astra / Sol families
  let nextProfiles = diskCfg.profiles ? JSON.parse(JSON.stringify(diskCfg.profiles)) : null;
  if (upgradeProfiles && (latestCodexFamilies.astra || latestCodexFamilies.sol)) {
    const baseProfiles = nextProfiles || JSON.parse(JSON.stringify(DEFAULT_PROFILES));
    const maybeAdvanceSlot = (obj, field, family) => {
      const latest = latestCodexFamilies[family];
      if (!obj || !latest || typeof obj[field] !== 'string') return;
      const curParsed = parseCodexFamilyVersion(obj[field], family);
      if (curParsed && compareVersionParts(latest.parts, curParsed.parts) > 0) {
        const prev = obj[field];
        obj[field] = latest.slug;
        updatedProfiles.push({ slot: `${family}:${field}`, from: prev, to: latest.slug });
      }
    };
    for (const profName of ['light', 'standard', 'deep']) {
      const p = baseProfiles[profName];
      if (!p) continue;
      maybeAdvanceSlot(p, 'model', profName === 'deep' ? 'astra' : 'sol');
      if (p.review) maybeAdvanceSlot(p.review, 'model', 'astra');
      if (p.implement) maybeAdvanceSlot(p.implement, 'model', profName === 'deep' ? 'astra' : 'sol');
    }
    if (updatedProfiles.length > 0) {
      nextProfiles = baseProfiles;
    }
  }

  const totalAddedCount =
    addedModels.dsh_cli.length +
    addedModels.deepseek_harness.length +
    addedModels.claude_code.length +
    Object.values(addedModels.openai_compat).reduce((acc, arr) => acc + arr.length, 0);

  const hasChanges =
    totalAddedCount > 0 ||
    Object.keys(updatedAliases).length > 0 ||
    updatedProfiles.length > 0;

  let applied = false;
  if (apply && (hasChanges || fileExists)) {
    const nextDisk = {
      ...diskCfg,
      model_aliases: nextAliases,
      ...(Object.keys(nextAdapters).length > 0 ? { adapters: nextAdapters } : {}),
      ...(nextProfiles ? { profiles: nextProfiles } : {}),
    };
    fs.mkdirSync(path.dirname(targetPath), { recursive: true });
    atomicWriteJson(targetPath, nextDisk);
    if (runtime && typeof runtime === 'object') {
      runtime.model_aliases = nextAliases;
      if (Object.keys(nextAdapters).length > 0) runtime.adapters = nextAdapters;
      if (nextProfiles) runtime.profiles = nextProfiles;
    }
    applied = true;
  }

  return {
    ok: true,
    applied,
    has_changes: hasChanges,
    runtime_path: targetPath,
    synced_at: new Date().toISOString(),
    total_added_count: totalAddedCount,
    sources,
    added_models: addedModels,
    updated_aliases: updatedAliases,
    updated_profiles: updatedProfiles,
  };
}
