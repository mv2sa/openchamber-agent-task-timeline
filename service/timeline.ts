import type { TimelineRow, TimelineSnapshot, TaskStatus } from '../contract';

type Obj = Record<string, unknown>;
const object = (value: unknown): Obj | null => value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Obj : null;
const id = (value: unknown, prefix: string): string | null =>
  typeof value === 'string' && value.length <= 200 && new RegExp(`^${prefix}_[A-Za-z0-9_-]+$`).test(value) ? value : null;
const text = (value: unknown, max: number): string | null =>
  typeof value === 'string' && value.trim() ? value.trim().slice(0, max) : null;
const timestamp = (value: unknown): number | null =>
  typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 && value <= 8_640_000_000_000_000 ? value : null;

export const validSessionId = (value: unknown): value is string => id(value, 'ses') !== null;
export const validCursor = (value: unknown): value is string =>
  typeof value === 'string' && value.length > 0 && value.length <= 1024 && /^[A-Za-z0-9_+/=-]+$/.test(value);

export const CHILD_SESSION_LIST_LIMIT = 200;
// Matches @openchamber/sdk GUEST_REQUEST_RESPONSE_MAX without bundling browser SDK helpers into the host service.
export const MAX_RESPONSE_BYTES = 8_000_000;

export function declaredContentLength(header: string | null): number | null {
  const raw = header?.trim() ?? '';
  if (!/^\d+$/.test(raw)) return null;
  const parsed = Number(raw);
  return Number.isSafeInteger(parsed) ? parsed : Number.POSITIVE_INFINITY;
}

export function isResponseTooLargeBody(body: string): boolean {
  try {
    const parsed = object(JSON.parse(body));
    if (!parsed) return false;
    if (parsed.code === 'RESPONSE_TOO_LARGE' || parsed.error === 'RESPONSE_TOO_LARGE') return true;
    return object(parsed.error)?.code === 'RESPONSE_TOO_LARGE';
  } catch {
    return false;
  }
}

export function parsePage(value: unknown, limit = 30): { data: unknown[]; next: string | null } {
  const page = object(value);
  const cursor = object(page?.cursor);
  const maxEntries = Math.max(50, limit);
  if (!page || !Array.isArray(page.data) || page.data.length > maxEntries || !cursor) throw new Error('invalid page');
  const next = cursor.next;
  if (next != null && !validCursor(next)) throw new Error('invalid cursor');
  return { data: page.data, next: page.data.length < limit ? null : next ?? null };
}

type Candidate = { row: TimelineRow; child: string | null; state: Obj; tool: string; referenceCount: number };
type StatusProof = { row: TimelineRow; child: string; status: TaskStatus; from: number; through: number | null };
type TimelineProjection = TimelineSnapshot & { proofs: StatusProof[]; childRefs: string[] };

export const ownedChildId = (value: unknown, parent: string): string | null => {
  const child = object(value);
  return child?.parentID === parent ? id(child.id, 'ses') : null;
};

export function readChild(value: unknown, expectedId: string, parent: string): unknown[] {
  const child = object(value)?.data;
  return ownedChildId(child, parent) === expectedId ? [child] : [];
}

const terminalStatus = (state: unknown): TaskStatus | null => {
  if (state === 'completed') return 'completed';
  if (state === 'error' || state === 'failed') return 'failed';
  if (state === 'cancelled') return 'cancelled';
  return null;
};

export function confirmFirstPrompt(proof: StatusProof, payload: unknown): void {
  try {
    const { data } = parsePage(payload, 2);
    // The native child is created before its first execution. A later prompt or
    // an execution that started after the first prompt cannot prove this call.
    if (data.length !== 1) return;
    const prompt = object(data[0]);
    const sent = timestamp(object(prompt?.time)?.created);
    if (prompt?.type === 'user' && sent !== null && sent >= proof.from &&
      (proof.through === null || sent <= proof.through)) proof.row.status = proof.status;
  } catch { /* Missing proof leaves the row unknown. */ }
}

// The descending head page covers newer uses of each call. An older page does
// not, so child activity and reports cannot safely be assigned to it.
export function projectTimeline(
  page: { data: unknown[]; next: string | null },
  parent: string,
  firstPage: boolean,
  childrenValue: unknown,
  activeValue: unknown,
  extraChildren: readonly unknown[] = [],
): TimelineProjection {
  const children = new Map<string, { created: number; busy: number | null; idle: number | null; invalidLifecycle: boolean }>();
  let listed: unknown[] = [];
  try {
    listed = parsePage(childrenValue, CHILD_SESSION_LIST_LIMIT).data;
  } catch { /* Optional evidence. */ }
  const owned = new Set<string>();
  for (const value of [...listed, ...extraChildren]) {
    const childID = ownedChildId(value, parent);
    if (!childID) continue;
    owned.add(childID);
    const time = object(object(value)?.time);
    const created = timestamp(time?.created);
    if (created === null) continue;
    const busy = timestamp(time?.busy);
    const idle = timestamp(time?.idle);
    const invalidLifecycle = (time?.busy != null && (busy === null || busy < created))
      || (time?.idle != null && (idle === null || idle < created));
    children.set(childID, { created, busy, idle, invalidLifecycle });
  }
  const activeData = object(object(activeValue)?.data);
  const active = activeData && Object.values(activeData).every((value) =>
    typeof object(value)?.type === 'string') ? activeData : null;
  const reports = new Map<string, Array<{ state: string; at: number; outstanding: boolean }>>();
  const candidates: Candidate[] = [];
  const proofs: StatusProof[] = [];
  const counts = new Map<string, number>();
  const seen = new Set<string>();
  const messageIds: string[] = [];
  for (const value of page.data) {
    const message = object(value);
    if (!message) throw new Error('invalid message');
    const messageId = id(message.id, 'msg');
    if (messageId) messageIds.push(messageId);
    if (message.type === 'synthetic') {
      const metadata = object(message.metadata);
      const child = id(metadata?.childID, 'ses');
      const at = timestamp(object(message.time)?.created);
      if (metadata?.source === 'subagent' && child && at !== null && typeof metadata.state === 'string') {
        const list = reports.get(child) ?? [];
        const header = typeof message.text === 'string' ? message.text.match(/^\s*<background-result\b[^>]*>/)?.[0] : undefined;
        const outstanding = !!header && /\bkind\s*=\s*["']subagent["']/.test(header) && /\bstate\s*=\s*["']running["']/.test(header);
        list.push({ state: metadata.state, at, outstanding });
        reports.set(child, list);
      }
    }
    if (message.type !== 'assistant') continue;
    if (!messageId || !Array.isArray(message.content)) throw new Error('invalid assistant');
    for (const value of message.content) {
      const item = object(value);
      if (item?.type !== 'tool' || (item.name !== 'subagent' && item.name !== 'task')) continue;
      const state = object(item.state);
      const input = object(state?.input);
      const metadata = object(state?.metadata);
      const references = [...new Set([id(metadata?.sessionID, 'ses'), id(input?.sessionID, 'ses'), id(input?.task_id, 'ses')].filter((value): value is string => value !== null))];
      for (const reference of references) counts.set(reference, (counts.get(reference) ?? 0) + 1);
      const callId = typeof item.id === 'string' && item.id.length > 0 && item.id.length <= 200 ? item.id : null;
      if (!callId || !state || !input || state.status === 'streaming') continue;
      const key = JSON.stringify([messageId, callId]);
      if (seen.has(key)) continue;
      seen.add(key);
      const child = references.length === 1 ? references[0] : null;
      const row: TimelineRow = {
        messageId, callId,
        agent: text(input.agent, 80) ?? text(input.subagent_type, 80),
        description: text(input.description, 200),
        startedAt: timestamp(object(item.time)?.ran),
        childSessionId: null,
        status: 'unknown',
      };
      candidates.push({ row, child, state, tool: item.name, referenceCount: references.length });
    }
  }
  for (const c of candidates) {
    const { row, child, state } = c;
    const childInfo = child ? children.get(child) : undefined;
    if (child && owned.has(child)) row.childSessionId = child;
    const metadataStatus = object(state.metadata)?.status;
    const background = metadataStatus === 'running';
    if (state.status === 'error') {
      const error = object(state.error);
      row.status = error?.type === 'AbortError' ? 'cancelled' : 'failed';
      continue;
    }
    if (state.status === 'completed' && !background) {
      const metadata = object(state.metadata);
      if ((c.tool === 'task' && (metadataStatus === 'completed' || metadataStatus == null)) ||
        (c.tool === 'subagent' && metadataStatus === 'completed' && metadata?.background === false)) row.status = 'completed';
      else if (metadataStatus !== 'completed') row.status = terminalStatus(metadataStatus) ?? 'unknown';
      if (row.status !== 'unknown') continue;
    }
    if (state.status === 'running' && row.startedAt !== null && c.referenceCount === 0 &&
      firstPage && object(active?.[parent])?.type === 'running') row.status = 'launching';
    if (state.status !== 'running' && state.status !== 'completed') continue;
    if (!firstPage || !active || !child || counts.get(child) !== 1 || !childInfo ||
      childInfo.invalidLifecycle ||
      row.startedAt === null || childInfo.created < row.startedAt) continue;
    const matches = reports.get(child) ?? [];
    if (matches.length > 1 || matches.some((report) => report.at < row.startedAt!)) continue;
    const report = matches[0];
    const isActive = object(active?.[child])?.type === 'running';
    // Execution.Started stamps busy after creation even on the first run.
    // A newer busy or idle transition than a report belongs to later activity.
    let status: TaskStatus | null = null;
    if (report) {
      if (report.outstanding || (childInfo.busy ?? 0) > report.at || (childInfo.idle ?? 0) > report.at) continue;
      if (!isActive) status = terminalStatus(report.state);
      else if (report.state === 'running' && childInfo.idle === null) status = 'running';
    } else if (isActive && childInfo.idle === null) {
      status = 'running';
    }
    if (status) {
      proofs.push({
        row, child, status, from: childInfo.busy ?? childInfo.created,
        through: report ? childInfo.idle ?? report.at : null,
      });
    }
  }
  const childRefs = [...new Set(candidates.flatMap((candidate) => candidate.child ? [candidate.child] : []))];
  return { rows: candidates.map((c) => c.row), nextCursor: page.next, messageIds, proofs, childRefs };
}
