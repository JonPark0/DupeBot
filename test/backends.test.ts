import assert from 'node:assert/strict';
import { test } from 'node:test';
import Anthropic from '@anthropic-ai/sdk';
import {
  classifyAnthropicError,
  classifyOpenAiStatus,
  LlmError,
  OpenAiBackend,
} from '../src/semantic/backends.ts';
import { CREDIT_COOLDOWN_MS, SemanticJudge } from '../src/semantic/judge.ts';
import { MemoryStore } from './memory-store.ts';

interface Sent {
  url: string;
  headers: Record<string, string>;
  body: Record<string, any>;
}

/** An OpenAI-compatible endpoint that answers with the queued responses in order. */
function fakeEndpoint(responses: (Response | Error)[]) {
  const sent: Sent[] = [];
  const fetchImpl = (async (url: string, init: RequestInit) => {
    sent.push({ url, headers: init.headers as Record<string, string>, body: JSON.parse(String(init.body)) });
    const next = responses.shift();
    if (!next) throw new Error('no more fake responses');
    if (next instanceof Error) throw next;
    return next;
  }) as unknown as typeof fetch;
  return { fetchImpl, sent };
}

const completion = (content: string | null, finish = 'stop', refusal: string | null = null) =>
  new Response(
    JSON.stringify({
      choices: [{ message: { role: 'assistant', content, refusal }, finish_reason: finish }],
      usage: { prompt_tokens: 300, completion_tokens: 20 },
    }),
    { status: 200, headers: { 'content-type': 'application/json' } },
  );
const failure = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

const subject = { title: 'Apple announces M6 chip', description: null };
const candidates = [
  { title: 'Samsung earnings', description: null },
  { title: 'M6 chip unveiled by Apple', description: null },
];

function judgeWith(responses: (Response | Error)[], now = { t: 0 }) {
  const { fetchImpl, sent } = fakeEndpoint(responses);
  const backend = new OpenAiBackend({
    baseUrl: 'https://factchat-cloud.mindlogic.ai/v1/gateway/',
    apiKey: 'test-key',
    model: 'claude-haiku-5-5',
    timeoutMs: 1000,
    fetch: fetchImpl,
  });
  const judge = new SemanticJudge({
    backend,
    usage: new MemoryStore(),
    dailyBudgetUsd: 0,
    priceInputPerMTok: 0.1,
    priceOutputPerMTok: 0.5,
    now: () => now.t,
  });
  return { judge, sent, backend };
}

test('an OpenAI-compatible endpoint gets a chat completion with a JSON schema, and its verdict is used', async () => {
  const { judge, sent, backend } = judgeWith([completion('{"match_index":1,"confidence":0.93}')]);
  assert.equal(backend.label, 'openai (factchat-cloud.mindlogic.ai)');
  assert.deepEqual(await judge.judge(subject, candidates), { index: 1, confidence: 0.93 });

  const [request] = sent;
  assert.equal(request.url, 'https://factchat-cloud.mindlogic.ai/v1/gateway/chat/completions');
  assert.equal(request.headers.Authorization, 'Bearer test-key');
  assert.equal(request.body.model, 'claude-haiku-5-5');
  assert.equal(request.body.messages[0].role, 'system');
  assert.equal(request.body.response_format.type, 'json_schema');
  assert.deepEqual(request.body.response_format.json_schema.schema.required, ['match_index', 'confidence']);
  assert.equal(judge.todayCalls, 1);
  assert.ok(Math.abs(judge.todayUsd - (300 * 0.1 + 20 * 0.5) / 1e6) < 1e-12);
});

test('a cut-off, refused or malformed answer is not used and causes no pause', async () => {
  const { judge } = judgeWith([
    completion('{"match_index":1', 'length'),
    completion(null, 'stop', 'I cannot help with that'),
    completion('not json'),
  ]);
  for (let i = 0; i < 3; i++) assert.equal(await judge.judge(subject, candidates), null);
  assert.equal(judge.isAvailable(), true);
});

test('no credit (402, or 429 insufficient_quota) pauses for 6 hours', async () => {
  const now = { t: 0 };
  const { judge } = judgeWith(
    [failure(402, { error: { message: 'Payment required' } }), failure(429, { error: { code: 'insufficient_quota', message: 'quota' } })],
    now,
  );
  assert.equal(await judge.judge(subject, candidates), null);
  assert.equal(judge.isAvailable(), false);
  assert.equal((await judge.status()).reason, '크레딧 또는 사용 한도 부족');
  now.t += CREDIT_COOLDOWN_MS - 1;
  assert.equal(judge.isAvailable(), false);
  now.t += 1;
  assert.equal(await judge.judge(subject, candidates), null);
  assert.equal(judge.cooldownUntil, now.t + CREDIT_COOLDOWN_MS);
});

test('an unknown model (404) switches the feature off; a plain 429 or a network error pauses briefly', async () => {
  const gone = judgeWith([failure(404, { detail: { code: 404, message: "Model 'x' not found" } })]);
  await gone.judge.judge(subject, candidates);
  assert.equal(gone.judge.state, 'failed');

  const now = { t: 0 };
  const busy = judgeWith([failure(429, { error: { message: 'rate limited' } }), new TypeError('fetch failed')], now);
  await busy.judge.judge(subject, candidates);
  assert.equal(busy.judge.cooldownUntil, 60_000);
  now.t = 60_000;
  await busy.judge.judge(subject, candidates);
  assert.equal(busy.judge.cooldownUntil, 120_000);
});

test('status codes and messages map to the right kind', () => {
  assert.equal(classifyOpenAiStatus(401, ''), 'auth');
  assert.equal(classifyOpenAiStatus(403, ''), 'auth');
  assert.equal(classifyOpenAiStatus(404, ''), 'gone');
  assert.equal(classifyOpenAiStatus(402, ''), 'credit');
  assert.equal(classifyOpenAiStatus(429, 'insufficient_quota'), 'credit');
  assert.equal(classifyOpenAiStatus(429, 'slow down'), 'transient');
  assert.equal(classifyOpenAiStatus(400, 'Your credit balance is too low'), 'credit');
  assert.equal(classifyOpenAiStatus(400, 'bad schema'), 'bad-request');
  assert.equal(classifyOpenAiStatus(503, ''), 'transient');
});

test("Anthropic's low-credit 400 is treated as out of credit, not as a bad request", () => {
  const headers = new Headers();
  const lowCredit = new Anthropic.BadRequestError(
    400,
    { type: 'error', error: { type: 'invalid_request_error', message: 'Your credit balance is too low to access the Anthropic API.' } },
    'Your credit balance is too low to access the Anthropic API.',
    headers,
  );
  assert.equal(classifyAnthropicError(lowCredit).kind, 'credit');
  const badSchema = new Anthropic.BadRequestError(400, {}, 'output_config.format: invalid schema', headers);
  assert.equal(classifyAnthropicError(badSchema).kind, 'bad-request');
  assert.ok(classifyAnthropicError(new Error('socket hang up')) instanceof LlmError);
});
