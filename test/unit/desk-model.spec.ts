import { createServer, type IncomingMessage, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import type { Candidate, ExceptionCandidates } from '../../src/desk/candidates.js';
import {
  LlmDeskModel,
  ModelError,
  withRetries,
  type DeskModel,
  type LlmConfig,
  type ModelCall,
} from '../../src/desk/llm.js';
import { costUsd, parsePrice, PRICES, SpendLimit } from '../../src/desk/pricing.js';
import { proposalSchema } from '../../src/desk/prompt.js';
import { proposeWithModel } from '../../src/desk/proposer.js';
import { validateProposal } from '../../src/desk/validate.js';

const candidate = (ref: string, fields: Partial<Candidate> = {}): Candidate => ({
  expected_payment_id: `id-${ref}`,
  order_ref: ref,
  amount: '100.00',
  expected_date: '2026-11-05',
  status: 'open',
  settled_by_line_id: null,
  reference_similarity: 0.6,
  amount_difference: '0.00',
  days_apart: 1,
  ...fields,
});

const exception = (type: string, candidates: Candidate[]): ExceptionCandidates => ({
  exception: { id: 'x', type, status: 'open' },
  line: {
    id: 'l',
    reference: 'ORD-1',
    counterparty: 'courier_a',
    gross: '100.00',
    fee: '5.00',
    value_date: '2026-11-06',
  },
  candidates,
});

const propose = (action: string, id: string | null, rationale = 'because') => ({
  action,
  expected_payment_id: id,
  rationale,
});

describe('validateProposal', () => {
  const unmatched = exception('unmatched_remittance', [
    candidate('ORD-1'),
    candidate('ORD-2', { amount_difference: '12.00' }),
    candidate('ORD-3', { status: 'reconciled' }),
  ]);

  it('accepts a match to an offered, open order with the exact amount', () => {
    expect(validateProposal(propose('manual_match', 'id-ORD-1'), unmatched).ok).toBe(true);
  });

  it('rejects an order that was not offered, one whose amount differs, and one already settled', () => {
    expect(validateProposal(propose('manual_match', 'id-ORD-999'), unmatched)).toMatchObject({ ok: false });
    expect(validateProposal(propose('manual_match', 'id-ORD-2'), unmatched)).toMatchObject({ ok: false });
    expect(validateProposal(propose('manual_match', 'id-ORD-3'), unmatched)).toMatchObject({ ok: false });
  });

  it('allows accept_short only on amount_mismatch, for an open order the line short-pays', () => {
    const short = exception('amount_mismatch', [candidate('ORD-1', { amount_difference: '12.00' })]);
    expect(validateProposal(propose('accept_short', 'id-ORD-1'), short).ok).toBe(true);
    expect(validateProposal(propose('accept_short', 'id-ORD-2'), unmatched)).toMatchObject({ ok: false });
    const overpaid = exception('amount_mismatch', [candidate('ORD-1', { amount_difference: '-3.00' })]);
    expect(validateProposal(propose('accept_short', 'id-ORD-1'), overpaid)).toMatchObject({ ok: false });
    // The write-off goes against the order the reference names (ORD-1 here), never another one.
    const other = exception('amount_mismatch', [
      candidate('ORD-1', { amount_difference: '12.00' }),
      candidate('ORD-9', { amount_difference: '4.00' }),
    ]);
    expect(validateProposal(propose('accept_short', 'id-ORD-9'), other)).toMatchObject({
      ok: false,
      reason: 'accept_short must name the referenced order ORD-1',
    });
  });

  it('allows flag_duplicate only for a settled order on already_reconciled', () => {
    const dup = exception('already_reconciled', [candidate('ORD-1', { status: 'reconciled' })]);
    expect(validateProposal(propose('flag_duplicate', 'id-ORD-1'), dup).ok).toBe(true);
    expect(validateProposal(propose('flag_duplicate', 'id-ORD-1'), unmatched)).toMatchObject({ ok: false });
    const open = exception('already_reconciled', [candidate('ORD-1')]);
    expect(validateProposal(propose('flag_duplicate', 'id-ORD-1'), open)).toMatchObject({ ok: false });
  });

  it('accepts needs_human whatever id came with it, and rejects anything not shaped like a proposal', () => {
    expect(validateProposal(propose('needs_human', 'id-ORD-1'), unmatched)).toMatchObject({
      ok: true,
      proposal: { expected_payment_id: null },
    });
    expect(validateProposal(propose('write_off', 'id-ORD-1'), unmatched)).toMatchObject({ ok: false });
    expect(validateProposal(propose('manual_match', 'id-ORD-1', ''), unmatched)).toMatchObject({ ok: false });
    expect(validateProposal(undefined, unmatched)).toMatchObject({ ok: false });
  });
});

describe('proposalSchema', () => {
  it('limits the id to the offered candidates or null', () => {
    const schema = proposalSchema(
      exception('unmatched_remittance', [candidate('ORD-1'), candidate('ORD-2')]),
    );
    expect(schema.properties.expected_payment_id.enum).toEqual(['id-ORD-1', 'id-ORD-2', null]);
    expect(schema.properties.action.enum).toEqual([
      'manual_match',
      'accept_short',
      'flag_duplicate',
      'needs_human',
    ]);
    expect(schema.additionalProperties).toBe(false);
  });
});

describe('costUsd and SpendLimit', () => {
  it('prices uncached input, cached input and output separately', () => {
    // gpt-6-luna: 0.10 in, 0.01 cached, 0.50 out per 1M.
    const usd = costUsd(PRICES['gpt-6-luna'], {
      input_tokens: 2000,
      cached_input_tokens: 1000,
      output_tokens: 400,
    });
    expect(usd).toBeCloseTo((1000 * 0.1 + 1000 * 0.01 + 400 * 0.5) / 1_000_000, 12);
  });

  it('reads a price override and refuses anything that is not three non-negative numbers', () => {
    expect(parsePrice('0.15, 0.075 ,0.6')).toEqual({ input: 0.15, cachedInput: 0.075, output: 0.6 });
    expect(parsePrice('0,0,0')).toEqual({ input: 0, cachedInput: 0, output: 0 });
    for (const bad of ['', '1,2', '1,2,3,4', '-1,0,0', '1,x,2', '1e3,0,0'])
      expect(parsePrice(bad)).toBeNull();
  });

  it('is exhausted once the limit is reached', () => {
    const limit = new SpendLimit(0.01);
    limit.add(0.006);
    expect(limit.exhausted).toBe(false);
    limit.add(0.005);
    expect(limit.exhausted).toBe(true);
  });
});

describe('proposeWithModel', () => {
  const input = exception('unmatched_remittance', [
    candidate('ORD-1'),
    candidate('ORD-2', { amount_difference: '9.00' }),
  ]);
  const usage = { input_tokens: 1000, cached_input_tokens: 0, output_tokens: 100 };

  /** Answers with the scripted texts in turn and records the feedback it was given. */
  function scripted(...texts: (string | null)[]) {
    const feedback: (string | undefined)[] = [];
    const model: DeskModel = {
      name: 'gpt-6-luna',
      price: PRICES['gpt-6-luna'],
      propose: async (_input, fb): Promise<ModelCall> => {
        feedback.push(fb);
        const text = texts.shift() ?? null;
        return { text, problem: text === null ? 'no output text' : null, usage, latencyMs: 10 };
      },
    };
    return { model, feedback };
  }

  it('re-asks once with the reason, and accepts a valid second answer', async () => {
    const { model, feedback } = scripted(
      JSON.stringify(propose('manual_match', 'id-ORD-2')),
      JSON.stringify(propose('manual_match', 'id-ORD-1')),
    );
    const decision = await proposeWithModel(model, input);
    expect(decision).toMatchObject({
      valid: true,
      attempts: 2,
      proposal: { expected_payment_id: 'id-ORD-1' },
    });
    expect(feedback[0]).toBeUndefined();
    expect(feedback[1]).toContain('differs from ORD-2');
    expect(decision.costUsd).toBeCloseTo(
      costUsd(PRICES['gpt-6-luna'], { ...usage, input_tokens: 2000, output_tokens: 200 }),
      12,
    );
  });

  it('turns two invalid answers into needs_human, never passing them on', async () => {
    const { model } = scripted('not json', JSON.stringify(propose('manual_match', 'id-ORD-999')));
    const decision = await proposeWithModel(model, input);
    expect(decision).toMatchObject({
      valid: false,
      attempts: 2,
      proposal: { action: 'needs_human', expected_payment_id: null },
    });
    expect(decision.problems).toHaveLength(2);
  });
});

describe('LlmDeskModel against a fake provider', () => {
  let server: Server;
  let baseUrl: string;
  let requests: { path?: string; headers: IncomingMessage['headers']; body: Record<string, unknown> }[];
  let reply: (res: import('node:http').ServerResponse) => void;

  beforeAll(async () => {
    server = createServer((req, res) => {
      let raw = '';
      req.on('data', (c) => (raw += c));
      req.on('end', () => {
        requests.push({ path: req.url, headers: req.headers, body: JSON.parse(raw) });
        reply(res);
      });
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });
  afterAll(() => server.close());
  beforeEach(() => (requests = []));

  const model = (timeoutMs = 2000, overrides: Partial<LlmConfig> = {}) =>
    new LlmDeskModel({
      api: 'responses',
      baseUrl: `${baseUrl}/v1`,
      apiKey: 'sk-test',
      model: 'gpt-6-luna',
      price: PRICES['gpt-6-luna'],
      reasoningEffort: 'low',
      sendStoreFalse: true,
      timeoutMs,
      ...overrides,
    });
  const json = (status: number, body: unknown) => (res: import('node:http').ServerResponse) => {
    res.writeHead(status, { 'content-type': 'application/json' });
    res.end(JSON.stringify(body));
  };
  const input = exception('unmatched_remittance', [candidate('ORD-1')]);

  it('sends a strict structured-output request that is not stored, and reads text and usage', async () => {
    reply = json(200, {
      status: 'completed',
      output: [
        { type: 'reasoning' },
        { type: 'message', content: [{ type: 'output_text', text: '{"action":"needs_human"}' }] },
      ],
      usage: { input_tokens: 1200, input_tokens_details: { cached_tokens: 200 }, output_tokens: 90 },
    });
    const call = await model().propose(input);

    expect(call).toMatchObject({
      text: '{"action":"needs_human"}',
      problem: null,
      usage: { input_tokens: 1200, cached_input_tokens: 200, output_tokens: 90 },
    });
    const [sent] = requests;
    expect(sent.path).toBe('/v1/responses');
    expect(sent.headers.authorization).toBe('Bearer sk-test');
    expect(sent.body).toMatchObject({ model: 'gpt-6-luna', store: false, reasoning: { effort: 'low' } });
    expect(sent.body.text).toMatchObject({
      format: { type: 'json_schema', strict: true, name: 'desk_proposal' },
    });
    expect(String(sent.body.input)).toContain('ORD-1');
  });

  it('reports a refusal or an incomplete response as a problem, with the usage still counted', async () => {
    reply = json(200, {
      status: 'completed',
      output: [{ type: 'message', content: [{ type: 'refusal', refusal: 'cannot help' }] }],
      usage: { input_tokens: 10, output_tokens: 5 },
    });
    expect(await model().propose(input)).toMatchObject({ text: null, problem: 'refused: cannot help' });

    reply = json(200, {
      status: 'incomplete',
      incomplete_details: { reason: 'max_output_tokens' },
      output: [],
      usage: { input_tokens: 10, output_tokens: 4000 },
    });
    expect(await model().propose(input)).toMatchObject({
      problem: 'response incomplete (max_output_tokens)',
      usage: { output_tokens: 4000 },
    });
  });

  it('throws a retryable error for 429 and 5xx, a final one for 4xx, and a retryable one on timeout', async () => {
    reply = json(429, { error: 'slow down' });
    await expect(model().propose(input)).rejects.toMatchObject({ retryable: true });
    reply = json(400, { error: 'bad schema' });
    await expect(model().propose(input)).rejects.toMatchObject({ retryable: false });

    reply = (res) => setTimeout(() => json(200, {})(res), 500);
    const err = await model(100)
      .propose(input)
      .catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ModelError);
    expect(err).toMatchObject({ retryable: true });
  });

  it('sends no store field, no reasoning and no key when the provider takes none', async () => {
    reply = json(200, {
      status: 'completed',
      output: [{ type: 'message', content: [{ type: 'output_text', text: '{}' }] }],
      usage: { input_tokens: 1, output_tokens: 1 },
    });
    await model(2000, { apiKey: undefined, sendStoreFalse: false, reasoningEffort: 'omit' }).propose(input);
    const [sent] = requests;
    expect(sent.headers.authorization).toBeUndefined();
    expect(sent.body).not.toHaveProperty('store');
    expect(sent.body).not.toHaveProperty('reasoning');
  });

  it("passes on the provider's Retry-After in seconds with a 429", async () => {
    reply = (res) => {
      res.writeHead(429, { 'content-type': 'application/json', 'retry-after': '2.5' });
      res.end('{}');
    };
    await expect(model().propose(input)).rejects.toMatchObject({ retryable: true, retryAfterMs: 2500 });
  });

  describe('over Chat Completions', () => {
    const chat = () => model(2000, { api: 'chat_completions', sendStoreFalse: false });

    it('sends a strict structured-output request and reads text and usage', async () => {
      reply = json(200, {
        choices: [{ finish_reason: 'stop', message: { content: '{"action":"needs_human"}' } }],
        usage: { prompt_tokens: 900, prompt_tokens_details: { cached_tokens: 100 }, completion_tokens: 40 },
      });
      const call = await chat().propose(input, 'try again');

      expect(call).toMatchObject({
        text: '{"action":"needs_human"}',
        problem: null,
        usage: { input_tokens: 900, cached_input_tokens: 100, output_tokens: 40 },
      });
      const [sent] = requests;
      expect(sent.path).toBe('/v1/chat/completions');
      expect(sent.body).toMatchObject({ model: 'gpt-6-luna', reasoning_effort: 'low', max_tokens: 4000 });
      expect(sent.body).not.toHaveProperty('store');
      expect(sent.body.response_format).toMatchObject({
        type: 'json_schema',
        json_schema: { name: 'desk_proposal', strict: true },
      });
      const messages = sent.body.messages as { role: string; content: string }[];
      expect(messages.map((m) => m.role)).toEqual(['system', 'user']);
      expect(messages[1].content).toContain('ORD-1');
      expect(messages[1].content).toContain('try again');
    });

    it('reports a cut-off answer, a refusal or an empty answer as a problem, with the usage counted', async () => {
      const usage = { prompt_tokens: 10, completion_tokens: 4000 };
      reply = json(200, { choices: [{ finish_reason: 'length', message: { content: '{"act' } }], usage });
      expect(await chat().propose(input)).toMatchObject({
        text: null,
        problem: 'response incomplete (length)',
        usage: { output_tokens: 4000 },
      });
      reply = json(200, {
        choices: [{ finish_reason: 'stop', message: { content: null, refusal: 'no' } }],
        usage,
      });
      expect(await chat().propose(input)).toMatchObject({ text: null, problem: 'refused: no' });
      reply = json(200, { choices: [], usage });
      expect(await chat().propose(input)).toMatchObject({ text: null, problem: 'no output text' });
    });
  });
});

describe('withRetries', () => {
  const input = exception('unmatched_remittance', [candidate('ORD-1')]);
  const ok: ModelCall = {
    text: '{}',
    problem: null,
    usage: { input_tokens: 1, cached_input_tokens: 0, output_tokens: 1 },
    latencyMs: 1,
  };

  /** Throws the scripted errors in turn, then answers. */
  function flaky(...errors: ModelError[]) {
    let calls = 0;
    const model: DeskModel = {
      name: 'm',
      price: PRICES['gpt-6-luna'],
      propose: async () => {
        calls++;
        const err = errors.shift();
        if (err) throw err;
        return ok;
      },
    };
    return { model, calls: () => calls };
  }

  it("waits the provider's Retry-After, or backs off exponentially, then answers", async () => {
    const waits: number[] = [];
    const { model, calls } = flaky(
      new ModelError('429', true, 3000),
      new ModelError('503', true),
      new ModelError('503', true),
    );
    const call = await withRetries(model, { sleep: async (ms) => void waits.push(ms) }).propose(input);
    expect(call).toBe(ok);
    expect(calls()).toBe(4);
    expect(waits).toEqual([3000, 2000, 4000]);
  });

  it('does not retry a final error, gives up after the tries, and never waits out a spent daily quota', async () => {
    const sleep = async () => {};
    const final = flaky(new ModelError('400', false));
    await expect(withRetries(final.model, { sleep }).propose(input)).rejects.toMatchObject({
      message: '400',
    });
    expect(final.calls()).toBe(1);

    const always = flaky(...Array.from({ length: 9 }, () => new ModelError('503', true)));
    await expect(withRetries(always.model, { tries: 3, sleep }).propose(input)).rejects.toMatchObject({
      message: '503',
    });
    expect(always.calls()).toBe(3);

    const quota = flaky(new ModelError('429 daily', true, 3_600_000));
    await expect(withRetries(quota.model, { sleep }).propose(input)).rejects.toMatchObject({
      message: '429 daily',
    });
    expect(quota.calls()).toBe(1);
  });
});
