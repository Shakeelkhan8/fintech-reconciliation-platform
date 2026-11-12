import pg from 'pg';
import { inject } from 'vitest';

/**
 * The ledger rules are enforced by the database itself (prisma/migrations/*_invariants),
 * so these tests use plain SQL: a bug in application code cannot get around them.
 */
let db: pg.Client;
let tenantA: string;
let tenantB: string;
let accounts: Record<'bank' | 'receivable' | 'usdCash' | 'bBank', string>;

const one = async <T>(sql: string, params: unknown[] = []) => (await db.query(sql, params)).rows[0] as T;

beforeAll(async () => {
  db = new pg.Client({ connectionString: inject('databaseUrl') });
  await db.connect();
  ({ id: tenantA } = await one<{ id: string }>(
    `INSERT INTO tenants (name, currency) VALUES ('A', 'PKR') RETURNING id`,
  ));
  ({ id: tenantB } = await one<{ id: string }>(
    `INSERT INTO tenants (name, currency) VALUES ('B', 'PKR') RETURNING id`,
  ));
  const account = async (tenant: string, code: string, currency = 'PKR') =>
    (
      await one<{ id: string }>(
        `INSERT INTO ledger_accounts (tenant_id, code, normal_side, currency) VALUES ($1, $2, 'debit', $3) RETURNING id`,
        [tenant, code, currency],
      )
    ).id;
  accounts = {
    bank: await account(tenantA, 'bank'),
    receivable: await account(tenantA, 'receivable:courier_a'),
    usdCash: await account(tenantA, 'cash:usd', 'USD'),
    bBank: await account(tenantB, 'bank'),
  };
});

afterAll(async () => {
  await db?.end();
});

/** Runs statements in one DB transaction and returns the error code raised, if any. */
async function inTx(fn: () => Promise<unknown>): Promise<string | null> {
  await db.query('BEGIN');
  try {
    await fn();
    await db.query('COMMIT');
    return null;
  } catch (err) {
    await db.query('ROLLBACK');
    return (err as { code?: string }).code ?? 'unknown';
  }
}

async function newTx(tenant = tenantA, key = crypto.randomUUID()) {
  return (
    await one<{ id: string }>(
      `INSERT INTO ledger_transactions (tenant_id, idempotency_key, kind, occurred_at) VALUES ($1, $2, 'test', now()) RETURNING id`,
      [tenant, key],
    )
  ).id;
}

const entry = (
  txId: string,
  account: string,
  side: 'debit' | 'credit',
  amount: number,
  currency = 'PKR',
  tenant = tenantA,
) =>
  db.query(
    `INSERT INTO ledger_entries (tenant_id, transaction_id, account_id, side, amount_minor, currency) VALUES ($1, $2, $3, $4, $5, $6)`,
    [tenant, txId, account, side, amount, currency],
  );

const entryCount = async () =>
  Number((await one<{ n: string }>('SELECT count(*) AS n FROM ledger_entries')).n);

describe('ledger invariants enforced by Postgres', () => {
  it('a balanced transaction commits', async () => {
    const code = await inTx(async () => {
      const tx = await newTx();
      await entry(tx, accounts.bank, 'debit', 324120);
      await entry(tx, accounts.receivable, 'credit', 324120);
    });
    expect(code).toBeNull();
  });

  it('an unbalanced transaction is accepted statement by statement but fails at COMMIT', async () => {
    const before = await entryCount();
    let insertsSucceeded = false;
    const code = await inTx(async () => {
      const tx = await newTx();
      await entry(tx, accounts.bank, 'debit', 100);
      await entry(tx, accounts.receivable, 'credit', 99);
      insertsSucceeded = true; // deferred: the check runs at COMMIT
    });
    expect(insertsSucceeded).toBe(true);
    expect(code).toBe('23514');
    expect(await entryCount()).toBe(before);
  });

  it('a transaction with no entries, or a single entry, fails at COMMIT', async () => {
    expect(await inTx(() => newTx())).toBe('23514');
    expect(
      await inTx(async () => {
        const tx = await newTx();
        await entry(tx, accounts.bank, 'debit', 100);
      }),
    ).toBe('23514');
  });

  it('balances per currency: equal totals in two currencies do not net off', async () => {
    const code = await inTx(async () => {
      const tx = await newTx();
      await entry(tx, accounts.bank, 'debit', 100);
      await entry(tx, accounts.usdCash, 'credit', 100, 'USD');
    });
    expect(code).toBe('23514');
  });

  it("an entry's currency must equal its account's currency", async () => {
    const code = await inTx(async () => {
      const tx = await newTx();
      await entry(tx, accounts.bank, 'debit', 100, 'USD');
      await entry(tx, accounts.usdCash, 'credit', 100, 'USD');
    });
    expect(code).toBe('23503');
  });

  it('entries are append-only: UPDATE, DELETE and TRUNCATE are rejected', async () => {
    expect(await inTx(() => db.query('UPDATE ledger_entries SET amount_minor = amount_minor + 1'))).toBe(
      '42501',
    );
    expect(await inTx(() => db.query('DELETE FROM ledger_entries'))).toBe('42501');
    expect(await inTx(() => db.query('TRUNCATE ledger_entries'))).toBe('42501');
    expect(await inTx(() => db.query(`UPDATE ledger_transactions SET kind = 'x'`))).toBe('42501');
    expect(await inTx(() => db.query('DELETE FROM ledger_transactions'))).toBe('42501');
  });

  it('the same idempotency key cannot post twice', async () => {
    const key = crypto.randomUUID();
    const post = () =>
      inTx(async () => {
        const tx = await newTx(tenantA, key);
        await entry(tx, accounts.bank, 'debit', 5);
        await entry(tx, accounts.receivable, 'credit', 5);
      });
    expect(await post()).toBeNull();
    expect(await post()).toBe('23505');
  });

  it("a tenant cannot post to another tenant's transaction or account", async () => {
    const code = await inTx(async () => {
      const txA = await newTx(tenantA);
      await entry(txA, accounts.bBank, 'debit', 10, 'PKR', tenantA); // B's account under tenant A
      await entry(txA, accounts.receivable, 'credit', 10);
    });
    expect(code).toBe('23503');

    const code2 = await inTx(async () => {
      const txA = await newTx(tenantA);
      await entry(txA, accounts.bBank, 'debit', 10, 'PKR', tenantB); // A's transaction under tenant B
    });
    expect(code2).toBe('23503');
  });

  it('amounts must be positive', async () => {
    const code = await inTx(async () => {
      const tx = await newTx();
      await entry(tx, accounts.bank, 'debit', 0);
    });
    expect(code).toBe('23514');
  });
});

describe('external_transactions checks', () => {
  it('rejects net != gross - fee and negative amounts', async () => {
    const { id: fileId } = await one<{ id: string }>(
      `INSERT INTO ingestion_files (tenant_id, source, file_sha256, original_filename, size_bytes)
       VALUES ($1, 'courier_a', $2, 'x.csv', 1) RETURNING id`,
      [tenantA, 'a'.repeat(64)],
    );
    const insert = (gross: number, fee: number, net: number) =>
      inTx(() =>
        db.query(
          `INSERT INTO external_transactions (tenant_id, file_id, source, natural_key, row_sha256, counterparty,
             gross_minor, fee_minor, net_minor, currency, value_date, raw)
           VALUES ($1, $2, 'courier_a', $3, $4, 'courier_a', $5, $6, $7, 'PKR', '2026-11-12', '{}')`,
          [tenantA, fileId, crypto.randomUUID(), 'b'.repeat(64), gross, fee, net],
        ),
      );

    expect(await insert(100, 10, 90)).toBeNull();
    expect(await insert(100, 10, 91)).toBe('23514');
    expect(await insert(-100, 0, -100)).toBe('23514');
  });
});
