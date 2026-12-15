# Codex Delegate Rules

- When delegating subtasks to the local Codex CLI, always use the `codex-delegate` MCP server tools (`codex_dispatch`, `codex_wait`, `codex_resume`, `codex_status`, `codex_cancel`, `codex_reset_limit`) instead of invoking `codex` directly via shell commands. This guarantees `~/.codex/.env` proxy injection, locked model settings (`gpt-6.3-astra`, `medium`, `service_tier="default"`), and usage-limit circuit breaking.
- **Usage-limit fallback**: If any `codex_*` tool returns `fallback_to_antigravity: true` or `status: "usage_limit_exhausted"`, immediately stop delegating to Codex, inform the user briefly that Codex quota is exhausted, and complete the current and all subsequent tasks using Antigravity's default workflow.
- Never call `codex_reset_limit` automatically after a usage-limit failure; only reset it when the user explicitly asks to re-enable Codex.
