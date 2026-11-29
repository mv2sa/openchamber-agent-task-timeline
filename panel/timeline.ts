import type { GuestRequestResult } from '@openchamber/sdk';
import type { TaskStatus, TimelineRow, TimelineSnapshot } from '../contract.ts';

const STATUSES = new Set<string>(['launching', 'running', 'completed', 'failed', 'cancelled', 'unknown'] satisfies TaskStatus[]);
const isStatus = (value: unknown): value is TaskStatus => typeof value === 'string' && STATUSES.has(value);
const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);
const isId = (value: unknown): value is string => typeof value === 'string' && value.length > 0;
const isOptionalText = (value: unknown): value is string | null => value === null || typeof value === 'string';

export const rowKey = ({ messageId, callId }: TimelineRow): string => JSON.stringify([messageId, callId]);

export function readSnapshot(body: string): TimelineSnapshot {
  const value: unknown = JSON.parse(body);
  if (!isRecord(value) || !Array.isArray(value.rows) || !Array.isArray(value.messageIds)
    || !value.messageIds.every(isId) || (value.nextCursor !== null && !isId(value.nextCursor))) {
    throw new Error('Invalid timeline snapshot');
  }
  const rows = new Map<string, TimelineRow>();
  const entries: unknown[] = value.rows;
  for (const entry of entries) {
    if (!isRecord(entry)) throw new Error('Invalid timeline row');
    const { messageId, callId, agent, description, startedAt, childSessionId, status } = entry;
    if (!isId(messageId) || !isId(callId) || !isOptionalText(agent) || !isOptionalText(description) ||
        (startedAt !== null && typeof startedAt !== 'number') || (childSessionId !== null && !isId(childSessionId))) {
      throw new Error('Invalid timeline row');
    }
    const row: TimelineRow = {
      messageId, callId, agent, description, childSessionId,
      startedAt: startedAt !== null && startedAt >= 0 && Number.isFinite(new Date(startedAt).getTime()) ? startedAt : null,
      status: isStatus(status) ? status : 'unknown',
    };
    rows.set(rowKey(row), row);
  }
  return { rows: [...rows.values()], nextCursor: value.nextCursor, messageIds: value.messageIds };
}

class TimelinePageTooLarge extends Error {}

export function readTimelineResponse({ status, body }: GuestRequestResult): TimelineSnapshot {
  if (status === 413) throw new TimelinePageTooLarge();
  if (status < 200 || status >= 300) throw new Error('Timeline unavailable');
  return readSnapshot(body);
}

type LatestRead = 'fresh' | 'failed' | 'too-large' | 'retrying';

export type TimelineView =
  | { kind: 'no-session' | 'loading' | 'unavailable' }
  | { kind: 'too-large'; retrying: boolean }
  | { kind: 'ready'; rows: readonly TimelineRow[]; latest: LatestRead; earlier: 'idle' | 'loading' | 'failed' | 'too-large' | null };

type Session = {
  id: string;
  snapshot: TimelineSnapshot | null;
  headMessageIds: string[];
  headCursor: string | null;
  hasPaged: boolean;
  latest: LatestRead;
  earlier: 'idle' | 'queued' | 'loading' | 'failed' | 'too-large';
};

function updateLatest(scope: Session, latest: TimelineSnapshot): TimelineSnapshot {
  const current = scope.snapshot;
  const { headCursor, headMessageIds } = scope;
  scope.headCursor = latest.nextCursor;
  scope.headMessageIds = latest.messageIds;
  if (!current || !scope.hasPaged || latest.nextCursor === null) {
    scope.hasPaged = false;
    return latest;
  }
  // The new oldest message must be in the loaded history to bridge the windows.
  // An unchanged native cursor already proves the same boundary.
  const boundary = latest.messageIds.at(-1);
  const overlap = boundary ? current.messageIds.indexOf(boundary) : -1;
  if (headCursor !== latest.nextCursor && overlap < 0) {
    scope.hasPaged = false;
    return latest;
  }
  const replaced = new Set([
    ...(headCursor === latest.nextCursor ? headMessageIds : current.messageIds.slice(0, overlap + 1)),
    ...latest.messageIds,
  ]);
  const retained = current.rows.filter((row) => !replaced.has(row.messageId)).map((row): TimelineRow => (
    row.status === 'running' || row.status === 'launching' ? { ...row, status: 'unknown' } : row
  ));
  return {
    rows: [...latest.rows, ...retained],
    nextCursor: current.nextCursor,
    messageIds: [...latest.messageIds, ...current.messageIds.filter((id) => !replaced.has(id))],
  };
}

function appendEarlier(current: TimelineSnapshot, older: TimelineSnapshot): TimelineSnapshot {
  const byKey = new Map(current.rows.map((row) => [rowKey(row), row]));
  for (const row of older.rows) {
    const key = rowKey(row);
    if (!byKey.has(key)) byKey.set(key, row);
  }
  return {
    rows: [...byKey.values()],
    nextCursor: older.nextCursor,
    messageIds: [...new Set([...current.messageIds, ...older.messageIds])],
  };
}

const scheduleRefresh = (refresh: () => void): (() => void) => {
  const timeout = setTimeout(refresh, 5_000);
  return () => clearTimeout(timeout);
};

export function createTimeline(
  read: (sessionId: string, cursor: string | null) => Promise<TimelineSnapshot>,
  publish: (view: TimelineView) => void,
  schedule = scheduleRefresh,
) {
  let session: Session | null = null;
  let visible = false;
  let disposed = false;
  let reading = false;
  let refreshRequested = false;
  let cancelRefresh: (() => void) | undefined;

  function paint() {
    if (!session) publish({ kind: 'no-session' });
    else if (session.snapshot) publish({
      kind: 'ready', rows: session.snapshot.rows, latest: session.latest,
      earlier: session.snapshot.nextCursor === null ? null : session.earlier === 'queued' ? 'loading' : session.earlier,
    });
    else if (session.latest === 'too-large' || session.latest === 'retrying') {
      publish({ kind: 'too-large', retrying: session.latest === 'retrying' });
    } else publish({ kind: session.latest === 'failed' ? 'unavailable' : 'loading' });
  }

  function stopTimer() {
    cancelRefresh?.();
    cancelRefresh = undefined;
  }

  function drain() {
    if (disposed || !visible || !session || reading) return;
    stopTimer();
    if (refreshRequested) {
      refreshRequested = false;
      void load(session, null);
    } else if (session.earlier === 'queued' && session.snapshot?.nextCursor) {
      session.earlier = 'loading';
      void load(session, session.snapshot.nextCursor);
    } else if (session.latest !== 'too-large') {
      cancelRefresh = schedule(() => {
        refreshRequested = true;
        drain();
      });
    }
  }

  async function load(scope: Session, cursor: string | null) {
    reading = true;
    try {
      const next = await read(scope.id, cursor);
      if (disposed || session !== scope) return;
      if (cursor === null) {
        const previousCursor = scope.snapshot?.nextCursor;
        scope.snapshot = updateLatest(scope, next);
        scope.latest = 'fresh';
        if (scope.snapshot.nextCursor === null || (scope.earlier === 'too-large' && previousCursor !== scope.snapshot.nextCursor)) {
          scope.earlier = 'idle';
        }
      } else if (scope.snapshot) {
        if (next.nextCursor === cursor) throw new Error('Timeline cursor did not advance');
        scope.snapshot = appendEarlier(scope.snapshot, next);
        scope.hasPaged = true;
        scope.earlier = 'idle';
      }
    } catch (error) {
      if (disposed || session !== scope) return;
      const failure = error instanceof TimelinePageTooLarge ? 'too-large' : 'failed';
      if (cursor === null) {
        scope.latest = failure;
        if (failure === 'too-large') refreshRequested = false;
      } else scope.earlier = failure;
    } finally {
      reading = false;
      if (!disposed && visible && session === scope) paint();
      drain();
    }
  }

  return {
    setSession(id: string | null) {
      if (disposed || (session?.id ?? null) === id) return;
      stopTimer();
      session = id === null ? null : {
        id, snapshot: null, headMessageIds: [], headCursor: null, hasPaged: false, latest: 'fresh', earlier: 'idle',
      };
      refreshRequested = session !== null;
      paint();
      drain();
    },
    setVisible(next: boolean) {
      if (disposed || visible === next) return;
      visible = next;
      if (!visible) stopTimer();
      else {
        refreshRequested = session !== null && session.latest !== 'too-large';
        paint();
        drain();
      }
    },
    retryLatest() {
      if (disposed || !visible || session?.latest !== 'too-large') return;
      session.latest = 'retrying';
      refreshRequested = true;
      paint();
      drain();
    },
    loadEarlier() {
      if (disposed || !visible || !session?.snapshot?.nextCursor || session.earlier === 'queued' || session.earlier === 'loading') return;
      session.earlier = 'queued';
      paint();
      drain();
    },
    dispose() {
      disposed = true;
      session = null;
      stopTimer();
    },
  };
}
