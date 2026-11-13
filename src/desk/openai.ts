import type { ExceptionCandidates } from './candidates.js';
import type { Usage } from './pricing.js';
import { INSTRUCTIONS, proposalSchema, renderInput } from './prompt.js';

/** One model call: the text it produced, or why it produced none. */
export interface ModelCall {
  text: string | null;
  problem: string | null;
  usage: Usage;
  latencyMs: number;
}

/** What the desk needs from a model. OpenAI is the first; a second provider can be a fallback. */
export interface DeskModel {
  readonly name: string;
  propose(input: ExceptionCandidates, feedback?: string): Promise<ModelCall>;
}

/** The provider could not be reached or answered with an error. Retrying may help when retryable. */
export class ModelError extends Error {
  constructor(
    message: string,
    readonly retryable: boolean,
  ) {
    super(message);
  }
}

export interface OpenAiConfig {
  apiKey: string;
  model: string;
  reasoningEffort: 'none' | 'low' | 'medium' | 'high';
  baseUrl?: string;
  timeoutMs?: number;
}

interface ResponsesBody {
  status: string;
  incomplete_details?: { reason?: string } | null;
  output?: { type: string; content?: { type: string; text?: string; refusal?: string }[] }[];
  usage?: {
    input_tokens: number;
    input_tokens_details?: { cached_tokens?: number };
    output_tokens: number;
  };
}

/**
 * The Responses API over plain fetch: one endpoint, no SDK. Structured output with a strict
 * schema; store: false so remittance data is not retained by the provider. No retries here:
 * the caller decides, and a retry costs money.
 */
export class OpenAiDeskModel implements DeskModel {
  readonly name: string;

  constructor(private readonly config: OpenAiConfig) {
    this.name = config.model;
  }

  async propose(input: ExceptionCandidates, feedback?: string): Promise<ModelCall> {
    const started = performance.now();
    let res: Response;
    try {
      res = await fetch(`${this.config.baseUrl ?? 'https://api.openai.com'}/v1/responses`, {
        method: 'POST',
        headers: { authorization: `Bearer ${this.config.apiKey}`, 'content-type': 'application/json' },
        body: JSON.stringify({
          model: this.config.model,
          store: false,
          reasoning: { effort: this.config.reasoningEffort },
          max_output_tokens: 4000,
          instructions: INSTRUCTIONS,
          input: renderInput(input, feedback),
          text: {
            format: {
              type: 'json_schema',
              name: 'desk_proposal',
              strict: true,
              schema: proposalSchema(input),
            },
          },
        }),
        signal: AbortSignal.timeout(this.config.timeoutMs ?? 30_000),
      });
    } catch (err) {
      throw new ModelError(`OpenAI request failed: ${(err as Error).message}`, true);
    }
    if (!res.ok) {
      const detail = (await res.text()).slice(0, 300);
      throw new ModelError(
        `OpenAI answered ${res.status}: ${detail}`,
        res.status === 429 || res.status >= 500,
      );
    }

    const body = (await res.json()) as ResponsesBody;
    const usage: Usage = {
      input_tokens: body.usage?.input_tokens ?? 0,
      cached_input_tokens: body.usage?.input_tokens_details?.cached_tokens ?? 0,
      output_tokens: body.usage?.output_tokens ?? 0,
    };
    const latencyMs = Math.round(performance.now() - started);
    const content = body.output?.find((o) => o.type === 'message')?.content ?? [];
    const refusal = content.find((c) => c.type === 'refusal')?.refusal;
    const text = content.find((c) => c.type === 'output_text')?.text ?? null;

    if (body.status !== 'completed') {
      return {
        text: null,
        problem: `response ${body.status} (${body.incomplete_details?.reason ?? 'no reason'})`,
        usage,
        latencyMs,
      };
    }
    if (refusal) return { text: null, problem: `refused: ${refusal}`, usage, latencyMs };
    if (text === null) return { text: null, problem: 'no output text', usage, latencyMs };
    return { text, problem: null, usage, latencyMs };
  }
}
