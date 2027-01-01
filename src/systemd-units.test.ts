import { describe, expect, test } from 'bun:test';
import { parseAutostart } from './systemd-units';

describe('parseAutostart', () => {
  test('un servicio habilitado se prende solo al arrancar', () => {
    expect(parseAutostart('UnitFileState=enabled\nWantedBy=default.target\nRequiredBy=\nUpheldBy=\nTriggeredBy=\n'))
      .toEqual({ enabled: true, wokenBy: [] });
  });
  test('nombra a las otras unidades que lo prenden, una sola vez', () => {
    expect(parseAutostart('TriggeredBy=juego.socket\nRequiredBy=tunel.service\nWantedBy=tunel.service default.target\nUpheldBy=\nUnitFileState=enabled'))
      .toEqual({ enabled: true, wokenBy: ['tunel.service', 'juego.socket'] });
  });
  test.each(['disabled', 'static', 'transient', 'enabled-runtime', ''])('«%s» no ofrece quitar el arranque', (state) => {
    expect(parseAutostart(`UnitFileState=${state}`).enabled).toBe(false);
  });
  test('sin respuesta del equipo no promete nada', () => {
    expect(parseAutostart('')).toEqual({ enabled: false, wokenBy: [] });
  });
});
