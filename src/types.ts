export interface ProcessStats {
  cpuPercent: number;
  memoryMb: number;
  uptimeSeconds: number;
  threads: number;
}

export interface Listener {
  proto: 'tcp' | 'udp';
  address: string;
  port: number;
  healthy?: boolean | null;
  latencyMs?: number;
}

export type IdentityCategory = 'project' | 'service' | 'docker' | 'system' | 'unknown';

export interface Identity {
  category: IdentityCategory;
  label: string;
  icon: string;
  framework?: string;
  projectRoot?: string;
  packageName?: string;
  serviceKey?: string;
  unit?: string;
  unitScope?: 'user' | 'system';
  protected: boolean;
  protectionReason?: string;
  /** Label comes from the Ports page, not from process detection. */
  customLabel?: boolean;
  /** Detected label kept for the "restore original name" hint. */
  originalLabel?: string;
}

export interface PortProcess {
  domains?: DomainMapping[];
  domain?: DomainMapping;
  pid: number;
  ppid: number;
  user: string;
  uid: number;
  name: string;
  cmd: string;
  cwd: string;
  listeners: Listener[];
  ports: number[];
  identity: Identity;
  /** Presentation overrides applied from the Ports page. */
  prefs?: { hidden: boolean; hiddenPorts: number[] };
  memoryMb: number;
  uptimeSeconds: number;
  startedAt: string;
}

export interface KillPlan {
  pid: number;
  name: string;
  cmd: string;
  cwd: string;
  identity: Identity;
  portsFreed: number[];
  tree: { pid: number; name: string; cmd: string }[];
  warnings: string[];
  /** El servicio se prende solo al reiniciar el equipo. `wokenBy`: otras unidades que también lo prenden. */
  autostart?: { wokenBy: string[] };
  blocked?: string;
}

export interface ProcessDetails {
  pid: number;
  ppid: number;
  name: string;
  cmd: string;
  cwd: string;
  user: string;
  ports: number[];
  identity: Identity;
  env: Record<string, string>;
  stats: ProcessStats;
  startedAt: string;
  logSources: LogSource[];
}

export interface LogSource {
  type: 'file' | 'journal' | 'docker-logs' | 'job';
  label: string;
  path?: string;
  unit?: string;
}

export interface DockerContainer {
  id: string;
  names: string;
  image: string;
  status: string;
  state: string;
  ports: string;
  publicPorts: number[];
  projectName: string;
  composeProject?: string;
  domain?: DomainMapping;
}

export interface DomainMapping {
  id: string;
  subdomain: string;
  fullDomain: string;
  target: string;
  port: number;
  projectName: string;
  processType: 'process' | 'docker';
  createdAt: string;
  dnsRecordId?: string;
}

export interface DomainStatus {
  state: 'up' | 'warn' | 'down';
  httpStatus?: number;
  ms?: number;
  reason?: string;
  // Set when the app answers but rejects the hostname — Axon can repair the
  // dev-server config instead of leaving the user with a 403.
  fix?: 'allowedHosts';
}

export interface DomainHostChange {
  /** e.g. "preview.allowedHosts" */
  key: string;
  /** exactly what gets written, e.g. "['.example.com']" */
  value: string;
}

export interface DomainHostDiffLine {
  kind: ' ' | '+' | '-';
  line: number;
  text: string;
}

/** Whether the app behind a published domain accepts that hostname. */
export interface DomainHostCheck {
  /** false when the target can't be inspected (container, unknown framework) */
  applicable: boolean;
  /** astro | vite | nuxt | next | angular */
  framework?: string;
  frameworkLabel?: string;
  /** host path of the file that decides the check */
  file?: string;
  mode?: 'dev' | 'preview';
  /** exactly what gets listed, e.g. ".example.com" or "*.example.com" */
  host?: string;
  /** false when the server reloads its config by itself (dev servers) */
  restartNeeded?: boolean;
  /** the edit, with a line of context, for the confirmation modal */
  diff?: DomainHostDiffLine[];
  blocked: boolean;
  autoFixable: boolean;
  /** one sentence for the UI */
  summary: string;
  changes: DomainHostChange[];
}

export interface Project {
  id: string;
  name: string;
  cwd: string; // host path
  command?: string;
  packageManager?: 'npm' | 'pnpm' | 'yarn' | 'bun';
  type: 'node' | 'bun' | 'python' | 'rust' | 'go' | 'static' | 'other';
  framework?: string;
  port?: number;
  autoDetect: boolean;
  running?: { pid: number; ports: number[]; startedAt: string };
}

export interface ProgramStep {
  label: string;
  cmd: string;
  user: 'root' | 'user';
}

export interface ProgramAuth {
  // exit 0 = logged in; stdout first line is the account label
  check: { cmd: string; user: 'root' | 'user' };
  login?: ProgramStep[];   // job-runnable flow (device code prints URL in the log)
  logout?: ProgramStep[];
  loginHint?: string;      // manual instructions when login can't be automated
  loginTerminal?: string;  // static TUI login command run in AXON's terminal (needs a TTY)
}

export interface ProgramDef {
  id: string;
  name: string;
  icon: string;
  desc?: string;
  channel: 'apt' | 'snap' | 'pnpm' | 'bun' | 'uv' | 'pipx' | 'cargo' | 'script';
  npmPkg?: string; // npm package name — enables `npm view` latest-version check
  // Vendored installer for channel 'script' (e.g. vendor curl|bash scripts).
  // Static registry value only — never taken from user input or provider config.
  installScript?: string;
  detect: { cmd: string; user: 'root' | 'user' }[];
  version?: { cmd: string; user: 'root' | 'user' };
  updatesCheck?: { cmd: string; user: 'root' | 'user' };
  auth?: ProgramAuth;
  steps: ProgramStep[];
}

export interface ProgramView {
  metadataPending?: boolean;
  installable?: boolean;
  packageName?: string;
  installScript?: string;
  id: string;
  name: string;
  icon: string;
  brandIcon?: string;
  desc?: string;
  channel: ProgramDef['channel'];
  installed: boolean;
  version?: string;
  latestVersion?: string;
  pendingUpdates?: string;
  auth?: { loggedIn: boolean; account?: string; canLogin: boolean; canLogout: boolean; loginHint?: string };
  steps: { label: string; cmd: string; user: string }[];
}

export interface DesktopApp {
  name: string;
  icon?: string;
  exec?: string;
  source: 'desktop' | 'snap' | 'pnpm' | 'bun';
  packageName?: string;
  version?: string;
}

export interface JobStepState {
  label: string;
  status: 'pending' | 'running' | 'ok' | 'failed' | 'skipped';
  exitCode?: number;
  hint?: string;
  group?: string;
}

export interface Job {
  id: string;
  title: string;
  status: 'running' | 'ok' | 'failed';
  steps: JobStepState[];
  log: string;
  startedAt: string;
  endedAt?: string;
  error?: string;
}

export interface KnownService {
  name: string;
  icon: string;
}

export interface AppConfig {
  auth: {
    username: string;
    passwordHash: string;
    /** Proof that an installer token was consumed in the same write as credentials. */
    setupTokenHash?: string;
    totpSecret?: string;
    // SHA-256 hashes de los códigos de recuperación de un solo uso (2FA).
    totpRecovery?: string[];
    // Llaves de acceso (WebAuthn): celular, Windows Hello, Touch ID, Bitwarden…
    passkeys?: import('./passkeys').StoredPasskey[];
  };
  domains: DomainMapping[];
  // Domains the user deliberately deleted — import never brings them back.
  deletedDomains?: string[];
  projects?: Project[];
  // User-written notes per compose stack, keyed by compose file path.
  composeNotes?: Record<string, string>;
  // Ports page preferences (custom names, hidden and close-blocked entries).
  portPrefs?: import('./port-prefs').PortPrefs;
  settings: {
    scanIntervalMs: number;
    protectedPids: number[];
    protectedPorts: number[];
    ignoredPatterns: string[];
    scanDirs: string[];
    hostUser: string;
    notifyUrl?: string;
    notifyProvider?: 'auto' | 'ntfy' | 'gotify' | 'discord';
    knownServices: Record<string, KnownService>;
  };
}

export interface ApiError {
  ok: false;
  error: string;
  detail?: string;
  command?: string;
  exitCode?: number;
}
