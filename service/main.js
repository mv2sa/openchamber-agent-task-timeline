// service/main.ts
import http from "node:http";

// service/timeline.ts
var object = (value) => value !== null && typeof value === "object" && !Array.isArray(value) ? value : null;
var id = (value, prefix) => typeof value === "string" && value.length <= 200 && new RegExp(`^${prefix}_[A-Za-z0-9_-]+$`).test(value) ? value : null;
var text = (value, max) => typeof value === "string" && value.trim() ? value.trim().slice(0, max) : null;
var timestamp = (value) => typeof value === "number" && Number.isSafeInteger(value) && value >= 0 && value <= 8640000000000000 ? value : null;
var validSessionId = (value) => id(value, "ses") !== null;
var validCursor = (value) => typeof value === "string" && value.length > 0 && value.length <= 1024 && /^[A-Za-z0-9_+/=-]+$/.test(value);
var CHILD_SESSION_LIST_LIMIT = 200;
var MAX_RESPONSE_BYTES = 8000000;
function declaredContentLength(header) {
  const raw = header?.trim() ?? "";
  if (!/^\d+$/.test(raw))
    return null;
  const parsed = Number(raw);
  return Number.isSafeInteger(parsed) ? parsed : Number.POSITIVE_INFINITY;
}
function isResponseTooLargeBody(body) {
  try {
    const parsed = object(JSON.parse(body));
    if (!parsed)
      return false;
    if (parsed.code === "RESPONSE_TOO_LARGE" || parsed.error === "RESPONSE_TOO_LARGE")
      return true;
    return object(parsed.error)?.code === "RESPONSE_TOO_LARGE";
  } catch {
    return false;
  }
}
function parsePage(value, limit = 30) {
  const page = object(value);
  const cursor = object(page?.cursor);
  const maxEntries = Math.max(50, limit);
  if (!page || !Array.isArray(page.data) || page.data.length > maxEntries || !cursor)
    throw new Error("invalid page");
  const next = cursor.next;
  if (next != null && !validCursor(next))
    throw new Error("invalid cursor");
  return { data: page.data, next: page.data.length < limit ? null : next ?? null };
}
var ownedChildId = (value, parent) => {
  const child = object(value);
  return child?.parentID === parent ? id(child.id, "ses") : null;
};
function readChild(value, expectedId, parent) {
  const child = object(value)?.data;
  return ownedChildId(child, parent) === expectedId ? [child] : [];
}
var terminalStatus = (state) => {
  if (state === "completed")
    return "completed";
  if (state === "error" || state === "failed")
    return "failed";
  if (state === "cancelled")
    return "cancelled";
  return null;
};
function confirmFirstPrompt(proof, payload) {
  try {
    const { data } = parsePage(payload, 2);
    if (data.length !== 1)
      return;
    const prompt = object(data[0]);
    const sent = timestamp(object(prompt?.time)?.created);
    if (prompt?.type === "user" && sent !== null && sent >= proof.from && (proof.through === null || sent <= proof.through))
      proof.row.status = proof.status;
  } catch {}
}
function projectTimeline(page, parent, firstPage, childrenValue, activeValue, extraChildren = []) {
  const children = new Map;
  let listed = [];
  try {
    listed = parsePage(childrenValue, CHILD_SESSION_LIST_LIMIT).data;
  } catch {}
  const owned = new Set;
  for (const value of [...listed, ...extraChildren]) {
    const childID = ownedChildId(value, parent);
    if (!childID)
      continue;
    owned.add(childID);
    const time = object(object(value)?.time);
    const created = timestamp(time?.created);
    if (created === null)
      continue;
    const busy = timestamp(time?.busy);
    const idle = timestamp(time?.idle);
    const invalidLifecycle = time?.busy != null && (busy === null || busy < created) || time?.idle != null && (idle === null || idle < created);
    children.set(childID, { created, busy, idle, invalidLifecycle });
  }
  const activeData = object(object(activeValue)?.data);
  const active = activeData && Object.values(activeData).every((value) => typeof object(value)?.type === "string") ? activeData : null;
  const reports = new Map;
  const candidates = [];
  const proofs = [];
  const counts = new Map;
  const seen = new Set;
  const messageIds = [];
  for (const value of page.data) {
    const message = object(value);
    if (!message)
      throw new Error("invalid message");
    const messageId = id(message.id, "msg");
    if (messageId)
      messageIds.push(messageId);
    if (message.type === "synthetic") {
      const metadata = object(message.metadata);
      const child = id(metadata?.childID, "ses");
      const at = timestamp(object(message.time)?.created);
      if (metadata?.source === "subagent" && child && at !== null && typeof metadata.state === "string") {
        const list = reports.get(child) ?? [];
        const header = typeof message.text === "string" ? message.text.match(/^\s*<background-result\b[^>]*>/)?.[0] : undefined;
        const outstanding = !!header && /\bkind\s*=\s*["']subagent["']/.test(header) && /\bstate\s*=\s*["']running["']/.test(header);
        list.push({ state: metadata.state, at, outstanding });
        reports.set(child, list);
      }
    }
    if (message.type !== "assistant")
      continue;
    if (!messageId || !Array.isArray(message.content))
      throw new Error("invalid assistant");
    for (const value of message.content) {
      const item = object(value);
      if (item?.type !== "tool" || item.name !== "subagent" && item.name !== "task")
        continue;
      const state = object(item.state);
      const input = object(state?.input);
      const metadata = object(state?.metadata);
      const references = [...new Set([id(metadata?.sessionID, "ses"), id(input?.sessionID, "ses"), id(input?.task_id, "ses")].filter((value) => value !== null))];
      for (const reference of references)
        counts.set(reference, (counts.get(reference) ?? 0) + 1);
      const callId = typeof item.id === "string" && item.id.length > 0 && item.id.length <= 200 ? item.id : null;
      if (!callId || !state || !input || state.status === "streaming")
        continue;
      const key = JSON.stringify([messageId, callId]);
      if (seen.has(key))
        continue;
      seen.add(key);
      const child = references.length === 1 ? references[0] : null;
      const row = {
        messageId,
        callId,
        agent: text(input.agent, 80) ?? text(input.subagent_type, 80),
        description: text(input.description, 200),
        startedAt: timestamp(object(item.time)?.ran),
        childSessionId: null,
        status: "unknown"
      };
      candidates.push({ row, child, state, tool: item.name, referenceCount: references.length });
    }
  }
  for (const c of candidates) {
    const { row, child, state } = c;
    const childInfo = child ? children.get(child) : undefined;
    if (child && owned.has(child))
      row.childSessionId = child;
    const metadataStatus = object(state.metadata)?.status;
    const background = metadataStatus === "running";
    if (state.status === "error") {
      const error = object(state.error);
      row.status = error?.type === "AbortError" ? "cancelled" : "failed";
      continue;
    }
    if (state.status === "completed" && !background) {
      const metadata = object(state.metadata);
      if (c.tool === "task" && (metadataStatus === "completed" || metadataStatus == null) || c.tool === "subagent" && metadataStatus === "completed" && metadata?.background === false)
        row.status = "completed";
      else if (metadataStatus !== "completed")
        row.status = terminalStatus(metadataStatus) ?? "unknown";
      if (row.status !== "unknown")
        continue;
    }
    if (state.status === "running" && row.startedAt !== null && c.referenceCount === 0 && firstPage && object(active?.[parent])?.type === "running")
      row.status = "launching";
    if (state.status !== "running" && state.status !== "completed")
      continue;
    if (!firstPage || !active || !child || counts.get(child) !== 1 || !childInfo || childInfo.invalidLifecycle || row.startedAt === null || childInfo.created < row.startedAt)
      continue;
    const matches = reports.get(child) ?? [];
    if (matches.length > 1 || matches.some((report) => report.at < row.startedAt))
      continue;
    const report = matches[0];
    const isActive = object(active?.[child])?.type === "running";
    let status = null;
    if (report) {
      if (report.outstanding || (childInfo.busy ?? 0) > report.at || (childInfo.idle ?? 0) > report.at)
        continue;
      if (!isActive)
        status = terminalStatus(report.state);
      else if (report.state === "running" && childInfo.idle === null)
        status = "running";
    } else if (isActive && childInfo.idle === null) {
      status = "running";
    }
    if (status) {
      proofs.push({
        row,
        child,
        status,
        from: childInfo.busy ?? childInfo.created,
        through: report ? childInfo.idle ?? report.at : null
      });
    }
  }
  const childRefs = [...new Set(candidates.flatMap((candidate) => candidate.child ? [candidate.child] : []))];
  return { rows: candidates.map((c) => c.row), nextCursor: page.next, messageIds, proofs, childRefs };
}

// service/main.ts
var port = Number(process.env.OPENCHAMBER_SERVICE_PORT);
var token = process.env.OPENCHAMBER_SERVICE_TOKEN ?? "";
var address = process.env.OPENCHAMBER_OPENCODE_URL ?? "";
var base;
try {
  base = new URL(address);
  if (base.protocol !== "http:" || !["localhost", "127.0.0.1", "[::1]"].includes(base.hostname) || base.username || base.password || base.pathname !== "/" || base.search || base.hash)
    throw new Error;
} catch {
  throw new Error("OpenCode access unavailable");
}
if (!Number.isInteger(port) || port < 1 || port > 65535 || !token)
  throw new Error("Service configuration unavailable");
var MAX_ERROR_BODY_BYTES = 4096;
var MESSAGE_PAGE_LIMITS = [30, 6, 1];

class ResponseTooLarge extends Error {
}
async function readStream(body, maxBytes) {
  const reader = body.getReader();
  const chunks = [];
  let size = 0;
  try {
    for (;; ) {
      const part = await reader.read();
      if (part.done)
        break;
      size += part.value.length;
      if (size > maxBytes)
        throw new ResponseTooLarge;
      chunks.push(part.value);
    }
  } finally {
    await reader.cancel().catch(() => {
      return;
    });
  }
  return Buffer.concat(chunks, size);
}
async function read(path, params, deadline = Infinity) {
  const remaining = Math.min(4000, deadline - Date.now());
  if (remaining <= 0)
    throw new Error("OpenCode request budget reached");
  const url = new URL(path, base);
  for (const [key, value] of Object.entries(params))
    url.searchParams.set(key, value);
  const response = await fetch(url, {
    headers: { authorization: `Bearer ${token}`, accept: "application/json" },
    redirect: "error",
    signal: AbortSignal.timeout(remaining)
  });
  if (!response.ok) {
    if (response.status === 413) {
      await response.body?.cancel().catch(() => {
        return;
      });
      throw new ResponseTooLarge;
    }
    if (response.status === 502 && response.body) {
      let bodyText = "";
      try {
        bodyText = (await readStream(response.body, MAX_ERROR_BODY_BYTES)).toString("utf8");
      } catch {}
      if (isResponseTooLargeBody(bodyText))
        throw new ResponseTooLarge;
      throw new Error("OpenCode request failed");
    }
    await response.body?.cancel().catch(() => {
      return;
    });
    throw new Error("OpenCode request failed");
  }
  if (!response.body)
    throw new Error("OpenCode request failed");
  const declared = declaredContentLength(response.headers.get("content-length"));
  if (declared !== null && declared > MAX_RESPONSE_BYTES) {
    await response.body.cancel().catch(() => {
      return;
    });
    throw new ResponseTooLarge;
  }
  return JSON.parse((await readStream(response.body, MAX_RESPONSE_BYTES)).toString("utf8"));
}
async function readMessages(session, cursor, deadline) {
  const path = `/api/session/${session}/message`;
  for (let index = 0;index < MESSAGE_PAGE_LIMITS.length; index += 1) {
    const limit = MESSAGE_PAGE_LIMITS[index];
    try {
      const value = await read(path, cursor ? { cursor, limit: String(limit) } : { order: "desc", limit: String(limit) }, deadline);
      return parsePage(value, limit);
    } catch (error) {
      if (!(error instanceof ResponseTooLarge) || index === MESSAGE_PAGE_LIMITS.length - 1)
        throw error;
    }
  }
  throw new ResponseTooLarge;
}
async function visitUntil(items, deadline, visit) {
  let next = 0;
  const worker = async () => {
    while (next < items.length && Date.now() < deadline) {
      await visit(items[next++]);
    }
  };
  await Promise.all(Array.from({ length: Math.min(6, items.length) }, worker));
}
var json = (res, status, body) => {
  res.writeHead(status, { "content-type": "application/json", "cache-control": "no-store" });
  res.end(JSON.stringify(body));
};
http.createServer((req, res) => {
  if (req.headers.authorization !== `Bearer ${token}`) {
    json(res, 401, { error: "unauthorized" });
    return;
  }
  if (req.method !== "GET") {
    json(res, 405, { error: "method not allowed" });
    return;
  }
  let url;
  try {
    url = new URL(req.url ?? "/", "http://127.0.0.1");
  } catch {
    json(res, 400, { error: "invalid request" });
    return;
  }
  if (url.pathname === "/health") {
    json(res, 200, { ok: true });
    return;
  }
  if (url.pathname !== "/timeline") {
    json(res, 404, { error: "not found" });
    return;
  }
  const session = url.searchParams.get("sessionId");
  const cursor = url.searchParams.get("cursor");
  if (!validSessionId(session) || cursor !== null && !validCursor(cursor) || [...url.searchParams.keys()].some((key) => key !== "sessionId" && key !== "cursor") || url.searchParams.getAll("sessionId").length !== 1 || url.searchParams.getAll("cursor").length > 1) {
    json(res, 400, { error: "invalid request" });
    return;
  }
  const deadline = Date.now() + 16000;
  readMessages(session, cursor, deadline).then(async (page) => {
    const firstPage = cursor === null;
    const preliminary = projectTimeline(page, session, firstPage, null, null);
    if (preliminary.rows.length === 0) {
      json(res, 200, { rows: [], nextCursor: preliminary.nextCursor, messageIds: preliminary.messageIds });
      return;
    }
    const [children, active] = await Promise.all([
      preliminary.childRefs.length ? read("/api/session", { parentID: session, limit: String(CHILD_SESSION_LIST_LIMIT) }, deadline).catch(() => null) : null,
      firstPage ? read("/api/session/active", {}, deadline).catch(() => null) : null
    ]);
    let listed = new Set;
    try {
      listed = new Set(parsePage(children, CHILD_SESSION_LIST_LIMIT).data.map((value) => ownedChildId(value, session)));
    } catch {}
    const extra = [];
    await visitUntil(preliminary.childRefs.filter((id) => !listed.has(id)), deadline, async (id) => {
      const res = await read(`/api/session/${id}`, {}, deadline).catch(() => null);
      extra.push(...readChild(res, id, session));
    });
    const { rows, nextCursor, messageIds, proofs } = projectTimeline(page, session, firstPage, children, active, extra);
    await visitUntil(proofs, deadline, async (proof) => {
      const prompt = await read(`/api/session/${proof.child}/message`, { type: "user", limit: "2", order: "asc" }, deadline).catch(() => null);
      confirmFirstPrompt(proof, prompt);
    });
    json(res, 200, { rows, nextCursor, messageIds });
  }).catch((error) => {
    if (res.headersSent)
      return;
    if (error instanceof ResponseTooLarge)
      json(res, 413, { error: "message batch is too large" });
    else
      json(res, 502, { error: "timeline unavailable" });
  });
}).listen(port, "127.0.0.1");
