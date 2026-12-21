import {
  existsSync,
  linkSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { MessageFlags } from 'discord.js';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import * as db from '../src/db.js';
import { handleInteraction } from '../src/discord/client.js';
import { logger } from '../src/logger.js';

const owner = '123456789012345678';
const other = '123456789012345679';
const secret = '  synthetic-canary\r\n二\n  ';
let root: string;
const outgoing = vi.fn<(payload: any) => Promise<void>>().mockResolvedValue(undefined);
const enqueue = vi.fn();
const log = vi.fn();
beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), 'pi-secret-')));
  vi.stubEnv('HOME', root);
  vi.stubEnv('DISCORD_OWNER_ID', owner);
  vi.spyOn(db, 'getChannel').mockReturnValue({ jid: 'dc:test' } as any);
  vi.spyOn(db, 'enqueueMessage').mockImplementation(enqueue);
  for (const level of ['info', 'warn', 'error', 'debug'] as const)
    vi.spyOn(logger, level).mockImplementation(log);
});
afterEach(() => {
  rmSync(root, { recursive: true, force: true });
  vi.useRealTimers();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  const outputs = JSON.stringify(
    [outgoing.mock.calls, enqueue.mock.calls, log.mock.calls],
    (_key, v) => (v instanceof Error ? v.message : v),
  );
  vi.clearAllMocks();
  expect(outputs).not.toContain('synthetic-canary');
});
async function send(customId = '', path = '~/nested/key', id = owner, channelId = 'test') {
  const modal = customId.includes(':submit:');
  const fields = { getTextInputValue: vi.fn((name: string) => (name === 'path' ? path : secret)) };
  await handleInteraction({
    commandName: 'pi',
    options: { data: [{ name: 'secret' }] },
    channelId,
    user: { id },
    customId,
    fields,
    isAutocomplete: () => false,
    isChatInputCommand: () => !customId,
    isModalSubmit: () => modal,
    isButton: () => !!customId && !modal,
    reply: outgoing,
    showModal: outgoing,
    update: outgoing,
  } as any);
  return outgoing.mock.lastCall![0];
}
async function submit(path?: string) {
  const modal = await send();
  return send(modal.toJSON().custom_id, path);
}
function button(reply: any, index = 0) {
  expect(reply.flags).toBe(MessageFlags.Ephemeral);
  return reply.components[0].toJSON().components[index].custom_id;
}
it.each(['', `${owner},${other}`, other])(
  'fails closed for owner config %s',
  async (configured) => {
    vi.stubEnv('DISCORD_OWNER_ID', configured);
    expect((await send()).flags).toBe(MessageFlags.Ephemeral);
    expect(db.getChannel).not.toHaveBeenCalled();
  },
);
it('rechecks owner and channel on submit and queues only the absolute path and warning once', async () => {
  const modal = (await send()).toJSON();
  const id = modal.custom_id;
  vi.stubEnv('DISCORD_OWNER_ID', other);
  await send(id);
  vi.stubEnv('DISCORD_OWNER_ID', owner);
  await send(id, undefined, other);
  await send(id, undefined, owner, 'different');
  expect(existsSync(join(root, 'nested'))).toBe(false);
  expect((await send(id)).flags).toBe(MessageFlags.Ephemeral);
  const file = join(root, 'nested/key');
  expect(readFileSync(file, 'utf8')).toBe(secret);
  expect(statSync(file).mode & 0o777).toBe(0o600);
  expect(statSync(join(root, 'nested')).mode & 0o777).toBe(0o700);
  await send(id);
  expect(enqueue).toHaveBeenCalledOnce();
  expect(enqueue.mock.calls[0][0]).toMatchObject({
    channelJid: 'dc:test',
    content: `Secret file: ${JSON.stringify(file)}. Do not display or disclose its contents.`,
  });
});
it('confirms privately once, rechecks access and replaces without exposing through hardlinks', async () => {
  const path = join(root, 'old');
  writeFileSync(path, 'before', { mode: 0o644 });
  linkSync(path, join(root, 'alias'));
  const confirm = button(await submit(path));
  vi.stubEnv('DISCORD_OWNER_ID', other);
  await send(confirm);
  vi.stubEnv('DISCORD_OWNER_ID', owner);
  await send(confirm, undefined, other);
  await send(confirm, undefined, owner, 'different');
  expect(readFileSync(path, 'utf8')).toBe('before');
  expect(enqueue).not.toHaveBeenCalled();
  await send(confirm);
  await send(confirm);
  expect(readFileSync(path, 'utf8')).toBe(secret);
  expect(readFileSync(join(root, 'alias'), 'utf8')).toBe('before');
  expect(statSync(path).mode & 0o777).toBe(0o600);
  expect(enqueue).toHaveBeenCalledOnce();
});
it('rejects cancelled, expired and changed destinations', async () => {
  vi.useFakeTimers();
  const path = join(root, 'old');
  writeFileSync(path, 'before');
  const prompt = await submit(path);
  await send(button(prompt, 1));
  await send(button(prompt));
  const expired = button(await submit(path));
  vi.advanceTimersByTime(61000);
  await send(expired);
  const changed = button(await submit(path));
  unlinkSync(path);
  symlinkSync(join(root, 'missing'), path);
  await send(changed);
  expect(existsSync(path)).toBe(false);
  expect(enqueue).not.toHaveBeenCalled();
});
it('rejects relative paths, directory targets and symlinks including parents', async () => {
  const link = join(root, 'link');
  symlinkSync(root, link);
  for (const path of ['relative', root, link, join(link, 'key'), '~/../escape']) {
    expect((await submit(path)).content).toMatch(/failed/);
  }
  expect(enqueue).not.toHaveBeenCalled();
});
it('redacts errors even when the queue or Discord rejects with the value', async () => {
  enqueue.mockImplementationOnce(() => {
    throw new Error(secret);
  });
  expect((await submit()).content).toMatch(/notification failed/);
  const modal = await send();
  outgoing.mockRejectedValueOnce(new Error(secret));
  await send(modal.toJSON().custom_id, join(root, 'other'));
  expect(log.mock.calls.flat()).not.toContain('Interaction handler failed');
});
