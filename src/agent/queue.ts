import { hermitLevels } from './hermit-thinking.js';
/**
 * Message processing loop.
 *
 * Polls SQLite for pending messages, dispatches to pi agent, sends response
 * back to Discord. Enforces per-channel serial processing and global
 * concurrency limit.
 */

import { config, isResidentMode } from '../config.js';
import { logger } from '../logger.js';
import {
  channelsWithPending,
  claimMessages,
  claimNextMessage,
  clearPendingMessages,
  listPendingMessages,
  markMessageDone,
  markMessageFailed,
  markMessagesDone,
  markMessagesFailed,
  recoverStuckMessages,
  requeueMessages,
  logMessage,
  getAllChannels,
  getChannel,
  getQueuedMessage,
} from '../db.js';
import {
  acceptResidentRequests,
  type ConnectionDelivery,
  type DesiredAgentSettings,
  detachResidentAgents,
  type InvokeOptions,
  hasReloadingResidents,
  hasResidentAgent,
  nativeSteeringRunId,
  isResidentReloading,
  refreshResidentSettings,
  invokeAgent,
  readResumableResident,
  resumeResidentAgent,
  shutdownResidentAgents,
  stopResidentAgent,
  steerActiveAgent,
} from './invoke.js';
import type { ResidentPiRecord } from './resident-pi.js';
import { sendResponse, setTyping } from '../discord/client.js';
import { computeEffectiveChannelSettings } from './channel-settings.js';
import { hasCachedModelCatalog, refreshModelCatalog } from './model-catalog.js';
import {
  enqueueWebhookTerminal,
  enqueueWebhookTrace,
  flushWebhookTrace,
} from '../discord/webhook-monitor.js';
import { sanitizeTraceText } from './trace.js';
import type { QueuedMessage } from '../types.js';

/** Channels currently being processed (per-channel serial lock) */
const activeChannels = new Set<string>();
const activeTaskPromises = new Set<Promise<void>>();
const steeringTaskPromises = new Set<Promise<void>>();
const steeringTaskControllers = new Set<AbortController>();
const acceptedSteeringRows = new Map<string, Set<number>>();
const activeTaskControllers = new Map<number, AbortController>();
const activeChannelControllers = new Map<string, AbortController>();
const activeChannelGenerations = new Map<string, symbol>();

interface SteeringTask {
  generation: symbol;
  controller: AbortController;
  promise: Promise<void>;
}

const steeringTasksByChannel = new Map<string, SteeringTask>();

let running = false;
let taskResourcesAvailable = true;
let connectionDeliveryController = new AbortController();
let pollTimer: NodeJS.Timeout | undefined;
let stopPromise: Promise<void> | null = null;

export function isChannelProcessing(jid: string): boolean {
  const channel = getChannel(jid);
  return activeChannels.has(jid) || Boolean(channel && hasResidentAgent(channel.folder));
}

export function abortChannelTask(jid: string): { aborted: boolean; cleared: number } {
  const controller = activeChannelControllers.get(jid);
  const channel = getChannel(jid);
  const residentStopped = Boolean(channel && stopResidentAgent(channel.folder));
  const aborted = Boolean(controller) || residentStopped;
  if (controller) {
    controller.abort();
  }
  const cleared = clearPendingMessages(jid);
  return { aborted, cleared };
}

export function startProcessingLoop(): void {
  if (running) return;

  running = true;
  taskResourcesAvailable = true;
  connectionDeliveryController = new AbortController();
  stopPromise = null;

  const resident = isResidentMode();
  const residents = resident ? findResumableResidents() : [];
  // Recover any messages stuck in 'processing' from a previous crash. Rows a
  // still-running resident Pi owns are continued instead.
  const recovered = recoverStuckMessages(residents.flatMap((resident) => resident.ownedRows));
  if (recovered > 0) {
    logger.info({ count: recovered }, 'Recovered stuck messages');
  }
  if (resident) acceptResidentRequests();
  for (const found of residents) resumeResident(found);

  schedulePoll(0);
}

/** Queue state persisted with a resident Pi request (see snapshotRequest). */
interface ResidentRequestState {
  rowid: number;
  lastAttemptedText: string;
  lastDeliverySucceeded: boolean;
  hadLiveDeliveryFailure: boolean;
}

interface ResumableResident {
  jid: string;
  folder: string;
  record: ResidentPiRecord;
  request?: ResidentRequestState;
  ownedRows: number[];
}

function findResumableResidents(): ResumableResident[] {
  const residents: ResumableResident[] = [];
  for (const channel of getAllChannels()) {
    const record = readResumableResident(channel.folder, (lost) => {
      for (const steer of lost.snapshot?.steering ?? []) {
        if (steer.native)
          failNativeSteeringRows(
            steer.rowids.filter((id) => getQueuedMessage(id)?.status === 'processing'),
          );
      }
    });
    if (!record) continue;
    // A DB commit may precede the next file checkpoint. Never overwrite a
    // terminal row or reapply a previously committed decline.
    if (record.snapshot) {
      record.snapshot.steering = record.snapshot.steering.filter((steer) =>
        steer.rowids.every((id) => getQueuedMessage(id)?.status === 'processing'),
      );
    }
    const request = (record.snapshot?.request?.queue ?? undefined) as
      ResidentRequestState | undefined;
    const steeringRows = (record.snapshot?.steering ?? []).flatMap((steer) => steer.rowids);
    residents.push({
      jid: channel.jid,
      folder: channel.folder,
      record,
      request,
      ownedRows: [...(request ? [request.rowid] : []), ...steeringRows],
    });
  }
  return residents;
}

function resumeResident(resident: ResumableResident): void {
  const { jid, record, request } = resident;
  const steeringRows = (record.snapshot?.steering ?? []).flatMap((steer) => steer.rowids);
  const row = request ? getQueuedMessage(request.rowid) : undefined;
  if (!request || !row) {
    void resumeResidentAgent(resident.folder, record, {
      resolveSettings: channelSettingsResolver(jid),
      connectionDelivery: connectionDeliveryFor(jid),
      steeringConsumed: (rowids) => markSteeringRowsConsumed(jid, rowids),
      steeringUnconsumed: failNativeSteeringRows,
      steeringDeclined: requeueMessages,
    });
    logger.info({ jid, hostPid: record.hostPid }, 'Resident Pi reattached (idle)');
    return;
  }
  if (steeringRows.length > 0) acceptedSteeringRows.set(jid, new Set(steeringRows));
  logger.info(
    { jid, rowid: row.rowid, hostPid: record.hostPid },
    'Resident Pi reattached with request in progress',
  );
  startChannelTask(jid, row, { record, state: request });
}

export function stopProcessingLoop(opts: { timeoutMs?: number } = {}): Promise<void> {
  if (stopPromise) {
    return stopPromise;
  }

  running = false;
  clearPollTimer();

  const timeoutMs = opts.timeoutMs ?? config.shutdownTimeoutMs;
  // Resident Pis keep running across a Gateway restart: hand them over first so
  // their requests resolve as detached, then drain what remains.
  const resident = isResidentMode();
  const handOver = resident ? detachResidentAgents(timeoutMs) : Promise.resolve();
  stopPromise = handOver
    .then(() => drainActiveTasks(timeoutMs))
    .finally(async () => {
      connectionDeliveryController.abort();
      if (!resident) await shutdownResidentAgents();
      taskResourcesAvailable = false;
    });
  return stopPromise;
}

function schedulePoll(delayMs = config.pollInterval): void {
  if (!running || pollTimer) return;

  pollTimer = setTimeout(() => {
    pollTimer = undefined;
    poll();
  }, delayMs);
}

function clearPollTimer(): void {
  if (!pollTimer) return;
  clearTimeout(pollTimer);
  pollTimer = undefined;
}

function poll(): void {
  if (!running) return;

  try {
    if (config.piRpcPersistent) refreshResidentSettings();
    dispatch();
  } catch (err: any) {
    logger.error({ err: err.message }, 'Poll error');
  } finally {
    schedulePoll();
  }
}

function dispatch(): void {
  for (const jid of channelsWithPending()) {
    const folder = config.piRpcPersistent && getChannel(jid)?.folder;
    const nativeRunId = folder && nativeSteeringRunId(folder);
    // A restored ACK can own the FIFO head even during an ordinary request.
    if (nativeRunId === null) continue;
    if (activeChannels.has(jid)) {
      dispatchSteeringMessage(jid);
      continue;
    }
    // Hold the channel through attachment preparation, the guarded ACK and
    // the row commit even if Pi goes idle between polls.
    if (steeringTasksByChannel.has(jid)) continue;
    if (nativeRunId) {
      dispatchSteeringMessage(jid, nativeRunId);
      continue;
    }
    if (activeTaskPromises.size >= config.maxConcurrency) continue;
    if (hasReloadingResidents()) {
      const folder = getChannel(jid)?.folder;
      if (folder && isResidentReloading(folder)) continue;
    }

    const msg = claimNextMessage(jid);
    if (!msg) continue;
    startChannelTask(jid, msg);
  }
}

/** Run one queue row on this channel, holding the channel's serial lock. */
function startChannelTask(jid: string, msg: QueuedMessage, resume?: ResumeRequest): void {
  {
    const controller = new AbortController();
    const generation = Symbol(jid);
    activeChannels.add(jid);
    activeTaskControllers.set(msg.rowid, controller);
    activeChannelControllers.set(jid, controller);
    activeChannelGenerations.set(jid, generation);

    const taskPromise = processMessage(
      jid,
      msg.rowid,
      msg.sender_name,
      msg.content,
      controller.signal,
      msg.attachments,
      resume,
    ).finally(async () => {
      const steeringTask = steeringTasksByChannel.get(jid);
      if (steeringTask?.generation === generation) {
        steeringTask.controller.abort();
        await steeringTask.promise;
      }

      if (activeChannelGenerations.get(jid) === generation) {
        activeChannels.delete(jid);
        activeChannelControllers.delete(jid);
        activeChannelGenerations.delete(jid);
      }
      activeTaskControllers.delete(msg.rowid);
      activeTaskPromises.delete(taskPromise);

      if (running) schedulePoll(0);
    });

    activeTaskPromises.add(taskPromise);
  }
}

function dispatchSteeringMessage(jid: string, nativeRunId?: string): void {
  if (steeringTasksByChannel.has(jid)) return;

  const channel = getChannel(jid);
  if (nativeRunId && channel) {
    activeChannelGenerations.set(jid, Symbol(jid));
    activeChannelControllers.set(jid, new AbortController());
  }
  const generation = activeChannelGenerations.get(jid);
  const parentController = activeChannelControllers.get(jid);
  if (!channel || !generation || !parentController) return;

  const controller = new AbortController();
  const abortFromParent = () => controller.abort();
  if (parentController.signal.aborted) controller.abort();
  else parentController.signal.addEventListener('abort', abortFromParent, { once: true });

  steeringTaskControllers.add(controller);
  const taskPromise = processSteeringMessages(
    jid,
    channel.folder,
    generation,
    parentController.signal,
    controller.signal,
    nativeRunId,
  )
    .catch((err: any) => {
      logger.error({ jid, err: err.message }, 'Steering batch task failed');
    })
    .finally(() => {
      parentController.signal.removeEventListener('abort', abortFromParent);
      if (steeringTasksByChannel.get(jid) === steeringTask) {
        steeringTasksByChannel.delete(jid);
        if (nativeRunId) {
          activeChannelGenerations.delete(jid);
          activeChannelControllers.delete(jid);
        }
      }
      steeringTaskControllers.delete(controller);
      steeringTaskPromises.delete(taskPromise);
      if (running) schedulePoll(0);
    });
  const steeringTask: SteeringTask = { generation, controller, promise: taskPromise };
  steeringTasksByChannel.set(jid, steeringTask);
  steeringTaskPromises.add(taskPromise);
}

interface PreparedSteeringBatch {
  messages: QueuedMessage[];
  prompt: string;
  attachments: string | null;
}

async function processSteeringMessages(
  jid: string,
  channelFolder: string,
  generation: symbol,
  parentSignal: AbortSignal,
  signal: AbortSignal,
  nativeRunId?: string,
): Promise<void> {
  if (signal.aborted || !isCurrentGeneration(jid, generation)) return;

  const candidates = listPendingMessages(jid, config.steerBatchMaxMessages);
  const prepared = prepareSteeringBatch(candidates);
  if (!prepared) return;
  if (prepared.messages.length === 0) {
    const oversized = candidates[0];
    if (oversized && isCurrentGeneration(jid, generation)) {
      markMessagesFailed([oversized.rowid]);
      logger.warn({ jid, rowid: oversized.rowid }, 'Steering message exceeds batch limits');
      await sendResponse(jid, '⚠️ Steer message exceeds the configured batch limits.', signal);
    }
    return;
  }

  const rowids = prepared.messages.map((message) => message.rowid);
  if (!isCurrentGeneration(jid, generation) || signal.aborted || !claimMessages(rowids)) return;

  let finishProcessing!: () => void;
  const processingComplete = new Promise<void>((resolve) => {
    finishProcessing = resolve;
  });
  try {
    let consumed = false;
    const accepted = await steerActiveAgent(channelFolder, prepared.prompt, {
      attachments: prepared.attachments,
      signal,
      processingComplete,
      rowids,
      nativeRunId,
      onUnconsumed: nativeRunId ? () => failNativeSteeringRows(rowids) : undefined,
      onConsumed: () => {
        if (!taskResourcesAvailable || signal.aborted) return;
        markSteeringRowsConsumed(jid, rowids);
        consumed = true;
      },
    });
    if (!accepted) {
      settleInactiveSteeringBatch(jid, generation, rowids, parentSignal);
      return;
    }

    if (!consumed && (!isCurrentGeneration(jid, generation) || signal.aborted)) {
      settleInactiveSteeringBatch(jid, generation, rowids, parentSignal, true);
      return;
    }

    for (const message of prepared.messages) logMessage(jid, 'user', message.content);
    if (!consumed && !nativeRunId) {
      const rows = acceptedSteeringRows.get(jid) || new Set<number>();
      for (const rowid of rowids) rows.add(rowid);
      acceptedSteeringRows.set(jid, rows);
    }
    logger.info(
      { jid, rowids, count: prepared.messages.length, len: prepared.prompt.length },
      'Messages steered into active run as one batch',
    );
  } catch (err: any) {
    if (signal.aborted || !isCurrentGeneration(jid, generation)) {
      settleInactiveSteeringBatch(jid, generation, rowids, parentSignal, true);
      return;
    }
    markMessagesFailed(rowids);
    logger.warn({ jid, rowids, err: err.message }, 'Failed to steer message batch into active run');
    await sendResponse(jid, `⚠️ Steer failed: ${err.message?.slice(0, 250)}`, signal);
  } finally {
    finishProcessing();
  }
}

function failNativeSteeringRows(rowids: number[]): void {
  if (taskResourcesAvailable) markMessagesFailed(rowids);
}

function markSteeringRowsConsumed(jid: string, rowids: number[]): void {
  if (!taskResourcesAvailable) return;
  markMessagesDone(rowids);
  const acceptedRows = acceptedSteeringRows.get(jid);
  for (const rowid of rowids) acceptedRows?.delete(rowid);
  logger.info({ jid, rowids, count: rowids.length }, 'Steering batch consumed by Pi');
}

function settleInactiveSteeringBatch(
  jid: string,
  generation: symbol,
  rowids: readonly number[],
  parentSignal: AbortSignal,
  possiblyAccepted = false,
): void {
  if (!taskResourcesAvailable) return;
  // A retained Pi can consume input after its request slot is released. Only
  // definitely-unsent batches may return to pending, including late replies.
  if (
    (config.piRpcPersistent && possiblyAccepted) ||
    parentSignal.aborted ||
    !isCurrentGeneration(jid, generation)
  ) {
    markMessagesFailed(rowids);
  } else {
    requeueMessages(rowids);
  }
}

function isCurrentGeneration(jid: string, generation: symbol): boolean {
  return activeChannelGenerations.get(jid) === generation;
}

function prepareSteeringBatch(candidates: QueuedMessage[]): PreparedSteeringBatch | undefined {
  if (candidates.length === 0) return undefined;

  const messages: QueuedMessage[] = [];
  const segments: string[] = [];
  const attachments: unknown[] = [];
  let promptChars = 0;
  let attachmentBytes = 0;

  for (const message of candidates) {
    const segment = `[Discord user: ${message.sender_name}]\n${message.content}`;
    const parsedAttachments = parseSteeringAttachments(message);
    const nextPromptLength =
      promptChars + segment.length + (segments.length > 0 ? '\n\n---\n\n'.length : 0);
    const nextAttachmentBytes = attachmentBytes + parsedAttachments.bytes;
    if (
      nextPromptLength > config.steerBatchMaxPromptChars ||
      nextAttachmentBytes > config.steerBatchMaxAttachmentBytes
    ) {
      break;
    }
    messages.push(message);
    segments.push(segment);
    attachments.push(...parsedAttachments.values);
    promptChars = nextPromptLength;
    attachmentBytes = nextAttachmentBytes;
  }

  return {
    messages,
    prompt: segments.join('\n\n---\n\n'),
    attachments: attachments.length > 0 ? JSON.stringify(attachments) : null,
  };
}

function parseSteeringAttachments(message: QueuedMessage): { values: unknown[]; bytes: number } {
  if (!message.attachments) return { values: [], bytes: 0 };
  try {
    const attachments: unknown = JSON.parse(message.attachments);
    if (!Array.isArray(attachments)) return { values: [], bytes: 0 };
    return {
      values: attachments,
      bytes: attachments.reduce(
        (total, attachment) =>
          total +
          (typeof attachment === 'object' &&
          attachment !== null &&
          'size' in attachment &&
          typeof attachment.size === 'number' &&
          Number.isFinite(attachment.size) &&
          attachment.size > 0
            ? attachment.size
            : 0),
        0,
      ),
    };
  } catch (err: any) {
    logger.warn({ rowid: message.rowid, err: err.message }, 'Ignoring malformed steer attachments');
    return { values: [], bytes: 0 };
  }
}

async function drainActiveTasks(timeoutMs: number): Promise<void> {
  if (activeTaskPromises.size === 0 && steeringTaskPromises.size === 0) {
    return;
  }

  const initialDrain = Promise.allSettled([...activeTaskPromises, ...steeringTaskPromises]);
  const drainedGracefully = await waitForPromise(initialDrain, timeoutMs);
  if (drainedGracefully) {
    return;
  }

  logger.warn(
    { timeoutMs, activeTasks: activeTaskPromises.size },
    'Shutdown timeout reached; aborting in-flight message processing',
  );

  for (const controller of activeTaskControllers.values()) controller.abort();
  for (const controller of steeringTaskControllers) controller.abort();

  if (activeTaskPromises.size > 0 || steeringTaskPromises.size > 0) {
    // Direct Pi processes receive bounded stop escalation (descendants unconfirmed). Give close handlers
    // a separate hard deadline, then quarantine any unexpectedly stuck task so
    // it cannot touch Discord or SQLite after gateway teardown.
    const finalDrain = Promise.allSettled([...activeTaskPromises, ...steeringTaskPromises]);
    const forceDrainMs = Math.max(2000, Math.min(timeoutMs, 5000));
    if (!(await waitForPromise(finalDrain, forceDrainMs))) {
      taskResourcesAvailable = false;
      logger.error(
        {
          forceDrainMs,
          activeTasks: activeTaskPromises.size,
          steeringTasks: steeringTaskPromises.size,
        },
        'Forced shutdown deadline reached; quarantining unfinished task continuations',
      );
    }
  }
}

async function waitForPromise(promise: Promise<unknown>, timeoutMs: number): Promise<boolean> {
  if (timeoutMs === 0) {
    return false;
  }

  let timer: NodeJS.Timeout | undefined;

  try {
    await Promise.race([
      promise,
      new Promise((resolve) => {
        timer = setTimeout(resolve, timeoutMs);
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }

  return activeTaskPromises.size === 0 && steeringTaskPromises.size === 0;
}

interface ResumeRequest {
  record: ResidentPiRecord;
  state: ResidentRequestState;
}

/** The channel's saved model/thinking/cwd, read when Pi needs them. */
function channelSettingsResolver(jid: string): () => DesiredAgentSettings {
  return () => {
    const latest = getChannel(jid);
    if (!latest) throw new Error('Channel disappeared before admission');
    const desired = computeEffectiveChannelSettings(latest);
    return {
      model: desired.modelInfo?.ref || desired.rawModelRef || undefined,
      thinking: desired.hasManagedThinking ? desired.effectiveThinking : undefined,
      cwd: desired.effectiveCwd,
    };
  };
}

/** Connection-scoped delivery for a resident Pi; shared by new and reattached connections. */
function connectionDeliveryFor(jid: string): ConnectionDelivery {
  return {
    onAssistantMessage: async (text, connectionSignal) => {
      connectionSignal = AbortSignal.any([connectionSignal, connectionDeliveryController.signal]);
      if (!taskResourcesAvailable || connectionSignal.aborted) return;
      const sent = await sendResponse(jid, text, connectionSignal);
      if (!taskResourcesAvailable || connectionSignal.aborted) return;
      if (!sent) throw new Error('Could not deliver background assistant message to Discord');
      logMessage(jid, 'assistant', text);
    },
    onTraceEvent: (text) => {
      if (taskResourcesAvailable) enqueueWebhookTrace(jid, text);
    },
    onError: async (error, connectionSignal) => {
      connectionSignal = AbortSignal.any([connectionSignal, connectionDeliveryController.signal]);
      if (!taskResourcesAvailable || connectionSignal.aborted) return;
      enqueueWebhookTerminal(jid, `RPC interrupted: ${sanitizeTraceText(error)}`);
      await sendResponse(
        jid,
        `⚠️ Agent connection error: ${error.slice(0, 300)}`,
        connectionSignal,
      );
    },
  };
}

async function processMessage(
  jid: string,
  rowid: number,
  senderName: string,
  content: string,
  signal: AbortSignal,
  attachments?: string | null,
  resume?: ResumeRequest,
): Promise<void> {
  if (!taskResourcesAvailable) return;
  const channel = getChannel(jid);
  if (!channel) {
    logger.warn({ jid }, 'Channel disappeared during processing');
    markMessageFailed(rowid);
    return;
  }

  logger.info({ jid, senderName, len: content.length }, 'Processing message');

  const typingLoop = createTypingLoop(jid, signal);
  let settleRow = () => {};
  const rowSettled = new Promise<void>((done) => {
    settleRow = done;
  });

  try {
    const prompt = `[Discord user: ${senderName}]\n${content}`;
    // Legacy requests are not retried for settings admission. Preserve their
    // original logging policy even when Pi input hooks transform the prompt.
    const logOnConsumption = config.piRpcPersistent;
    if (!logOnConsumption) logMessage(jid, 'user', content);

    const cwd = channel.cwdOverride || config.piCwd;
    // Startup warms catalogs without blocking Discord. A queued turn needing
    // model-specific thinking must not run before that asynchronous warm-up.
    if (
      !resume &&
      (channel.modelOverride || config.piModel) &&
      (channel.thinkingOverride || config.piThinking) &&
      !hasCachedModelCatalog(cwd)
    ) {
      // The shared catalog refresh may continue for other callers, but a
      // stopped turn must release its channel lock without waiting for Pi's
      // subprocess timeout.
      let onAbort: (() => void) | undefined;
      const aborted = new Promise<void>((resolve) => {
        if (signal.aborted) resolve();
        else {
          onAbort = resolve;
          signal.addEventListener('abort', onAbort, { once: true });
        }
      });
      try {
        await Promise.race([refreshModelCatalog({ cwd }), aborted]);
      } finally {
        if (onAbort) signal.removeEventListener('abort', onAbort);
      }
      if (signal.aborted || !taskResourcesAvailable) {
        markMessageFailed(rowid);
        return;
      }
    }
    const effective = computeEffectiveChannelSettings(channel);

    const levels = hermitLevels(effective.modelInfo?.ref || effective.rawModelRef);
    if (
      !resume &&
      levels &&
      effective.hasManagedThinking &&
      !levels.includes(effective.requestedThinking)
    ) {
      const legacyOff = effective.requestedThinking === 'off' && levels.length > 0;
      await sendResponse(
        jid,
        `⚠️ ${effective.displayModel} does not support ${effective.requestedThinking}. ${legacyOff ? 'Using the model default.' : 'Choose another /pi thinking level.'}`,
        signal,
      );
      if (!legacyOff) {
        markMessageFailed(rowid);
        return;
      }
    }
    let lastAttemptedText = resume?.state.lastAttemptedText ?? '';
    let lastDeliverySucceeded = resume?.state.lastDeliverySucceeded ?? false;
    let hadLiveDeliveryFailure = resume?.state.hadLiveDeliveryFailure ?? false;
    const requestOptions: InvokeOptions = {
      model: effective.rawModelRef || undefined,
      thinking: effective.hasManagedThinking ? effective.effectiveThinking : undefined,
      cwd: effective.effectiveCwd,
      resolveSettings: channelSettingsResolver(jid),
      signal,
      attachments,
      connectionDelivery: config.piRpcPersistent ? connectionDeliveryFor(jid) : undefined,
      rowSettled,
      snapshotRequest: (): ResidentRequestState => ({
        rowid,
        lastAttemptedText,
        lastDeliverySucceeded,
        hadLiveDeliveryFailure,
      }),
      onInputConsumed: logOnConsumption
        ? () => {
            if (taskResourcesAvailable && !signal.aborted) logMessage(jid, 'user', content);
          }
        : undefined,
      onAssistantMessage: async (text: string) => {
        lastAttemptedText = text;
        lastDeliverySucceeded = await sendResponse(jid, text, signal);
        if (!taskResourcesAvailable || signal.aborted) {
          throw new Error('Discord delivery aborted');
        }
        if (!lastDeliverySucceeded) {
          hadLiveDeliveryFailure = true;
          throw new Error('Could not deliver live assistant message to Discord');
        }
        logMessage(jid, 'assistant', text);
      },
      onNotice: async (text: string) => {
        await sendResponse(jid, text, signal);
      },
      onTraceEvent: (text: string) => enqueueWebhookTrace(jid, text),
    };
    const result = resume
      ? await resumeResidentAgent(channel.folder, resume.record, {
          ...requestOptions,
          connectionDelivery: connectionDeliveryFor(jid),
          steeringConsumed: (rowids) => markSteeringRowsConsumed(jid, rowids),
          steeringUnconsumed: failNativeSteeringRows,
          steeringDeclined: (rowids) => {
            if (!taskResourcesAvailable) return;
            // The request finalizer must not fail these definitely unsent rows.
            const accepted = acceptedSteeringRows.get(jid);
            for (const id of rowids) accepted?.delete(id);
            requeueMessages(rowids);
          },
        })
      : await invokeAgent(channel.folder, prompt, requestOptions);

    if (!taskResourcesAvailable) return;
    if (result.detached) {
      // Gateway restart: the resident Pi keeps this row; the next Gateway finishes it.
      logger.info({ jid, rowid }, 'Request handed over to the next Gateway');
      return;
    }
    if (signal.aborted) {
      markMessageFailed(rowid);
      finalizeSteeringRows(jid, 'failed');
      logger.info({ jid, rowid }, 'Message abandoned: shutdown interrupted processing');
      return;
    }

    if (result.pending) {
      // Only a proven pre-accept rejection can restore this exact row. No
      // accepted/uncertain prompt or steering is ever replayed here.
      requeueMessages([rowid]);
      return;
    }
    if (result.ok) {
      enqueueWebhookTerminal(
        jid,
        result.parked && !result.text
          ? 'Parent parked: waiting for async completion'
          : `Final response (${result.workOutcome || 'agent idle'}): ${sanitizeTraceText(result.text, 60_000)}`,
      );
      // Any rows left here were accepted but never observed as user messages.
      // A retained Pi may still consume accepted input: do not replay it.
      // Legacy connections are already closed and retain their requeue policy.
      finalizeSteeringRows(jid, config.piRpcPersistent ? 'failed' : 'pending');

      // A parked parent has no reply yet; the async completion notice resumes it
      // and its reply is delivered through the retained connection.
      if (result.parked && !result.text) {
        if (hadLiveDeliveryFailure) {
          markMessageFailed(rowid);
          await sendResponse(
            jid,
            '⚠️ One or more intermediate assistant messages could not be delivered.',
            signal,
          );
          if (!taskResourcesAvailable || signal.aborted) return;
          logger.warn({ jid }, 'Agent parked with missing live Discord messages');
          return;
        }
        markMessageDone(rowid);
        logger.info({ jid }, 'Message processed: parent parked awaiting async completion');
        return;
      }

      // Every RPC assistant message is delivered at message_end. Send a fallback
      // only when the callback was never attempted; retrying a partially sent
      // multi-chunk message would duplicate its earlier Discord chunks.
      if (lastAttemptedText === result.text && !lastDeliverySucceeded) {
        markMessageFailed(rowid);
        logger.warn({ jid }, 'Final assistant message was only partially delivered to Discord');
        return;
      }
      if (lastAttemptedText !== result.text) {
        const sent = await sendResponse(jid, result.text, signal);
        if (!taskResourcesAvailable || signal.aborted) return;
        if (!sent) {
          markMessageFailed(rowid);
          logger.warn({ jid }, 'Agent response generated but could not be delivered to Discord');
          return;
        }
        logMessage(jid, 'assistant', result.text);
      }

      if (hadLiveDeliveryFailure) {
        markMessageFailed(rowid);
        await sendResponse(
          jid,
          '⚠️ One or more intermediate assistant messages could not be delivered.',
          signal,
        );
        if (!taskResourcesAvailable || signal.aborted) return;
        logger.warn({ jid }, 'Agent completed with missing live Discord messages');
        return;
      }

      markMessageDone(rowid);
      logger.info({ jid, responseLen: result.text.length }, 'Message processed');
      return;
    }

    finalizeSteeringRows(jid, config.piRpcPersistent ? 'failed' : 'pending');
    enqueueWebhookTerminal(
      jid,
      `Agent interrupted: ${sanitizeTraceText(result.error || 'unknown error')}`,
    );
    const errMsg = `⚠️ Agent error: ${result.error?.slice(0, 300) || 'unknown error'}`;
    await sendResponse(jid, errMsg, signal);
    if (!taskResourcesAvailable || signal.aborted) return;
    markMessageFailed(rowid);
    logger.warn({ jid, error: result.error }, 'Agent returned error');
  } catch (err: any) {
    if (!taskResourcesAvailable) return;
    if (signal.aborted) {
      finalizeSteeringRows(jid, 'failed');
      markMessageFailed(rowid);
      logger.info({ jid, rowid }, 'Message abandoned: shutdown interrupted processing');
      return;
    }

    logger.error({ jid, err: err.message }, 'processMessage failed');
    finalizeSteeringRows(jid, signal.aborted || config.piRpcPersistent ? 'failed' : 'pending');
    markMessageFailed(rowid);
    try {
      await sendResponse(jid, `⚠️ Internal error: ${err.message?.slice(0, 200)}`, signal);
    } catch {
      // Nothing else to do here.
    }
  } finally {
    settleRow();
    try {
      await flushWebhookTrace(jid);
    } catch (err: any) {
      logger.warn(
        { jid, err: err.message },
        'Failed to flush webhook trace after message processing',
      );
    }
    await typingLoop.stop();
  }
}

function finalizeSteeringRows(jid: string, status: 'done' | 'failed' | 'pending'): void {
  const rowids = [...(acceptedSteeringRows.get(jid) || [])];
  if (status === 'done') markMessagesDone(rowids);
  else if (status === 'failed') markMessagesFailed(rowids);
  else requeueMessages(rowids);
  acceptedSteeringRows.delete(jid);
}

function createTypingLoop(jid: string, signal: AbortSignal): { stop: () => Promise<void> } {
  let typingAlive = true;
  let cancelTypingDelay = () => {};

  const loop = (async () => {
    while (typingAlive) {
      await setTyping(jid, signal);
      if (!typingAlive) break;

      const delay = cancellableSleep(8000);
      cancelTypingDelay = delay.cancel;
      await delay.promise;
      cancelTypingDelay = () => {};
    }
  })();

  return {
    stop: async () => {
      typingAlive = false;
      cancelTypingDelay();
      await loop;
    },
  };
}

function cancellableSleep(ms: number): { promise: Promise<void>; cancel: () => void } {
  let finished = false;
  let timer: NodeJS.Timeout | undefined;
  let resolvePromise: () => void = () => {};

  const promise = new Promise<void>((resolve) => {
    resolvePromise = () => {
      if (finished) return;
      finished = true;
      if (timer) clearTimeout(timer);
      resolve();
    };

    timer = setTimeout(resolvePromise, ms);
  });

  return {
    promise,
    cancel: resolvePromise,
  };
}
