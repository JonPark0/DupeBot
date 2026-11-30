// Environment configuration. Docker Compose passes .env through env_file; for `npm run dev`
// a local .env is loaded with Node's built-in loader when present (no dotenv dependency).
import { existsSync } from 'node:fs';
import { RESPONSE_MODES, type ResponseMode } from './modes.ts';

export type { ResponseMode };

if (existsSync('.env')) process.loadEnvFile('.env');

function required(name: string): string {
  const value = process.env[name];
  if (!value) {
    console.error(`[config] ${name} is required`);
    process.exit(1);
  }
  return value;
}

function optional(name: string, fallback: string): string {
  const value = process.env[name];
  return value === undefined || value === '' ? fallback : value;
}

function number(name: string, fallback: number): number {
  const raw = process.env[name];
  if (raw === undefined || raw === '') return fallback;
  const value = Number(raw);
  if (!Number.isFinite(value) || value < 0) {
    console.error(`[config] ${name} must be a non-negative number (got "${raw}")`);
    process.exit(1);
  }
  return value;
}


function mode(name: string, fallback: ResponseMode): ResponseMode {
  const value = optional(name, fallback).toLowerCase();
  if (!(RESPONSE_MODES as readonly string[]).includes(value)) {
    console.error(`[config] ${name} must be one of ${RESPONSE_MODES.join(', ')} (got "${value}")`);
    process.exit(1);
  }
  return value as ResponseMode;
}

const BAZE_BASE_URL = 'https://factchat-cloud.mindlogic.ai/v1/gateway';

export type LlmProvider = 'anthropic' | 'openai' | 'baze';

/**
 * Which LLM answers the "same story?" question:
 *   anthropic  Anthropic API with ANTHROPIC_API_KEY
 *   baze       the Baze gateway (OpenAI-compatible) with BAZE_API_KEY; its Claude Haiku costs the same
 *   openai     any OpenAI-compatible endpoint: OPENAI_BASE_URL (default api.openai.com) + OPENAI_API_KEY
 * Default: the first of anthropic / baze / openai whose key is set. LLM_MODEL picks the model.
 */
function llmConfig() {
  const anthropicKey = optional('ANTHROPIC_API_KEY', '');
  const bazeKey = optional('BAZE_API_KEY', '');
  const openaiKey = optional('OPENAI_API_KEY', '');
  const fallback = anthropicKey ? 'anthropic' : bazeKey ? 'baze' : openaiKey ? 'openai' : 'none';
  const provider = optional('LLM_PROVIDER', fallback).toLowerCase();
  if (!['anthropic', 'openai', 'baze', 'none'].includes(provider)) {
    console.error(`[config] LLM_PROVIDER must be anthropic, baze, openai or none (got "${provider}")`);
    process.exit(1);
  }
  const model = optional('LLM_MODEL', optional('ANTHROPIC_MODEL', provider === 'openai' ? '' : 'claude-haiku-5-5'));
  if (provider === 'anthropic') {
    return { provider, apiKey: anthropicKey, baseUrl: '', model, missing: anthropicKey ? '' : 'ANTHROPIC_API_KEY not set' } as const;
  }
  if (provider === 'baze') {
    return {
      provider,
      apiKey: bazeKey,
      baseUrl: optional('BAZE_BASE_URL', BAZE_BASE_URL),
      model,
      missing: bazeKey ? '' : 'BAZE_API_KEY not set',
    } as const;
  }
  if (provider === 'openai') {
    const baseUrl = optional('OPENAI_BASE_URL', 'https://api.openai.com/v1');
    // a local server (Ollama, vLLM, LM Studio) may need no key; api.openai.com always does
    const needsKey = baseUrl.includes('api.openai.com');
    const missing = !model ? 'LLM_MODEL not set' : needsKey && !openaiKey ? 'OPENAI_API_KEY not set' : '';
    return { provider, apiKey: openaiKey, baseUrl, model, missing } as const;
  }
  return { provider: 'none', apiKey: '', baseUrl: '', model: '', missing: 'no LLM API key set' } as const;
}

export const config = {
  discordToken: required('DISCORD_TOKEN'),
  discordClientId: required('DISCORD_CLIENT_ID'),
  databaseUrl: required('DATABASE_URL'),

  // How long indexed messages are kept (days). Older entries are purged once a day.
  retentionDays: number('RETENTION_DAYS', 365),
  // When a relay bot is listed, wait this long before answering a member's post: the bot usually
  // deletes it and reposts the link within a second or two, and only the repost should be answered.
  relayGraceMs: number('RELAY_GRACE_MS', 4000),

  // Image handling
  imageMaxBytes: number('IMAGE_MAX_BYTES', 20 * 1024 * 1024),
  // Video attachments up to this size are downloaded and matched by exact bytes (0 = off).
  videoMaxBytes: number('VIDEO_MAX_BYTES', 100 * 1024 * 1024),
  imageMinSize: number('IMAGE_MIN_SIZE', 64),

  // Per-guild defaults (changeable with /dupe config)
  defaults: {
    emoji: optional('DEFAULT_EMOJI', '🔁'),
    semanticEmoji: optional('DEFAULT_SEMANTIC_EMOJI', '🤔'),
    mode: mode('DEFAULT_MODE', 'forward'),
    hammingThreshold: number('DEFAULT_HAMMING_THRESHOLD', 6),
    sameAuthorMinutes: number('DEFAULT_SAME_AUTHOR_MINUTES', 10),
  },

  // LLM semantic matching (optional; no key = disabled, everything else keeps working). See llm.ts.
  llm: llmConfig(),
  llmTimeoutMs: number('LLM_TIMEOUT_MS', 10000),
  llmDailyBudgetUsd: number('LLM_DAILY_BUDGET_USD', 0.5),
  llmPriceInputPerMTok: number('LLM_PRICE_INPUT_PER_MTOK', 0.1),
  llmPriceOutputPerMTok: number('LLM_PRICE_OUTPUT_PER_MTOK', 0.5),
  semanticMinConfidence: number('SEMANTIC_MIN_CONFIDENCE', 0.85),
  semanticWindowDays: number('SEMANTIC_WINDOW_DAYS', 14),
  semanticMaxCandidates: number('SEMANTIC_MAX_CANDIDATES', 5),
  semanticMinSimilarity: number('SEMANTIC_MIN_SIMILARITY', 0.15),
  semanticMaxBacklog: number('SEMANTIC_MAX_BACKLOG', 20),
};
