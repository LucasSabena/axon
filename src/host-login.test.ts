import { afterAll, beforeAll, expect, test } from 'bun:test';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { LOGIN_VAR, LoginEnvironments, RESTORE_LOGIN, startupSignature, type LoginShellRun } from './host-login';

let home = '';
beforeAll(async () => { home = await mkdtemp(path.join(tmpdir(), 'axon-login-')); });
afterAll(async () => { await rm(home, { recursive: true, force: true }); });

async function shell(command: string, snapshot: string | null): Promise<LoginShellRun> {
  const proc = Bun.spawn(['bash', snapshot === null ? '-lc' : '-c', command], {
    stdout: 'pipe', stderr: 'pipe',
    env: { PATH: '/usr/bin:/bin', HOME: home, ...(snapshot !== null && { [LOGIN_VAR]: snapshot }) },
  });
  const [stdout, stderr, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
  return { ok: code === 0, stdout, stderr };
}
const profile = (text: string) => writeFile(path.join(home, '.bash_profile'), text);
const until = async (check: () => boolean) => {
  const deadline = Date.now() + 4000;
  while (!check() && Date.now() < deadline) await Bun.sleep(5);
  expect(check()).toBe(true);
};

test('a plain shell restores what the profile set up, without running it again', async () => {
  await profile([
    'echo "un perfil ruidoso"', `echo x >> "$HOME/runs"`,
    `export PATH="$HOME/herramientas:$PATH" COMILLAS="it's \\"\\$HOME\\" \\\\ ñ"`, `export LINEAS=$'uno\\ndos=3'`,
    'interna=1; saluda() { echo "hola $1"; }; export -f saluda; umask 027; shopt -s nullglob',
  ].join('\n'));
  const env = new LoginEnvironments({ run: (_user, command, snapshot) => shell(command, snapshot), signature: () => 'igual' });
  expect(env.peek('ana')).toBeNull(); // The first command doesn't wait for the capture.
  await env.refresh('ana');
  const snapshot = env.peek('ana');
  expect(snapshot).not.toBeNull();
  const runs = () => Bun.file(path.join(home, 'runs')).text();
  const before = await runs();
  const probe = `printf '%s|' "\${PATH%%:*}" "$COMILLAS" "$LINEAS" "\${interna-sin definir}" "\${${LOGIN_VAR}-limpio}"; saluda ana; umask; echo /no-existe-*; shopt -q login_shell && echo login; exit 3`;
  const plain = await shell(RESTORE_LOGIN + probe, snapshot);
  expect(await runs()).toBe(before);
  expect(plain.stderr).toBe('');
  expect(plain.stdout).toBe(`${home}/herramientas|it's "$HOME" \\ ñ|uno\ndos=3|sin definir|limpio|hola ana\n0027\n\n`);
  expect(plain.ok).toBe(false); // The command's own exit status is kept.
}, 20_000);

test('a profile that cannot be reproduced exactly keeps the login shell', async () => {
  const warn = console.warn; console.warn = () => {};
  try {
    for (const text of ['ulimit -S -n 123', 'readonly FIJA=1; export FIJA; export SHELLOPTS', `export ENORME=$(head -c 120000 /dev/zero | tr '\\0' x)`]) {
      await profile(text);
      const env = new LoginEnvironments({ run: (_user, command, snapshot) => shell(command, snapshot), signature: () => 'igual' });
      await env.refresh('ana');
      expect(env.peek('ana')).toBeNull();
    }
  } finally { console.warn = warn; }
}, 20_000);

const MARK = '__axon_login_state__';
const reply = (value: string): LoginShellRun => ({ ok: true, stdout: `\n${MARK}\ndeclare -x V="${value}"\n${MARK}\nlimits`, stderr: '' });

test('editing a startup file takes effect right away; expiry refreshes behind', async () => {
  let value = 'a', signature = '1', captures = 0;
  const env = new LoginEnvironments({
    signature: () => signature, checkMs: 0, ttlMs: 40,
    run: async (_user, _command, snapshot) => { if (snapshot === null) captures++; return reply(value); },
  });
  await env.refresh('ana');
  expect(env.peek('ana')).toContain('"a"');
  value = 'b'; signature = '2';
  expect(env.peek('ana')).toBeNull(); // Never the old environment after an edit.
  await until(() => env.peek('ana')?.includes('"b"') === true);
  expect(captures).toBe(2);
  value = 'c'; await Bun.sleep(50);
  expect(env.peek('ana')).toContain('"b"');
  await until(() => env.peek('ana')?.includes('"c"') === true);
});

test('failures fall back to the login shell, keep a verified snapshot and do not pile up', async () => {
  let fail = true, calls = 0;
  const log = [console.error, console.warn]; console.error = console.warn = () => {};
  try {
    const env = new LoginEnvironments({
      signature: () => 'igual', ttlMs: 20, retryMs: 20,
      run: async () => { calls++; await Bun.sleep(5); if (fail) throw new Error('ocupado'); return reply('a'); },
    });
    for (let i = 0; i < 50; i++) expect(env.peek('ana')).toBeNull();
    await env.refresh('ana');
    expect(calls).toBe(1);
    expect(env.peek('ana')).toBeNull();
    fail = false; await Bun.sleep(25);
    await until(() => env.peek('ana') !== null);
    fail = true; await Bun.sleep(25);
    env.peek('ana'); await env.refresh('ana');
    expect(env.peek('ana')).toContain('"a"');
    expect(env.peek('root')).toBeNull(); // Each user has their own.
    await env.refresh('root');
  } finally { [console.error, console.warn] = log; }
});

test('the signature follows the startup files of each account', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'axon-login-fs-'));
  try {
    await mkdir(`${root}/etc/profile.d`, { recursive: true }); await mkdir(`${root}/casa/ana`, { recursive: true });
    await writeFile(`${root}/etc/passwd`, 'root:x:0:0::/root:/bin/bash\nana:x:1000:1000::/casa/ana:/bin/bash\n');
    const seen = [startupSignature('ana', root)];
    const changed = () => { const next = startupSignature('ana', root); expect(seen).not.toContain(next); seen.push(next); };
    await writeFile(`${root}/casa/ana/.profile`, 'export A=1'); changed();
    await Bun.sleep(5); await writeFile(`${root}/casa/ana/.profile`, 'export A=2'); changed();
    await writeFile(`${root}/etc/profile.d/nuevo.sh`, 'true'); changed();
    const other = startupSignature('root', root);
    await Bun.sleep(5); await writeFile(`${root}/casa/ana/.bashrc`, 'true'); changed();
    expect(startupSignature('root', root)).toBe(other);
    expect(startupSignature('ana', root)).toBe(seen.at(-1)!);
    expect(startupSignature('nadie', `${root}/no-existe`)).toBe('');
  } finally { await rm(root, { recursive: true, force: true }); }
});
