import request from 'supertest';
import type { ExceptionCandidates } from '../../src/desk/candidates.js';
import { DeskProcessor } from '../../src/desk/desk.processor.js';
import { ModelError, type DeskModel, type ModelCall } from '../../src/desk/llm.js';
import { PRICES } from '../../src/desk/pricing.js';
import { api, createTenant, seedExternal, startApp, type ExternalSeed, type TestApp } from './harness.js';

const ACTOR = 'reviewer@merchant.test';

const order = (ref: string, amount: string) => ({
  order_ref: ref,
  counterparty: 'courier_a',
  amount,
  currency: 'PKR',
  expected_date: '2026-11-05',
});

/** Orders and lines, one matcher run, then a proposal for every exception. */
async function scenario(t: TestApp, orders: object[], lines: ExternalSeed[]) {
  const tenant = await createTenant(t.prisma);
  expect((await api(t.app, tenant.auth).expected(orders)).status).toBe(200);
  const lineIds = await seedExternal(t.prisma, tenant.tenantId, lines);
  await t.matcher.runTenant(tenant.tenantId);
  const server = () => request(t.app.getHttpServer());
  // With workers running, the worker's own match job (triggered by the orders) may hold the line
  // while the run above skips it; so wait for the exception to be committed, whoever opens it.
  const exceptionOf = async (lineId: string) => {
    for (const deadline = Date.now() + 10_000; ;) {
      const found = await t.prisma.reconException.findFirst({ where: { externalTransactionId: lineId } });
      if (found) return found.id;
      if (Date.now() > deadline) throw new Error(`no exception for line ${lineId}`);
      await new Promise((r) => setTimeout(r, 50));
    }
  };
  const proposalOf = async (lineId: string) => {
    const exceptionId = await exceptionOf(lineId);
    expect(await t.desk.propose(tenant.tenantId, exceptionId)).toBe('created');
    return t.prisma.deskProposal.findFirstOrThrow({ where: { exceptionId } });
  };
  return {
    ...tenant,
    lineIds,
    exceptionOf,
    proposalOf,
    list: (query = '') => server().get(`/v1/desk/proposals${query}`).set('Authorization', tenant.auth),
    accept: (id: string, auth = tenant.auth) =>
      server().post(`/v1/desk/proposals/${id}/accept`).set('Authorization', auth).send({ actor: ACTOR }),
    reject: (id: string) =>
      server()
        .post(`/v1/desk/proposals/${id}/reject`)
        .set('Authorization', tenant.auth)
        .send({ actor: ACTOR, reason: 'wrong order' }),
    balance: async (code: string) => (await api(t.app, tenant.auth).balance(code)).body.balance as string,
  };
}

describe('desk review queue (rules)', () => {
  let t: TestApp;
  beforeAll(async () => {
    t = await startApp({ workers: false });
  });
  afterAll(async () => {
    await t?.close();
  });

  it('makes one proposal per exception: actionable ones wait for review, needs_human is escalated', async () => {
    const s = await scenario(
      t,
      [order('ORD-1', '100.00'), order('ORD-A', '75.00'), order('ORD-B', '75.00')],
      [
        { reference: 'ORD-1', gross: 9000n },
        { reference: null, gross: 7500n },
      ],
    );
    const short = await s.proposalOf(s.lineIds[0]);
    expect(short).toMatchObject({ source: 'rules', action: 'accept_short', status: 'pending', valid: true });
    const ambiguous = await s.proposalOf(s.lineIds[1]);
    expect(ambiguous).toMatchObject({ action: 'needs_human', status: 'escalated', expectedPaymentId: null });
    expect(await t.desk.propose(s.tenantId, short.exceptionId)).toBe('exists');

    expect((await s.list()).body.items.map((p: { id: string }) => p.id)).toEqual([short.id]);
    expect((await s.list('?status=escalated')).body.items.map((p: { id: string }) => p.id)).toEqual([
      ambiguous.id,
    ]);
    expect((await s.accept(ambiguous.id)).status).toBe(409);
  });

  it('accepting a match resolves the exception through the normal flow, once, with the reviewer as actor', async () => {
    const s = await scenario(
      t,
      [order('ORD-100234', '100.00')],
      [{ reference: 'ORD-10024', gross: 10000n, fee: 500n, ageHours: 73 }],
    );
    const proposal = await s.proposalOf(s.lineIds[0]);
    expect(proposal.action).toBe('manual_match');

    const res = await s.accept(proposal.id);
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({
      status: 'accepted',
      reviewedBy: ACTOR,
      exception: { status: 'resolved' },
    });
    expect(await s.balance('bank')).toBe('95.00');
    const event = await t.prisma.exceptionEvent.findFirstOrThrow({
      where: { exceptionId: proposal.exceptionId, action: 'resolved' },
    });
    expect(event).toMatchObject({
      actor: ACTOR,
      details: { resolution: 'manual_match', desk_proposal_id: proposal.id },
    });

    expect((await s.accept(proposal.id)).status).toBe(200); // replay
    expect(await t.prisma.match.count({ where: { tenantId: s.tenantId } })).toBe(1);
    expect((await s.reject(proposal.id)).status).toBe(409);
  });

  it('accepting a short payment writes off the shortfall; a duplicate is dismissed with a note', async () => {
    const s = await scenario(
      t,
      [order('ORD-1', '100.00'), order('ORD-2', '50.00')],
      [
        { reference: 'ORD-1', gross: 9000n },
        { reference: 'ORD-2', gross: 5000n },
        { reference: 'ORD-2', gross: 5000n },
      ],
    );
    expect((await s.accept((await s.proposalOf(s.lineIds[0])).id)).status).toBe(200);
    expect(await s.balance('writeoff:short_remittance')).toBe('10.00');

    const settled = await t.prisma.match.findFirstOrThrow({
      where: { tenantId: s.tenantId, externalTransactionId: { in: s.lineIds.slice(1) } },
    });
    const duplicateLine = s.lineIds.slice(1).find((id) => id !== settled.externalTransactionId)!;
    const duplicate = await s.proposalOf(duplicateLine);
    expect(duplicate.action).toBe('flag_duplicate');
    expect((await s.accept(duplicate.id)).status).toBe(200);
    expect(
      (await t.prisma.externalTransaction.findUniqueOrThrow({ where: { id: duplicateLine } })).status,
    ).toBe('dismissed');
    expect(
      (await t.prisma.reconException.findUniqueOrThrow({ where: { id: duplicate.exceptionId } }))
        .resolutionNote,
    ).toBe('duplicate of ORD-2, already settled');
  });

  it('a rejected proposal leaves the exception open; one resolved by hand first is superseded', async () => {
    const s = await scenario(
      t,
      [order('ORD-1', '100.00'), order('ORD-2', '80.00')],
      [
        { reference: 'ORD-1', gross: 9000n },
        { reference: 'ORD-2', gross: 7000n },
      ],
    );
    const rejected = await s.proposalOf(s.lineIds[0]);
    expect((await s.reject(rejected.id)).body).toMatchObject({
      status: 'rejected',
      reviewNote: 'wrong order',
    });
    expect(
      (await t.prisma.reconException.findUniqueOrThrow({ where: { id: rejected.exceptionId } })).status,
    ).toBe('open');
    expect((await s.accept(rejected.id)).status).toBe(409);

    const overtaken = await s.proposalOf(s.lineIds[1]);
    const byHand = await request(t.app.getHttpServer())
      .post(`/v1/exceptions/${overtaken.exceptionId}/resolve`)
      .set('Authorization', s.auth)
      .send({ resolution: 'dismiss', note: 'handled by phone', actor: ACTOR });
    expect(byHand.status).toBe(200);
    expect((await t.prisma.deskProposal.findUniqueOrThrow({ where: { id: overtaken.id } })).status).toBe(
      'superseded',
    );
    expect((await s.accept(overtaken.id)).status).toBe(409);
  });

  it('two reviewers accepting at once resolve the exception once', async () => {
    const s = await scenario(t, [order('ORD-1', '100.00')], [{ reference: 'ORD-1', gross: 9000n }]);
    const proposal = await s.proposalOf(s.lineIds[0]);
    const responses = await Promise.all([s.accept(proposal.id), s.accept(proposal.id)]);
    expect(responses.map((r) => r.status)).toEqual([200, 200]);
    expect(
      await t.prisma.ledgerTransaction.count({ where: { tenantId: s.tenantId, kind: 'manual_match' } }),
    ).toBe(1);
    expect(
      await t.prisma.exceptionEvent.count({
        where: { exceptionId: proposal.exceptionId, action: 'resolved' },
      }),
    ).toBe(1);
  });

  it('another tenant cannot see or accept a proposal', async () => {
    const s = await scenario(t, [order('ORD-1', '100.00')], [{ reference: 'ORD-1', gross: 9000n }]);
    const proposal = await s.proposalOf(s.lineIds[0]);
    const other = await createTenant(t.prisma, 'Other');
    expect(
      (
        await request(t.app.getHttpServer())
          .get(`/v1/desk/proposals/${proposal.id}`)
          .set('Authorization', other.auth)
      ).status,
    ).toBe(404);
    expect((await s.accept(proposal.id, other.auth)).status).toBe(404);
    expect((await t.prisma.deskProposal.findUniqueOrThrow({ where: { id: proposal.id } })).status).toBe(
      'pending',
    );
  });
});

describe('desk proposals from a model', () => {
  let t: TestApp;
  /** Each call answers from the script; usage is priced as gpt-6-luna: 10,000 input tokens = $0.001. */
  const script: ((input: ExceptionCandidates) => object | Error)[] = [];
  const model: DeskModel = {
    name: 'gpt-6-luna',
    price: PRICES['gpt-6-luna'],
    propose: async (input): Promise<ModelCall> => {
      const next = script.shift()!(input);
      if (next instanceof Error) throw next;
      return {
        text: JSON.stringify(next),
        problem: null,
        usage: { input_tokens: 10_000, cached_input_tokens: 0, output_tokens: 0 },
        latencyMs: 5,
      };
    },
  };
  const matchFirst = (input: ExceptionCandidates) => ({
    action: 'manual_match',
    expected_payment_id: input.candidates[0].expected_payment_id,
    rationale: 'reference and amount fit',
  });

  beforeAll(async () => {
    // Room for two model calls today; this spec is the only one that makes paid proposals.
    process.env.DESK_DAILY_BUDGET_USD = '0.0015';
    t = await startApp({ workers: false, deskModel: model });
  });
  afterAll(async () => {
    delete process.env.DESK_DAILY_BUDGET_USD;
    await t?.close();
  });

  it('records the model, its cost and latency, falls back to the rules on failure and past the daily budget', async () => {
    const s = await scenario(
      t,
      ['ORD-100234', 'ORD-200234', 'ORD-300234', 'ORD-400234', 'ORD-500234'].map((ref, i) =>
        order(ref, `${100 + i}.00`),
      ),
      ['ORD-10024', 'ORD-20024', 'ORD-30024', 'ORD-40024', 'ORD-50024'].map((reference, i) => ({
        reference,
        gross: BigInt((100 + i) * 100),
        ageHours: 73,
      })),
    );

    script.push(() => new ModelError('OpenAI answered 503', true));
    const unavailable = await s.proposalOf(s.lineIds[0]);
    expect(unavailable).toMatchObject({ source: 'rules', valid: true });
    expect(unavailable.rationale).toMatch(/^model unavailable; rules: /);

    script.push(matchFirst);
    const first = await s.proposalOf(s.lineIds[1]);
    expect(first).toMatchObject({
      source: 'gpt-6-luna',
      promptVersion: 'desk-v1',
      action: 'manual_match',
      attempts: 1,
    });
    expect(Number(first.costUsd)).toBeCloseTo(0.001, 6);

    // Two invalid answers: the proposal is needs_human, escalated, and marked invalid.
    script.push(
      () => ({ action: 'accept_short', expected_payment_id: null, rationale: 'x' }),
      () => ({ action: 'write_off', expected_payment_id: null, rationale: 'x' }),
    );
    const invalid = await s.proposalOf(s.lineIds[2]);
    expect(invalid).toMatchObject({ action: 'needs_human', status: 'escalated', valid: false, attempts: 2 });

    // $0.003 spent today now, above the $0.0015 budget: the rules take over, no model call.
    const capped = await s.proposalOf(s.lineIds[3]);
    expect(capped).toMatchObject({ source: 'rules', costUsd: expect.anything() });
    expect(capped.rationale).toMatch(/^daily model budget reached; rules: /);
    expect(script).toHaveLength(0);
  });
});

describe('desk sweep', () => {
  let t: TestApp;
  beforeAll(async () => {
    t = await startApp({ workers: true });
  });
  afterAll(async () => {
    await t?.close();
  });

  it('queues a proposal for every open exception that has none, and the worker makes exactly one', async () => {
    const s = await scenario(t, [order('ORD-1', '100.00')], [{ reference: 'ORD-1', gross: 9000n }]);
    const exceptionId = await s.exceptionOf(s.lineIds[0]);
    // The worker's own scheduler may sweep first; either way the job id keeps it to one job.
    await t.worker.get(DeskProcessor).queueMissing();

    const deadline = Date.now() + 15_000;
    while (!(await t.prisma.deskProposal.findFirst({ where: { exceptionId } }))) {
      if (Date.now() > deadline) throw new Error('no proposal made');
      await new Promise((r) => setTimeout(r, 100));
    }
    expect(await t.prisma.deskProposal.count({ where: { exceptionId } })).toBe(1);
    expect(await t.worker.get(DeskProcessor).queueMissing()).not.toContain(exceptionId);
  });
});
