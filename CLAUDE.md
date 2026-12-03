# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## Repository Overview

DupeBot is a Discord bot that spots reposted links and images in a server, reacts with an emoji
and forwards (or links) the original post right below. Optional LLM check (Anthropic, the Baze
gateway or any OpenAI-compatible API) for the same story posted under a different URL. Self-hosted with Docker Compose on an arm64 home server.

**Stack:** TypeScript 7, Node.js 26, discord.js v14, PostgreSQL 18 (own container, `pg_trgm`), sharp,
`@anthropic-ai/sdk`.

## Layout

- [src/index.ts](src/index.ts): startup: schema migration (retries until Postgres is up), Discord client, command registration, daily purge
- [src/bot.ts](src/bot.ts): event handlers (create/update/delete) and commands (`/dupe`, `/status`, "중복 아님")
- [src/detect/](src/detect/): URL normalization, image hashing (sha256 + dHash), video sha256 (streamed), what to collect from a message
- [src/dupe/detector.ts](src/dupe/detector.ts): index a message, find the earliest match
- [src/dupe/decide.ts](src/dupe/decide.ts): forward / reply / react, including the private-channel rule
- [src/dupe/respond.ts](src/dupe/respond.ts): the Discord side of a response
- [src/dupe/relay.ts](src/dupe/relay.ts): which bot posts count (link-fixer relay bots) and as whom
- [src/semantic/judge.ts](src/semantic/judge.ts): the "same story?" call with cooldowns, daily budget, startup probe; every failure returns null
- [src/semantic/backends.ts](src/semantic/backends.ts): LLM providers (Anthropic SDK, OpenAI-compatible fetch) and how their errors map to cooldowns
- [src/store/](src/store/): `Store` interface and `PgStore`; tests use `test/memory-store.ts`
- [db/migrations/](db/migrations/): schema as forward-only `NNN_*.sql`, applied by the bot on start and recorded in `schema_migrations` (`PgStore.migrate`)

## Commands

```bash
npm install
npm run typecheck
npm test                 # no DB / Discord / network needed
npm run build            # dist/ (what the image runs: node dist/index.js)
docker compose up -d --build
docker compose logs -f dupe-bot
docker compose exec db psql -U dupebot -d dupebot
```

## Shared rules

- DB: follows [docker_dev_conventions / DB 규칙 v1](https://github.com/JonPark0/docker_dev_conventions/blob/main/docs/database.md).
  Exceptions: the migration runner lives in `PgStore.migrate` (same behaviour as the reference `migrate.mjs`);
  postgres runs with reduced `shared_buffers`/`max_connections` for the arm64 server.
- Check that document before changing the compose `db` service, `.env` variables, migrations or backups.
- New schema changes: add `db/migrations/NNN_name.sql`; never edit a merged migration.
- Backups are not in this repo: the server's `~/site-backup/backup.sh` (`sites.conf` line `dupebot|dupebot-db|`) sends daily dumps to R2.

## Source rules (Node runs src/*.ts directly in dev)

- Relative imports use the `.ts` extension; `tsc` rewrites them to `.js` in `dist/`
- Type-only imports use `import type` / `{ type X }`
- No `enum`, `namespace` or constructor parameter properties; use `as const` objects
- `src/config.ts` reads the environment on import (and exits on missing values): modules that tests
  import must not import it at runtime; shared constants live in `src/modes.ts`

## Invariants

- Exact matching never depends on the LLM API. `SemanticJudge.judge()` returns null on any failure.
- Only fingerprints are stored (hashes, IDs, timestamps, link preview title/description); no message text, no images.
- Never forward or link an original the repost's audience can't see (`chooseAction`).
- Backfill indexes without reacting.
- Bot and webhook posts are ignored unless the guild lists them with `/dupe relay`; a listed bot's post
  counts as the first member it mentions (`src/dupe/relay.ts`).
