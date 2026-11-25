import type { ExceptionCandidates } from './candidates.js';
import type { Price, Usage } from './pricing.js';
import { INSTRUCTIONS, proposalSchema, renderInput } from './prompt.js';

/** One model call: the text it produced, or why it produced none. */
export interface ModelCall {
  text: string | null;
  problem: string | null;
  usage: Usage;
  latencyMs: number;
}

/** What the desk needs from a model, whichever provider serves it. */
export interface DeskModel {
  readonly name: string;
  readonly price: Price;
  propose(input: ExceptionCandidates, feedback?: string): Promise<ModelCall>;
}

/** The provider could not be reached or answered with an error. Retrying may help when retryable. */
export class ModelError extends Error {
  constructor(
    message: string,
    readonly retryable: boolean,
    /** From the provider's Retry-After header, when it sent one. */
    readonly retryAfterMs?: number,
  ) {
    super(message);
  }
}

/**
 * The two wire formats almost every provider speaks: OpenAI's Responses API (OpenAI, Groq) and
 * Chat Completions (Gemini, Ollama, OpenRouter, vLLM, and most others).
 */
export type WireApi = 'responses' | 'chat_completions';

export interface LlmConfig {
  api: WireApi;
  /** Up to and including the version segment, e.g. https://api.openai.com/v1 */
  baseUrl: string;
  /** Optional, for local servers that need none. */
  apiKey?: string;
  model: string;
  price: Price;
  /** 'omit' sends no reasoning setting, for models that reject one. */
  reasoningEffort: 'none' | 'low' | 'medium' | 'high' | 'omit';
  /** OpenAI keeps responses unless told not to; other providers reject the field. */
  sendStoreFalse: boolean;
  timeoutMs?: number;
}

interface ResponsesBody {
  status: string;
  incomplete_details?: { reason?: string } | null;
  output?: { type: string; content?: { type: string; text?: string; refusal?: string }[] }[];
  usage?: { input_tokens: number; input_tokens_details?: { cached_tokens?: number }; output_tokens: number };
}

interface ChatBody {
  choices?: { finish_reason?: string; message?: { content?: string | null; refusal?: string | null } }[];
  usage?: {
    prompt_tokens: number;
    prompt_tokens_details?: { cached_tokens?: number };
    completion_tokens: number;
  };
}

/**
 * One model behind either wire format, over plain fetch: a visible request and no SDK. Structured
 * output with a strict schema; the server validates the answer anyway, because not every provider
 * enforces the schema. No retries here: the caller decides, and a retry costs money.
 */
export class LlmDeskModel implements DeskModel {
  readonly name: string;
  readonly price: Price;

  constructor(private readonly config: LlmConfig) {
    this.name = config.model;
    this.price = config.price;
  }

  async propose(input: ExceptionCandidates, feedback?: string): Promise<ModelCall> {
    const { api, baseUrl } = this.config;
    const started = performance.now();
    const body =
      api === 'responses' ? this.responsesRequest(input, feedback) : this.chatRequest(input, feedback);
    const headers: Record<string, string> = { 'content-type': 'application/json' };
    if (this.config.apiKey) headers.authorization = `Bearer ${this.config.apiKey}`;

    let res: Response;
    try {
      res = await fetch(
        `${baseUrl.replace(/\/+$/, '')}/${api === 'responses' ? 'responses' : 'chat/completions'}`,
        {
          method: 'POST',
          headers,
          body: JSON.stringify(body),
          signal: AbortSignal.timeout(this.config.timeoutMs ?? 30_000),
        },
      );
    } catch (err) {
      throw new ModelError(`model request failed: ${(err as Error).message}`, true);
    }
    if (!res.ok) {
      const detail = (await res.text()).slice(0, 300);
      throw new ModelError(
        `model answered ${res.status}: ${detail}`,
        res.status === 429 || res.status >= 500,
        retryAfterMs(res.headers.get('retry-after')),
      );
    }

    const json: unknown = await res.json();
    const latencyMs = Math.round(performance.now() - started);
    const read = api === 'responses' ? readResponses(json as ResponsesBody) : readChat(json as ChatBody);
    return { ...read, latencyMs };
  }

  private reasoning() {
    return this.config.reasoningEffort === 'omit' ? undefined : this.config.reasoningEffort;
  }

  private responsesRequest(input: ExceptionCandidates, feedback?: string) {
    const effort = this.reasoning();
    return {
      model: this.config.model,
      ...(this.config.sendStoreFalse ? { store: false } : {}),
      ...(effort ? { reasoning: { effort } } : {}),
      max_output_tokens: 4000,
      instructions: INSTRUCTIONS,
      input: renderInput(input, feedback),
      text: {
        format: { type: 'json_schema', name: 'desk_proposal', strict: true, schema: proposalSchema(input) },
      },
    };
  }

  private chatRequest(input: ExceptionCandidates, feedback?: string) {
    const effort = this.reasoning();
    return {
      model: this.config.model,
      ...(this.config.sendStoreFalse ? { store: false } : {}),
      ...(effort ? { reasoning_effort: effort } : {}),
      max_tokens: 4000,
      messages: [
        { role: 'system', content: INSTRUCTIONS },
        { role: 'user', content: renderInput(input, feedback) },
      ],
      response_format: {
        type: 'json_schema',
        json_schema: { name: 'desk_proposal', strict: true, schema: proposalSchema(input) },
      },
    };
  }
}

function readResponses(body: ResponsesBody): Omit<ModelCall, 'latencyMs'> {
  const usage: Usage = {
    input_tokens: body.usage?.input_tokens ?? 0,
    cached_input_tokens: body.usage?.input_tokens_details?.cached_tokens ?? 0,
    output_tokens: body.usage?.output_tokens ?? 0,
  };
  const content = body.output?.find((o) => o.type === 'message')?.content ?? [];
  const refusal = content.find((c) => c.type === 'refusal')?.refusal;
  const text = content.find((c) => c.type === 'output_text')?.text ?? null;
  if (body.status !== 'completed') {
    return {
      text: null,
      problem: `response ${body.status} (${body.incomplete_details?.reason ?? 'no reason'})`,
      usage,
    };
  }
  if (refusal) return { text: null, problem: `refused: ${refusal}`, usage };
  if (text === null) return { text: null, problem: 'no output text', usage };
  return { text, problem: null, usage };
}

function readChat(body: ChatBody): Omit<ModelCall, 'latencyMs'> {
  const usage: Usage = {
    input_tokens: body.usage?.prompt_tokens ?? 0,
    cached_input_tokens: body.usage?.prompt_tokens_details?.cached_tokens ?? 0,
    output_tokens: body.usage?.completion_tokens ?? 0,
  };
  const choice = body.choices?.[0];
  const finish = choice?.finish_reason;
  if (finish && finish !== 'stop') return { text: null, problem: `response incomplete (${finish})`, usage };
  if (choice?.message?.refusal) return { text: null, problem: `refused: ${choice.message.refusal}`, usage };
  const text = choice?.message?.content;
  if (!text) return { text: null, problem: 'no output text', usage };
  return { text, problem: null, usage };
}

/** Retry-After in seconds (the form providers send); an HTTP date is ignored. */
function retryAfterMs(header: string | null): number | undefined {
  if (!header || !/^\d+(\.\d+)?$/.test(header.trim())) return undefined;
  return Math.ceil(Number(header) * 1000);
}

/**
 * Retries rate limits and provider errors with the provider's Retry-After, or exponential backoff.
 * A wait longer than maxWaitMs (a spent daily quota) is not waited out: the error is rethrown.
 * For batch runs such as the eval; the worker instead falls back to the rules at once.
 */
export function withRetries(
  model: DeskModel,
  { tries = 6, maxWaitMs = 60_000, sleep = (ms: number) => new Promise((r) => setTimeout(r, ms)) } = {},
): DeskModel {
  return {
    name: model.name,
    price: model.price,
    async propose(input, feedback) {
      for (let attempt = 1; ; attempt++) {
        try {
          return await model.propose(input, feedback);
        } catch (err) {
          if (!(err instanceof ModelError) || !err.retryable || attempt >= tries) throw err;
          const wait = err.retryAfterMs ?? 1000 * 2 ** (attempt - 1);
          if (wait > maxWaitMs) throw err;
          await sleep(wait);
        }
      }
    },
  };
}
