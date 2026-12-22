import { describe, expect, test } from 'bun:test';
import { GUEST_REQUEST_RESPONSE_MAX } from '@openchamber/sdk';
import {
  MAX_RESPONSE_BYTES,
  confirmFirstPrompt,
  declaredContentLength,
  isResponseTooLargeBody,
  parsePage,
  projectTimeline,
  readChild,
  validCursor,
} from './timeline';

const parent = 'ses_parent';
const page = (data: unknown[], next: string | null = null) => ({ data, next });
const wirePage = (data: unknown[]) => ({ data, cursor: {} });
const child = (id: string, created = 101, parentID = parent) => ({ id, parentID, time: { created } });
const active = (ids: string[]) => ({ data: Object.fromEntries(ids.map((id) => [id, { type: 'running' }])) });
const call = (id: string, childID: string, state = 'completed') => ({
  type: 'tool', name: 'subagent', id, time: { created: 90, ran: 100 },
  state: { status: state, input: { agent: ' researcher ', description: 'Review code', prompt: 'SECRET PROMPT' },
    metadata: { status: 'running', sessionID: childID }, content: 'SECRET OUTPUT' },
});
const assistant = (...content: unknown[]) => ({ type: 'assistant', id: 'msg_one', content });
const report = (childID: string, state: string) => ({
  type: 'synthetic', time: { created: 200 }, metadata: { source: 'subagent', childID, state }, text: 'SECRET REPORT',
});
const firstPrompt = (...times: number[]) => wirePage(times.map((created) => ({ type: 'user', time: { created } })));
const project = (data: unknown[], children: unknown[], activeIDs: string[] = [], next: string | null = null, first = true) => {
  const snapshot = projectTimeline(page(data, next), parent, first, wirePage(children), active(activeIDs));
  for (const proof of snapshot.proofs) confirmFirstPrompt(proof, firstPrompt(proof.from));
  return snapshot;
};

describe('timeline', () => {
  test('projects parallel live and reported calls without transcript content', () => {
    const result = project([assistant(call('call_a', 'ses_a'), call('call_b', 'ses_b')), report('ses_b', 'completed')],
      [child('ses_a'), child('ses_b')], ['ses_a']);
    expect(result.rows.map((row) => row.status)).toEqual(['running', 'completed']);
    expect(result.rows[0]).toEqual({ messageId: 'msg_one', callId: 'call_a', agent: 'researcher', description: 'Review code', startedAt: 100, childSessionId: 'ses_a', status: 'running' });
    expect(JSON.stringify(result)).not.toContain('SECRET');
  });
  test('reload and pagination never assign later child evidence to an older call', () => {
    const data = [assistant(call('call_a', 'ses_a')), report('ses_a', 'completed')];
    expect(project(data, [child('ses_a')], [], 'abc').rows[0].status).toBe('completed');
    expect(project(data, [child('ses_a')], [], null, false).rows[0].status).toBe('unknown');
    expect(project(data, [child('ses_a', 99)]).rows[0].status).toBe('unknown');
    expect(project([assistant(call('a', 'ses_a'), call('b', 'ses_a')), report('ses_a', 'completed')], [child('ses_a')]).rows.map((r) => r.status)).toEqual(['unknown', 'unknown']);
  });
  test('missing or conflicting evidence remains unknown', () => {
    const data = [assistant(call('a', 'ses_a')), report('ses_a', 'completed')];
    expect(project(data, [child('ses_a', 101, 'ses_other')]).rows[0]).toMatchObject({ status: 'unknown', childSessionId: null });
    expect(project(data, [child('ses_a')], ['ses_a']).rows[0].status).toBe('unknown');
    expect(project([assistant(call('a', 'ses_a'))], [child('ses_a')]).rows[0].status).toBe('unknown');
    expect(projectTimeline(page(data), parent, true, null, null).rows[0].status).toBe('unknown');
  });
  test('error, cancellation and streaming placeholders', () => {
    const error = { ...call('a', 'ses_a'), state: { status: 'error', input: {}, error: { type: 'AbortError' } } };
    const failed = { ...call('b', 'ses_b'), state: { status: 'error', input: {}, error: { type: 'Other' } } };
    const streaming = { ...call('c', 'ses_c'), state: { status: 'streaming', input: '{' } };
    const noStart = { ...call('d', 'ses_d'), time: { created: 50 }, state: { status: 'running', input: { subagent_type: 'worker' } } };
    const rows = project([assistant(error, failed, streaming, noStart)], []).rows;
    expect(rows.map((row) => row.status)).toEqual(['cancelled', 'failed', 'unknown']);
    expect(rows[2]).toMatchObject({ startedAt: null, agent: 'worker' });
  });
  test('native completion needs terminal evidence; legacy background markers also require it', () => {
    const native = { ...call('a', 'ses_a'), state: { status: 'completed', input: {} } };
    const foreground = { ...call('b', 'ses_b'), name: 'task', state: { status: 'completed', input: {} } };
    const legacyBackground = { ...call('c', 'ses_c'), name: 'task' };
    expect(project([assistant(native, foreground, legacyBackground)], []).rows.map((row) => row.status))
      .toEqual(['unknown', 'completed', 'unknown']);
    const unproven = { ...native, state: { ...native.state, metadata: { status: 'completed' } } };
    expect(project([assistant(unproven)], []).rows[0].status).toBe('unknown');
    const explicit = { ...native, state: { ...native.state, metadata: { status: 'completed', background: false } } };
    expect(project([assistant(explicit)], []).rows[0].status).toBe('completed');
  });
  test('launch requires a recorded invocation and active children prove running', () => {
    const launch = { type: 'tool', name: 'subagent', id: 'a', time: { ran: 100 }, state: { status: 'running', input: {} } };
    const missing = { ...launch, id: 'b', time: { created: 50 } };
    expect(project([assistant(launch, missing)], [], [parent]).rows.map((row) => row.status)).toEqual(['launching', 'unknown']);
    expect(project([assistant(launch)], []).rows[0].status).toBe('unknown');
    const runningChild = { ...launch, state: { ...launch.state, metadata: { sessionID: 'ses_a' } } };
    expect(project([assistant(runningChild)], [child('ses_a')], ['ses_a'], 'next').rows[0].status).toBe('running');
    expect(project([assistant(runningChild)], [child('ses_a')], ['ses_a'], null, false).rows[0].status).toBe('unknown');
  });
  test('reuse references, later busy times and multiple reports are ambiguous', () => {
    const data = [assistant(call('a', 'ses_a'), {
      type: 'tool', name: 'task', id: 'b', state: { status: 'running', input: { task_id: 'ses_a' } }, time: { ran: 150 },
    }), report('ses_a', 'completed')];
    expect(project(data, [child('ses_a')]).rows[0].status).toBe('unknown');
    const single = [assistant(call('a', 'ses_a')), report('ses_a', 'completed')];
    expect(project(single, [{ ...child('ses_a'), time: { created: 101, busy: 201 } }]).rows[0].status).toBe('unknown');
    expect(project([...single, report('ses_a', 'completed')], [child('ses_a')]).rows[0].status).toBe('unknown');
  });
  test('first native execution can start after child creation and can be attributed when it settles', () => {
    const launch = assistant(call('a', 'ses_a'));
    const starting = { ...child('ses_a'), time: { created: 101, busy: 108 } };
    const settled = { ...child('ses_a'), time: { ...starting.time, idle: 175 } };
    expect(project([launch], [starting], ['ses_a']).rows[0].status).toBe('running');
    expect(project([launch, report('ses_a', 'completed')], [settled]).rows[0].status).toBe('completed');
    expect(project([launch], [{ ...settled, time: { ...settled.time, busy: 201 } }], ['ses_a']).rows[0].status).toBe('unknown');
    expect(project([launch, report('ses_a', 'completed')], [{ ...settled, time: { ...settled.time, idle: 202 } }]).rows[0].status).toBe('unknown');
  });
  test('outstanding background result and unconfirmed running report stay unknown', () => {
    const outstanding = { ...report('ses_a', 'completed'), text: '<background-result kind="subagent" state="running">SECRET</background-result>' };
    expect(project([assistant(call('a', 'ses_a')), outstanding], [child('ses_a')]).rows[0].status).toBe('unknown');
    const running = [assistant(call('a', 'ses_a')), report('ses_a', 'running')];
    expect(project(running, [child('ses_a')]).rows[0].status).toBe('unknown');
    expect(project(running, [child('ses_a')], ['ses_a']).rows[0].status).toBe('running');
  });
  test('a child in a truncated owned slice remains valid and identifiers are never truncated', () => {
    const children = wirePage([child('ses_a'), ...Array.from({ length: 49 }, (_, i) => child(`ses_extra${i}`))]);
    children.cursor = { next: 'more' };
    const { rows, proofs } = projectTimeline(page([assistant(call('a', 'ses_a'), call('x'.repeat(201), 'ses_b'))], 'more'), parent, true, children, active(['ses_a']));
    for (const proof of proofs) confirmFirstPrompt(proof, firstPrompt(105));
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ childSessionId: 'ses_a', status: 'running' });
  });
  test('status from the child needs one persisted prompt in the execution window', () => {
    const data = page([assistant(call('a', 'ses_a')), report('ses_a', 'completed')]);
    const children = wirePage([{ ...child('ses_a'), time: { created: 101, busy: 108, idle: 175 } }]);
    const { rows, proofs: [proof] } = projectTimeline(data, parent, true, children, active([]));
    expect(rows[0].status).toBe('unknown');
    for (const invalid of [null, firstPrompt(), firstPrompt(107), firstPrompt(176), firstPrompt(109, 150)]) {
      confirmFirstPrompt(proof, invalid);
      expect(rows[0].status).toBe('unknown');
    }
    confirmFirstPrompt(proof, firstPrompt(109));
    expect(rows[0].status).toBe('completed');
  });
  test('an exact owned child can still be opened from an older page', () => {
    const data = page([assistant(call('a', 'ses_a'), call('b', 'ses_b'))]);
    const exact = readChild({ data: child('ses_a') }, 'ses_a', parent);
    expect(readChild({ data: child('ses_b', 101, 'ses_other') }, 'ses_b', parent)).toEqual([]);
    expect(readChild({ data: child('ses_a') }, 'ses_b', parent)).toEqual([]);
    const { rows } = projectTimeline(data, parent, false, null, null, exact);
    expect(rows.map((row) => [row.childSessionId, row.status])).toEqual([['ses_a', 'unknown'], [null, 'unknown']]);
  });
  test('validates pages and cursors including expanded child session list limits', () => {
    expect(() => parsePage({ data: [] })).toThrow();
    expect(() => parsePage({ data: [], cursor: { next: 'x?bad' } })).toThrow();
    expect(parsePage({ data: Array.from({ length: 120 }, () => ({})), cursor: {} }, 200).data).toHaveLength(120);
    expect(() => parsePage({ data: Array.from({ length: 201 }, () => ({})), cursor: {} }, 200)).toThrow();
    expect(parsePage({ data: [{}], cursor: { next: 'older_cursor' } }, 1)).toEqual({ data: [{}], next: 'older_cursor' });
    expect(parsePage({ data: [], cursor: { next: 'older_cursor' } }, 1)).toEqual({ data: [], next: null });
    expect(validCursor('abc+/==')).toBe(true);
    expect(validCursor('x'.repeat(1025))).toBe(false);
  });
  test('parses Content-Length headers and OpenChamber RESPONSE_TOO_LARGE envelopes strictly', () => {
    expect(MAX_RESPONSE_BYTES).toBe(GUEST_REQUEST_RESPONSE_MAX);
    expect(declaredContentLength('8000000')).toBe(8_000_000);
    expect(declaredContentLength(' 42 ')).toBe(42);
    expect(declaredContentLength('99999999999999999999999')).toBe(Number.POSITIVE_INFINITY);
    for (const invalid of [null, '', '-1', '12.5', '12 bytes', '1e6']) {
      expect(declaredContentLength(invalid)).toBeNull();
    }
    expect(isResponseTooLargeBody('{"error":{"code":"RESPONSE_TOO_LARGE","message":"OpenCode response exceeds the size limit."}}')).toBe(true);
    expect(isResponseTooLargeBody('{"error":"RESPONSE_TOO_LARGE","message":"too large"}')).toBe(true);
    expect(isResponseTooLargeBody('{"code":"RESPONSE_TOO_LARGE"}')).toBe(true);
    for (const other of [
      '',
      'Bad Gateway',
      'null',
      '[]',
      '{"error":{"code":"OPENCODE_UNAVAILABLE","message":"unavailable"}}',
      '{"error":{"code":"TOO_MANY_READS","message":"busy"}}',
      '{"error":"SERVICE_FAILED"}',
    ]) {
      expect(isResponseTooLargeBody(other)).toBe(false);
    }
  });
});
