import { readdir, readFile } from 'node:fs/promises';
import pg from 'pg';
import { fromSigned64, toSigned64 } from '../detect/image.ts';
import type {
  Fingerprint,
  FingerprintKind,
  GuildSettings,
  IndexedHit,
  LlmUsage,
  MessageRef,
  ResponseRecord,
  SemanticCandidate,
  Store,
} from './types.ts';

// BIGINT (int8) as JS bigint instead of string
pg.types.setTypeParser(20, (value) => BigInt(value));

// db/migrations/NNN_*.sql, applied once each in filename order (DB 규칙 v1, docker_dev_conventions)
const MIGRATIONS_URL = new URL('../../db/migrations/', import.meta.url);
const MIGRATE_LOCK = "hashtext(current_database() || ':migrate')";

interface HitRow {
  guild_id: string;
  channel_id: string;
  message_id: string;
  author_id: string;
  posted_at: Date;
  kind: FingerprintKind;
  key: string;
  distance?: number;
}

function toHit(row: HitRow): IndexedHit {
  return {
    guildId: row.guild_id,
    channelId: row.channel_id,
    messageId: row.message_id,
    authorId: row.author_id,
    postedAt: row.posted_at,
    kind: row.kind,
    key: row.key,
    ...(row.distance === undefined ? {} : { distance: Number(row.distance) }),
  };
}

const HIT_COLUMNS = 'guild_id, channel_id, message_id, author_id, posted_at, kind, key';

export class PgStore implements Store {
  pool: pg.Pool;
  defaults: GuildSettings;
  settingsCache = new Map<string, GuildSettings>();

  constructor(connectionString: string, defaults: GuildSettings) {
    this.pool = new pg.Pool({ connectionString, max: 4, idleTimeoutMillis: 30_000 });
    this.defaults = defaults;
  }

  /**
   * Apply pending db/migrations/*.sql, each in its own transaction, recorded in
   * schema_migrations. Forward-only; an advisory lock serialises concurrent starts.
   * Returns the files applied in this run.
   */
  async migrate(): Promise<string[]> {
    const client = await this.pool.connect();
    const appliedNow: string[] = [];
    try {
      await client.query(`SELECT pg_advisory_lock(${MIGRATE_LOCK})`);
      await client.query(`
        CREATE TABLE IF NOT EXISTS schema_migrations (
          filename   TEXT PRIMARY KEY,
          applied_at TIMESTAMPTZ NOT NULL DEFAULT now()
        )`);
      const done = new Set(
        (await client.query<{ filename: string }>('SELECT filename FROM schema_migrations')).rows.map((r) => r.filename),
      );
      const files = (await readdir(MIGRATIONS_URL)).filter((f) => f.endsWith('.sql')).sort();
      for (const file of files) {
        if (done.has(file)) continue;
        const sql = await readFile(new URL(file, MIGRATIONS_URL), 'utf8');
        await client.query('BEGIN');
        try {
          await client.query(sql);
          await client.query('INSERT INTO schema_migrations (filename) VALUES ($1)', [file]);
          await client.query('COMMIT');
        } catch (err) {
          await client.query('ROLLBACK');
          throw new Error(`migration ${file} failed: ${(err as Error).message}`, { cause: err });
        }
        appliedNow.push(file);
      }
    } finally {
      await client.query(`SELECT pg_advisory_unlock(${MIGRATE_LOCK})`).catch(() => {});
      client.release();
    }
    return appliedNow;
  }

  async close(): Promise<void> {
    await this.pool.end();
  }

  async ping(): Promise<boolean> {
    try {
      await this.pool.query('SELECT 1');
      return true;
    } catch {
      return false;
    }
  }

  async getSettings(guildId: string): Promise<GuildSettings> {
    const cached = this.settingsCache.get(guildId);
    if (cached) return cached;
    const { rows } = await this.pool.query('SELECT * FROM guild_settings WHERE guild_id = $1', [guildId]);
    const row = rows[0];
    const settings: GuildSettings = row
      ? {
          emoji: row.emoji ?? this.defaults.emoji,
          semanticEmoji: row.semantic_emoji ?? this.defaults.semanticEmoji,
          mode: row.mode ?? this.defaults.mode,
          hammingThreshold: row.hamming_threshold ?? this.defaults.hammingThreshold,
          sameAuthorMinutes: row.same_author_minutes ?? this.defaults.sameAuthorMinutes,
          semanticEnabled: row.semantic_enabled,
          includeChannels: row.include_channels,
          excludeChannels: row.exclude_channels,
          relayBots: row.relay_bots ?? [],
          stickerId: row.sticker_id ?? null,
          stickerReact: row.sticker_react ?? false,
        }
      : { ...this.defaults };
    this.settingsCache.set(guildId, settings);
    return settings;
  }

  async updateSettings(guildId: string, patch: Partial<GuildSettings>): Promise<GuildSettings> {
    const next = { ...(await this.getSettings(guildId)), ...patch };
    // Settings that fall back to a configured default are stored only once someone sets them (NULL = the
    // default), so a changed default reaches guilds that never touched that setting.
    await this.pool.query(
      `INSERT INTO guild_settings AS current (guild_id, emoji, semantic_emoji, mode, hamming_threshold, same_author_minutes,
                                   semantic_enabled, include_channels, exclude_channels, relay_bots, sticker_id, sticker_react, updated_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, now())
       ON CONFLICT (guild_id) DO UPDATE SET
         emoji = COALESCE(EXCLUDED.emoji, current.emoji),
         semantic_emoji = COALESCE(EXCLUDED.semantic_emoji, current.semantic_emoji),
         mode = COALESCE(EXCLUDED.mode, current.mode),
         hamming_threshold = COALESCE(EXCLUDED.hamming_threshold, current.hamming_threshold),
         same_author_minutes = COALESCE(EXCLUDED.same_author_minutes, current.same_author_minutes),
         semantic_enabled = EXCLUDED.semantic_enabled, include_channels = EXCLUDED.include_channels,
         exclude_channels = EXCLUDED.exclude_channels, relay_bots = EXCLUDED.relay_bots,
         sticker_id = EXCLUDED.sticker_id, sticker_react = EXCLUDED.sticker_react, updated_at = now()`,
      [
        guildId,
        patch.emoji ?? null,
        patch.semanticEmoji ?? null,
        patch.mode ?? null,
        patch.hammingThreshold ?? null,
        patch.sameAuthorMinutes ?? null,
        next.semanticEnabled,
        next.includeChannels,
        next.excludeChannels,
        next.relayBots,
        next.stickerId,
        next.stickerReact,
      ],
    );
    this.settingsCache.set(guildId, next);
    return next;
  }

  async fingerprintsFor(messageId: string): Promise<Fingerprint[]> {
    const { rows } = await this.pool.query(
      'SELECT kind, key, dhash, title, description FROM fingerprints WHERE message_id = $1',
      [messageId],
    );
    return rows.map((row) => ({
      kind: row.kind,
      key: row.key,
      dhash: row.dhash === null ? null : fromSigned64(row.dhash),
      title: row.title,
      description: row.description,
    }));
  }

  async upsertFingerprints(ref: MessageRef, items: Fingerprint[]): Promise<void> {
    for (const item of items) {
      await this.pool.query(
        `INSERT INTO fingerprints (guild_id, channel_id, message_id, author_id, kind, key, dhash, title, description, posted_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)
         ON CONFLICT (message_id, kind, key) DO UPDATE SET
           title = COALESCE(EXCLUDED.title, fingerprints.title),
           description = COALESCE(EXCLUDED.description, fingerprints.description)`,
        [
          ref.guildId,
          ref.channelId,
          ref.messageId,
          ref.authorId,
          item.kind,
          item.key,
          item.dhash === null ? null : toSigned64(item.dhash).toString(),
          item.title,
          item.description,
          ref.postedAt,
        ],
      );
    }
  }

  async removeMessage(messageId: string): Promise<void> {
    await this.pool.query('DELETE FROM fingerprints WHERE message_id = $1', [messageId]);
    await this.pool.query('DELETE FROM responses WHERE message_id = $1', [messageId]);
  }

  async findExact(ref: MessageRef, kind: FingerprintKind, key: string): Promise<IndexedHit | null> {
    const { rows } = await this.pool.query(
      `SELECT ${HIT_COLUMNS} FROM fingerprints
       WHERE guild_id = $1 AND kind = $2 AND key = $3 AND message_id <> $4 AND posted_at <= $5
       ORDER BY posted_at ASC LIMIT 1`,
      [ref.guildId, kind, key, ref.messageId, ref.postedAt],
    );
    return rows[0] ? toHit(rows[0]) : null;
  }

  async findSimilarImage(ref: MessageRef, dhash: bigint, maxDistance: number): Promise<IndexedHit | null> {
    const { rows } = await this.pool.query(
      // the closest picture first (an older, merely similar one must not win over the real original), then the oldest
      `SELECT * FROM (
         SELECT ${HIT_COLUMNS}, bit_count((dhash # $4::bigint)::bit(64))::int AS distance FROM fingerprints
         WHERE guild_id = $1 AND kind = 'image' AND dhash IS NOT NULL AND message_id <> $2 AND posted_at <= $3
       ) near
       WHERE distance <= $5
       ORDER BY distance ASC, posted_at ASC LIMIT 1`,
      [ref.guildId, ref.messageId, ref.postedAt, toSigned64(dhash).toString(), maxDistance],
    );
    return rows[0] ? toHit(rows[0]) : null;
  }

  async semanticCandidates(
    ref: MessageRef,
    text: string,
    options: { sinceDays: number; limit: number; minSimilarity: number; excludeKeys: string[] },
  ): Promise<SemanticCandidate[]> {
    const { rows } = await this.pool.query(
      `SELECT * FROM (
         SELECT DISTINCT ON (message_id) guild_id, channel_id, message_id, author_id, posted_at, title, description,
                similarity(coalesce(title, '') || ' ' || coalesce(description, ''), $3) AS sim
         FROM fingerprints
         WHERE guild_id = $1 AND kind = 'url' AND title IS NOT NULL AND message_id <> $2
           AND posted_at <= $4 AND posted_at > $4 - make_interval(days => $5)
           AND NOT (key = ANY($6))
         ORDER BY message_id, sim DESC
       ) ranked
       WHERE sim >= $7
       ORDER BY sim DESC LIMIT $8`,
      [ref.guildId, ref.messageId, text, ref.postedAt, options.sinceDays, options.excludeKeys, options.minSimilarity, options.limit],
    );
    return rows.map((row) => ({
      guildId: row.guild_id,
      channelId: row.channel_id,
      messageId: row.message_id,
      authorId: row.author_id,
      postedAt: row.posted_at,
      title: row.title,
      description: row.description,
      similarity: Number(row.sim),
    }));
  }

  async isAllowlisted(guildId: string, item: Fingerprint, maxDistance: number): Promise<boolean> {
    const { rows } =
      item.dhash === null
        ? await this.pool.query('SELECT 1 FROM allowlist WHERE guild_id = $1 AND key = $2 LIMIT 1', [guildId, item.key])
        : await this.pool.query(
            `SELECT 1 FROM allowlist WHERE guild_id = $1
               AND (key = $2 OR (dhash IS NOT NULL AND bit_count((dhash # $3::bigint)::bit(64)) <= $4)) LIMIT 1`,
            [guildId, item.key, toSigned64(item.dhash).toString(), maxDistance],
          );
    return rows.length > 0;
  }

  async addAllowlist(guildId: string, items: Fingerprint[], userId: string): Promise<void> {
    for (const item of items) {
      await this.pool.query(
        `INSERT INTO allowlist (guild_id, key, dhash, added_by) VALUES ($1, $2, $3, $4)
         ON CONFLICT (guild_id, key) DO NOTHING`,
        [guildId, item.key, item.dhash === null ? null : toSigned64(item.dhash).toString(), userId],
      );
    }
  }

  async recordResponse(messageId: string, record: ResponseRecord): Promise<void> {
    await this.pool.query(
      'INSERT INTO responses (message_id, channel_id, bot_message_id, kind) VALUES ($1, $2, $3, $4)',
      [messageId, record.channelId, record.botMessageId, record.kind],
    );
  }

  async responsesFor(messageId: string): Promise<ResponseRecord[]> {
    const { rows } = await this.pool.query(
      'SELECT channel_id, bot_message_id, kind FROM responses WHERE message_id = $1',
      [messageId],
    );
    return rows.map((row) => ({ channelId: row.channel_id, botMessageId: row.bot_message_id, kind: row.kind }));
  }

  async deleteResponses(messageId: string): Promise<void> {
    await this.pool.query('DELETE FROM responses WHERE message_id = $1', [messageId]);
  }

  async getLlmUsage(day: string): Promise<LlmUsage> {
    const { rows } = await this.pool.query(
      'SELECT calls, input_tokens, output_tokens, usd FROM llm_usage WHERE day = $1',
      [day],
    );
    const row = rows[0];
    return row
      ? { calls: row.calls, inputTokens: Number(row.input_tokens), outputTokens: Number(row.output_tokens), usd: Number(row.usd) }
      : { calls: 0, inputTokens: 0, outputTokens: 0, usd: 0 };
  }

  async addLlmUsage(day: string, inputTokens: number, outputTokens: number, usd: number): Promise<void> {
    await this.pool.query(
      `INSERT INTO llm_usage (day, calls, input_tokens, output_tokens, usd) VALUES ($1, 1, $2, $3, $4)
       ON CONFLICT (day) DO UPDATE SET calls = llm_usage.calls + 1,
         input_tokens = llm_usage.input_tokens + EXCLUDED.input_tokens,
         output_tokens = llm_usage.output_tokens + EXCLUDED.output_tokens,
         usd = llm_usage.usd + EXCLUDED.usd`,
      [day, inputTokens, outputTokens, usd],
    );
  }

  async countForGuild(guildId: string): Promise<{ urls: number; images: number; files: number }> {
    const { rows } = await this.pool.query(
      `SELECT count(*) FILTER (WHERE kind = 'url') AS urls, count(*) FILTER (WHERE kind = 'image') AS images,
              count(*) FILTER (WHERE kind = 'file') AS files
       FROM fingerprints WHERE guild_id = $1`,
      [guildId],
    );
    return { urls: Number(rows[0]?.urls ?? 0), images: Number(rows[0]?.images ?? 0), files: Number(rows[0]?.files ?? 0) };
  }

  async purge(retentionDays: number): Promise<number> {
    if (retentionDays <= 0) return 0;
    const result = await this.pool.query(
      'DELETE FROM fingerprints WHERE posted_at < now() - make_interval(days => $1)',
      [retentionDays],
    );
    await this.pool.query('DELETE FROM responses WHERE created_at < now() - make_interval(days => $1)', [retentionDays]);
    await this.pool.query("DELETE FROM llm_usage WHERE day < current_date - 400");
    return result.rowCount ?? 0;
  }
}
