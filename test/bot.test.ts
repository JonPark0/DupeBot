import assert from 'node:assert/strict';
import { test } from 'node:test';
import { type ChatInputCommandInteraction, type Client, Collection, type Message } from 'discord.js';
import { Bot } from '../src/bot.ts';
import { Detector } from '../src/dupe/detector.ts';
import { SemanticJudge } from '../src/semantic/judge.ts';
import { DEFAULT_SETTINGS, MemoryStore } from './memory-store.ts';

// Bot with the real detector and responder; only Discord itself is faked.

const T0 = Date.parse('2026-11-22T00:00:00Z');

function setup() {
  const store = new MemoryStore();
  store.settings.set('g1', { ...DEFAULT_SETTINGS, mode: 'reply', semanticEnabled: false });
  const deleted: string[] = [];
  const replies: string[] = [];
  const posts = new Map<string, unknown>();
  const channel = {
    id: 'c1',
    parentId: null,
    isThread: () => false,
    isTextBased: () => true,
    isDMBased: () => false,
    permissionsFor: () => ({ has: () => true }),
    messages: {
      fetch: async (id: string) => posts.get(id),
      delete: async (id: string) => void deleted.push(id),
    },
  };
  const client = { user: { id: 'self' }, channels: { fetch: async () => channel } } as unknown as Client;
  const post = (id: string, authorId: string, content: string, minutes: number): Message => {
    const message = {
      id,
      content,
      client,
      channel,
      channelId: 'c1',
      guildId: 'g1',
      guild: { roles: { everyone: {} }, stickers: { cache: new Map() } },
      author: { id: authorId, bot: false },
      member: null,
      webhookId: null,
      applicationId: null,
      reference: null,
      system: false,
      partial: false,
      mentions: { users: new Map() },
      attachments: new Map(),
      embeds: [],
      url: `https://discord.test/${id}`,
      createdAt: new Date(T0 + minutes * 60_000),
      createdTimestamp: T0 + minutes * 60_000,
      inGuild: () => true,
      react: async () => undefined,
      reply: async () => {
        const reply = { id: `reply-${replies.length + 1}`, channelId: 'c1' };
        replies.push(reply.id);
        return reply;
      },
    };
    posts.set(id, message);
    return message as unknown as Message;
  };
  const judge = new SemanticJudge({ client: null, model: 'm', usage: store, dailyBudgetUsd: 0, priceInputPerMTok: 0, priceOutputPerMTok: 0 });
  const bot = new Bot({
    client,
    store,
    detector: new Detector({ store, hashImageUrl: async () => null, imageMaxBytes: 0 }),
    judge,
    semantic: { windowDays: 14, maxCandidates: 5, minSimilarity: 0.15, minConfidence: 0.85 },
    semanticMaxBacklog: 10,
    startedAt: T0,
    retentionDays: 0,
    relayGraceMs: 0,
  });
  return { bot, store, post, replies, deleted };
}

test("deleting a repost deletes the bot's answer to it", async () => {
  const { bot, post, replies, deleted } = setup();
  await bot.onMessage(post('old', 'alice', 'https://news.example/1', 0));
  const repost = post('new', 'bob', 'https://news.example/1', 60);
  await bot.onMessage(repost);
  assert.deepEqual(replies, ['reply-1']);

  await bot.onMessageDelete(repost);
  assert.deepEqual(deleted, ['reply-1']);
});

test('a post edited while it is being answered gets one answer', async () => {
  const { bot, post, replies } = setup();
  await bot.onMessage(post('old', 'alice', 'https://news.example/1 https://news.example/2', 0));
  await Promise.all([
    bot.onMessage(post('new', 'bob', 'https://news.example/1', 60)),
    bot.onMessage(post('new', 'bob', 'https://news.example/2', 60)),
  ]);
  assert.deepEqual(replies, ['reply-1']);
});

test('a stale original is skipped and the next-oldest post is answered', async () => {
  const { bot, store, post, replies } = setup();
  await bot.onMessage(post('gone', 'alice', 'https://news.example/1', 0));
  await bot.onMessage(post('mid', 'alice', 'https://news.example/1', 5)); // own correction, not answered
  bot.client.channels.fetch = (async () => ({
    id: 'c1',
    isTextBased: () => true,
    isDMBased: () => false,
    permissionsFor: () => ({ has: () => true }),
    messages: {
      fetch: async (id: string) => {
        if (id === 'gone') throw await unknownMessage();
        return { id, url: 'u', createdTimestamp: T0 };
      },
    },
  })) as never;
  await bot.onMessage(post('new', 'bob', 'https://news.example/1', 60));
  assert.deepEqual(replies, ['reply-1']);
  assert.deepEqual(await store.fingerprintsFor('gone'), []);
});

async function unknownMessage() {
  const { DiscordAPIError } = await import('discord.js');
  return new DiscordAPIError({ code: 10008, message: 'Unknown Message' }, 10008, 404, 'GET', 'u', {});
}

function backfillInteraction(deferReply: () => Promise<void>) {
  const channel = { id: 'c1', name: 'c1', isTextBased: () => true, messages: { fetch: async () => new Collection() } };
  const answers: string[] = [];
  const interaction = {
    guildId: 'g1',
    options: { getChannel: () => channel, getInteger: () => null },
    deferReply,
    reply: async (r: { content: string }) => void answers.push(r.content),
    editReply: async (text: string) => void answers.push(text),
  } as unknown as ChatInputCommandInteraction<'cached'>;
  return { interaction, answers };
}

test('a backfill whose reply fails does not block the next one', async () => {
  const { bot } = setup();
  const failing = backfillInteraction(async () => {
    throw new Error('Unknown interaction');
  });
  await assert.rejects(bot.backfill(failing.interaction), /Unknown interaction/);

  const next = backfillInteraction(async () => undefined);
  await bot.backfill(next.interaction);
  assert.match(next.answers.at(-1)!, /색인 완료/);
});
