import { Injectable, NotFoundException } from '@nestjs/common';
import type { Prisma } from '../generated/prisma/client.js';
import { formatMinor } from '../core/money.js';
import { PrismaService } from '../core/prisma.service.js';

type Tx = Prisma.TransactionClient;

/** How many candidates the desk (and a person) sees per exception. */
export const CANDIDATE_LIMIT = 5;

export interface Candidate {
  expected_payment_id: string;
  order_ref: string;
  amount: string;
  expected_date: string;
  /** open, or reconciled with the line that settled it: evidence for a duplicate. */
  status: string;
  settled_by_line_id: string | null;
  /** pg_trgm similarity of order_ref to the line's reference, 0 to 1; 0 without a reference. */
  reference_similarity: number;
  /** Expected minus remitted gross: positive for a short payment. */
  amount_difference: string;
  days_apart: number;
}

export interface ExceptionCandidates {
  exception: { id: string; type: string; status: string };
  line: {
    id: string;
    reference: string | null;
    counterparty: string;
    gross: string;
    fee: string;
    value_date: string;
  } | null;
  candidates: Candidate[];
}

interface Row {
  id: string;
  order_ref: string;
  amount_minor: bigint;
  expected_date: string;
  status: string;
  settled_by_line_id: string | null;
  reference_similarity: number;
  amount_difference: bigint;
  days_apart: number;
}

/**
 * Expected payments that could explain an exception's line: a similar reference (trigram,
 * so typos still match) or exactly the same amount (for lines without a reference). Same
 * counterparty and currency only.
 *
 * Ranked by strength of evidence: an exact reference, then an exact amount, then the closest
 * reference. Similarity alone ranks badly on numeric refs: a dropped digit (ORD-10024 for
 * ORD-100234) shares more trigrams with a neighbouring order (ORD-100245) than with the right
 * one. Measured on the labelled scenario; see eval/reports/candidate-retrieval.md.
 */
@Injectable()
export class CandidateFinder {
  constructor(private readonly prisma: PrismaService) {}

  forException(tenantId: string, exceptionId: string): Promise<ExceptionCandidates> {
    return this.prisma.forTenant(tenantId, (tx) => this.find(tx, tenantId, exceptionId));
  }

  async find(tx: Tx, tenantId: string, exceptionId: string): Promise<ExceptionCandidates> {
    const [exc] = await tx.$queryRaw<
      {
        id: string;
        type: string;
        status: string;
        line_id: string | null;
        reference: string | null;
        counterparty: string | null;
        currency: string | null;
        gross_minor: bigint | null;
        fee_minor: bigint | null;
        value_date: string | null;
      }[]
    >`
      SELECT x.id, x.type::text AS type, x.status::text AS status,
             e.id AS line_id, nullif(upper(trim(e.reference)), '') AS reference, e.counterparty,
             e.currency, e.gross_minor, e.fee_minor, e.value_date::text AS value_date
      FROM exceptions x
      LEFT JOIN external_transactions e
        ON e.tenant_id = x.tenant_id AND e.id = x.external_transaction_id
      WHERE x.tenant_id = ${tenantId}::uuid AND x.id = ${exceptionId}::uuid`;
    if (!exc) throw new NotFoundException();

    const exception = { id: exc.id, type: exc.type, status: exc.status };
    if (!exc.line_id) return { exception, line: null, candidates: [] };

    const rows = await tx.$queryRaw<Row[]>`
      SELECT p.id, p.order_ref, p.amount_minor, p.expected_date::text AS expected_date,
             p.status::text AS status,
             (SELECT m.external_transaction_id FROM matches m
               WHERE m.tenant_id = p.tenant_id AND m.expected_payment_id = p.id AND m.reversed_at IS NULL)
               AS settled_by_line_id,
             coalesce(similarity(p.order_ref, ${exc.reference}), 0)::float8 AS reference_similarity,
             p.amount_minor - ${exc.gross_minor}::bigint AS amount_difference,
             abs(p.expected_date - ${exc.value_date}::date) AS days_apart
      FROM expected_payments p
      WHERE p.tenant_id = ${tenantId}::uuid
        AND p.counterparty = ${exc.counterparty}
        AND p.currency = ${exc.currency}
        AND p.status IN ('open', 'reconciled')
        AND (p.order_ref % ${exc.reference} OR p.amount_minor = ${exc.gross_minor}::bigint)
      ORDER BY p.order_ref = ${exc.reference} DESC NULLS LAST,
               p.amount_minor = ${exc.gross_minor}::bigint DESC,
               reference_similarity DESC,
               abs(p.amount_minor - ${exc.gross_minor}::bigint),
               days_apart,
               p.id
      LIMIT ${CANDIDATE_LIMIT}`;

    return {
      exception,
      line: {
        id: exc.line_id,
        reference: exc.reference,
        counterparty: exc.counterparty!,
        gross: formatMinor(exc.gross_minor!),
        fee: formatMinor(exc.fee_minor!),
        value_date: exc.value_date!,
      },
      candidates: rows.map((r) => ({
        expected_payment_id: r.id,
        order_ref: r.order_ref,
        amount: formatMinor(r.amount_minor),
        expected_date: r.expected_date,
        status: r.status,
        settled_by_line_id: r.settled_by_line_id,
        reference_similarity: Math.round(r.reference_similarity * 1000) / 1000,
        amount_difference: formatMinor(r.amount_difference),
        days_apart: r.days_apart,
      })),
    };
  }
}
