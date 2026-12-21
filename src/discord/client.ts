/**
 * Discord channel adapter.
 *
 * Architecture borrowed from NanoClaw (https://github.com/qwibitai/nanoclaw).
 * Handles all Discord I/O: receiving messages, sending responses, typing indicators.
 * Contains zero business logic — that lives in the pi agent.
 */

import {
  Client,
  Events,
  GatewayIntentBits,
  MessageType,
  Partials,
  type ButtonInteraction,
  type Interaction,
  type Message,
  type ModalSubmitInteraction,
  type TextChannel,
} from 'discord.js';
import { type RegisteredChannel } from '../types.js';
import { config } from '../config.js';
import { logger } from '../logger.js';
import {
  createDmChannel,
  getChannel,
  registerChannel as dbRegisterChannel,
  enqueueMessage,
} from '../db.js';
import {
  buildAttachmentOnlyPrompt,
  selectAttachmentsWithinLimits,
  type AttachmentMeta,
} from './attachments.js';
import { handleAutocomplete, handleChatCommand, registerGlobalCommands } from './slash-commands.js';
import { handleSecretInteraction, SECRET_PREFIX } from './secret.js';
import { safeDiscordErrorMetadata } from './webhook-monitor.js';

let client: Client | null = null;
let triggerPattern: RegExp;
let botId: string;
let eventLoopProbe: NodeJS.Timeout | undefined;

export async function startDiscord(): Promise<void> {
  client = new Client({
    intents: [
      GatewayIntentBits.Guilds,
      GatewayIntentBits.GuildMessages,
      GatewayIntentBits.MessageContent,
      GatewayIntentBits.DirectMessages,
    ],
    // Required for DM message events in discord.js.
    partials: [Partials.Channel],
  });

  client.on(Events.MessageCreate, handleMessage);
  client.on(Events.InteractionCreate, handleInteraction);
  client.on(Events.Error, (err) => logger.error({ err: err.message }, 'Discord client error'));
  // Only log significant loop stalls; this distinguishes delayed dispatch from
  // a slow Discord REST acknowledgement without storing interaction contents.
  if (!eventLoopProbe) {
    let nextTick = performance.now() + 250;
    eventLoopProbe = setInterval(() => {
      const now = performance.now();
      const lagMs = Math.max(0, now - nextTick);
      nextTick = now + 250;
      if (lagMs >= 1000) logger.warn({ lagMs: Math.round(lagMs) }, 'Discord event loop delayed');
    }, 250);
    eventLoopProbe.unref();
  }

  return new Promise<void>((resolve, reject) => {
    const onReady = async (ready: Client<true>) => {
      cleanup();
      botId = ready.user.id;
      triggerPattern = new RegExp(`^@${escapeRegExp(config.triggerName)}\\b`, 'i');
      logger.info({ tag: ready.user.tag, id: botId }, 'Discord bot connected');

      try {
        await registerGlobalCommands(ready);
      } catch (err: any) {
        logger.error({ err: err.message }, 'Failed to register global slash commands');
      }

      resolve();
    };

    const onStartupError = (err: Error) => {
      cleanup();
      reject(err);
    };

    const cleanup = () => {
      client?.off(Events.ClientReady, onReady);
      client?.off(Events.Error, onStartupError);
    };

    client!.once(Events.ClientReady, onReady);
    client!.once(Events.Error, onStartupError);
    client!.login(config.discordToken).catch(onStartupError);
  });
}

export async function handleInteraction(interaction: Interaction): Promise<void> {
  if (interaction.isAutocomplete() || interaction.isChatInputCommand()) {
    const created = interaction.createdTimestamp;
    logger.info(
      {
        id: interaction.id,
        kind: interaction.isAutocomplete() ? 'autocomplete' : 'chat',
        ageAtIngressMs: Number.isFinite(created) ? Math.max(0, Date.now() - created) : null,
      },
      'Discord interaction received',
    );
  }
  try {
    if (
      (interaction.isButton() || interaction.isModalSubmit()) &&
      interaction.customId.startsWith(SECRET_PREFIX)
    ) {
      await handleSecretInteraction(interaction);
      return;
    }
    if (interaction.isButton() && interaction.customId.startsWith(SUPERVISOR_BUTTON_PREFIX)) {
      await handleSupervisorButton(interaction);
      return;
    }

    if (interaction.isModalSubmit() && interaction.customId.startsWith(SUPERVISOR_MODAL_PREFIX)) {
      await handleSupervisorModal(interaction);
      return;
    }

    if (interaction.isAutocomplete()) {
      await handleAutocomplete(interaction);
      return;
    }

    if (interaction.isChatInputCommand()) {
      await handleChatCommand(interaction);
    }
  } catch (error) {
    logger.error(
      { id: interaction.id, ...safeDiscordErrorMetadata(error) },
      'Interaction handler failed',
    );
  }
}

async function handleMessage(message: Message): Promise<void> {
  // Ignore bot messages
  if (message.author.bot) return;
  // A pin notice is posted as the pinning user; it is not a message to the agent.
  if (message.type === MessageType.ChannelPinnedMessage) return;

  const isDM = !message.guild;
  const channelId = message.channelId;
  const jid = `dc:${channelId}`;

  // ── Build content ──
  let content = message.content;
  const senderName =
    message.member?.displayName || message.author.displayName || message.author.username;
  const sender = message.author.id;
  const timestamp = message.createdAt.toISOString();

  // Translate @bot mentions → trigger format
  if (client?.user) {
    const isMentioned =
      message.mentions.users.has(botId) ||
      content.includes(`<@${botId}>`) ||
      content.includes(`<@!${botId}>`);

    if (isMentioned) {
      content = content.replace(new RegExp(`<@!?${botId}>`, 'g'), '').trim();
      if (!triggerPattern.test(content)) {
        content = `@${config.triggerName} ${content}`;
      }
    }
  }

  // Attachments → extract metadata for downstream download
  let acceptedAttachments: AttachmentMeta[] = [];
  let attachmentsJson: string | null = null;
  if (message.attachments.size > 0) {
    const metas: AttachmentMeta[] = [...message.attachments.values()].map((att) => ({
      url: att.url,
      name: att.name || 'file',
      contentType: att.contentType || '',
      size: att.size || 0,
    }));

    const selection = selectAttachmentsWithinLimits(metas, {
      maxFileBytes: config.maxAttachmentBytes,
      maxTotalBytes: config.maxTotalAttachmentBytes,
    });

    acceptedAttachments = selection.accepted;
    if (selection.rejected.length > 0) {
      logger.info(
        {
          jid,
          skipped: selection.rejected.map(({ attachment, reason, limitBytes }) => ({
            name: attachment.name,
            size: attachment.size,
            reason,
            limitBytes,
          })),
        },
        'Skipped oversized Discord attachments before enqueue',
      );
    }

    if (acceptedAttachments.length > 0) {
      attachmentsJson = JSON.stringify(acceptedAttachments);
    }
  }

  // Reply context
  if (message.reference?.messageId) {
    try {
      const ref = await message.channel.messages.fetch(message.reference.messageId);
      const refAuthor = ref.member?.displayName || ref.author.displayName || ref.author.username;
      content = `[Reply to ${refAuthor}] ${content}`;
    } catch {
      // deleted message
    }
  }

  // ── Channel registration check ──
  let channel = getChannel(jid);

  // Auto-register DMs
  if (!channel && isDM && config.autoRegisterDMs) {
    const reg = createDmChannel(jid, sender, senderName);
    dbRegisterChannel(reg);
    channel = reg;
    logger.info({ jid, senderName }, 'Auto-registered DM channel');
  }

  // Auto-register guild channels based on policy
  if (!channel && !isDM && config.channelPolicy !== 'allowlist') {
    if (config.excludedChannels.has(channelId)) {
      return;
    }

    const guildName = message.guild?.name || 'Unknown';
    const channelName = (message.channel as TextChannel).name || 'unknown';
    const name = `${guildName} #${channelName}`;
    const reg: RegisteredChannel = {
      jid,
      name,
      folder: `ch_${channelId}`,
      requiresTrigger: config.channelPolicy === 'open-trigger',
      isMain: false,
      modelOverride: '',
      thinkingOverride: '',
      cwdOverride: '',
    };
    dbRegisterChannel(reg);
    channel = reg;
    logger.info({ jid, name, policy: config.channelPolicy }, 'Auto-registered guild channel');
  }

  if (!channel) {
    logger.debug({ jid }, 'Message from unregistered channel, ignoring');
    return;
  }

  // ── Trigger check ──
  if (channel.requiresTrigger && !triggerPattern.test(content)) {
    logger.debug({ jid }, 'Message does not match trigger, ignoring');
    return;
  }

  // Strip trigger prefix from content sent to agent
  content = content.replace(triggerPattern, '').trim();
  if (!content && acceptedAttachments.length > 0) {
    content = buildAttachmentOnlyPrompt(acceptedAttachments.length);
  }
  if (!content) return;

  // ── Enqueue ──
  enqueueMessage({
    channelJid: jid,
    sender,
    senderName,
    content,
    timestamp,
    attachments: attachmentsJson,
  });
  logger.info({ jid, sender: senderName, len: content.length }, 'Message enqueued');
}

// Legacy supervisor controls are inert: the parent Pi owns child decisions.
const SUPERVISOR_BUTTON_PREFIX = 'supervisor:';
const SUPERVISOR_MODAL_PREFIX = 'supervisor-modal:';

async function handleSupervisorButton(interaction: ButtonInteraction): Promise<void> {
  await rejectLegacySupervisorControl(interaction);
}

async function handleSupervisorModal(interaction: ModalSubmitInteraction): Promise<void> {
  await rejectLegacySupervisorControl(interaction);
}

async function rejectLegacySupervisorControl(
  interaction: ButtonInteraction | ModalSubmitInteraction,
): Promise<void> {
  await interaction.reply({
    content: 'この内部相談は親エージェントが処理します。この操作は無効です。',
    ephemeral: true,
    allowedMentions: { parse: [] },
  });
}

// ── Outbound ──

const DISCORD_MAX_LENGTH = 2000;

export async function sendResponse(
  jid: string,
  text: string,
  signal?: AbortSignal,
): Promise<boolean> {
  if (!client) return false;

  const channelId = jid.replace(/^dc:/, '');

  try {
    const channel = await abortableDiscordRequest(client.channels.fetch(channelId), signal);
    if (!channel || !('send' in channel)) {
      logger.warn({ jid }, 'Channel not found or not text-based');
      return false;
    }

    const textChannel = channel as TextChannel;

    if (text.length <= DISCORD_MAX_LENGTH) {
      await abortableDiscordRequest(
        Promise.resolve().then(() => textChannel.send(discordTextPayload(text))),
        signal,
      );
    } else {
      // Split at line boundaries when possible
      const chunks = splitMessage(text, DISCORD_MAX_LENGTH);
      for (const chunk of chunks) {
        await abortableDiscordRequest(
          Promise.resolve().then(() => textChannel.send(discordTextPayload(chunk))),
          signal,
        );
      }
    }
    logger.info({ jid, length: text.length }, 'Response sent');
    return true;
  } catch (err: any) {
    if (err?.name !== 'AbortError') {
      logger.error({ jid, err: err.message }, 'Failed to send message');
    }
    return false;
  }
}

export function discordTextPayload(content: string): {
  content: string;
  allowedMentions: { parse: [] };
} {
  return { content, allowedMentions: { parse: [] } };
}

export async function setTyping(jid: string, signal?: AbortSignal): Promise<void> {
  if (!client) return;
  try {
    const channelId = jid.replace(/^dc:/, '');
    const channel = await abortableDiscordRequest(client.channels.fetch(channelId), signal);
    if (channel && 'sendTyping' in channel) {
      await abortableDiscordRequest((channel as TextChannel).sendTyping(), signal);
    }
  } catch {
    // best-effort
  }
}

function abortableDiscordRequest<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return promise;
  if (signal.aborted) return Promise.reject(abortError());

  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(abortError());
    signal.addEventListener('abort', onAbort, { once: true });
    promise.then(resolve, reject).finally(() => signal.removeEventListener('abort', onAbort));
  });
}

function abortError(): Error {
  const error = new Error('Discord request aborted');
  error.name = 'AbortError';
  return error;
}

export function stopDiscord(): void {
  if (eventLoopProbe) {
    clearInterval(eventLoopProbe);
    eventLoopProbe = undefined;
  }
  if (client) {
    client.destroy();
    client = null;
    logger.info('Discord bot stopped');
  }
}

export function getBotTag(): string | undefined {
  return client?.user?.tag;
}

// ── Helpers ──

function splitMessage(text: string, max: number): string[] {
  const chunks: string[] = [];
  let remaining = text;

  while (remaining.length > max) {
    // Try to split at last newline within limit
    let splitAt = remaining.lastIndexOf('\n', max);
    if (splitAt <= 0) splitAt = max; // hard split if no newline
    chunks.push(remaining.slice(0, splitAt));
    remaining = remaining.slice(splitAt).replace(/^\n/, '');
  }
  if (remaining) chunks.push(remaining);
  return chunks;
}

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}
