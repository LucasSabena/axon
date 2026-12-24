import type { Hono } from 'hono';
import { createHash } from 'node:crypto';
import path from 'node:path';
import { hostExec } from './host';
import { runJob, getJob, runningJobs } from './jobs';
import { q, BOT_USER, DATA, KEYRING_DIR, SERVICE, heavyBusy, jobRunning } from './openbot-shared';
import { actionBusy } from './openbot';
import { actor, body, only, protect } from './storage/http';
import { MaintenanceError } from './storage/types';

const bots = {
  // Instalación directa (instalador oficial, desde 2026-12-05): servicio openbot.service, sin contenedor.
  openbot: { name: 'OpenBot' },
  openbotck: { name: 'OpenBot (CopilotKit)', container: 'openbot-ck', volume: 'openbot-ck-data', project: 'openbotck-server', repository: 'ghcr.io/copilotkit/openbot', destination: '/var/lib/postgresql' },
  mausbot: { name: 'MausBot' },
} as const;
type BotId = keyof typeof bots;
type Resource = { label: string; location: string };
type Step = { label: string; cmd: string; user: 'root' | 'user'; displayCommand: string; timeoutMs?: number };
type Inspect = { id: string; project: string; directory: string; image: string; state: string; volumes: { Type: string; Name?: string; Destination: string; Source: string }[] };
const userSystemd = 'export XDG_RUNTIME_DIR=/run/user/$(id -u) DBUS_SESSION_BUS_ADDRESS=unix:path=/run/user/$(id -u)/bus; systemctl --user';
const openbotUnits = ['openbot-safe-update', 'openbot-backup'];
const mausUnit = 'openmausbot.service';
const busy = new Set<BotId>();
const uninstallJobs = new Map<BotId, string>();
const botId = (id: string): BotId => {
  if (!Object.hasOwn(bots, id)) throw new MaintenanceError('Instalación desconocida', 404);
  return id as BotId;
};
const fail = (message: string) => { throw new MaintenanceError(message, 409); };

async function host(command: string, user: 'user' | 'root' = 'user', timeoutMs = 15_000) {
  const r = await hostExec(command, { user, timeoutMs });
  if (!r.ok) throw new MaintenanceError('No se pudo verificar el inventario de la instalación en el host', 503);
  return r.stdout.trim();
}

// Inspect paths without opening contents. Recursive removal rejects mount
// points and symlink ancestors, including same-device bind mounts.
const fileWorker = String.raw`
import json, os, re, shutil, stat, sys
from pathlib import Path
action, *items = sys.argv[1:]
mounts = [Path(re.sub(r'\\([0-7]{3})', lambda m: chr(int(m[1], 8)), l.split()[4]))
          for l in open('/proc/self/mountinfo')]

def identify(p, kind):
    if any(parent.is_symlink() for parent in p.parents):
        sys.exit('Hay un enlace simbólico en la ruta del recurso')
    try: s = p.lstat()
    except FileNotFoundError: return ''
    if kind == 'directory' and (not stat.S_ISDIR(s.st_mode) or any(m == p or p in m.parents for m in mounts)):
        sys.exit('La carpeta cambió de tipo o contiene un punto de montaje')
    if kind == 'file' and not stat.S_ISREG(s.st_mode):
        sys.exit('El archivo cambió de tipo')
    if kind.startswith('link:') and (not stat.S_ISLNK(s.st_mode) or os.readlink(p) != kind[5:]):
        sys.exit('El acceso directo apunta a otra instalación')
    return f'{s.st_dev}:{s.st_ino}'

if action == 'stat':
    print(json.dumps([identify(Path(p), k) for p, k in zip(items[::2], items[1::2])]))
else:
    p, kind, expected = items
    p = Path(p)
    ident = identify(p, kind)
    if not ident: sys.exit(0)
    if ident != expected: sys.exit('El recurso cambió desde la confirmación')
    if kind == 'directory': shutil.rmtree(p)
    else: p.unlink()
`;
const fileCmd = (action: string, args: string[]) => `python3 -c ${q(fileWorker)} ${[action, ...args].map(q).join(' ')}`;

function automation(units: string[], user: 'root' | 'user'): Step[] {
  if (!units.length) return [];
  const ctl = user === 'user' ? userSystemd : 'systemctl';
  const timers = units.filter(unit => unit.endsWith('.timer'));
  const services = units.filter(unit => unit.endsWith('.service'));
  // Disable timers before stopping services to avoid queued activations.
  const commands = [];
  if (timers.length) commands.push(`${ctl} disable --now ${timers.join(' ')}`);
  if (services.length) commands.push(`${ctl} stop ${services.join(' ')}`);
  if (user === 'root' && services.includes(mausUnit)) commands.push(`${ctl} disable ${mausUnit}`);
  return commands.map(cmd => ({ label: 'Detener y desactivar unidades', cmd, user, displayCommand: 'systemctl' }));
}

export async function botInventory(id: BotId, home: string, readHost = host) {
  if (!/^\/[\w./-]+$/.test(home) || home === '/' || path.normalize(home) !== home) fail('Ruta del usuario del host inválida');
  const runtime: Resource[] = [], data: Resource[] = [], shared: Resource[] = [];
  const steps: Step[] = [], purge: Step[] = [], identity: unknown[] = [];
  const add = (list: Step[], label: string, cmd: string, user: Step['user'] = 'user') =>
    list.push({ label, cmd, user, displayCommand: label });
  async function files(items: [location: string, kind: string, label: string, role: 'runtime' | 'data'][], user: Step['user'] = 'user') {
    if (!items.length) return;
    const signatures = JSON.parse(await readHost(fileCmd('stat', items.flatMap(([location, kind]) => [location, kind])), user)) as string[];
    items.forEach(([location, kind, label, role], index) => {
      const signature = signatures[index];
      if (!signature) return;
      identity.push([location, signature]);
      (role === 'runtime' ? runtime : data).push({ label, location });
      add(role === 'runtime' ? steps : purge, `Eliminar ${label.toLowerCase()}`, fileCmd('remove', [location, kind, signature]), user);
    });
  }

  async function units(names: string[], root = false) {
    const directory = root ? '/etc/systemd/system' : `${home}/.config/systemd/user`;
    const user = root ? 'root' : 'user';
    const ctl = root ? 'systemctl' : userSystemd;
    const found: string[] = [];
    for (const unit of names) {
      const raw = await readHost(`${ctl} show ${unit} -p LoadState -p FragmentPath -p DropInPaths -p ExecStart -p Unit --no-pager || [ "$?" -eq 1 ]`, user);
      const props = Object.fromEntries(raw.split('\n').map(line => [line.split('=', 1)[0], line.slice(line.indexOf('=') + 1)]));
      if (props.LoadState === 'not-found') continue;
      const file = `${directory}/${unit}`;
      const dropIn = root ? `${file}.d/axon-stable-path.conf`
        : unit === 'openbot-backup.service' ? `${file}.d/keep.conf` : '';
      if (props.LoadState !== 'loaded' || props.FragmentPath !== file || (props.DropInPaths && props.DropInPaths !== dropIn)) {
        fail(`La unidad ${unit} tiene una ubicación o configuración ajena a esta instalación`);
      }
      if (unit.endsWith('.service')) {
        const expected = id === 'openbot'
          ? `${home}/openbot-server/bin/${unit === 'openbot-update.service' ? 'safe-update' : unit.slice(8, -8)}.sh`
          : `${home}/.local/share/pnpm/bin/openmausbot`;
        if (!props.ExecStart?.includes(`path=${expected} ;`) || (id === 'mausbot' && !props.ExecStart?.includes(`--data-dir ${home}/.openmausbot`))) {
          fail(`La unidad ${unit} ejecuta otra instalación`);
        }
      } else if (props.Unit !== unit.replace(/\.timer$/, '.service')) {
        fail(`El temporizador ${unit} activa otra instalación`);
      }
      found.push(unit);
      const owned: [string, string, string, 'runtime'][] = [[file, 'file', unit, 'runtime']];
      if (props.DropInPaths) owned.push([dropIn, 'file', `Configuración de ${unit}`, 'runtime']);
      await files(owned, user);
      if (props.DropInPaths) add(steps, 'Limpiar directorio de la unidad si quedó vacío', `rmdir -- ${q(file + '.d')} 2>/dev/null || true`, user);
    }
    return { found, reload: () => add(steps, 'Recargar unidades de systemd', `${ctl} daemon-reload`, user) };
  }

  if (id === 'mausbot') {
    const system = await units([mausUnit], true);
    const sentinel = await units(['openmausbot-sentinel.timer', 'openmausbot-sentinel.service']);
    steps.unshift(...automation(sentinel.found, 'user'), ...automation(system.found, 'root'));
    if (system.found.length) system.reload();
    if (sentinel.found.length) sentinel.reload();
    const cli = `${home}/.local/share/pnpm/bin/openmausbot`;
    const installed = await readHost(`set -o pipefail; pnpm list -g --depth 0 --json | python3 -c 'import json,sys; print(next((info["version"] for p in json.load(sys.stdin) if (info := p.get("dependencies", {}).get("openmausbot"))), ""))'`);
    if (installed) {
      runtime.push({ label: 'Paquete pnpm de MausBot', location: cli });
      identity.push([cli, installed]);
      add(steps, 'Desinstalar el paquete de MausBot', 'pnpm remove -g openmausbot');
    }
    const running = !!system.found.length && await readHost(`systemctl is-active ${mausUnit} || true`) === 'active';
    await files([
      [`${home}/.openmausbot`, 'directory', 'Chats, agentes, accesos, configuración y navegador privado (perfiles y herramientas)', 'data'],
      [`${home}/.local/state/openmausbot-sentinel`, 'directory', 'Historial y archivos del diagnóstico', 'data'],
    ]);
    shared.push({ label: 'Chrome del sistema, perfiles de AXON y cuentas de los proveedores', location: 'Recursos del host' });
    return finish(running, system.found.includes(mausUnit));
  }

  if (id === 'openbot') {
    // Las tareas de binary (backup y actualización segura) primero, para que no arranquen a mitad de la baja.
    const timerUnits = await units(openbotUnits.flatMap(unit => [`${unit}.timer`, `${unit}.service`]));
    steps.unshift(...automation(timerUnits.found, 'user'));
    if (timerUnits.found.length) timerUnits.reload();
    const version = await readHost('test -x /opt/OpenBot/app/openbot && openbot version 2>/dev/null | head -n 1 || true');
    if (version) {
      identity.push(['openbot', version]);
      runtime.push({ label: `Programa y servicio de OpenBot ${version} (instalador oficial)`, location: `/opt/OpenBot y ${SERVICE}` });
      // `openbot uninstall` cierra la sesión del servidor y quita programa, servicio y perfil de AppArmor. Los datos quedan.
      add(steps, 'Desinstalar OpenBot', 'sudo -n openbot uninstall');
      steps[steps.length - 1].timeoutMs = 180_000;
    }
    if (await readHost(`id -u ${BOT_USER} >/dev/null 2>&1 && echo yes || true`) === 'yes') {
      identity.push(['user', await readHost(`id -u ${BOT_USER}`)]);
      data.push({ label: 'Base de datos, agentes, conversaciones, memorias, skills y navegador (usuario openbot)', location: DATA });
      data.push({ label: 'Llavero que descifra la sesión y su copia', location: `${KEYRING_DIR} y /srv/openbot-keyring` });
      add(purge, 'Eliminar el usuario openbot y sus datos', `sudo -n userdel --remove ${BOT_USER} && sudo -n rm -rf ${KEYRING_DIR} /srv/openbot-keyring`);
      purge[purge.length - 1].timeoutMs = 600_000;
    }
    await files([
      [`${home}/openbot-server`, 'directory', 'Scripts de backup y actualización, estado y copias locales', 'data'],
      [`${home}/.local/bin/openbotctl`, 'link:' + `${home}/openbot-server` + '/bin/openbotctl', 'Acceso directo openbotctl', 'runtime'],
    ]);
    if ((await readHost('mountpoint -q /mnt/DATOS && echo mounted || true')) === 'mounted') {
      await files([['/mnt/DATOS/ia/openbot-backups', 'directory', 'Copias automáticas en el disco DATOS', 'data']]);
      await files([['/mnt/DATOS/ia/openbot-mirror', 'directory', 'Espejo de los datos para los backups', 'data']], 'root');
    } else shared.push({ label: 'Copias automáticas inaccesibles con el disco desmontado', location: '/mnt/DATOS/ia/openbot-backups' });
    shared.push({ label: 'Accesos directos de rutas viejas del Docker', location: '/data y /host' });
    shared.push({ label: 'Permisos de openbot sobre carpetas de trabajo (ACL)', location: '/home/binary/Proyectos, server-stack, /mnt/DATOS…' });
    shared.push({ label: 'Docker viejo de OpenBot (contenedor y volumen), si todavía existen', location: 'openbot-docker-viejo, openbot-data' });
    const running = !!version && await readHost(`systemctl is-active ${SERVICE} || true`) === 'active';
    return finish(running, !!version);
  }

  const spec = bots[id], directory = `${home}/${spec.project}`;
  const network = `${spec.project}_default`;
  const inspectFormat = '{"id":{{json .Id}},"project":{{json (index .Config.Labels "com.docker.compose.project")}},"directory":{{json (index .Config.Labels "com.docker.compose.project.working_dir")}},"image":{{json .Config.Image}},"state":{{json .State.Status}},"volumes":{{json .Mounts}}}';
  const names = await readHost("docker ps -a --format '{{.Names}}'");
  const current: Inspect | null = names.split('\n').includes(spec.container)
    ? JSON.parse(await readHost(`docker container inspect --format ${q(inspectFormat)} ${q(spec.container)}`))
    : null;
  if (current) {
    if (current.project !== spec.project || current.directory !== directory ||
        !(current.image.startsWith(spec.repository + ':') || current.image.startsWith(spec.repository + '@')) ||
        current.volumes.filter(m => m.Type === 'volume').some(m => m.Name !== spec.volume || m.Destination !== spec.destination) ||
        !current.volumes.some(m => m.Type === 'volume' && m.Name === spec.volume && m.Destination === spec.destination)) {
      fail('El contenedor o sus volúmenes no coinciden con la instalación conocida');
    }
    identity.push(current.id);
    runtime.push({ label: 'Contenedor, navegador y archivos de su capa interna', location: spec.container });
    add(steps, 'Detener el contenedor', `docker stop -t 60 ${q(current.id)}`);
    steps[steps.length - 1].timeoutMs = 100_000;
    add(steps, 'Eliminar el contenedor', `docker rm ${q(current.id)}`);
    for (const mount of current.volumes.filter(m => m.Type === 'bind')) {
      shared.push({ label: 'Montaje del host', location: mount.Source });
    }
  }
  const members = (await readHost(`docker ps -aq --no-trunc --filter ${q('volume=' + spec.volume)}`)).split('\n').filter(Boolean);
  const volumeNames = (await readHost("docker volume ls --format '{{.Name}}'")).split('\n');
  if (volumeNames.includes(spec.volume)) {
    const volume = JSON.parse(await readHost(`docker volume inspect --format '{{json .}}' ${q(spec.volume)}`));
    const owned = volume.Labels?.['com.docker.compose.project'] === spec.project;
    if (owned && volume.Driver === 'local' && !Object.keys(volume.Options || {}).length && members.every(member => member === current?.id)) {
      identity.push([spec.volume, volume.CreatedAt]);
      data.push({ label: 'Base de datos, configuración y espacios de trabajo', location: spec.volume });
      // Docker also rejects removal if another container attaches after inspection.
      add(purge, 'Eliminar el volumen de datos', `test "$(docker volume inspect --format '{{.CreatedAt}}' ${q(spec.volume)})" = ${q(volume.CreatedAt)} && docker volume rm ${q(spec.volume)}`);
    } else shared.push({ label: 'Volumen compartido o de propiedad sin verificar', location: spec.volume });
  }
  if ((await readHost("docker network ls --format '{{.Name}}'")).split('\n').includes(network)) {
    const info = JSON.parse(await readHost(`docker network inspect --format '{{json .}}' ${q(network)}`));
    if (info.Labels?.['com.docker.compose.project'] === spec.project && Object.keys(info.Containers || {}).every(member => member === current?.id)) {
      identity.push(info.Id);
      runtime.push({ label: 'Red Docker de la instalación', location: network });
      add(steps, 'Eliminar la red Docker', `docker network rm ${q(info.Id)}`);
    } else shared.push({ label: 'Red Docker compartida o de propiedad sin verificar', location: network });
  }
  await files([[directory, 'directory', 'Archivo Compose, configuración y secretos locales', 'data']]);
  shared.push({ label: 'Caché de imágenes del host', location: spec.repository });
  return finish(current?.state === 'running', !!current);

  function finish(running: boolean, canStart: boolean) {
    const plan = createHash('sha256').update(JSON.stringify({ id, identity, runtime, data, shared })).digest('hex');
    return { plan, runtime, data, shared, running, canStart, installed: runtime.length > 0, steps, purge };
  }
}

export function registerBotLifecycle(app: Hono, home: () => Promise<string>) {
  protect(app, '/api/bot-lifecycle', 4096);
  for (const id of Object.keys(bots) as BotId[]) {
    const related = id === 'mausbot' ? ['/api/mausbot/*', '/api/mausbot-sessions/*'] : [`/api/${id}/*`];
    for (const route of related) app.use(route, async (c, next) => {
      if (['GET', 'HEAD'].includes(c.req.method)) return next();
      if (busy.has(id) || getJob(uninstallJobs.get(id) || '')?.status === 'running') {
        return c.json({ ok: false, error: 'Hay otra operación en curso para esta instalación' }, 409);
      }
      busy.add(id);
      try { await next(); } finally { busy.delete(id); }
    });
  }
  app.get('/api/bot-lifecycle/:id', async c => {
    const id = botId(c.req.param('id'));
    const { steps, purge, ...info } = await botInventory(id, await home());
    return c.json({ ok: true, name: bots[id].name, ...info, job: uninstallJobs.get(id) || null });
  });
  app.post('/api/bot-lifecycle/:id', async c => {
    actor(c);
    const id = botId(c.req.param('id'));
    const input = await body(c, 4096); only(input, ['action', 'plan', 'data']);
    if (busy.has(id) || getJob(uninstallJobs.get(id) || '')?.status === 'running' ||
        (id === 'openbot' && (jobRunning() || heavyBusy() || actionBusy())) ||
        (id === 'mausbot' && runningJobs().some(job => job.title === 'Instalar el navegador de MausBot'))) {
      fail('Hay otra operación en curso para esta instalación. Esperá a que termine.');
    }
    busy.add(id);
    try {
      const inventory = await botInventory(id, await home());
      if (id === 'mausbot' && (input.action === 'start' || input.action === 'stop') && inventory.canStart) {
        const command = input.action === 'start' ? 'enable --now' : 'disable --now';
        await host(`systemctl ${command} ${mausUnit} >/dev/null`, 'root', 45_000);
        const state = await host(`systemctl is-active ${mausUnit} || true`, 'root');
        if (state !== (input.action === 'start' ? 'active' : 'inactive')) fail('El servicio no llegó al estado solicitado');
        return c.json({ ok: true });
      }
      if (input.action !== 'uninstall' || !['keep', 'delete'].includes(String(input.data))) {
        throw new MaintenanceError('Acción o modo de datos inválido', 400);
      }
      if (input.plan !== inventory.plan) fail('El inventario cambió. Volvé a abrir la confirmación.');
      if (id === 'openbot') {
        const state = await host(`${userSystemd} is-active openbot-safe-update.service openbot-backup.service || true`);
        if (/^(active|activating|deactivating)$/m.test(state)) fail('OpenBot está ejecutando una copia o actualización. Esperá a que termine.');
      }
      const steps = [...inventory.steps, ...(input.data === 'delete' ? inventory.purge : [])];
      if (!steps.length) fail('No quedan recursos seleccionados para eliminar');
      const job = runJob(`Desinstalar ${bots[id].name}`, steps.map(step => ({ ...step, group: id })));
      uninstallJobs.set(id, job.id);
      return c.json({ ok: true, job });
    } finally { busy.delete(id); }
  });
}
