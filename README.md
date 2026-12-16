# Anvil Router

**Zero-dependency, IDE-agnostic MCP Agent Router** with **Deterministic Secret Redaction (DLP)**, **Cross-Vendor Auto-Failover**, **Local LLM Fallback**, and **Cross-Model Code Review**.

Works out of the box (Node.js 18+, **0 npm dependencies**) across **Antigravity (Desktop & IDE)**, **Cursor**, **Claude Code**, **Codex CLI**, and **Kiro**.

## Core Pillars

1. **IDE-Agnostic MCP Server + 1-Command Installer**:
   - Exposes `delegate_task`, `cross_review`, `router_status`, and `open_anvil_router` (zero-build MCP App UI panel on Antigravity) over standard JSON-RPC stdio.
   - Install into any supported IDE/CLI with `node bin/cli.mjs install <antigravity|cursor|claude-code|codex|kiro|all> [--apply]` (defaults to `--dry-run`).
2. **Deterministic Secret Redaction (DLP Firewall)**:
   - Scans prompts and diffs at the code layer *before* anything leaves the machine (PEM private keys, OpenAI/Anthropic/GitHub/AWS/Google/Stripe/Slack tokens, JWTs, Auth headers, DB URL passwords, `.env` secrets).
   - Modes: `redact` (default, replaces with `[REDACTED:TYPE#n]`), `local-only` (forces Local LLM strictly, never leaking to cloud), or `block`.
   - Raw secrets are never logged — only type, placeholder, and 8-char SHA-256 fingerprint.
3. **Cloud-First Auto-Failover + Local LLM Final Fallback**:
   - Ports Anvil's deterministic failure classifier (`UserError`, `Quota`, `RateLimited`, `AuthRequired`, `Transient`) and Health/Probation state machine (3 transient failures → down; 1 rate-limit/quota → immediate down with backoff; probation recovery).
   - Routes cloud-first (`codex` → `claude` → BYOK APIs) and falls back to Local LLM (auto-probes LM Studio `:1234`, Ollama `:11434`, vLLM `:8000`, oMLX `:8080`) when cloud hits 429/quota/network errors.
   - Enforces Anvil's privacy invariant: when `local` is explicitly selected or forced by DLP, it **never** fails over to cloud unless `allowLocalToCloudFailover: true`.
4. **Cross-Model Code Review (`cross_review`, Read-only)**:
   - Auto-collects `git diff HEAD`, runs DLP redaction, selects a **different vendor** than `authorVendor`, and returns structured findings (`Critical / High / Medium / Low`) with file paths and line numbers.

## Quick Start

```bash
# Check environment, CLIs, Local LLM servers, and DLP self-test
node bin/cli.mjs doctor

# Preview installation for all 5 IDEs/CLIs (dry-run by default)
node bin/cli.mjs install all

# Apply installation to specific target(s)
node bin/cli.mjs install antigravity cursor claude-code codex kiro --apply

# Run automated test suite
npm test
```

## CLI Controls

```bash
node bin/cli.mjs status
node bin/cli.mjs mode read-only          # default
node bin/cli.mjs mode write
node bin/cli.mjs dlp redact              # default
node bin/cli.mjs dlp local-only          # force Local LLM when secrets detected
node bin/cli.mjs dlp block               # hard-block on secrets
node bin/cli.mjs reset-health
node bin/cli.mjs test-dlp "API_KEY=sk-proj-1234567890abcdefghij1234"
```

## Roadmap

See [ROADMAP.md](./ROADMAP.md) for the v0.3 → v0.5 → v1.0 plan (hardening, zero-waste routing, safe autonomy, and lazy MCP gateway).
