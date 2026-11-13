import { Injectable } from '@nestjs/common';
import type { Prisma } from '../generated/prisma/client.js';
import { PrismaService } from '../core/prisma.service.js';

export type Side = 'debit' | 'credit';

export interface Posting {
  idempotencyKey: string; // e.g. match:<lineId>
  kind: string;
  occurredAt: Date;
  entries: { account: string; side: Side; amountMinor: bigint }[];
}

export interface TenantRef {
  id: string;
  currency: string;
}

/** Accounts are created on first use; the prefix decides the normal side. */
const normalSide = (code: string): Side => (code.startsWith('sales:') ? 'credit' : 'debit');

/** The only writer of ledger rows. Postgres enforces the rules; the checks here just fail earlier. */
@Injectable()
export class LedgerService {
  constructor(private readonly prisma: PrismaService) {}

  /** Runs in the caller's transaction. Returns idempotency key -> ledger transaction id, new or existing. */
  async postMany(
    tx: Prisma.TransactionClient,
    tenant: TenantRef,
    postings: Posting[],
  ): Promise<Map<string, string>> {
    if (postings.length === 0) return new Map();
    for (const p of postings) assertBalanced(p);

    const accountIds = await this.ensureAccounts(tx, tenant, [
      ...new Set(postings.flatMap((p) => p.entries.map((e) => e.account))),
    ]);

    const created = await tx.$queryRaw<{ id: string; idempotency_key: string }[]>`
      INSERT INTO ledger_transactions (tenant_id, idempotency_key, kind, occurred_at)
      SELECT ${tenant.id}::uuid, t.key, t.kind, t.at
      FROM unnest(
        ${postings.map((p) => p.idempotencyKey)}::text[],
        ${postings.map((p) => p.kind)}::text[],
        ${postings.map((p) => p.occurredAt.toISOString())}::timestamptz[]
      ) AS t(key, kind, at)
      ON CONFLICT (tenant_id, idempotency_key) DO NOTHING
      RETURNING id, idempotency_key`;

    const ids = new Map(created.map((r) => [r.idempotency_key, r.id]));
    const fresh = postings.filter((p) => ids.has(p.idempotencyKey));
    const entries = fresh.flatMap((p) =>
      p.entries.map((e) => ({
        txId: ids.get(p.idempotencyKey)!,
        accountId: accountIds.get(e.account)!,
        ...e,
      })),
    );
    if (entries.length > 0) {
      await tx.$executeRaw`
        INSERT INTO ledger_entries (tenant_id, transaction_id, account_id, side, amount_minor, currency)
        SELECT ${tenant.id}::uuid, t.tx_id, t.account_id, t.side, t.amount, ${tenant.currency}
        FROM unnest(
          ${entries.map((e) => e.txId)}::uuid[],
          ${entries.map((e) => e.accountId)}::uuid[],
          ${entries.map((e) => e.side)}::ledger_side[],
          ${entries.map((e) => e.amountMinor.toString())}::bigint[]
        ) AS t(tx_id, account_id, side, amount)`;
    }

    const existingKeys = postings.map((p) => p.idempotencyKey).filter((k) => !ids.has(k));
    if (existingKeys.length > 0) {
      const existing = await tx.$queryRaw<{ id: string; idempotency_key: string }[]>`
        SELECT id, idempotency_key FROM ledger_transactions
        WHERE tenant_id = ${tenant.id}::uuid AND idempotency_key = ANY(${existingKeys}::text[])`;
      for (const r of existing) ids.set(r.idempotency_key, r.id);
    }
    return ids;
  }

  /**
   * Posts the mirror image of a ledger transaction, dated now: entries are never edited.
   * Runs in the caller's transaction. Reversing the same transaction again returns the
   * first reversal (a unique index allows only one).
   */
  async reverse(
    tx: Prisma.TransactionClient,
    tenantId: string,
    transactionId: string,
    kind: string,
  ): Promise<string> {
    const [original] = await tx.$queryRaw<{ reverses_id: string | null }[]>`
      SELECT reverses_id FROM ledger_transactions
      WHERE tenant_id = ${tenantId}::uuid AND id = ${transactionId}::uuid`;
    if (!original) throw new Error(`ledger transaction ${transactionId} not found`);
    if (original.reverses_id) throw new Error(`ledger transaction ${transactionId} is itself a reversal`);

    const key = `reversal:${transactionId}`;
    const [created] = await tx.$queryRaw<{ id: string }[]>`
      INSERT INTO ledger_transactions (tenant_id, idempotency_key, kind, occurred_at, reverses_id)
      VALUES (${tenantId}::uuid, ${key}, ${kind}, now(), ${transactionId}::uuid)
      ON CONFLICT (tenant_id, idempotency_key) DO NOTHING
      RETURNING id`;
    if (!created) {
      const [existing] = await tx.$queryRaw<{ id: string }[]>`
        SELECT id FROM ledger_transactions WHERE tenant_id = ${tenantId}::uuid AND idempotency_key = ${key}`;
      return existing.id;
    }

    await tx.$executeRaw`
      INSERT INTO ledger_entries (tenant_id, transaction_id, account_id, side, amount_minor, currency)
      SELECT tenant_id, ${created.id}::uuid, account_id,
             CASE side WHEN 'debit' THEN 'credit'::ledger_side ELSE 'debit'::ledger_side END,
             amount_minor, currency
      FROM ledger_entries
      WHERE tenant_id = ${tenantId}::uuid AND transaction_id = ${transactionId}::uuid`;
    return created.id;
  }

  async balance(tenantId: string, code: string) {
    const rows = await this.prisma.forTenant(
      tenantId,
      (tx) => tx.$queryRaw<{ currency: string; debit_minor: bigint; credit_minor: bigint }[]>`
        SELECT a.currency,
               coalesce(sum(e.amount_minor) FILTER (WHERE e.side = 'debit'), 0)::bigint AS debit_minor,
               coalesce(sum(e.amount_minor) FILTER (WHERE e.side = 'credit'), 0)::bigint AS credit_minor
        FROM ledger_accounts a
        LEFT JOIN ledger_entries e ON e.tenant_id = a.tenant_id AND e.account_id = a.id
        WHERE a.tenant_id = ${tenantId}::uuid AND a.code = ${code}
        GROUP BY a.id, a.currency`,
    );
    return rows[0] ?? null;
  }

  private async ensureAccounts(
    tx: Prisma.TransactionClient,
    tenant: TenantRef,
    codes: string[],
  ): Promise<Map<string, string>> {
    await tx.$executeRaw`
      INSERT INTO ledger_accounts (tenant_id, code, normal_side, currency)
      SELECT ${tenant.id}::uuid, t.code, t.side, ${tenant.currency}
      FROM unnest(${codes}::text[], ${codes.map(normalSide)}::ledger_side[]) AS t(code, side)
      ON CONFLICT (tenant_id, code) DO NOTHING`;
    const rows = await tx.$queryRaw<{ id: string; code: string }[]>`
      SELECT id, code FROM ledger_accounts
      WHERE tenant_id = ${tenant.id}::uuid AND code = ANY(${codes}::text[])`;
    return new Map(rows.map((r) => [r.code, r.id]));
  }
}

function assertBalanced(p: Posting): void {
  if (p.entries.length < 2) throw new Error(`posting ${p.idempotencyKey}: needs at least 2 entries`);
  let net = 0n;
  for (const e of p.entries) {
    if (e.amountMinor <= 0n) throw new Error(`posting ${p.idempotencyKey}: amounts must be positive`);
    net += e.side === 'debit' ? e.amountMinor : -e.amountMinor;
  }
  if (net !== 0n) throw new Error(`posting ${p.idempotencyKey}: debits and credits differ by ${net}`);
}
