import http from 'node:http';
import {
  CHILD_SESSION_LIST_LIMIT,
  MAX_RESPONSE_BYTES,
  confirmFirstPrompt,
  declaredContentLength,
  isResponseTooLargeBody,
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

const MAX_ERROR_BODY_BYTES = 4_096;
const MESSAGE_PAGE_LIMITS = [30, 6, 1] as const;

class ResponseTooLarge extends Error {}

async function readStream(body: ReadableStream<Uint8Array>, maxBytes: number): Promise<Buffer> {
  const reader = body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    for (;;) {
      const part = await reader.read();
      if (part.done) break;
      size += part.value.length;
      if (size > maxBytes) throw new ResponseTooLarge();
      chunks.push(part.value);
    }
  } finally {
    await reader.cancel().catch(() => undefined);
  }
  return Buffer.concat(chunks, size);
}

async function read(path: string, params: Record<string, string>, deadline = Infinity): Promise<unknown> {
  const remaining = Math.min(4000, deadline - Date.now());
  if (remaining <= 0) throw new Error('OpenCode request budget reached');
  const url = new URL(path, base);
  for (const [key, value] of Object.entries(params)) url.searchParams.set(key, value);
  const response = await fetch(url, {
    headers: { authorization: `Bearer ${token}`, accept: 'application/json' },
    redirect: 'error', signal: AbortSignal.timeout(remaining),
  });
  if (!response.ok) {
    if (response.status === 413) {
      await response.body?.cancel().catch(() => undefined);
      throw new ResponseTooLarge();
    }
    if (response.status === 502 && response.body) {
      let bodyText = '';
      try {
        bodyText = (await readStream(response.body, MAX_ERROR_BODY_BYTES)).toString('utf8');
      } catch {
        // Oversized or unreadable 502 payloads are treated as normal upstream failures.
      }
      if (isResponseTooLargeBody(bodyText)) throw new ResponseTooLarge();
      throw new Error('OpenCode request failed');
    }
    await response.body?.cancel().catch(() => undefined);
    throw new Error('OpenCode request failed');
  }
  if (!response.body) throw new Error('OpenCode request failed');
  const declared = declaredContentLength(response.headers.get('content-length'));
  if (declared !== null && declared > MAX_RESPONSE_BYTES) {
    await response.body.cancel().catch(() => undefined);
    throw new ResponseTooLarge();
  }
  return JSON.parse((await readStream(response.body, MAX_RESPONSE_BYTES)).toString('utf8'));
}

async function readMessages(session: string, cursor: string | null, deadline: number) {
  const path = `/api/session/${session}/message`;
  for (let index = 0; index < MESSAGE_PAGE_LIMITS.length; index += 1) {
    const limit = MESSAGE_PAGE_LIMITS[index]!;
    try {
      const value = await read(
        path,
        cursor ? { cursor, limit: String(limit) } : { order: 'desc', limit: String(limit) },
        deadline,
      );
      return parsePage(value, limit);
    } catch (error) {
      if (!(error instanceof ResponseTooLarge) || index === MESSAGE_PAGE_LIMITS.length - 1) throw error;
    }
  }
  throw new ResponseTooLarge();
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
  void readMessages(session, cursor, deadline).then(async (page) => {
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
