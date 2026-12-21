import { randomUUID } from 'node:crypto';
import {
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  MessageFlags,
  ModalBuilder,
  TextInputBuilder,
  TextInputStyle,
  type ButtonInteraction,
  type ChatInputCommandInteraction,
  type ModalSubmitInteraction,
} from 'discord.js';
import { isDiscordOwner } from '../config.js';
import { enqueueMessage, getChannel } from '../db.js';
import { inspectTarget, secretPath, writeSecret } from './secret-file.js';

export const SECRET_PREFIX = 'pi-secret:';
type Request = {
  id: string;
  owner: string;
  channel: string;
  expires: number;
  overwrite?: { path: string; value: string; version: string };
};
// One owner, one active request. Never encode the path or value in Discord IDs.
let pending: Request | undefined;
let expiry: NodeJS.Timeout | undefined;
function begin(owner: string, channel: string, overwrite?: Request['overwrite']): string {
  const id = randomUUID();
  const ttl = overwrite ? 60_000 : 300_000;
  pending = { id, owner, channel, overwrite, expires: Date.now() + ttl };
  clearTimeout(expiry);
  expiry = setTimeout(() => {
    pending = undefined;
  }, ttl).unref();
  return id;
}

const privateReply = (content: string) => ({ content, flags: MessageFlags.Ephemeral as const });
const unavailable = privateReply('Unavailable or expired. Start again with /pi secret.');
const failed = privateReply('Secret operation failed. Check the destination and retry.');

export async function openSecretModal(
  i: ChatInputCommandInteraction,
  ensureChannel: (i: ChatInputCommandInteraction) => unknown,
): Promise<void> {
  try {
    if (!isDiscordOwner(i.user.id) || !i.channelId || !ensureChannel(i)) {
      await i.reply(unavailable);
      return;
    }
    const id = begin(i.user.id, i.channelId);
    const path = new TextInputBuilder()
      .setCustomId('path')
      .setLabel('File path (~/ or absolute; shared with agent)')
      .setStyle(TextInputStyle.Short)
      .setMaxLength(1024)
      .setRequired(true);
    const value = new TextInputBuilder()
      .setCustomId('value')
      .setLabel('Secret (sent through Discord)')
      .setStyle(TextInputStyle.Paragraph)
      .setRequired(true);
    await i.showModal(
      new ModalBuilder()
        .setCustomId(`${SECRET_PREFIX}submit:${id}`)
        .setTitle('Save secret')
        .addComponents(
          new ActionRowBuilder<TextInputBuilder>().addComponents(path),
          new ActionRowBuilder<TextInputBuilder>().addComponents(value),
        ),
    );
  } catch {
    await i.reply(failed).catch(() => {});
  }
}

export async function handleSecretInteraction(
  i: ModalSubmitInteraction | ButtonInteraction,
): Promise<void> {
  try {
    const request = pending;
    if (
      !isDiscordOwner(i.user.id) ||
      !request ||
      request.owner !== i.user.id ||
      request.channel !== i.channelId ||
      Date.now() >= request.expires ||
      !getChannel(`dc:${i.channelId}`)
    ) {
      await i.reply(unavailable);
      return;
    }
    const matches = (action: string) => i.customId === `${SECRET_PREFIX}${action}:${request.id}`;
    let path: string, value: string, version: string | undefined;
    if (i.isModalSubmit() && matches('submit') && !request.overwrite) {
      pending = undefined;
      path = secretPath(i.fields.getTextInputValue('path'));
      value = i.fields.getTextInputValue('value');
      if (!value) throw new Error('Empty value');
      const existing = inspectTarget(path);
      if (existing) {
        const id = begin(i.user.id, i.channelId, { path, value, version: existing });
        const row = new ActionRowBuilder<ButtonBuilder>().addComponents(
          new ButtonBuilder()
            .setCustomId(`${SECRET_PREFIX}confirm:${id}`)
            .setLabel('Overwrite')
            .setStyle(ButtonStyle.Danger),
          new ButtonBuilder()
            .setCustomId(`${SECRET_PREFIX}cancel:${id}`)
            .setLabel('Cancel')
            .setStyle(ButtonStyle.Secondary),
        );
        await i.reply({
          ...privateReply('The destination exists. Replace it within 60 seconds?'),
          components: [row],
        });
        return;
      }
    } else if (i.isButton() && request.overwrite && (matches('confirm') || matches('cancel'))) {
      pending = undefined;
      if (matches('cancel')) {
        await i.update({ content: 'Cancelled.', components: [] });
        return;
      }
      ({ path, value, version } = request.overwrite);
    } else {
      await i.reply(unavailable);
      return;
    }
    writeSecret(path, value, version);
    let status = 'Secret saved. Agent notified.';
    try {
      enqueueMessage({
        channelJid: `dc:${i.channelId}`,
        sender: i.user.id,
        senderName: 'Gateway',
        timestamp: new Date().toISOString(),
        content: `Secret file: ${JSON.stringify(path)}. Do not display or disclose its contents.`,
      });
    } catch {
      status = 'Secret saved, but agent notification failed.';
    }
    if (i.isButton()) await i.update({ content: status, components: [] });
    else await i.reply(privateReply(status));
  } catch {
    // Discord errors can carry the entire interaction. Never forward or log them.
    await i.reply(failed).catch(() => {});
  }
}
