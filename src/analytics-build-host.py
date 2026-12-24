"""Publish a supported Astro preview build without replacing a working build on failure.

Runs as the host user. No caller-supplied shell commands are accepted.
Static builds are compiled into a staging directory and swapped in atomically.
Server builds (framework adapter output) are only published when the domain is
served by a known user systemd unit: they are compiled inside a bubblewrap
sandbox that keeps the final dist path, so no temporary path leaks into the
output, and the unit is restarted afterwards.
"""
import ctypes, errno, fcntl, hashlib, json, os, pathlib, shutil, stat, subprocess, sys, tempfile

request = json.loads(sys.argv[1])
root = os.path.normpath(request['root'])
entry = os.path.normpath(request['entry'])
domain = request['domain']
want_present = request['action'] == 'install'
kind = request.get('kind', 'astro')
service = request.get('service') if isinstance(request.get('service'), dict) else {}
stage = None
root_fd = None

class Refused(Exception): pass

def fail(message):
    raise Refused(message)

def service_serving():
    """True while the recorded systemd process still serves this site."""
    unit = service.get('unit'); pid = service.get('pid'); start = service.get('start')
    if not isinstance(unit, str) or not unit or any(not (c.isalnum() or c in '._:@-') for c in unit): return False
    if not isinstance(pid, int) or not isinstance(start, int) or pid <= 0: return False
    try:
        text = pathlib.Path('/proc', str(pid), 'stat').read_text()
        if int(text.rsplit(')', 1)[1].split()[19]) != start: return False
        cgroup = pathlib.Path('/proc', str(pid), 'cgroup').read_text()
    except (OSError, IndexError, ValueError): return False
    return any(line.rstrip().endswith('/' + unit) for line in cgroup.splitlines())

serving = kind == 'astro' and service_serving()

def source_snapshot():
    h = hashlib.sha256()
    skip = {'.git', 'node_modules', 'dist', '.astro', '.wrangler', '.vite', '.cache'}
    total = 0
    for base, dirs, files in os.walk(root, followlinks=False):
        dirs[:] = sorted(d for d in dirs if d not in skip and not d.startswith('.axon-analytics-'))
        if any(os.path.islink(os.path.join(base,d)) for d in dirs): fail('El proyecto contiene enlaces que no se pueden comprobar automáticamente.')
        for name in sorted(files):
            absolute = os.path.join(base, name)
            rel = os.path.relpath(absolute, root)
            if rel.startswith('.git' + os.sep): continue
            info = os.lstat(absolute)
            if stat.S_ISLNK(info.st_mode):
                fail('El proyecto contiene enlaces que no se pueden comprobar automáticamente.')
            if not stat.S_ISREG(info.st_mode): continue
            total += 1
            if total > 50000: fail('El proyecto es demasiado grande para comprobar cambios automáticamente.')
            h.update((rel + '\0' + str(info.st_ino) + ':' + str(info.st_size) + ':' + str(info.st_mtime_ns)).encode('utf8', 'surrogateescape'))
    return h.digest()

def no_other_changes(index_mtime):
    # Refuse to publish unrelated working-tree changes. For unversioned
    # projects, compare source mtimes with the currently served build.
    check = subprocess.run(['git', '-C', root, 'rev-parse', '--show-toplevel'], stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, text=True)
    if check.returncode == 0:
        repo = os.path.realpath(check.stdout.strip())
        result = subprocess.run(['git','-C',repo,'status','--porcelain=v1','-z','--untracked-files=normal'], stdout=subprocess.PIPE, stderr=subprocess.DEVNULL)
        if result.returncode: fail('No se pudo comprobar el estado del proyecto.')
        expected = os.path.relpath(entry, repo).encode()
        root_prefix = os.path.relpath(root, repo).encode()
        backup_prefix = (b'' if root_prefix == b'.' else root_prefix + b'/') + b'.axon-analytics-stage-'
        for record in result.stdout.split(b'\0'):
            if not record: continue
            if record[:2] == b'??' and record[3:].startswith(backup_prefix): continue
            if len(record) < 4 or record[:2] not in (b' M', b'M ', b'MM') or record[3:] != expected:
                fail('Hay otros cambios en el proyecto; no se publicó una compilación nueva.')
    skip = {'.git','node_modules','dist','.astro','.wrangler','.vite','.cache'}
    total = 0
    for current, dirs, files in os.walk(root, followlinks=False):
        dirs[:] = [x for x in dirs if x not in skip and not x.startswith('.axon-analytics-')]
        if any(os.path.islink(os.path.join(current,d)) for d in dirs): fail('El proyecto contiene enlaces que no se pueden comprobar automáticamente.')
        for name in files:
            file = os.path.join(current,name)
            if file == entry: continue
            try: item = os.lstat(file)
            except OSError: fail('El proyecto cambió mientras se revisaba.')
            if stat.S_ISLNK(item.st_mode): fail('El proyecto contiene enlaces que no se pueden comprobar automáticamente.')
            if stat.S_ISREG(item.st_mode) and item.st_mtime_ns > index_mtime:
                fail('Hay otros cambios posteriores a la compilación publicada; no se publicó una nueva.')
            total += 1
            if total > 50000: fail('El proyecto es demasiado grande para comprobar cambios automáticamente.')

try:
    if not os.path.isabs(root) or os.path.realpath(root) != root or not entry.startswith(root + os.sep): fail('No se pudo validar la carpeta del proyecto.')
    root_fd = os.open(root, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
    root_stat = os.fstat(root_fd)
    fcntl.flock(root_fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
    package = json.loads(pathlib.Path(root,'package.json').read_text())
    scripts = package.get('scripts') or {}
    dependencies = {**(package.get('dependencies') or {}), **(package.get('devDependencies') or {})}
    build_script = scripts.get('build','').strip()
    if kind == 'astro' and ('astro' not in dependencies or build_script != 'astro build'): fail('Este tipo de compilación requiere una publicación manual.')
    if kind == 'vite' and ('vite' not in dependencies or build_script not in ('vite build','tsc --noEmit && vite build')): fail('Este tipo de compilación requiere una publicación manual.')
    if kind not in ('astro','vite'): fail('Este tipo de compilación requiere una publicación manual.')
    if kind == 'astro' and not serving and any(name in dependencies for name in ('@astrojs/cloudflare','@astrojs/node','@astrojs/vercel','@astrojs/netlify')):
        fail('El sitio usa un adaptador de servidor; necesita su publicación habitual. Se conservó la versión anterior.')
    if service and not serving:
        fail('El servicio que publica el sitio cambió; no se pudo confirmar el destino. Se conservó la versión anterior.')
    dist = os.path.join(root,'dist')
    di = os.lstat(dist)
    if not stat.S_ISDIR(di.st_mode) or di.st_uid != os.getuid() or os.path.islink(dist): fail('No se pudo validar la compilación actual.')
    index = next((p for p in (os.path.join(dist,'client','index.html'),os.path.join(dist,'index.html')) if os.path.isfile(p)), None)
    if not index: fail('No se pudo localizar la página principal de la compilación actual.')
    no_other_changes(os.stat(index).st_mtime_ns)
    before = source_snapshot()
    stage = tempfile.mkdtemp(prefix='.axon-analytics-stage-',dir=root)
    stage_stat = os.lstat(stage)
    env = dict(os.environ, ASTRO_TELEMETRY_DISABLED='1', CI='1', npm_config_verify_deps_before_run='false')
    if kind == 'vite' and build_script.startswith('tsc '):
        check = subprocess.run(['pnpm','exec','tsc','--noEmit'],cwd=root,env=env,stdout=subprocess.DEVNULL,stderr=subprocess.DEVNULL,timeout=90)
        if check.returncode: fail('La comprobación del proyecto falló; se conservó la versión anterior.')
    isolated = serving and shutil.which('bwrap') is not None
    if isolated:
        # Adapter output keeps absolute references to its build directory, so
        # the stage is bound over the real dist path: the compiled code points
        # at the final location and no temporary path can leak into it.
        command = ['bwrap','--ro-bind','/','/','--bind',root,root,'--bind','/tmp','/tmp',
                   '--bind',stage,dist,'--dev','/dev','--proc','/proc','--chdir',root,
                   '--setenv','ASTRO_TELEMETRY_DISABLED','1','--setenv','CI','1',
                   '--setenv','npm_config_verify_deps_before_run','false',
                   '--setenv','XDG_CACHE_HOME',os.path.join(root,'.cache'),
                   '--','pnpm','exec',kind,'build','--outDir',dist]
        build = subprocess.run(command,cwd=root,env=dict(os.environ),stdout=subprocess.DEVNULL,stderr=subprocess.DEVNULL,timeout=150)
    else:
        command = ['pnpm','exec',kind,'build','--outDir',stage]
        if kind == 'vite': command.append('--emptyOutDir')
        build = subprocess.run(command,cwd=root,env=env,stdout=subprocess.DEVNULL,stderr=subprocess.DEVNULL,timeout=150)
    if build.returncode: fail('La compilación no se completó; se conservó la versión anterior.')
    server_output = os.path.isdir(os.path.join(stage,'server')) or os.path.exists(os.path.join(stage,'_worker.js')) or os.path.isdir(os.path.join(stage,'client'))
    # Without an isolated compile, a staging path would leak into server
    # output; and without a known serving unit there is no way to put the new
    # build live. Both cases keep the previous build.
    if server_output and not isolated:
        fail('El sitio usa un servidor compilado; necesita su publicación habitual. Se conservó la versión anterior.')
    built = next((p for p in (os.path.join(stage,'client','index.html'),os.path.join(stage,'index.html')) if os.path.isfile(p)), None)
    if not built or not os.path.realpath(built).startswith(stage + os.sep): fail('La compilación no generó una página principal válida; se conservó la versión anterior.')
    with open(built,encoding='utf8') as f: html=f.read(2_000_000)
    if (('data-axon-domain="'+domain+'"') in html) != want_present: fail('No se pudo validar el código en la compilación; se conservó la versión anterior.')
    # A static build must not retain absolute references to its temporary path.
    for current, dirs, files in os.walk(stage,followlinks=False):
        dirs[:] = [d for d in dirs if not os.path.islink(os.path.join(current,d))]
        for name in files:
            file=os.path.join(current,name)
            if os.path.islink(file): fail('La compilación contiene un enlace no verificable; se conservó la versión anterior.')
            if name.endswith(('.html','.js','.mjs','.json','.css')):
                with open(file,'rb') as source:
                    tail=b''
                    while True:
                        block=source.read(1024*1024)
                        if not block: break
                        content=tail+block
                        if os.fsencode(stage) in content: fail('La compilación depende de una ruta temporal; se conservó la versión anterior.')
                        tail=content[-len(os.fsencode(stage)):]
    # Existing clients may still request immutable hashed files from the old
    # page after the swap. Keep old Astro assets which are absent from the new
    # build, at every layout level the two builds share.
    old_client = os.path.isdir(os.path.join(dist,'client'))
    new_client = os.path.isdir(os.path.join(stage,'client'))
    if old_client == new_client:
      bases = [(dist,stage)] + ([(os.path.join(dist,'client'),os.path.join(stage,'client'))] if old_client else [])
      for old_base,new_base in bases:
        for asset_folder in ('_astro','assets'):
          old_assets=os.path.join(old_base,asset_folder); new_assets=os.path.join(new_base,asset_folder)
          if os.path.isdir(old_assets) and not os.path.islink(old_assets):
            for current, dirs, files in os.walk(old_assets,followlinks=False):
                dirs[:] = [d for d in dirs if not os.path.islink(os.path.join(current,d))]
                relative=os.path.relpath(current,old_assets)
                dest=os.path.join(new_assets,relative)
                if os.path.islink(dest): fail('No se pudo conservar recursos anteriores de forma segura.')
                os.makedirs(dest,exist_ok=True)
                for name in files:
                    source=os.path.join(current,name); target=os.path.join(dest,name)
                    if not os.path.islink(source) and os.path.isfile(source) and not os.path.lexists(target): shutil.copy2(source,target)
    current = os.lstat(dist)
    current_stage = os.lstat(stage)
    if not stat.S_ISDIR(current_stage.st_mode) or (current_stage.st_dev,current_stage.st_ino)!=(stage_stat.st_dev,stage_stat.st_ino) or (current.st_dev,current.st_ino)!=(di.st_dev,di.st_ino) or (os.stat(root).st_dev,os.stat(root).st_ino)!=(root_stat.st_dev,root_stat.st_ino) or source_snapshot()!=before:
        fail('El proyecto cambió durante la compilación; se conservó la versión anterior.')
    if request.get('ownerPid') and request.get('ownerStart'):
        try:
            owner = pathlib.Path('/proc',str(request['ownerPid']),'stat').read_text().rsplit(')',1)[1].split()[19]
        except (OSError,IndexError): owner = ''
        if owner != request['ownerStart']: fail('AXON se reinició durante la compilación; se conservó la versión anterior.')
    if serving and not service_serving(): fail('El servicio del sitio cambió durante la compilación; se conservó la versión anterior.')
    # Exchange directories in one filesystem operation: there is no interval
    # in which dist is missing. The stage path becomes the rollback copy.
    libc = ctypes.CDLL(None,use_errno=True)
    renameat2 = getattr(libc,'renameat2',None)
    if not renameat2: fail('El sistema no admite publicación atómica; se conservó la versión anterior.')
    if renameat2(-100,os.fsencode(stage),-100,os.fsencode(dist),2) != 0:
        fail('No se pudo publicar de forma atómica; se conservó la versión anterior.')
    restart = 'none'
    if isolated and server_output:
        # The serving unit holds the previous build in memory (adapter runtimes
        # do); restart it so the swapped-in build is the one being served.
        env = dict(os.environ)
        runtime = '/run/user/%d' % os.getuid()
        env['XDG_RUNTIME_DIR'] = runtime
        env['DBUS_SESSION_BUS_ADDRESS'] = 'unix:path=' + runtime + '/bus'
        try:
            code = subprocess.run(['systemctl','--user','restart',service.get('unit')],env=env,stdout=subprocess.DEVNULL,stderr=subprocess.DEVNULL,timeout=30).returncode
            restart = 'done' if code == 0 else 'failed'
        except (OSError, subprocess.TimeoutExpired): restart = 'failed'
    print(json.dumps({'ok':True,'backup':stage,'restart':restart}))
    stage = None
except BlockingIOError:
    print(json.dumps({'ok':False,'message':'Otra publicación está en curso; se conservó la versión anterior.'}))
except subprocess.TimeoutExpired:
    print(json.dumps({'ok':False,'message':'La compilación tardó demasiado; se conservó la versión anterior.'}))
except Refused as error:
    print(json.dumps({'ok':False,'message':str(error)}))
except Exception:
    print(json.dumps({'ok':False,'message':'No se pudo completar la publicación; se conservó la versión anterior.'}))
finally:
    if stage:
        try: shutil.rmtree(stage)
        except OSError: pass
    if root_fd is not None: os.close(root_fd)
