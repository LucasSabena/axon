import { readFileSync, readdirSync, statSync } from 'node:fs';

// Host commands need what the user's profile sets up (PATH, PNPM_HOME, TMPDIR…),
// but running the whole profile for each one costs hundreds of milliseconds and
// dozens of processes: im-config, flatpak, debuginfod and .bashrc all run again.
// The result is captured once per user and restored in later commands.
//
// The snapshot travels in one inert variable and is applied by bash itself, after
// privileges were dropped. Passing the variables directly to the spawn would let
// a user's PATH or LD_PRELOAD reach nsenter and runuser, which run as root.
export const LOGIN_VAR = 'AXON_LOGIN_ENV';
export const RESTORE_LOGIN = `eval "$${LOGIN_VAR}"; unset ${LOGIN_VAR}; `;

const MARK = '__axon_login_state__';
// Variables, exported functions, umask and shell options, printed by bash in the
// syntax it reads back. Limits have no such syntax: they are only compared.
// Unexported functions are left out; commands written by the user keep a real
// login shell (`login: true`) and still see them.
const DESCRIBE = `export -n OLDPWD PWD SHLVL _; printf '\\n%s\\n' ${MARK}; export -p; export -pf; umask -p; ` +
  `shopt -p | grep -v login_shell; set +o; printf '%s\\n' ${MARK}; ulimit -a`;

// Linux rejects a single environment string over 128 KiB.
const MAX_SNAPSHOT = 100_000;

export interface LoginShellRun { ok: boolean; stdout: string; stderr: string }
export interface LoginEnvironmentOptions {
  /** Runs `command` as `user`: in a login shell, or in a plain one carrying `snapshot`. */
  run(user: string, command: string, snapshot: string | null): Promise<LoginShellRun>;
  /** Changes when the user's startup files do. */
  signature(user: string): string;
  ttlMs?: number;
  retryMs?: number;
  checkMs?: number;
}

interface Entry { snapshot: string | null; signature: string; at: number; checked: number }

export class LoginEnvironments {
  private entries = new Map<string, Entry>();
  private pending = new Map<string, Promise<void>>();
  private readonly ttlMs: number;
  private readonly retryMs: number;
  private readonly checkMs: number;

  constructor(private options: LoginEnvironmentOptions) {
    this.ttlMs = options.ttlMs ?? 5 * 60_000;
    this.retryMs = options.retryMs ?? 60_000;
    this.checkMs = options.checkMs ?? 1000;
  }

  /** The user's snapshot, or null when the command has to run in a login shell.
   * Never waits: until a snapshot is ready, commands behave as they always did. */
  peek(user: string): string | null {
    const now = Date.now(), entry = this.entries.get(user);
    if (!entry) { void this.refresh(user); return null; }
    if (now - entry.checked >= this.checkMs) {
      entry.checked = now;
      if (this.options.signature(user) !== entry.signature) {
        this.entries.delete(user);
        void this.refresh(user);
        return null;
      }
    }
    // Startup files can source others we don't know about, hence the expiry. The
    // current snapshot keeps serving while the new one is prepared.
    if (now - entry.at >= (entry.snapshot === null ? this.retryMs : this.ttlMs)) void this.refresh(user);
    return entry.snapshot;
  }

  /** Captures the user's environment again. Concurrent callers share one capture. */
  refresh(user: string): Promise<void> {
    const running = this.pending.get(user);
    if (running) return running;
    const flight = this.capture(user).finally(() => { this.pending.delete(user); });
    this.pending.set(user, flight);
    return flight;
  }

  private async capture(user: string): Promise<void> {
    // Read before the shell starts: an edit during the capture invalidates it.
    const signature = this.options.signature(user), previous = this.entries.get(user);
    let snapshot: string | null = null;
    try {
      const login = stateOf(await this.options.run(user, DESCRIBE, null));
      if (login && login.restorable.length <= MAX_SNAPSHOT) {
        const plain = await this.options.run(user, RESTORE_LOGIN + DESCRIBE, login.restorable);
        // Use it only if the plain shell ends up exactly like the login one.
        if (!plain.stderr && stateOf(plain)?.full === login.full) snapshot = login.restorable;
      }
      if (snapshot === null) console.warn(`[host] el perfil de ${user} no se puede reutilizar; los comandos siguen con la sesión completa`);
    } catch (error) {
      console.error('[host] captura del perfil', error);
    }
    // A failed refresh (busy server, timeout) doesn't discard a verified snapshot.
    if (snapshot === null && previous?.snapshot && previous.signature === signature) snapshot = previous.snapshot;
    const now = Date.now();
    this.entries.set(user, { snapshot, signature, at: now, checked: now });
  }
}

// Profiles may print to stdout: only what follows the mark is state.
function stateOf(run: LoginShellRun): { restorable: string; full: string } | null {
  if (!run.ok) return null;
  const start = run.stdout.indexOf(`\n${MARK}\n`);
  if (start < 0) return null;
  const full = run.stdout.slice(start + MARK.length + 2), end = full.lastIndexOf(`\n${MARK}\n`);
  return end < 0 ? null : { restorable: full.slice(0, end), full };
}

const SYSTEM_FILES = ['/etc/profile', '/etc/bash.bashrc', '/etc/bashrc', '/etc/environment', '/etc/default/locale', '/etc/default/im-config'];
const USER_FILES = ['.bash_profile', '.bash_login', '.profile', '.bashrc', '.bash_aliases', '.cargo/env', '.deno/env', '.local/bin/env'];

/** Identity of the startup files of `user`, read through the host mount at `hostFs`. */
export function startupSignature(user: string, hostFs: string): string {
  const files = [...SYSTEM_FILES];
  try { for (const name of readdirSync(`${hostFs}/etc/profile.d`).sort()) files.push(`/etc/profile.d/${name}`); } catch { /* optional */ }
  try {
    const account = readFileSync(`${hostFs}/etc/passwd`, 'utf8').split('\n').find((line) => line.startsWith(`${user}:`));
    const home = account?.split(':')[5];
    if (home) files.push(...USER_FILES.map((name) => `${home}/${name}`));
  } catch { /* accounts from a directory service: the expiry covers them */ }
  return files.map((file) => {
    try { const st = statSync(hostFs + file); return `${file}:${st.ino}:${st.size}:${st.ctimeMs}`; } catch { return ''; }
  }).filter(Boolean).join('|');
}
