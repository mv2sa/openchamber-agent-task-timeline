export type TaskStatus = 'launching' | 'running' | 'completed' | 'failed' | 'cancelled' | 'unknown';

export type TimelineRow = {
  messageId: string;
  callId: string;
  agent: string | null;
  description: string | null;
  startedAt: number | null;
  childSessionId: string | null;
  status: TaskStatus;
};

export type TimelineSnapshot = {
  rows: TimelineRow[];
  nextCursor: string | null;
  messageIds: string[];
};
