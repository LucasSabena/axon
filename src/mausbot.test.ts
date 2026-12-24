import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'fs';
import { parseAccess, parseBots, parseBrowser, parseDevices, parseEngines, parseIssues, parseMausQr, parseStatus } from './mausbot';

describe('MausBot parsers', () => {
  test('status reads the address check and the signed-in account', () => {
    const s = parseStatus(`Server "binary-server"   running · MausBot 0.1.161 on linux
  Local        127.0.0.1:8799
  Address      https://c-4af.mausbot.si   ✓ answers as this server (09:33)
Paired   2 devices   openmausbot devices
MausBot web address: https://c-4af.mausbot.si (signed in as yo@example.com; serve it with openmausbot serve --tunnel)`);
    expect(s).toMatchObject({ version: '0.1.161', hostname: 'binary-server', running: true, local: '127.0.0.1:8799', address: 'https://c-4af.mausbot.si', addressOk: true, devices: 2, webAddress: 'https://c-4af.mausbot.si', account: 'yo@example.com' });
    expect(parseStatus('Server "x"   stopped\n  Address      http://192.168.1.2:8799   this network only').addressOk).toBe(false);
  });

  test('devices table keeps multi-word columns', () => {
    const d = parseDevices(`id                                    device      scope   last seen   expires
a916d6bc-2ec2-4379-8a02-68f9ab973fd4  OnePlus 13  client  10 min ago  2026-12-17
eb6af98f-6589-4d37-b683-04b510621335  macos       client  3 min ago   2026-12-17

sign one out with: openmausbot devices revoke <id>`);
    expect(d).toEqual([
      { id: 'a916d6bc-2ec2-4379-8a02-68f9ab973fd4', device: 'OnePlus 13', scope: 'client', lastSeen: '10 min ago', expires: '2026-12-17' },
      { id: 'eb6af98f-6589-4d37-b683-04b510621335', device: 'macos', scope: 'client', lastSeen: '3 min ago', expires: '2026-12-17' },
    ]);
    expect(parseDevices('no devices paired yet')).toEqual([]);
  });

  test('access list: empty message, emails, domains and chat-only', () => {
    expect(parseAccess('nobody can sign in with an email yet; pairing codes only. Add someone with: openmausbot access add you@example.com')).toEqual([]);
    expect(parseAccess('ana@example.com\n@studio.com   chat-only\nremove with: openmausbot access remove EMAIL')).toEqual([
      { who: 'ana@example.com', chatOnly: false }, { who: '@studio.com', chatOnly: true },
    ]);
  });

  test('browser status', () => {
    expect(parseBrowser('browser engine: unavailable (agent-browser is not installed on this machine yet)\ninstall it with:  openmausbot browser install').available).toBe(false);
    expect(parseBrowser('browser engine: ready (agent-browser 0.9.1)').available).toBe(true);
  });

  test('engines and bots keep only safe, bounded fields', () => {
    const e = parseEngines(JSON.stringify({ engines: [
      { instanceId: 'codex', driverKind: 'codex', cli: 'codex', snapshot: { state: 'available', version: 'codex-cli 0.169.0', authenticated: true, account: 'a@b.com', billing: { secret: 1 } } },
      { instanceId: 'grok', driverKind: 'grokAgent', cli: 'grok', snapshot: { state: 'unavailable', reason: 'not installed' } },
    ] }));
    expect(e[0]).toEqual({ id: 'codex', kind: 'codex', cli: 'codex', state: 'available', version: 'codex-cli 0.169.0', authenticated: true, account: 'a@b.com', reason: null });
    expect(e[1].state).toBe('unavailable');
    expect(parseEngines('not json')).toEqual([]);
    const b = parseBots(JSON.stringify([{ id: '07606ffe-e293-4111-95a0-1713ab69c0b9', name: 'MausBot', soul: 'secret soul', modelSelection: { instanceId: 'codex', model: 'gpt-5.6-sol' }, chiefOfStaff: true, tasks: [{}, {}], createdAt: 1 }, { id: '../x', name: 'bad' }]));
    expect(b).toHaveLength(1);
    expect(b[0]).toMatchObject({ name: 'MausBot', engine: 'codex', model: 'gpt-5.6-sol', chiefOfStaff: true, tasks: 2 });
    expect(JSON.stringify(b)).not.toContain('secret soul');
  });

  test('sentinel issues: newest first, primitives only, broken lines skipped', () => {
    const rows = parseIssues('{"id":"1","title":"Tool failed","count":3,"evidence":{"x":1}}\nbroken\n{"id":"2","title":"Slow queue"}\n');
    expect(rows).toEqual([{ id: '2', title: 'Slow queue' }, { id: '1', title: 'Tool failed', count: 3 }]);
  });

  test('QR from the terminal (half blocks, light = filled) decodes to the exact matrix', () => {
    const qrcode = new Function(readFileSync('public/vendor/qrcode.js', 'utf8') + '; return qrcode;')();
    const q = qrcode(0, 'L'); q.addData('https://example.com/pair#code=AB12-CD34-EF56'); q.make();
    const n = q.getModuleCount();
    const ref = Array.from({ length: n }, (_, y) => Array.from({ length: n }, (_, x) => (q.isDark(y, x) ? '1' : '0')).join(''));
    // Como qrcode-terminal "small": 1 módulo de margen claro, medio renglón de fondo arriba.
    const light = (y: number, x: number) => y < 0 ? false : (y === 0 || y === n + 1 || x === 0 || x === n + 1) ? true : y > n + 1 ? false : ref[y - 1][x - 1] === '0';
    const lines: string[] = [];
    for (let y = -1; y <= n + 1; y += 2) {
      let line = '';
      for (let x = 0; x < n + 2; x++) { const t = light(y, x), b = light(y + 1, x); line += t && b ? '█' : t ? '▀' : b ? '▄' : ' '; }
      lines.push(line);
    }
    expect(parseMausQr('Pairing code   AB12\n\n' + lines.join('\n') + '\n')).toEqual(ref);
  });
});
