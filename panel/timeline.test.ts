import { describe, expect, test } from 'bun:test';
import type { GuestWorkflowRun, GuestWorkflowRunsSnapshot } from '@openchamber/sdk';
import type { TimelineRow, TimelineSnapshot } from '../contract.ts';
import {
  STATUS_SUMMARY_MAX,
  WORKFLOW_STATE_BADGES,
  agentInstanceNumbers,
  createTimeline,
  createWorkflowController,
  formatStatusSummary,
  formatWorkflowMeta,
  isTimelineBusy,
  parseTimelineSettings,
  readSnapshot,
  readTimelineResponse,
  rowKey,
  shouldRefreshForLifecycle,
  statusControlsForView,
  visibleWorkflowRuns,
  type TimelineView,
} from './timeline.ts';

const row = (id: string, status: TimelineRow['status'] = 'completed'): TimelineRow => ({
  messageId: `msg_${id}`, callId: `call_${id}`, agent: id, description: null,
  startedAt: null, childSessionId: null, status,
});

function stand(maxAutoEarlierPages?: number) {
  const views: TimelineView[] = [];
  const requests: Array<{
    session: string;
    cursor: string | null;
    resolve: (value: TimelineSnapshot) => void;
    reject: (error: unknown) => void;
  }> = [];
  const timers = new Set<() => void>();
  const timeline = createTimeline(
    (session, cursor) => new Promise((resolve, reject) => requests.push({ session, cursor, resolve, reject })),
    (view) => views.push(view),
    (refresh) => {
      timers.add(refresh);
      return () => timers.delete(refresh);
    },
    maxAutoEarlierPages,
  );
  return {
    timeline,
    timers,
    lastView: () => views.at(-1),
    calls: () => requests.map(({ session, cursor }) => [session, cursor]),
    advance() {
      expect(timers.size).toBe(1);
      timers.values().next().value?.();
    },
    async respond(rows: TimelineRow[], nextCursor: string | null = null, messageIds = rows.map((row) => row.messageId)) {
      requests.at(-1)!.resolve({ rows, nextCursor, messageIds });
      await Promise.resolve();
    },
    async fail(status = 503) {
      try {
        readTimelineResponse({ status, body: '{"error":"service error"}' });
      } catch (error) {
        requests.at(-1)!.reject(error);
      }
      await Promise.resolve();
    },
  };
}

describe('timeline service answers', () => {
  test('copies only row metadata and preserves an unavailable timestamp', () => {
    const original = row('builder');
    const result = readSnapshot(JSON.stringify({ rows: [{ ...original, privateField: 'ignored' }], nextCursor: null, messageIds: [original.messageId] }));
    expect(result).toEqual({ rows: [original], nextCursor: null, messageIds: [original.messageId] });
  });

  test('keeps unrecognized outcomes and unusable timestamps unknown', () => {
    const result = readSnapshot(JSON.stringify({ rows: [{ ...row('builder'), status: 'pending', startedAt: 1e22 }], nextCursor: null, messageIds: ['msg_builder'] }));
    expect(result.rows[0]).toMatchObject({ status: 'unknown', startedAt: null });
  });

  test('rejects malformed answers separately from a successful empty page', () => {
    expect(() => readSnapshot('{"error":"unavailable"}')).toThrow();
    expect(() => readSnapshot('{"rows":[{}],"nextCursor":null}')).toThrow();
    expect(readSnapshot('{"rows":[],"nextCursor":null,"messageIds":[]}')).toEqual({ rows: [], nextCursor: null, messageIds: [] });
  });
});

describe('timeline frame lifecycle', () => {
  test('reads once at a time, pauses with the document and stops after disposal', async () => {
    const s = stand();
    s.timeline.setSession('current');
    expect(s.calls()).toEqual([]);
    s.timeline.setVisible(true);
    expect(s.calls()).toEqual([['current', null]]);
    expect(s.timers.size).toBe(0);
    await s.respond([row('a')]);
    s.advance();
    expect(s.calls()).toHaveLength(2);
    expect(s.timers.size).toBe(0);
    s.timeline.setVisible(false);
    s.timeline.setVisible(true);
    expect(s.calls()).toHaveLength(2);
    await s.respond([row('a')]);
    expect(s.calls()).toHaveLength(3);
    s.timeline.setVisible(false);
    await s.respond([row('a')]);
    expect(s.timers.size).toBe(0);
    s.timeline.setVisible(true);
    expect(s.calls()).toHaveLength(4);
    s.timeline.dispose();
    await s.respond([row('a')]);
    expect(s.timers.size).toBe(0);
  });

  test('clears rows on a switch and discards a late answer after a round trip', async () => {
    const s = stand();
    s.timeline.setVisible(true);
    expect(s.lastView()).toEqual({ kind: 'no-session' });
    s.timeline.setSession('a');
    await s.respond([row('initial')]);
    s.advance();
    s.timeline.setSession('b');
    s.timeline.setSession('a');
    expect(s.lastView()).toEqual({ kind: 'loading' });
    expect(s.calls()).toEqual([['a', null], ['a', null]]);
    await s.respond([row('obsolete')]);
    expect(s.calls()).toEqual([['a', null], ['a', null], ['a', null]]);
    expect(s.lastView()).toEqual({ kind: 'loading' });
    await s.respond([row('current')]);
    expect(s.lastView()).toMatchObject({ kind: 'ready', rows: [row('current')] });
  });

  test('keeps same-session results on failure, then accepts a fresh empty timeline', async () => {
    const s = stand();
    s.timeline.setVisible(true);
    s.timeline.setSession('current');
    await s.fail();
    expect(s.lastView()).toEqual({ kind: 'unavailable', refreshing: false });
    s.advance();
    await s.respond([row('loaded')]);
    s.advance();
    await s.fail();
    expect(s.lastView()).toEqual({ kind: 'ready', rows: [row('loaded')], latest: 'failed', earlier: null, refreshing: false });
    s.advance();
    await s.respond([]);
    expect(s.lastView()).toEqual({ kind: 'ready', rows: [], latest: 'fresh', earlier: null, refreshing: false });
  });

  test('an oversized head pauses polling until Refresh or a session switch', async () => {
    const s = stand();
    s.timeline.setVisible(true);
    s.timeline.setSession('current');
    await s.fail(413);
    expect(s.lastView()).toEqual({ kind: 'too-large', refreshing: false });
    expect(s.timers.size).toBe(0);
    s.timeline.setVisible(false);
    s.timeline.setVisible(true);
    expect(s.calls()).toEqual([['current', null]]);

    s.timeline.refresh();
    s.timeline.refresh();
    expect(s.lastView()).toEqual({ kind: 'too-large', refreshing: true });
    expect(s.calls()).toEqual([['current', null], ['current', null]]);
    await s.respond([row('loaded')], 'recent');
    expect(s.calls().at(-1)).toEqual(['current', 'recent']);
    expect(s.lastView()).toEqual({ kind: 'ready', rows: [row('loaded')], latest: 'fresh', earlier: 'loading', refreshing: false });
    await s.respond([row('older')]);
    s.advance();
    await s.fail(413);
    expect(s.lastView()).toEqual({ kind: 'ready', rows: [row('loaded'), row('older')], latest: 'too-large', earlier: null, refreshing: false });
    expect(s.timers.size).toBe(0);

    s.timeline.setSession('next');
    expect(s.calls().at(-1)).toEqual(['next', null]);
    await s.fail();
    expect(s.lastView()).toEqual({ kind: 'unavailable', refreshing: false });
    expect(s.timers.size).toBe(1);
  });

  test('auto-loads earlier pages and prioritizes a due 5s head refresh between slow earlier pages', async () => {
    const s = stand();
    s.timeline.setVisible(true);
    s.timeline.setSession('current');
    await s.respond([row('newest', 'running')], 'before-newest');
    expect(s.timers.size).toBe(1);
    expect(s.calls()).toEqual([['current', null], ['current', 'before-newest']]);
    expect(s.lastView()).toEqual({
      kind: 'ready', rows: [row('newest', 'running')], latest: 'fresh', earlier: 'loading', refreshing: false,
    });

    // While an earlier page is in flight, the 5s timer fires; the head refresh runs next before continuing paging.
    s.advance();
    expect(s.timers.size).toBe(0);
    await s.respond([row('older')], 'before-older');
    expect(s.calls().at(-1)).toEqual(['current', null]);
    expect(s.timers.size).toBe(0);
    await s.respond([row('extra'), row('newest')], 'before-extra');
    expect(s.timers.size).toBe(1);
    expect(s.calls().at(-1)).toEqual(['current', 'before-older']);
    await s.respond([row('oldest')]);
    expect(s.lastView()).toEqual({
      kind: 'ready', rows: [row('extra'), row('newest'), row('older'), row('oldest')], latest: 'fresh', earlier: null, refreshing: false,
    });
    expect(s.timers.size).toBe(1);
  });

  test('caps auto-loaded earlier pages and keeps the cap across overlapping polls and manual Refresh', async () => {
    const s = stand(2);
    s.timeline.setVisible(true);
    s.timeline.setSession('current');
    await s.respond([row('p0')], 'c1');
    await s.respond([row('p1')], 'c2');
    await s.respond([row('p2')], 'c3');
    expect(s.calls()).toEqual([['current', null], ['current', 'c1'], ['current', 'c2']]);
    expect(s.lastView()).toEqual({
      kind: 'ready', rows: [row('p0'), row('p1'), row('p2')], latest: 'fresh', earlier: 'capped', refreshing: false,
    });
    expect(s.timers.size).toBe(1);

    s.advance();
    await s.respond([row('p0')], 'c1');
    expect(s.calls()).toHaveLength(4);
    expect(s.lastView()).toMatchObject({ earlier: 'capped', refreshing: false });
    expect(s.timers.size).toBe(1);

    s.timeline.refresh();
    expect(s.lastView()).toMatchObject({ earlier: 'capped', refreshing: true });
    await s.respond([row('p0_new'), row('p0')], 'c1_new');
    expect(s.calls()).toHaveLength(5);
    expect(s.lastView()).toEqual({
      kind: 'ready', rows: [row('p0_new'), row('p0'), row('p1'), row('p2')], latest: 'fresh', earlier: 'capped', refreshing: false,
    });
    expect(s.timers.size).toBe(1);
  });

  test('pauses auto-load when hidden and resumes remaining pages on reopen', async () => {
    const s = stand(3);
    s.timeline.setVisible(true);
    s.timeline.setSession('current');
    await s.respond([row('p0')], 'c1');
    expect(s.calls()).toEqual([['current', null], ['current', 'c1']]);
    s.timeline.setVisible(false);
    await s.respond([row('p1')], 'c2');
    expect(s.calls()).toEqual([['current', null], ['current', 'c1']]);
    expect(s.timers.size).toBe(0);

    s.timeline.setVisible(true);
    expect(s.calls()).toEqual([['current', null], ['current', 'c1'], ['current', null]]);
    expect(s.lastView()).toMatchObject({ rows: [row('p0'), row('p1')], earlier: 'loading' });
    await s.respond([row('p0')], 'c1');
    expect(s.calls().at(-1)).toEqual(['current', 'c2']);
    await s.respond([row('p2')]);
    expect(s.lastView()).toEqual({
      kind: 'ready', rows: [row('p0'), row('p1'), row('p2')], latest: 'fresh', earlier: null, refreshing: false,
    });
  });

  test('an oversized earlier page keeps the loaded rows, leaves head polling on, and retries on Refresh', async () => {
    const s = stand();
    s.timeline.setVisible(true);
    s.timeline.setSession('current');
    await s.respond([row('recent')], 'recent');
    await s.respond([row('earlier')], 'earlier');
    await s.fail(413);
    expect(s.lastView()).toEqual({ kind: 'ready', rows: [row('recent'), row('earlier')], latest: 'fresh', earlier: 'too-large', refreshing: false });

    s.advance();
    await s.respond([row('recent')], 'recent');
    expect(s.calls().at(-1)).toEqual(['current', null]);
    expect(s.lastView()).toMatchObject({ earlier: 'too-large', refreshing: false });

    s.timeline.refresh();
    expect(s.calls().at(-1)).toEqual(['current', null]);
    expect(s.lastView()).toMatchObject({ earlier: 'too-large', refreshing: true });
    await s.respond([row('recent')], 'recent');
    expect(s.lastView()).toMatchObject({ earlier: 'loading', refreshing: false });
    expect(s.calls().at(-1)).toEqual(['current', 'earlier']);
    await s.respond([row('oldest')]);
    expect(s.lastView()).toEqual({
      kind: 'ready', rows: [row('recent'), row('earlier'), row('oldest')], latest: 'fresh', earlier: null, refreshing: false,
    });
  });

  test('Refresh retries a retained failed earlier cursor even if head returns 413, and preserves earlier failure on head 502', async () => {
    const s = stand();
    s.timeline.setVisible(true);
    s.timeline.setSession('current');
    await s.respond([row('recent')], 'A');
    await s.fail(502);
    expect(s.lastView()).toEqual({ kind: 'ready', rows: [row('recent')], latest: 'fresh', earlier: 'failed', refreshing: false });

    // Silent head poll gets 413; manual Refresh also gets 413, yet still retries retained cursor A.
    s.advance();
    await s.fail(413);
    expect(s.lastView()).toEqual({ kind: 'ready', rows: [row('recent')], latest: 'too-large', earlier: 'failed', refreshing: false });
    expect(s.timers.size).toBe(0);

    s.timeline.refresh();
    expect(s.calls().at(-1)).toEqual(['current', null]);
    await s.fail(413);
    expect(s.calls().at(-1)).toEqual(['current', 'A']);
    expect(s.lastView()).toEqual({ kind: 'ready', rows: [row('recent')], latest: 'too-large', earlier: 'loading', refreshing: false });
    await s.respond([row('older')], null);
    expect(s.lastView()).toEqual({ kind: 'ready', rows: [row('recent'), row('older')], latest: 'too-large', earlier: null, refreshing: false });
    expect(s.timers.size).toBe(0);

    // On a session where head fails 502 during Refresh, the earlier failure is preserved (not hidden) and A is not spammed.
    s.timeline.setSession('second');
    await s.respond([row('r2')], 'B');
    await s.fail(502);
    s.timeline.refresh();
    await s.fail(502);
    expect(s.calls().at(-1)).toEqual(['second', null]);
    expect(s.lastView()).toEqual({ kind: 'ready', rows: [row('r2')], latest: 'failed', earlier: 'failed', refreshing: false });
  });

  test('auto-loads past an empty recent page and keeps rows after a paging failure without poll spam', async () => {
    const s = stand();
    s.timeline.setVisible(true);
    s.timeline.setSession('current');
    await s.respond([], 'first');
    expect(s.calls().at(-1)).toEqual(['current', 'first']);
    await s.fail();
    expect(s.lastView()).toEqual({ kind: 'ready', rows: [], latest: 'fresh', earlier: 'failed', refreshing: false });

    // A silent poll with the same first cursor must not spam-retry the broken first earlier page.
    s.advance();
    await s.respond([], 'first');
    expect(s.calls()).toEqual([['current', null], ['current', 'first'], ['current', null]]);
    expect(s.lastView()).toEqual({ kind: 'ready', rows: [], latest: 'fresh', earlier: 'failed', refreshing: false });

    // Manual Refresh reloads head and retries the failed earlier cursor.
    s.timeline.refresh();
    await s.respond([], 'first');
    expect(s.calls().at(-1)).toEqual(['current', 'first']);
    await s.respond([row('older')], 'second');
    expect(s.calls().at(-1)).toEqual(['current', 'second']);
    await s.fail();
    expect(s.lastView()).toEqual({ kind: 'ready', rows: [row('older')], latest: 'fresh', earlier: 'failed', refreshing: false });

    s.advance();
    await s.respond([], 'first');
    expect(s.calls().at(-1)).toEqual(['current', null]);
    expect(s.lastView()).toEqual({ kind: 'ready', rows: [row('older')], latest: 'fresh', earlier: 'failed', refreshing: false });

    s.timeline.refresh();
    await s.respond([], 'first');
    expect(s.calls().at(-1)).toEqual(['current', 'second']);
    await s.respond([], 'second');
    expect(s.lastView()).toEqual({ kind: 'ready', rows: [row('older')], latest: 'fresh', earlier: 'failed', refreshing: false });
  });

  test('detects multi-page cursor cycles as a paging failure instead of reporting capped', async () => {
    const s = stand(4);
    s.timeline.setVisible(true);
    s.timeline.setSession('current');
    await s.respond([row('p0')], 'A');
    await s.respond([row('p1')], 'B');
    await s.respond([row('p2')], 'A');
    expect(s.calls()).toEqual([['current', null], ['current', 'A'], ['current', 'B']]);
    expect(s.lastView()).toEqual({
      kind: 'ready', rows: [row('p0'), row('p1')], latest: 'fresh', earlier: 'failed', refreshing: false,
    });

    // Manual Refresh retries B and succeeds once the cursor stops cycling.
    s.timeline.refresh();
    await s.respond([row('p0')], 'A');
    expect(s.calls().at(-1)).toEqual(['current', 'B']);
    await s.respond([row('p2')], null);
    expect(s.lastView()).toEqual({
      kind: 'ready', rows: [row('p0'), row('p1'), row('p2')], latest: 'fresh', earlier: null, refreshing: false,
    });
  });

  test('silent head 413 does not swallow a manual Refresh queued while that poll was in flight', async () => {
    const s = stand();
    s.timeline.setVisible(true);
    s.timeline.setSession('current');
    await s.respond([row('a')]);

    // Silent poll starts, user clicks Refresh, then silent poll returns 413.
    s.advance();
    expect(s.calls()).toHaveLength(2);
    s.timeline.refresh();
    expect(s.lastView()).toMatchObject({ refreshing: true });
    await s.fail(413);
    expect(s.calls()).toHaveLength(3);
    expect(s.lastView()).toEqual({ kind: 'ready', rows: [row('a')], latest: 'too-large', earlier: null, refreshing: true });
    await s.respond([row('b')]);
    expect(s.lastView()).toEqual({ kind: 'ready', rows: [row('b')], latest: 'fresh', earlier: null, refreshing: false });
    expect(s.timers.size).toBe(1);

    // If the queued manual Refresh itself returns 413, it settles cleanly with polling paused.
    s.advance();
    s.timeline.refresh();
    await s.fail(413);
    expect(s.calls()).toHaveLength(5);
    await s.fail(413);
    expect(s.calls()).toHaveLength(5);
    expect(s.lastView()).toEqual({ kind: 'ready', rows: [row('b')], latest: 'too-large', earlier: null, refreshing: false });
    expect(s.timers.size).toBe(0);
  });

  test('manual Refresh retries unavailable immediately and serializes with an in-flight silent poll', async () => {
    const s = stand();
    s.timeline.setVisible(true);
    s.timeline.setSession('current');
    await s.fail();
    expect(s.lastView()).toEqual({ kind: 'unavailable', refreshing: false });
    expect(s.timers.size).toBe(1);

    s.timeline.refresh();
    expect(s.timers.size).toBe(0);
    expect(s.lastView()).toEqual({ kind: 'unavailable', refreshing: true });
    expect(s.calls()).toEqual([['current', null], ['current', null]]);
    await s.respond([row('a')]);
    expect(s.lastView()).toEqual({ kind: 'ready', rows: [row('a')], latest: 'fresh', earlier: null, refreshing: false });

    // Start a silent 5s poll, then click Refresh before it returns.
    s.advance();
    expect(s.calls()).toHaveLength(3);
    expect(s.lastView()).toMatchObject({ refreshing: false });
    s.timeline.refresh();
    s.timeline.refresh();
    expect(s.calls()).toHaveLength(3);
    expect(s.lastView()).toMatchObject({ refreshing: true });
    await s.respond([row('stale')]);
    expect(s.calls()).toHaveLength(4);
    expect(s.lastView()).toMatchObject({ rows: [row('stale')], refreshing: true });
    await s.respond([row('fresh')]);
    expect(s.lastView()).toEqual({ kind: 'ready', rows: [row('fresh')], latest: 'fresh', earlier: null, refreshing: false });
  });

  test('a fresh page replaces rows in the same recent window while keeping the older window', async () => {
    const s = stand(1);
    s.timeline.setVisible(true);
    s.timeline.setSession('current');
    await s.respond([row('removed')], 'recent');
    await s.respond([row('earlier')], 'earlier');
    expect(s.lastView()).toEqual({
      kind: 'ready', rows: [row('removed'), row('earlier')], latest: 'fresh', earlier: 'capped', refreshing: false,
    });
    s.advance();
    await s.respond([], 'recent');
    expect(s.lastView()).toEqual({ kind: 'ready', rows: [row('earlier')], latest: 'fresh', earlier: 'capped', refreshing: false });
  });

  test('active rows become unknown when they fall beyond the refreshed window', async () => {
    const s = stand(1);
    const boundary = row('boundary', 'running');
    const running = { ...row('running', 'running'), startedAt: 1_700_000_000_123 };
    const launching = { ...row('launching', 'launching'), startedAt: 1_700_000_000_001 };
    const finished = [row('completed'), row('failed', 'failed'), row('cancelled', 'cancelled')];
    const older = row('older', 'unknown');
    s.timeline.setVisible(true);
    s.timeline.setSession('current');
    await s.respond([boundary, running, launching, ...finished], 'recent');
    await s.respond([older], 'earlier');

    const newest = row('newest', 'running');
    const settledBoundary = { ...boundary, status: 'failed' } as const;
    s.advance();
    await s.respond([newest, settledBoundary], 'before-boundary');
    expect(s.lastView()).toEqual({
      kind: 'ready', latest: 'fresh', earlier: 'capped', refreshing: false,
      rows: [newest, settledBoundary, { ...running, status: 'unknown' }, { ...launching, status: 'unknown' }, ...finished, older],
    });

    const settledRunning = { ...running, status: 'completed' } as const;
    s.advance();
    await s.respond([newest, settledBoundary, settledRunning], 'before-running');
    expect(s.lastView()).toEqual({
      kind: 'ready', latest: 'fresh', earlier: 'capped', refreshing: false,
      rows: [newest, settledBoundary, settledRunning, { ...launching, status: 'unknown' }, ...finished, older],
    });
  });

  test('resets auto-load cap after a disjoint refresh and walks the new intervening history', async () => {
    const s = stand(1);
    s.timeline.setVisible(true);
    s.timeline.setSession('current');
    await s.respond([], 'old-head', ['msg_old_boundary']);
    await s.respond([row('oldest')], 'old-tail');
    expect(s.lastView()).toMatchObject({ rows: [row('oldest')], earlier: 'capped' });

    s.advance();
    await s.respond([row('latest')], 'fresh-head', ['msg_latest', 'msg_new_boundary']);
    expect(s.calls().at(-1)).toEqual(['current', 'fresh-head']);
    expect(s.lastView()).toEqual({
      kind: 'ready', rows: [row('latest')], latest: 'fresh', earlier: 'loading', refreshing: false,
    });
    await s.respond([row('between')], 'bridged');
    expect(s.lastView()).toEqual({
      kind: 'ready', rows: [row('latest'), row('between')], latest: 'fresh', earlier: 'capped', refreshing: false,
    });
  });

  test('derives header Refresh status controls and busy state without flickering on settled views', () => {
    expect(statusControlsForView({ kind: 'no-session' })).toEqual([]);
    expect(isTimelineBusy({ kind: 'no-session' })).toBe(false);
    expect(statusControlsForView({ kind: 'loading' })).toEqual([
      { kind: 'button', id: 'refresh', label: 'Refresh', disabled: true },
    ]);
    expect(statusControlsForView({ kind: 'unavailable', refreshing: false })).toEqual([
      { kind: 'button', id: 'refresh', label: 'Refresh', disabled: false },
    ]);
    expect(statusControlsForView({ kind: 'unavailable', refreshing: true })).toEqual([
      { kind: 'button', id: 'refresh', label: 'Refresh', disabled: true },
    ]);
    expect(statusControlsForView({ kind: 'too-large', refreshing: false })).toEqual([
      { kind: 'button', id: 'refresh', label: 'Refresh', disabled: false },
    ]);
    expect(statusControlsForView({ kind: 'too-large', refreshing: true })).toEqual([
      { kind: 'button', id: 'refresh', label: 'Refresh', disabled: true },
    ]);
    expect(statusControlsForView({ kind: 'ready', rows: [], latest: 'fresh', earlier: 'loading', refreshing: false })).toEqual([
      { kind: 'button', id: 'refresh', label: 'Refresh', disabled: true },
    ]);
    for (const earlier of [null, 'capped', 'failed', 'too-large'] as const) {
      expect(statusControlsForView({ kind: 'ready', rows: [row('a')], latest: 'fresh', earlier, refreshing: false })).toEqual([
        { kind: 'button', id: 'refresh', label: 'Refresh', disabled: false },
      ]);
      expect(statusControlsForView({ kind: 'ready', rows: [row('a')], latest: 'fresh', earlier, refreshing: true })).toEqual([
        { kind: 'button', id: 'refresh', label: 'Refresh', disabled: true },
      ]);
    }
  });
});

describe('agent instance numbering', () => {
  const call = (messageId: string, callId: string, agent: string | null, childSessionId: string | null): TimelineRow => ({
    messageId, callId, agent, description: null, startedAt: null, childSessionId, status: 'completed',
  });

  test('omits numbers for single invocations and unlinked calls', () => {
    const rows = [
      call('msg_3', 'call_3', 'reviewer', null),
      call('msg_2', 'call_2', 'reviewer', 'ses_rev1'),
      call('msg_1', 'call_1', 'explorer', 'ses_exp1'),
    ];
    expect([...agentInstanceNumbers(rows).entries()]).toEqual([]);
  });

  test('assigns the same (1) to reused child sessions and distinct chronological numbers across sessions', () => {
    const r3 = call('msg_4', 'call_4', 'reviewer', 'ses_rev1');
    const r2 = call('msg_3', 'call_3', 'reviewer', 'ses_rev2');
    const r1 = call('msg_2', 'call_2', 'reviewer', 'ses_rev1');
    const solo = call('msg_1', 'call_1', 'explorer', 'ses_exp1');
    const numbers = agentInstanceNumbers([r3, r2, r1, solo]);
    expect(numbers.get(rowKey(r1))).toBe(1);
    expect(numbers.get(rowKey(r2))).toBe(2);
    expect(numbers.get(rowKey(r3))).toBe(1);
    expect(numbers.has(rowKey(solo))).toBe(false);
  });

  test('numbers reused single-session calls as (1) and preserves forward order inside one message', () => {
    const revNewest = call('msg_3', 'call_5', 'reviewer', 'ses_rev1');
    const revOlder = call('msg_2', 'call_4', 'reviewer', 'ses_rev1');
    const expFollowUp = call('msg_2', 'call_3', 'explorer', 'ses_exp1');
    const expFirst = call('msg_1', 'call_1', 'explorer', 'ses_exp1');
    const expSecond = call('msg_1', 'call_2', 'explorer', 'ses_exp2');
    const numbers = agentInstanceNumbers([revNewest, revOlder, expFollowUp, expFirst, expSecond]);
    expect(numbers.get(rowKey(revOlder))).toBe(1);
    expect(numbers.get(rowKey(revNewest))).toBe(1);
    expect(numbers.get(rowKey(expFirst))).toBe(1);
    expect(numbers.get(rowKey(expSecond))).toBe(2);
    expect(numbers.get(rowKey(expFollowUp))).toBe(1);
  });

  test('groups unnamed calls under Unknown agent when reused and ignores unlinked siblings', () => {
    const unlinked = call('msg_3', 'call_3', null, null);
    const newer = call('msg_2', 'call_2', null, 'ses_u1');
    const older = call('msg_1', 'call_1', null, 'ses_u1');
    const numbers = agentInstanceNumbers([unlinked, newer, older]);
    expect(numbers.has(rowKey(unlinked))).toBe(false);
    expect(numbers.get(rowKey(newer))).toBe(1);
    expect(numbers.get(rowKey(older))).toBe(1);
  });

  test('keeps numbering deterministic across interleaved messageIds and per displayed agent name', () => {
    const m2First = call('msg_2', 'call_a', 'reviewer', 'ses_r2');
    const m1First = call('msg_1', 'call_b', 'reviewer', 'ses_r1');
    const m2Second = call('msg_2', 'call_c', 'reviewer', 'ses_r1');
    const numbers = agentInstanceNumbers([m2First, m1First, m2Second]);
    expect(numbers.get(rowKey(m1First))).toBe(1);
    expect(numbers.get(rowKey(m2First))).toBe(2);
    expect(numbers.get(rowKey(m2Second))).toBe(1);
  });
});

describe('lifecycle-driven refresh and workflow runs', () => {
  const workflowRun = (overrides: Partial<GuestWorkflowRun> = {}): GuestWorkflowRun => ({
    id: 'run_1',
    sessionId: 'ses_parent',
    name: 'audit-routes',
    description: 'Audit API routes',
    state: 'running',
    attempt: 1,
    createdAt: 1_700_000_000_000,
    startedAt: 1_700_000_001_000,
    endedAt: null,
    currentPhase: 'Audit',
    phases: ['Find', 'Audit'],
    agents: [
      { index: 0, phase: 'Find', state: 'completed', sessionId: 'ses_w1', startedAt: 1_700_000_001_000, endedAt: 1_700_000_002_000 },
      { index: 1, phase: 'Audit', state: 'running', sessionId: 'ses_w2', startedAt: 1_700_000_002_000, endedAt: null },
      { index: 2, phase: 'Audit', state: 'queued', sessionId: null, startedAt: null, endedAt: null },
    ],
    agentsTotal: 3,
    ...overrides,
  });

  test('matches lifecycle events for the active session or any linked child session only', () => {
    const rows: TimelineRow[] = [
      { ...row('reviewer'), childSessionId: 'ses_child1' },
      { ...row('explorer'), childSessionId: null },
    ];
    expect(shouldRefreshForLifecycle(null, rows, { sessionId: 'ses_parent', phase: 'started' })).toBe(false);
    expect(shouldRefreshForLifecycle('ses_parent', rows, { sessionId: 'ses_parent', phase: 'started' })).toBe(true);
    expect(shouldRefreshForLifecycle('ses_parent', rows, { sessionId: 'ses_child1', phase: 'completed' })).toBe(true);
    expect(shouldRefreshForLifecycle('ses_parent', rows, { sessionId: 'ses_other', phase: 'completed' })).toBe(false);
  });

  test('poke triggers an immediate silent head refresh without marking Refresh busy or overriding 413 pause', async () => {
    const s = stand();
    s.timeline.setVisible(true);
    s.timeline.setSession('current');
    // Ignored while initial load is in flight.
    s.timeline.poke();
    expect(s.calls()).toEqual([['current', null]]);
    await s.respond([row('a', 'running')]);
    expect(s.timers.size).toBe(1);

    // Silent lifecycle poke fires immediately and keeps refreshing=false.
    s.timeline.poke();
    expect(s.timers.size).toBe(0);
    expect(s.calls()).toEqual([['current', null], ['current', null]]);
    expect(s.lastView()).toMatchObject({ kind: 'ready', refreshing: false });
    await s.respond([row('a', 'completed')]);
    expect(s.lastView()).toMatchObject({ kind: 'ready', rows: [row('a', 'completed')], refreshing: false });

    // Coalesces while a read is already running.
    s.advance();
    expect(s.calls()).toHaveLength(3);
    s.timeline.poke();
    s.timeline.poke();
    expect(s.calls()).toHaveLength(3);
    await s.respond([row('a', 'completed')]);
    expect(s.calls()).toHaveLength(4);
    await s.fail(413);

    // Respects 413 pause and hidden state.
    s.timeline.poke();
    expect(s.calls()).toHaveLength(4);

    // Ignores poke while a manual Refresh is in flight so a 413 response pauses cleanly instead of retrying.
    s.timeline.refresh();
    expect(s.calls()).toHaveLength(5);
    expect(s.lastView()).toMatchObject({ kind: 'ready', latest: 'too-large', refreshing: true });
    s.timeline.poke();
    await s.fail(413);
    expect(s.calls()).toHaveLength(5);
    expect(s.lastView()).toEqual({ kind: 'ready', rows: [row('a', 'completed')], latest: 'too-large', earlier: null, refreshing: false });
    expect(s.timers.size).toBe(0);

    s.timeline.setSession('next');
    await s.respond([row('b')]);
    s.timeline.setVisible(false);
    s.timeline.poke();
    expect(s.calls()).toHaveLength(6);
  });

  test('projects and sorts workflow runs newest first while hiding unavailable snapshots', () => {
    const older = workflowRun({ id: 'run_old', createdAt: 100, startedAt: 110 });
    const newer = workflowRun({ id: 'run_new', createdAt: 200, startedAt: null });
    const snapshot: GuestWorkflowRunsSnapshot = {
      kind: 'workflow-runs',
      sessionId: 'ses_parent',
      state: 'ready',
      runs: [older, newer],
      runsTotal: 2,
      complete: true,
    };
    expect(visibleWorkflowRuns(snapshot).map((r) => r.id)).toEqual(['run_new', 'run_old']);
    expect(visibleWorkflowRuns({ ...snapshot, state: 'unavailable' })).toEqual([]);
    expect(visibleWorkflowRuns(null)).toEqual([]);
    expect(WORKFLOW_STATE_BADGES['awaiting-approval']).toEqual({ label: 'Approval', tone: 'warning' });
    expect(WORKFLOW_STATE_BADGES.failed).toEqual({ label: 'Failed', tone: 'error' });
  });

  test('formats workflow phase and agent progress for complete, truncated, and empty agent lists', () => {
    expect(formatWorkflowMeta(workflowRun())).toBe('Audit · 1/3 done · 1 running');
    expect(formatWorkflowMeta(workflowRun({
      currentPhase: 'Verify',
      agents: [
        { index: 0, phase: 'Verify', state: 'completed', sessionId: null, startedAt: null, endedAt: null },
        { index: 1, phase: 'Verify', state: 'failed', sessionId: null, startedAt: null, endedAt: null },
      ],
      agentsTotal: 2,
    }))).toBe('Verify · 1/2 done · 1 failed');
    expect(formatWorkflowMeta(workflowRun({ currentPhase: 'Audit', agents: [], agentsTotal: 120 }))).toBe('Audit · 120 agents');
    expect(formatWorkflowMeta(workflowRun({ currentPhase: null, agents: [], agentsTotal: 0, attempt: 2 }))).toBe('Attempt 2');
    expect(formatWorkflowMeta(workflowRun({ currentPhase: null, agents: [], agentsTotal: 0, attempt: 1 }))).toBe('');
  });

  test('workflow controller keeps subscription across nonterminal unavailable snapshots and cleans up on switch, hide, and late resolve', async () => {
    type PendingSub = {
      sessionId: string;
      listener: (snapshot: GuestWorkflowRunsSnapshot) => void;
      resolve: (unsub: () => void) => void;
      reject: (error: unknown) => void;
      unsubscribed: number;
    };
    const subs: PendingSub[] = [];
    const published: string[][] = [];
    const controller = createWorkflowController(
      (sessionId, listener) => new Promise((resolve, reject) => {
        subs.push({ sessionId, listener, resolve, reject, unsubscribed: 0 });
      }),
      (runs) => published.push(runs.map((r) => r.id)),
      (error) => error === 'UNSUPPORTED',
    );
    const snap = (sessionId: string, state: GuestWorkflowRunsSnapshot['state'], runs: GuestWorkflowRun[]): GuestWorkflowRunsSnapshot => ({
      kind: 'workflow-runs', sessionId, state, runs, runsTotal: runs.length, complete: true,
    });

    controller.setSession('ses_a');
    expect(subs).toHaveLength(0);
    controller.setVisible(true);
    expect(subs).toHaveLength(1);
    const subA = subs[0]!;
    subA.resolve(() => { subA.unsubscribed += 1; });
    await Promise.resolve();

    // Nonterminal unavailable clears displayed runs without dropping or leaking the subscription, then recovers cleanly.
    subA.listener(snap('ses_a', 'ready', [workflowRun({ id: 'run_1' })]));
    expect(published.at(-1)).toEqual(['run_1']);
    subA.listener(snap('ses_a', 'unavailable', []));
    expect(published.at(-1)).toEqual([]);
    expect(subA.unsubscribed).toBe(0);
    expect(subs).toHaveLength(1);
    subA.listener(snap('ses_a', 'ready', [workflowRun({ id: 'run_2' })]));
    expect(published.at(-1)).toEqual(['run_2']);

    // Switching sessions unsubscribes subA and ignores any late snapshot from subA.
    controller.setSession('ses_b');
    expect(subA.unsubscribed).toBe(1);
    expect(published.at(-1)).toEqual([]);
    expect(subs).toHaveLength(2);
    subA.listener(snap('ses_a', 'ready', [workflowRun({ id: 'run_stale' })]));
    expect(published.at(-1)).toEqual([]);

    // Hiding while subB is still pending immediately unsubscribes when subB resolves late.
    const subB = subs[1]!;
    controller.setVisible(false);
    subB.resolve(() => { subB.unsubscribed += 1; });
    await Promise.resolve();
    expect(subB.unsubscribed).toBe(1);

    // Reopening subscribes again; UNSUPPORTED suppresses retries for ses_b until switching sessions.
    controller.setVisible(true);
    expect(subs).toHaveLength(3);
    subs[2]!.reject('UNSUPPORTED');
    await Promise.resolve();
    controller.setVisible(false);
    controller.setVisible(true);
    expect(subs).toHaveLength(3);

    // Switching to ses_c clears suppression; NOT_GRANTED retries on the next reopen.
    controller.setSession('ses_c');
    expect(subs).toHaveLength(4);
    subs[3]!.reject('NOT_GRANTED');
    await Promise.resolve();
    controller.setVisible(false);
    controller.setVisible(true);
    expect(subs).toHaveLength(5);
    const subC = subs[4]!;
    subC.resolve(() => { subC.unsubscribed += 1; });
    await Promise.resolve();
    controller.dispose();
    expect(subC.unsubscribed).toBe(1);
  });

  test('parses native timeline settings and updates auto-load depth dynamically without dropping loaded rows', async () => {
    expect(parseTimelineSettings(undefined)).toEqual({ autoLoadPages: 10, showWorkflows: true, timeZone: 'local' });
    expect(parseTimelineSettings({ 'auto-load-pages': '20', 'show-workflows': 'false', 'time-zone': 'utc' })).toEqual({
      autoLoadPages: 20, showWorkflows: false, timeZone: 'utc',
    });
    expect(parseTimelineSettings({ 'auto-load-pages': '999', 'show-workflows': 'true', 'time-zone': 'invalid' })).toEqual({
      autoLoadPages: 10, showWorkflows: true, timeZone: 'local',
    });

    const s = stand(1);
    s.timeline.setVisible(true);
    s.timeline.setSession('current');
    await s.respond([row('p0')], 'c1');
    await s.respond([row('p1')], 'c2');
    expect(s.lastView()).toMatchObject({ kind: 'ready', earlier: 'capped', rows: [row('p0'), row('p1')] });

    // Increasing page cap unlocks capped earlier history immediately.
    s.timeline.setMaxAutoEarlierPages(2);
    expect(s.calls().at(-1)).toEqual(['current', 'c2']);
    await s.respond([row('p2')], 'c3');
    expect(s.lastView()).toMatchObject({ kind: 'ready', earlier: 'capped', rows: [row('p0'), row('p1'), row('p2')] });
  });

  test('formats collapsed Work Status summaries within 60 characters and clears empty or no-session views', () => {
    expect(formatStatusSummary({ kind: 'no-session' }, [workflowRun()])).toBeNull();
    expect(formatStatusSummary({ kind: 'loading' }, [])).toBeNull();
    expect(formatStatusSummary({ kind: 'ready', rows: [], latest: 'fresh', earlier: null, refreshing: false }, [])).toBeNull();
    expect(formatStatusSummary({ kind: 'ready', rows: [row('a', 'completed')], latest: 'fresh', earlier: null, refreshing: false }, [])).toBe('1 task');
    expect(formatStatusSummary({
      kind: 'ready',
      rows: [row('a', 'running'), row('b', 'launching'), row('c', 'completed')],
      latest: 'fresh', earlier: null, refreshing: false,
    }, [])).toBe('2 running · 3 tasks');
    expect(formatStatusSummary({
      kind: 'ready',
      rows: [row('a', 'failed'), row('b', 'completed')],
      latest: 'fresh', earlier: null, refreshing: false,
    }, [workflowRun({ state: 'running' })])).toBe('1 failed · 2 tasks · 1 wf active');
    expect(formatStatusSummary({
      kind: 'ready',
      rows: [],
      latest: 'fresh', earlier: null, refreshing: false,
    }, [workflowRun({ state: 'completed' }), workflowRun({ id: 'run_2', state: 'completed' })])).toBe('2 workflows');

    const summary = formatStatusSummary({
      kind: 'ready',
      rows: [row('a', 'running')],
      latest: 'fresh', earlier: null, refreshing: false,
    }, [workflowRun({ state: 'waiting' })]);
    expect(summary).not.toBeNull();
    expect(summary!.length).toBeLessThanOrEqual(STATUS_SUMMARY_MAX);
  });

  test('directory and session scope resets clear stale state atomically and discard pending reads without publishing old summaries', async () => {
    type PendingRead = {
      sessionId: string;
      cursor: string | null;
      resolve: (value: TimelineSnapshot) => void;
      reject: (error: unknown) => void;
    };
    type PendingSub = {
      sessionId: string;
      listener: (snapshot: GuestWorkflowRunsSnapshot) => void;
      resolve: (unsub: () => void) => void;
      unsubscribed: number;
    };
    const pending: PendingRead[] = [];
    const timers = new Set<() => void>();
    const subs: PendingSub[] = [];
    let currentView: TimelineView = { kind: 'loading' };
    let currentRuns: GuestWorkflowRun[] = [];
    let suppressSummary = false;
    let publishedSummary: string | null | undefined = undefined;
    const summaryLog: Array<string | null> = [];

    const advance = () => {
      const [fn] = [...timers];
      timers.clear();
      fn?.();
    };
    const respond = async (rows: TimelineRow[]) => {
      const req = pending.shift()!;
      req.resolve({ rows, nextCursor: null, messageIds: rows.map((r) => r.messageId) });
      await Promise.resolve();
      await Promise.resolve();
    };
    const syncSummary = () => {
      if (suppressSummary) return;
      const next = formatStatusSummary(currentView, currentRuns);
      if (publishedSummary === next) return;
      publishedSummary = next;
      summaryLog.push(next);
    };

    const timeline = createTimeline(
      (sessionId, cursor) => new Promise((resolve, reject) => {
        pending.push({ sessionId, cursor, resolve, reject });
      }),
      (next) => {
        currentView = next;
        syncSummary();
      },
      (fn) => {
        timers.add(fn);
        return () => timers.delete(fn);
      },
    );
    const workflows = createWorkflowController(
      (sessionId, listener) => new Promise((resolve) => {
        subs.push({ sessionId, listener, resolve, unsubscribed: 0 });
      }),
      (runs) => {
        currentRuns = runs;
        syncSummary();
      },
      () => false,
    );

    const switchSession = (nextId: string | null) => {
      suppressSummary = true;
      publishedSummary = undefined;
      currentRuns = [];
      timeline.setSession(nextId);
      workflows.setSession(nextId);
      suppressSummary = false;
      syncSummary();
    };
    const resetDirectory = () => {
      suppressSummary = true;
      publishedSummary = undefined;
      currentRuns = [];
      timeline.reset();
      workflows.reset();
      suppressSummary = false;
      syncSummary();
    };

    timeline.setVisible(true);
    workflows.setVisible(true);
    switchSession('ses_a');
    expect(summaryLog.at(-1)).toBeNull();

    // Populate session A with 1 running task + 1 running workflow.
    const subA = subs[0]!;
    subA.resolve(() => { subA.unsubscribed += 1; });
    await Promise.resolve();
    await respond([row('task_a', 'running')]);
    subA.listener({
      kind: 'workflow-runs',
      sessionId: 'ses_a',
      state: 'ready',
      runs: [workflowRun({ id: 'run_a', sessionId: 'ses_a', state: 'running' })],
      runsTotal: 1,
      complete: true,
    });
    expect(summaryLog.at(-1)).toBe('1 running · 1 task · 1 wf active');

    // Start a pending read in dir1, then switch directory while session ID stays ses_a.
    advance();
    expect(pending).toHaveLength(1);
    const staleDirRead = pending.shift()!;
    const beforeDirSwitch = summaryLog.length;
    resetDirectory();
    // Directory reset must clear to null without ever republishing dir1's rows or workflows.
    expect(summaryLog.slice(beforeDirSwitch)).toEqual([null]);
    expect(subA.unsubscribed).toBe(1);
    // Single-flight read waits for staleDirRead to settle, then starts the dir2 read.
    expect(pending).toHaveLength(0);
    expect(subs).toHaveLength(2);
    const subDir2 = subs[1]!;
    subDir2.resolve(() => { subDir2.unsubscribed += 1; });
    await Promise.resolve();

    // Late response from dir1's pending read and old workflow subscription must be discarded.
    staleDirRead.resolve({ rows: [row('stale_dir1', 'failed')], nextCursor: null, messageIds: ['m_old'] });
    subA.listener({
      kind: 'workflow-runs',
      sessionId: 'ses_a',
      state: 'ready',
      runs: [workflowRun({ id: 'run_stale', sessionId: 'ses_a', state: 'running' })],
      runsTotal: 1,
      complete: true,
    });
    await Promise.resolve();
    await Promise.resolve();
    expect(summaryLog.slice(beforeDirSwitch)).toEqual([null]);
    expect(pending).toHaveLength(1);

    // Fresh dir2 read publishes dir2's summary cleanly.
    await respond([row('task_dir2', 'completed')]);
    expect(summaryLog.at(-1)).toBe('1 task');

    // Session switch ses_a -> ses_b while ses_a has an active workflow and pending poll must not publish ses_a workflows under ses_b.
    subDir2.listener({
      kind: 'workflow-runs',
      sessionId: 'ses_a',
      state: 'ready',
      runs: [workflowRun({ id: 'run_dir2', sessionId: 'ses_a', state: 'running' })],
      runsTotal: 1,
      complete: true,
    });
    expect(summaryLog.at(-1)).toBe('1 task · 1 wf active');
    advance();
    const staleSesARead = pending.shift()!;
    const beforeSesSwitch = summaryLog.length;
    switchSession('ses_b');
    expect(summaryLog.slice(beforeSesSwitch)).toEqual([null]);
    expect(subDir2.unsubscribed).toBe(1);

    staleSesARead.resolve({ rows: [row('late_ses_a', 'running')], nextCursor: null, messageIds: ['m_late'] });
    await Promise.resolve();
    await Promise.resolve();
    expect(summaryLog.slice(beforeSesSwitch)).toEqual([null]);
    expect(pending).toHaveLength(1);

    await respond([row('task_b', 'completed'), row('task_b2', 'completed')]);
    expect(summaryLog.at(-1)).toBe('2 tasks');

    // Combined directory + session change (SDK 2.11.1 onReady -> onDirectory -> onSession order):
    // reset(nextSessionId) must switch straight to ses_c without starting a throwaway read for ses_b!
    const readsBeforeCombined = pending.length;
    const beforeCombined = summaryLog.length;
    suppressSummary = true;
    publishedSummary = undefined;
    currentRuns = [];
    timeline.reset('ses_c');
    workflows.reset('ses_c');
    suppressSummary = false;
    syncSummary();
    expect(summaryLog.slice(beforeCombined)).toEqual([null]);
    expect(pending.length - readsBeforeCombined).toBe(1);
    expect(pending[0]!.sessionId).toBe('ses_c');
    await respond([row('task_c', 'running')]);
    expect(summaryLog.at(-1)).toBe('1 running · 1 task');

    // Combined scope + settings update (increasing capped auto-load depth AND re-enabling workflows
    // while switching from ses_c to ses_d): must never trigger an earlier-page read or workflow
    // subscription on the previous session ses_c!
    workflows.setSession(null);
    timeline.setMaxAutoEarlierPages(0);
    // Load ses_c with a capped nextCursor so raising page cap on ses_c would have triggered an earlier read.
    timeline.reset('ses_c');
    const cReq = pending.shift()!;
    cReq.resolve({ rows: [row('c_head')], nextCursor: 'c_older', messageIds: ['m_c'] });
    await Promise.resolve();
    await Promise.resolve();
    const subsBeforeCombo = subs.length;
    const readsBeforeCombo = pending.length;
    suppressSummary = true;
    publishedSummary = undefined;
    currentRuns = [];
    timeline.reset('ses_d');
    timeline.setMaxAutoEarlierPages(20);
    workflows.reset('ses_d');
    suppressSummary = false;
    syncSummary();
    // Only ses_d read and ses_d workflow subscription started; zero ses_c earlier-page reads or ses_c subscriptions.
    expect(pending.slice(readsBeforeCombo).map((r) => [r.sessionId, r.cursor])).toEqual([['ses_d', null]]);
    expect(subs.slice(subsBeforeCombo).map((sub) => sub.sessionId)).toEqual(['ses_d']);
  });
});
