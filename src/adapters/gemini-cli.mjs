import { spawn } from 'node:child_process';
import { buildSanitizedEnv, killProcessTree } from '../codex-runner.mjs';
import { redactText } from '../summary.mjs';

export const DEFAULT_GEMINI_ADAPTER_CONFIG = Object.freeze({
  gemini_exe: null,
  gemini_prefix_args: Object.freeze([]),
  api_key_env_var: 'GEMINI_API_KEY',
  allowed_models: Object.freeze(['gemini-2.5-flash', 'gemini-2.5-pro', 'gemini-3.1-pro']),
});

export const GEMINI_TIER_DEFAULTS = Object.freeze({
  light: Object.freeze({ model: 'gemini-2.5-flash' }),
  standard: Object.freeze({ model: 'gemini-2.5-pro' }),
  deep: Object.freeze({ model: 'gemini-3.1-pro' }),
});

export function resolveGeminiConfig(runtime = {}) {
  const raw = runtime?.adapters?.gemini_cli || {};
  return {
    gemini_exe:
      typeof raw.gemini_exe === 'string' && raw.gemini_exe.trim()
        ? raw.gemini_exe.trim()
        : (runtime?.gemini_exe || null),
    gemini_prefix_args: Array.isArray(raw.gemini_prefix_args)
      ? raw.gemini_prefix_args.map((a) => String(a))
      : [],
    api_key_env_var:
      typeof raw.api_key_env_var === 'string' && raw.api_key_env_var.trim()
        ? raw.api_key_env_var.trim()
        : DEFAULT_GEMINI_ADAPTER_CONFIG.api_key_env_var,
    allowed_models: Array.isArray(raw.allowed_models) && raw.allowed_models.length > 0
      ? raw.allowed_models.map((m) => String(m).trim()).filter(Boolean)
      : [...DEFAULT_GEMINI_ADAPTER_CONFIG.allowed_models],
  };
}

function parseGeminiOutput(rawStdout) {
  const trimmed = String(rawStdout || '').trim();
  if (!trimmed) return { text: '', usage: null, sessionId: null, isError: false, errorMessage: '' };
  try {
    const parsed = JSON.parse(trimmed);
    const text =
      typeof parsed.response === 'string'
        ? parsed.response
        : typeof parsed.text === 'string'
          ? parsed.text
          : typeof parsed.result === 'string'
            ? parsed.result
            : '';
    const stats = parsed.stats?.models || parsed.usage || null;
    let usage = null;
    if (stats && typeof stats === 'object') {
      if (Number.isFinite(Number(stats.input_tokens)) || Number.isFinite(Number(stats.output_tokens))) {
        usage = {
          input_tokens: Number(stats.input_tokens || 0) || 0,
          cached_input_tokens: Number(stats.cached_input_tokens || 0) || 0,
          output_tokens: Number(stats.output_tokens || 0) || 0,
          reasoning_output_tokens: 0,
        };
      } else {
        let inTok = 0;
        let outTok = 0;
        let cachedTok = 0;
        for (const m of Object.values(stats)) {
          const t = m?.tokens;
          if (t && typeof t === 'object') {
            inTok += Number(t.prompt || t.input || 0) || 0;
            outTok += Number(t.candidates || t.output || 0) || 0;
            cachedTok += Number(t.cached || 0) || 0;
          }
        }
        if (inTok > 0 || outTok > 0) {
          usage = {
            input_tokens: inTok,
            cached_input_tokens: cachedTok,
            output_tokens: outTok,
            reasoning_output_tokens: 0,
          };
        }
      }
    }
    const isError = Boolean(parsed.error || parsed.is_error);
    const errorMessage =
      typeof parsed.error === 'string'
        ? parsed.error
        : typeof parsed.error?.message === 'string'
          ? parsed.error.message
          : '';
    return {
      text,
      usage,
      sessionId: typeof parsed.session_id === 'string' ? parsed.session_id : null,
      isError,
      errorMessage,
    };
  } catch {
    return { text: trimmed, usage: null, sessionId: null, isError: false, errorMessage: '' };
  }
}

export const geminiCliAdapter = Object.freeze({
  id: 'gemini-cli',
  capabilities: Object.freeze({
    supports_resume: false,
    supports_native_sandbox: false,
    supports_reasoning_effort: false,
    supports_account_window: false,
    uses_child_pid: true,
  }),

  listModels({ runtime }) {
    const cfg = resolveGeminiConfig(runtime);
    return {
      ok: true,
      source: 'adapter_config',
      adapter: 'gemini-cli',
      models: cfg.allowed_models.map((slug) => ({
        slug,
        visibility: 'list',
        supported_reasoning_levels: [],
      })),
    };
  },

  async probeQuota() {
    return null;
  },

  async run({
    runtime,
    cwd,
    promptText,
    mode,
    profile,
    model,
    secretValues = [],
    timeoutSec = 360,
    signal,
    onPid,
    onProgress,
  }) {
    const startedMs = Date.now();
    const startedIso = new Date(startedMs).toISOString();
    const cfg = resolveGeminiConfig(runtime);
    const apiKey = typeof process.env[cfg.api_key_env_var] === 'string' ? process.env[cfg.api_key_env_var].trim() : '';
    const googleKey = typeof process.env.GOOGLE_API_KEY === 'string' ? process.env.GOOGLE_API_KEY.trim() : '';
    const secrets = [...secretValues];
    if (apiKey) secrets.push(apiKey);
    if (googleKey) secrets.push(googleKey);

    const makeResult = (overrides) => ({
      adapter: 'gemini-cli',
      status: 'failed',
      exit_code: 1,
      session_id: null,
      final_text: '',
      usage: null,
      usage_source: null,
      tool_calls: 0,
      mcp_tool_calls: 0,
      command_executions: 0,
      stdout_head: '',
      stderr_head: '',
      error_summary: '',
      started_at: startedIso,
      finished_at: new Date().toISOString(),
      duration_ms: Date.now() - startedMs,
      ...overrides,
    });

    if (!cfg.gemini_exe) {
      return makeResult({
        status: 'auth_required',
        error_summary: 'gemini-cli requires adapters.gemini_cli.gemini_exe (or runtime.gemini_exe) pointing to the gemini binary',
      });
    }

    const resolvedModel = model || GEMINI_TIER_DEFAULTS[profile]?.model || 'gemini-2.5-pro';
    if (!cfg.allowed_models.includes(resolvedModel)) {
      return makeResult({
        status: 'model_unsupported',
        error_summary: `Model '${resolvedModel}' is not in adapters.gemini_cli.allowed_models (${cfg.allowed_models.join(', ')})`,
      });
    }

    const args = [
      ...cfg.gemini_prefix_args,
      '--model',
      resolvedModel,
      '--output-format',
      'json',
    ];
    if (mode === 'implement') {
      args.push('--approval-mode', 'auto_edit');
    }

    const extraEnv = {};
    if (apiKey) extraEnv[cfg.api_key_env_var] = apiKey;
    if (googleKey) extraEnv.GOOGLE_API_KEY = googleKey;

    const env = buildSanitizedEnv({
      gitExe: runtime?.git_exe || null,
      proxyUrl: runtime?.proxy_url || null,
      extra: extraEnv,
    });

    const effectivePrompt =
      mode === 'review'
        ? `READ-ONLY REVIEW MODE: Do not modify, create, or delete any files.\n\n${promptText}`
        : promptText;

    return new Promise((resolve) => {
      const child = spawn(cfg.gemini_exe, args, {
        cwd,
        env,
        shell: false,
        detached: process.platform !== 'win32',
        windowsHide: true,
        stdio: ['pipe', 'pipe', 'pipe'],
      });

      if (typeof onPid === 'function' && child.pid) {
        onPid(child.pid);
      }

      let stdoutText = '';
      let stderrText = '';
      let spawnErr = '';
      let timedOut = false;
      let aborted = false;
      let settled = false;
      let killResult = null;
      let chunks = 0;

      const finish = (statusOverride = null, exitCode = null) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (signal) signal.removeEventListener('abort', onAbort);

        const parsed = parseGeminiOutput(stdoutText);
        const combinedErr = `${spawnErr}\n${parsed.errorMessage}\n${stderrText}`;
        let status = statusOverride;
        if (!status) {
          if (aborted) {
            status = killResult && !killResult.ok ? 'unknown_needs_reconcile' : 'cancelled';
          } else if (timedOut) {
            status = killResult && !killResult.ok ? 'unknown_needs_reconcile' : 'timed_out';
          } else if (/api key|not logged in|authentication|401|unauthorized|unauthenticated/i.test(combinedErr)) {
            status = 'auth_required';
          } else if (/429|resource_exhausted|rate[_ -]?limit|quota/i.test(combinedErr)) {
            status = 'rate_limited';
          } else if (exitCode === 0 && !parsed.isError && (mode !== 'review' || parsed.text.trim().length > 0)) {
            status = 'succeeded_pending_verify';
          } else {
            status = 'failed';
          }
        }

        const errRaw = spawnErr || parsed.errorMessage || stderrText.trim();
        resolve(
          makeResult({
            status,
            exit_code: exitCode,
            session_id: parsed.sessionId,
            final_text: redactText(parsed.text, secrets),
            usage: parsed.usage,
            usage_source: parsed.usage ? 'gemini_cli_json' : null,
            stdout_head: redactText(stdoutText.slice(0, 800), secrets),
            stderr_head: redactText(stderrText.slice(0, 800), secrets),
            error_summary: redactText(errRaw.slice(0, 800), secrets),
          })
        );
      };

      const terminateChild = (reason) => {
        if (reason === 'timeout') timedOut = true;
        if (reason === 'abort') aborted = true;
        if (child.pid) {
          killResult = killProcessTree(child.pid);
        }
        if (killResult && !killResult.ok) {
          finish('unknown_needs_reconcile', null);
        }
      };

      const onAbort = () => terminateChild('abort');
      if (signal) {
        if (signal.aborted) onAbort();
        else signal.addEventListener('abort', onAbort, { once: true });
      }
      const timer = setTimeout(() => terminateChild('timeout'), Math.max(5, Number(timeoutSec) || 360) * 1000);

      child.stdout.on('data', (chunk) => {
        if (stdoutText.length < 2 * 1024 * 1024) {
          stdoutText += chunk.toString('utf8');
        }
        chunks += 1;
        if (typeof onProgress === 'function') {
          onProgress({
            event_count: chunks,
            tool_calls: 0,
            last_event_type: 'gemini_stdout',
            last_detail: 'gemini',
          });
        }
      });

      child.stderr.on('data', (chunk) => {
        if (stderrText.length < 8192) {
          stderrText += chunk.toString('utf8');
        }
      });

      child.on('error', (err) => {
        spawnErr = err?.message || String(err);
        finish('failed', null);
      });

      child.on('close', (code) => {
        finish(null, code);
      });

      child.stdin.write(effectivePrompt, 'utf8');
      child.stdin.end();
    });
  },
});
