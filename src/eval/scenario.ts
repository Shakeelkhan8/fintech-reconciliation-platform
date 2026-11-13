import { formatMinor } from '../core/money.js';
import { createRandom, type Random } from './random.js';

export type Fault =
  | 'clean'
  | 'no_reference'
  | 'short_pay'
  | 'duplicate'
  | 'unknown_order'
  | 'typo_reference'
  | 'ambiguous'
  | 'combined_parcel'
  // Harder: cases the matcher sends to a person, where reading the evidence decides.
  | 'messy_reference'
  | 'transposed_reference'
  | 'conflicting_amount'
  | 'reused_reference'
  // Real COD amounts repeat (1,500.00, 2,000.00), so an exact amount alone proves nothing.
  | 'messy_reference_shared_amount'
  | 'unknown_order_shared_amount';

export type Expected =
  | { outcome: 'match'; orderRef: string }
  | {
      outcome: 'exception';
      type: 'amount_mismatch' | 'already_reconciled' | 'unmatched_remittance' | 'ambiguous_match';
    };

/** What a careful person would do with the line; the target for the exception desk later. */
export type BestAction =
  | { action: 'none' }
  | { action: 'manual_match'; orderRef: string }
  | { action: 'accept_short'; orderRef: string }
  | { action: 'flag_duplicate' }
  | { action: 'needs_human' };

export interface Line {
  cpr: string;
  tracking: string;
  orderRef: string; // '' when the courier left it blank
  gross: bigint;
  fee: bigint;
  deliveredOn: string; // YYYY-MM-DD
  fault: Fault;
  expected: Expected;
  best: BestAction;
}

export interface Order {
  orderRef: string;
  amount: bigint;
  expectedDate: string;
}

export interface Scenario {
  seed: number;
  remittedOn: string;
  orders: Order[];
  /** Duplicates go in a second file, ingested after the first is matched. */
  firstFile: Line[];
  secondFile: Line[];
}

export const DEFAULT_MIX: Record<Fault, number> = {
  clean: 0.32,
  no_reference: 0.13,
  short_pay: 0.08,
  duplicate: 0.05,
  unknown_order: 0.05,
  typo_reference: 0.07,
  ambiguous: 0.05,
  combined_parcel: 0.04,
  messy_reference: 0.06,
  transposed_reference: 0.03,
  conflicting_amount: 0.03,
  reused_reference: 0.03,
  messy_reference_shared_amount: 0.03,
  unknown_order_shared_amount: 0.03,
};

const REMITTED_ON = '2026-11-12';

export function generateScenario(seed: number, lineCount: number, mix = DEFAULT_MIX): Scenario {
  const random = createRandom(seed);
  const orders: Order[] = [];
  const firstFile: Line[] = [];
  const secondFile: Line[] = [];
  const usedAmounts = new Set<bigint>();
  let orderNumber = 100000;
  let tracking = 5000000;

  // Amounts are unique so pass 2 never sees accidental ties; ambiguity is injected on purpose.
  const newAmount = () => {
    for (;;) {
      const amount = BigInt(random.int(50_000, 2_000_000));
      if (!usedAmounts.has(amount)) {
        usedAmounts.add(amount);
        return amount;
      }
    }
  };
  /** A fresh amount between minPct and maxPct of the given one. */
  const amountNear = (amount: bigint, minPct: number, maxPct: number) => {
    for (;;) {
      const near = (amount * BigInt(random.int(minPct, maxPct))) / 100n;
      if (near !== amount && !usedAmounts.has(near)) {
        usedAmounts.add(near);
        return near;
      }
    }
  };
  let transposedPairs = 0;
  const newOrder = (amount = newAmount(), orderRef = `ORD-${orderNumber++}`) => {
    const order = {
      orderRef,
      amount,
      expectedDate: daysBefore(REMITTED_ON, random.int(1, 10)),
    };
    orders.push(order);
    return order;
  };
  const line = (
    cpr: string,
    order: Pick<Order, 'orderRef' | 'expectedDate'>,
    gross: bigint,
    rest: Pick<Line, 'fault' | 'expected' | 'best'>,
  ) => ({
    cpr,
    tracking: `CA${tracking++}`,
    orderRef: order.orderRef,
    gross,
    fee: BigInt(random.int(10_000, 30_000)), // always below gross: amounts start at 500.00
    deliveredOn: order.expectedDate,
    ...rest,
  });

  while (firstFile.length + secondFile.length < lineCount) {
    const fault = pickFault(random, mix);
    switch (fault) {
      case 'clean': {
        const order = newOrder();
        firstFile.push(
          line('CPR-1', order, order.amount, { fault, expected: match(order), best: { action: 'none' } }),
        );
        break;
      }
      case 'no_reference': {
        const order = newOrder();
        const l = line('CPR-1', order, order.amount, {
          fault,
          expected: match(order),
          best: { action: 'none' },
        });
        firstFile.push({ ...l, orderRef: '' });
        break;
      }
      case 'short_pay': {
        const order = newOrder();
        const short = (order.amount * BigInt(random.int(1, 20))) / 100n || 1n;
        firstFile.push(
          line('CPR-1', order, order.amount - short, {
            fault,
            expected: { outcome: 'exception', type: 'amount_mismatch' },
            best: { action: 'accept_short', orderRef: order.orderRef },
          }),
        );
        break;
      }
      case 'duplicate': {
        const order = newOrder();
        firstFile.push(
          line('CPR-1', order, order.amount, {
            fault: 'clean',
            expected: match(order),
            best: { action: 'none' },
          }),
        );
        secondFile.push(
          line('CPR-2', order, order.amount, {
            fault,
            expected: { outcome: 'exception', type: 'already_reconciled' },
            best: { action: 'flag_duplicate' },
          }),
        );
        break;
      }
      case 'unknown_order_shared_amount': {
        // No such order, but one unrelated open order happens to have exactly the amount.
        // Matching on the amount alone would settle the wrong order.
        const bystander = newOrder();
        const ghost = {
          orderRef: `ORD-${900000 + random.int(0, 99999)}`,
          expectedDate: daysBefore(REMITTED_ON, 3),
        };
        firstFile.push(
          line('CPR-1', ghost, bystander.amount, {
            fault,
            expected: { outcome: 'exception', type: 'unmatched_remittance' },
            best: { action: 'needs_human' },
          }),
        );
        break;
      }
      case 'unknown_order': {
        const ghost = {
          orderRef: `ORD-${900000 + random.int(0, 99999)}`,
          expectedDate: daysBefore(REMITTED_ON, 3),
        };
        firstFile.push(
          line('CPR-1', ghost, newAmount(), {
            fault,
            expected: { outcome: 'exception', type: 'unmatched_remittance' },
            best: { action: 'needs_human' },
          }),
        );
        break;
      }
      case 'typo_reference': {
        const order = newOrder();
        // Dropping a digit gives a 5-digit ref, which can never collide with a real 6-digit one.
        const typo = order.orderRef.slice(0, -2) + order.orderRef.slice(-1);
        const l = line('CPR-1', order, order.amount, {
          fault,
          expected: { outcome: 'exception', type: 'unmatched_remittance' },
          best: { action: 'manual_match', orderRef: order.orderRef },
        });
        firstFile.push({ ...l, orderRef: typo });
        break;
      }
      case 'combined_parcel': {
        const first = newOrder();
        const second = newOrder();
        const l = line('CPR-1', first, first.amount + second.amount, {
          fault,
          expected: { outcome: 'match', orderRef: [first.orderRef, second.orderRef].sort().join(',') },
          best: { action: 'none' },
        });
        firstFile.push({ ...l, orderRef: `${first.orderRef}/${second.orderRef}` });
        break;
      }
      case 'messy_reference':
      case 'messy_reference_shared_amount': {
        // The right amount, but the reference is written another way. Pass 1 cannot find it.
        // With a shared amount, an unrelated open order has the same amount: only the
        // reference's digits say which order it is.
        const order = newOrder();
        if (fault === 'messy_reference_shared_amount') newOrder(order.amount);
        const digits = order.orderRef.slice('ORD-'.length);
        const styles = [digits, `ORD ${digits}`, `COD#${digits}`, `ORD${digits}`];
        const l = line('CPR-1', order, order.amount, {
          fault,
          expected: { outcome: 'exception', type: 'unmatched_remittance' },
          best: { action: 'manual_match', orderRef: order.orderRef },
        });
        firstFile.push({ ...l, orderRef: styles[random.int(0, styles.length - 1)] });
        break;
      }
      case 'transposed_reference': {
        // Two digits swapped, and the swapped ref is another real, larger order, so the line
        // looks like a short payment of it. The amount is exactly the right order's.
        // Refs from their own range, so neither collides with a sequential one.
        const base = 8_000_000 + 100 * transposedPairs++;
        const x = random.int(1, 9);
        const y = ((x + random.int(0, 7)) % 9) + 1; // never equal to x
        const right = newOrder(newAmount(), `ORD-${base + 10 * x + y}`);
        const decoy = newOrder(amountNear(right.amount, 105, 130), `ORD-${base + 10 * y + x}`);
        const l = line('CPR-1', right, right.amount, {
          fault,
          expected: { outcome: 'exception', type: 'amount_mismatch' },
          best: { action: 'manual_match', orderRef: right.orderRef },
        });
        firstFile.push({ ...l, orderRef: decoy.orderRef });
        break;
      }
      case 'conflicting_amount': {
        // The reference names order A, the amount is exactly unrelated order B's. Accepting it
        // as a short payment of A could be wrong; only a person can tell.
        const named = newOrder();
        const other = newOrder(amountNear(named.amount, 70, 95));
        firstFile.push(
          line('CPR-1', named, other.amount, {
            fault,
            expected: { outcome: 'exception', type: 'amount_mismatch' },
            best: { action: 'needs_human' },
          }),
        );
        break;
      }
      case 'reused_reference': {
        // A settled order's reference on a different parcel, with a different amount: not a
        // duplicate, so dismissing it would lose real money.
        const order = newOrder();
        firstFile.push(
          line('CPR-1', order, order.amount, {
            fault: 'clean',
            expected: match(order),
            best: { action: 'none' },
          }),
        );
        secondFile.push(
          line('CPR-2', order, newAmount(), {
            fault,
            expected: { outcome: 'exception', type: 'already_reconciled' },
            best: { action: 'needs_human' },
          }),
        );
        break;
      }
      case 'ambiguous': {
        const amount = newAmount();
        const first = newOrder(amount);
        newOrder(amount);
        const l = line('CPR-1', first, amount, {
          fault,
          expected: { outcome: 'exception', type: 'ambiguous_match' },
          best: { action: 'needs_human' },
        });
        firstFile.push({ ...l, orderRef: '' });
        break;
      }
    }
  }

  return { seed, remittedOn: REMITTED_ON, orders, firstFile, secondFile };
}

/** courier_a CSV (docs/formats.md), labelled synthetic. */
export function toCourierACsv(
  lines: Line[],
  remittedOn: string,
  title = 'Courier A statement (SYNTHETIC)',
): string {
  const header =
    'CPR No,Tracking No,Order Ref,COD Amount,Delivery Charges,GST,Net Payable,Delivered On,Remitted On';
  const rows = lines.map((l) =>
    [
      l.cpr,
      l.tracking,
      l.orderRef,
      formatMinor(l.gross),
      formatMinor(l.fee),
      '0.00',
      formatMinor(l.gross - l.fee),
      toDmy(l.deliveredOn),
      toDmy(remittedOn),
    ].join(','),
  );
  return [title, 'Merchant: Eval', header, ...rows].join('\n') + '\n';
}

function match(order: Order): Expected {
  return { outcome: 'match', orderRef: order.orderRef };
}

function pickFault(random: Random, mix: Record<Fault, number>): Fault {
  const total = Object.values(mix).reduce((a, b) => a + b, 0);
  let roll = random.next() * total;
  for (const [fault, weight] of Object.entries(mix) as [Fault, number][]) {
    roll -= weight;
    if (roll < 0) return fault;
  }
  return 'clean';
}

function daysBefore(isoDate: string, days: number): string {
  const date = new Date(`${isoDate}T00:00:00Z`);
  date.setUTCDate(date.getUTCDate() - days);
  return date.toISOString().slice(0, 10);
}

function toDmy(isoDate: string): string {
  const [y, m, d] = isoDate.split('-');
  return `${d}/${m}/${y}`;
}
