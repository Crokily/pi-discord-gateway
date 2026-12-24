/** Supported pi thinking levels */
export const THINKING_LEVELS = ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'] as const;
export type ThinkingLevel = (typeof THINKING_LEVELS)[number];

/** A registered channel the gateway will respond in */
export interface RegisteredChannel {
  jid: string;
  name: string;
  folder: string;
  requiresTrigger: boolean;
  isMain: boolean;
  modelOverride: string;
  thinkingOverride: ThinkingLevel | '';
  cwdOverride: string;
}

/** Queued message row from SQLite */
export interface QueuedMessage {
  rowid: number;
  channel_jid: string;
  sender: string;
  sender_name: string;
  content: string;
  timestamp: string;
  status: 'pending' | 'processing' | 'done' | 'failed';
  /** JSON array of attachment metadata, or null */
  attachments: string | null;
}

/** Agent invocation result */
export interface AgentResult {
  ok: boolean;
  text: string;
  error?: string;
  /** Definitively not accepted by Pi; preserve the existing queue row for later admission. */
  pending?: boolean;
  workOutcome?: 'completed' | 'cancelled' | 'waiting' | 'blocked';
  /** Parent parked after an async launch; completion arrives as a later native notice. */
  parked?: boolean;
  /** Gateway is shutting down; the resident Pi keeps the request and the next Gateway resumes it. */
  detached?: boolean;
}
