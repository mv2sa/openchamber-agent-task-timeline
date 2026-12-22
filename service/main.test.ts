import { expect, test } from 'bun:test';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { GUEST_REQUEST_RESPONSE_MAX } from '@openchamber/sdk';
import type { TimelineSnapshot } from '../contract';

const bind = (server: Server) => new Promise<number>((resolve, reject) => {
  server.once('error', reject);
  server.listen(0, '127.0.0.1', () => resolve((server.address() as AddressInfo).port));
});
const page = (data: unknown[], next?: string) => ({ data, cursor: next ? { next } : {} });

test('checks every eligible call and steps down oversized pages across stream and host proxy errors', async () => {
  const token = 'local-test-token';
  const parent = 'ses_parent';
  const calls = Array.from({ length: 9 }, (_, index) => {
    const child = `ses_child${index}`;
    return { child, item: {
      type: 'tool', id: `call_${index}`, name: 'subagent', time: { ran: 100 },
      state: { status: 'completed', input: { agent: 'explorer' }, metadata: { status: 'running', sessionID: child } },
    } };
  });
  const attempts = new Map<string, string[]>();
  const recordAttempt = (key: string, params: URLSearchParams) => {
    const entry = `${params.get('limit') ?? ''}:${params.get('order') ?? ''}:${params.get('cursor') ?? ''}`;
    attempts.set(key, [...(attempts.get(key) ?? []), entry]);
  };
  const checked: string[] = [];
  const oversizedText = 'x'.repeat(GUEST_REQUEST_RESPONSE_MAX + 10_000);
  const mediumText = 'm'.repeat(5_000_000);
  const upstream = createServer((req, res) => {
    if (req.headers.authorization !== `Bearer ${token}`) { res.writeHead(401).end(); return; }
    const url = new URL(req.url ?? '/', 'http://localhost');
    const { pathname, searchParams } = url;
    const send = (body: unknown, status = 200) => {
      res.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(body));
    };
    const content = pathname === '/api/session'
      ? page([])
      : pathname === '/api/session/active'
        ? { data: Object.fromEntries(calls.map(({ child }) => [child, { type: 'running' }])) }
        : pathname === `/api/session/${parent}/message`
          ? page([{ id: 'msg_first', type: 'assistant', content: calls.map(({ item }) => item) }])
          : null;
    if (content) { send(content); return; }

    const limit = searchParams.get('limit') ?? '';
    if (pathname === '/api/session/ses_medium/message') {
      recordAttempt('ses_medium', searchParams);
      send(page([{ id: 'msg_med', type: 'user', text: mediumText }]));
      return;
    }
    if (pathname === '/api/session/ses_large/message') {
      recordAttempt('ses_large', searchParams);
      if (limit === '30') {
        // Chunked without Content-Length to exercise the streaming byte cap in readStream.
        res.writeHead(200, { 'content-type': 'application/json', 'transfer-encoding': 'chunked' });
        res.write(JSON.stringify(page([{ type: 'user', text: oversizedText }])));
        res.end();
        return;
      }
      send(page([]));
      return;
    }
    if (pathname === '/api/session/ses_declared_large/message') {
      recordAttempt('ses_declared_large', searchParams);
      if (limit === '30') {
        // Declared Content-Length over MAX_RESPONSE_BYTES exercises the header fast-fail path
        // without transmitting a body (would time out at 4s and return 502 if not rejected up front).
        res.writeHead(200, { 'content-type': 'application/json', 'content-length': String(GUEST_REQUEST_RESPONSE_MAX + 1) });
        res.flushHeaders();
        return;
      }
      send(page([{ id: 'msg_decl_ok', type: 'user', text: 'ok' }]));
      return;
    }
    if (pathname === '/api/session/ses_too_large/message') {
      recordAttempt('ses_too_large', searchParams);
      res.writeHead(200, { 'content-type': 'application/json', 'transfer-encoding': 'chunked' });
      res.write(JSON.stringify(page([{ type: 'user', text: oversizedText }])));
      res.end();
      return;
    }
    if (pathname === '/api/session/ses_proxy_6/message') {
      recordAttempt('ses_proxy_6', searchParams);
      if (limit === '30') {
        send({ error: { code: 'RESPONSE_TOO_LARGE', message: 'OpenCode response exceeds the size limit.' } }, 502);
        return;
      }
      send(page([{ id: 'msg_p6', type: 'user', text: 'ok' }]));
      return;
    }
    if (pathname === '/api/session/ses_proxy_1/message') {
      recordAttempt('ses_proxy_1', searchParams);
      if (limit === '30' || limit === '6') {
        send({ error: { code: 'RESPONSE_TOO_LARGE', message: 'OpenCode response exceeds the size limit.' } }, 502);
        return;
      }
      send(page([{ id: 'msg_single', type: 'assistant', content: [] }], 'next_after_single'));
      return;
    }
    if (pathname === '/api/session/ses_proxy_too_large/message') {
      recordAttempt('ses_proxy_too_large', searchParams);
      send({ error: { code: 'RESPONSE_TOO_LARGE', message: 'OpenCode response exceeds the size limit.' } }, 502);
      return;
    }
    if (pathname === '/api/session/ses_http_413/message') {
      recordAttempt('ses_http_413', searchParams);
      if (limit === '1') send(page([{ id: 'msg_413_ok', type: 'user', text: 'small' }]));
      else send({ error: 'payload too large' }, 413);
      return;
    }
    if (pathname === '/api/session/ses_proxy_down/message') {
      recordAttempt('ses_proxy_down', searchParams);
      send({ error: { code: 'OPENCODE_UNAVAILABLE', message: 'The host-selected OpenCode request failed.' } }, 502);
      return;
    }
    if (pathname === '/api/session/ses_proxy_big_502/message') {
      recordAttempt('ses_proxy_big_502', searchParams);
      res.writeHead(502, { 'content-type': 'text/plain' }).end('e'.repeat(10_000));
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

    // A 5 MB page fits within GUEST_REQUEST_RESPONSE_MAX without needing fallback.
    expect((await request('/timeline?sessionId=ses_medium')).status).toBe(200);
    expect(attempts.get('ses_medium')).toEqual(['30:desc:']);

    // Streaming and Content-Length oversized pages step down 30 -> 6 -> 1 and return 413 when even 1 message exceeds the cap.
    expect((await request('/timeline?sessionId=ses_large')).status).toBe(200);
    expect(attempts.get('ses_large')).toEqual(['30:desc:', '6:desc:']);
    expect((await request('/timeline?sessionId=ses_declared_large')).status).toBe(200);
    expect(attempts.get('ses_declared_large')).toEqual(['30:desc:', '6:desc:']);
    expect((await request('/timeline?sessionId=ses_too_large')).status).toBe(413);
    expect(attempts.get('ses_too_large')).toEqual(['30:desc:', '6:desc:', '1:desc:']);

    // Host proxy 502 RESPONSE_TOO_LARGE triggers the same step-down and preserves cursor without combining order.
    expect((await request('/timeline?sessionId=ses_proxy_6')).status).toBe(200);
    expect(attempts.get('ses_proxy_6')).toEqual(['30:desc:', '6:desc:']);

    const singleRes = await request('/timeline?sessionId=ses_proxy_1&cursor=cur_earlier');
    expect(singleRes.status).toBe(200);
    expect(await singleRes.json()).toEqual({ rows: [], nextCursor: 'next_after_single', messageIds: ['msg_single'] });
    expect(attempts.get('ses_proxy_1')).toEqual(['30::cur_earlier', '6::cur_earlier', '1::cur_earlier']);

    expect((await request('/timeline?sessionId=ses_proxy_too_large&cursor=cur_huge')).status).toBe(413);
    expect(attempts.get('ses_proxy_too_large')).toEqual(['30::cur_huge', '6::cur_huge', '1::cur_huge']);

    // Direct HTTP 413 also steps down cleanly.
    expect((await request('/timeline?sessionId=ses_http_413')).status).toBe(200);
    expect(attempts.get('ses_http_413')).toEqual(['30:desc:', '6:desc:', '1:desc:']);

    // Non-size 502 errors do not retry smaller limits and stay HTTP 502.
    expect((await request('/timeline?sessionId=ses_proxy_down&cursor=cur_down')).status).toBe(502);
    expect(attempts.get('ses_proxy_down')).toEqual(['30::cur_down']);
    expect((await request('/timeline?sessionId=ses_proxy_big_502')).status).toBe(502);
    expect(attempts.get('ses_proxy_big_502')).toEqual(['30:desc:']);
  } finally {
    service.kill();
    await service.exited;
    upstream.closeAllConnections();
    upstream.close();
  }
}, 12_000);
