import { expect, test } from 'bun:test';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import type { TimelineSnapshot } from '../contract';

const bind = (server: Server) => new Promise<number>((resolve, reject) => {
  server.once('error', reject);
  server.listen(0, '127.0.0.1', () => resolve((server.address() as AddressInfo).port));
});
const page = (data: unknown[]) => ({ data, cursor: {} });

test('checks every eligible call and reduces an oversized page once', async () => {
  const token = 'local-test-token';
  const parent = 'ses_parent';
  const calls = Array.from({ length: 9 }, (_, index) => {
    const child = `ses_child${index}`;
    return { child, item: {
      type: 'tool', id: `call_${index}`, name: 'subagent', time: { ran: 100 },
      state: { status: 'completed', input: { agent: 'explorer' }, metadata: { status: 'running', sessionID: child } },
    } };
  });
  const attempts: string[] = [];
  const checked: string[] = [];
  const upstream = createServer((req, res) => {
    if (req.headers.authorization !== `Bearer ${token}`) { res.writeHead(401).end(); return; }
    const url = new URL(req.url ?? '/', 'http://localhost');
    const { pathname, searchParams } = url;
    const content = pathname === '/api/session'
      ? page([])
      : pathname === '/api/session/active'
        ? { data: Object.fromEntries(calls.map(({ child }) => [child, { type: 'running' }])) }
        : pathname === `/api/session/${parent}/message`
          ? page([{ id: 'msg_first', type: 'assistant', content: calls.map(({ item }) => item) }])
          : null;
    const send = (body: unknown) => res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(body));
    if (content) { send(content); return; }
    if (pathname === '/api/session/ses_large/message' || pathname === '/api/session/ses_too_large/message') {
      const limit = searchParams.get('limit') ?? '';
      attempts.push(limit);
      send(limit === '30' || pathname.includes('ses_too_large') ? page([{ type: 'user', text: 'x'.repeat(4_010_000) }]) : page([]));
      return;
    }
    const call = calls.find(({ child }) => pathname.startsWith(`/api/session/${child}`));
    if (!call) { res.writeHead(404).end(); return; }
    if (pathname.endsWith('/message')) {
      checked.push(call.child);
      send(page([{ type: 'user', time: { created: 110 }, text: 'PRIVATE' }]));
      return;
    }
    send({ data: { id: call.child, parentID: parent, time: { created: 101, busy: 109 } } });
  });
  const upstreamPort = await bind(upstream);
  const reserve = createServer();
  const port = await bind(reserve);
  reserve.close();
  const service = Bun.spawn([process.execPath, new URL('./main.ts', import.meta.url).pathname], {
    env: {
      OPENCHAMBER_SERVICE_PORT: `${port}`,
      OPENCHAMBER_SERVICE_TOKEN: token,
      OPENCHAMBER_OPENCODE_URL: `http://127.0.0.1:${upstreamPort}`,
    },
    stdout: 'ignore',
    stderr: 'ignore',
  });
  const request = (path: string, authorized = true) => fetch(`http://127.0.0.1:${port}${path}`, {
    headers: authorized ? { authorization: `Bearer ${token}` } : {},
  });
  try {
    let ready = false;
    for (let i = 0; i < 60 && !ready; i += 1) {
      ready = await request('/health').then((res) => res.ok, () => false);
      if (!ready) await Bun.sleep(20);
    }
    expect(ready).toBe(true);
    expect((await request(`/timeline?sessionId=${parent}`, false)).status).toBe(401);
    const res = await request(`/timeline?sessionId=${parent}`);
    expect(res.status).toBe(200);
    const body = await res.text();
    const snapshot = JSON.parse(body) as TimelineSnapshot;
    expect(snapshot.rows.map((row) => [row.childSessionId, row.status])).toEqual(calls.map(({ child }) => [child, 'running']));
    expect(checked).toHaveLength(9);
    expect(body).not.toContain('PRIVATE');
    expect((await request('/timeline?sessionId=ses_large')).status).toBe(200);
    expect(attempts).toEqual(['30', '6']);
    expect((await request('/timeline?sessionId=ses_too_large')).status).toBe(413);
    expect(attempts).toEqual(['30', '6', '30', '6']);
  } finally {
    service.kill();
    await service.exited;
    upstream.closeAllConnections();
    upstream.close();
  }
}, 12_000);
