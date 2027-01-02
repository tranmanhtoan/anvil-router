# Anvil Router — Workspace Development Rules

## Reloading Changes in Antigravity
Antigravity runs Anvil Router from the installed plugin bundle at `~/.gemini/config/plugins/anvil-router`, NOT directly from this repo.

After editing code in `app/`, `bin/`, `src/`, `rules/`, `hooks.json`, `mcp_config.json`, or `plugin.json`:
1. Run `npm test` to verify all tests pass.
2. Sync the updated plugin bundle to Antigravity:
   ```bash
   node bin/cli.mjs install antigravity --apply
   ```
3. Call `open_anvil_router` (MCP tool) to render the updated panel immediately in Antigravity.
   - Note: `app/panel.html` reloads immediately on disk read; changes to `.mjs` files (`src/`, `bin/`) require restarting the Antigravity MCP server process (Antigravity restricts agents from toggling plugins programmatically). Always give the user the direct 1-click link `[Anvil Router](customization://anvil-router)` to toggle the plugin off/on live (no app restart needed).
