import { HostRequestError, clampStatusSectionHeight, connectHost } from '@openchamber/sdk';
import { applyHostReady, mountBadge, mountButton, type BadgeProps } from '@openchamber/sdk/ui';
import type { TaskStatus, TimelineRow, TimelineSnapshot } from '../contract.ts';
import { agentInstanceNumbers, createTimeline, isTimelineBusy, readTimelineResponse, rowKey, statusControlsForView, type TimelineView } from './timeline.ts';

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
  const nameText = node('span', 'agent-name');
  const instanceSpace = document.createTextNode('');
  const instanceTag = node('bdi', 'agent-instance');
  instanceTag.dir = 'ltr';
  instanceTag.hidden = true;
  name.append(nameText, instanceSpace, instanceTag);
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
  let displayedInstance: number | null = null;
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
    update(row: TimelineRow, times: ReturnType<typeof timeFormats>, instance: number | null) {
      if (!task || task.agent !== row.agent) {
        setText(nameText, row.agent || 'Unknown agent');
      }
      if (!task || displayedInstance !== instance) {
        instanceSpace.data = instance === null ? '' : ' ';
        instanceTag.hidden = instance === null;
        setText(instanceTag, instance === null ? '' : `(${instance})`);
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
      if (!task || task.agent !== row.agent || task.childSessionId !== row.childSessionId || displayedInstance !== instance) {
        if (row.childSessionId) {
          const suffix = instance === null ? '' : ` (${instance})`;
          chatButton.setAttribute('aria-label', row.agent ? `Open chat for ${row.agent}${suffix}` : `Open chat for this task${suffix}`);
          if (action.parentElement !== footer) footer.append(action);
        } else action.remove();
      }
      task = row;
      displayedInstance = instance;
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
  const refreshSlot = noticeArea.querySelector<HTMLElement>('#refresh-fallback')!;
  const paging = root.querySelector<HTMLElement>('.paging')!;
  const pagingNotice = paging.querySelector<HTMLElement>('#paging-note')!;
  const host = connectHost();
  const tasks = new Map<string, ReturnType<typeof mountTask>>();
  let times = timeFormats('en');
  let view: TimelineView = { kind: 'loading' };
  let requestedHeight: number | undefined;
  let ready = false;
  let wasVisible = false;
  let disposed = false;
  let mobileWorkStatus = false;
  const CONTROL_RETRY_COOLDOWN_MS = 5_000;
  let supportsStatusControls = false;
  let statusControlsUnsupported = false;
  let headerControlsActive = false;
  let publishedControlKey: string | null = null;
  let failedControlKey: string | null = null;
  let controlRetryAfter = 0;
  let controlSyncSeq = 0;
  let lastDirectory: string | null | undefined;

  const timeline = createTimeline(read, (next) => {
    view = next;
    render();
    if (next.kind === 'loading') window.scrollTo(0, 0);
  });
  const uncontrol = host.onStatusControl((event) => {
    if (event.id === 'refresh' && !isTimelineBusy(view)) timeline.refresh();
  });
  const refreshFallback = mountButton(refreshSlot, {
    label: 'Refresh', variant: 'outline', size: 'sm',
    onClick: () => {
      if (!isTimelineBusy(view)) timeline.refresh();
    },
  });
  const refreshButton = refreshSlot.querySelector('button')!;
  refreshButton.setAttribute('aria-label', 'Refresh agent tasks');

  function controlKeyFor(current: TimelineView): string {
    if (current.kind === 'no-session') return 'none';
    return isTimelineBusy(current) ? 'refresh:disabled' : 'refresh:enabled';
  }

  function invalidateHeaderControls(repaint = true) {
    publishedControlKey = null;
    failedControlKey = null;
    controlRetryAfter = 0;
    controlSyncSeq += 1;
    if (headerControlsActive) {
      headerControlsActive = false;
      if (repaint) render(false);
    }
  }

  function syncStatusControls(force = false) {
    if (disposed || !ready || document.hidden || !supportsStatusControls) return;
    const nextKey = controlKeyFor(view);
    if (!force && publishedControlKey === nextKey) return;
    if (!force && failedControlKey === nextKey && Date.now() < controlRetryAfter) return;
    publishedControlKey = nextKey;
    failedControlKey = null;
    const seq = ++controlSyncSeq;
    void host.setStatusControls(statusControlsForView(view)).then(() => {
      if (disposed || seq !== controlSyncSeq) return;
      controlRetryAfter = 0;
      if (!headerControlsActive) {
        headerControlsActive = true;
        render(false);
      }
    }, (error) => {
      if (disposed || seq !== controlSyncSeq) return;
      publishedControlKey = null;
      if (error instanceof HostRequestError && error.code === 'UNSUPPORTED') {
        statusControlsUnsupported = true;
        supportsStatusControls = false;
      } else {
        failedControlKey = nextKey;
        controlRetryAfter = Date.now() + CONTROL_RETRY_COOLDOWN_MS;
      }
      if (headerControlsActive) {
        headerControlsActive = false;
        render(false);
      }
    });
  }

  async function read(sessionId: string, cursor: string | null): Promise<TimelineSnapshot> {
    const result = await host.serviceRequest({
      method: 'GET', path: '/timeline', query: cursor === null ? { sessionId } : { sessionId, cursor },
    });
    return readTimelineResponse(result);
  }

  function render(syncControls = true) {
    const rows = view.kind === 'ready' ? view.rows : [];
    const earlier = view.kind === 'ready' ? view.earlier : null;
    const latest = view.kind === 'ready' ? view.latest : null;
    const refreshing = view.kind !== 'no-session' && view.kind !== 'loading' && view.refreshing;
    const tooLarge = view.kind === 'too-large' || latest === 'too-large';
    const stale = latest === 'failed';
    const loadingEarlierOnly = view.kind === 'ready' && latest === 'fresh' && rows.length === 0 && earlier === 'loading';
    const message = view.kind === 'no-session' ? 'Open a chat to see its agent tasks.'
      : view.kind === 'loading' ? 'Loading agent tasks'
      : view.kind === 'too-large' ? (refreshing ? 'Retrying recent messages' : 'The recent messages are too large to load agent tasks.')
      : view.kind === 'unavailable' ? (refreshing ? 'Refreshing agent tasks' : 'Agent tasks unavailable. Retrying.')
      : tooLarge ? (refreshing ? 'Retrying recent messages' : 'The recent messages are too large to refresh. Showing the last results.')
      : stale ? (refreshing ? 'Refreshing agent tasks' : 'Could not refresh. Showing the last results.')
      : rows.length ? ''
      : loadingEarlierOnly ? 'Loading earlier tasks'
      : earlier ? 'No agent tasks in the loaded messages.'
      : 'No agent tasks in this chat.';

    const showFallbackRefresh = view.kind !== 'no-session' && !headerControlsActive;
    const busy = isTimelineBusy(view);
    const moveFocusFromFallback = !showFallbackRefresh && document.activeElement === refreshButton;

    renderRows(rows);

    setText(notice, message);
    noticeArea.toggleAttribute('data-message', Boolean(message) || showFallbackRefresh);
    if (!refreshing && (stale || tooLarge || view.kind === 'unavailable')) notice.dataset.tone = 'warning';
    else delete notice.dataset.tone;

    refreshSlot.hidden = !showFallbackRefresh;
    refreshButton.setAttribute('aria-disabled', String(busy));

    const pagingMessage = loadingEarlierOnly ? ''
      : earlier === 'loading' ? 'Loading earlier tasks'
      : earlier === 'capped' ? 'Older messages beyond the auto-load limit are not shown.'
      : earlier === 'too-large' ? 'The earlier messages are too large to load.'
      : earlier === 'failed' ? 'Could not load earlier tasks. Refresh to try again.'
      : '';
    paging.hidden = !pagingMessage;
    setText(pagingNotice, pagingMessage);
    if (earlier === 'failed' || earlier === 'too-large') pagingNotice.dataset.tone = 'warning';
    else delete pagingNotice.dataset.tone;

    if (moveFocusFromFallback) {
      const target = message ? notice : list.firstElementChild ?? notice;
      if (target instanceof HTMLElement) {
        target.tabIndex = -1;
        target.focus();
      }
    }

    if (syncControls) syncStatusControls();
  }

  function renderRows(rows: readonly TimelineRow[]): void {
    const instances = agentInstanceNumbers(rows);
    const keys = new Set(rows.map(rowKey));
    for (const [key, task] of tasks) {
      if (!keys.has(key)) {
        task.dispose();
        tasks.delete(key);
      }
    }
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
      }
      task.update(row, times, instances.get(key) ?? null);
      if (task.item !== position) list.insertBefore(task.item, position);
      position = task.item.nextElementSibling;
    }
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
    const nextVisible = ready && !document.hidden;
    if (nextVisible && !wasVisible) invalidateHeaderControls(false);
    wasVisible = nextVisible;
    timeline.setVisible(nextVisible);
    syncStatusControls();
    syncHeight();
  };
  const unready = host.onReady((context) => {
    applyHostReady(context, document.documentElement);
    mobileWorkStatus = context.surface === 'status' && (context.device?.formFactor === 'phone' || context.device?.formFactor === 'tablet');
    const nextSupportsControls = !statusControlsUnsupported && context.features?.statusControls === true;
    const controlsSupportChanged = nextSupportsControls !== supportsStatusControls;
    supportsStatusControls = nextSupportsControls;
    if (controlsSupportChanged) invalidateHeaderControls(ready);
    const locale = new Intl.Locale(context.locale || 'en');
    if (locale.baseName !== times.locale) {
      document.documentElement.dir = locale.language === 'ar' || locale.language === 'he' ? 'rtl' : 'ltr';
      times = timeFormats(locale.baseName);
      render(false);
    }
    if (!ready) {
      lastDirectory = context.directory;
      timeline.setSession(context.session?.id ?? null);
      ready = true;
      resize.observe(root);
      onVisibility();
    } else if (controlsSupportChanged) {
      syncStatusControls(true);
    }
  });
  const undirectory = host.onDirectory((directory) => {
    if (lastDirectory !== undefined && directory !== lastDirectory) {
      invalidateHeaderControls(true);
      syncStatusControls(true);
    }
    lastDirectory = directory;
  });
  const unsession = host.onSession((session) => timeline.setSession(session?.id ?? null));
  document.addEventListener('visibilitychange', onVisibility);
  window.addEventListener('pageshow', onVisibility);
  window.addEventListener('pagehide', (event) => {
    wasVisible = false;
    timeline.setVisible(false);
    if (event.persisted) return;
    disposed = true;
    timeline.dispose();
    resize.disconnect();
    document.removeEventListener('visibilitychange', onVisibility);
    window.removeEventListener('pageshow', onVisibility);
    uncontrol();
    undirectory();
    unready();
    unsession();
    refreshFallback.dispose();
    host.dispose();
  });
}

mountPanel();
