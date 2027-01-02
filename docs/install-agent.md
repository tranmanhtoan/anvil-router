# Agent Install & Self-Fix Playbook — Anvil Router

Follow these steps in order to install, update, or troubleshoot **Anvil Router** safely for the user. This playbook works from any open IDE workspace or empty window without modifying the user's current project.

## Safety Rules (Mandatory)

- **NEVER ask the user to paste API keys, tokens, or secrets into chat.** Credentials are configured via environment variables or the OS Keychain (`security` on macOS, `secret-tool` on Linux).
- **NEVER modify or pollute the user's currently open project workspace.** When running outside the `anvil-router` repo, clone into an isolated directory (`~/.cache/anvil-router` on macOS/Linux or `%LOCALAPPDATA%\anvil-router` on Windows).
- **NEVER delete or overwrite `~/.anvil-router/config.json` or `ledger.jsonl`** — user settings and history are preserved across installs and upgrades.
- **NEVER edit `~/.anvil-router/` directly via shell hacks** — use `node bin/cli.mjs` commands only.
- **NEVER push commits or touch unrelated repositories.**

## Step-by-Step Installation

### Step 1 — Check Node.js (`>= 18`)

Run:

```sh
node -v
```

- Anvil Router has **0 npm dependencies** (no `npm install` needed).
- If `node` is missing or `< 18`, stop and give the user a short guide to install Node.js LTS (`https://nodejs.org/`, `brew install node`, or `winget install OpenJS.NodeJS.LTS`), then ask them to retry.

### Step 2 — Locate or Fetch Anvil Router

1. Check if `./package.json` in the current working directory declares `"name": "anvil-router"`. If yes, use this directory directly.
2. Otherwise, check if `~/.cache/anvil-router/package.json` (macOS/Linux) or `%LOCALAPPDATA%\anvil-router\package.json` (Windows) already exists:
   - If it exists, run `git -C <dir> pull --ff-only origin main` to update.
   - If not, clone cleanly:
     ```sh
     git clone --depth 1 https://github.com/tranmanhtoan/anvil-router.git ~/.cache/anvil-router
     ```
     *(Windows PowerShell: `git clone --depth 1 https://github.com/tranmanhtoan/anvil-router.git "$env:LOCALAPPDATA\anvil-router"`)*

### Step 3 — Run Diagnostics (`doctor`)

From the `anvil-router` directory, run:

```sh
node bin/cli.mjs doctor
```

Verify:
- DLP self-test passes.
- Note which backends are ready (`codex`, `claude`, `opencode`, Local LLM, or API keys) without printing any secret values.

### Step 4 — Install into Detected IDE(s)

1. Detect the user's IDE / CLI environment:
   - **Orca**: install directly via `orca plugin install https://github.com/tranmanhtoan/anvil-router.git` (or local path `orca plugin install <dir>`).
   - **Antigravity / Cursor / Claude Code / Codex CLI / Kiro**:
     - Preview first (default `--dry-run`): `node bin/cli.mjs install all`
     - Apply to the user's active IDE(s) (or `all` if requested):
       ```sh
       node bin/cli.mjs install antigravity --apply
       # or:
       node bin/cli.mjs install antigravity cursor claude-code codex kiro --apply
       ```
2. Verify status in `<10ms`:
   ```sh
   node bin/cli.mjs status --oneline
   ```

### Step 5 — Hand Off in 3 Short Steps

Reply concisely in the user's language (Vietnamese or English) with:
1. Which IDE(s) were installed and which backends are immediately ready.
2. How to reload/activate (e.g., reload plugins / restart IDE window).
3. How to see instant results (open the **Anvil Router** sidebar in Orca, call `open_anvil_router` in Antigravity, or run `anvil-router status --oneline`).

---

## Troubleshooting / Self-Fix Checklist

When the user asks to fix an issue:
1. Run `node bin/cli.mjs doctor` and `node bin/cli.mjs status --oneline` (never print secret values).
2. If a backend is stuck in cooldown after auth/rate-limit recovery, run `node bin/cli.mjs reset-health`.
3. If Antigravity is running an older copy, re-sync with `node bin/cli.mjs install antigravity --apply` and remind the user to toggle the plugin off/on.
4. Explain the root cause and fix in 2–3 plain sentences.
