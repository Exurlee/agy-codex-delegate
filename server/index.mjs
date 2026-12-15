#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import readline from 'node:readline';
import crypto from 'node:crypto';
import { spawn, spawnSync } from 'node:child_process';

// ---------------------------------------------------------------------------
// Configuration & constants
// ---------------------------------------------------------------------------

const SERVER_INFO = {
  name: 'codex-delegate',
  version: '0.1.0',
};

const DEFAULT_MODEL = process.env.CODEX_DELEGATE_MODEL || 'gpt-6.3-astra';
const DEFAULT_REASONING_EFFORT = process.env.CODEX_DELEGATE_REASONING_EFFORT || 'medium';
const DEFAULT_SERVICE_TIER = process.env.CODEX_DELEGATE_SERVICE_TIER || 'default';
const DEFAULT_APPROVALS_REVIEWER = process.env.CODEX_DELEGATE_APPROVALS_REVIEWER || 'auto_review';
const DEFAULT_ENV_FILE =
  process.env.CODEX_DELEGATE_ENV_FILE || path.join(os.homedir(), '.codex', '.env');
const DEFAULT_COOLDOWN_MS = Number(process.env.CODEX_DELEGATE_COOLDOWN_MS || 30 * 60 * 1000);

function parseDataDirArg() {
  for (const arg of process.argv.slice(2)) {
    if (arg.startsWith('--data-dir=')) {
      return arg.slice('--data-dir='.length);
    }
  }
  return path.join(os.tmpdir(), 'codex-delegate-data');
}

const DATA_DIR = parseDataDirArg();
const STATE_FILE = path.join(DATA_DIR, 'state.json');
const RUNS_DIR = path.join(DATA_DIR, 'runs');

function ensureDirs() {
  fs.mkdirSync(DATA_DIR, { recursive: true });
  fs.mkdirSync(RUNS_DIR, { recursive: true });
}

// ---------------------------------------------------------------------------
// .env loader (for ~/.codex/.env proxy injection)
// ---------------------------------------------------------------------------

function loadDotEnvFile(envFilePath) {
  const result = {
    path: envFilePath,
    exists: false,
    readable: false,
    keys: [],
    vars: {},
    error: null,
  };

  try {
    if (!fs.existsSync(envFilePath)) {
      return result;
    }
    result.exists = true;
    const raw = fs.readFileSync(envFilePath, 'utf8');
    result.readable = true;

    for (const rawLine of raw.split(/\r?\n/)) {
      const line = rawLine.trim();
      if (!line || line.startsWith('#')) continue;
      const cleaned = line.startsWith('export ') ? line.slice(7).trim() : line;
      const eqIdx = cleaned.indexOf('=');
      if (eqIdx <= 0) continue;

      const key = cleaned.slice(0, eqIdx).trim();
      let val = cleaned.slice(eqIdx + 1).trim();
      if (
        (val.startsWith('"') && val.endsWith('"') && val.length >= 2) ||
        (val.startsWith("'") && val.endsWith("'") && val.length >= 2)
      ) {
        val = val.slice(1, -1);
      }
      if (key) {
        result.vars[key] = val;
        result.keys.push(key);
      }
    }
  } catch (err) {
    result.error = err instanceof Error ? err.message : String(err);
  }

  return result;
}

// ---------------------------------------------------------------------------
// Usage limit circuit breaker state
// ---------------------------------------------------------------------------

function loadLimitState() {
  try {
    if (!fs.existsSync(STATE_FILE)) {
      return { exhausted: false };
    }
    const parsed = JSON.parse(fs.readFileSync(STATE_FILE, 'utf8'));
    if (parsed.exhausted && parsed.cooldownUntil) {
      const until = Date.parse(parsed.cooldownUntil);
      if (!Number.isNaN(until) && Date.now() >= until) {
        // Cooldown expired automatically
        const cleared = {
          exhausted: false,
          lastClearedAt: new Date().toISOString(),
          previousExhaustedAt: parsed.detectedAt || null,
        };
        saveLimitState(cleared);
        return cleared;
      }
    }
    return parsed;
  } catch {
    return { exhausted: false };
  }
}

function saveLimitState(state) {
  ensureDirs();
  fs.writeFileSync(STATE_FILE, JSON.stringify(state, null, 2), 'utf8');
}

const USAGE_LIMIT_PATTERNS = [
  /usage\s+limit/i,
  /5h\s+(?:usage\s+)?limit/i,
  /weekly\s+(?:usage\s+)?limit/i,
  /hit\s+your\s+(?:usage\s+|rate\s+)?limit/i,
  /reached\s+(?:your\s+)?(?:usage\s+|rate\s+)?limit/i,
  /rate[_\s-]*limit(?:ed|\s+exceeded)?/i,
  /insufficient[_\s-]*quota/i,
  /quota\s+exceeded/i,
  /too\s+many\s+requests/i,
  /\b429\b.*(?:limit|quota|too many)/i,
  /out\s+of\s+(?:credits|usage|quota)/i,
];

function detectUsageLimit(text) {
  if (!text) return null;
  for (const re of USAGE_LIMIT_PATTERNS) {
    const match = text.match(re);
    if (match) {
      // Extract a concise snippet around the match
      const idx = match.index ?? 0;
      const start = Math.max(0, idx - 80);
      const end = Math.min(text.length, idx + 220);
      const snippet = text.slice(start, end).replace(/\s+/g, ' ').trim();
      return {
        matched: match[0],
        snippet,
      };
    }
  }
  return null;
}

function tripUsageLimit(reasonSnippet) {
  const now = new Date();
  const until = new Date(now.getTime() + DEFAULT_COOLDOWN_MS);
  const state = {
    exhausted: true,
    detectedAt: now.toISOString(),
    cooldownUntil: until.toISOString(),
    reason: reasonSnippet,
  };
  saveLimitState(state);
  return state;
}

function resetUsageLimit() {
  const state = {
    exhausted: false,
    resetAt: new Date().toISOString(),
  };
  saveLimitState(state);
  return state;
}

// ---------------------------------------------------------------------------
// Task registry & Codex runner
// ---------------------------------------------------------------------------

/** @type {Map<string, any>} */
const tasks = new Map();

function isInsideGitRepo(cwd) {
  try {
    const res = spawnSync('git', ['rev-parse', '--is-inside-work-tree'], {
      cwd,
      encoding: 'utf8',
      timeout: 3000,
      windowsHide: true,
    });
    return res.status === 0 && res.stdout.trim() === 'true';
  } catch {
    return false;
  }
}

function buildCodexArgs({ mode, cwd, worktree, resumeSessionId }) {
  const baseConfigArgs = [
    '-m',
    DEFAULT_MODEL,
    '-c',
    `model_reasoning_effort="${DEFAULT_REASONING_EFFORT}"`,
    '-c',
    `service_tier="${DEFAULT_SERVICE_TIER}"`,
    '-c',
    `approvals_reviewer="${DEFAULT_APPROVALS_REVIEWER}"`,
  ];

  const args = ['exec', ...baseConfigArgs, '--json', '--color', 'never'];

  if (mode === 'readonly') {
    args.push('-s', 'read-only');
  } else {
    // --approve-for-me already implies the workspace-write sandbox and conflicts with -s/--sandbox
    args.push('--approve-for-me');
  }

  if (cwd) {
    args.push('-C', cwd);
  }

  if (worktree) {
    args.push('--worktree');
  }

  if (cwd && !isInsideGitRepo(cwd)) {
    args.push('--skip-git-repo-check');
  }

  if (resumeSessionId) {
    args.push('resume', resumeSessionId);
  }

  return args;
}

function resolveCodexEntrypoint() {
  if (process.platform === 'win32') {
    const appData = process.env.APPDATA || path.join(os.homedir(), 'AppData', 'Roaming');
    const candidate = path.join(
      appData,
      'npm',
      'node_modules',
      '@openai',
      'codex',
      'bin',
      'codex.js',
    );
    if (fs.existsSync(candidate)) {
      return { command: process.execPath, prefixArgs: [candidate], shell: false };
    }
    return { command: 'cmd.exe', prefixArgs: ['/d', '/s', '/c', 'codex'], shell: false };
  }
  return { command: 'codex', prefixArgs: [], shell: false };
}

function spawnCodexProcess({ args, cwd, env, outputFile }) {
  const fullArgs = [...args, '-o', outputFile, '-'];
  const entry = resolveCodexEntrypoint();
  const child = spawn(entry.command, [...entry.prefixArgs, ...fullArgs], {
    cwd,
    env,
    shell: entry.shell,
    windowsHide: true,
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  return child;
}

function killProcessTree(pid) {
  if (!pid) return;
  try {
    if (process.platform === 'win32') {
      spawnSync('taskkill', ['/PID', String(pid), '/T', '/F'], {
        windowsHide: true,
        timeout: 5000,
      });
    } else {
      process.kill(-pid, 'SIGTERM');
    }
  } catch {
    try {
      process.kill(pid, 'SIGKILL');
    } catch {
      // ignore
    }
  }
}

function parseJsonlLine(line, task) {
  const trimmed = line.trim();
  if (!trimmed.startsWith('{')) return;
  let evt;
  try {
    evt = JSON.parse(trimmed);
  } catch {
    return;
  }

  // Capture session / thread id from various Codex JSONL event shapes
  const candidateSessionId =
    evt.thread_id ||
    evt.session_id ||
    evt.thread?.id ||
    evt.session?.id ||
    (evt.type === 'thread.started' ? evt.thread_id : null);
  if (candidateSessionId && !task.sessionId) {
    task.sessionId = String(candidateSessionId);
  }

  // Capture error messages
  if (
    evt.type === 'error' ||
    evt.type === 'turn.failed' ||
    evt.error ||
    evt.level === 'error'
  ) {
    const errText =
      (typeof evt.message === 'string' && evt.message) ||
      (typeof evt.error === 'string' && evt.error) ||
      (typeof evt.error?.message === 'string' && evt.error.message) ||
      JSON.stringify(evt);
    task.errors.push(errText);
  }

  // Capture assistant text fallback if -o file isn't written
  if (evt.type === 'item.completed' && evt.item?.type === 'agent_message' && evt.item?.text) {
    task.lastAgentMessage = evt.item.text;
  } else if (typeof evt.text === 'string' && evt.type?.includes('message')) {
    task.lastAgentMessage = evt.text;
  }
}

function startCodexTask({ prompt, cwd, mode = 'edit', worktree = false, resumeSessionId = null }) {
  ensureDirs();
  const limitState = loadLimitState();
  if (limitState.exhausted) {
    return {
      blocked: true,
      response: {
        ok: false,
        status: 'usage_limit_exhausted',
        fallback_to_antigravity: true,
        message:
          'Codex usage limit is currently marked exhausted. Do NOT retry Codex; handle this and subsequent tasks directly using Antigravity default workflow.',
        limit_state: limitState,
      },
    };
  }

  const resolvedCwd = cwd ? path.resolve(cwd) : process.cwd();
  if (!fs.existsSync(resolvedCwd)) {
    return {
      blocked: true,
      response: {
        ok: false,
        status: 'invalid_cwd',
        fallback_to_antigravity: false,
        message: `Working directory does not exist: ${resolvedCwd}`,
      },
    };
  }

  const dotEnv = loadDotEnvFile(DEFAULT_ENV_FILE);
  const childEnv = {
    ...process.env,
    ...dotEnv.vars,
  };

  const taskId = crypto.randomBytes(4).toString('hex');
  const outputFile = path.join(RUNS_DIR, `${taskId}.last.txt`);
  const args = buildCodexArgs({ mode, cwd: resolvedCwd, worktree, resumeSessionId });

  const task = {
    id: taskId,
    status: 'running',
    cwd: resolvedCwd,
    mode,
    worktree: Boolean(worktree),
    model: DEFAULT_MODEL,
    reasoningEffort: DEFAULT_REASONING_EFFORT,
    serviceTier: DEFAULT_SERVICE_TIER,
    envLoadedFrom: dotEnv.readable ? dotEnv.path : null,
    envKeysLoaded: dotEnv.keys,
    envWarning: dotEnv.error || (!dotEnv.exists ? `Env file not found: ${dotEnv.path}` : null),
    sessionId: resumeSessionId || null,
    startedAt: new Date().toISOString(),
    finishedAt: null,
    exitCode: null,
    outputFile,
    stdoutTail: [],
    stderrTail: [],
    errors: [],
    lastAgentMessage: '',
    finalMessage: '',
    usageLimitHit: false,
    limitState: null,
    child: null,
    donePromise: null,
    _resolveDone: null,
  };

  task.donePromise = new Promise((resolve) => {
    task._resolveDone = resolve;
  });

  const child = spawnCodexProcess({
    args,
    cwd: resolvedCwd,
    env: childEnv,
    outputFile,
  });
  task.child = child;
  tasks.set(taskId, task);

  // Feed prompt via stdin to avoid Windows shell escaping issues
  try {
    child.stdin.write(prompt, 'utf8');
    child.stdin.end();
  } catch (err) {
    task.errors.push(`stdin write error: ${err instanceof Error ? err.message : String(err)}`);
  }

  let stdoutBuf = '';
  child.stdout.setEncoding('utf8');
  child.stdout.on('data', (chunk) => {
    stdoutBuf += chunk;
    const lines = stdoutBuf.split(/\r?\n/);
    stdoutBuf = lines.pop() ?? '';
    for (const line of lines) {
      if (!line.trim()) continue;
      task.stdoutTail.push(line);
      if (task.stdoutTail.length > 60) task.stdoutTail.shift();
      parseJsonlLine(line, task);
    }
  });

  let stderrBuf = '';
  child.stderr.setEncoding('utf8');
  child.stderr.on('data', (chunk) => {
    stderrBuf += chunk;
    const lines = stderrBuf.split(/\r?\n/);
    stderrBuf = lines.pop() ?? '';
    for (const line of lines) {
      if (!line.trim()) continue;
      task.stderrTail.push(line);
      if (task.stderrTail.length > 60) task.stderrTail.shift();
    }
  });

  child.on('error', (err) => {
    task.errors.push(`spawn error: ${err.message}`);
  });

  child.on('close', (code) => {
    if (stdoutBuf.trim()) {
      task.stdoutTail.push(stdoutBuf.trim());
      parseJsonlLine(stdoutBuf, task);
    }
    if (stderrBuf.trim()) {
      task.stderrTail.push(stderrBuf.trim());
    }

    task.exitCode = code;
    task.finishedAt = new Date().toISOString();
    task.child = null;

    if (fs.existsSync(outputFile)) {
      try {
        task.finalMessage = fs.readFileSync(outputFile, 'utf8').trim();
      } catch {
        // ignore
      }
    }
    if (!task.finalMessage && task.lastAgentMessage) {
      task.finalMessage = task.lastAgentMessage;
    }

    const combinedForLimitCheck = [
      ...task.errors,
      ...task.stderrTail,
      ...task.stdoutTail,
      task.finalMessage,
    ].join('\n');

    const limitHit = detectUsageLimit(combinedForLimitCheck);
    if (limitHit && (code !== 0 || !task.finalMessage || task.errors.length > 0)) {
      task.usageLimitHit = true;
      task.status = 'usage_limit_exhausted';
      task.limitState = tripUsageLimit(limitHit.snippet);
    } else if (task.status === 'cancelled') {
      // keep cancelled status
    } else if (code === 0) {
      task.status = 'completed';
    } else {
      task.status = 'failed';
    }

    task._resolveDone?.(task);
  });

  return { blocked: false, task };
}

function summarizeTask(task, includeLogs = false) {
  const durationMs =
    (task.finishedAt ? Date.parse(task.finishedAt) : Date.now()) - Date.parse(task.startedAt);
  const summary = {
    ok: task.status === 'completed' || task.status === 'running',
    task_id: task.id,
    status: task.status,
    fallback_to_antigravity: task.usageLimitHit || task.status === 'usage_limit_exhausted',
    model: task.model,
    reasoning_effort: task.reasoningEffort,
    service_tier: task.serviceTier,
    cwd: task.cwd,
    mode: task.mode,
    worktree: task.worktree,
    session_id: task.sessionId,
    duration_sec: Math.round(durationMs / 100) / 10,
    exit_code: task.exitCode,
    env_loaded_from: task.envLoadedFrom,
    env_keys_loaded: task.envKeysLoaded,
  };

  if (task.envWarning) summary.env_warning = task.envWarning;
  if (task.finalMessage) summary.result = task.finalMessage;
  if (task.errors.length > 0) summary.errors = task.errors.slice(-10);
  if (task.usageLimitHit) {
    summary.limit_state = task.limitState;
    summary.message =
      'Codex hit usage limit. Circuit breaker is now active; handle this and remaining work directly using Antigravity default workflow.';
  }
  if (includeLogs) {
    summary.stderr_tail = task.stderrTail.slice(-20);
    summary.stdout_tail = task.stdoutTail.slice(-20);
  }
  return summary;
}

async function waitForTask(task, timeoutSeconds) {
  if (task.status !== 'running') {
    return task;
  }
  const ms = Math.max(0, Math.min(600, timeoutSeconds)) * 1000;
  if (ms === 0) return task;

  await Promise.race([
    task.donePromise,
    new Promise((resolve) => setTimeout(resolve, ms)),
  ]);
  return task;
}

// ---------------------------------------------------------------------------
// MCP Tool Definitions & Handlers
// ---------------------------------------------------------------------------

const TOOLS = [
  {
    name: 'codex_status',
    description:
      'Check Codex delegate configuration (model, reasoning effort, service tier, loaded .env proxy keys), usage limit circuit-breaker state, and active/recent tasks.',
    inputSchema: {
      type: 'object',
      properties: {},
      additionalProperties: false,
    },
  },
  {
    name: 'codex_dispatch',
    description:
      'Delegate a coding, analysis, or review task to local OpenAI Codex CLI (locked to gpt-6.3-astra medium, service_tier=default, with ~/.codex/.env proxy injected). Returns immediately or waits up to wait_seconds. If Codex usage limit is exhausted, returns fallback_to_antigravity=true.',
    inputSchema: {
      type: 'object',
      properties: {
        prompt: {
          type: 'string',
          description: 'Clear, self-contained task instructions for Codex.',
        },
        cwd: {
          type: 'string',
          description: 'Absolute path of the working directory for Codex.',
        },
        mode: {
          type: 'string',
          enum: ['edit', 'readonly'],
          description: 'Sandbox mode: "edit" (workspace-write + auto_review) or "readonly" (read-only). Default: "edit".',
        },
        worktree: {
          type: 'boolean',
          description: 'Run Codex inside a new managed Git worktree to isolate file edits. Default: false.',
        },
        wait_seconds: {
          type: 'number',
          description:
            'Optional seconds to wait synchronously before returning (0-300). Default: 15. If still running after wait_seconds, returns status="running" with task_id.',
        },
      },
      required: ['prompt', 'cwd'],
      additionalProperties: false,
    },
  },
  {
    name: 'codex_wait',
    description:
      'Wait for a running Codex task to finish (or inspect its current status and logs). Returns final result, session_id, and fallback_to_antigravity flag if usage limit was hit.',
    inputSchema: {
      type: 'object',
      properties: {
        task_id: {
          type: 'string',
          description: 'Task ID returned by codex_dispatch or codex_resume.',
        },
        timeout_seconds: {
          type: 'number',
          description: 'Max seconds to wait (0-600). Default: 120. Use 0 to poll without waiting.',
        },
        include_logs: {
          type: 'boolean',
          description: 'Include recent stdout/stderr lines. Default: false.',
        },
      },
      required: ['task_id'],
      additionalProperties: false,
    },
  },
  {
    name: 'codex_resume',
    description:
      'Send a follow-up prompt to an existing Codex session (by task_id or session_id) with the same locked model, proxy .env, and limit circuit breaker.',
    inputSchema: {
      type: 'object',
      properties: {
        prompt: {
          type: 'string',
          description: 'Follow-up instructions for Codex.',
        },
        task_id: {
          type: 'string',
          description: 'Previous task_id whose session_id should be resumed.',
        },
        session_id: {
          type: 'string',
          description: 'Explicit Codex session/thread ID (optional if task_id is provided).',
        },
        cwd: {
          type: 'string',
          description: 'Working directory (defaults to the previous task cwd if task_id is provided).',
        },
        mode: {
          type: 'string',
          enum: ['edit', 'readonly'],
          description: 'Sandbox mode. Default: "edit".',
        },
        wait_seconds: {
          type: 'number',
          description: 'Optional seconds to wait synchronously (0-300). Default: 15.',
        },
      },
      required: ['prompt'],
      additionalProperties: false,
    },
  },
  {
    name: 'codex_cancel',
    description: 'Cancel a running Codex task and terminate its process tree.',
    inputSchema: {
      type: 'object',
      properties: {
        task_id: {
          type: 'string',
          description: 'Task ID to cancel.',
        },
      },
      required: ['task_id'],
      additionalProperties: false,
    },
  },
  {
    name: 'codex_reset_limit',
    description:
      'Manually clear the Codex usage-limit circuit breaker once quota has refreshed (e.g., after 5h/weekly reset).',
    inputSchema: {
      type: 'object',
      properties: {},
      additionalProperties: false,
    },
  },
];

async function handleToolCall(name, args = {}) {
  switch (name) {
    case 'codex_status': {
      const dotEnv = loadDotEnvFile(DEFAULT_ENV_FILE);
      const limitState = loadLimitState();
      const taskList = Array.from(tasks.values())
        .slice(-10)
        .map((t) => ({
          task_id: t.id,
          status: t.status,
          mode: t.mode,
          cwd: t.cwd,
          session_id: t.sessionId,
          started_at: t.startedAt,
          finished_at: t.finishedAt,
        }));

      return {
        ok: true,
        config: {
          model: DEFAULT_MODEL,
          reasoning_effort: DEFAULT_REASONING_EFFORT,
          service_tier: DEFAULT_SERVICE_TIER,
          approvals_reviewer: DEFAULT_APPROVALS_REVIEWER,
          env_file: dotEnv.path,
          env_exists: dotEnv.exists,
          env_readable: dotEnv.readable,
          env_keys_loaded: dotEnv.keys,
          env_error: dotEnv.error,
        },
        limit_state: limitState,
        fallback_to_antigravity: Boolean(limitState.exhausted),
        tasks: taskList,
      };
    }

    case 'codex_dispatch': {
      const { prompt, cwd, mode = 'edit', worktree = false, wait_seconds = 15 } = args;
      if (!prompt || !cwd) {
        return { ok: false, error: 'Both "prompt" and "cwd" are required.' };
      }
      const started = startCodexTask({ prompt, cwd, mode, worktree });
      if (started.blocked) return started.response;
      await waitForTask(started.task, Math.min(300, Math.max(0, Number(wait_seconds) || 0)));
      return summarizeTask(started.task, started.task.status !== 'completed');
    }

    case 'codex_wait': {
      const { task_id, timeout_seconds = 120, include_logs = false } = args;
      const task = tasks.get(task_id);
      if (!task) {
        return { ok: false, error: `Unknown task_id: ${task_id}` };
      }
      await waitForTask(task, Math.min(600, Math.max(0, Number(timeout_seconds) || 0)));
      return summarizeTask(task, Boolean(include_logs) || task.status === 'failed' || task.usageLimitHit);
    }

    case 'codex_resume': {
      const { prompt, task_id, session_id, cwd, mode = 'edit', wait_seconds = 15 } = args;
      const prev = task_id ? tasks.get(task_id) : null;
      const resolvedSessionId = session_id || prev?.sessionId;
      const resolvedCwd = cwd || prev?.cwd;
      if (!resolvedSessionId) {
        return {
          ok: false,
          error: 'Could not determine session_id. Provide session_id or a task_id that has a session_id.',
        };
      }
      if (!resolvedCwd) {
        return { ok: false, error: 'Provide cwd or a previous task_id.' };
      }
      const started = startCodexTask({
        prompt,
        cwd: resolvedCwd,
        mode,
        worktree: false,
        resumeSessionId: resolvedSessionId,
      });
      if (started.blocked) return started.response;
      await waitForTask(started.task, Math.min(300, Math.max(0, Number(wait_seconds) || 0)));
      return summarizeTask(started.task, started.task.status !== 'completed');
    }

    case 'codex_cancel': {
      const { task_id } = args;
      const task = tasks.get(task_id);
      if (!task) {
        return { ok: false, error: `Unknown task_id: ${task_id}` };
      }
      if (task.status === 'running' && task.child) {
        task.status = 'cancelled';
        killProcessTree(task.child.pid);
      }
      return summarizeTask(task, false);
    }

    case 'codex_reset_limit': {
      const state = resetUsageLimit();
      return {
        ok: true,
        message: 'Codex usage-limit circuit breaker has been reset.',
        limit_state: state,
      };
    }

    default:
      throw new Error(`Unknown tool: ${name}`);
  }
}

// ---------------------------------------------------------------------------
// Minimal MCP JSON-RPC 2.0 stdio transport
// ---------------------------------------------------------------------------

function sendMessage(msg) {
  process.stdout.write(`${JSON.stringify(msg)}\n`);
}

function sendResult(id, result) {
  sendMessage({ jsonrpc: '2.0', id, result });
}

function sendError(id, code, message) {
  sendMessage({ jsonrpc: '2.0', id, error: { code, message } });
}

async function handleRequest(req) {
  const { id, method, params } = req;

  // Notifications have no id
  if (id === undefined || id === null) {
    return;
  }

  try {
    if (method === 'initialize') {
      const clientVersion = params?.protocolVersion || '2024-11-05';
      sendResult(id, {
        protocolVersion: clientVersion,
        capabilities: {
          tools: {},
        },
        serverInfo: SERVER_INFO,
      });
      return;
    }

    if (method === 'ping') {
      sendResult(id, {});
      return;
    }

    if (method === 'tools/list') {
      sendResult(id, { tools: TOOLS });
      return;
    }

    if (method === 'tools/call') {
      const toolName = params?.name;
      const toolArgs = params?.arguments || {};
      const payload = await handleToolCall(toolName, toolArgs);
      sendResult(id, {
        content: [
          {
            type: 'text',
            text: JSON.stringify(payload, null, 2),
          },
        ],
        isError: false,
      });
      return;
    }

    sendError(id, -32601, `Method not found: ${method}`);
  } catch (err) {
    sendError(id, -32603, err instanceof Error ? err.message : String(err));
  }
}

const rl = readline.createInterface({
  input: process.stdin,
  crlfDelay: Infinity,
});

rl.on('line', (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;
  let msg;
  try {
    msg = JSON.parse(trimmed);
  } catch {
    return;
  }
  handleRequest(msg);
});

rl.on('close', () => {
  for (const task of tasks.values()) {
    if (task.status === 'running' && task.child) {
      killProcessTree(task.child.pid);
    }
  }
  process.exit(0);
});
