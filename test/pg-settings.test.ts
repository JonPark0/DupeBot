import assert from 'node:assert/strict';
import { test } from 'node:test';
import { PgStore } from '../src/store/pg.ts';
import { DEFAULT_SETTINGS } from './memory-store.ts';

test('changing one setting does not store the defaults of the others', async () => {
  const store = new PgStore('postgres://unused', DEFAULT_SETTINGS);
  const writes: unknown[][] = [];
  store.pool.query = (async (sql: string, params: unknown[]) => {
    if (sql.startsWith('INSERT')) writes.push(params);
    return { rows: [] };
  }) as never;

  const settings = await store.updateSettings('g1', { emoji: '👀' });

  assert.equal(settings.hammingThreshold, DEFAULT_SETTINGS.hammingThreshold);
  // guild, emoji, semantic emoji, mode, threshold, same-author minutes: null = follow the default
  assert.deepEqual(writes[0]!.slice(0, 6), ['g1', '👀', null, null, null, null]);
});
