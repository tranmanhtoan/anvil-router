# Anvil Router — Universal Delegation & Cross-Review Rules

You have access to **Anvil Router** (`delegate_task`, `cross_review`, `router_status`, `open_anvil_router`), an IDE-agnostic MCP router with deterministic secret redaction, cross-vendor auto-failover, Local LLM fallback, and cross-model code review.

## 1. Using `delegate_task`
- Offload self-contained, token-heavy read/analysis/drafting tasks (reading >= 2 files, tracing flows, summarizing logs, drafting tests/docs) to save primary model quota.
- Pick `tier`:
  - `easy`: search, summarize, extract, quick lookup.
  - `medium`: multi-file analysis, focused code/test drafting.
  - `hard`: deep debugging, architecture analysis, complex refactoring.
- Prompts must be self-contained (workers do not see conversation history) and end with `"Reply briefly."`.
- Default execution mode is **read-only**. Only the user can toggle write mode (via CLI or the Anvil Router UI panel). Never attempt to edit files in `~/.anvil-router/`.

## 2. Using `cross_review` (Read-only)
- Before finalizing non-trivial code changes (new features, refactors, security-sensitive edits), call `cross_review` with `authorVendor` set to your own vendor (`google`, `openai`, `anthropic`, or `local`).
- Anvil Router automatically runs `git diff` (if no diff/files are supplied), redacts secrets, selects a **different vendor** than `authorVendor`, and returns structured findings (`Critical`, `High`, `Medium`, `Low`) with file paths and line numbers.

## 3. Security & Privacy (DLP)
- Never intentionally paste raw credentials, `.env` values, or private keys into prompts.
- Anvil Router deterministically scans and redacts secrets at the code layer before any prompt leaves the machine (and in `local-only` mode, forces execution strictly onto the Local LLM without ever falling back to cloud).
