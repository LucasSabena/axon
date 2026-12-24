import { expect, test } from 'bun:test';
import { mkdtemp, mkdir, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { botInventory } from './bot-lifecycle';

const expected = {
  openbot: { container: 'openbot', volume: 'openbot-data', project: 'openbot-server', repository: 'ghcr.io/nightly-labs/openbot', mount: '/data' },
  openbotck: { container: 'openbot-ck', volume: 'openbot-ck-data', project: 'openbotck-server', repository: 'ghcr.io/copilotkit/openbot', mount: '/var/lib/postgresql' },
};

function dockerFixture(home: string, id: keyof typeof expected, differentOwner = false, sharedVolume = false) {
  const { container, volume, project, repository, mount } = expected[id];
  const containerId = 'a'.repeat(64);
  return async (cmd: string) => {
    if (cmd.startsWith('python3 -c')) {
      const child = Bun.spawn(['bash', '-c', cmd], { stdout: 'pipe', stderr: 'pipe' });
      const [out, error, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
      if (code) throw new Error(error.trim());
      return out.trim();
    }
    if (cmd.startsWith('docker ps -a --format')) return 'openbot\nopenbot-ck';
    if (cmd.startsWith('docker container inspect') && cmd.endsWith(`'${container}'`)) return JSON.stringify({
      id: containerId, project: differentOwner ? 'unrelated-project' : project, directory: path.join(home, project),
      image: repository + ':test', state: 'running',
      volumes: [{ Type: 'volume', Name: volume, Destination: mount }, { Type: 'bind', Source: path.join(home, 'shared') }],
    });
    if (cmd.startsWith('docker ps -aq') && cmd.includes(`'volume=${volume}'`)) return sharedVolume ? containerId + '\n' + 'b'.repeat(64) : containerId;
    if (cmd.startsWith('docker volume ls')) return 'openbot-data\nopenbot-ck-data';
    if (cmd.startsWith('docker volume inspect') && cmd.endsWith(`'${volume}'`)) return JSON.stringify({
      Driver: 'local', CreatedAt: 'fixture', Labels: { 'com.docker.compose.project': project },
    });
    if (cmd.startsWith('docker network ls')) return '';
    if (cmd.includes('systemctl --user show')) return 'LoadState=not-found';
    if (cmd.startsWith('mountpoint')) return '';
    throw new Error('Comando inesperado en la fixture');
  };
}

test('CopilotKit limita la baja a su propio contenedor y sólo borra datos en modo eliminar', async () => {
  const home = await mkdtemp(path.join(tmpdir(), 'axon-bot-fixture-'));
  try {
    const other = path.join(home, 'openbot-server');
    const target = path.join(home, 'openbotck-server');
    await mkdir(other);
    await mkdir(target);
    await writeFile(path.join(other, 'keep'), 'OpenBot');
    await symlink(other, path.join(target, 'shared'));
    const plan = await botInventory('openbotck', home, dockerFixture(home, 'openbotck'));
    expect(plan.data.map(r => r.location)).toEqual(['openbot-ck-data', target]);
    expect(plan.steps.map(step => step.cmd).join('\n')).not.toContain('docker volume rm');
    const dataFileStep = plan.purge.find(step => step.cmd.startsWith('python3 -c'));
    expect(dataFileStep).toBeDefined();
    const child = Bun.spawn(['bash', '-c', dataFileStep!.cmd], { stdout: 'ignore', stderr: 'pipe' });
    expect(await child.exited).toBe(0);
    expect(await Bun.file(path.join(other, 'keep')).text()).toBe('OpenBot');
    await expect(readFile(path.join(target, 'shared', 'keep'))).rejects.toThrow();
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});

test('el inventario bloquea un contenedor ajeno y conserva un volumen compartido', async () => {
  const home = await mkdtemp(path.join(tmpdir(), 'axon-bot-fixture-'));
  try {
    await expect(botInventory('openbotck', home, dockerFixture(home, 'openbotck', true))).rejects.toThrow('no coinciden');
    const plan = await botInventory('openbotck', home, dockerFixture(home, 'openbotck', false, true));
    expect(plan.shared.some(r => r.location === 'openbot-ck-data')).toBe(true);
    expect(plan.purge.some(step => step.cmd.includes('docker volume rm'))).toBe(false);
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});

test('rechaza sustituir por un enlace la carpeta del bot antes de purgar', async () => {
  const home = await mkdtemp(path.join(tmpdir(), 'axon-bot-fixture-'));
  try {
    const target = path.join(home, 'openbotck-server');
    const other = path.join(home, 'openbot-server');
    await mkdir(target);
    await mkdir(other);
    await writeFile(path.join(other, 'keep'), 'OpenBot');
    const plan = await botInventory('openbotck', home, dockerFixture(home, 'openbotck'));
    await rm(target, { recursive: true });
    await symlink(other, target);
    const step = plan.purge.find(step => step.cmd.startsWith('python3 -c'))!;
    const child = Bun.spawn(['bash', '-c', step.cmd], { stdout: 'ignore', stderr: 'ignore' });
    expect(await child.exited).not.toBe(0);
    expect(await Bun.file(path.join(other, 'keep')).text()).toBe('OpenBot');
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});
