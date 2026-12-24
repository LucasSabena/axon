const quote = (s: string) => `'${s.replace(/'/g, `'"'"'`)}'`;

// AXON terminals live on their own tmux server (socket "axon"), so its
// settings never touch the user's personal tmux sessions. tmux is only the
// persistence layer here: no prefix key, no status bar, no alternate screen —
// scrollback, selection, search and copy belong to the browser terminal.
// AXON_TERM_SOCKET isolates local QA servers from the production sessions.
export const TERM_SOCKET = /^[a-zA-Z0-9_-]{1,40}$/.test(process.env.AXON_TERM_SOCKET || '') ? process.env.AXON_TERM_SOCKET! : 'axon';
export const TMUX = `tmux -L ${TERM_SOCKET}`;

export const TMUX_CONF = [
  'set -g prefix None',
  'unbind-key -a -T prefix',
  'set -g status off',
  'set -g mouse off',
  'set -g history-limit 50000',
  'set -g escape-time 10',
  'set -g default-terminal tmux-256color',
  'set -g focus-events on',
  'set -g set-clipboard on',
  'set -g allow-passthrough on',
  'set -g allow-rename off',
  'set -g set-titles on',
  "set -g set-titles-string '#{pane_current_command}'",
  'set -g bell-action any',
  'set -g visual-bell off',
  'set -g window-size latest',
  'set -g aggressive-resize on',
  'set -g detach-on-destroy on',
  // The first bridge starts the server; its tab marker must not leak to shells.
  'set-environment -gu AXONTERM',
  // xterm.js understands truecolor, OSC 8 links, synchronized output and
  // OSC 52. Without smcup/rmcup tmux scrolls the real terminal, so lines go
  // to the browser's own scrollback.
  "set -as terminal-features ',xterm-256color:RGB:hyperlinks:sync:clipboard:strikethrough:usstyle:overline:ccolour:cstyle:focus'",
  "set -as terminal-overrides ',xterm-256color:smcup@:rmcup@'",
].join('\n') + '\n';

// Shell integration, sourced once when a session is created. Prompts report
// the cwd (OSC 7) and long commands report their end (OSC 777) through tmux
// passthrough, so the browser can label tabs and notify.
export const SHELL_RC = [
  '[ -f "$HOME/.bashrc" ] && . "$HOME/.bashrc"',
  'command rm -f -- "${BASH_SOURCE[0]}"',
  "__axon_osc() { if [ -n \"$TMUX\" ]; then printf '\\ePtmux;\\e\\e]%s\\a\\e\\\\' \"$1\"; else printf '\\e]%s\\a' \"$1\"; fi; }",
  '__axon_preexec() {',
  '  [ -n "$COMP_LINE" ] && return',
  '  case "$BASH_COMMAND" in __axon_*) return ;; esac',
  '  [ -z "$__axon_t0" ] && { __axon_t0=$SECONDS; __axon_cmd=$BASH_COMMAND; }',
  '}',
  '__axon_prompt() {',
  '  local s=$?',
  '  if [ -n "$__axon_t0" ]; then',
  '    local d=$((SECONDS - __axon_t0)) c=${__axon_cmd//[^[:print:]]/}',
  '    [ "$d" -ge 10 ] && __axon_osc "777;axon-done;$s;$d;${c//;/,}"',
  '  fi',
  '  __axon_t0=',
  '  __axon_osc "7;file://$HOSTNAME$PWD"',
  '  return $s',
  '}',
  "[ -z \"$(trap -p DEBUG)\" ] && trap '__axon_preexec' DEBUG",
  'PROMPT_COMMAND="__axon_prompt${PROMPT_COMMAND:+;$PROMPT_COMMAND}"',
  // CLIs that "open the browser" (Vibe, gh, OAuth logins) would open it on
  // the server. $BROWSER hands the link to the AXON tab instead.
  '[ -x "${XDG_CONFIG_HOME:-$HOME/.config}/axon/axon-open" ] && export BROWSER="${XDG_CONFIG_HOME:-$HOME/.config}/axon/axon-open"',
].join('\n') + '\n';

// $BROWSER helper: forwards an http(s) link to the browser tab (OSC 777
// through tmux passthrough). Control characters are rejected.
export const OPEN_HELPER = [
  '#!/bin/sh',
  'url="$1"',
  'case "$url" in http://*|https://*) ;; *) exit 1 ;; esac',
  "case \"$url\" in *[[:cntrl:]]*) exit 1 ;; esac",
  "printf '\\033Ptmux;\\033\\033]777;axon-open;%s\\007\\033\\\\' \"$url\" > /dev/tty 2>/dev/null || exit 1",
].join('\n') + '\n';

/** The Bash rc sentinel is removed only after config loads.
 * The outer bridge emits readiness directly, since tmux filters unknown OSCs.
 * marker tags the bridge's processes so close/resize hit only this client.
 * socket/conf override the AXON server for isolated PTY regression tests. */
export function hostTerminalCommand(opts: { session: string; cols: number; rows: number; exec?: string; socket?: string; marker?: string }) {
  if (!/^[a-zA-Z0-9_-]{1,80}$/.test(opts.session) || (opts.socket && !/^[a-zA-Z0-9_-]{1,80}$/.test(opts.socket))) throw new Error('Invalid terminal session');
  // exec lands inside a `docker exec` command line — enforce the container
  // id/name grammar here too, not only at the WS entrypoint.
  if (opts.exec && !/^[a-zA-Z0-9_][a-zA-Z0-9_.-]{0,127}$/.test(opts.exec)) throw new Error('Invalid exec target');
  if (opts.marker && !/^AXONTERM=[a-f0-9-]{36}$/.test(opts.marker)) throw new Error('Invalid terminal marker');
  const cols = Number.isFinite(opts.cols) ? Math.max(2, Math.min(500, Math.floor(opts.cols))) : 120;
  const rows = Number.isFinite(opts.rows) ? Math.max(2, Math.min(200, Math.floor(opts.rows))) : 40;
  const script = 'SHELL=/bin/sh script --quiet --flush --echo never --command';
  const mark = opts.marker ? `export ${opts.marker}; ` : '';
  if (opts.exec) {
    const inner = `stty -echo cols ${cols} rows ${rows}; exec docker exec -it -e COLUMNS=${cols} -e LINES=${rows} ${quote(opts.exec)} sh -c 'command -v bash >/dev/null && exec bash -l || exec sh -l'`;
    return `${mark}export TERM=xterm-256color; ${script} ${quote(inner)} /dev/null`;
  }
  const socket = opts.socket || TERM_SOCKET;
  const conf = '"$axon_term_conf"';
  const tmux = `tmux -L ${quote(socket)} -f ${conf}`;
  const session = quote(opts.session);
  const inner = `stty -echo cols ${cols} rows ${rows}; exec ${tmux} new-session -A -s ${session} -x ${cols} -y ${rows} bash --rcfile "$axon_term_rc" -i`;
  // Escape only the outer shell's quotes. $axon_term_rc expands to our mktemp
  // path; every user value is already quoted within the script command.
  const innerArg = '"' + inner.replaceAll('\\', '\\\\').replaceAll('"', '\\"').replaceAll('`', '\\`') + '"';
  // Readline disables kernel echo when it is ready to accept input. Waiting
  // for that state avoids submitting typeahead that appears twice in tmux.
  const ready = `axon_term_tty=$(${tmux} display-message -p -t ${session} '#{pane_tty}' 2>/dev/null); axon_term_attempt=0; while [ "$axon_term_existing" = 0 ] && [ "$axon_term_attempt" -lt 100 ] && kill -0 "$axon_term_child" 2>/dev/null; do axon_term_modes=$(stty -F "$axon_term_tty" -a 2>/dev/null); case " $axon_term_modes " in *" -echo "*) break;; esac; axon_term_attempt=$((axon_term_attempt + 1)); sleep 0.02; done`;
  const setup = [
    mark,
    `axon_term_conf="\${XDG_CONFIG_HOME:-$HOME/.config}/axon/tmux-${socket}.conf"; mkdir -p "\${axon_term_conf%/*}" && printf '%s' ${quote(TMUX_CONF)} > "$axon_term_conf" || exit 1; printf '%s' ${quote(OPEN_HELPER)} > "\${axon_term_conf%/*}/axon-open" && chmod 755 "\${axon_term_conf%/*}/axon-open";`,
    `axon_term_rc=$(mktemp /tmp/axon-term-rc.XXXXXX) || exit 1; trap 'command rm -f -- "$axon_term_rc"' EXIT; printf '%s' ${quote(SHELL_RC)} > "$axon_term_rc";`,
    'export TERM=xterm-256color; unset TMUX;',
    // A running server keeps its old options; re-read them on every attach.
    `axon_term_existing=0; ${tmux} has-session -t ${session} 2>/dev/null && { axon_term_existing=1; ${tmux} source-file ${conf} 2>/dev/null; };`,
  ].join(' ');
  return `${setup} ${script} ${innerArg} /dev/null <&0 & axon_term_child=$!; while [ "$axon_term_existing" = 0 ] && [ -e "$axon_term_rc" ] && kill -0 "$axon_term_child" 2>/dev/null; do sleep 0.02; done; ${ready}; if kill -0 "$axon_term_child" 2>/dev/null; then printf '\\033]777;axon-ready\\007'; fi; wait "$axon_term_child"`;
}

/** Scrollback above the visible screen, with colors, for a reconnecting
 * browser terminal (the visible screen comes from tmux's own redraw). */
export function terminalHistoryCommand(session: string, lines = 20_000, socket = TERM_SOCKET) {
  if (!/^[a-zA-Z0-9_-]{1,80}$/.test(session) || !/^[a-zA-Z0-9_-]{1,80}$/.test(socket)) throw new Error('Invalid terminal session');
  const n = Math.max(0, Math.min(50_000, Math.floor(lines)));
  return `tmux -L ${quote(socket)} capture-pane -p -e -J -S -${n} -E -1 -t ${quote(session)} 2>/dev/null; true`;
}

/** The tmux client tty owned by this bridge (found through its env marker). */
export function terminalClientCommand(marker: string, socket = TERM_SOCKET) {
  if (!/^AXONTERM=[a-f0-9-]{36}$/.test(marker)) throw new Error('Invalid terminal marker');
  return `tmux -L ${quote(socket)} list-clients -F '#{client_pid} #{client_tty}' 2>/dev/null | while read -r p t; do tr '\\0' '\\n' < /proc/$p/environ 2>/dev/null | grep -qxF ${quote(marker)} && echo "$t"; done; true`;
}
