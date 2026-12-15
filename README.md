# codex-delegate

An [Antigravity](https://antigravity.google) plugin that delegates scoped coding, debugging, refactoring, and code review subtasks to the local OpenAI Codex CLI via a zero-dependency Node.js MCP server.

## Features

- **Zero dependencies**: Pure Node.js ESM (`node` v20+), no `npm install` required.
- **Automatic `.env` proxy injection**: Loads `~/.codex/.env` before spawning `codex exec` (e.g. `HTTP_PROXY`, `HTTPS_PROXY`, `NO_PROXY`).
- **Locked model & standard tier**: Defaults to `gpt-6.3-astra`, `model_reasoning_effort="medium"`, `service_tier="default"`, and `approvals_reviewer="auto_review"`.
- **Safe edit & readonly modes**:
  - `edit`: uses `--approve-for-me` (`workspace-write` sandbox + automatic review).
  - `readonly`: uses `-s read-only`.
  - Optional `worktree: true` to isolate edits in a managed Git worktree.
- **Usage-limit circuit breaker**: Detects 5h / weekly usage limit or rate-limit errors, persists cooldown state, and returns `fallback_to_antigravity: true` so Antigravity immediately takes over remaining work.

## Prerequisites

- **Node.js** v20+
- **OpenAI Codex CLI** (`npm i -g @openai/codex`, authenticated via `codex login`)
- *(Optional)* Proxy variables in `~/.codex/.env` (if you don't need a proxy, the file is optional)

## Installation

Clone or copy this repository into your Antigravity plugins directory:

**Windows (PowerShell):**
```powershell
git clone https://github.com/Exurlee/agy-codex-delegate.git "$env:USERPROFILE\.gemini\config\plugins\codex-delegate"
```

**macOS / Linux:**
```bash
git clone https://github.com/Exurlee/agy-codex-delegate.git ~/.gemini/config/plugins/codex-delegate
```

Antigravity discovers the plugin automatically (no config edits needed). Open a new conversation and ask:
> Check Codex delegate status

## MCP Tools

| Tool | Description |
|---|---|
| `codex_status` | Show locked model config, loaded `.env` keys, limit state, and recent tasks |
| `codex_dispatch` | Start a Codex subtask (`edit` or `readonly`, optional `worktree`, configurable `wait_seconds`) |
| `codex_wait` | Wait for a running task to finish or inspect its logs |
| `codex_resume` | Send a follow-up prompt to an existing Codex `session_id` / `task_id` |
| `codex_cancel` | Cancel a running task and terminate its process tree |
| `codex_reset_limit` | Manually clear the usage-limit circuit breaker after quota resets |

## Optional Configuration Overrides

You can override defaults by adding an `env` block in `mcp_config.json`:

- `CODEX_DELEGATE_MODEL` (default: `gpt-6.3-astra`)
- `CODEX_DELEGATE_REASONING_EFFORT` (default: `medium`)
- `CODEX_DELEGATE_SERVICE_TIER` (default: `default`)
- `CODEX_DELEGATE_APPROVALS_REVIEWER` (default: `auto_review`)
- `CODEX_DELEGATE_ENV_FILE` (default: `~/.codex/.env`)
- `CODEX_DELEGATE_COOLDOWN_MS` (default: `1800000`, 30 minutes)
