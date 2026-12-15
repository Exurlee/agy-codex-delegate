---
name: codex-delegate
description: Delegate scoped coding, debugging, refactoring, or code review tasks to the local OpenAI Codex CLI via the codex-delegate MCP server, with automatic fallback to Antigravity default workflow on usage limits.
---

# Codex Delegate Skill

Use the `codex-delegate` MCP tools to offload scoped engineering subtasks to the local OpenAI Codex CLI (`gpt-6.3-astra`, `model_reasoning_effort="medium"`, `service_tier="default"`, proxy loaded from `~/.codex/.env`).

## When to Delegate to Codex
- **Good fits**: Well-scoped feature implementation, multi-file refactors, bug investigation/fixes, test authoring, and independent second-opinion code reviews (`mode: "readonly"`).
- **Keep in Antigravity**: Quick 1–2 file edits, pure Q&A, browser/UI tasks, or any time Codex is in usage-limit fallback state.

## Workflow

1. **Check status first (optional on first use)**
   - Call `codex_status` to confirm `fallback_to_antigravity` is `false` and `~/.codex/.env` was loaded.
   - If `fallback_to_antigravity` is `true`, **do not call `codex_dispatch`** — proceed directly with Antigravity's default tools.

2. **Dispatch with a self-contained brief**
   - Call `codex_dispatch` with:
     - `cwd`: Absolute path of the target repository/directory.
     - `mode`: `"readonly"` for reviews/analysis, `"edit"` for implementation/fixes.
     - `worktree`: `true` if you want to isolate Codex's edits from your current working tree.
     - `wait_seconds`: `15` (default) for quick tasks; if `status` returns `"running"`, follow up with `codex_wait`.
     - `prompt`: Include exact goal, relevant file paths, constraints, and verification commands (e.g. test/build commands) so Codex does not guess.

3. **Wait & review results**
   - If `codex_dispatch` returns `status: "running"`, call `codex_wait(task_id, timeout_seconds=120)`.
   - After Codex completes (`status: "completed"`), review the summary and inspect modified files or `git diff` before reporting done to the user.
   - Use `codex_resume(task_id, prompt)` for follow-up fixes on the same session.

4. **Automatic Fallback on Usage Limit**
   - If any `codex_*` tool returns `fallback_to_antigravity: true` or `status: "usage_limit_exhausted"`:
     1. **Immediately stop calling Codex** for this and subsequent tasks.
     2. Briefly notify the user that Codex hit its usage limit and you have switched back to Antigravity's default workflow.
     3. Complete the task yourself using Antigravity's standard tools.
   - Only call `codex_reset_limit` when the user explicitly indicates their Codex quota has refreshed or asks to retry Codex.
