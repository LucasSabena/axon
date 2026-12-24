#!/usr/bin/env python3
"""AXON account registry and SSH launcher. Never return credentials to the UI.

The native profile stays in place; managed homes have their own auth, history
and runtime. Only explicitly listed configuration is shared with the native
home. A launch snapshots the selected account, never a mutable auth symlink.
"""
import base64
import contextlib
import fcntl
import json
import os
from pathlib import Path
import pty
import re
import secrets
import select
import shutil
import signal
import stat
import struct
import subprocess
import sys
import tempfile
import termios
import time
import urllib.parse

AGENTS = {
    'codex': {'bin': 'codex', 'root': '.codex', 'env': 'CODEX_HOME',
              'shared': ['config.toml', 'AGENTS.md', 'skills', 'plugins', 'rules']},
    'claude': {'bin': 'claude', 'root': '.claude', 'env': 'CLAUDE_CONFIG_DIR',
               'shared': ['settings.json', 'CLAUDE.md', 'skills', 'plugins']},
    'copilot': {'bin': 'copilot', 'root': '.copilot', 'env': 'COPILOT_HOME', 'shared': []},
    # agy no expone una var de entorno para su estado: el perfil reemplaza HOME
    # y bloquea el keyring (dbus) para que cada cuenta lea su propio token de
    # archivo (~/.gemini/antigravity-cli/antigravity-oauth-token del perfil).
    'antigravity': {'bin': 'agy', 'root': '.gemini', 'env': '', 'shared': ['config']},
}
SWITCH_MODES = ('safe', 'wait', 'force')
ANSI_RE = re.compile(r'\x1b\[[0-9;?]*[a-zA-Z]|\x1b\][^\x07]*\x07|\x1b[=>]')
AGY_URL_RE = re.compile(r'https://accounts\.google\.com/o/oauth2/auth\?[^\s\x1b]+')


class Failure(Exception):
    def __init__(self, message, status=400): super().__init__(message); self.status = status

def _is_python_shebang(line):
    """True iff the shebang actually launches a python interpreter —
    #!/path/python3.12, #!/usr/bin/env python3, env -S python3, python3.12t.
    A trailing 'python' inside another interpreter (#!/bin/bash python) does
    not count."""
    m = re.match(r'^#!\s*(\S+)(.*)$', line.strip())
    if not m: return False
    interp, rest = m.group(1), m.group(2).strip().split()
    base = interp.rsplit('/', 1)[-1]
    if base == 'env':
        while rest and rest[0].startswith('-'):
            if rest[0] == '-S': rest = rest[1:]; break
            rest = rest[1:]
        base = rest[0].rsplit('/', 1)[-1] if rest else ''
    return re.match(r'python[0-9.]*[a-z]?$', base) is not None

def safe(path):
    path = Path(path)
    for p in [path, *path.parents]:
        if p.is_symlink(): raise Failure('Ruta con enlace simbólico no admitida', 409)
    return path

def private_dir(path):
    safe(path).mkdir(parents=True, exist_ok=True, mode=0o700)
    os.chmod(path, 0o700)

def atomic(path, content, mode=0o600):
    safe(path)
    fd, tmp = tempfile.mkstemp(prefix='.axon-', dir=path.parent)
    try:
        os.fchmod(fd, mode)
        with os.fdopen(fd, 'w') as f: f.write(content); f.flush(); os.fsync(f.fileno())
        os.replace(tmp, path)
    finally:
        if os.path.exists(tmp): os.unlink(tmp)

def read_json(path):
    safe(path)
    if not path.exists(): return {}
    if path.stat().st_size > 2_000_000: raise Failure('Archivo de cuenta demasiado grande', 409)
    try: return json.loads(path.read_text())
    except (ValueError, OSError): raise Failure('No se pudo leer la configuración de cuentas', 409)

def label(value):
    if not isinstance(value, str) or not value.strip() or len(value.strip()) > 48 or any(ord(c) < 32 for c in value):
        raise Failure('Usá un nombre de cuenta de 1 a 48 caracteres')
    return value.strip()


def ensure_antigravity_profile(home, native_home):
    """El onboarding del TUI bloquea logins y lecturas de cuota: todo perfil
    gestionado nace con el onboarding completo y el esquema del perfil
    principal (la preferencia de telemetría del usuario no se toca)."""
    cli = Path(home) / '.gemini/antigravity-cli'
    safe(cli / 'cache').mkdir(parents=True, exist_ok=True)
    ob = safe(cli / 'cache/onboarding.json')
    state = read_json(ob) or {}
    if not state.get('onboardingComplete') or not state.get('consumerOnboardingComplete'):
        atomic(ob, json.dumps({'consumerOnboardingComplete': True, 'enterpriseOnboardingComplete': False, 'onboardingComplete': True}) + '\n')
    settings = safe(cli / 'settings.json')
    current = read_json(settings) or {}
    if not current.get('colorScheme'):
        native = read_json(Path(native_home) / '.gemini/antigravity-cli/settings.json') or {}
        current['colorScheme'] = native.get('colorScheme') or 'dark'
        atomic(settings, json.dumps(current) + '\n')

class Store:
    def __init__(self, home):
        self.home = safe(Path(home).absolute())
        self.root = self.home / '.local/share/axon/agent-accounts'
        self.registry = self.root / 'accounts.json'
    def load(self):
        d = read_json(self.registry)
        if not d: d = {'version': 1, 'agents': {}}
        if d.get('version') != 1 or not isinstance(d.get('agents'), dict): raise Failure('Registro de cuentas incompatible', 409)
        for agent in AGENTS:
            d['agents'].setdefault(agent, {'active': 'current', 'profiles': [{'id': 'current', 'label': 'Actual'}]})
        return d
    @contextlib.contextmanager
    def lock(self):
        private_dir(self.root)
        p = safe(self.root / '.lock')
        fd = os.open(p, os.O_CREAT | os.O_RDWR | os.O_NOFOLLOW, 0o600)
        try: fcntl.flock(fd, fcntl.LOCK_EX); yield
        finally: os.close(fd)
    def save(self, d): atomic(self.registry, json.dumps(d, ensure_ascii=False, indent=2) + '\n')
    def profile(self, d, agent, ident):
        if agent not in AGENTS: raise Failure('Este agente todavía no admite varias cuentas', 404)
        if not isinstance(ident, str) or not re.fullmatch(r'current|a-[a-f0-9]{16}', ident): raise Failure('Cuenta inválida')
        p = next((p for p in d['agents'][agent]['profiles'] if p['id'] == ident), None)
        if not p: raise Failure('Cuenta no encontrada', 404)
        return p
    def profile_home(self, agent, ident):
        native = ident == 'current' and not (agent == 'codex' and self.load()['agents']['codex'].get('serverWide'))
        return safe(self.home / AGENTS[agent]['root'] if native else self.root / agent / ident)
    def identity(self, agent, ident):
        root = self.profile_home(agent, ident)
        result = {'connected': False, 'email': None, 'method': None}
        try:
            if agent == 'codex':
                d = read_json(root / 'auth.json'); t = d.get('tokens') or {}
                if t.get('refresh_token') or t.get('access_token'):
                    result.update(connected=True, method='ChatGPT')
                    tok = t.get('id_token') or t.get('access_token') or ''
                    part = tok.split('.')[1]
                    claim = json.loads(base64.urlsafe_b64decode(part + '=' * (-len(part) % 4)))
                    result['email'] = claim.get('email') or (claim.get('https://api.openai.com/profile') or {}).get('email')
                elif d.get('OPENAI_API_KEY'): result.update(connected=True, method='API')
            elif agent == 'claude':
                d = read_json(root / '.credentials.json')
                oauth = d.get('claudeAiOauth') or {}
                result.update(connected=bool(oauth.get('accessToken') or oauth.get('refreshToken')), method='Claude' if oauth else None)
                account_file = self.home / '.claude.json' if ident == 'current' else root / '.claude.json'
                account = read_json(account_file).get('oauthAccount') or {}
                result['email'] = account.get('emailAddress')
            elif agent == 'antigravity':
                # agy guarda el token como archivo de perfil; el email queda
                # registrado en el log de arranque del CLI.
                base = root if ident == 'current' else root / '.gemini'
                t = (read_json(base / 'antigravity-cli/antigravity-oauth-token').get('token') or {})
                if t.get('refresh_token'):
                    result.update(connected=True, method='Google')
                    logs = sorted((base / 'antigravity-cli' / 'log').glob('cli-*.log'))
                    for log in reversed(logs[-2:]):
                        try:
                            with open(log, errors='replace') as handle: m = re.search(r'email=([^,\s]+)', handle.read(262144))
                        except OSError: continue
                        if m: result['email'] = m.group(1); break
            else:
                # Copilot can store credentials in the OS keychain. Record a
                # successful CLI login without copying its token into AXON.
                receipt = read_json(self.root / agent / (ident + '.connected.json'))
                if receipt.get('connected') and (root / 'config.json').is_file():
                    result.update(connected=True, method='GitHub Copilot')
        except (ValueError, IndexError, TypeError, Failure): pass
        # This is stored-login availability, not a network entitlement test.
        return result
    def login_busy(self, agent, ident):
        p = self.root / agent / (ident + '.login-lock')
        if not p.exists(): return False
        fd = os.open(safe(p), os.O_RDWR | os.O_NOFOLLOW)
        try:
            try: fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB); return False
            except BlockingIOError: return True
        finally: os.close(fd)
    def claude_login(self, ident):
        """Use the existing lock owner, including logins started before this release."""
        try:
            lock = safe(self.root / 'claude' / (ident + '.login-lock')).stat()
            key = f'{os.major(lock.st_dev):02x}:{os.minor(lock.st_dev):02x}:{lock.st_ino}'
            for line in Path('/proc/locks').read_text().splitlines():
                fields = line.split()
                if fields[1:4] == ['FLOCK', 'ADVISORY', 'WRITE'] and fields[5] == key:
                    pid = int(fields[4])
                    proc = Path('/proc') / str(pid)
                    expected = [os.fsencode(self.home / '.local/bin/axon-agent'), b'login', b'claude', ident.encode()]
                    if proc.joinpath('cmdline').read_bytes().rstrip(b'\0').split(b'\0')[-4:] == expected:
                        start = proc.joinpath('stat').read_text().rsplit(')', 1)[1].split()[19]
                        return proc, f'{pid}:{start}'
        except (OSError, ValueError):
            pass  # The login may have exited between reading the lock and /proc.
        return None, None
    def claude_login_status(self, ident):
        proc, attempt = self.claude_login(ident)
        if proc is None: return {}
        result = {'loginAttempt': attempt} if hasattr(signal, 'pidfd_send_signal') and hasattr(os, 'pidfd_open') else {}
        try:
            tty = os.readlink(proc / 'fd/0')
            if not tty.startswith('/dev/pts/'): return result
            # AXON terminals run on their own tmux server (-L axon).
            lines = []
            for server in (['-L', 'axon'], []):
                panes = subprocess.run(['tmux', *server, 'list-panes', '-a', '-F', '#{session_name} #{pane_tty}'],
                                       capture_output=True, text=True, timeout=1)
                lines += panes.stdout.splitlines()
            for line in lines:
                session, _, pane_tty = line.rpartition(' ')
                if pane_tty == tty and re.fullmatch(r'axon-term[a-zA-Z0-9_-]{0,23}', session):
                    result['loginTerminal'] = session
                    break
        except (OSError, subprocess.SubprocessError):
            pass  # An SSH login can be canceled even when there is no AXON pane.
        return result
    def cancel_claude_login(self, ident, attempt):
        self.profile(self.load(), 'claude', ident)
        owner, active = self.claude_login(ident)
        if not attempt or attempt != active or owner is None:
            raise Failure('El intento de conexión cambió o ya terminó. Actualizá la cuenta.', 409)
        if not hasattr(signal, 'pidfd_send_signal') or not hasattr(os, 'pidfd_open'):
            raise Failure('Abrí la terminal del intento y presioná Ctrl+C para cancelarlo.', 409)
        try:
            children = (owner / 'task' / owner.name / 'children').read_text().split()
            for pid in children:
                fd = os.pidfd_open(int(pid))
                try:
                    child = Path('/proc') / pid
                    args = (child / 'cmdline').read_bytes().rstrip(b'\0').split(b'\0')
                    parent = (child / 'stat').read_text().rsplit(')', 1)[1].split()[1]
                    if (len(args) < 4 or os.path.basename(args[-4]) not in (b'claude', b'claude.exe')
                        or args[-3:] != [b'auth', b'login', b'--claudeai'] or parent != owner.name
                        or self.claude_login(ident)[1] != attempt):
                        continue
                    # A pidfd targets the original child even if its PID gets reused.
                    signal.pidfd_send_signal(fd, signal.SIGTERM)
                    break
                finally:
                    os.close(fd)
        except (FileNotFoundError, ProcessLookupError):
            pass
        deadline = time.monotonic() + 2
        while self.claude_login(ident)[1] == attempt:
            if time.monotonic() >= deadline:
                raise Failure('No se pudo detener el intento. Volvé a intentar o presioná Ctrl+C en su terminal.', 409)
            time.sleep(.05)
        return self.listing('claude')
    def login_code(self, req):
        """El panel entrega el código de autorización de Google al login activo."""
        if req.get('agent') != 'antigravity': raise Failure('Sólo Antigravity conecta con código de autorización', 404)
        ident, code = req.get('id'), req.get('code')
        if not isinstance(ident, str) or not re.fullmatch(r'current|a-[a-f0-9]{16}', ident): raise Failure('Cuenta inválida')
        if not isinstance(code, str): raise Failure('Código de autorización inválido')
        # El código de Google trae barras (4/0AVG…), puede copiarse URL-escapado
        # (%2F) o con espacios de visual: normalizar antes de validar.
        code = code.strip()
        if '%' in code:
            try: code = urllib.parse.unquote(code)
            except ValueError: pass
        code = re.sub(r'\s+', '', code)
        if not re.fullmatch(r'[!-~]{4,400}', code): raise Failure('Código de autorización inválido')
        self.profile(self.load(), 'antigravity', ident)
        atomic(safe(self.root / 'antigravity' / (ident + '.login-code')), code)
        return {'ok': True}

    def antigravity_login_url(self, ident):
        """Authorization URL saved by the login driver while a login is busy."""
        try:
            p = safe(self.root / 'antigravity' / (ident + '.login-url'))
            if p.exists() and p.stat().st_size < 8192:
                url = p.read_text(errors='replace').strip()
                if url.startswith('https://accounts.google.com/'): return url
        except OSError: pass
        return None

    def antigravity_login_driver(self, argv, env, marker, codefile):
        """Run agy's login in a pty. The authorization URL is snapshotted to
        `marker` (never trusted to terminal autolinks: a wrapped URL opens
        broken), and a code left by the panel in `codefile` is fed to the CLI
        as if typed. agy hard-codes a 60s auth window, so from a job/pipe the
        login is retried with a fresh URL; with a real terminal the URL is
        still printed for SSH users and runs once."""
        out_tty, in_tty = os.isatty(1), os.isatty(0)
        max_attempts = 1 if out_tty else 12
        result = 1
        for attempt in range(1, max_attempts + 1):
            marker.unlink(missing_ok=True)  # el link viejo muere con el intento
            pid, fd = pty.fork()
            if pid == 0:  # child — never returns
                os.execvpe(argv[0], argv, env)
                os._exit(127)
            try:
                # Terminal muy ancha: el URL sale en una sola línea del flujo.
                fcntl.ioctl(fd, termios.TIOCSWINSZ, struct.pack('HHHH', 50, 2000, 0, 0))
            except OSError: pass
            saved = False
            accum = bytearray()
            try:
                while True:
                    if saved:
                        try:
                            pending = codefile.read_text().strip()
                            if pending:
                                os.write(fd, pending.encode() + b'\n')
                                codefile.unlink()
                        except FileNotFoundError: pass
                        except OSError: pass
                    ready, _, _ = select.select([fd, 0] if in_tty else [fd], [], [], 1)
                    if fd in ready:
                        try: chunk = os.read(fd, 65536)
                        except OSError: break
                        if not chunk: break
                        accum.extend(chunk)
                        if not saved:
                            # El link llega en varios write() del TUI: buscarlo
                            # sobre TODO el acumulado y solo si está completo
                            # (state es el último parámetro). Un link corto le da
                            # a Google un client_id trunco → "Bad Request 400".
                            found = AGY_URL_RE.search(ANSI_RE.sub('', accum.decode('utf-8', 'replace')))
                            if found and '&state=' in found.group():
                                atomic(marker, found.group())
                                saved = True
                        # En un stdout que no es terminal (job de Axon) el URL se
                        # redacta: sin esquema+host no hay link clickeable roto.
                        relay = chunk if out_tty else chunk.replace(
                            b'https://accounts.google.com/o/oauth2/auth',
                            '[link en el panel de Axon: botón "Abrir autorización"]'.encode())
                        os.write(1, relay)
                    if 0 in ready:
                        try: data = os.read(0, 65536)
                        except OSError: break
                        if not data: break
                        os.write(fd, data)
                _, status = os.waitpid(pid, 0)
                pid = None  # reaped — the finally must not signal a recycled pid
                result = os.waitstatus_to_exitcode(status)
            finally:
                if pid is not None:
                    try: os.kill(pid, signal.SIGKILL)
                    except (ProcessLookupError, PermissionError): pass
                try: os.close(fd)
                except OSError: pass
            if result == 0: break
            if attempt < max_attempts:
                os.write(1, b'\n[La ventana de autorizaci\xc3\xb3n de Google venci\xc3\xb3: se genera un link nuevo \xe2\x80\x94 abrilo de nuevo desde el panel]\n')
        return result

    def listing(self, agent):
        if agent not in AGENTS: raise Failure('Agente no compatible', 404)
        d = self.load(); state = d['agents'][agent]
        profiles = []
        for p in state['profiles']:
            ident = p['id']
            busy = self.login_busy(agent, ident)
            profiles.append({**p, **self.identity(agent, ident), 'active': ident == state['active'],
                             'loginBusy': busy, 'native': ident == 'current', 'home': str(self.profile_home(agent, ident)),
                             **(self.claude_login_status(ident) if agent == 'claude' and busy else {}),
                             **({'loginUrl': self.antigravity_login_url(ident)} if agent == 'antigravity' and busy else {})})
        return {'ok': True, 'agent': agent, 'active': state['active'],
                'scope': 'server' if state.get('serverWide') else 'terminal',
                'desktop': read_json(self.root / 'desktop-status.json') if agent == 'codex' else None,
                'launcherInstalled': (self.home / '.local/bin/axon-agent').is_file(),
                'profiles': profiles}
    def prepare(self, agent, ident):
        root = self.profile_home(agent, ident)
        if root == self.home / AGENTS[agent]['root']: return root
        private_dir(root)
        native = self.home / AGENTS[agent]['root']
        for name in AGENTS[agent]['shared']:
            target, dest = native / name, root / name
            if agent == 'antigravity':
                # El perfil reemplaza HOME: la config compartida vive un
                # nivel más abajo (root/.gemini/config).
                dest = root / '.gemini' / name
                dest.parent.mkdir(parents=True, exist_ok=True)
            # These are deliberate configuration links, never auth or sessions.
            if dest.is_symlink():
                if os.readlink(dest) != str(target): raise Failure('Configuración compartida modificada', 409)
            elif dest.exists(): raise Failure('Configuración de cuenta en conflicto', 409)
            else: dest.symlink_to(target)
        if agent == 'antigravity':
            ensure_antigravity_profile(str(root), str(self.home))
        return root
    def install(self, source, server_source=None):
        if not _is_python_shebang(source.split('\n', 1)[0]): raise Failure('Lanzador inválido')
        bin_dir = self.home / '.local/bin'
        safe(bin_dir).mkdir(parents=True, exist_ok=True)
        atomic(bin_dir / 'axon-agent', source, 0o700)
        cfg = self.home / '.config/axon'; private_dir(cfg)
        if server_source:
            if not _is_python_shebang(server_source.split('\n', 1)[0]): raise Failure('Selector de servidor inválido')
            atomic(cfg / 'codex-server-account.py', server_source, 0o700)
        shell = '# AXON account launcher: selection is read on every invocation.\n'
        for agent in AGENTS:
            shell += agent + '() { command "$HOME/.local/bin/axon-agent" run ' + agent + ' "$@"; }\n'
        atomic(cfg / 'agent-accounts-shell.sh', shell)
        line = '[ ! -f "$HOME/.config/axon/agent-accounts-shell.sh" ] || . "$HOME/.config/axon/agent-accounts-shell.sh"'
        for name in ['.bashrc', '.zshrc']:
            p = safe(self.home / name)
            old = p.read_text() if p.exists() else ''
            if line not in old:
                mode = stat.S_IMODE(p.stat().st_mode) if p.exists() else 0o600
                if p.exists(): atomic(self.home / (name + '.axon-accounts-' + str(time.time_ns()) + '.bak'), old, mode)
                atomic(p, old.rstrip() + '\n\n# AXON: cuentas de agentes\n' + line + '\n', mode)
    def point_server_auth(self, ident):
        """One credential owner, also used by the desktop's stable CODEX_HOME.

        Codex 0.160 writes auth through OpenOptions, preserving this link.
        Keeping the desktop home stable preserves its threads and projects.
        The personal credential is moved intact before enabling server scope.
        """
        native = safe(self.home / '.codex') / 'auth.json'
        target = self.profile_home('codex', ident) / 'auth.json'
        safe(target)
        if native.is_symlink():
            old = Path(os.readlink(native))
            allowed = [self.root / 'codex' / p['id'] / 'auth.json' for p in self.load()['agents']['codex']['profiles']]
            if old not in allowed: raise Failure('El login del servidor tiene un enlace no administrado', 409)
        else: raise Failure('El login del servidor dejó de usar el selector; revisá la conexión antes de cambiar de cuenta', 409)
        tmp = native.parent / ('.axon-auth-' + secrets.token_hex(8))
        try: tmp.symlink_to(target); os.replace(tmp, native)
        finally:
            if tmp.is_symlink(): tmp.unlink()
    def begin_switch(self, state, mode):
        """Remember the account to restore if the server switch cannot be applied."""
        if mode not in SWITCH_MODES: raise Failure('Modo de cambio inválido')
        state['switch'] = {'from': (state.get('switch') or {}).get('from') or state['active'], 'mode': mode}
    def revert_switch(self, d):
        """Restore the account selected before an unapplied server switch.

        Skipped once the credential link already moved: the desktop may then
        be running the new account and must not be pulled back underneath it.
        """
        state = d['agents']['codex']; prev = (state.pop('switch', None) or {}).get('from')
        if not prev or prev == state['active'] or not any(p['id'] == prev for p in state['profiles']): return None
        link = self.home / '.codex/auth.json'
        if not link.is_symlink() or Path(os.readlink(link)) != self.profile_home('codex', prev) / 'auth.json': return None
        state['active'] = prev
        return prev
    def settle_locked(self, ident, revert=False):
        d = self.load(); state = d['agents']['codex']
        if state['active'] != ident: return None
        prev = self.revert_switch(d) if revert else state.pop('switch', None) and None
        self.save(d)
        return prev
    def settle(self, ident, revert=False):
        with self.lock(): return self.settle_locked(ident, revert)
    def enable_server(self, d):
        state = d['agents']['codex']
        if state.get('serverWide'): return
        if not safe(self.home / '.config/axon/codex-server-account.py').is_file(): raise Failure('Instalá el selector de servidor antes de habilitarlo', 409)
        # Check dependencies before changing any credential path.
        try:
            import websockets  # Host-only reconciler; no credentials leave this host.
        except ImportError:
            raise Failure('Falta el módulo websockets en el Python del host; instalalo antes de habilitar el modo servidor', 409)
        native = safe(self.home / '.codex/auth.json')
        if not native.is_file(): raise Failure('Conectá la cuenta original de Codex antes de habilitar el servidor', 409)
        original = self.root / 'codex/current'; private_dir(original)
        dest = safe(original / 'auth.json')
        if dest.exists(): raise Failure('La cuenta original ya tiene un respaldo administrado; revisá la migración', 409)
        os.rename(native, dest)
        os.chmod(dest, 0o600)
        try: native.symlink_to(dest)
        except OSError: os.rename(dest, native); raise
        state['serverWide'] = True
        # Publish the mapping before preparing the new current profile.
        self.save(d)
        try:
            self.prepare('codex', 'current')
        except Exception:
            # Rolled back as a whole: no serverWide flag without the prepared
            # profile, and the credential goes back to the native home.
            state['serverWide'] = False
            self.save(d)
            try:
                if native.is_symlink(): native.unlink()
                if not native.exists() and dest.exists(): os.rename(dest, native)
            except OSError: pass
            raise
    def schedule_desktop(self):
        helper = safe(self.home / '.config/axon/codex-server-account.py')
        if not helper.is_file(): raise Failure('Falta instalar el selector del servidor', 409)
        atomic(self.root / 'desktop-status.json', json.dumps({'state': 'pending', 'selectedId': self.load()['agents']['codex']['active'], 'updatedAt': int(time.time())}) + '\n')
        # A detached child still belongs to AXON's Docker cgroup. A transient
        # user service survives an AXON redeploy while waiting for idle turns.
        manager = shutil.which('systemd-run')
        runtime = Path('/run/user') / str(os.getuid())
        env = {**os.environ, 'XDG_RUNTIME_DIR': str(runtime), 'DBUS_SESSION_BUS_ADDRESS': 'unix:path=' + str(runtime / 'bus')}
        try:
            if not manager or not (runtime / 'bus').exists(): raise OSError('User service manager unavailable')
            result = subprocess.run([manager, '--user', '--collect', '--quiet', '--unit=axon-codex-account-' + secrets.token_hex(8), '--property=Type=exec', '--setenv=PATH=' + os.environ.get('PATH', '/usr/bin:/bin'), sys.executable, str(helper), str(self.home)], env=env, stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, timeout=10)
            if result.returncode: raise OSError('User service dispatch failed')
        except (OSError, subprocess.TimeoutExpired):
            atomic(self.root / 'desktop-status.json', json.dumps({'state': 'error', 'selectedId': self.load()['agents']['codex']['active'], 'verified': False, 'reason': 'schedule-failed'}) + '\n')
            raise Failure('No se pudo programar el cambio de cuenta del servidor; reintentá aplicar la cuenta', 503)
    def change(self, req):
        agent, action = req.get('agent'), req.get('action')
        if agent not in AGENTS: raise Failure('Agente no compatible', 404)
        with self.lock():
            d = self.load(); state = d['agents'][agent]
            if action == 'create':
                name = label(req.get('label'))
                if any(p['label'].casefold() == name.casefold() for p in state['profiles']): raise Failure('Ya existe una cuenta con ese nombre', 409)
                if len(state['profiles']) >= 12: raise Failure('Máximo de 12 cuentas por agente')
                p = {'id': 'a-' + secrets.token_hex(8), 'label': name}
                self.prepare(agent, p['id']); state['profiles'].append(p)
            elif action in ['activate', 'rename']:
                p = self.profile(d, agent, req.get('id'))
                if action == 'activate':
                    if not self.identity(agent, p['id'])['connected']: raise Failure('Conectá esta cuenta antes de activarla', 409)
                    if self.login_busy(agent, p['id']): raise Failure('Esperá a que termine el login', 409)
                    if state.get('serverWide'): self.begin_switch(state, req.get('mode') or 'safe')
                    state['active'] = p['id']
                else:
                    name = label(req.get('label'))
                    if any(x['id'] != p['id'] and x['label'].casefold() == name.casefold() for x in state['profiles']): raise Failure('Nombre de cuenta duplicado', 409)
                    p['label'] = name
            elif action == 'enable-server':
                if agent != 'codex': raise Failure('La conexión de escritorio sólo aplica a Codex')
                if not self.identity(agent, state['active'])['connected']: raise Failure('Conectá la cuenta antes de habilitarla en el servidor', 409)
                self.enable_server(d)
                self.begin_switch(state, req.get('mode') or 'safe')
            elif action == 'cancel-switch':
                if agent != 'codex': raise Failure('La conexión de escritorio sólo aplica a Codex')
                self.revert_switch(d)
                atomic(self.root / 'desktop-status.json', json.dumps({'state': 'idle', 'selectedId': state['active'], 'updatedAt': int(time.time())}) + '\n')
            elif action == 'delete':
                p = self.profile(d, agent, req.get('id'))
                if p['id'] == 'current': raise Failure('La cuenta actual no se puede eliminar', 409)
                if p['id'] == state['active']: raise Failure('Activá otra cuenta antes de eliminarla', 409)
                if self.login_busy(agent, p['id']): raise Failure('Esperá a que termine el login', 409)
                state['profiles'] = [x for x in state['profiles'] if x['id'] != p['id']]
                # Solo perfiles creados por el panel viven bajo root/agent —
                # 'current' apunta al home nativo y ya está rechazado arriba.
                shutil.rmtree(self.profile_home(agent, p['id']), ignore_errors=True)
                lock = self.root / agent / (p['id'] + '.login-lock')
                if lock.exists(): lock.unlink()
                for suffix in ('.login-url', '.login-code'):
                    (self.root / agent / (p['id'] + suffix)).unlink(missing_ok=True)
                if agent == 'copilot':
                    safe(self.root / agent / (p['id'] + '.connected.json')).unlink(missing_ok=True)
            elif action != 'install': raise Failure('Acción no admitida')
            if action in ['create', 'install']:
                try: self.install(req['source'], req.get('serverSource'))
                except Exception:
                    # A failed install after prepare() must not leave an
                    # orphaned profile dir behind for an unsaved account.
                    if action == 'create':
                        shutil.rmtree(self.profile_home(agent, p['id']), ignore_errors=True)
                    raise
            self.save(d)
            if agent == 'codex' and state.get('serverWide') and action in ['activate', 'enable-server']:
                self.schedule_desktop()
        return {**self.listing(agent), 'createdId': p['id'] if action == 'create' else None}
    def invocation(self, agent, ident, args, login=False, server_default=False):
        d = self.load(); p = self.profile(d, agent, ident or d['agents'][agent]['active'])
        root = self.profile_home(agent, p['id']); native = root == self.home / AGENTS[agent]['root']
        shared_server = agent == 'codex' and server_default and d['agents']['codex'].get('serverWide')
        if shared_server:
            # The desktop must never block a correctly authenticated terminal.
            # Until its identity is verified, use the chosen profile's own
            # runtime rather than attaching to the old-account daemon.
            status = read_json(self.root / 'desktop-status.json')
            shared_server = status.get('selectedId') == p['id'] and status.get('state') == 'ready' and status.get('verified')
            if shared_server: root = safe(self.home / '.codex')
        if not native:
            # Reject command-line attempts to silently replace account credentials.
            if agent == 'codex' and any('cli_auth_credentials_store' in arg or 'chatgpt_base_url' in arg for arg in args):
                raise Failure('Usá la configuración de la cuenta elegida')
        exe = shutil.which(AGENTS[agent]['bin'])
        if agent == 'copilot':
            pnpm_cli = self.home / '.local/share/pnpm/bin/copilot'
            if os.access(pnpm_cli, os.X_OK): exe = str(pnpm_cli)
            if any(arg == '--config-dir' or arg.startswith('--config-dir=') for arg in args):
                raise Failure('Usá la carpeta de configuración de la cuenta elegida')
        if not exe: raise Failure('El agente no está instalado', 404)
        env = dict(os.environ); env['HOME'] = str(self.home)
        if agent == 'claude' and native:
            # With CLAUDE_CONFIG_DIR explicitly set, Claude relocates its
            # .claude.json metadata inside that directory. Keep legacy layout.
            env.pop('CLAUDE_CONFIG_DIR', None)
        elif agent == 'antigravity':
            if not native:
                # Perfil aislado: HOME propio y keyring bloqueado — agy lee el
                # token del archivo del perfil y no puede caer al bus global.
                env['HOME'] = str(root)
                env['DBUS_SESSION_BUS_ADDRESS'] = '/dev/null'
        else: env[AGENTS[agent]['env']] = str(root)
        if not native:
            if any(env.get(k) for k in ['OPENAI_WIF_PROVIDER_ID', 'OPENAI_WIF_RULE_ID', 'OPENAI_IDENTITY_TOKEN_FILE']):
                raise Failure('El entorno impone identidad federada; abrí una terminal sin esa identidad')
        # An explicitly chosen saved account must not be silently overridden
        # by an API credential inherited from an unrelated shell session.
        for key in ['OPENAI_API_KEY', 'CODEX_API_KEY', 'CODEX_ACCESS_TOKEN', 'ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN', 'CLAUDE_CODE_OAUTH_TOKEN']:
            env.pop(key, None)
        if agent == 'claude' and not native:
            settings = read_json(self.home / '.claude/settings.json')
            credential_keys = {'ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN', 'CLAUDE_CODE_OAUTH_TOKEN'}
            if credential_keys.intersection((settings.get('env') or {}).keys()) or settings.get('apiKeyHelper'):
                raise Failure('La configuración compartida de Claude impone credenciales de API; separá esa configuración antes de usar una cuenta de suscripción', 409)
        if agent == 'codex':
            # Each invocation owns its runtime; never attach to the other account's daemon.
            args = ([] if shared_server else ['--no-daemon']) + ([] if native and not shared_server else ['-c', 'cli_auth_credentials_store="file"']) + args
        if agent == 'copilot':
            for key in list(env):
                if key in {'COPILOT_GITHUB_TOKEN', 'GH_TOKEN', 'GITHUB_TOKEN', 'GH_ENTERPRISE_TOKEN',
                           'GITHUB_ENTERPRISE_TOKEN', 'COPILOT_PROVIDERS_CONFIG', 'COPILOT_OFFLINE',
                           'GH_HOST', 'COPILOT_GH_HOST'} or key.startswith('COPILOT_PROVIDER_'):
                    env.pop(key)
            env['GH_CONFIG_DIR'] = str(root / 'axon-gh')
            env['COPILOT_AUTO_UPDATE'] = 'false'
        return [exe, *args], env, p

def main():
    if len(sys.argv) > 1:
        action = sys.argv[1]
        agent = sys.argv[2] if len(sys.argv) > 2 else ''
        store = Store(os.path.expanduser('~'))
        if action in ['login', 'run-profile']:
            ident = sys.argv[3] if len(sys.argv) > 3 else ''
            args = sys.argv[4:]
        else: ident, args = None, sys.argv[3:]
        if action == 'status': print(json.dumps(store.listing(agent), ensure_ascii=False)); return
        if action not in ['run', 'run-profile', 'login']: raise Failure('Uso: axon-agent run|run-profile|login|status codex|claude|copilot [cuenta]')
        if action == 'login':
            d = store.load(); p = store.profile(d, agent, ident)
            private_dir(store.root / agent)
            fd = os.open(safe(store.root / agent / (ident + '.login-lock')), os.O_CREAT | os.O_RDWR | os.O_NOFOLLOW, 0o600)
            try:
                try: fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
                except BlockingIOError: raise Failure('Ya hay un login en curso para esta cuenta', 409)
                store.prepare(agent, ident)
                args = {'codex': ['login', '--device-auth'], 'claude': ['auth', 'login', '--claudeai'],
                        'copilot': ['login', '--device-code'],
                        'antigravity': ['-p', 'Login de cuenta completado. Cerrá esta terminal.']}[agent]
                argv, env, p = store.invocation(agent, ident, args, login=True)
                marker = safe(store.root / agent / (ident + '.login-url'))
                codefile = safe(store.root / agent / (ident + '.login-code'))
                if agent == 'antigravity': marker.unlink(missing_ok=True); codefile.unlink(missing_ok=True)
                print('Iniciar sesión · ' + p['label'] + '\nCompletá el login en tu navegador. La cuenta predeterminada no cambia.', flush=True)
                if agent == 'copilot':
                    print('Al abrir el enlace de GitHub, verificá que estés usando la cuenta que querés guardar en este perfil.', flush=True)
                if agent == 'antigravity':
                    print('Abrí la autorización desde el panel (o con la URL de abajo) y pegá acá el código que te da Google.', flush=True)
                    code = store.antigravity_login_driver(argv, env, marker, codefile)
                    if not code: marker.unlink(missing_ok=True); codefile.unlink(missing_ok=True)
                else:
                    code = subprocess.call(argv, env=env)
                if not code and agent == 'copilot' and (store.profile_home(agent, ident) / 'config.json').is_file():
                    atomic(store.root / agent / (ident + '.connected.json'), '{"connected":true}\n')
                if not code and not store.identity(agent, ident)['connected']: raise Failure('El login terminó, pero no se encontró una credencial local. Revisá el almacén nativo.', 409)
                sys.exit(code)
            finally: os.close(fd)
        if action == 'run' and args and args[0] in ['update', 'upgrade']:
            if agent == 'antigravity':
                # Binario propio con self-updater; no pasa por pnpm.
                exe = shutil.which('agy') or str(store.home / '.local/bin/agy')
                os.execvp(exe, [exe, 'update'])
            # Preserve the host's existing pnpm-only update routing. Native
            # Codex update may otherwise invoke a different package manager.
            sync = shutil.which('sync-tool')
            if sync and agent not in ['copilot', 'antigravity']: os.execvp(sync, [sync, '--only', agent, *args[1:]])
            manager = shutil.which('pnpm')
            if not manager: raise Failure('pnpm no está disponible para actualizar el agente')
            package = {'codex': '@openai/codex', 'claude': '@anthropic-ai/claude-code', 'copilot': '@github/copilot'}[agent]
            os.execvp(manager, [manager, 'add', '-g', package + '@latest'])
        argv, env, p = store.invocation(agent, ident, args, server_default=action == 'run')
        if sys.stderr.isatty() and not any(arg in ['--help', '-h', '--version', '-V'] for arg in args): print('\033[36m' + agent.title() + ' · ' + p['label'] + '\033[0m', file=sys.stderr)
        os.execvpe(argv[0], argv, env)
    else:
        req = json.load(sys.stdin); store = Store(req['home'])
        if req['action'] == 'list': result = store.listing(req['agent'])
        elif req['action'] == 'cancel-login': result = store.cancel_claude_login(req.get('id'), req.get('attempt'))
        elif req['action'] == 'login-code': result = store.login_code(req)
        else: result = store.change(req)
        print(json.dumps(result, ensure_ascii=False))

if __name__ == '__main__':
    try: main()
    except Failure as e:
        if len(sys.argv) > 1: print(str(e), file=sys.stderr); sys.exit(1)
        print(json.dumps({'ok': False, 'error': str(e), 'status': e.status}))
    except (OSError, KeyError, TypeError, ValueError):
        if len(sys.argv) > 1: print('No se pudo operar la cuenta; revisá los permisos y el registro.', file=sys.stderr); sys.exit(1)
        print(json.dumps({'ok': False, 'error': 'No se pudo operar el registro de cuentas', 'status': 409}))
