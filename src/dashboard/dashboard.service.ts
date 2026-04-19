import { Injectable, UnauthorizedException } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { PrismaService } from '../prisma/prisma.service';
import { getContext } from '../common/request-context';
import { DashboardQueryDto } from './dto/dashboard-query.dto';
import { safeMoney } from '../common/utils/money';
import { queryPaymentAccountBalances } from '../common/utils/payment-account-balances';

type TxClient = Prisma.TransactionClient;

@Injectable()
export class DashboardService {
  constructor(private prisma: PrismaService) {}

  async getSummary(query: DashboardQueryDto) {
    const tenantId = this.requireTenantId();
    const asOfDate = query.asOfDate ?? await this.getBusinessDate(tenantId);
    const overdueThreshold = this.subtractDays(asOfDate, 30);

    // Task 8.1: all 5 sub-queries run inside a single RepeatableRead snapshot
    const [cashRows, invRows, recRows, payRows, actRows] = await this.prisma.$transaction(
      async (tx) =>
        Promise.all([
          this.queryCash(tx, tenantId, asOfDate),
          this.queryInventory(tx, tenantId, asOfDate),
          this.queryReceivables(tx, tenantId, asOfDate, overdueThreshold),
          this.queryPayables(tx, tenantId, asOfDate, overdueThreshold),
          this.queryRecentActivity(tx, tenantId, asOfDate),
        ]),
      { isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead },
    );

    // Cash section
    const accounts = cashRows.map((r) => ({ name: r.name, balance: safeMoney(r.balance) }));
    const totalBalance = accounts.reduce((sum, a) => sum + a.balance, 0);

    // Inventory section
    const inv = invRows[0];
    const inventory = {
      totalValue: safeMoney(inv.totalValue),
      totalProducts: Number(inv.totalProducts),
      lowStockCount: Number(inv.lowStockCount),
    };

    // Receivables section
    const rec = recRows[0];
    const receivables = {
      totalAmount: safeMoney(rec.totalAmount),
      customerCount: Number(rec.customerCount),
      overdueAmount: safeMoney(rec.overdueAmount),
      overdueCount: Number(rec.overdueCount),
    };

    // Payables section
    const pay = payRows[0];
    const payables = {
      totalAmount: safeMoney(pay.totalAmount),
      supplierCount: Number(pay.supplierCount),
      overdueAmount: safeMoney(pay.overdueAmount),
      overdueCount: Number(pay.overdueCount),
    };

    // Recent activity section
    const act = actRows[0];
    const recentActivity = {
      todaySales: safeMoney(act.todaySales),
      todayPurchases: safeMoney(act.todayPurchases),
      todayPayments: safeMoney(act.todayPayments),
      todayReceipts: safeMoney(act.todayReceipts),
    };

    return {
      asOfDate,
      cash: { totalBalance, accounts },
      inventory,
      receivables,
      payables,
      recentActivity,
    };
  }

  // ─── Sub-queries ─────────────────────────────────────────────────────────────

  private queryCash(tx: TxClient, tenantId: string, asOfDate: string) {
    return queryPaymentAccountBalances(tx, tenantId, { asOfDate }).then((rows) =>
      rows.map((row) => ({
        id: row.id,
        name: row.name,
        balance: row.currentBalance,
      })),
    );
  }

  private queryInventory(tx: TxClient, tenantId: string, asOfDate: string) {
    // Quantity comes from posted operational transactions; value comes from inventory journal balances.
    return tx.$queryRaw<
      Array<{ totalProducts: number; totalValue: bigint; lowStockCount: number }>
    >`
      WITH variant_stock AS (
        SELECT
          pv.id AS variant_id,
          pv.product_id,
          COALESCE(
            SUM(CASE
              WHEN t.type IN ('PURCHASE', 'CUSTOMER_RETURN') THEN tl.quantity
              WHEN t.type IN ('SALE', 'SUPPLIER_RETURN') THEN -tl.quantity
              WHEN t.type = 'ADJUSTMENT' AND tl.description LIKE '{"direction":"IN"%' THEN tl.quantity
              WHEN t.type = 'ADJUSTMENT' AND tl.description LIKE 'IN|%' THEN tl.quantity
              WHEN t.type = 'ADJUSTMENT' THEN -tl.quantity
              ELSE 0
            END),
            0
          ) AS stock_qty
        FROM product_variants pv
        JOIN products p ON p.id = pv.product_id
        LEFT JOIN transaction_lines tl ON tl.variant_id = pv.id AND tl.tenant_id = ${tenantId}::uuid
        LEFT JOIN transactions t ON t.id = tl.transaction_id
                                AND t.status = 'POSTED'
                                AND t.tenant_id = ${tenantId}::uuid
                                AND t.transaction_date <= ${asOfDate}::date
        WHERE pv.tenant_id = ${tenantId}::uuid
          AND pv.status = 'ACTIVE'
          AND p.tenant_id = ${tenantId}::uuid
          AND p.status = 'ACTIVE'
        GROUP BY pv.id, pv.product_id
      ),
      variant_value AS (
        SELECT
          jl.variant_id,
          COALESCE(SUM(
            CASE WHEN je.id IS NOT NULL THEN jl.debit - jl.credit ELSE 0 END
          ), 0)::bigint AS inventory_value
        FROM journal_entry_lines jl
        LEFT JOIN journal_entries je ON je.id = jl.journal_entry_id
          AND je.is_void = false
          AND je.date <= ${asOfDate}::date
        WHERE je.tenant_id = ${tenantId}::uuid
          AND jl.variant_id IS NOT NULL
        GROUP BY jl.variant_id
      ),
      product_totals AS (
        SELECT
          p.id AS product_id,
          SUM(COALESCE(vs.stock_qty, 0)) AS total_stock,
          SUM(COALESCE(vv.inventory_value, 0)) AS total_value
        FROM products p
        JOIN product_variants pv ON pv.product_id = p.id AND pv.tenant_id = ${tenantId}::uuid
        LEFT JOIN variant_stock vs ON vs.variant_id = pv.id
        LEFT JOIN variant_value vv ON vv.variant_id = pv.id
        WHERE p.tenant_id = ${tenantId}::uuid
          AND p.status = 'ACTIVE'
        GROUP BY p.id
      )
      SELECT
        COUNT(*)::int                                    AS "totalProducts",
        COALESCE(SUM(total_value), 0)::bigint           AS "totalValue",
        COUNT(CASE WHEN total_stock <= 5 THEN 1 END)::int AS "lowStockCount"
      FROM product_totals
    `;
  }

  private queryReceivables(tx: TxClient, tenantId: string, asOfDate: string, overdueThreshold: string) {
    // AR balance = SUM(debit) - SUM(credit) on ACCOUNTS_RECEIVABLE sub-accounts (DEBIT-normal)
    return tx.$queryRaw<
      Array<{ customerCount: number; totalAmount: bigint; overdueCount: number; overdueAmount: bigint }>
    >`
      WITH ar_balances AS (
        SELECT
          jl.customer_id AS customer_id,
          COALESCE(SUM(jl.debit) - SUM(jl.credit), 0) AS balance
        FROM journal_entry_lines jl
        JOIN journal_entries je ON je.id = jl.journal_entry_id
                               AND je.is_void = false
                               AND je.source_type = 'TRANSACTION'
                               AND je.date <= ${asOfDate}::date
        JOIN transactions t ON t.id = je.source_id AND t.status = 'POSTED'
        WHERE jl.customer_id IS NOT NULL
          AND je.tenant_id = ${tenantId}::uuid
        GROUP BY jl.customer_id
        HAVING COALESCE(SUM(jl.debit) - SUM(jl.credit), 0) > 0
      ),
      alloc_sums AS (
        SELECT a.applies_to_transaction_id AS txn_id, SUM(a.amount_applied) AS paid
        FROM allocations a
        JOIN transactions pt ON pt.id = a.payment_transaction_id
        WHERE a.tenant_id = ${tenantId}::uuid
          AND pt.transaction_date <= ${asOfDate}::date
          AND pt.status = 'POSTED'
        GROUP BY a.applies_to_transaction_id
      ),
      overdue_amounts AS (
        SELECT t.customer_id, SUM(t.total_amount - COALESCE(a.paid, 0)) AS overdue_amount
        FROM transactions t
        LEFT JOIN alloc_sums a ON a.txn_id = t.id
        WHERE t.tenant_id = ${tenantId}::uuid
          AND t.type = 'SALE'
          AND t.status = 'POSTED'
          AND t.transaction_date <= ${asOfDate}::date
          AND t.transaction_date < ${overdueThreshold}::date
          AND t.total_amount - COALESCE(a.paid, 0) > 0
        GROUP BY t.customer_id
      )
      SELECT
        COUNT(ab.customer_id)::int               AS "customerCount",
        COALESCE(SUM(ab.balance), 0)::bigint     AS "totalAmount",
        COUNT(oa.customer_id)::int               AS "overdueCount",
        COALESCE(SUM(oa.overdue_amount), 0)::bigint AS "overdueAmount"
      FROM ar_balances ab
      LEFT JOIN overdue_amounts oa ON oa.customer_id = ab.customer_id
    `;
  }

  private queryPayables(tx: TxClient, tenantId: string, asOfDate: string, overdueThreshold: string) {
    // AP balance = SUM(credit) - SUM(debit) on ACCOUNTS_PAYABLE sub-accounts (CREDIT-normal)
    return tx.$queryRaw<
      Array<{ supplierCount: number; totalAmount: bigint; overdueCount: number; overdueAmount: bigint }>
    >`
      WITH ap_balances AS (
        SELECT
          jl.supplier_id AS supplier_id,
          COALESCE(SUM(jl.credit) - SUM(jl.debit), 0) AS balance
        FROM journal_entry_lines jl
        JOIN journal_entries je ON je.id = jl.journal_entry_id
                               AND je.is_void = false
                               AND je.source_type = 'TRANSACTION'
                               AND je.date <= ${asOfDate}::date
        JOIN transactions t ON t.id = je.source_id AND t.status = 'POSTED'
        WHERE jl.supplier_id IS NOT NULL
          AND je.tenant_id = ${tenantId}::uuid
        GROUP BY jl.supplier_id
        HAVING COALESCE(SUM(jl.credit) - SUM(jl.debit), 0) > 0
      ),
      alloc_sums AS (
        SELECT a.applies_to_transaction_id AS txn_id, SUM(a.amount_applied) AS paid
        FROM allocations a
        JOIN transactions pt ON pt.id = a.payment_transaction_id
        WHERE a.tenant_id = ${tenantId}::uuid
          AND pt.transaction_date <= ${asOfDate}::date
          AND pt.status = 'POSTED'
        GROUP BY a.applies_to_transaction_id
      ),
      overdue_amounts AS (
        SELECT t.supplier_id, SUM(t.total_amount - COALESCE(a.paid, 0)) AS overdue_amount
        FROM transactions t
        LEFT JOIN alloc_sums a ON a.txn_id = t.id
        WHERE t.tenant_id = ${tenantId}::uuid
          AND t.type = 'PURCHASE'
          AND t.status = 'POSTED'
          AND t.transaction_date <= ${asOfDate}::date
          AND t.transaction_date < ${overdueThreshold}::date
          AND t.total_amount - COALESCE(a.paid, 0) > 0
        GROUP BY t.supplier_id
      )
      SELECT
        COUNT(ab.supplier_id)::int               AS "supplierCount",
        COALESCE(SUM(ab.balance), 0)::bigint     AS "totalAmount",
        COUNT(oa.supplier_id)::int               AS "overdueCount",
        COALESCE(SUM(oa.overdue_amount), 0)::bigint AS "overdueAmount"
      FROM ap_balances ab
      LEFT JOIN overdue_amounts oa ON oa.supplier_id = ab.supplier_id
    `;
  }

  private queryRecentActivity(tx: TxClient, tenantId: string, asOfDate: string) {
    return tx.$queryRaw<
      Array<{ todaySales: bigint; todayPurchases: bigint; todayPayments: bigint; todayReceipts: bigint }>
    >`
      SELECT
        COALESCE(SUM(CASE WHEN type = 'SALE'             THEN total_amount ELSE 0 END), 0)::bigint AS "todaySales",
        COALESCE(SUM(CASE WHEN type = 'PURCHASE'         THEN total_amount ELSE 0 END), 0)::bigint AS "todayPurchases",
        COALESCE(SUM(CASE WHEN type = 'SUPPLIER_PAYMENT' THEN total_amount ELSE 0 END), 0)::bigint AS "todayPayments",
        COALESCE(SUM(CASE WHEN type = 'CUSTOMER_PAYMENT' THEN total_amount ELSE 0 END), 0)::bigint AS "todayReceipts"
      FROM transactions
      WHERE tenant_id = ${tenantId}::uuid
        AND status = 'POSTED'
        AND transaction_date = ${asOfDate}::date
    `;
  }

  // ─── Helpers ─────────────────────────────────────────────────────────────────

  private requireTenantId(): string {
    const tenantId = getContext()?.tenantId;
    if (!tenantId) throw new UnauthorizedException();
    return tenantId;
  }

  private async getBusinessDate(tenantId: string): Promise<string> {
    const tenant = await this.prisma.tenant.findUnique({ where: { id: tenantId }, select: { timezone: true } });
    const tz = tenant?.timezone ?? 'Asia/Karachi';
    return new Intl.DateTimeFormat('en-CA', { timeZone: tz }).format(new Date());
  }

  private subtractDays(dateStr: string, days: number): string {
    const d = new Date(dateStr + 'T00:00:00Z');
    d.setUTCDate(d.getUTCDate() - days);
    return d.toISOString().split('T')[0];
  }
}
