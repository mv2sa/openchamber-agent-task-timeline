import type {
  GuestRequestResult,
  GuestStatusControl,
  GuestWorkflowRun,
  GuestWorkflowRunsSnapshot,
  SessionLifecycleEvent,
} from '@openchamber/sdk';
import type { BadgeProps } from '@openchamber/sdk/ui';
import type { TaskStatus, TimelineRow, TimelineSnapshot } from '../contract.ts';

const STATUSES = new Set<string>(['launching', 'running', 'completed', 'failed', 'cancelled', 'unknown'] satisfies TaskStatus[]);
const isStatus = (value: unknown): value is TaskStatus => typeof value === 'string' && STATUSES.has(value);
const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);
const isId = (value: unknown): value is string => typeof value === 'string' && value.length > 0;
const isOptionalText = (value: unknown): value is string | null => value === null || typeof value === 'string';

export const rowKey = ({ messageId, callId }: TimelineRow): string => JSON.stringify([messageId, callId]);

// Numbers linked calls per displayed agent name when that agent name has more
// than one linked call, so rows sharing a child session show the same (N).
export function agentInstanceNumbers(rows: readonly TimelineRow[]): Map<string, number> {
  const byMessage: TimelineRow[][] = [];
  const messageGroups = new Map<string, TimelineRow[]>();
  for (const row of rows) {
    let group = messageGroups.get(row.messageId);
    if (!group) {
      group = [];
      messageGroups.set(row.messageId, group);
      byMessage.push(group);
    }
    group.push(row);
  }
  const counts = new Map<string, number>();
  const numbers = new Map<string, Map<string, number>>();
  // Rows arrive newest-message-first, while tool calls inside one message are
  // already in chronological order. Walk oldest message first so instance (1)
  // stays anchored to the first-spawned child session for each agent name.
  for (let index = byMessage.length - 1; index >= 0; index -= 1) {
    for (const row of byMessage[index]!) {
      if (!row.childSessionId) continue;
      const agent = row.agent || 'Unknown agent';
      counts.set(agent, (counts.get(agent) ?? 0) + 1);
      let sessions = numbers.get(agent);
      if (!sessions) {
        sessions = new Map();
        numbers.set(agent, sessions);
      }
      if (!sessions.has(row.childSessionId)) {
        sessions.set(row.childSessionId, sessions.size + 1);
      }
    }
  }
  const result = new Map<string, number>();
  for (const row of rows) {
    if (!row.childSessionId) continue;
    const agent = row.agent || 'Unknown agent';
    if ((counts.get(agent) ?? 0) <= 1) continue;
    const number = numbers.get(agent)?.get(row.childSessionId);
    if (number !== undefined) result.set(rowKey(row), number);
  }
  return result;
}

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

// Bounds earlier pages auto-loaded per loaded history window. A disjoint head
// refresh discards prior paged history and starts a fresh window budget.
export const MAX_AUTO_EARLIER_PAGES = 10;

type LatestRead = 'fresh' | 'failed' | 'too-large';
type EarlierState = 'idle' | 'failed' | 'too-large' | 'capped';
export type EarlierView = 'loading' | 'failed' | 'too-large' | 'capped' | null;

export type TimelineView =
  | { kind: 'no-session' }
  | { kind: 'loading' }
  | { kind: 'unavailable'; refreshing: boolean }
  | { kind: 'too-large'; refreshing: boolean }
  | { kind: 'ready'; rows: readonly TimelineRow[]; latest: LatestRead; earlier: EarlierView; refreshing: boolean };

export function isTimelineBusy(view: TimelineView): boolean {
  if (view.kind === 'no-session') return false;
  if (view.kind === 'loading') return true;
  return view.refreshing || (view.kind === 'ready' && view.earlier === 'loading');
}

export const WORKFLOW_STATE_BADGES: Record<GuestWorkflowRun['state'], BadgeProps> = {
  'awaiting-approval': { label: 'Approval', tone: 'warning' },
  running: { label: 'Running', tone: 'info' },
  waiting: { label: 'Waiting', tone: 'warning' },
  completed: { label: 'Completed', tone: 'success' },
  failed: { label: 'Failed', tone: 'error' },
  stopped: { label: 'Stopped', tone: 'neutral' },
  declined: { label: 'Declined', tone: 'neutral' },
};

export function visibleWorkflowRuns(snapshot: GuestWorkflowRunsSnapshot | null): GuestWorkflowRun[] {
  if (!snapshot || snapshot.state === 'unavailable' || snapshot.runs.length === 0) return [];
  return [...snapshot.runs].reverse().sort((a, b) => (b.startedAt ?? b.createdAt) - (a.startedAt ?? a.createdAt));
}

export function formatWorkflowMeta(run: GuestWorkflowRun): string {
  const parts: string[] = [];
  if (run.currentPhase) parts.push(run.currentPhase);
  if (run.agentsTotal > 0) {
    if (run.agents.length === run.agentsTotal) {
      let done = 0;
      let active = 0;
      let failed = 0;
      for (const agent of run.agents) {
        if (agent.state === 'completed') done += 1;
        else if (agent.state === 'running') active += 1;
        else if (agent.state === 'failed') failed += 1;
      }
      parts.push(`${done}/${run.agentsTotal} done`);
      if (active > 0) parts.push(`${active} running`);
      if (failed > 0) parts.push(`${failed} failed`);
    } else {
      parts.push(`${run.agentsTotal} agents`);
    }
  } else if (run.attempt > 1) {
    parts.push(`Attempt ${run.attempt}`);
  }
  return parts.join(' · ');
}

export function shouldRefreshForLifecycle(
  activeSessionId: string | null,
  rows: readonly TimelineRow[],
  event: SessionLifecycleEvent,
): boolean {
  if (!activeSessionId) return false;
  if (event.sessionId === activeSessionId) return true;
  return rows.some((row) => row.childSessionId === event.sessionId);
}

export function createWorkflowController(
  subscribe: (sessionId: string, listener: (snapshot: GuestWorkflowRunsSnapshot) => void) => Promise<() => void>,
  publish: (runs: GuestWorkflowRun[]) => void,
  isUnsupported: (error: unknown) => boolean,
) {
  let sessionId: string | null = null;
  let visible = false;
  let disposed = false;
  let seq = 0;
  let activeUnsub: (() => void) | null = null;
  let activeSession: string | null = null;
  let unsupportedSession: string | null = null;
  let currentRuns: GuestWorkflowRun[] = [];

  function emit(runs: GuestWorkflowRun[]) {
    if (runs.length === 0 && currentRuns.length === 0) return;
    currentRuns = runs;
    publish(runs);
  }

  function teardown(clearRuns: boolean) {
    seq += 1;
    activeSession = null;
    const unsub = activeUnsub;
    activeUnsub = null;
    if (unsub) {
      try { unsub(); } catch { /* Ignore cleanup errors. */ }
    }
    if (clearRuns) emit([]);
  }

  function sync() {
    if (disposed || !visible || !sessionId) {
      teardown(!sessionId);
      return;
    }
    if (activeSession === sessionId || unsupportedSession === sessionId) return;
    teardown(true);
    const target = sessionId;
    activeSession = target;
    const runSeq = ++seq;
    void subscribe(target, (snapshot) => {
      if (disposed || runSeq !== seq || sessionId !== target) return;
      emit(visibleWorkflowRuns(snapshot));
    }).then((unsub) => {
      if (disposed || runSeq !== seq || !visible || sessionId !== target) {
        try { unsub(); } catch { /* Ignore late cleanup errors. */ }
        return;
      }
      activeUnsub = unsub;
    }, (error) => {
      if (runSeq === seq && activeSession === target) {
        activeSession = null;
        if (isUnsupported(error)) unsupportedSession = target;
      }
    });
  }

  return {
    setSession(next: string | null) {
      if (disposed || sessionId === next) return;
      sessionId = next;
      unsupportedSession = null;
      teardown(true);
      sync();
    },
    reset(next?: string | null) {
      if (disposed) return;
      if (next !== undefined) sessionId = next;
      unsupportedSession = null;
      teardown(true);
      sync();
    },
    setVisible(next: boolean) {
      if (disposed || visible === next) return;
      visible = next;
      sync();
    },
    dispose() {
      if (disposed) return;
      disposed = true;
      sessionId = null;
      visible = false;
      teardown(false);
    },
  };
}

export const STATUS_SUMMARY_MAX = 60;

export type TimelineTimeZone = 'local' | 'utc';

export type TimelineSettings = {
  autoLoadPages: number;
  showWorkflows: boolean;
  timeZone: TimelineTimeZone;
};

const ALLOWED_AUTO_LOAD_PAGES = new Set([5, 10, 20]);

export function parseTimelineSettings(raw: Record<string, string> | undefined): TimelineSettings {
  const parsedPages = Number.parseInt(raw?.['auto-load-pages'] ?? '', 10);
  return {
    autoLoadPages: ALLOWED_AUTO_LOAD_PAGES.has(parsedPages) ? parsedPages : MAX_AUTO_EARLIER_PAGES,
    showWorkflows: raw?.['show-workflows'] !== 'false',
    timeZone: raw?.['time-zone'] === 'utc' ? 'utc' : 'local',
  };
}

function pluralize(count: number, singular: string, plural: string): string {
  return `${count} ${count === 1 ? singular : plural}`;
}

export function formatStatusSummary(
  view: TimelineView,
  workflowRuns: readonly GuestWorkflowRun[] = [],
): string | null {
  if (view.kind === 'no-session') return null;
  const rows = view.kind === 'ready' ? view.rows : [];
  if (view.kind === 'loading' && workflowRuns.length === 0) return null;

  let activeTasks = 0;
  let failedTasks = 0;
  for (const row of rows) {
    if (row.status === 'running' || row.status === 'launching') activeTasks += 1;
    else if (row.status === 'failed') failedTasks += 1;
  }

  let activeWorkflows = 0;
  for (const run of workflowRuns) {
    if (run.state === 'running' || run.state === 'awaiting-approval' || run.state === 'waiting') {
      activeWorkflows += 1;
    }
  }

  if (rows.length === 0 && workflowRuns.length === 0) return null;

  const parts: string[] = [];
  if (rows.length > 0) {
    if (activeTasks > 0) parts.push(`${activeTasks} running`);
    else if (failedTasks > 0) parts.push(`${failedTasks} failed`);
    parts.push(pluralize(rows.length, 'task', 'tasks'));
  }
  if (workflowRuns.length > 0) {
    if (activeWorkflows > 0) parts.push(`${activeWorkflows} wf active`);
    else parts.push(pluralize(workflowRuns.length, 'workflow', 'workflows'));
  }

  const joined = parts.join(' · ').trim();
  if (!joined) return null;
  return joined.length <= STATUS_SUMMARY_MAX ? joined : `${joined.slice(0, STATUS_SUMMARY_MAX - 1).trimEnd()}…`;
}

export function statusControlsForView(view: TimelineView): GuestStatusControl[] {
  if (view.kind === 'no-session') return [];
  return [{ kind: 'button', id: 'refresh', label: 'Refresh', disabled: isTimelineBusy(view) }];
}

type Session = {
  id: string;
  snapshot: TimelineSnapshot | null;
  headMessageIds: string[];
  headCursor: string | null;
  hasPaged: boolean;
  autoEarlierPages: number;
  seenCursors: Set<string>;
  latest: LatestRead;
  earlier: EarlierState;
  manualRefresh: boolean;
  retryEarlier: boolean;
};

function updateLatest(scope: Session, latest: TimelineSnapshot): TimelineSnapshot {
  const current = scope.snapshot;
  const { headCursor, headMessageIds } = scope;
  scope.headCursor = latest.nextCursor;
  scope.headMessageIds = latest.messageIds;
  if (!current || !scope.hasPaged || latest.nextCursor === null) {
    scope.hasPaged = false;
    scope.autoEarlierPages = 0;
    scope.seenCursors.clear();
    return latest;
  }
  // The new oldest message must be in the loaded history to bridge the windows.
  // An unchanged native cursor already proves the same boundary.
  const boundary = latest.messageIds.at(-1);
  const overlap = boundary ? current.messageIds.indexOf(boundary) : -1;
  if (headCursor !== latest.nextCursor && overlap < 0) {
    scope.hasPaged = false;
    scope.autoEarlierPages = 0;
    scope.seenCursors.clear();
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
  maxAutoEarlierPages = MAX_AUTO_EARLIER_PAGES,
) {
  let pageCap = Number.isFinite(maxAutoEarlierPages) ? Math.max(0, Math.floor(maxAutoEarlierPages)) : MAX_AUTO_EARLIER_PAGES;
  let session: Session | null = null;
  let visible = false;
  let disposed = false;
  let reading = false;
  let refreshRequested = false;
  let cancelRefresh: (() => void) | undefined;

  const canAutoLoadEarlier = (scope: Session): boolean =>
    scope.snapshot !== null
    && scope.snapshot.nextCursor !== null
    && scope.latest !== 'failed'
    && scope.earlier === 'idle'
    && scope.autoEarlierPages < pageCap;

  function earlierView(scope: Session): EarlierView {
    if (!scope.snapshot || scope.snapshot.nextCursor === null) return null;
    if (scope.earlier === 'failed' || scope.earlier === 'too-large' || scope.earlier === 'capped') {
      return scope.earlier;
    }
    return canAutoLoadEarlier(scope) ? 'loading' : null;
  }

  function paint() {
    if (!session) publish({ kind: 'no-session' });
    else if (session.snapshot) publish({
      kind: 'ready',
      rows: session.snapshot.rows,
      latest: session.latest,
      earlier: earlierView(session),
      refreshing: session.manualRefresh,
    });
    else if (session.latest === 'too-large') {
      publish({ kind: 'too-large', refreshing: session.manualRefresh });
    } else if (session.latest === 'failed') {
      publish({ kind: 'unavailable', refreshing: session.manualRefresh });
    } else {
      publish({ kind: 'loading' });
    }
  }

  function stopTimer() {
    cancelRefresh?.();
    cancelRefresh = undefined;
  }

  function ensureTimer() {
    if (disposed || !visible || !session || session.latest === 'too-large' || cancelRefresh) return;
    cancelRefresh = schedule(() => {
      stopTimer();
      refreshRequested = true;
      drain();
    });
  }

  function drain() {
    if (disposed || !visible || !session || reading) return;
    if (refreshRequested) {
      stopTimer();
      refreshRequested = false;
      void load(session, null);
    } else if (canAutoLoadEarlier(session)) {
      ensureTimer();
      void load(session, session.snapshot!.nextCursor);
    } else if (session.latest !== 'too-large') {
      ensureTimer();
    } else {
      stopTimer();
    }
  }

  async function load(scope: Session, cursor: string | null) {
    reading = true;
    try {
      const next = await read(scope.id, cursor);
      if (disposed || session !== scope) return;
      if (cursor === null) {
        const previousCursor = scope.snapshot?.nextCursor ?? null;
        const hadPaged = scope.hasPaged;
        scope.snapshot = updateLatest(scope, next);
        scope.latest = 'fresh';
        if (scope.snapshot.nextCursor === null) {
          scope.earlier = 'idle';
        } else if (previousCursor !== scope.snapshot.nextCursor || (hadPaged && !scope.hasPaged)) {
          scope.earlier = scope.autoEarlierPages >= pageCap ? 'capped' : 'idle';
        } else if (scope.earlier === 'idle' && scope.autoEarlierPages >= pageCap) {
          scope.earlier = 'capped';
        }
        if (!refreshRequested && scope.retryEarlier) {
          scope.retryEarlier = false;
          if (scope.earlier === 'failed' || scope.earlier === 'too-large') {
            scope.earlier = scope.autoEarlierPages >= pageCap ? 'capped' : 'idle';
          }
        }
      } else if (scope.snapshot) {
        if (next.nextCursor === cursor || (next.nextCursor !== null && scope.seenCursors.has(next.nextCursor))) {
          throw new Error('Timeline cursor did not advance');
        }
        scope.seenCursors.add(cursor);
        scope.snapshot = appendEarlier(scope.snapshot, next);
        scope.hasPaged = true;
        scope.autoEarlierPages += 1;
        scope.earlier = scope.snapshot.nextCursor !== null && scope.autoEarlierPages >= pageCap ? 'capped' : 'idle';
      }
    } catch (error) {
      if (disposed || session !== scope) return;
      const failure = error instanceof TimelinePageTooLarge ? 'too-large' : 'failed';
      if (cursor === null) {
        scope.latest = failure;
        if (failure === 'too-large' && !scope.manualRefresh) refreshRequested = false;
        if (!refreshRequested && scope.retryEarlier) {
          scope.retryEarlier = false;
          if (failure === 'too-large' && (scope.earlier === 'failed' || scope.earlier === 'too-large')) {
            scope.earlier = scope.autoEarlierPages >= pageCap ? 'capped' : 'idle';
          }
        }
      } else {
        scope.earlier = failure;
      }
    } finally {
      reading = false;
      if (cursor === null && !refreshRequested && session === scope) {
        scope.manualRefresh = false;
      }
      if (!disposed && visible && session === scope) paint();
      drain();
    }
  }

  function createScope(id: string): Session {
    return {
      id,
      snapshot: null,
      headMessageIds: [],
      headCursor: null,
      hasPaged: false,
      autoEarlierPages: 0,
      seenCursors: new Set(),
      latest: 'fresh',
      earlier: 'idle',
      manualRefresh: false,
      retryEarlier: false,
    };
  }

  return {
    setSession(id: string | null) {
      if (disposed || (session?.id ?? null) === id) return;
      stopTimer();
      session = id === null ? null : createScope(id);
      refreshRequested = session !== null;
      paint();
      drain();
    },
    reset(next?: string | null) {
      if (disposed) return;
      stopTimer();
      const targetId = next !== undefined ? next : (session?.id ?? null);
      session = targetId === null ? null : createScope(targetId);
      refreshRequested = session !== null;
      paint();
      drain();
    },
    setVisible(next: boolean) {
      if (disposed || visible === next) return;
      visible = next;
      if (!visible) {
        stopTimer();
        refreshRequested = false;
        if (session) {
          session.manualRefresh = false;
          session.retryEarlier = false;
        }
      } else {
        refreshRequested = session !== null && session.latest !== 'too-large';
        paint();
        drain();
      }
    },
    refresh() {
      if (disposed || !visible || !session || session.manualRefresh) return;
      if (session.snapshot === null && session.latest === 'fresh') return;
      stopTimer();
      session.manualRefresh = true;
      session.retryEarlier = session.earlier === 'failed' || session.earlier === 'too-large';
      refreshRequested = true;
      paint();
      drain();
    },
    poke() {
      if (disposed || !visible || !session || session.latest === 'too-large' || session.manualRefresh) return;
      if (session.snapshot === null && session.latest === 'fresh') return;
      stopTimer();
      refreshRequested = true;
      drain();
    },
    setMaxAutoEarlierPages(next: number) {
      if (disposed || !Number.isFinite(next)) return;
      const clamped = Math.max(0, Math.floor(next));
      if (clamped === pageCap) return;
      pageCap = clamped;
      if (!session || !session.snapshot || session.snapshot.nextCursor === null) return;
      if (session.earlier === 'capped' && session.autoEarlierPages < pageCap) {
        session.earlier = 'idle';
      } else if (session.earlier === 'idle' && session.autoEarlierPages >= pageCap) {
        session.earlier = 'capped';
      }
      if (visible) paint();
      drain();
    },
    dispose() {
      disposed = true;
      session = null;
      refreshRequested = false;
      stopTimer();
    },
  };
}
