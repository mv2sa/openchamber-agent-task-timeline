import http from 'node:http';
import {
  CHILD_SESSION_LIST_LIMIT,
  confirmFirstPrompt,
  ownedChildId,
  parsePage,
  projectTimeline,
  readChild,
  validCursor,
  validSessionId,
} from './timeline';

const port = Number(process.env.OPENCHAMBER_SERVICE_PORT);
const token = process.env.OPENCHAMBER_SERVICE_TOKEN ?? '';
const address = process.env.OPENCHAMBER_OPENCODE_URL ?? '';
let base: URL;
try {
  base = new URL(address);
  if (base.protocol !== 'http:' || !['localhost', '127.0.0.1', '[::1]'].includes(base.hostname) ||
      base.username || base.password || base.pathname !== '/' || base.search || base.hash) throw new Error();
} catch { throw new Error('OpenCode access unavailable'); }
if (!Number.isInteger(port) || port < 1 || port > 65535 || !token) throw new Error('Service configuration unavailable');

class ResponseTooLarge extends Error {}

async function read(path: string, params: Record<string, string>, deadline = Infinity): Promise<unknown> {
  const remaining = Math.min(4000, deadline - Date.now());
  if (remaining <= 0) throw new Error('OpenCode request budget reached');
  const url = new URL(path, base);
  for (const [key, value] of Object.entries(params)) url.searchParams.set(key, value);
  const response = await fetch(url, {
    headers: { authorization: `Bearer ${token}`, accept: 'application/json' },
    redirect: 'error', signal: AbortSignal.timeout(remaining),
  });
  if (!response.ok || !response.body) throw new Error('OpenCode request failed');
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    for (;;) {
      const part = await reader.read();
      if (part.done) break;
      size += part.value.length;
      if (size > 4_000_000) throw new ResponseTooLarge();
      chunks.push(part.value);
    }
  } finally { await reader.cancel().catch(() => undefined); }
  return JSON.parse(Buffer.concat(chunks).toString('utf8'));
}

async function readMessages(session: string, cursor: string | null) {
  const path = `/api/session/${session}/message`;
  const readPage = (limit: number) => read(path, cursor ? { cursor, limit: String(limit) }
    : { order: 'desc', limit: String(limit) }).then((value) => parsePage(value, limit));
  try { return await readPage(30); }
  catch (error) {
    if (!(error instanceof ResponseTooLarge)) throw error;
    return readPage(6);
  }
}

async function visitUntil<T>(items: readonly T[], deadline: number, visit: (item: T) => Promise<void>) {
  let next = 0;
  const worker = async () => {
    while (next < items.length && Date.now() < deadline) {
      await visit(items[next++]!);
    }
  };
  await Promise.all(Array.from({ length: Math.min(6, items.length) }, worker));
}

const json = (res: http.ServerResponse, status: number, body: unknown): void => {
  res.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store' });
  res.end(JSON.stringify(body));
};

http.createServer((req, res) => {
  if (req.headers.authorization !== `Bearer ${token}`) { json(res, 401, { error: 'unauthorized' }); return; }
  if (req.method !== 'GET') { json(res, 405, { error: 'method not allowed' }); return; }
  let url: URL;
  try { url = new URL(req.url ?? '/', 'http://127.0.0.1'); }
  catch { json(res, 400, { error: 'invalid request' }); return; }
  if (url.pathname === '/health') { json(res, 200, { ok: true }); return; }
  if (url.pathname !== '/timeline') { json(res, 404, { error: 'not found' }); return; }
  const session = url.searchParams.get('sessionId');
  const cursor = url.searchParams.get('cursor');
  if (!validSessionId(session) || (cursor !== null && !validCursor(cursor)) ||
    [...url.searchParams.keys()].some((key) => key !== 'sessionId' && key !== 'cursor') ||
    url.searchParams.getAll('sessionId').length !== 1 || url.searchParams.getAll('cursor').length > 1) {
    json(res, 400, { error: 'invalid request' }); return;
  }
  const deadline = Date.now() + 16_000;
  void readMessages(session, cursor).then(async (page) => {
    const firstPage = cursor === null;
    const preliminary = projectTimeline(page, session, firstPage, null, null);
    if (preliminary.rows.length === 0) {
      json(res, 200, { rows: [], nextCursor: preliminary.nextCursor, messageIds: preliminary.messageIds }); return;
    }
    const [children, active] = await Promise.all([
      preliminary.childRefs.length ? read('/api/session', { parentID: session, limit: String(CHILD_SESSION_LIST_LIMIT) }, deadline).catch(() => null) : null,
      firstPage ? read('/api/session/active', {}, deadline).catch(() => null) : null,
    ]);
    let listed = new Set<string | null>();
    try { listed = new Set(parsePage(children, CHILD_SESSION_LIST_LIMIT).data.map((value) => ownedChildId(value, session))); }
    catch { /* Exact reads can still find missing children. */ }
    const extra: unknown[] = [];
    await visitUntil(preliminary.childRefs.filter((id) => !listed.has(id)), deadline, async (id) => {
      const res = await read(`/api/session/${id}`, {}, deadline).catch(() => null);
      extra.push(...readChild(res, id, session));
    });
    const { rows, nextCursor, messageIds, proofs } = projectTimeline(page, session, firstPage, children, active, extra);
    await visitUntil(proofs, deadline, async (proof) => {
      const prompt = await read(`/api/session/${proof.child}/message`, { type: 'user', limit: '2', order: 'asc' }, deadline).catch(() => null);
      confirmFirstPrompt(proof, prompt);
    });
    json(res, 200, { rows, nextCursor, messageIds });
  }).catch((error: unknown) => {
    if (res.headersSent) return;
    if (error instanceof ResponseTooLarge) json(res, 413, { error: 'message batch is too large' });
    else json(res, 502, { error: 'timeline unavailable' });
  });
}).listen(port, '127.0.0.1');
