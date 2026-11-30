import Anthropic from '@anthropic-ai/sdk';

// The LLM providers the semantic check can use. Each backend turns one question into one answer
// and sorts every failure into an LlmError kind, so SemanticJudge decides cooldowns the same way
// for all of them:
//   anthropic: the Anthropic API (Claude) through the official SDK
//   openai:    any OpenAI-compatible Chat Completions endpoint (OpenAI, the Baze gateway, a local server)

export type LlmErrorKind =
  /** bad key or no permission: pause long */
  | 'auth'
  /** the model (or the endpoint) does not exist: switch off until the config changes */
  | 'gone'
  /** the account has no credit or quota left: pause long */
  | 'credit'
  /** the provider rejected the request itself: pause long, it would repeat on every message */
  | 'bad-request'
  /** rate limit, 5xx, timeout, network: pause briefly */
  | 'transient';

export class LlmError extends Error {
  kind: LlmErrorKind;
  status: number | null;

  constructor(kind: LlmErrorKind, status: number | null, message: string) {
    super(message);
    this.name = 'LlmError';
    this.kind = kind;
    this.status = status;
  }
}

export interface LlmRequest {
  system?: string;
  user: string;
  maxTokens: number;
  /** JSON schema the answer must follow (structured output) */
  schema?: Record<string, unknown>;
}

export interface LlmReply {
  /** the answer text, or null when there is none */
  text: string | null;
  /** false when the answer was cut off or refused; such an answer is not used */
  finished: boolean;
  /** provider-specific end reason, for logs */
  stopReason: string;
  inputTokens: number;
  outputTokens: number;
}

export interface LlmBackend {
  /** for logs and /status, e.g. "anthropic" or "openai (factchat-cloud.mindlogic.ai)" */
  label: string;
  model: string;
  ask(request: LlmRequest): Promise<LlmReply>;
}

const CREDIT_TEXT = /credit|balance|quota|billing|payment/i;

// ── Anthropic ──

/** The part of the Anthropic SDK client this module uses, so tests can pass a fake. */
export interface AnthropicClient {
  messages: {
    create(params: Anthropic.MessageCreateParamsNonStreaming): Promise<Anthropic.Message>;
  };
}

export function classifyAnthropicError(err: unknown): LlmError {
  if (err instanceof LlmError) return err;
  const message = (err as Error)?.message ?? String(err);
  if (err instanceof Anthropic.AuthenticationError || err instanceof Anthropic.PermissionDeniedError) {
    return new LlmError('auth', err.status, message);
  }
  if (err instanceof Anthropic.NotFoundError || (err instanceof Anthropic.APIError && err.status === 410)) {
    return new LlmError('gone', err.status ?? null, message);
  }
  if (err instanceof Anthropic.BadRequestError) {
    return new LlmError(CREDIT_TEXT.test(message) ? 'credit' : 'bad-request', 400, message);
  }
  const status = err instanceof Anthropic.APIError ? (err.status ?? null) : null;
  return new LlmError('transient', status, message);
}

export class AnthropicBackend implements LlmBackend {
  label = 'anthropic';
  client: AnthropicClient;
  model: string;

  constructor(client: AnthropicClient, model: string) {
    this.client = client;
    this.model = model;
  }

  async ask(request: LlmRequest): Promise<LlmReply> {
    let message: Anthropic.Message;
    try {
      message = await this.client.messages.create({
        model: this.model,
        max_tokens: request.maxTokens,
        thinking: { type: 'disabled' },
        output_config: request.schema
          ? { effort: 'low', format: { type: 'json_schema', schema: request.schema } }
          : { effort: 'low' },
        ...(request.system ? { system: request.system } : {}),
        messages: [{ role: 'user', content: request.user }],
      });
    } catch (err) {
      throw classifyAnthropicError(err);
    }
    const text = message.content.find((block) => block.type === 'text');
    return {
      text: text && text.type === 'text' ? text.text : null,
      finished: message.stop_reason === 'end_turn' || message.stop_reason === 'stop_sequence',
      stopReason: String(message.stop_reason),
      inputTokens:
        message.usage.input_tokens + (message.usage.cache_creation_input_tokens ?? 0) + (message.usage.cache_read_input_tokens ?? 0),
      outputTokens: message.usage.output_tokens,
    };
  }
}

// ── OpenAI-compatible Chat Completions ──

export interface OpenAiOptions {
  /** e.g. https://api.openai.com/v1 or https://factchat-cloud.mindlogic.ai/v1/gateway */
  baseUrl: string;
  apiKey: string;
  model: string;
  timeoutMs: number;
  /** looked up per call by default, so tests can swap globalThis.fetch */
  fetch?: typeof fetch;
}

interface ChatCompletion {
  choices?: { message?: { content?: string | null; refusal?: string | null }; finish_reason?: string | null }[];
  usage?: { prompt_tokens?: number; completion_tokens?: number };
}

/** Error text from the common OpenAI-compatible shapes: {error:{message,code}} or {detail:{message}}. */
function errorText(body: string): string {
  try {
    const json = JSON.parse(body) as Record<string, any>;
    const e = json.error ?? json.detail ?? json;
    const parts = [e?.code, e?.type, e?.message ?? (typeof e === 'string' ? e : null)].filter(Boolean);
    if (parts.length) return parts.join(': ');
  } catch {
    /* not JSON */
  }
  return body.slice(0, 300);
}

export function classifyOpenAiStatus(status: number, text: string): LlmErrorKind {
  if (status === 401 || status === 403) return 'auth';
  if (status === 404 || status === 410) return 'gone';
  if (status === 402) return 'credit';
  if (status === 429) return /insufficient_quota|credit|balance|billing/i.test(text) ? 'credit' : 'transient';
  if (status === 400 || status === 422) return CREDIT_TEXT.test(text) ? 'credit' : 'bad-request';
  return 'transient';
}

export class OpenAiBackend implements LlmBackend {
  label: string;
  model: string;
  options: OpenAiOptions;

  constructor(options: OpenAiOptions) {
    this.options = options;
    this.model = options.model;
    let host = options.baseUrl;
    try {
      host = new URL(options.baseUrl).host;
    } catch {
      /* keep as given */
    }
    this.label = `openai (${host})`;
  }

  async ask(request: LlmRequest): Promise<LlmReply> {
    const { baseUrl, apiKey, model, timeoutMs } = this.options;
    const doFetch = this.options.fetch ?? ((input: string, init: RequestInit) => globalThis.fetch(input, init));
    const messages = [
      ...(request.system ? [{ role: 'system', content: request.system }] : []),
      { role: 'user', content: request.user },
    ];
    let response: Response;
    try {
      response = await doFetch(`${baseUrl.replace(/\/+$/, '')}/chat/completions`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...(apiKey ? { Authorization: `Bearer ${apiKey}` } : {}) },
        body: JSON.stringify({
          model,
          max_tokens: request.maxTokens,
          messages,
          ...(request.schema
            ? { response_format: { type: 'json_schema', json_schema: { name: 'answer', strict: true, schema: request.schema } } }
            : {}),
        }),
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch (err) {
      const { name, message } = err as Error;
      throw new LlmError('transient', null, name === 'TimeoutError' ? 'timed out' : message);
    }

    const body = await response.text().catch(() => '');
    if (!response.ok) {
      const text = errorText(body);
      throw new LlmError(classifyOpenAiStatus(response.status, text), response.status, `HTTP ${response.status}: ${text}`);
    }
    let json: ChatCompletion;
    try {
      json = JSON.parse(body) as ChatCompletion;
    } catch {
      throw new LlmError('transient', response.status, `not JSON: ${body.slice(0, 200)}`);
    }
    const choice = json.choices?.[0];
    const refused = Boolean(choice?.message?.refusal);
    return {
      text: refused ? null : (choice?.message?.content ?? null),
      finished: !refused && choice?.finish_reason === 'stop',
      stopReason: refused ? 'refusal' : String(choice?.finish_reason ?? 'none'),
      inputTokens: json.usage?.prompt_tokens ?? 0,
      outputTokens: json.usage?.completion_tokens ?? 0,
    };
  }
}
