import { Prisma } from '@prisma/client';

type QueryableClient = {
  $queryRaw<T = unknown>(query: TemplateStringsArray | Prisma.Sql, ...values: any[]): Promise<T>;
};

export type PaymentAccountBalanceRow = {
  id: string;
  name: string;
  type: string;
  openingBalance: bigint;
  moneyInCount: number;
  moneyIn: bigint;
  moneyOutCount: number;
  moneyOut: bigint;
  currentBalance: bigint;
};

type ListOptions = {
  accountIds?: string[];
  asOfDate?: string;
  status?: 'ACTIVE' | 'INACTIVE' | 'ALL';
  type?: 'CASH' | 'BANK' | 'WALLET' | 'CARD';
};

export async function queryPaymentAccountBalances(
  db: QueryableClient,
  tenantId: string,
  options: ListOptions = {},
): Promise<PaymentAccountBalanceRow[]> {
  const { accountIds, asOfDate, status = 'ALL', type } = options;
  const accountIdFilter = accountIds && accountIds.length > 0
    ? Prisma.sql`AND pa.id IN (${Prisma.join(accountIds.map((id) => Prisma.sql`${id}::uuid`))})`
    : Prisma.empty;
  const statusFilter = status !== 'ALL'
    ? Prisma.sql`AND pa.status = ${status}`
    : Prisma.empty;
  const typeFilter = type
    ? Prisma.sql`AND pa.type = ${type}::"PaymentAccountType"`
    : Prisma.empty;
  const dateFilter = asOfDate
    ? Prisma.sql`AND je.date <= ${asOfDate}::date`
    : Prisma.empty;

  return db.$queryRaw<PaymentAccountBalanceRow[]>(Prisma.sql`
    SELECT
      pa.id::text AS id,
      pa.name,
      pa.type::text AS type,
      COALESCE(SUM(
        CASE
          WHEN je.id IS NOT NULL AND je.source_type = 'OPENING_BALANCE' THEN jl.debit - jl.credit
          ELSE 0
        END
      ), 0)::bigint AS "openingBalance",
      COUNT(CASE
        WHEN je.id IS NOT NULL AND je.source_type != 'OPENING_BALANCE' AND jl.debit > 0 THEN 1
        ELSE NULL
      END)::int AS "moneyInCount",
      COALESCE(SUM(
        CASE
          WHEN je.id IS NOT NULL AND je.source_type != 'OPENING_BALANCE' AND jl.debit > 0 THEN jl.debit
          ELSE 0
        END
      ), 0)::bigint AS "moneyIn",
      COUNT(CASE
        WHEN je.id IS NOT NULL AND je.source_type != 'OPENING_BALANCE' AND jl.credit > 0 THEN 1
        ELSE NULL
      END)::int AS "moneyOutCount",
      COALESCE(SUM(
        CASE
          WHEN je.id IS NOT NULL AND je.source_type != 'OPENING_BALANCE' AND jl.credit > 0 THEN jl.credit
          ELSE 0
        END
      ), 0)::bigint AS "moneyOut",
      COALESCE(SUM(
        CASE
          WHEN je.id IS NOT NULL THEN jl.debit - jl.credit
          ELSE 0
        END
      ), 0)::bigint AS "currentBalance"
    FROM payment_accounts pa
    LEFT JOIN journal_entry_lines jl
      ON jl.payment_account_id = pa.id
    LEFT JOIN journal_entries je
      ON je.id = jl.journal_entry_id
     AND je.tenant_id = ${tenantId}::uuid
     AND je.is_void = false
     ${dateFilter}
    WHERE pa.tenant_id = ${tenantId}::uuid
      ${statusFilter}
      ${typeFilter}
      ${accountIdFilter}
    GROUP BY pa.id, pa.name, pa.type
    ORDER BY pa.name ASC, pa.id ASC
  `);
}

export async function queryPaymentAccountBalanceById(
  db: QueryableClient,
  tenantId: string,
  accountId: string,
  options: Omit<ListOptions, 'accountIds'> = {},
): Promise<PaymentAccountBalanceRow | null> {
  const rows = await queryPaymentAccountBalances(db, tenantId, {
    ...options,
    accountIds: [accountId],
  });
  return rows[0] ?? null;
}
