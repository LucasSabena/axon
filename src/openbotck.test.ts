import { describe, expect, test } from 'bun:test';
import { applyEnv, parseEnv } from './openbotck';

const SAMPLE = `# comentario
KEY_ENCRYPTION_KEY=aaaa
OPENBOT_SINGLE_USER=true
TRUSTED_ORIGINS=http://127.0.0.1:3021
INTELLIGENCE_API_URL=https://api.intelligence.copilotkit.ai
INTELLIGENCE_GATEWAY_WS_URL=wss://realtime.intelligence.copilotkit.ai
CPK_INTELLIGENCE_API_KEY=
OPENAI_API_KEY=
BOT_PROVIDER=anthropic
`;

describe('OpenBot (CopilotKit) env', () => {
  test('parseEnv reports secrets as booleans and never their values', () => {
    const env = parseEnv(SAMPLE);
    expect(env.present).toBe(true);
    expect(env.secrets.KEY_ENCRYPTION_KEY).toBe(true);
    expect(env.secrets.OPENAI_API_KEY).toBe(false);
    expect(env.secrets.CPK_INTELLIGENCE_API_KEY).toBe(false);
    // anthropic elegido pero sin su key: falta la model key y la de Intelligence
    expect(env.missing).toContain('ANTHROPIC_API_KEY (model key, BOT_PROVIDER=anthropic)');
    expect(env.missing.some((m) => m.startsWith('CPK_INTELLIGENCE_API_KEY'))).toBe(true);
    // valores no secretos visibles
    expect(env.values.BOT_PROVIDER).toBe('anthropic');
  });

  test('parseEnv no exige OpenAI cuando el provider elegido tiene su key', () => {
    const fixed = SAMPLE
      .replace('CPK_INTELLIGENCE_API_KEY=', 'CPK_INTELLIGENCE_API_KEY=cpk-test')
      .replace('BOT_PROVIDER=anthropic', 'BOT_PROVIDER=anthropic\nANTHROPIC_API_KEY=sk-ant-test');
    const env = parseEnv(fixed);
    expect(env.missing).toEqual([]); // Intelligence + model key del provider elegido
  });

  test('applyEnv reemplaza claves existentes y agrega las nuevas sin perder nada', () => {
    const next = applyEnv(SAMPLE, { CPK_INTELLIGENCE_API_KEY: 'cpk-123', BOT_MODEL: 'claude-sonnet-5-5', NUEVA: undefined as never });
    expect(next).toContain('CPK_INTELLIGENCE_API_KEY=cpk-123');
    expect(next).toContain('BOT_MODEL=claude-sonnet-5-5');
    expect(next).toContain('OPENBOT_SINGLE_USER=true'); // lo previo queda
    expect(parseEnv(next).secrets.CPK_INTELLIGENCE_API_KEY).toBe(true);
    expect(parseEnv(next).values.BOT_MODEL).toBe('claude-sonnet-5-5');
  });
});
