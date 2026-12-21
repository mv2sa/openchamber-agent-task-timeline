import { HostRequestError, clampStatusSectionHeight, connectHost, type GuestWorkflowRun } from '@openchamber/sdk';
import { applyHostReady, mountBadge, mountButton, type BadgeProps } from '@openchamber/sdk/ui';
import type { TaskStatus, TimelineRow, TimelineSnapshot } from '../contract.ts';
import {
  WORKFLOW_STATE_BADGES,
  agentInstanceNumbers,
  createTimeline,
  createWorkflowController,
  formatStatusSummary,
  formatWorkflowMeta,
  isTimelineBusy,
  parseTimelineSettings,
  readTimelineResponse,
  rowKey,
  shouldRefreshForLifecycle,
  statusControlsForView,
  type TimelineSettings,
  type TimelineTimeZone,
  type TimelineView,
} from './timeline.ts';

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

function timeFormats(locale: string, mode: TimelineTimeZone = 'local') {
  const options = {
    year: 'numeric', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit', second: '2-digit',
    ...(mode === 'utc' ? { timeZone: 'UTC' as const } : {}),
  } as const;
  const short = new Intl.DateTimeFormat(locale, options);
  const precise = new Intl.DateTimeFormat(locale, { ...options, fractionalSecondDigits: 3, timeZoneName: 'longOffset' });
  return { locale, mode, short, precise, zone: mode === 'utc' ? 'UTC' : precise.resolvedOptions().timeZone };
}

function mountTask(
  openChat: (sessionId: string) => Promise<void>,
  openCall: (messageId: string) => Promise<void>,
) {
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
  const actions = node('div', 'task-action');
  const showCallSlot = node('span', 'task-action-slot');
  const openChatSlot = node('span', 'task-action-slot');

  let task: TimelineRow | undefined;
  let displayedInstance: number | null = null;
  let displayedCanShowCall: boolean | undefined;
  let formattedLocale: string | undefined;
  let openingChat = false;
  let openingCall = false;

  const callButtonHandle = mountButton(showCallSlot, {
    label: 'Show call', variant: 'ghost', size: 'xs',
    onClick: () => {
      const messageId = task?.messageId;
      if (!messageId || openingCall) return;
      openingCall = true;
      void openCall(messageId).finally(() => { openingCall = false; });
    },
  });
  const callButton = showCallSlot.querySelector('button')!;

  const chatButtonHandle = mountButton(openChatSlot, {
    label: 'Open chat', variant: 'ghost', size: 'xs',
    onClick: () => {
      const child = task?.childSessionId;
      if (!child || openingChat) return;
      openingChat = true;
      void openChat(child).finally(() => { openingChat = false; });
    },
  });
  const chatButton = openChatSlot.querySelector('button')!;

  heading.append(name, status);
  summary.append(timeLabel, short);
  preciseLine.append(precise, document.createTextNode(' · '), zone);
  details.append(summary, preciseLine);
  footer.append(clock);
  item.append(heading, description, footer);

  return {
    item,
    update(row: TimelineRow, times: ReturnType<typeof timeFormats>, instance: number | null, canShowCall: boolean) {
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
      if (!task || task.startedAt !== row.startedAt || formattedLocale !== `${times.locale}:${times.mode}`) {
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
        formattedLocale = `${times.locale}:${times.mode}`;
      }
      if (
        !task
        || task.agent !== row.agent
        || task.childSessionId !== row.childSessionId
        || displayedInstance !== instance
        || displayedCanShowCall !== canShowCall
      ) {
        const suffix = instance === null ? '' : ` (${instance})`;
        const labelSubject = row.agent ? `${row.agent}${suffix}` : `this task${suffix}`;
        if (canShowCall) {
          callButton.setAttribute('aria-label', `Show call for ${labelSubject}`);
          if (showCallSlot.parentElement !== actions) actions.prepend(showCallSlot);
        } else {
          showCallSlot.remove();
        }
        if (row.childSessionId) {
          chatButton.setAttribute('aria-label', `Open chat for ${labelSubject}`);
          if (openChatSlot.parentElement !== actions) actions.append(openChatSlot);
        } else {
          openChatSlot.remove();
        }
        if (canShowCall || row.childSessionId) {
          if (actions.parentElement !== footer) footer.append(actions);
        } else {
          actions.remove();
        }
      }
      task = row;
      displayedInstance = instance;
      displayedCanShowCall = canShowCall;
    },
    dispose() {
      badge.dispose();
      callButtonHandle.dispose();
      chatButtonHandle.dispose();
      item.remove();
    },
  };
}

function mountWorkflowRun(openRun: (runId: string) => Promise<void>) {
  const item = node('li', 'task');
  const heading = node('div', 'task-heading');
  const name = node('strong', 'agent');
  name.dir = 'auto';
  const status = node('div', 'task-status');
  const statusLabel = node('span', 'visually-hidden');
  statusLabel.textContent = 'Status: ';
  status.append(statusLabel);
  const badge = mountBadge(status, WORKFLOW_STATE_BADGES.running);
  const meta = node('p', 'description');
  meta.dir = 'auto';
  const footer = node('div', 'task-footer');
  const clock = node('div', 'task-clock');
  const timeEl = node('time', 'short-time');
  timeEl.dir = 'auto';
  const actions = node('div', 'task-action');

  let currentRun: GuestWorkflowRun | undefined;
  let formattedLocale: string | undefined;
  let opening = false;

  const openHandle = mountButton(actions, {
    label: 'Open run', variant: 'ghost', size: 'xs',
    onClick: () => {
      const id = currentRun?.id;
      if (!id || opening) return;
      opening = true;
      void openRun(id).finally(() => { opening = false; });
    },
  });
  const openButton = actions.querySelector('button')!;

  heading.append(name, status);
  clock.append(timeEl);
  footer.append(clock, actions);
  item.append(heading, meta, footer);

  return {
    item,
    update(run: GuestWorkflowRun, times: ReturnType<typeof timeFormats>) {
      if (!currentRun || currentRun.name !== run.name) {
        setText(name, run.name || 'Workflow run');
        openButton.setAttribute('aria-label', `Open workflow run ${run.name || run.id}`);
      }
      if (!currentRun || currentRun.state !== run.state) {
        badge.update(WORKFLOW_STATE_BADGES[run.state]);
      }
      const nextMeta = formatWorkflowMeta(run);
      meta.hidden = !nextMeta;
      setText(meta, nextMeta);

      const when = run.startedAt ?? run.createdAt;
      if (!currentRun || (currentRun.startedAt ?? currentRun.createdAt) !== when || formattedLocale !== `${times.locale}:${times.mode}`) {
        const date = Number.isFinite(when) ? new Date(when) : null;
        if (date && Number.isFinite(date.getTime())) {
          timeEl.dateTime = date.toISOString();
          timeEl.lang = times.locale;
          setText(timeEl, times.short.format(date));
        } else {
          setText(timeEl, '');
        }
        formattedLocale = `${times.locale}:${times.mode}`;
      }
      currentRun = run;
    },
    dispose() {
      badge.dispose();
      openHandle.dispose();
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
  const workflowsSection = root.querySelector<HTMLElement>('.workflows')!;
  const workflowList = workflowsSection.querySelector<HTMLOListElement>('.workflow-list')!;
  const noticeArea = root.querySelector<HTMLElement>('.notice-area')!;
  const refreshSlot = noticeArea.querySelector<HTMLElement>('#refresh-fallback')!;
  const paging = root.querySelector<HTMLElement>('.paging')!;
  const pagingNotice = paging.querySelector<HTMLElement>('#paging-note')!;
  const host = connectHost();
  const tasks = new Map<string, ReturnType<typeof mountTask>>();
  const workflowCards = new Map<string, ReturnType<typeof mountWorkflowRun>>();
  let times = timeFormats('en', 'local');
  let settings: TimelineSettings = parseTimelineSettings(undefined);
  let view: TimelineView = { kind: 'loading' };
  let workflowRuns: GuestWorkflowRun[] = [];
  let requestedHeight: number | undefined;
  let ready = false;
  let wasVisible = false;
  let disposed = false;
  let mobileWorkStatus = false;
  let currentSessionId: string | null = null;
  let supportsOpenSessionAnchor = false;
  let supportsStatusSummary = false;
  let statusSummaryUnsupported = false;
  let suppressStatusSummary = false;
  let publishedSummary: string | null | undefined = undefined;
  let summarySyncSeq = 0;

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
  const workflows = createWorkflowController(
    (sessionId, listener) => host.onWorkflowRuns(sessionId, listener),
    (runs) => {
      workflowRuns = runs;
      render(false);
    },
    (error) => error instanceof HostRequestError && error.code === 'UNSUPPORTED',
  );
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

  function invalidateStatusSummary() {
    publishedSummary = undefined;
    summarySyncSeq += 1;
  }

  function syncStatusSummary() {
    if (disposed || !ready || document.hidden || suppressStatusSummary || !supportsStatusSummary || statusSummaryUnsupported) return;
    const nextSummary = formatStatusSummary(view, settings.showWorkflows ? workflowRuns : []);
    if (publishedSummary === nextSummary) return;
    publishedSummary = nextSummary;
    const seq = ++summarySyncSeq;
    void host.setStatusSummary(nextSummary).catch((error) => {
      if (disposed || seq !== summarySyncSeq) return;
      publishedSummary = undefined;
      if (error instanceof HostRequestError && error.code === 'UNSUPPORTED') {
        statusSummaryUnsupported = true;
        supportsStatusSummary = false;
      }
    });
  }

  function applySettings(raw: Record<string, string> | undefined) {
    const next = parseTimelineSettings(raw);
    const timeZoneChanged = next.timeZone !== settings.timeZone;
    const workflowsChanged = next.showWorkflows !== settings.showWorkflows;
    const pagesChanged = next.autoLoadPages !== settings.autoLoadPages;
    settings = next;
    if (pagesChanged) timeline.setMaxAutoEarlierPages(next.autoLoadPages);
    if (workflowsChanged) {
      workflows.setSession(next.showWorkflows ? currentSessionId : null);
      if (!next.showWorkflows) workflowRuns = [];
    }
    if (timeZoneChanged) {
      times = timeFormats(times.locale, next.timeZone);
    }
    if (ready && (timeZoneChanged || workflowsChanged)) {
      render(false);
    }
  }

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
    const hasWorkflows = view.kind !== 'no-session' && settings.showWorkflows && workflowRuns.length > 0;
    const loadingEarlierOnly = view.kind === 'ready' && latest === 'fresh' && rows.length === 0 && earlier === 'loading';
    const message = view.kind === 'no-session' ? 'Open a chat to see its agent tasks.'
      : view.kind === 'loading' ? (hasWorkflows ? '' : 'Loading agent tasks')
      : view.kind === 'too-large' ? (refreshing ? 'Retrying recent messages' : 'The recent messages are too large to load agent tasks.')
      : view.kind === 'unavailable' ? (refreshing ? 'Refreshing agent tasks' : 'Agent tasks unavailable. Retrying.')
      : tooLarge ? (refreshing ? 'Retrying recent messages' : 'The recent messages are too large to refresh. Showing the last results.')
      : stale ? (refreshing ? 'Refreshing agent tasks' : 'Could not refresh. Showing the last results.')
      : rows.length || hasWorkflows ? ''
      : loadingEarlierOnly ? 'Loading earlier tasks'
      : earlier ? 'No agent tasks in the loaded messages.'
      : 'No agent tasks in this chat.';

    const showFallbackRefresh = view.kind !== 'no-session' && !headerControlsActive;
    const busy = isTimelineBusy(view);
    const moveFocusFromFallback = !showFallbackRefresh && document.activeElement === refreshButton;

    renderRows(rows);
    renderWorkflowRuns(hasWorkflows ? workflowRuns : []);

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
      const target = message ? notice : list.firstElementChild ?? workflowList.firstElementChild ?? notice;
      if (target instanceof HTMLElement) {
        target.tabIndex = -1;
        target.focus();
      }
    }

    if (syncControls) syncStatusControls();
    syncStatusSummary();
    syncHeight();
  }

  function renderRows(rows: readonly TimelineRow[]): void {
    const instances = agentInstanceNumbers(rows);
    const canShowCall = supportsOpenSessionAnchor && currentSessionId !== null;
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
        task = mountTask(
          async (id) => {
            const showDrawerHint = mobileWorkStatus;
            try {
              await host.openSession(id);
            } catch {
              if (!disposed && tasks.get(key) === task) await host.toast({ kind: 'error', message: 'Could not open the child chat.' }).catch(() => undefined);
              return;
            }
            if (!disposed && showDrawerHint) await host.toast({ kind: 'info', message: 'Child chat selected. Close Work Status to see it.' }).catch(() => undefined);
          },
          async (messageId) => {
            const sessionId = currentSessionId;
            if (!sessionId) return;
            const showDrawerHint = mobileWorkStatus;
            try {
              await host.openSession(sessionId, { messageId });
            } catch {
              if (!disposed && tasks.get(key) === task) await host.toast({ kind: 'error', message: 'Could not jump to the invocation.' }).catch(() => undefined);
              return;
            }
            if (!disposed && showDrawerHint) await host.toast({ kind: 'info', message: 'Invocation selected. Close Work Status to see it.' }).catch(() => undefined);
          },
        );
        tasks.set(key, task);
      }
      task.update(row, times, instances.get(key) ?? null, canShowCall);
      if (task.item !== position) list.insertBefore(task.item, position);
      position = task.item.nextElementSibling;
    }
  }

  function renderWorkflowRuns(runs: readonly GuestWorkflowRun[]): void {
    workflowsSection.hidden = runs.length === 0;
    const ids = new Set(runs.map((run) => run.id));
    for (const [id, card] of workflowCards) {
      if (!ids.has(id)) {
        card.dispose();
        workflowCards.delete(id);
      }
    }
    let position = workflowList.firstElementChild;
    for (const run of runs) {
      let card = workflowCards.get(run.id);
      if (!card) {
        card = mountWorkflowRun(async (runId) => {
          const sessionId = currentSessionId;
          if (!sessionId) return;
          try {
            await host.openWorkflowRun(sessionId, runId);
          } catch {
            if (!disposed && workflowCards.get(run.id) === card) {
              await host.toast({ kind: 'error', message: 'Could not open the workflow run.' }).catch(() => undefined);
            }
          }
        });
        workflowCards.set(run.id, card);
      }
      card.update(run, times);
      if (card.item !== position) workflowList.insertBefore(card.item, position);
      position = card.item.nextElementSibling;
    }
  }

  function syncHeight() {
    if (!ready || document.hidden) return;
    const height = clampStatusSectionHeight(root.getBoundingClientRect().height);
    if (height === requestedHeight) return;
    requestedHeight = height;
    void host.setHeight(height).catch(() => undefined);
  }

  function resetScope(nextSessionId: string | null, forceReset: boolean) {
    if (!forceReset && currentSessionId === nextSessionId) return;
    suppressStatusSummary = true;
    try {
      if (forceReset) invalidateHeaderControls(true);
      invalidateStatusSummary();
      currentSessionId = nextSessionId;
      workflowRuns = [];
      if (forceReset) {
        timeline.reset(nextSessionId);
        workflows.reset(settings.showWorkflows ? nextSessionId : null);
      } else {
        timeline.setSession(nextSessionId);
        workflows.setSession(settings.showWorkflows ? nextSessionId : null);
      }
    } finally {
      suppressStatusSummary = false;
    }
    if (forceReset) syncStatusControls(true);
    syncStatusSummary();
  }

  function setActiveSession(sessionId: string | null) {
    resetScope(sessionId, false);
  }

  function resetDirectoryScope() {
    resetScope(currentSessionId, true);
  }

  const resize = new ResizeObserver(syncHeight);
  const onVisibility = () => {
    const nextVisible = ready && !document.hidden;
    if (nextVisible && !wasVisible) {
      invalidateHeaderControls(false);
      invalidateStatusSummary();
    }
    wasVisible = nextVisible;
    timeline.setVisible(nextVisible);
    workflows.setVisible(nextVisible);
    syncStatusControls();
    syncStatusSummary();
    syncHeight();
  };
  const unready = host.onReady((context) => {
    applyHostReady(context, document.documentElement);
    mobileWorkStatus = context.surface === 'status' && (context.device?.formFactor === 'phone' || context.device?.formFactor === 'tablet');
    const nextAnchor = context.features?.openSessionAnchor === true;
    const anchorChanged = nextAnchor !== supportsOpenSessionAnchor;
    supportsOpenSessionAnchor = nextAnchor;
    const nextSummarySupport = !statusSummaryUnsupported
      && context.features?.statusSummary === true;
    if (nextSummarySupport !== supportsStatusSummary) {
      supportsStatusSummary = nextSummarySupport;
      invalidateStatusSummary();
    }
    const nextSupportsControls = !statusControlsUnsupported && context.features?.statusControls === true;
    const controlsSupportChanged = nextSupportsControls !== supportsStatusControls;
    supportsStatusControls = nextSupportsControls;
    if (controlsSupportChanged) invalidateHeaderControls(ready);

    // SDK 2.11.1 installs the new status scope before dispatching onReady -> onDirectory -> onSession.
    // Reconcile both directory and session atomically BEFORE applying settings or rendering so
    // stale rows/workflows can never be published under the new scope and combined directory+session
    // switches never start a throwaway read for the previous session.
    const nextDirectory = context.directory;
    const nextSessionId = context.session?.id ?? null;
    const directoryChanged = ready && lastDirectory !== undefined && nextDirectory !== lastDirectory;
    const sessionChanged = ready && nextSessionId !== currentSessionId;
    if (directoryChanged || sessionChanged) {
      lastDirectory = nextDirectory;
      suppressStatusSummary = true;
      try {
        const nextSettings = parseTimelineSettings(context.settings);
        const locale = new Intl.Locale(context.locale || 'en');
        settings = nextSettings;
        if (locale.baseName !== times.locale || nextSettings.timeZone !== times.mode) {
          document.documentElement.dir = locale.language === 'ar' || locale.language === 'he' ? 'rtl' : 'ltr';
          times = timeFormats(locale.baseName, nextSettings.timeZone);
        }
        // Reconcile controller scopes before applying settings side effects so history-depth
        // increases or workflow re-enablement never read or subscribe against the previous session.
        if (directoryChanged) invalidateHeaderControls(true);
        invalidateStatusSummary();
        currentSessionId = nextSessionId;
        workflowRuns = [];
        if (directoryChanged) {
          timeline.reset(nextSessionId);
          timeline.setMaxAutoEarlierPages(nextSettings.autoLoadPages);
          workflows.reset(nextSettings.showWorkflows ? nextSessionId : null);
        } else {
          timeline.setSession(nextSessionId);
          timeline.setMaxAutoEarlierPages(nextSettings.autoLoadPages);
          workflows.setSession(nextSettings.showWorkflows ? nextSessionId : null);
        }
      } finally {
        suppressStatusSummary = false;
      }
      if (directoryChanged || controlsSupportChanged) syncStatusControls(true);
      syncStatusSummary();
      return;
    }

    applySettings(context.settings);
    const locale = new Intl.Locale(context.locale || 'en');
    if (locale.baseName !== times.locale) {
      document.documentElement.dir = locale.language === 'ar' || locale.language === 'he' ? 'rtl' : 'ltr';
      times = timeFormats(locale.baseName, settings.timeZone);
      render(false);
    } else if (anchorChanged && ready) {
      render(false);
    }
    if (!ready) {
      lastDirectory = nextDirectory;
      ready = true;
      setActiveSession(nextSessionId);
      resize.observe(root);
      onVisibility();
    } else {
      if (controlsSupportChanged) syncStatusControls(true);
      syncStatusSummary();
    }
  });
  const undirectory = host.onDirectory((directory) => {
    if (lastDirectory !== undefined && directory !== lastDirectory) {
      lastDirectory = directory;
      resetDirectoryScope();
      return;
    }
    lastDirectory = directory;
  });
  const unsettings = host.onSettings((next) => applySettings(next));
  const unsession = host.onSession((session) => setActiveSession(session?.id ?? null));
  const unlifecycle = host.onSessionLifecycle((event) => {
    if (disposed || !ready || document.hidden) return;
    const rows = view.kind === 'ready' ? view.rows : [];
    if (shouldRefreshForLifecycle(currentSessionId, rows, event)) {
      timeline.poke();
    }
  });
  document.addEventListener('visibilitychange', onVisibility);
  window.addEventListener('pageshow', onVisibility);
  window.addEventListener('pagehide', (event) => {
    wasVisible = false;
    timeline.setVisible(false);
    workflows.setVisible(false);
    if (event.persisted) return;
    disposed = true;
    timeline.dispose();
    workflows.dispose();
    for (const task of tasks.values()) task.dispose();
    tasks.clear();
    for (const card of workflowCards.values()) card.dispose();
    workflowCards.clear();
    resize.disconnect();
    document.removeEventListener('visibilitychange', onVisibility);
    window.removeEventListener('pageshow', onVisibility);
    uncontrol();
    undirectory();
    unready();
    unsettings();
    unsession();
    unlifecycle();
    refreshFallback.dispose();
    host.dispose();
  });
}

mountPanel();
