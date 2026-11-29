import { clampStatusSectionHeight, connectHost } from '@openchamber/sdk';
import { applyHostReady, mountBadge, mountButton, type BadgeProps } from '@openchamber/sdk/ui';
import type { TaskStatus, TimelineRow, TimelineSnapshot } from '../contract.ts';
import { createTimeline, readTimelineResponse, rowKey, type TimelineView } from './timeline.ts';

const STATUS_BADGES: Record<TaskStatus, BadgeProps> = {
  launching: { label: 'Launching', tone: 'info' },
  running: { label: 'Running', tone: 'info' },
  completed: { label: 'Completed', tone: 'success' },
  failed: { label: 'Failed', tone: 'error' },
  cancelled: { label: 'Cancelled', tone: 'neutral' },
  unknown: { label: 'Unknown', tone: 'neutral' },
};

function node<K extends keyof HTMLElementTagNameMap>(tag: K, className: string): HTMLElementTagNameMap[K] {
  const element = document.createElement(tag);
  element.className = className;
  return element;
}

function setText(element: HTMLElement, value: string) {
  if (element.textContent !== value) element.textContent = value;
}

function timeFormats(locale: string) {
  const options = {
    year: 'numeric', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit', second: '2-digit',
  } as const;
  const short = new Intl.DateTimeFormat(locale, options);
  const precise = new Intl.DateTimeFormat(locale, { ...options, fractionalSecondDigits: 3, timeZoneName: 'longOffset' });
  return { locale, short, precise, zone: precise.resolvedOptions().timeZone };
}

function mountTask(openChat: (sessionId: string) => Promise<void>) {
  const item = node('li', 'task');
  const heading = node('div', 'task-heading');
  const name = node('strong', 'agent');
  name.dir = 'auto';
  const status = node('div', 'task-status');
  const statusLabel = node('span', 'visually-hidden');
  statusLabel.textContent = 'Status: ';
  status.append(statusLabel);
  const badge = mountBadge(status, STATUS_BADGES.unknown);
  const description = node('p', 'description');
  description.dir = 'auto';
  const footer = node('div', 'task-footer');
  const clock = node('div', 'task-clock');
  const details = node('details', 'timestamp-details');
  const summary = node('summary', 'timestamp-summary');
  const timeLabel = node('span', 'visually-hidden');
  timeLabel.textContent = 'Invocation time: ';
  const short = node('time', 'short-time');
  const precise = node('time', 'precise-time-value');
  short.dir = precise.dir = 'auto';
  const preciseLine = node('p', 'precise-time');
  const zone = node('bdi', 'time-zone');
  zone.dir = 'ltr';
  const missing = node('p', 'missing-time');
  missing.textContent = 'Invocation time unknown';
  const action = node('div', 'task-action');

  let task: TimelineRow | undefined;
  let formattedLocale: string | undefined;
  let opening = false;
  const button = mountButton(action, {
    label: 'Open chat', variant: 'ghost', size: 'xs',
    onClick: () => {
      const child = task?.childSessionId;
      if (!child || opening) return;
      opening = true;
      void openChat(child).finally(() => { opening = false; });
    },
  });
  const chatButton = action.querySelector('button')!;

  heading.append(name, status);
  summary.append(timeLabel, short);
  preciseLine.append(precise, document.createTextNode(' · '), zone);
  details.append(summary, preciseLine);
  footer.append(clock);
  item.append(heading, description, footer);

  return {
    item,
    update(row: TimelineRow, times: ReturnType<typeof timeFormats>) {
      if (!task || task.agent !== row.agent) {
        setText(name, row.agent || 'Unknown agent');
      }
      if (!task || task.description !== row.description) {
        description.hidden = !row.description;
        setText(description, row.description ?? '');
      }
      if (!task || task.status !== row.status) badge.update(STATUS_BADGES[row.status]);
      if (!task || task.startedAt !== row.startedAt || formattedLocale !== times.locale) {
        const date = row.startedAt === null ? null : new Date(row.startedAt);
        if (date) {
          short.dateTime = precise.dateTime = date.toISOString();
          short.lang = precise.lang = times.locale;
          setText(short, times.short.format(date));
          setText(precise, times.precise.format(date));
          setText(zone, times.zone);
          if (details.parentElement !== clock) clock.replaceChildren(details);
        } else {
          details.open = false;
          if (missing.parentElement !== clock) clock.replaceChildren(missing);
        }
        formattedLocale = times.locale;
      }
      if (!task || task.agent !== row.agent || task.childSessionId !== row.childSessionId) {
        if (row.childSessionId) {
          chatButton.setAttribute('aria-label', row.agent ? `Open chat for ${row.agent}` : 'Open chat for this task');
          if (action.parentElement !== footer) footer.append(action);
        } else action.remove();
      }
      task = row;
    },
    dispose() {
      badge.dispose();
      button.dispose();
      item.remove();
    },
  };
}

function mountPanel() {
  const root = document.querySelector<HTMLElement>('#timeline')!;
  const notice = root.querySelector<HTMLElement>('#notice')!;
  if (window.parent === window) {
    setText(notice, 'Open this extension from Work Status.');
    return;
  }

  const list = root.querySelector<HTMLOListElement>('.tasks')!;
  const noticeArea = root.querySelector<HTMLElement>('.notice-area')!;
  const retrySlot = noticeArea.querySelector<HTMLElement>('#retry-latest')!;
  const paging = root.querySelector<HTMLElement>('.paging')!;
  const pagingNotice = paging.querySelector<HTMLElement>('#paging-note')!;
  const loadSlot = paging.querySelector<HTMLElement>('#load-earlier')!;
  const host = connectHost();
  const tasks = new Map<string, ReturnType<typeof mountTask>>();
  let times = timeFormats('en');
  let view: TimelineView = { kind: 'loading' };
  let requestedHeight: number | undefined;
  let ready = false;
  let mobileWorkStatus = false;

  const timeline = createTimeline(read, (next) => {
    const finishedPaging = view.kind === 'ready' && view.earlier === 'loading'
      && next.kind === 'ready' && (next.earlier === 'idle' || next.earlier === null);
    view = next;
    render(finishedPaging);
    if (next.kind === 'loading') window.scrollTo(0, 0);
  });
  const load = mountButton(loadSlot, {
    label: 'Load earlier', variant: 'outline', size: 'sm', onClick: timeline.loadEarlier,
  });
  const loadButton = loadSlot.querySelector('button')!;
  const retry = mountButton(retrySlot, {
    label: 'Retry', variant: 'outline', size: 'sm', onClick: timeline.retryLatest,
  });
  const retryButton = retrySlot.querySelector('button')!;
  retryButton.setAttribute('aria-label', 'Retry loading recent agent tasks');

  async function read(sessionId: string, cursor: string | null): Promise<TimelineSnapshot> {
    const result = await host.serviceRequest({
      method: 'GET', path: '/timeline', query: cursor === null ? { sessionId } : { sessionId, cursor },
    });
    return readTimelineResponse(result);
  }

  function render(finishedPaging = false) {
    const rows = view.kind === 'ready' ? view.rows : [];
    const earlier = view.kind === 'ready' ? view.earlier : null;
    const latest = view.kind === 'ready' ? view.latest : null;
    const retrying = view.kind === 'too-large' ? view.retrying : latest === 'retrying';
    const tooLarge = view.kind === 'too-large' || latest === 'too-large' || retrying;
    const stale = latest === 'failed';
    const message = retrying ? 'Retrying recent messages'
      : tooLarge ? (view.kind === 'ready' ? 'The recent messages are too large to refresh. Showing the last results.'
        : 'The recent messages are too large to load agent tasks.')
      : view.kind === 'no-session' ? 'Open a chat to see its agent tasks.'
      : view.kind === 'loading' ? 'Loading agent tasks'
      : view.kind === 'unavailable' ? 'Agent tasks unavailable. Retrying.'
      : stale ? 'Could not refresh. Showing the last results.'
      : rows.length ? ''
      : earlier ? 'No agent tasks in the loaded messages.' : 'No agent tasks in this chat.';
    const focusEarlier = finishedPaging && document.activeElement === loadButton;
    const focusAfterRetry = !tooLarge && document.activeElement === retryButton;
    const firstNewRow = renderRows(rows);

    setText(notice, message);
    noticeArea.toggleAttribute('data-message', Boolean(message));
    if (stale || (tooLarge && !retrying) || view.kind === 'unavailable') notice.dataset.tone = 'warning';
    else delete notice.dataset.tone;
    retrySlot.hidden = !tooLarge;
    retryButton.setAttribute('aria-disabled', String(retrying));
    paging.hidden = earlier === null;
    loadButton.setAttribute('aria-disabled', String(earlier === 'loading'));
    setText(pagingNotice, earlier === 'loading' ? 'Loading earlier tasks'
      : earlier === 'too-large' ? 'The earlier messages are too large to load.'
      : earlier === 'failed' ? 'Could not load earlier tasks. Try again.' : '');
    if (focusEarlier || focusAfterRetry) {
      const target = focusAfterRetry ? (message ? notice : list.firstElementChild ?? notice)
        : firstNewRow ?? (earlier === null ? list.lastElementChild ?? notice : null);
      if (target instanceof HTMLElement) {
        target.tabIndex = -1;
        target.focus();
      }
    }
  }

  function renderRows(rows: readonly TimelineRow[]): HTMLLIElement | undefined {
    const keys = new Set(rows.map(rowKey));
    for (const [key, task] of tasks) {
      if (!keys.has(key)) {
        task.dispose();
        tasks.delete(key);
      }
    }
    let firstNewRow: HTMLLIElement | undefined;
    let position = list.firstElementChild;
    for (const row of rows) {
      const key = rowKey(row);
      let task = tasks.get(key);
      if (!task) {
        task = mountTask(async (id) => {
          const showDrawerHint = mobileWorkStatus;
          try {
            await host.openSession(id);
          } catch {
            if (tasks.get(key) === task) await host.toast({ kind: 'error', message: 'Could not open the child chat.' }).catch(() => undefined);
            return;
          }
          if (showDrawerHint) await host.toast({ kind: 'info', message: 'Child chat selected. Close Work Status to see it.' }).catch(() => undefined);
        });
        tasks.set(key, task);
        firstNewRow ??= task.item;
      }
      task.update(row, times);
      if (task.item !== position) list.insertBefore(task.item, position);
      position = task.item.nextElementSibling;
    }
    return firstNewRow;
  }

  function syncHeight() {
    if (!ready || document.hidden) return;
    const height = clampStatusSectionHeight(root.getBoundingClientRect().height);
    if (height === requestedHeight) return;
    requestedHeight = height;
    void host.setHeight(height).catch(() => undefined);
  }

  const resize = new ResizeObserver(syncHeight);
  const onVisibility = () => {
    timeline.setVisible(ready && !document.hidden);
    syncHeight();
  };
  const unready = host.onReady((context) => {
    applyHostReady(context, document.documentElement);
    mobileWorkStatus = context.surface === 'status' && (context.device?.formFactor === 'phone' || context.device?.formFactor === 'tablet');
    const locale = new Intl.Locale(context.locale || 'en');
    if (locale.baseName !== times.locale) {
      document.documentElement.dir = locale.language === 'ar' || locale.language === 'he' ? 'rtl' : 'ltr';
      times = timeFormats(locale.baseName);
      render();
    }
    if (!ready) {
      ready = true;
      resize.observe(root);
      onVisibility();
    }
  });
  const unsession = host.onSession((session) => timeline.setSession(session?.id ?? null));
  document.addEventListener('visibilitychange', onVisibility);
  window.addEventListener('pageshow', onVisibility);
  window.addEventListener('pagehide', (event) => {
    timeline.setVisible(false);
    if (event.persisted) return;
    timeline.dispose();
    resize.disconnect();
    document.removeEventListener('visibilitychange', onVisibility);
    window.removeEventListener('pageshow', onVisibility);
    unready();
    unsession();
    load.dispose();
    retry.dispose();
    host.dispose();
  });
}

mountPanel();
