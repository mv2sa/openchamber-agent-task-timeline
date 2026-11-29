import { describe, expect, test } from 'bun:test';
import type { TimelineRow, TimelineSnapshot } from '../contract.ts';
import { createTimeline, readSnapshot, readTimelineResponse, type TimelineView } from './timeline.ts';

const row = (id: string, status: TimelineRow['status'] = 'completed'): TimelineRow => ({
  messageId: `msg_${id}`, callId: `call_${id}`, agent: id, description: null,
  startedAt: null, childSessionId: null, status,
});

function stand() {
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
    expect(s.lastView()).toEqual({ kind: 'unavailable' });
    s.advance();
    await s.respond([row('loaded')]);
    s.advance();
    await s.fail();
    expect(s.lastView()).toEqual({ kind: 'ready', rows: [row('loaded')], latest: 'failed', earlier: null });
    s.advance();
    await s.respond([]);
    expect(s.lastView()).toEqual({ kind: 'ready', rows: [], latest: 'fresh', earlier: null });
  });

  test('an oversized head pauses polling until Retry or a session switch', async () => {
    const s = stand();
    s.timeline.setVisible(true);
    s.timeline.setSession('current');
    await s.fail(413);
    expect(s.lastView()).toEqual({ kind: 'too-large', retrying: false });
    expect(s.timers.size).toBe(0);
    s.timeline.setVisible(false);
    s.timeline.setVisible(true);
    expect(s.calls()).toEqual([['current', null]]);

    s.timeline.retryLatest();
    s.timeline.retryLatest();
    expect(s.lastView()).toEqual({ kind: 'too-large', retrying: true });
    expect(s.calls()).toEqual([['current', null], ['current', null]]);
    await s.respond([row('loaded')], 'recent');
    s.advance();
    await s.fail(413);
    expect(s.lastView()).toEqual({ kind: 'ready', rows: [row('loaded')], latest: 'too-large', earlier: 'idle' });
    expect(s.timers.size).toBe(0);

    s.timeline.setSession('next');
    expect(s.calls().at(-1)).toEqual(['next', null]);
    await s.fail();
    expect(s.lastView()).toEqual({ kind: 'unavailable' });
    expect(s.timers.size).toBe(1);
  });

  test('an oversized earlier page keeps the loaded rows and leaves head polling on', async () => {
    const s = stand();
    s.timeline.setVisible(true);
    s.timeline.setSession('current');
    await s.respond([row('recent')], 'recent');
    s.timeline.loadEarlier();
    await s.respond([row('earlier')], 'earlier');
    s.timeline.loadEarlier();
    await s.fail(413);
    expect(s.lastView()).toEqual({ kind: 'ready', rows: [row('recent'), row('earlier')], latest: 'fresh', earlier: 'too-large' });

    s.advance();
    await s.respond([row('recent')], 'recent');
    expect(s.calls().at(-1)).toEqual(['current', null]);
    expect(s.lastView()).toMatchObject({ earlier: 'too-large' });
    s.timeline.loadEarlier();
    expect(s.calls().at(-1)).toEqual(['current', 'earlier']);
    await s.respond([row('oldest')]);
    expect(s.lastView()).toEqual({ kind: 'ready', rows: [row('recent'), row('earlier'), row('oldest')], latest: 'fresh', earlier: null });
  });

  test('keeps manually loaded history and serializes paging with the refresh', async () => {
    const s = stand();
    s.timeline.setVisible(true);
    s.timeline.setSession('current');
    await s.respond([row('newest', 'running')], 'before-newest');
    s.timeline.loadEarlier();
    await s.respond([row('older')], 'before-older');
    s.advance();
    s.timeline.loadEarlier();
    expect(s.calls()).toHaveLength(3);
    expect(s.lastView()).toMatchObject({ earlier: 'loading' });
    await s.respond([row('extra'), row('newest')], 'before-extra');
    expect(s.calls().at(-1)).toEqual(['current', 'before-older']);
    await s.respond([row('oldest')]);
    expect(s.lastView()).toEqual({
      kind: 'ready', rows: [row('extra'), row('newest'), row('older'), row('oldest')], latest: 'fresh', earlier: null,
    });
  });

  test('resumes paging past an empty recent page and keeps rows after a paging failure', async () => {
    const s = stand();
    s.timeline.setVisible(true);
    s.timeline.setSession('current');
    await s.respond([], 'first');
    s.timeline.loadEarlier();
    await s.respond([row('older')], 'second');
    s.advance();
    await s.respond([], 'first');
    s.timeline.loadEarlier();
    expect(s.calls().at(-1)).toEqual(['current', 'second']);
    await s.fail();
    expect(s.lastView()).toEqual({ kind: 'ready', rows: [row('older')], latest: 'fresh', earlier: 'failed' });
    s.timeline.loadEarlier();
    await s.respond([], 'second');
    expect(s.lastView()).toEqual({ kind: 'ready', rows: [row('older')], latest: 'fresh', earlier: 'failed' });
  });

  test('a fresh page replaces rows in the same recent window while keeping the older window', async () => {
    const s = stand();
    s.timeline.setVisible(true);
    s.timeline.setSession('current');
    await s.respond([row('removed')], 'recent');
    s.timeline.loadEarlier();
    await s.respond([row('earlier')], 'earlier');
    s.advance();
    await s.respond([], 'recent');
    expect(s.lastView()).toEqual({ kind: 'ready', rows: [row('earlier')], latest: 'fresh', earlier: 'idle' });
  });

  test('active rows become unknown when they fall beyond the refreshed window', async () => {
    const s = stand();
    const boundary = row('boundary', 'running');
    const running = { ...row('running', 'running'), startedAt: 1_700_000_000_123 };
    const launching = { ...row('launching', 'launching'), startedAt: 1_700_000_000_001 };
    const finished = [row('completed'), row('failed', 'failed'), row('cancelled', 'cancelled')];
    const older = row('older', 'unknown');
    s.timeline.setVisible(true);
    s.timeline.setSession('current');
    await s.respond([boundary, running, launching, ...finished], 'recent');
    s.timeline.loadEarlier();
    await s.respond([older], 'earlier');

    const newest = row('newest', 'running');
    const settledBoundary = { ...boundary, status: 'failed' } as const;
    s.advance();
    await s.respond([newest, settledBoundary], 'before-boundary');
    expect(s.lastView()).toEqual({
      kind: 'ready', latest: 'fresh', earlier: 'idle',
      rows: [newest, settledBoundary, { ...running, status: 'unknown' }, { ...launching, status: 'unknown' }, ...finished, older],
    });

    const settledRunning = { ...running, status: 'completed' } as const;
    s.advance();
    await s.respond([newest, settledBoundary, settledRunning], 'before-running');
    expect(s.lastView()).toEqual({
      kind: 'ready', latest: 'fresh', earlier: 'idle',
      rows: [newest, settledBoundary, settledRunning, { ...launching, status: 'unknown' }, ...finished, older],
    });
  });

  test('restores the new cursor after a disjoint refresh so new intervening history is reachable', async () => {
    const s = stand();
    s.timeline.setVisible(true);
    s.timeline.setSession('current');
    await s.respond([], 'old-head', ['msg_old_boundary']);
    s.timeline.loadEarlier();
    await s.respond([row('oldest')], 'old-tail');
    s.advance();
    await s.respond([row('latest')], 'fresh-head', ['msg_latest', 'msg_new_boundary']);
    expect(s.lastView()).toMatchObject({ rows: [row('latest')] });
    s.timeline.loadEarlier();
    expect(s.calls().at(-1)).toEqual(['current', 'fresh-head']);
    await s.respond([row('between')], 'bridged');
    expect(s.lastView()).toMatchObject({ rows: [row('latest'), row('between')] });
  });
});
