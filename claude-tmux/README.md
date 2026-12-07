# claude-tmux

Status for [Claude Code](https://claude.com/claude-code) sessions running in tmux, in one Node script with no dependencies.

- **Status line** (inside Claude Code): git branch / worktree on the left; the session's model and the 5-hour, weekly and per-model (e.g. Fable) usage limits on the right.
- **Pane borders**: each Claude pane shows `● working`, `▲ needs you`, `◐ script`, `✔ done` or `○ idle`. The border turns red when the session needs you and cyan when it has finished.
- **Window list**: per-window counts such as `▲1 ✔2 ●3`.
- **`prefix + a`**: jump to the next session that needs you, or else the next one that finished.
- **`prefix + A`**: toggle an Agents panel on the left of the window listing its sessions, their running scripts and their subagents. Click a session, or use `j`/`k` + `Enter`, to go to it.

## Install

1. Copy the script:

   ```sh
   mkdir -p ~/.config/claude-tmux
   cp claude-tmux.mjs ~/.config/claude-tmux/
   ```

2. Use the `tmux.conf` at the root of this repo (the lines mentioning `claude-tmux` or `@claude_`). It calls Node at `/opt/homebrew/bin/node`; change that path if yours differs.

3. Add to `~/.claude/settings.json`:

   ```json
   {
     "statusLine": {
       "type": "command",
       "command": "/opt/homebrew/bin/node ~/.config/claude-tmux/claude-tmux.mjs statusline",
       "refreshInterval": 60
     },
     "hooks": {
       "SessionStart": [{ "hooks": [{ "type": "command", "command": "/opt/homebrew/bin/node ~/.config/claude-tmux/claude-tmux.mjs hook", "async": true }] }],
       "SubagentStart": [{ "hooks": [{ "type": "command", "command": "/opt/homebrew/bin/node ~/.config/claude-tmux/claude-tmux.mjs hook", "async": true }] }],
       "SubagentStop": [{ "hooks": [{ "type": "command", "command": "/opt/homebrew/bin/node ~/.config/claude-tmux/claude-tmux.mjs hook", "async": true }] }]
     }
   }
   ```

4. Reload tmux (`prefix + r`).

## Caveats

Session status is read from `~/.claude/sessions/*.json`, and the per-model limits from a headless `claude` usage request. Neither is a documented Claude Code interface, so an update may break them. State is cached in `~/.cache/claude-tmux/`.
