import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import { afterEach, expect, it, vi } from 'vitest';

// Resident Pis run behind the real pi-host (src/agent/pi-host.ts via tsx) and a
// protocol fixture standing in for `pi --mode rpc`.

const mocks = vi.hoisted(() => ({ send: vi.fn().mockResolvedValue(true) }));
vi.mock('../src/discord/client.js', () => ({
  sendResponse: mocks.send,
  setTyping: vi.fn().mockResolvedValue(undefined),
}));
vi.mock('../src/discord/webhook-monitor.js', () => ({
  enqueueWebhookTrace: vi.fn(),
  enqueueWebhookTerminal: vi.fn(),
  flushWebhookTrace: vi.fn().mockResolvedValue(undefined),
}));

const previousEnv = { ...process.env };
const roots: string[] = [];
const hostPids = new Set<number>();

afterEach(() => {
  for (const pid of hostPids) {
    try {
      process.kill(pid, 'SIGTERM');
    } catch {
      // Already gone.
    }
  }
  hostPids.clear();
  for (const key of Object.keys(process.env)) if (!(key in previousEnv)) delete process.env[key];
  Object.assign(process.env, previousEnv);
  vi.resetModules();
  mocks.send.mockClear();
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

/**
 * Pi RPC fixture: a prompt containing "slow" waits for <root>/release before replying;
 * "progress" first posts an agy progress notice; "exit" exits after replying; "reject"
 * answers the prompt with success:false after <root>/release; "park" parks the run and
 * continues natively after <root>/continue, finishing after <root>/release.
 */
function writeFixturePi(root: string, name: string): string {
  const bin = join(root, name);
  writeFileSync(
    bin,
    `#!/usr/bin/env node
const { appendFileSync, existsSync, rmSync } = require('node:fs');
const { basename, join } = require('node:path');
const root = ${JSON.stringify(root)};
const me = basename(process.argv[1]);
if (!process.argv.includes('rpc')) process.exit(0);
appendFileSync(join(root, 'starts'), me + ':' + process.pid + '\\n');
const send = (value) => process.stdout.write(JSON.stringify(value) + '\\n');
let run = 0;
const modelAt = process.argv.indexOf('--model');
const ref = modelAt === -1 ? '' : process.argv[modelAt + 1];
let model = ref ? { provider: ref.split('/')[0], id: ref.split('/').slice(1).join('/') } : undefined;
let revision = 0;
const waitFor = (file, then) => {
  const timer = setInterval(() => {
    if (!existsSync(join(root, file))) return;
    clearInterval(timer);
    rmSync(join(root, file));
    then();
  }, 20);
};
const assistant = (text) =>
  send({ type: 'message_end', message: { role: 'assistant', content: [{ type: 'text', text }], stopReason: 'stop' } });
const reply = (message) => {
  const runId = 'run-' + ++run;
  send({ type: 'agent_start', runId });
  send({ type: 'message_start', message: { role: 'user', content: message } });
  if (message.includes('park')) {
    send({ type: 'tool_execution_end', isError: false, result: { terminate: true, park: true } });
    send({ type: 'agent_settled', runId });
    return waitFor('continue', () => {
      const next = 'run-' + ++run;
      send({ type: 'agent_start', runId: next });
      send({ type: 'message_start', message: { role: 'assistant', content: [] } });
      appendFileSync(join(root, 'continuing'), '1');
      waitFor('release', () => {
        assistant('continued from ' + me);
        send({ type: 'agent_settled', runId: next });
      });
    });
  }
  if (message.includes('progress')) {
    send({ type: 'extension_ui_request', method: 'notify', message: '[agy-progress] working' });
  }
  const finish = () => {
    assistant('reply(' + message.split('\\n').at(-1) + ') from ' + me);
    send({ type: 'agent_settled', runId });
    if (message.includes('exit')) setTimeout(() => process.exit(0), 20);
  };
  if (!message.includes('slow')) return finish();
  waitFor('release', finish);
};
let buffer = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (chunk) => {
  buffer += chunk;
  let i;
  while ((i = buffer.indexOf('\\n')) !== -1) {
    const command = JSON.parse(buffer.slice(0, i));
    buffer = buffer.slice(i + 1);
    appendFileSync(join(root, 'commands'), JSON.stringify(command) + '\\n');
    if (command.type === 'prompt' && command.message.includes('reject')) {
      waitFor('release', () =>
        send({ type: 'response', id: command.id, command: 'prompt', success: false, error: 'hook failed' }),
      );
      continue;
    }
    if (command.type === 'steer') {
      if (command.message.includes('held-progress'))
        send({ type: 'extension_ui_request', method: 'notify', message: '[agy-progress] still working' });
      if (command.message.includes('early') || (command.message.includes('identical') && command.expectedRunId === 'run-3'))
        send({type:'steering_consumed', message:command.message});
      waitFor('ack-steer', () => {
        if (command.message.includes('expired')) send({type:'padding', text:'x'.repeat(512 * 1024)});
        if (command.message.includes('consume')) send({type:'steering_consumed', message:command.message});
        const data = command.message.includes('decline') ? {accepted:false, reason:'run_not_accepting'} : {accepted:true};
        send({type:'response', id:command.id, command:'steer', success:true, data});
      });
      continue;
    }
    if (command.type === 'set_runtime_settings') {
      model = { provider: command.provider, id: command.modelId };
      revision++;
    }
    send({
      type: 'response',
      id: command.id,
      command: command.type,
      success: true,
      data: {
        accepted: true,
        applied: true,
        sessionId: 'fixture',
        pendingMessageCount: 0,
        capabilities: { guardedSteer: 1, guardedSettings: 1 },
        settingsRevision: revision,
        model,
      },
    });
    if (command.type === 'prompt') reply(command.message);
  }
});
process.stdin.on('end', () => setTimeout(() => process.exit(0), 50));
`,
  );
  chmodSync(bin, 0o755);
  return bin;
}

function setupEnv(root: string, piBin: string, configFile?: string) {
  Object.assign(process.env, {
    PIDG_CONFIG: configFile ?? join(root, 'missing-config.env'),
    DB_PATH: join(root, 'gateway.db'),
    SESSIONS_DIR: join(root, 'sessions'),
    PI_RPC_PERSISTENT: 'true',
    PI_RESIDENT: 'true',
    PI_CWD: root,
    PI_MODEL: '',
    PI_THINKING: '',
    PI_EXTRA_FLAGS: '',
    POLL_INTERVAL_MS: '10',
    SHUTDOWN_TIMEOUT_MS: '5000',
  });
  if (configFile) delete process.env.PI_BIN;
  else process.env.PI_BIN = piBin;
}

function newRoot(): string {
  const root = mkdtempSync(join(tmpdir(), 'piscord-resident-'));
  roots.push(root);
  return root;
}

function readLines(file: string): string[] {
  return existsSync(file) ? readFileSync(file, 'utf8').trim().split('\n').filter(Boolean) : [];
}

function trackHost(folder: string, sessionsDir: string): number {
  const record = JSON.parse(readFileSync(join(sessionsDir, folder, 'pi-host.json'), 'utf8'));
  hostPids.add(record.hostPid);
  return record.hostPid;
}

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

/** One Gateway process lifetime: fresh modules over the same DB and sessions. */
async function bootGateway() {
  vi.resetModules();
  const db = await import('../src/db.js');
  const queue = await import('../src/agent/queue.js');
  const invoke = await import('../src/agent/invoke.js');
  db.initDb();
  return { db, queue, invoke };
}

const channel = {
  jid: 'dc:resident',
  name: 'resident',
  folder: 'resident',
  requiresTrigger: false,
  isMain: false,
  modelOverride: '',
  thinkingOverride: '' as const,
  cwdOverride: '',
};

// The fixture removes the trigger before writing stdout. Observe the response
// at the host without acknowledging it, so the next attach really replays it.
async function bufferSteerAck(root: string) {
  const { ResidentPiProcess, readResidentRecord } = await import('../src/agent/resident-pi.js');
  const record = readResidentRecord(channel.folder)!;
  const observer = new ResidentPiProcess(channel.folder, record, record.snapshot!.lastSeq);
  let buffered = false;
  observer.stdout.on('data', (line: Buffer) => {
    if (JSON.parse(line.toString()).command === 'steer') buffered = true;
  });
  try {
    writeFileSync(join(root, 'ack-steer'), '1');
    await vi.waitFor(() => expect(buffered).toBe(true), { timeout: 5000 });
  } finally {
    observer.detach();
  }
}

it('Gateway restart mid-turn: Pi keeps running and the reply is delivered once after reattach', async () => {
  const root = newRoot();
  const piBin = writeFixturePi(root, 'pi-fixture');
  setupEnv(root, piBin);
  const sessionsDir = join(root, 'sessions');

  // Gateway #1 starts the turn.
  const first = await bootGateway();
  first.db.registerChannel(channel);
  first.db.enqueueMessage({
    channelJid: channel.jid,
    sender: 'user',
    senderName: 'User',
    content: 'slow job',
    timestamp: new Date().toISOString(),
  });
  first.queue.startProcessingLoop();
  await vi.waitFor(
    () => expect(readLines(join(root, 'commands')).some((l) => l.includes('slow job'))).toBe(true),
    { timeout: 10_000 },
  );
  const hostPid = trackHost(channel.folder, sessionsDir);
  const piPid = Number(readLines(join(root, 'starts'))[0].split(':')[1]);

  // Gateway #1 shuts down (launchd stop / deploy). Pi must stay up, row stays processing.
  await first.queue.stopProcessingLoop({ timeoutMs: 5000 });
  first.db.closeDb();
  expect(alive(hostPid)).toBe(true);
  expect(alive(piPid)).toBe(true);
  const reader = new Database(join(root, 'gateway.db'), { readonly: true });
  try {
    expect(reader.prepare('select status from message_queue').get()).toEqual({
      status: 'processing',
    });
    expect(mocks.send).not.toHaveBeenCalled();

    // Pi finishes while no Gateway is attached.
    writeFileSync(join(root, 'release'), '1');
    await vi.waitFor(() => expect(existsSync(join(root, 'release'))).toBe(false), {
      timeout: 5000,
    });

    // Gateway #2 reattaches and completes the same row.
    const second = await bootGateway();
    second.queue.startProcessingLoop();
    await vi.waitFor(
      () =>
        expect(reader.prepare('select status from message_queue').get()).toEqual({
          status: 'done',
        }),
      { timeout: 10_000 },
    );
    expect(mocks.send.mock.calls.map(([jid, text]) => [jid, text])).toEqual([
      [channel.jid, 'reply(slow job) from pi-fixture'],
    ]);
    expect(readLines(join(root, 'starts'))).toHaveLength(1); // same Pi, not restarted
    expect(second.invoke.hasResidentAgent(channel.folder)).toBe(true);

    // The reattached Pi serves the next message too. Its multi-byte text spans many
    // socket reads in both directions and must arrive intact.
    const japanese = `next ${'日本語のテキスト'.repeat(40_000)}`;
    second.db.enqueueMessage({
      channelJid: channel.jid,
      sender: 'user',
      senderName: 'User',
      content: japanese,
      timestamp: new Date().toISOString(),
    });
    await vi.waitFor(() =>
      expect(mocks.send).toHaveBeenLastCalledWith(
        channel.jid,
        `reply(${japanese}) from pi-fixture`,
        expect.any(AbortSignal),
      ),
    );
    expect(readLines(join(root, 'starts'))).toHaveLength(1);

    // /pi stop reaches the Pi through the socket; host and socket go away.
    expect(second.queue.abortChannelTask(channel.jid).aborted).toBe(true);
    await vi.waitFor(() => expect(alive(hostPid)).toBe(false), { timeout: 5000 });
    expect(existsSync(join(sessionsDir, channel.folder, 'pi-host.json'))).toBe(false);
    await second.queue.stopProcessingLoop({ timeoutMs: 1000 });
    second.db.closeDb();
  } finally {
    reader.close();
  }
}, 30_000);

it('reads PI_BIN at every Pi start; /pi reload ends the Pi after its current work and the next one uses the configured PI_BIN', async () => {
  const root = newRoot();
  const binA = writeFixturePi(root, 'pi-a');
  const binB = writeFixturePi(root, 'pi-b');
  const configFile = join(root, 'config.env');
  writeFileSync(configFile, `PI_BIN=${binA}\n`);
  setupEnv(root, binA, configFile);
  const { db, queue, invoke } = await bootGateway();
  const { formatPiVersion } = await import('../src/discord/slash-commands.js');
  db.registerChannel(channel);
  queue.startProcessingLoop();
  const enqueue = (content: string) =>
    db.enqueueMessage({
      channelJid: channel.jid,
      sender: 'user',
      senderName: 'User',
      content,
      timestamp: new Date().toISOString(),
    });
  try {
    enqueue('slow one');
    await vi.waitFor(() =>
      expect(readLines(join(root, 'commands')).some((l) => l.includes('slow one'))).toBe(true),
    );
    const hostA = trackHost(channel.folder, join(root, 'sessions'));
    expect(invoke.getResidentPiBin(channel.folder)).toBe(binA);
    expect(formatPiVersion(channel.folder)).toBe('pi-a (configured)');

    // A deploy switches PI_BIN in the config file without restarting the Gateway.
    writeFileSync(configFile, `PI_BIN=${binB}\n`);
    expect(invoke.getResidentPiBin(channel.folder)).toBe(binA); // running Pi keeps its binary
    expect(formatPiVersion(channel.folder)).toBe('pi-a → configured pi-b (/pi reload to update)');

    // /pi reload during work: nothing is interrupted, a queued message stays queued.
    expect(invoke.reloadResidentAgent(channel.folder)).toBe(true);
    enqueue('queued during reload');
    await new Promise((resolve) => setTimeout(resolve, 200));
    expect(alive(hostA)).toBe(true);
    writeFileSync(join(root, 'release'), '1');

    await vi.waitFor(
      () =>
        expect(mocks.send.mock.calls.map(([, text]) => text)).toEqual([
          'reply(slow one) from pi-a',
          'reply(queued during reload) from pi-b',
        ]),
      { timeout: 10_000 },
    );
    expect(alive(hostA)).toBe(false);
    const commands = readLines(join(root, 'commands')).map((line) => JSON.parse(line).type);
    expect(commands).not.toContain('abort');
    expect(commands).not.toContain('clear_queue');
    expect(readLines(join(root, 'starts')).map((line) => line.split(':')[0])).toEqual([
      'pi-a',
      'pi-b',
    ]);
    trackHost(channel.folder, join(root, 'sessions'));
    expect(formatPiVersion(channel.folder)).toBe('pi-b (configured)');
  } finally {
    queue.abortChannelTask(channel.jid);
    await invoke.shutdownResidentAgents();
    await queue.stopProcessingLoop({ timeoutMs: 1000 });
    db.closeDb();
  }
}, 30_000);

it('Pi exits while the Gateway hands over: the next Gateway still delivers its reply once', async () => {
  const root = newRoot();
  const piBin = writeFixturePi(root, 'pi-fixture');
  setupEnv(root, piBin);
  const sessionsDir = join(root, 'sessions');
  let releaseDelivery!: (sent: boolean) => void;
  mocks.send.mockImplementationOnce(
    () => new Promise<boolean>((resolve) => (releaseDelivery = resolve)),
  );

  const first = await bootGateway();
  first.db.registerChannel(channel);
  first.db.enqueueMessage({
    channelJid: channel.jid,
    sender: 'user',
    senderName: 'User',
    content: 'slow progress exit',
    timestamp: new Date().toISOString(),
  });
  first.queue.startProcessingLoop();
  // The progress notice is being delivered when the Gateway starts shutting down.
  await vi.waitFor(() => expect(mocks.send).toHaveBeenCalledTimes(1), { timeout: 10_000 });
  const hostPid = trackHost(channel.folder, sessionsDir);
  const piPid = Number(readLines(join(root, 'starts'))[0].split(':')[1]);
  // Background settings RPCs can delay the pause. Synchronize on the actual
  // hand-over boundary rather than assuming stopProcessingLoop pauses inline.
  const { ResidentPiProcess } = await import('../src/agent/resident-pi.js');
  const pause = vi.spyOn(ResidentPiProcess.prototype, 'pause');
  const stopping = first.queue.stopProcessingLoop({ timeoutMs: 5000 });
  await vi.waitFor(() => expect(pause).toHaveBeenCalledTimes(1));
  pause.mockRestore();

  // Pi finishes and exits while the hand-over waits for that delivery.
  writeFileSync(join(root, 'release'), '1');
  await vi.waitFor(() => expect(alive(piPid)).toBe(false), { timeout: 5000 });
  releaseDelivery(true);
  await stopping;
  first.db.closeDb();
  expect(alive(hostPid)).toBe(true); // keeps Pi's tail and exit for the next Gateway

  const reader = new Database(join(root, 'gateway.db'), { readonly: true });
  try {
    expect(reader.prepare('select status from message_queue').get()).toEqual({
      status: 'processing',
    });
    const second = await bootGateway();
    second.queue.startProcessingLoop();
    await vi.waitFor(
      () =>
        expect(reader.prepare('select status from message_queue').get()).toEqual({
          status: 'done',
        }),
      { timeout: 10_000 },
    );
    await vi.waitFor(() => expect(alive(hostPid)).toBe(false), { timeout: 5000 });
    // Pi's own exit is still reported as a connection error, as before.
    const texts = mocks.send.mock.calls.map(([, text]) => text as string);
    expect(texts.filter((text) => !text.startsWith('⚠️ Agent connection error'))).toEqual([
      'working',
      'reply(slow progress exit) from pi-fixture',
    ]);
    expect(existsSync(join(sessionsDir, channel.folder, 'pi-host.json'))).toBe(false);
    await second.queue.stopProcessingLoop({ timeoutMs: 1000 });
    second.db.closeDb();
  } finally {
    reader.close();
  }
}, 30_000);

it('retains ordinary steering and delivered progress across a crash before ACK', async () => {
  const root = newRoot();
  setupEnv(root, writeFixturePi(root, 'pi-fixture'));
  let gateway = await bootGateway();
  const { readResidentRecord, writeResidentRecord } = await import('../src/agent/resident-pi.js');
  const record = () => readResidentRecord(channel.folder)!;
  const enqueue = (content: string) =>
    gateway.db.enqueueMessage({
      channelJid: channel.jid,
      sender: 'user',
      senderName: 'User',
      content,
      timestamp: new Date().toISOString(),
    });
  gateway.db.registerChannel(channel);
  gateway.queue.startProcessingLoop();
  try {
    enqueue('slow');
    await vi.waitFor(
      () => expect(record()?.snapshot?.connection.initialPromptObserved).toBe(true),
      { timeout: 10000 },
    );
    trackHost(channel.folder, join(root, 'sessions'));
    enqueue('consume held-progress');
    await vi.waitFor(() => expect(mocks.send).toHaveBeenCalledTimes(1));
    await vi.waitFor(() =>
      expect(record().snapshot?.connection.lastAgyProgressText).toBe('still working'),
    );
    // Recover the periodic checkpoint, not the final graceful handover image.
    const crash = record();
    expect(crash.snapshot?.steering).toMatchObject([{ rowids: [2] }]);
    await gateway.queue.stopProcessingLoop({ timeoutMs: 0 });
    gateway.db.closeDb();
    writeResidentRecord(channel.folder, crash);
    gateway = await bootGateway();
    gateway.queue.startProcessingLoop();
    writeFileSync(join(root, 'ack-steer'), '1');
    await vi.waitFor(() => expect(gateway.db.getQueuedMessage(2)?.status).toBe('done'), {
      timeout: 5000,
    });
    writeFileSync(join(root, 'release'), '1');
    await vi.waitFor(() => expect(gateway.db.getQueuedMessage(1)?.status).toBe('done'));
    const commands = readLines(join(root, 'commands')).map((line) => JSON.parse(line).type);
    expect(commands.filter((type) => type === 'steer' || type === 'prompt')).toEqual([
      'prompt',
      'steer',
    ]);
    expect(mocks.send.mock.calls.map(([, text]) => text)).toEqual([
      'still working',
      'reply(slow) from pi-fixture',
    ]);
  } finally {
    gateway.queue.abortChannelTask(channel.jid);
    await gateway.invoke.shutdownResidentAgents();
    await gateway.queue.stopProcessingLoop({ timeoutMs: 1000 });
    gateway.db.closeDb();
  }
}, 30000);

async function crashAfterRestoredReply(root: string) {
  const owner = spawn(
    process.execPath,
    [
      '--import',
      'tsx',
      '--input-type=module',
      '-e',
      `
    import { appendFileSync, writeFileSync } from 'node:fs';
    import { join } from 'node:path';
    import { resumeResidentAgent } from './src/agent/invoke.ts';
    import { readResidentRecord } from './src/agent/resident-pi.ts';
    const root = process.env.PI_CWD;
    const record = readResidentRecord('resident');
    const queue = record.snapshot.request.queue;
    const deliver = text => appendFileSync(join(root,'deliveries'), text);
    const fail = () => process.exit(1);
    const result = resumeResidentAgent('resident', record, {
      connectionDelivery: { onAssistantMessage: deliver, onError: fail },
      snapshotRequest: () => queue,
      onAssistantMessage: text => {
        deliver(text);
        queue.lastAttemptedText = text;
        queue.lastDeliverySucceeded = true;
      },
      steeringConsumed: fail,
    });
    writeFileSync(join(root,'release'),'1');
    await result;
    fail();
  `,
    ],
    { stdio: ['ignore', 'ignore', 'inherit'] },
  );
  try {
    await vi.waitFor(
      () => expect(readLines(join(root, 'deliveries'))).toEqual(['reply(slow) from pi-fixture']),
      { timeout: 5000 },
    );
    await new Promise((resolve) => setTimeout(resolve, 300));
    const exited = once(owner, 'exit');
    expect(owner.kill('SIGKILL')).toBe(true);
    await exited;
  } finally {
    if (!owner.killed) owner.kill('SIGKILL');
  }
}

it.each(['buffered', 'after settlement', 'crash', 'forced handover'])(
  'requeues an ordinary decline ahead of later rows across restart (%s)',
  async (timing) => {
    const root = newRoot();
    setupEnv(root, writeFixturePi(root, 'pi-fixture'));
    let gateway = await bootGateway();
    const { readResidentRecord } = await import('../src/agent/resident-pi.js');
    const snapshot = () => readResidentRecord(channel.folder)?.snapshot;
    const enqueue = (content: string) =>
      gateway.db.enqueueMessage({
        channelJid: channel.jid,
        sender: 'user',
        senderName: 'User',
        content,
        timestamp: new Date().toISOString(),
      });
    const commands = () =>
      readLines(join(root, 'commands'))
        .map((line) => JSON.parse(line))
        .filter((c) => c.type === 'prompt' || c.type === 'steer');
    gateway.db.registerChannel(channel);
    gateway.queue.startProcessingLoop();
    try {
      enqueue('slow');
      await vi.waitFor(() => expect(snapshot()?.connection.initialPromptObserved).toBe(true), {
        timeout: 10000,
      });
      trackHost(channel.folder, join(root, 'sessions'));
      enqueue('decline');
      await vi.waitFor(() => expect(commands()).toHaveLength(2));
      expect(snapshot()?.steering).toMatchObject([
        { rowids: [2], native: { commandId: commands()[1].id, runId: 'run-1' } },
      ]);
      enqueue('later');
      await gateway.queue.stopProcessingLoop({ timeoutMs: 0 });
      gateway.db.closeDb();
      if (timing === 'buffered') {
        await bufferSteerAck(root);
      } else if (timing === 'crash') {
        await crashAfterRestoredReply(root);
        expect(snapshot()?.request).toMatchObject({
          settledResult: { ok: true, text: 'reply(slow) from pi-fixture' },
          queue: {
            rowid: 1,
            lastAttemptedText: 'reply(slow) from pi-fixture',
            lastDeliverySucceeded: true,
          },
        });
      }
      gateway = await bootGateway();
      gateway.queue.startProcessingLoop();
      if (timing === 'buffered') {
        await vi.waitFor(() => expect(gateway.db.getQueuedMessage(2)?.status).toBe('pending'));
      } else if (timing !== 'crash') {
        writeFileSync(join(root, 'release'), '1');
        await vi.waitFor(() => expect(mocks.send).toHaveBeenCalledTimes(1));
        // The replayed request cannot finalize the steer or admit the next row yet.
        await new Promise((resolve) => setTimeout(resolve, 300));
        expect(gateway.db.getQueuedMessage(1)?.status).toBe('processing');
        expect(gateway.db.getQueuedMessage(2)?.status).toBe('processing');
        expect(snapshot()?.request).toBeDefined();
        if (timing === 'forced handover') {
          await gateway.queue.stopProcessingLoop({ timeoutMs: 0 });
          expect(gateway.db.getQueuedMessage(1)?.status).toBe('processing');
          expect(gateway.db.getQueuedMessage(2)?.status).toBe('processing');
          gateway.db.closeDb();
          await bufferSteerAck(root);
          gateway = await bootGateway();
          gateway.queue.startProcessingLoop();
        }
      }
      expect(gateway.db.getQueuedMessage(3)?.status).toBe('pending');
      expect(commands()).toHaveLength(2);
      if (timing !== 'forced handover')
        writeFileSync(join(root, timing === 'buffered' ? 'release' : 'ack-steer'), '1');
      await vi.waitFor(
        () =>
          expect([1, 2, 3].map((id) => gateway.db.getQueuedMessage(id)?.status)).toEqual([
            'done',
            'done',
            'done',
          ]),
        { timeout: 5000 },
      );
      expect(commands().map((c) => [c.type, c.message.split('\n').at(-1)])).toEqual([
        ['prompt', 'slow'],
        ['steer', 'decline'],
        ['prompt', 'decline'],
        ['prompt', 'later'],
      ]);
      expect([
        ...readLines(join(root, 'deliveries')),
        ...mocks.send.mock.calls.map(([, text]) => text),
      ]).toEqual([
        'reply(slow) from pi-fixture',
        'reply(decline) from pi-fixture',
        'reply(later) from pi-fixture',
      ]);
    } finally {
      gateway.queue.abortChannelTask(channel.jid);
      await gateway.invoke.shutdownResidentAgents();
      await gateway.queue.stopProcessingLoop({ timeoutMs: 1000 });
      gateway.db.closeDb();
    }
  },
  30000,
);

it.each(['native held', 'native consumed', 'ordinary consumed'])(
  'does not redeliver after settlement and SIGKILL before ACK (%s)',
  async (scenario) => {
    const ordinary = scenario.startsWith('ordinary');
    const consumed = scenario.endsWith('consumed');
    const reply = ordinary ? 'reply(slow) from pi-fixture' : 'continued from pi-fixture';
    const root = newRoot();
    setupEnv(root, writeFixturePi(root, 'pi-fixture'));
    const gateway = await bootGateway();
    const { readResidentRecord } = await import('../src/agent/resident-pi.js');
    gateway.db.registerChannel(channel);
    gateway.db.enqueueMessage({
      channelJid: channel.jid,
      sender: 'user',
      senderName: 'User',
      content: 'held',
      timestamp: new Date().toISOString(),
    });
    expect(gateway.db.claimMessages([1])).toBe(true);
    // Kill the actual connection owner, without any pause, detach, or final checkpoint.
    const owner = spawn(
      process.execPath,
      [
        '--import',
        'tsx',
        '--input-type=module',
        '-e',
        `
    import { appendFileSync, writeFileSync } from 'node:fs';
    import { join } from 'node:path';
    import { setTimeout } from 'node:timers/promises';
    import { invokeAgent, nativeSteeringRunId, steerActiveAgent } from './src/agent/invoke.ts';
    const root = process.env.PI_CWD;
    import { initDb, markMessagesDone } from './src/db.ts';
    initDb();
    const ordinary = ${ordinary};
    const deliver = text => appendFileSync(join(root,'deliveries'), text);
    let ready;
    const started = new Promise(resolve => { ready = resolve; });
    const result = invokeAgent('resident',ordinary ? 'slow' : 'park',{
      onInputConsumed: ready,
      onAssistantMessage: deliver,
      connectionDelivery: {
        onAssistantMessage: deliver,
        onError: error => { throw new Error(error); },
      },
    });
    if (ordinary) await started;
    else {
      await result;
      writeFileSync(join(root,'continue'),'1');
      while (!nativeSteeringRunId('resident')) await setTimeout(10);
    }
    await steerActiveAgent('resident',${consumed} ? 'early' : 'held',{
      ...(!ordinary && {nativeRunId:'run-2',onUnconsumed:()=>{}}),
      rowids:[1], onConsumed:()=>markMessagesDone([1]),
    });
    writeFileSync(join(root,'resolved'),'1');
  `,
      ],
      { stdio: ['ignore', 'ignore', 'inherit'] },
    );
    try {
      await vi.waitFor(
        () =>
          expect(
            readLines(join(root, 'commands')).some((line) => JSON.parse(line).type === 'steer'),
          ).toBe(true),
        { timeout: 10000 },
      );
      trackHost(channel.folder, join(root, 'sessions'));
      if (consumed)
        await vi.waitFor(() => expect(gateway.db.getQueuedMessage(1)?.status).toBe('done'));
      writeFileSync(join(root, 'release'), '1');
      await vi.waitFor(() => expect(readLines(join(root, 'deliveries'))).toEqual([reply]));
      await vi.waitFor(() =>
        expect(readResidentRecord(channel.folder)?.snapshot).toMatchObject({
          connection: { runActive: false, lastDeliveredText: reply },
          steering: consumed ? [] : [{ rowids: [1], native: { commandId: expect.any(String) } }],
        }),
      );
      if (consumed) expect(existsSync(join(root, 'resolved'))).toBe(true);
      const exited = once(owner, 'exit');
      owner.kill('SIGKILL');
      await exited;
      gateway.queue.startProcessingLoop();
      writeFileSync(join(root, 'ack-steer'), '1');
      await vi.waitFor(
        () => expect(gateway.db.getQueuedMessage(1)?.status).toBe(consumed ? 'done' : 'failed'),
        {
          timeout: 5000,
        },
      );
      gateway.db.enqueueMessage({
        channelJid: channel.jid,
        sender: 'user',
        senderName: 'User',
        content: 'next',
        timestamp: new Date().toISOString(),
      });
      await vi.waitFor(() => expect(gateway.db.getQueuedMessage(2)?.status).toBe('done'), {
        timeout: 5000,
      });
      expect(mocks.send.mock.calls.map(([, text]) => text)).toEqual([
        'reply(next) from pi-fixture',
      ]);
      expect(gateway.db.getQueuedMessage(1)?.status).toBe(consumed ? 'done' : 'failed');
      expect(
        readLines(join(root, 'commands')).filter((line) => JSON.parse(line).type === 'steer'),
      ).toHaveLength(1);
    } finally {
      if (!owner.killed) owner.kill('SIGKILL');
      await gateway.invoke.shutdownResidentAgents();
      await gateway.queue.stopProcessingLoop({ timeoutMs: 1000 });
      gateway.db.closeDb();
    }
  },
  30000,
);

it('retires an unconsumed ordinary steer before identical native text on a later run', async () => {
  const root = newRoot();
  setupEnv(root, writeFixturePi(root, 'pi-fixture'));
  const gateway = await bootGateway();
  const { readResidentRecord } = await import('../src/agent/resident-pi.js');
  const snapshot = () => readResidentRecord(channel.folder)?.snapshot;
  gateway.db.registerChannel(channel);
  gateway.queue.startProcessingLoop();
  const enqueue = (content: string) =>
    gateway.db.enqueueMessage({
      channelJid: channel.jid,
      sender: 'user',
      senderName: 'User',
      content,
      timestamp: new Date().toISOString(),
    });
  try {
    enqueue('slow');
    await vi.waitFor(() => expect(snapshot()?.connection.initialPromptObserved).toBe(true), {
      timeout: 10000,
    });
    trackHost(channel.folder, join(root, 'sessions'));
    enqueue('identical');
    writeFileSync(join(root, 'ack-steer'), '1');
    await vi.waitFor(() => expect(snapshot()?.steering[0]?.native?.accepted).toBe(true));
    writeFileSync(join(root, 'release'), '1');
    await vi.waitFor(() => expect(gateway.db.getQueuedMessage(2)?.status).toBe('failed'));
    enqueue('park');
    await vi.waitFor(() => expect(gateway.db.getQueuedMessage(3)?.status).toBe('done'));
    writeFileSync(join(root, 'continue'), '1');
    await vi.waitFor(() =>
      expect(gateway.invoke.nativeSteeringRunId(channel.folder)).toBe('run-3'),
    );
    enqueue('identical');
    await vi.waitFor(() => expect(gateway.db.getQueuedMessage(4)?.status).toBe('done'));
    expect(gateway.db.getQueuedMessage(2)?.status).toBe('failed');
    const steers = readLines(join(root, 'commands'))
      .map((line) => JSON.parse(line))
      .filter((c) => c.type === 'steer');
    expect(steers.map((c) => c.message)).toEqual([steers[0].message, steers[0].message]);
    writeFileSync(join(root, 'ack-steer'), '1');
    writeFileSync(join(root, 'release'), '1');
    await vi.waitFor(() => expect(snapshot()?.steering).toEqual([]));
  } finally {
    await gateway.invoke.shutdownResidentAgents();
    await gateway.queue.stopProcessingLoop({ timeoutMs: 1000 });
    gateway.db.closeDb();
  }
}, 30000);

it.each(['consume', 'decline', 'accepted', 'timeout', 'expired consume', 'expired decline'])(
  'recovers a native steer across restart before ACK (%s)',
  async (outcome) => {
    const root = newRoot();
    setupEnv(root, writeFixturePi(root, 'pi-fixture'));
    let gateway = await bootGateway();
    const { ResidentPiProcess, readResidentRecord, writeResidentRecord } =
      await import('../src/agent/resident-pi.js');
    const snapshot = () => readResidentRecord(channel.folder)?.snapshot;
    const send = ResidentPiProcess.prototype.send;
    let atWrite: ReturnType<typeof snapshot>;
    const spy = vi.spyOn(ResidentPiProcess.prototype, 'send').mockImplementation(function (
      this: InstanceType<typeof ResidentPiProcess>,
      data,
      callback,
    ) {
      if (data.includes('"type":"steer"')) atWrite = snapshot();
      send.call(this, data, callback);
    });
    gateway.db.registerChannel(channel);
    gateway.queue.startProcessingLoop();
    const enqueue = (content: string) =>
      gateway.db.enqueueMessage({
        channelJid: channel.jid,
        sender: 'user',
        senderName: 'User',
        content,
        timestamp: new Date().toISOString(),
      });
    const commands = () => readLines(join(root, 'commands')).map((line) => JSON.parse(line));
    const steers = () => commands().filter((c) => c.type === 'steer');
    try {
      enqueue('park');
      await vi.waitFor(() => expect(gateway.db.getQueuedMessage(1)?.status).toBe('done'), {
        timeout: 10000,
      });
      trackHost(channel.folder, join(root, 'sessions'));
      writeFileSync(join(root, 'continue'), '1');
      await vi.waitFor(() =>
        expect(gateway.invoke.nativeSteeringRunId(channel.folder)).toBe('run-2'),
      );
      enqueue(outcome);
      await vi.waitFor(() => expect(steers()).toHaveLength(1));
      expect(atWrite?.steering).toMatchObject([
        { rowids: [2], native: { commandId: steers()[0].id, runId: 'run-2' } },
      ]);
      if (!outcome.includes('consume')) {
        writeFileSync(join(root, 'release'), '1');
        await vi.waitFor(() => expect(mocks.send).toHaveBeenCalledTimes(1));
        // The delivery is durable even though the ACK is still held.
        await vi.waitFor(() => expect(snapshot()?.connection.runActive).toBe(false));
        expect(snapshot()?.lastSeq).toBeGreaterThan(atWrite!.lastSeq);
        expect(snapshot()?.steering).toEqual(atWrite?.steering);
      }
      await gateway.queue.stopProcessingLoop({ timeoutMs: 0 });
      expect(snapshot()?.steering).toEqual(atWrite?.steering);
      expect(snapshot()?.connection.runActive).toBe(outcome.includes('consume'));
      expect(gateway.db.getQueuedMessage(2)?.status).toBe('processing');
      gateway.db.closeDb();
      if (outcome.includes('consume')) {
        // Recover from the exact on-disk image at stdin.write, with consumption
        // and the ACK buffered by the host while no Gateway is attached.
        const record = readResidentRecord(channel.folder)!;
        writeResidentRecord(channel.folder, { ...record, snapshot: atWrite });
      }
      if (outcome.includes('consume') || outcome === 'expired decline') {
        await bufferSteerAck(root);
      }
      if (outcome === 'timeout' || outcome.startsWith('expired')) {
        const record = readResidentRecord(channel.folder)!;
        record.snapshot!.steering[0].native!.deadline = Date.now() - 1;
        writeResidentRecord(channel.folder, record);
      }
      gateway = await bootGateway();
      gateway.queue.startProcessingLoop();
      if (outcome === 'accepted' || outcome === 'decline') {
        await new Promise((resolve) => setTimeout(resolve, 250));
        expect(gateway.db.getQueuedMessage(2)?.status).toBe('processing');
        writeFileSync(join(root, 'ack-steer'), '1');
      }
      await vi.waitFor(
        () =>
          expect(gateway.db.getQueuedMessage(2)?.status).toBe(
            outcome === 'accepted' || outcome === 'timeout' ? 'failed' : 'done',
          ),
        { timeout: 5000 },
      );
      await vi.waitFor(() => expect(snapshot()?.steering).toEqual([]));
      expect(steers()).toHaveLength(1);
      expect(commands().filter((c) => c.type === 'prompt')).toHaveLength(
        outcome.includes('decline') ? 2 : 1,
      );
      expect(readLines(join(root, 'starts'))).toHaveLength(1);
    } finally {
      spy.mockRestore();
      gateway.queue.abortChannelTask(channel.jid);
      await gateway.invoke.shutdownResidentAgents();
      await gateway.queue.stopProcessingLoop({ timeoutMs: 1000 });
      gateway.db.closeDb();
    }
  },
  30000,
);

it('/pi reload waits for a running async continuation; new messages wait for the next Pi', async () => {
  const root = newRoot();
  const piBin = writeFixturePi(root, 'pi-fixture');
  setupEnv(root, piBin);
  const { db, queue, invoke } = await bootGateway();
  db.registerChannel(channel);
  queue.startProcessingLoop();
  const enqueue = (content: string) =>
    db.enqueueMessage({
      channelJid: channel.jid,
      sender: 'user',
      senderName: 'User',
      content,
      timestamp: new Date().toISOString(),
    });
  try {
    enqueue('park');
    await vi.waitFor(() => expect(db.getQueuedMessage(1)?.status).toBe('done'), {
      timeout: 10_000,
    });
    const hostPid = trackHost(channel.folder, join(root, 'sessions'));
    // The native completion resumes Pi without a Gateway request.
    writeFileSync(join(root, 'continue'), '1');
    await vi.waitFor(() => expect(existsSync(join(root, 'continuing'))).toBe(true));

    expect(invoke.reloadResidentAgent(channel.folder)).toBe(true);
    enqueue('next');
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(alive(hostPid)).toBe(true);
    expect(readLines(join(root, 'commands')).some((line) => line.includes('next'))).toBe(false);

    writeFileSync(join(root, 'release'), '1');
    await vi.waitFor(
      () =>
        expect(mocks.send.mock.calls.map(([, text]) => text)).toEqual([
          'continued from pi-fixture',
          'reply(next) from pi-fixture',
        ]),
      { timeout: 10_000 },
    );
    expect(alive(hostPid)).toBe(false);
    expect(readLines(join(root, 'starts'))).toHaveLength(2);
    trackHost(channel.folder, join(root, 'sessions'));
  } finally {
    queue.abortChannelTask(channel.jid);
    await invoke.shutdownResidentAgents();
    await queue.stopProcessingLoop({ timeoutMs: 1000 });
    db.closeDb();
  }
}, 30_000);

it('a prompt rejected after the hand-over fails its row once instead of replaying it', async () => {
  const root = newRoot();
  const piBin = writeFixturePi(root, 'pi-fixture');
  setupEnv(root, piBin);
  const first = await bootGateway();
  first.db.registerChannel(channel);
  first.db.enqueueMessage({
    channelJid: channel.jid,
    sender: 'user',
    senderName: 'User',
    content: 'reject',
    timestamp: new Date().toISOString(),
  });
  first.queue.startProcessingLoop();
  const prompts = () =>
    readLines(join(root, 'commands')).filter((line) => JSON.parse(line).type === 'prompt');
  await vi.waitFor(() => expect(prompts()).toHaveLength(1), { timeout: 10_000 });
  trackHost(channel.folder, join(root, 'sessions'));
  // The prompt response is still outstanding when the Gateway stops.
  await first.queue.stopProcessingLoop({ timeoutMs: 300 });
  first.db.closeDb();
  writeFileSync(join(root, 'release'), '1');

  const reader = new Database(join(root, 'gateway.db'), { readonly: true });
  try {
    const second = await bootGateway();
    second.queue.startProcessingLoop();
    await vi.waitFor(
      () =>
        expect(reader.prepare('select status from message_queue').get()).toEqual({
          status: 'failed',
        }),
      { timeout: 10_000 },
    );
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(prompts()).toHaveLength(1);
    expect(mocks.send.mock.calls.map(([, text]) => text)).toEqual(['⚠️ Agent error: hook failed']);
    second.queue.abortChannelTask(channel.jid);
    await second.invoke.shutdownResidentAgents();
    await second.queue.stopProcessingLoop({ timeoutMs: 1000 });
    second.db.closeDb();
  } finally {
    reader.close();
  }
}, 30_000);

it("an idle reattach keeps the channel's model override", async () => {
  const root = newRoot();
  const piBin = writeFixturePi(root, 'pi-fixture');
  setupEnv(root, piBin);
  process.env.PI_MODEL = 'prov/global';
  const first = await bootGateway();
  first.db.registerChannel({ ...channel, modelOverride: 'prov/channel' });
  first.db.enqueueMessage({
    channelJid: channel.jid,
    sender: 'user',
    senderName: 'User',
    content: 'hi',
    timestamp: new Date().toISOString(),
  });
  first.queue.startProcessingLoop();
  await vi.waitFor(() => expect(mocks.send).toHaveBeenCalledTimes(1), { timeout: 10_000 });
  trackHost(channel.folder, join(root, 'sessions'));
  await first.queue.stopProcessingLoop({ timeoutMs: 5000 });
  first.db.closeDb();

  const second = await bootGateway();
  second.queue.startProcessingLoop();
  try {
    await vi.waitFor(() => expect(second.invoke.hasResidentAgent(channel.folder)).toBe(true));
    // Polling reconciles the reattached Pi's settings against the channel's selection.
    await new Promise((resolve) => setTimeout(resolve, 500));
    const types = readLines(join(root, 'commands')).map((line) => JSON.parse(line).type);
    expect(types).not.toContain('set_runtime_settings');
  } finally {
    await second.invoke.shutdownResidentAgents();
    await second.queue.stopProcessingLoop({ timeoutMs: 1000 });
    second.db.closeDb();
  }
}, 30_000);

it('PI_RESIDENT=false: /pi reload does not end a direct-child Pi', async () => {
  const root = newRoot();
  const piBin = writeFixturePi(root, 'pi-fixture');
  setupEnv(root, piBin);
  process.env.PI_RESIDENT = 'false';
  const { db, queue, invoke } = await bootGateway();
  db.registerChannel(channel);
  db.enqueueMessage({
    channelJid: channel.jid,
    sender: 'user',
    senderName: 'User',
    content: 'hi',
    timestamp: new Date().toISOString(),
  });
  queue.startProcessingLoop();
  try {
    await vi.waitFor(() => expect(mocks.send).toHaveBeenCalledTimes(1), { timeout: 10_000 });
    expect(invoke.hasResidentAgent(channel.folder)).toBe(true);
    expect(invoke.reloadResidentAgent(channel.folder)).toBe(false);
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(invoke.hasResidentAgent(channel.folder)).toBe(true);
    expect(mocks.send.mock.calls.map(([, text]) => text)).toEqual(['reply(hi) from pi-fixture']);
  } finally {
    queue.abortChannelTask(channel.jid);
    await invoke.shutdownResidentAgents();
    await queue.stopProcessingLoop({ timeoutMs: 1000 });
    db.closeDb();
  }
}, 30_000);

it('labels deploy artifacts by component and commit for /pi status', async () => {
  const { buildLabelFromPath } = await import('../src/version.js');
  expect(
    buildLabelFromPath(
      '/x/pi-stack-deploy/wrappers/pi-pi-71236a4c0116-3f8e5b9e41952bbc-a5656d23bba6',
      'pi',
    ),
  ).toBe('pi-71236a4c0116');
  expect(
    buildLabelFromPath(
      '/x/artifacts/gateway-5850968fda65-1f0f4b8cc8901694/dist/cli/index.js',
      'gateway',
    ),
  ).toBe('gateway-5850968fda65');
  expect(buildLabelFromPath('/usr/local/bin/pi', 'pi')).toBe('pi');
});
