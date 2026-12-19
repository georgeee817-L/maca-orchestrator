import { spawn } from 'node:child_process';
import { buildSanitizedEnv, killProcessTree } from '../codex-runner.mjs';
import { redactText } from '../summary.mjs';

export const DEFAULT_OPENCODE_ADAPTER_CONFIG = Object.freeze({
  opencode_exe: null,
  opencode_prefix_args: Object.freeze([]),
  api_key_env_var: 'OPENAI_API_KEY',
  allowed_models: Object.freeze([
    'deepseek/deepseek-v4.1-flash-1214',
    'anthropic/claude-sonnet-4-6',
    'openai/gpt-6.2-sol',
    'google/gemini-2.5-pro',
  ]),
});

export const OPENCODE_TIER_DEFAULTS = Object.freeze({
  light: Object.freeze({ model: 'deepseek/deepseek-v4.1-flash-1214' }),
  standard: Object.freeze({ model: 'anthropic/claude-sonnet-4-6' }),
  deep: Object.freeze({ model: 'openai/gpt-6.2-sol' }),
});

export function resolveOpenCodeConfig(runtime = {}) {
  const raw = runtime?.adapters?.opencode_cli || {};
  return {
    opencode_exe:
      typeof raw.opencode_exe === 'string' && raw.opencode_exe.trim()
        ? raw.opencode_exe.trim()
        : (runtime?.opencode_exe || null),
    opencode_prefix_args: Array.isArray(raw.opencode_prefix_args)
      ? raw.opencode_prefix_args.map((a) => String(a))
      : [],
    api_key_env_var:
      typeof raw.api_key_env_var === 'string' && raw.api_key_env_var.trim()
        ? raw.api_key_env_var.trim()
        : DEFAULT_OPENCODE_ADAPTER_CONFIG.api_key_env_var,
    allowed_models: Array.isArray(raw.allowed_models) && raw.allowed_models.length > 0
      ? raw.allowed_models.map((m) => String(m).trim()).filter(Boolean)
      : [...DEFAULT_OPENCODE_ADAPTER_CONFIG.allowed_models],
  };
}

export const opencodeCliAdapter = Object.freeze({
  id: 'opencode-cli',
  capabilities: Object.freeze({
    supports_resume: true,
    supports_native_sandbox: false,
    supports_reasoning_effort: false,
    supports_account_window: false,
    uses_child_pid: true,
  }),

  listModels({ runtime }) {
    const cfg = resolveOpenCodeConfig(runtime);
    return {
      ok: true,
      source: 'adapter_config',
      adapter: 'opencode-cli',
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
    order,
    cwd,
    promptText,
    mode,
    profile,
    model,
    prevRecord,
    secretValues = [],
    timeoutSec = 360,
    signal,
    onPid,
    onProgress,
  }) {
    const startedMs = Date.now();
    const startedIso = new Date(startedMs).toISOString();
    const cfg = resolveOpenCodeConfig(runtime);
    const secrets = [...secretValues];
    const extraEnv = {};
    for (const envName of [cfg.api_key_env_var, 'ANTHROPIC_API_KEY', 'DEEPSEEK_API_KEY', 'GEMINI_API_KEY']) {
      if (!envName) continue;
      const val = typeof process.env[envName] === 'string' ? process.env[envName].trim() : '';
      if (val) {
        extraEnv[envName] = val;
        secrets.push(val);
      }
    }

    const makeResult = (overrides) => ({
      adapter: 'opencode-cli',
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

    if (!cfg.opencode_exe) {
      return makeResult({
        status: 'auth_required',
        error_summary: 'opencode-cli requires adapters.opencode_cli.opencode_exe (or runtime.opencode_exe) pointing to the opencode binary',
      });
    }

    const resolvedModel = model || OPENCODE_TIER_DEFAULTS[profile]?.model || 'anthropic/claude-sonnet-4-6';
    if (!cfg.allowed_models.includes(resolvedModel)) {
      return makeResult({
        status: 'model_unsupported',
        error_summary: `Model '${resolvedModel}' is not in adapters.opencode_cli.allowed_models (${cfg.allowed_models.join(', ')})`,
      });
    }

    const args = [
      ...cfg.opencode_prefix_args,
      'run',
      '--format',
      'json',
      '--model',
      resolvedModel,
    ];
    if (mode === 'review') {
      args.push('--agent', 'plan');
    }

    const resumeId = order?.rework ? (order?.session_id || prevRecord?.session_id || null) : null;
    if (resumeId) {
      args.push('--session', resumeId);
    }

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
      const child = spawn(cfg.opencode_exe, args, {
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

      let stdoutBuf = '';
      let stdoutHead = '';
      let stderrText = '';
      let sessionId = resumeId;
      let finalText = '';
      let usage = null;
      let toolCalls = 0;
      let eventCount = 0;
      let isErrorResult = false;
      let errorMessage = '';
      let timedOut = false;
      let aborted = false;
      let settled = false;
      let killResult = null;

      const finish = (statusOverride = null, exitCode = null) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (signal) signal.removeEventListener('abort', onAbort);

        const combinedErr = `${errorMessage}\n${stderrText}`;
        let status = statusOverride;
        if (!status) {
          if (aborted) {
            status = killResult && !killResult.ok ? 'unknown_needs_reconcile' : 'cancelled';
          } else if (timedOut) {
            status = killResult && !killResult.ok ? 'unknown_needs_reconcile' : 'timed_out';
          } else if (/api key|not logged in|authentication|401|unauthorized/i.test(combinedErr)) {
            status = 'auth_required';
          } else if (/429|rate[_ -]?limit|overloaded|quota/i.test(combinedErr)) {
            status = 'rate_limited';
          } else if (exitCode === 0 && !isErrorResult && (mode !== 'review' || finalText.trim().length > 0)) {
            status = 'succeeded_pending_verify';
          } else {
            status = 'failed';
          }
        }

        const errRaw = errorMessage || stderrText.trim();
        resolve(
          makeResult({
            status,
            exit_code: exitCode,
            session_id: sessionId,
            final_text: redactText(finalText, secrets),
            usage,
            usage_source: usage ? 'opencode_json' : null,
            tool_calls: toolCalls,
            mcp_tool_calls: toolCalls,
            stdout_head: redactText(stdoutHead.slice(0, 800), secrets),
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

      const handleLine = (line) => {
        const trimmed = line.trim();
        if (!trimmed) return;
        let ev;
        try {
          ev = JSON.parse(trimmed);
        } catch {
          if (!finalText) finalText = trimmed;
          return;
        }
        eventCount += 1;
        if (typeof ev.sessionID === 'string' && ev.sessionID) sessionId = ev.sessionID;
        else if (typeof ev.session_id === 'string' && ev.session_id) sessionId = ev.session_id;

        if (ev.type === 'tool_use' || ev.part?.type === 'tool') {
          toolCalls += 1;
        }
        if (ev.type === 'text' && typeof ev.part?.text === 'string') {
          finalText += ev.part.text;
        } else if (typeof ev.text === 'string' && ev.text) {
          finalText = ev.text;
        } else if (typeof ev.result === 'string' && ev.result) {
          finalText = ev.result;
        }
        if (ev.type === 'error' || ev.error) {
          isErrorResult = true;
          errorMessage = typeof ev.error === 'string' ? ev.error : (ev.error?.message || ev.message || 'OpenCode error');
        }
        const tok = ev.part?.tokens || ev.usage;
        if (tok && typeof tok === 'object') {
          const inTok = Number(tok.input ?? tok.input_tokens ?? 0);
          const outTok = Number(tok.output ?? tok.output_tokens ?? 0);
          if (Number.isFinite(inTok) && Number.isFinite(outTok) && (inTok > 0 || outTok > 0)) {
            usage = {
              input_tokens: inTok,
              cached_input_tokens: Number(tok.cache?.read ?? tok.cached_input_tokens ?? 0) || 0,
              output_tokens: outTok,
              reasoning_output_tokens: Number(tok.reasoning ?? 0) || 0,
            };
          }
        }
        if (typeof onProgress === 'function') {
          onProgress({
            event_count: eventCount,
            tool_calls: toolCalls,
            last_event_type: ev.type || 'opencode_event',
            last_detail: 'opencode',
          });
        }
      };

      child.stdout.on('data', (chunk) => {
        const s = chunk.toString('utf8');
        if (stdoutHead.length < 1600) stdoutHead += s.slice(0, 1600 - stdoutHead.length);
        stdoutBuf += s;
        let idx;
        while ((idx = stdoutBuf.indexOf('\n')) >= 0) {
          const line = stdoutBuf.slice(0, idx);
          stdoutBuf = stdoutBuf.slice(idx + 1);
          handleLine(line);
        }
      });

      child.stderr.on('data', (chunk) => {
        if (stderrText.length < 8192) {
          stderrText += chunk.toString('utf8');
        }
      });

      child.on('error', (err) => {
        errorMessage = err?.message || String(err);
        finish('failed', null);
      });

      child.on('close', (code) => {
        if (stdoutBuf.trim()) handleLine(stdoutBuf);
        finish(null, code);
      });

      child.stdin.write(effectivePrompt, 'utf8');
      child.stdin.end();
    });
  },
});
