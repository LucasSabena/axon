import { test, expect } from 'bun:test';
import { readFile } from 'node:fs/promises';
import { runInNewContext } from 'node:vm';

test('service worker never substitutes an old release shell or script, and only retires AXON caches', async () => {
  const handlers = new Map<string, Function>(), deleted: string[] = [], matches: string[] = [], network: any[] = [];
  let status = 502;
  const caches = {
    keys: async () => ['axon-old', 'other-app'],
    delete: async (key: string) => {deleted.push(key);return true;},
    match: async () => new Response('stale app'),
    open: async (name: string) => ({match: async () => {matches.push(name);return new Response('current vendor');}}),
  };
  runInNewContext(await readFile('public/sw.js','utf8'), {
    URL, Response, location:{origin:'https://axon.test'}, caches, clients:{claim:async()=>{}},
    self:{addEventListener:(event:string,handler:Function)=>handlers.set(event,handler),skipWaiting:async()=>{}},
    fetch:async(req:any,opts:any)=>{network.push({url:req.url,opts});return new Response('network',{status});},
  });
  let task: Promise<Response>;
  const request = (pathname:string,mode='cors') => handlers.get('fetch')!({request:{url:'https://axon.test'+pathname,method:'GET',mode},respondWith:(p:Promise<Response>)=>task=p});
  request('/proyectos','navigate');
  const response = await task!;
  expect(response.status).toBe(503);
  const html = await response.text();
  expect(html).toContain('location.reload()');expect(html).toContain('</script>');expect(html).not.toContain('stale app');
  status=200;request('/app.js');
  expect(await (await task!).text()).toBe('network');expect(network.at(-1).opts.cache).toBe('no-store');
  request('/vendor/lib.js');expect(await (await task!).text()).toBe('network');
  // Versioned URLs belong to the browser's own cache: no copy of ours can go stale.
  const before=network.length;task=undefined!;
  request('/app.js?v=123456789abc');request('/vendor/lib.js?v=123456789abc');
  expect(task).toBeUndefined();expect(network).toHaveLength(before);expect(matches).toHaveLength(0);
  let activation:Promise<unknown>;handlers.get('activate')!({waitUntil:(p:Promise<unknown>)=>activation=p});await activation!;
  expect(deleted).toContain('axon-old');expect(deleted).not.toContain('other-app');
});

/** Runs public/sw.js with a fake worker scope and reports how it answers a request. */
async function worker() {
  const handlers: Record<string, (e: any) => void> = {}, fetched: { url: string; cache?: string }[] = [];
  const self = { addEventListener: (name: string, run: any) => { handlers[name] = run; }, skipWaiting() {} };
  const source = await Bun.file('public/sw.js').text();
  new Function('self', 'location', 'caches', 'clients', 'fetch', source)(
    self, { origin: 'https://axon.test' }, { keys: async () => [] }, { claim: async () => {} },
    async (request: any, init?: RequestInit) => { fetched.push({ url: request.url, cache: init?.cache }); return new Response('ok'); },
  );
  return async (path: string, mode = 'no-cors') => {
    fetched.length = 0; let answer: Promise<Response> | undefined;
    handlers.fetch({ request: { url: 'https://axon.test' + path, method: 'GET', mode }, respondWith: (r: Promise<Response>) => { answer = r; } });
    await answer;
    return { handled: Boolean(answer), fetched: [...fetched] };
  };
}

test('versioned files are left to the browser cache; the rest always reaches the server', async () => {
  const request = await worker();
  for (const url of ['/app.js?v=0123456789ab', '/shell.css?v=0123456789ab', '/vendor/xterm.js?v=0123456789ab'])
    expect((await request(url)).handled).toBe(false);
  for (const url of ['/app.js', '/app.js?v=5', '/manifest.json'])
    expect((await request(url)).fetched).toEqual([{ url: 'https://axon.test' + url, cache: 'no-store' }]);
});

test('the page itself is always the current one, and private or proxied routes are never touched', async () => {
  const request = await worker();
  expect((await request('/biblioteca', 'navigate')).fetched[0].cache).toBe('no-store');
  for (const url of ['/api/library', '/p/5800/', '/s/abc', '/x/abc']) expect((await request(url, 'navigate')).handled).toBe(false);
});

test('the first visit does not reload the page when the worker takes control', async () => {
  const html = await Bun.file('public/index.html').text();
  const start = html.indexOf("if ('serviceWorker' in navigator)"), code = html.slice(start, html.indexOf('</script>', start));
  for (const [controller, reloads] of [[null, 0], [{}, 1]] as const) {
    let count = 0, change = () => {};
    const navigator = { serviceWorker: { controller, getRegistration: async () => null, addEventListener: (_: string, run: () => void) => { change = run; } } };
    // The slice ends with the script's own closing, so only the block is evaluated.
    new Function('navigator', 'location', 'document', code)(navigator, { reload: () => { count++; } }, {});
    change(); change();
    expect(count).toBe(reloads);
  }
});
