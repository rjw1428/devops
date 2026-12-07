#!/opt/homebrew/bin/node
// claude-tmux: usage limits bar + session status for Claude Code inside tmux.
//
//   statusline   Claude Code statusLine command: prints the model and 5h / weekly /
//                per-model usage, cached so every session shows the freshest value.
//   refresh-usage  Fetches the per-model weekly limits (e.g. Fable), which the
//                statusLine input lacks. Started by statusline when they are stale.
//   tmux         Same usage, formatted for a tmux status-left/right #(...) segment.
//   monitor      Live list of the Claude sessions in this tmux window. Click a
//                session, or j/k + Enter while the pane is focused, to go to it.
//   toggle [win] Open/close the monitor pane in a tmux window.
//   daemon       Publishes each session's state as tmux options, which the pane
//                borders and window list in tmux.conf display.
//   jump [pane]  Switch to the next session that is waiting on you or finished.
//   hook         Claude Code hook (SessionStart/SubagentStart/SubagentStop):
//                records subagents so the monitor can list them.
//
// Session status comes from ~/.claude/sessions/<pid>.json, which Claude Code
// maintains itself (status busy|shell|waiting|idle + the tmux pane it runs in).

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const SELF = fileURLToPath(import.meta.url);
const CACHE = path.join(os.homedir(), '.cache', 'claude-tmux');
const USAGE_FILE = path.join(CACHE, 'usage.json');
const SCOPED_FILE = path.join(CACHE, 'usage-scoped.json');
// Per-model limits are re-fetched this often while a session is working, and
// this often when every session is quiet (usage can't have moved much).
const SCOPED_REFRESH_MS = 3 * 60 * 1000;
const SCOPED_IDLE_REFRESH_MS = 30 * 60 * 1000;
const CLAUDE_BIN = [path.join(os.homedir(), '.local', 'bin', 'claude')].find((p) => fs.existsSync(p)) ?? 'claude';
const SUB_DIR = path.join(CACHE, 'subagents');
const PID_FILE = path.join(CACHE, 'daemon.pid');
const SESSIONS_DIR = path.join(os.homedir(), '.claude', 'sessions');
const MONITOR_WIDTH = 44;
// The monitor column never takes more than a third of a narrow window.
const monitorWidth = (windowWidth) => Math.min(MONITOR_WIDTH, Math.max(20, Math.floor(windowWidth / 3)));
const DONE_SUBAGENT_TTL_MS = 10 * 60 * 1000;

const readJson = (file) => {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return undefined;
  }
};

const writeJsonAtomic = (file, data) => {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(data));
  fs.renameSync(tmp, file);
};

const readStdin = () => {
  try {
    return JSON.parse(fs.readFileSync(0, 'utf8'));
  } catch {
    return {};
  }
};

const tmux = (...args) => execFileSync('tmux', args, { encoding: 'utf8' }).trimEnd();

// 75 -> "1m15s", 3900 -> "1h05m", 273600 -> "3d4h"
const duration = (seconds) => {
  const s = Math.max(0, Math.floor(seconds));
  if (s < 60) return `${s}s`;
  if (s < 3600) return `${Math.floor(s / 60)}m${String(s % 60).padStart(2, '0')}s`;
  if (s < 86400) return `${Math.floor(s / 3600)}h${String(Math.floor((s % 3600) / 60)).padStart(2, '0')}m`;
  return `${Math.floor(s / 86400)}d${Math.floor((s % 86400) / 3600)}h`;
};

// Coarser form for "time since" / "time until": no seconds past the first minute.
const roughDuration = (seconds) => {
  const s = Math.max(0, Math.floor(seconds));
  return s < 60 ? `${s}s` : s < 3600 ? `${Math.floor(s / 60)}m` : duration(s);
};

// ---------------------------------------------------------------- usage ----

const WINDOWS = [
  ['five_hour', '5h'],
  ['seven_day', 'wk'],
];

// Each session only knows the limits from its own last API response, so merge
// what this session reports into a shared cache: the window that resets later
// is the newer one, and within one window usage only goes up.
const mergeUsage = (incoming) => {
  const now = Date.now() / 1000;
  const cached = readJson(USAGE_FILE) ?? {};
  const merged = {};
  let changed = false;
  for (const [key] of WINDOWS) {
    const live = [cached[key], incoming?.[key]].filter(
      (w) => w && typeof w.used_percentage === 'number' && w.resets_at > now,
    );
    if (live.length === 0) continue;
    const best = live.reduce((a, b) => {
      if (Math.abs(a.resets_at - b.resets_at) < 60) return b.used_percentage > a.used_percentage ? b : a;
      return b.resets_at > a.resets_at ? b : a;
    });
    merged[key] = { used_percentage: best.used_percentage, resets_at: best.resets_at };
    if (best !== cached[key]) changed = true;
  }
  if (changed) writeJsonAtomic(USAGE_FILE, merged);
  return merged;
};

// Per-model weekly limits, e.g. [{ label: 'Fable', used_percentage: 92, resets_at }].
const scopedUsage = () => {
  const now = Date.now() / 1000;
  return (readJson(SCOPED_FILE)?.limits ?? []).filter((l) => typeof l.used_percentage === 'number' && l.resets_at > now);
};

// True when some Claude session is working, or has changed state since `since`.
const anySessionActiveSince = (since) => {
  try {
    return fs.readdirSync(SESSIONS_DIR).some((file) => {
      const session = readJson(path.join(SESSIONS_DIR, file));
      return session && (session.status === 'busy' || session.statusUpdatedAt > since);
    });
  } catch {
    return false;
  }
};

// Starts a background refresh-usage when the per-model limits are stale.
const refreshScopedIfStale = () => {
  const state = readJson(SCOPED_FILE) ?? {};
  const age = Date.now() - (state.attemptedAt ?? 0);
  if (age < SCOPED_REFRESH_MS) return;
  if (age < SCOPED_IDLE_REFRESH_MS && !anySessionActiveSince(state.attemptedAt ?? 0)) return;
  writeJsonAtomic(SCOPED_FILE, { ...state, attemptedAt: Date.now() }); // also stops other sessions starting one
  spawn(process.execPath, [SELF, 'refresh-usage'], { detached: true, stdio: 'ignore' }).unref();
};

// The statusLine input only carries the 5h and weekly windows. The per-model
// ones come from Claude Code's own usage report: a headless `claude` answers a
// get_usage control request without calling the model, so it costs no usage.
const refreshUsage = () => {
  const child = spawn(
    CLAUDE_BIN,
    ['-p', '--input-format', 'stream-json', '--output-format', 'stream-json', '--verbose', '--no-session-persistence', '--strict-mcp-config'],
    // No TMUX: this helper must not be listed as a session of some pane.
    { cwd: os.homedir(), stdio: ['pipe', 'pipe', 'ignore'], env: { ...process.env, TMUX: '', TMUX_PANE: '' } },
  );
  const finish = () => {
    child.kill();
    process.exit(0);
  };
  const epoch = (iso) => Math.floor(new Date(iso).getTime() / 1000);
  let buffer = '';
  child.stdout.on('data', (chunk) => {
    buffer += chunk;
    const lines = buffer.split('\n');
    buffer = lines.pop();
    for (const line of lines) {
      let limits;
      try {
        const message = JSON.parse(line);
        if (message.type !== 'control_response') continue;
        limits = message.response?.response?.rate_limits;
      } catch {
        continue;
      }
      if (limits) {
        const scoped = (limits.model_scoped ?? [])
          .filter((l) => typeof l.utilization === 'number' && l.resets_at)
          .map((l) => ({ label: l.display_name, used_percentage: l.utilization_precise ?? l.utilization, resets_at: epoch(l.resets_at) }));
        writeJsonAtomic(SCOPED_FILE, { attemptedAt: Date.now(), fetchedAt: Date.now(), limits: scoped });
        const windows = {};
        for (const [key] of WINDOWS) {
          const w = limits[key];
          if (w && typeof w.utilization === 'number' && w.resets_at) {
            windows[key] = { used_percentage: w.utilization_precise ?? w.utilization, resets_at: epoch(w.resets_at) };
          }
        }
        mergeUsage(windows);
      }
      finish();
    }
  });
  child.on('error', finish);
  child.on('exit', finish);
  child.stdin.write(`${JSON.stringify({ type: 'control_request', request_id: 'usage', request: { subtype: 'get_usage', skip_behaviors: true, detached: true } })}\n`);
  setTimeout(finish, 30000);
};

const usageLevel = (pct) => (pct >= 80 ? 'high' : pct >= 50 ? 'mid' : 'low');

// Columns Claude Code keeps for itself around the status line (2 each side).
const STATUSLINE_MARGIN = 4;

// Branch (or short sha when detached) of the checkout containing `dir`, plus the
// worktree's folder name when that checkout is a linked worktree.
const gitSegment = (dir) => {
  const git = (...args) =>
    execFileSync('git', ['-C', dir, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 1000 }).trim();
  try {
    const [gitDir, commonDir, top] = git('rev-parse', '--path-format=absolute', '--git-dir', '--git-common-dir', '--show-toplevel').split('\n');
    const branch = git('branch', '--show-current') || git('rev-parse', '--short', 'HEAD');
    return { branch, worktree: gitDir === commonDir ? undefined : path.basename(top) };
  } catch {
    return undefined; // not a git checkout
  }
};

const statusline = () => {
  const input = readStdin();
  const usage = mergeUsage(input.rate_limits);
  const cols = Number(process.env.COLUMNS) || 80;
  const color = { low: 32, mid: 33, high: 31 };
  const dim = (s) => `\x1b[2m${s}\x1b[0m`;
  const now = Date.now() / 1000;
  const clip = (s, max) => (s.length > max ? `${s.slice(0, max - 1)}…` : s);

  const git = gitSegment(input.workspace?.current_dir ?? input.cwd ?? process.cwd());
  const gitPart = git
    ? `\x1b[36m⎇ ${clip(git.branch, 32)}\x1b[0m${git.worktree ? `\x1b[35m ⧉ ${clip(git.worktree, 24)}\x1b[0m` : ''}`
    : dim('⎇ no repo');

  refreshScopedIfStale();
  const weekReset = usage.seven_day?.resets_at;
  const meters = [
    ...WINDOWS.filter(([key]) => usage[key]).map(([key, label]) => ({ label, ...usage[key], showReset: true })),
    // A per-model limit resets with the week, so its reset time would only repeat the weekly one.
    ...scopedUsage().map((l) => ({ ...l, label: clip(l.label, 12), showReset: !weekReset || Math.abs(l.resets_at - weekReset) > 300 })),
  ];
  const usagePart = ({ bars, resets }) => {
    if (meters.length === 0) return dim('usage: waiting for first response');
    return meters
      .map(({ label, used_percentage: pct, resets_at, showReset }) => {
        const paint = (s) => `\x1b[${color[usageLevel(pct)]}m${s}\x1b[0m`;
        const cells = 10;
        const filled = Math.min(cells, Math.round((pct / 100) * cells));
        const bar = bars ? ` ${paint('█'.repeat(filled))}${dim('░'.repeat(cells - filled))}` : '';
        const reset = resets && showReset ? dim(` ↻${roughDuration(resets_at - now)}`) : '';
        return `${label}${bar} ${paint(`${Math.round(pct)}%`)}${reset}`;
      })
      .join(dim(' │ '));
  };

  // This session's model, shown just left of the usage meters.
  const model = input.model?.display_name ?? input.model?.id;
  const modelPart = model ? `\x1b[38;5;215m${clip(model, 28)}\x1b[0m${dim(' │ ')}` : '';

  // Git on the left, model + usage pushed to the right edge. As the line gets
  // narrower: drop the bars, then the reset times, then the model.
  const visibleWidth = (s) => [...s.replace(/\x1b\[[0-9;]*m/g, '')].length;
  const gapFor = (right) => cols - STATUSLINE_MARGIN - visibleWidth(gitPart) - visibleWidth(right);
  const layouts = [
    modelPart + usagePart({ bars: true, resets: true }),
    modelPart + usagePart({ bars: false, resets: true }),
    modelPart + usagePart({ bars: false, resets: false }),
    usagePart({ bars: false, resets: false }),
  ];
  const rightPart = layouts.find((right) => gapFor(right) >= 3) ?? layouts.at(-1);
  const gap = gapFor(rightPart);
  console.log(gap >= 3 ? `${gitPart}${' '.repeat(gap)}${rightPart}` : `${gitPart}${dim(' │ ')}${rightPart}`);
};

const tmuxSegment = () => {
  const usage = mergeUsage();
  const color = { low: 'green', mid: 'yellow', high: 'red' };
  const parts = WINDOWS.filter(([key]) => usage[key]).map(([key, label]) => {
    const pct = usage[key].used_percentage;
    return `${label} #[fg=${color[usageLevel(pct)]}]${Math.round(pct)}%#[default]`;
  });
  const scoped = scopedUsage().map((l) => `${l.label} #[fg=${color[usageLevel(l.used_percentage)]}]${Math.round(l.used_percentage)}%#[default]`);
  console.log([...parts, ...scoped].join(' · '));
};

// ----------------------------------------------------------------- hook ----

const safeName = (id) => String(id).replace(/[^\w-]/g, '_');

const hook = () => {
  const input = readStdin();
  if (!input.session_id) return;
  const dir = path.join(SUB_DIR, safeName(input.session_id));

  if (input.hook_event_name === 'SessionStart') {
    // Subagents don't survive a restart/resume of their session.
    fs.rmSync(dir, { recursive: true, force: true });
    return;
  }
  if (!input.agent_id) return;
  const file = path.join(dir, `${safeName(input.agent_id)}.json`);

  if (input.hook_event_name === 'SubagentStart') {
    // Claude Code keeps each subagent's task description next to its transcript:
    // <session transcript minus .jsonl>/subagents/agent-<id>.meta.json
    const metaFile = input.transcript_path
      ? path.join(input.transcript_path.replace(/\.jsonl$/, ''), 'subagents', `agent-${input.agent_id}.meta.json`)
      : undefined;
    writeJsonAtomic(file, { type: input.agent_type || 'agent', startedAt: Date.now(), metaFile });
  } else if (input.hook_event_name === 'SubagentStop') {
    // Claude Code's internal helpers stop without ever announcing a start; skip those.
    const record = readJson(file);
    if (record) writeJsonAtomic(file, { ...record, endedAt: Date.now() });
  }
};

// ------------------------------------------------------------- sessions ----

const isAlive = (pid) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err.code === 'EPERM';
  }
};

// Live Claude sessions keyed by the tmux pane id (%N) they run in.
const sessionsByPane = () => {
  const byPane = new Map();
  let files = [];
  try {
    files = fs.readdirSync(SESSIONS_DIR).filter((f) => f.endsWith('.json'));
  } catch {
    return byPane;
  }
  for (const file of files) {
    const session = readJson(path.join(SESSIONS_DIR, file));
    const paneId = session?.tmux?.split('.').pop();
    if (!paneId?.startsWith('%') || !isAlive(session.pid)) continue;
    byPane.set(paneId, session);
  }
  return byPane;
};

const PANE_FORMAT = [
  '#{pane_id}',
  '#{window_id}',
  '#{session_name}',
  '#{window_index}',
  '#{pane_index}',
  '#{&&:#{pane_active},#{&&:#{window_active},#{session_attached}}}',
  '#{@claude_seen}',
  '#{@claude_state}',
  '#{@claude_badge}',
  '#{@claude_wbadge}',
  '#{window_width}',
  '#{pane_at_left}#{pane_at_top}#{pane_at_right}#{pane_at_bottom}',
  '#{pane_title}',
].join('\t');

// scope: '-a' for every pane on the server, or '-t', <pane> for that pane's window.
const listPanes = (...scope) => {
  const panes = new Map();
  for (const line of tmux('list-panes', ...scope, '-F', PANE_FORMAT).split('\n')) {
    const [id, window, session, windowIndex, index, focused, seen, state, badge, windowBadge, windowWidth, edges, ...title] = line.split('\t');
    const known = panes.get(id);
    if (known) {
      // A window linked into several sessions lists its panes once per session.
      known.focused ||= focused === '1';
      continue;
    }
    panes.set(id, {
      id,
      window,
      session,
      windowIndex: Number(windowIndex),
      index: Number(index),
      focused: focused === '1',
      seen: Number(seen) || 0,
      state,
      badge,
      windowBadge,
      windowWidth: Number(windowWidth),
      edges,
      title: title.join('\t'),
    });
  }
  return [...panes.values()];
};

// "[[dd-]hh:]mm:ss" (ps etime) -> seconds
const parseElapsed = (etime) => {
  const [clock, days] = etime.split('-').reverse();
  const [seconds = 0, minutes = 0, hours = 0] = clock.split(':').reverse().map(Number);
  return (Number(days) || 0) * 86400 + hours * 3600 + minutes * 60 + seconds;
};

// Shell commands each Claude process is running right now, keyed by its pid.
// Claude Code runs a Bash-tool command as a direct child shell that first
// sources a snapshot from ~/.claude/shell-snapshots and then evals the command.
// A session that is not mid-turn only has these for commands left running in
// the background.
const shellsByClaudePid = () => {
  const byPid = new Map();
  let listing;
  try {
    listing = execFileSync('ps', ['-axo', 'pid=,ppid=,etime=,command='], { encoding: 'utf8', maxBuffer: 32 * 1024 * 1024 });
  } catch {
    return byPid;
  }
  for (const line of listing.split('\n')) {
    const match = line.match(/^\s*\d+\s+(\d+)\s+(\S+)\s+(.*)$/);
    if (!match || !match[3].includes('/.claude/shell-snapshots/')) continue;
    const [, parent, etime, wrapper] = match;
    // ... && eval '<command>' < /dev/null && pwd -P >| <cwd file>
    const quoted = wrapper.match(/ eval '(.*?)(?:' < \/dev\/null|$)/)?.[1] ?? '';
    const command = quoted.replaceAll(`'"'"'`, "'").replace(/\\012/g, ' ').replace(/\s+/g, ' ').trim() || 'shell command';
    if (!byPid.has(Number(parent))) byPid.set(Number(parent), []);
    byPid.get(Number(parent)).push({ command, seconds: parseElapsed(etime) });
  }
  return byPid;
};

// busy | waiting | script | done | idle.
// "script": the turn is over but a shell command it started is still running.
// Claude Code records that as status "shell"; the process list adds which
// command and for how long.
// A finished session is "done" until its pane has been focused since it
// finished (@claude_seen, kept on the pane by the daemon).
const describe = (pane, session, now, shells) => {
  const changedAt = session.statusUpdatedAt ?? session.startedAt ?? now;
  const base = { changedAt, since: (now - changedAt) / 1000 };
  if (session.status === 'busy') return { ...base, state: 'busy' };
  if (session.status === 'waiting') return { ...base, state: 'waiting', waitingFor: session.waitingFor ?? 'input' };
  const running = shells.get(session.pid) ?? [];
  if (session.status === 'shell' || running.length) {
    const since = running.length ? Math.max(...running.map((script) => script.seconds)) : base.since;
    return { ...base, state: 'script', scripts: running, since };
  }
  return { ...base, state: pane.focused || pane.seen >= changedAt ? 'idle' : 'done' };
};

// --------------------------------------------------------------- daemon ----
// Publishes session state as tmux options so formats can show it:
//   pane   @claude_state   busy|waiting|script|done|idle  (drives pane-border-style)
//   pane   @claude_badge   styled " ● working 5m"     (appended to pane-border-format)
//   window @claude_wbadge  styled "▲1 ✔2 ●3 ◐1 "      (appended to window-status-format)

const BADGE_STYLE = { busy: 'fg=colour255', waiting: 'fg=colour196,bold', script: 'fg=colour177', done: 'fg=colour51,bold', idle: 'fg=colour245' };
const BADGE_ICON = { busy: '●', waiting: '▲', script: '◐', done: '✔', idle: '○' };

const paneBadge = (d) => {
  // Minute granularity: every change to a tmux option redraws the clients.
  const age = d.since >= 60 ? ` ${roughDuration(d.since)}` : '';
  const text = {
    busy: `working${age}`,
    waiting: `needs you: ${d.waitingFor}`.replace(/#/g, ''),
    script: `script${age}`,
    done: age ? `done${age} ago` : 'done',
    idle: 'idle',
  }[d.state];
  return `#[${BADGE_STYLE[d.state]}] ${BADGE_ICON[d.state]} ${text}#[default]`;
};

const windowBadge = (counts) =>
  ['waiting', 'done', 'busy', 'script']
    .filter((state) => counts[state])
    .map((state) => `#[${BADGE_STYLE[state]}]${BADGE_ICON[state]}${counts[state]}#[default] `)
    .join('');

const syncTmuxOptions = () => {
  const now = Date.now();
  const panes = listPanes('-a');
  const sessions = sessionsByPane();
  const shells = shellsByClaudePid();
  const commands = [];
  const setOption = (scope, target, name, current, value) => {
    if (current === value) return;
    commands.push(value === '' ? ['set-option', `${scope}u`, '-t', target, name] : ['set-option', scope, '-t', target, name, value]);
  };

  const windows = new Map();
  for (const pane of panes) {
    if (!windows.has(pane.window)) windows.set(pane.window, { current: pane.windowBadge, counts: {} });
    const session = sessions.get(pane.id);
    if (!session) {
      setOption('-p', pane.id, '@claude_state', pane.state, '');
      setOption('-p', pane.id, '@claude_badge', pane.badge, '');
      continue;
    }
    const d = describe(pane, session, now, shells);
    const { counts } = windows.get(pane.window);
    counts[d.state] = (counts[d.state] ?? 0) + 1;
    setOption('-p', pane.id, '@claude_state', pane.state, d.state);
    setOption('-p', pane.id, '@claude_badge', pane.badge, paneBadge(d));
    if (pane.focused && (d.state === 'idle' || d.state === 'script')) setOption('-p', pane.id, '@claude_seen', String(pane.seen), String(d.changedAt));
  }
  for (const [window, { current, counts }] of windows) {
    setOption('-w', window, '@claude_wbadge', current, windowBadge(counts));
  }

  if (commands.length === 0) return;
  try {
    tmux(...commands.flatMap((command, i) => (i ? [';', ...command] : command)));
  } catch {
    // a pane closed between listing and setting; the next pass catches up
  }
};

const runningDaemon = () => {
  const pid = Number(readJson(PID_FILE));
  if (!pid || !isAlive(pid)) return undefined;
  try {
    const command = execFileSync('ps', ['-p', String(pid), '-o', 'command='], { encoding: 'utf8' });
    return command.includes(`${path.basename(SELF)} daemon`) ? pid : undefined;
  } catch {
    return undefined;
  }
};

const ensureDaemon = () => {
  if (runningDaemon()) return;
  spawn(process.execPath, [SELF, 'daemon'], { detached: true, stdio: 'ignore' }).unref();
};

// Starting a daemon replaces the one already running, so reloading tmux.conf
// picks up a changed script.
const daemon = () => {
  const previous = runningDaemon();
  if (previous) process.kill(previous, 'SIGTERM');
  writeJsonAtomic(PID_FILE, process.pid);
  const pass = () => {
    try {
      syncTmuxOptions();
    } catch {
      process.exit(0); // tmux server is gone
    }
  };
  pass();
  setInterval(pass, 1000);
};

// ----------------------------------------------------------------- jump ----

// Switch to the next session that needs you; failing that, the next one that
// finished. Cycles through panes in session/window/pane order after `from`.
const jump = (from) => {
  ensureDaemon();
  const now = Date.now();
  const sessions = sessionsByPane();
  const shells = shellsByClaudePid();
  const panes = listPanes('-a').sort(
    (a, b) => a.session.localeCompare(b.session) || a.windowIndex - b.windowIndex || a.index - b.index,
  );
  const start = panes.findIndex((pane) => pane.id === from);
  const candidates = [...panes.slice(start + 1), ...panes.slice(0, start)]
    .filter((pane) => sessions.has(pane.id))
    .map((pane) => ({ pane, state: describe(pane, sessions.get(pane.id), now, shells).state }));
  const target = candidates.find((c) => c.state === 'waiting') ?? candidates.find((c) => c.state === 'done');
  if (target) tmux('switch-client', '-t', target.pane.id);
  else tmux('display-message', 'No Claude session is waiting or finished');
};

// -------------------------------------------------------------- monitor ----

const subagentsOf = (sessionId, now) => {
  const dir = path.join(SUB_DIR, safeName(sessionId));
  let files = [];
  try {
    files = fs.readdirSync(dir).filter((f) => f.endsWith('.json'));
  } catch {
    return [];
  }
  return files
    .map((f) => readJson(path.join(dir, f)))
    .filter((a) => a && (!a.endedAt || now - a.endedAt < DONE_SUBAGENT_TTL_MS))
    .sort((a, b) => (a.startedAt ?? 0) - (b.startedAt ?? 0));
};

// The task description given to a subagent ("Find the auth code"), once Claude
// Code has written its meta file.
const subagentDescriptions = new Map();
const describeSubagent = (agent) => {
  if (!agent.metaFile) return undefined;
  if (!subagentDescriptions.has(agent.metaFile)) {
    const description = readJson(agent.metaFile)?.description;
    if (!description) return undefined; // not written yet; look again next time
    subagentDescriptions.set(agent.metaFile, description);
  }
  return subagentDescriptions.get(agent.metaFile);
};

const pruneOldSubagentDirs = () => {
  const cutoff = Date.now() - 7 * 86400 * 1000;
  try {
    for (const name of fs.readdirSync(SUB_DIR)) {
      const dir = path.join(SUB_DIR, name);
      if (fs.statSync(dir).mtimeMs < cutoff) fs.rmSync(dir, { recursive: true, force: true });
    }
  } catch {
    // nothing recorded yet
  }
};

const SPINNER = ['⠋', '⠙', '⠹', '⠸', '⠼', '⠴', '⠦', '⠧', '⠇', '⠏'];
const sgr = (code) => (s) => `\x1b[${code}m${s}\x1b[0m`;
const style = { dim: sgr(2), bold: sgr(1), reverse: sgr(7), yellow: sgr(33), green: sgr(32), magenta: sgr('1;35'), violet: sgr('38;5;177') };

const truncate = (text, width) => {
  const chars = [...text];
  return chars.length <= width ? text : `${chars.slice(0, Math.max(0, width - 1)).join('')}…`;
};

// A line is a list of [text, paint?] segments, clipped to `width` so it never wraps.
const fitLine = (segments, width) => {
  let room = width;
  let out = '';
  for (const [text, paint] of segments) {
    if (room <= 0) break;
    const clipped = truncate(String(text), room);
    room -= [...clipped].length;
    out += paint ? paint(clipped) : clipped;
  }
  return out;
};

const monitor = () => {
  const ownPane = process.env.TMUX_PANE;
  if (!ownPane) {
    console.error('claude-tmux monitor must run inside a tmux pane');
    process.exit(1);
  }
  ensureDaemon();
  pruneOldSubagentDirs();
  let tick = 0;
  let lastWindowWidth;
  let selected; // pane id of the session under the cursor
  let listed = []; // pane ids of the sessions shown, top to bottom
  let rowPanes = []; // screen row -> pane id
  let scroll = 0;

  const render = () => {
    const now = Date.now();
    const width = process.stdout.columns || MONITOR_WIDTH;
    let panes;
    try {
      panes = listPanes('-t', ownPane);
    } catch {
      process.exit(0); // our pane or the tmux server is gone
    }

    // When the window changes size (another client attaches), re-fit our column,
    // as long as we are still the full-height column on the left.
    const own = panes.find((pane) => pane.id === ownPane);
    if (own && own.windowWidth !== lastWindowWidth) {
      const fitted = monitorWidth(own.windowWidth);
      if (lastWindowWidth !== undefined && own.edges === '1101' && width !== fitted) {
        try {
          tmux('resize-pane', '-t', ownPane, '-x', String(fitted));
        } catch {
          // layout won't allow it; keep the current width
        }
      }
      lastWindowWidth = own.windowWidth;
    }

    const sessions = sessionsByPane();
    const shells = shellsByClaudePid();
    const spin = SPINNER[tick++ % SPINNER.length];
    const focused = own?.focused ?? false;
    const blocks = [];
    const counts = {};

    for (const pane of panes) {
      const session = sessions.get(pane.id);
      if (!session) continue;
      const d = describe(pane, session, now, shells);
      counts[d.state] = (counts[d.state] ?? 0) + 1;
      // Claude titles its pane "<glyph> <topic>"; fall back to the session name.
      const label = pane.title.replace(/^[^\p{L}\p{N}]+/u, '') || session.name || path.basename(session.cwd ?? '');

      const [icon, paint, detail] = {
        busy: [spin, style.yellow, `working ${duration(d.since)}`],
        waiting: ['●', style.magenta, `needs you: ${d.waitingFor} · ${roughDuration(d.since)}`],
        script: ['◐', style.violet, d.scripts?.length > 1 ? `${d.scripts.length} scripts running` : 'script running'],
        done: ['✔', style.green, `done ${roughDuration(d.since)} ago`],
        idle: ['○', style.dim, `idle ${roughDuration(d.since)}`],
      }[d.state];

      const lines = [
        [[' '], [icon, paint], [' '], [pane.index, style.bold], [' '], [label]],
        [['     '], [detail, paint]],
      ];
      for (const script of d.scripts ?? []) {
        lines.push([['     '], ['↳ ', style.dim], [`${duration(script.seconds)} `, style.violet], [script.command]]);
      }
      for (const agent of subagentsOf(session.sessionId, now)) {
        // Time first, so a long description is what gets clipped.
        const description = describeSubagent(agent);
        const what = [[description ?? agent.type], ...(description ? [[` · ${agent.type}`, style.dim]] : [])];
        lines.push(
          agent.endedAt
            ? [['     '], ['↳ ', style.dim], ['✔ ', style.green], [`${roughDuration((now - agent.endedAt) / 1000)} ago `, style.dim], ...what]
            : [['     '], ['↳ ', style.dim], [`${spin} ${duration((now - agent.startedAt) / 1000)} `, style.yellow], ...what],
        );
      }
      lines.push([]);
      blocks.push({ pane: pane.id, lines });
    }

    listed = blocks.map((block) => block.pane);
    if (!listed.includes(selected)) selected = listed[0];
    // The cursor only shows while this pane has the keyboard.
    const current = blocks.find((block) => focused && block.pane === selected);
    if (current) {
      const [, icon, , index, , label] = current.lines[0];
      current.lines[0] = [['▸', style.bold], icon, [' '], index, [' '], [label[0], style.reverse]];
    }

    const summary = [
      counts.busy && [`${counts.busy} working`, style.yellow],
      counts.waiting && [`${counts.waiting} waiting`, style.magenta],
      counts.script && [`${counts.script} script`, style.violet],
      counts.done && [`${counts.done} done`, style.green],
      counts.idle && [`${counts.idle} idle`, style.dim],
    ].filter(Boolean).flatMap((part, i) => (i ? [[' · ', style.dim], part] : [part]));
    const header = [[[' '], ['AGENTS', style.bold], ['  '], ...summary], []];
    const footer = focused ? [[[' j/k move · enter focus · q close', style.dim]]] : [];

    // Body rows, each remembering which session it belongs to (for clicks),
    // scrolled just enough to keep the selected session in view.
    const body = blocks.flatMap((block) => block.lines.map((line) => ({ line, pane: block.pane })));
    if (body.length === 0) body.push({ line: [[' No Claude sessions in this window', style.dim]] });
    const rows = process.stdout.rows || header.length + body.length + footer.length;
    const room = Math.max(1, rows - header.length - footer.length);
    const first = body.findIndex((row) => row.pane === selected);
    const last = body.findLastIndex((row) => row.pane === selected);
    if (first >= 0) scroll = Math.max(Math.min(scroll, first), last + 1 - room);
    scroll = Math.max(0, Math.min(scroll, body.length - room));
    const visible = body.slice(scroll, scroll + room);

    rowPanes = [...header.map(() => undefined), ...visible.map((row) => row.pane)];
    const frame = [...header, ...visible.map((row) => row.line)];
    if (footer.length) frame.push(...Array.from({ length: room - visible.length }, () => []), ...footer);
    process.stdout.write(`\x1b[H${frame.map((line) => `${fitLine(line, width)}\x1b[K`).join('\n')}\x1b[J`);
  };

  const quit = () => {
    process.stdout.write('\x1b[?1000l\x1b[?1006l\x1b[?25h');
    process.exit(0);
  };
  const focusPane = (pane) => {
    try {
      tmux('select-pane', '-t', pane);
    } catch {
      // the pane closed since the last render
    }
  };
  const moveSelection = (delta) => {
    const at = listed.indexOf(selected);
    if (at >= 0) selected = listed[Math.max(0, Math.min(listed.length - 1, at + delta))];
  };
  const keys = {
    j: () => moveSelection(1),
    k: () => moveSelection(-1),
    '\x1b[B': () => moveSelection(1),
    '\x1b[A': () => moveSelection(-1),
    '\x1bOB': () => moveSelection(1),
    '\x1bOA': () => moveSelection(-1),
    g: () => moveSelection(-Infinity),
    G: () => moveSelection(Infinity),
    '\r': () => selected && focusPane(selected),
    l: () => selected && focusPane(selected),
    q: quit,
    '\x03': quit,
  };
  // SGR mouse report, arrow keys, or a single key.
  const INPUT = /\x1b\[<(\d+);(\d+);(\d+)([Mm])|\x1b[\[O][AB]|[\s\S]/g;
  const onInput = (chunk) => {
    for (const [token, button, , row, action] of chunk.toString().matchAll(INPUT)) {
      if (button === undefined) {
        keys[token]?.();
      } else if (button === '0' && action === 'M') {
        // left click: focus the session on that row
        const pane = rowPanes[Number(row) - 1];
        if (pane) {
          selected = pane;
          focusPane(pane);
        }
      }
    }
    render();
  };

  process.on('SIGINT', quit);
  process.on('SIGTERM', quit);
  process.on('SIGHUP', quit);
  process.stdout.on('resize', render);
  if (process.stdin.isTTY) {
    process.stdin.setRawMode(true);
    process.stdin.on('data', onInput);
  }
  // hide cursor, clear, report mouse clicks (SGR coordinates)
  process.stdout.write('\x1b[?25l\x1b[2J\x1b[?1000h\x1b[?1006h');
  render();
  setInterval(render, 1000);
};

const toggle = (target) => {
  const window = target || tmux('display-message', '-p', ...(process.env.TMUX_PANE ? ['-t', process.env.TMUX_PANE] : []), '#{window_id}');
  const existing = tmux('list-panes', '-t', window, '-F', '#{pane_id} #{@claude_agents}')
    .split('\n')
    .filter((line) => line.endsWith(' 1'))
    .map((line) => line.split(' ')[0]);
  if (existing.length) {
    for (const pane of existing) tmux('kill-pane', '-t', pane);
    return;
  }
  // Full-height column on the left, without stealing focus.
  const width = monitorWidth(Number(tmux('display-message', '-p', '-t', window, '#{window_width}')));
  const pane = tmux(
    'split-window', '-d', '-f', '-h', '-b', '-l', String(width), '-t', window, '-P', '-F', '#{pane_id}',
    `${JSON.stringify(process.execPath)} ${JSON.stringify(SELF)} monitor`,
  );
  tmux('set-option', '-p', '-t', pane, '@claude_agents', '1');
  tmux('select-pane', '-t', pane, '-T', 'Agents');
};

const commands = { statusline, 'refresh-usage': refreshUsage, tmux: tmuxSegment, hook, daemon, jump, monitor, toggle };
const [command, ...args] = process.argv.slice(2);
if (!commands[command]) {
  console.error(`usage: claude-tmux.mjs <${Object.keys(commands).join('|')}>`);
  process.exit(1);
}
commands[command](...args);
