# Anvil Router

**Zero-dependency, IDE-agnostic MCP Agent Router** with **Deterministic Secret Redaction (DLP)**, **Cross-Vendor Auto-Failover**, **Local LLM Fallback**, and **Cross-Model Code Review**.

Works out of the box (Node.js 18+, **0 npm dependencies**) across **Orca** (native Orca Plugin v2 with sidebar panel, status bar, hooks & auto-registered MCP), **Antigravity (Desktop & IDE)**, **Cursor**, **Claude Code**, **Codex CLI**, and **Kiro**.

## Install in Orca

Install directly from **Settings → Plugins** in [Orca](https://orca.dev) (search **Anvil Router**) or via CLI:

```bash
orca plugin install https://github.com/tranmanhtoan/anvil-router.git
```

The Orca plugin bundles:
- Auto-registered **`anvil-router`** stdio MCP server (`delegate_task`, `cross_review`, `sidekick_fanout`, `anvil_rewind`, `router_status`, `task_status`, `task_result`)
- Native **Anvil Router** sidebar panel (Overview, Backends, Cross-Review & Shadow Checkpoints, Security & Ledger) + Status Bar item
- Live Orca hooks (`agent.tool.before`, `agent.tool.after`, `agent.prompt.before`) for deterministic DLP secret redaction, prompt-injection alerts, and `.anvil-policy.json` enforcement

## Core Pillars

1. **IDE-Agnostic MCP Server, Lazy MCP Gateway & 1-Command Installer**:
   - Exposes `delegate_task` (with `isolation: "worktree"`, `loop`, `async`), `cross_review` (`single` & `consensus`), `sidekick_fanout`, `anvil_rewind`, `task_status`/`task_result`, `router_status`, opt-in Lazy MCP Proxy (`search_tools`/`describe_tool`/`call_tool`), and `open_anvil_router` (read-only MCP App UI) over standard JSON-RPC stdio.
   - Change security settings in the trusted Orca panel or CLI. MCP cannot change settings or install extensions.
   - MCP verification loops are disabled by default. To opt in, add `"allowedVerifyCommands": ["npm test"]` to the local router config. Only allow commands you trust in the selected workspace, including any scripts they run. Exact matches still pass through the config guard, repo policy and configured sandbox mode.
   - Install into any supported IDE/CLI with `node bin/cli.mjs install <antigravity|cursor|claude-code|codex|kiro|all> [--apply]` (defaults to `--dry-run`).
2. **Bidirectional DLP Firewall, Repo Policy & OS-Kernel Sandboxing**:
   - Scans outbound prompts/diffs (with optional in-RAM AES-256-GCM local rehydration) and inbound outputs (`PostToolUse` secret + prompt-injection guard).
   - Enforces `.anvil-policy.json` (`denyPaths`, `localOnlyPaths`, `denyCommands`), SHA-256 hook trust (`anvil-router trust`), OS-kernel sandboxing (macOS `sandbox-exec` / Linux `bwrap`), and OS Keychain secret lookup.
3. **Auto-Routing, Prompt-Cache Affinity & Local LLM Fallback**:
   - Quota-aware `reserveGuard`, sticky prefix affinity, Beta Thompson Sampling, ACI diff compaction + git-tree local response cache, and Local LLM final fallback (`allowLocalToCloudFailover: false`).
4. **Cross-Model Review & Safe Autonomy**:
   - Auto-collects `git diff HEAD`, injects `.cursor/BUGBOT.md` / `BUGBOT.md` rubrics, supports 2-vendor + 3rd-arbiter `consensus` mode, shadow git checkpoints (`anvil-router rewind`), and worktree isolation.

## Install on a New Machine

Requires **Node.js 18+** (no `npm install` needed — 0 dependencies):

```bash
git clone https://github.com/tranmanhtoan/anvil-router.git
cd anvil-router

# Verify environment, CLIs, Local LLM servers, and DLP self-test
node bin/cli.mjs doctor

# Preview installation (dry-run by default)
node bin/cli.mjs install all

# Apply installation to Antigravity and/or other IDEs/CLIs
node bin/cli.mjs install antigravity --apply
# or all 5 targets:
node bin/cli.mjs install antigravity cursor claude-code codex kiro --apply

# Optional: expose `anvil-router` command globally
npm link
```

Reload your IDE window (or reload plugins in Antigravity) after installing.

## Update

```bash
cd anvil-router
git pull origin main
```

- **Antigravity**: re-run `node bin/cli.mjs install antigravity --apply` (Antigravity loads a synced copy from `~/.gemini/config/plugins/anvil-router`), then reload Antigravity.
- **Cursor / Claude Code / Codex CLI / Kiro**: configs point directly to `bin/mcp-server.mjs` in this repo — just restart the IDE/CLI after `git pull`.
- Your local settings and ledger in `~/.anvil-router/` are preserved across updates.

Run the test suite anytime to verify:

```bash
npm test
```

## CLI Controls

```bash
node bin/cli.mjs status --oneline        # <10ms cached status capsule
node bin/cli.mjs mode read-only          # default
node bin/cli.mjs mode write
node bin/cli.mjs dlp redact              # default
node bin/cli.mjs dlp local-only          # force Local LLM when secrets detected
node bin/cli.mjs dlp block               # hard-block on secrets
node bin/cli.mjs sandbox auto            # auto | off | required
node bin/cli.mjs proxy enable            # enable opt-in Lazy MCP Multiplexer
node bin/cli.mjs proxy import all        # import stdio MCP servers from IDEs
node bin/cli.mjs trust                   # trust repo-local hook fingerprints
node bin/cli.mjs rewind --list           # list/rewind shadow git checkpoints
node bin/cli.mjs reset-health
node bin/cli.mjs test-dlp "API_KEY=sk-proj-1234567890abcdefghij1234"
```

## Roadmap

See [ROADMAP.md](./ROADMAP.md) for the v0.3 → v0.5 → v1.0 plan (hardening, zero-waste routing, safe autonomy, and lazy MCP gateway).
