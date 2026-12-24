import { describe, expect, test } from 'bun:test';
import { blockedHost, classify, riskyHost } from './mausbot-cookies';

describe('MausBot sessions copy rules', () => {
  test('Google sessions are never copied', () => {
    for (const h of ['.google.com', 'accounts.google.com', '.google.com.ar', '.youtube.com', '.doubleclick.net', 'analytics.google.com', '.googleapis.com'])
      expect(blockedHost(h)).toBe(true);
    for (const h of ['admin.rondita.com.ar', '.bing.com', 'google-fake.example.com', 'mygoogle.dev'])
      expect(blockedHost(h)).toBe(false);
  });
  test('Microsoft and Apple are flagged as may-ask-to-verify', () => {
    expect(riskyHost('login.microsoftonline.com')).toBe(true);
    expect(riskyHost('.bing.com')).toBe(false);
  });
  test('an account is blocked if any of its domains is', () => {
    const base = { known: false, login: null, cookies: 1, expires: null, lastAccess: null, state: 'active' as const };
    const out = classify([
      { ...base, id: 'google', name: 'Google', domains: ['.google.com'] },
      { ...base, id: 'mix', name: 'Mix', domains: ['a.example.com', '.youtube.com'] },
      { ...base, id: 'rondita.com.ar', name: 'rondita.com.ar', domains: ['admin.rondita.com.ar'] },
    ]);
    expect(out.map((a) => [a.id, a.blocked])).toEqual([['google', true], ['mix', true], ['rondita.com.ar', false]]);
  });
});
