import { Injectable, NotFoundException, UnauthorizedException } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { PrismaService } from '../prisma/prisma.service';
import { getContext } from '../common/request-context';
import { safeMoney } from '../common/utils/money';
import {
  queryPaymentAccountBalanceById,
  queryPaymentAccountBalances,
} from '../common/utils/payment-account-balances';
import { BalanceQueryDto } from './dto/balance-query.dto';
import { StatementQueryDto } from './dto/statement-query.dto';
import { PendingReceivablesQueryDto } from './dto/pending-receivables-query.dto';
import { PendingPayablesQueryDto } from './dto/pending-payables-query.dto';

@Injectable()
export class ReportsService {
  constructor(private prisma: PrismaService) {}

  // ─── EP-1: Supplier Balance ──────────────────────────────────────────────────

  async getSupplierBalance(id: string, query: BalanceQueryDto) {
    const tenantId = this.requireTenantId();
    const asOfDate = query.asOfDate ?? await this.getBusinessDate(tenantId);

    const supplier = await this.prisma.supplier.findFirst({ where: { id, tenantId } });
    if (!supplier) throw new NotFoundException('Supplier not found');

    // AP is CREDIT-normal:
    //   AP credit lines = purchases (AP_INCREASE)
    //   AP debit lines  = payments (SUPPLIER_PAYMENT + paidNow in PURCHASE) and returns (SUPPLIER_RETURN)
    const rows = await this.prisma.$queryRaw<
      Array<{
        purchaseCount: number;
        totalPurchases: bigint;
        paymentCount: number;
        totalPayments: bigint;
        returnCount: number;
        totalReturns: bigint;
      }>
    >`
      SELECT
        COUNT(CASE WHEN t.type = 'PURCHASE'        AND jl.credit > 0 THEN 1 END)::int AS "purchaseCount",
        COALESCE(SUM(CASE WHEN t.type = 'PURCHASE'       THEN jl.credit ELSE 0 END), 0)::bigint AS "totalPurchases",
        COUNT(CASE WHEN t.type != 'SUPPLIER_RETURN' AND jl.debit > 0 THEN 1 END)::int AS "paymentCount",
        COALESCE(SUM(CASE WHEN t.type != 'SUPPLIER_RETURN' THEN jl.debit ELSE 0 END), 0)::bigint AS "totalPayments",
        COUNT(CASE WHEN t.type = 'SUPPLIER_RETURN'  AND jl.debit > 0 THEN 1 END)::int AS "returnCount",
        COALESCE(SUM(CASE WHEN t.type = 'SUPPLIER_RETURN' THEN jl.debit ELSE 0 END), 0)::bigint AS "totalReturns"
      FROM journal_entry_lines jl
      JOIN journal_entries je ON je.id = jl.journal_entry_id AND je.is_void = false
      JOIN transactions t ON t.id = je.source_id AND t.status = 'POSTED'
      WHERE jl.supplier_id = ${id}::uuid
        AND je.source_type = 'TRANSACTION'
        AND je.tenant_id = ${tenantId}::uuid
        AND je.date <= ${asOfDate}::date
    `;

    const r = rows[0];
    const totalPurchases = safeMoney(r.totalPurchases);
    const totalPayments  = safeMoney(r.totalPayments);
    const totalReturns   = safeMoney(r.totalReturns);
    const balance = totalPurchases - totalPayments - totalReturns;

    return {
      supplierId: id,
      supplierName: supplier.name,
      asOfDate,
      balance,
      balanceType: balance > 0 ? 'PAYABLE' : balance < 0 ? 'CREDIT' : 'SETTLED',
      breakdown: {
        purchases: { count: r.purchaseCount, totalAmount: totalPurchases },
        payments:  { count: r.paymentCount,  totalAmount: totalPayments  },
        returns:   { count: r.returnCount,   totalAmount: totalReturns   },
        netPayable: balance,
      },
    };
  }

  // ─── EP-2: Customer Balance ──────────────────────────────────────────────────

  async getCustomerBalance(id: string, query: BalanceQueryDto) {
    const tenantId = this.requireTenantId();
    const asOfDate = query.asOfDate ?? await this.getBusinessDate(tenantId);

    const customer = await this.prisma.customer.findFirst({ where: { id, tenantId } });
    if (!customer) throw new NotFoundException('Customer not found');

    // AR is DEBIT-normal:
    //   AR debit lines  = sales (AR_INCREASE) and store-credit returns don't debit AR
    //   AR credit lines = payments (CUSTOMER_PAYMENT + receivedNow in SALE) and STORE_CREDIT returns
    const rows = await this.prisma.$queryRaw<
      Array<{
        saleCount: number;
        totalSales: bigint;
        paymentCount: number;
        totalPayments: bigint;
        returnCount: number;
        totalReturns: bigint;
      }>
    >`
      SELECT
        COUNT(CASE WHEN t.type = 'SALE'             AND jl.debit > 0 THEN 1 END)::int AS "saleCount",
        COALESCE(SUM(CASE WHEN t.type = 'SALE'            THEN jl.debit ELSE 0 END), 0)::bigint AS "totalSales",
        COUNT(CASE WHEN t.type != 'CUSTOMER_RETURN'  AND jl.credit > 0 THEN 1 END)::int AS "paymentCount",
        COALESCE(SUM(CASE WHEN t.type != 'CUSTOMER_RETURN' THEN jl.credit ELSE 0 END), 0)::bigint AS "totalPayments",
        COUNT(CASE WHEN t.type = 'CUSTOMER_RETURN'  AND jl.credit > 0 THEN 1 END)::int AS "returnCount",
        COALESCE(SUM(CASE WHEN t.type = 'CUSTOMER_RETURN' THEN jl.credit ELSE 0 END), 0)::bigint AS "totalReturns"
      FROM journal_entry_lines jl
      JOIN journal_entries je ON je.id = jl.journal_entry_id AND je.is_void = false
      JOIN transactions t ON t.id = je.source_id AND t.status = 'POSTED'
      WHERE jl.customer_id = ${id}::uuid
        AND je.source_type = 'TRANSACTION'
        AND je.tenant_id = ${tenantId}::uuid
        AND je.date <= ${asOfDate}::date
    `;

    const r = rows[0];
    const totalSales    = safeMoney(r.totalSales);
    const totalPayments = safeMoney(r.totalPayments);
    const totalReturns  = safeMoney(r.totalReturns);
    const balance = totalSales - totalPayments - totalReturns;

    return {
      customerId: id,
      customerName: customer.name,
      asOfDate,
      balance,
      balanceType: balance > 0 ? 'RECEIVABLE' : balance < 0 ? 'CREDIT' : 'SETTLED',
      breakdown: {
        sales:    { count: r.saleCount,    totalAmount: totalSales    },
        payments: { count: r.paymentCount, totalAmount: totalPayments },
        returns:  { count: r.returnCount,  totalAmount: totalReturns  },
        netReceivable: balance,
      },
    };
  }

  // ─── EP-3: Payment Account Balance ──────────────────────────────────────────

  async getPaymentAccountBalance(id: string, query: BalanceQueryDto) {
    const tenantId = this.requireTenantId();
    const asOfDate = query.asOfDate ?? await this.getBusinessDate(tenantId);

    const account = await this.prisma.paymentAccount.findFirst({ where: { id, tenantId } });
    if (!account) throw new NotFoundException('Payment account not found');

    const summary = await queryPaymentAccountBalanceById(this.prisma, tenantId, id, { asOfDate });
    const openingBalance = safeMoney(summary?.openingBalance ?? 0n);
    const moneyIn = safeMoney(summary?.moneyIn ?? 0n);
    const moneyOut = safeMoney(summary?.moneyOut ?? 0n);
    const balance = safeMoney(summary?.currentBalance ?? 0n);

    return {
      accountId: id,
      accountName: account.name,
      accountType: account.type,
      asOfDate,
      balance,
      breakdown: {
        openingBalance,
        moneyIn:  { count: summary?.moneyInCount ?? 0,  totalAmount: moneyIn  },
        moneyOut: { count: summary?.moneyOutCount ?? 0, totalAmount: moneyOut },
        currentBalance: balance,
      },
    };
  }

  // ─── EP-4: Product Stock Report ──────────────────────────────────────────────

  async getProductStock(id: string, query: BalanceQueryDto) {
    const tenantId = this.requireTenantId();
    const asOfDate = query.asOfDate ?? await this.getBusinessDate(tenantId);

    const product = await this.prisma.product.findFirst({ where: { id, tenantId } });
    if (!product) throw new NotFoundException('Product not found');

    // Stock derived from transaction_lines (replaces inventory_movements).
    // ADJUSTMENT transactions not yet supported in breakdown (adjustmentsIn/Out = 0).
    const rows = await this.prisma.$queryRaw<
      Array<{
        purchasesIn: bigint;
        salesOut: bigint;
        customerReturnsIn: bigint;
        supplierReturnsOut: bigint;
        adjustmentsIn: bigint;
        adjustmentsOut: bigint;
        totalPurchaseCost: bigint;
        totalPurchaseQty: bigint;
        totalReturnCost: bigint;
        totalReturnQty: bigint;
      }>
    >`
      SELECT
        COALESCE(SUM(CASE WHEN t.type = 'PURCHASE'       THEN tl.quantity ELSE 0 END), 0)::bigint AS "purchasesIn",
        COALESCE(SUM(CASE WHEN t.type = 'SALE'            THEN tl.quantity ELSE 0 END), 0)::bigint AS "salesOut",
        COALESCE(SUM(CASE WHEN t.type = 'CUSTOMER_RETURN' THEN tl.quantity ELSE 0 END), 0)::bigint AS "customerReturnsIn",
        COALESCE(SUM(CASE WHEN t.type = 'SUPPLIER_RETURN' THEN tl.quantity ELSE 0 END), 0)::bigint AS "supplierReturnsOut",
        0::bigint AS "adjustmentsIn",
        0::bigint AS "adjustmentsOut",
        COALESCE(SUM(CASE WHEN t.type = 'PURCHASE'       THEN tl.unit_cost * tl.quantity ELSE 0 END), 0)::bigint AS "totalPurchaseCost",
        COALESCE(SUM(CASE WHEN t.type = 'PURCHASE'       THEN tl.quantity               ELSE 0 END), 0)::bigint AS "totalPurchaseQty",
        COALESCE(SUM(CASE WHEN t.type = 'SUPPLIER_RETURN' THEN tl.unit_cost * tl.quantity ELSE 0 END), 0)::bigint AS "totalReturnCost",
        COALESCE(SUM(CASE WHEN t.type = 'SUPPLIER_RETURN' THEN tl.quantity               ELSE 0 END), 0)::bigint AS "totalReturnQty"
      FROM transaction_lines tl
      JOIN transactions t ON t.id = tl.transaction_id AND t.status = 'POSTED'
      JOIN product_variants pv ON pv.id = tl.variant_id
      WHERE t.tenant_id = ${tenantId}::uuid
        AND pv.product_id = ${id}::uuid
        AND t.transaction_date <= ${asOfDate}::date
    `;

    const r = rows[0];
    const purchasesIn       = safeMoney(r.purchasesIn);
    const salesOut          = safeMoney(r.salesOut);
    const customerReturnsIn = safeMoney(r.customerReturnsIn);
    const supplierReturnsOut = safeMoney(r.supplierReturnsOut);
    const adjustmentsIn     = safeMoney(r.adjustmentsIn);
    const adjustmentsOut    = safeMoney(r.adjustmentsOut);
    const totalPurchaseCost = safeMoney(r.totalPurchaseCost);
    const totalPurchaseQty  = safeMoney(r.totalPurchaseQty);
    const totalReturnCost   = safeMoney(r.totalReturnCost);
    const totalReturnQty    = safeMoney(r.totalReturnQty);

    const netStock    = purchasesIn + customerReturnsIn + adjustmentsIn - salesOut - supplierReturnsOut - adjustmentsOut;
    const netCostPool = totalPurchaseCost - totalReturnCost;
    const netQtyPool  = totalPurchaseQty  - totalReturnQty;
    const avgCost     = netQtyPool > 0 ? Math.round(netCostPool / netQtyPool) : 0;

    return {
      productId: id,
      productName: product.name,
      sku: product.sku ?? null,
      asOfDate,
      currentStock: netStock,
      avgCost,
      stockValue: netStock * avgCost,
      breakdown: {
        purchasesIn,
        salesOut,
        customerReturnsIn,
        supplierReturnsOut,
        adjustmentsIn,
        adjustmentsOut,
        netStock,
      },
    };
  }

  // ─── EP-5: Pending Receivables ───────────────────────────────────────────────

  async getPendingReceivables(query: PendingReceivablesQueryDto) {
    const tenantId = this.requireTenantId();
    const asOfDate  = query.asOfDate ?? await this.getBusinessDate(tenantId);
    const minAmount = query.minAmount ?? 0;

    const customerFilter = query.customerId
      ? Prisma.sql`AND jl.customer_id = ${query.customerId}::uuid`
      : Prisma.empty;

    const { balanceRows, docRows } = await this.prisma.$transaction(async (tx) => {
      const bRows = await tx.$queryRaw<
        Array<{ customerId: string; customerName: string; balance: bigint }>
      >`
        SELECT
          jl.customer_id::text AS "customerId",
          c.name               AS "customerName",
          COALESCE(SUM(jl.debit) - SUM(jl.credit), 0) AS balance
        FROM journal_entry_lines jl
        JOIN journal_entries je ON je.id = jl.journal_entry_id AND je.is_void = false
        JOIN customers c ON c.id = jl.customer_id
        JOIN transactions t ON t.id = je.source_id AND t.status = 'POSTED'
        WHERE jl.customer_id IS NOT NULL
          AND je.source_type = 'TRANSACTION'
          AND je.tenant_id = ${tenantId}::uuid
          AND je.date <= ${asOfDate}::date
          ${customerFilter}
        GROUP BY jl.customer_id, c.name
        HAVING COALESCE(SUM(jl.debit) - SUM(jl.credit), 0) > ${minAmount}
        ORDER BY balance DESC
      `;

      if (bRows.length === 0) return { balanceRows: bRows, docRows: [] };

      const idsFragment = Prisma.join(bRows.map((r) => Prisma.sql`${r.customerId}::uuid`));

      const dRows = await tx.$queryRaw<
        Array<{
          customerId: string;
          id: string;
          documentNumber: string | null;
          transactionDate: Date;
          totalAmount: bigint;
          paidAmount: bigint;
          outstanding: bigint;
        }>
      >`
        SELECT
          t.customer_id                                              AS "customerId",
          t.id,
          t.document_number                                         AS "documentNumber",
          t.transaction_date                                        AS "transactionDate",
          t.total_amount                                            AS "totalAmount",
          COALESCE(SUM(CASE WHEN payment_t.id IS NOT NULL THEN a.amount_applied ELSE 0 END), 0)::bigint AS "paidAmount",
          (t.total_amount - COALESCE(SUM(CASE WHEN payment_t.id IS NOT NULL THEN a.amount_applied ELSE 0 END), 0))::bigint AS "outstanding"
        FROM transactions t
        LEFT JOIN allocations a
          ON a.applies_to_transaction_id = t.id
         AND a.tenant_id = ${tenantId}::uuid
        LEFT JOIN transactions payment_t
          ON payment_t.id = a.payment_transaction_id
         AND payment_t.transaction_date <= ${asOfDate}::date
         AND payment_t.status = 'POSTED'
        WHERE t.tenant_id = ${tenantId}::uuid
          AND t.customer_id IN (${idsFragment})
          AND t.type = 'SALE'
          AND t.status = 'POSTED'
          AND t.transaction_date <= ${asOfDate}::date
        GROUP BY t.customer_id, t.id, t.document_number, t.transaction_date, t.total_amount
        HAVING t.total_amount - COALESCE(SUM(CASE WHEN payment_t.id IS NOT NULL THEN a.amount_applied ELSE 0 END), 0) > 0
        ORDER BY t.transaction_date ASC
      `;

      return { balanceRows: bRows, docRows: dRows };
    }, { isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead });

    const docsByCustomer = new Map<string, typeof docRows>();
    for (const doc of docRows) {
      const list = docsByCustomer.get(doc.customerId) ?? [];
      list.push(doc);
      docsByCustomer.set(doc.customerId, list);
    }

    const asOfMs = Date.parse(asOfDate);

    const customers = balanceRows.map((row) => {
      const docs = docsByCustomer.get(row.customerId) ?? [];
      const oldestDoc = docs[0];
      const oldestInvoiceDate = oldestDoc ? oldestDoc.transactionDate.toISOString().split('T')[0] : null;
      const daysPastDue = oldestDoc
        ? Math.floor((asOfMs - oldestDoc.transactionDate.getTime()) / 86400000)
        : 0;

      return {
        customerId: row.customerId,
        customerName: row.customerName,
        balance: safeMoney(row.balance),
        oldestInvoiceDate,
        daysPastDue,
        openDocuments: docs.map((d) => ({
          documentNumber: d.documentNumber,
          transactionDate: d.transactionDate.toISOString().split('T')[0],
          totalAmount: safeMoney(d.totalAmount),
          paidAmount: safeMoney(d.paidAmount),
          outstanding: safeMoney(d.outstanding),
          daysPastDue: Math.floor((asOfMs - d.transactionDate.getTime()) / 86400000),
        })),
      };
    });

    const totalReceivables = customers.reduce((sum, c) => sum + c.balance, 0);

    return { asOfDate, totalReceivables, customerCount: customers.length, customers };
  }

  // ─── EP-6: Pending Payables ──────────────────────────────────────────────────

  async getPendingPayables(query: PendingPayablesQueryDto) {
    const tenantId = this.requireTenantId();
    const asOfDate  = query.asOfDate ?? await this.getBusinessDate(tenantId);
    const minAmount = query.minAmount ?? 0;

    const supplierFilter = query.supplierId
      ? Prisma.sql`AND jl.supplier_id = ${query.supplierId}::uuid`
      : Prisma.empty;

    const { balanceRows, docRows } = await this.prisma.$transaction(async (tx) => {
      const bRows = await tx.$queryRaw<
        Array<{ supplierId: string; supplierName: string; balance: bigint }>
      >`
        SELECT
          jl.supplier_id::text AS "supplierId",
          s.name               AS "supplierName",
          COALESCE(SUM(jl.credit) - SUM(jl.debit), 0) AS balance
        FROM journal_entry_lines jl
        JOIN journal_entries je ON je.id = jl.journal_entry_id AND je.is_void = false
        JOIN suppliers s ON s.id = jl.supplier_id
        JOIN transactions t ON t.id = je.source_id AND t.status = 'POSTED'
        WHERE jl.supplier_id IS NOT NULL
          AND je.source_type = 'TRANSACTION'
          AND je.tenant_id = ${tenantId}::uuid
          AND je.date <= ${asOfDate}::date
          ${supplierFilter}
        GROUP BY jl.supplier_id, s.name
        HAVING COALESCE(SUM(jl.credit) - SUM(jl.debit), 0) > ${minAmount}
        ORDER BY balance DESC
      `;

      if (bRows.length === 0) return { balanceRows: bRows, docRows: [] };

      const idsFragment = Prisma.join(bRows.map((r) => Prisma.sql`${r.supplierId}::uuid`));

      const dRows = await tx.$queryRaw<
        Array<{
          supplierId: string;
          id: string;
          documentNumber: string | null;
          transactionDate: Date;
          totalAmount: bigint;
          paidAmount: bigint;
          outstanding: bigint;
        }>
      >`
        SELECT
          t.supplier_id                                              AS "supplierId",
          t.id,
          t.document_number                                         AS "documentNumber",
          t.transaction_date                                        AS "transactionDate",
          t.total_amount                                            AS "totalAmount",
          COALESCE(SUM(CASE WHEN payment_t.id IS NOT NULL THEN a.amount_applied ELSE 0 END), 0)::bigint AS "paidAmount",
          (t.total_amount - COALESCE(SUM(CASE WHEN payment_t.id IS NOT NULL THEN a.amount_applied ELSE 0 END), 0))::bigint AS "outstanding"
        FROM transactions t
        LEFT JOIN allocations a
          ON a.applies_to_transaction_id = t.id
         AND a.tenant_id = ${tenantId}::uuid
        LEFT JOIN transactions payment_t
          ON payment_t.id = a.payment_transaction_id
         AND payment_t.transaction_date <= ${asOfDate}::date
         AND payment_t.status = 'POSTED'
        WHERE t.tenant_id = ${tenantId}::uuid
          AND t.supplier_id IN (${idsFragment})
          AND t.type = 'PURCHASE'
          AND t.status = 'POSTED'
          AND t.transaction_date <= ${asOfDate}::date
        GROUP BY t.supplier_id, t.id, t.document_number, t.transaction_date, t.total_amount
        HAVING t.total_amount - COALESCE(SUM(CASE WHEN payment_t.id IS NOT NULL THEN a.amount_applied ELSE 0 END), 0) > 0
        ORDER BY t.transaction_date ASC
      `;

      return { balanceRows: bRows, docRows: dRows };
    }, { isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead });

    const docsBySupplier = new Map<string, typeof docRows>();
    for (const doc of docRows) {
      const list = docsBySupplier.get(doc.supplierId) ?? [];
      list.push(doc);
      docsBySupplier.set(doc.supplierId, list);
    }

    const asOfMs = Date.parse(asOfDate);

    const suppliers = balanceRows.map((row) => {
      const docs = docsBySupplier.get(row.supplierId) ?? [];
      const oldestDoc = docs[0];
      const oldestInvoiceDate = oldestDoc ? oldestDoc.transactionDate.toISOString().split('T')[0] : null;
      const daysPastDue = oldestDoc
        ? Math.floor((asOfMs - oldestDoc.transactionDate.getTime()) / 86400000)
        : 0;

      return {
        supplierId: row.supplierId,
        supplierName: row.supplierName,
        balance: safeMoney(row.balance),
        oldestInvoiceDate,
        daysPastDue,
        openDocuments: docs.map((d) => ({
          documentNumber: d.documentNumber,
          transactionDate: d.transactionDate.toISOString().split('T')[0],
          totalAmount: safeMoney(d.totalAmount),
          paidAmount: safeMoney(d.paidAmount),
          outstanding: safeMoney(d.outstanding),
          daysPastDue: Math.floor((asOfMs - d.transactionDate.getTime()) / 86400000),
        })),
      };
    });

    const totalPayables = suppliers.reduce((sum, s) => sum + s.balance, 0);

    return { asOfDate, totalPayables, supplierCount: suppliers.length, suppliers };
  }

  // ─── EP-7: Supplier Statement ────────────────────────────────────────────────

  async getSupplierStatement(id: string, query: StatementQueryDto) {
    const tenantId = this.requireTenantId();
    const { dateFrom, dateTo } = query;

    const supplier = await this.prisma.supplier.findFirst({ where: { id, tenantId } });
    if (!supplier) throw new NotFoundException('Supplier not found');

    const [openingRows, entryRows] = await this.prisma.$transaction(
      async (tx) => Promise.all([
        // Pre-range AP balance: net AP = SUM(credit) - SUM(debit) on lines tagged with this supplier
        tx.$queryRaw<Array<{ openingBalance: bigint }>>`
          SELECT COALESCE(SUM(jl.credit) - SUM(jl.debit), 0)::bigint AS "openingBalance"
          FROM journal_entry_lines jl
          JOIN journal_entries je ON je.id = jl.journal_entry_id AND je.is_void = false
          JOIN transactions t ON t.id = je.source_id AND t.status = 'POSTED'
          WHERE jl.supplier_id = ${id}::uuid
            AND je.source_type = 'TRANSACTION'
            AND je.tenant_id = ${tenantId}::uuid
            AND je.date < ${dateFrom}::date
        `,
        // In-range entries:
        //   statement debit  = AP credit (obligation increases: purchases)
        //   statement credit = AP debit  (obligation decreases: payments/returns)
        tx.$queryRaw<
          Array<{ date: Date; documentNumber: string | null; type: string; description: string | null; debit: bigint; credit: bigint }>
        >`
          SELECT
            je.date                                                 AS date,
            t.document_number                                       AS "documentNumber",
            t.type::text                                            AS type,
            t.notes                                                 AS description,
            CASE WHEN jl.credit > 0 THEN jl.credit ELSE 0 END::bigint AS debit,
            CASE WHEN jl.debit  > 0 THEN jl.debit  ELSE 0 END::bigint AS credit
          FROM journal_entry_lines jl
          JOIN journal_entries je ON je.id = jl.journal_entry_id AND je.is_void = false
          JOIN transactions t ON t.id = je.source_id AND t.status = 'POSTED'
          WHERE jl.supplier_id = ${id}::uuid
            AND je.source_type = 'TRANSACTION'
            AND je.tenant_id = ${tenantId}::uuid
            AND je.date >= ${dateFrom}::date
            AND je.date <= ${dateTo}::date
          ORDER BY
            je.date ASC,
            je.created_at ASC,
            CASE WHEN jl.credit > 0 THEN 0 WHEN jl.debit > 0 THEN 1 ELSE 2 END ASC
        `,
      ]),
      { isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead },
    );

    const openingBalance = safeMoney(openingRows[0].openingBalance);
    const entries = this.buildRunningBalance(openingBalance, entryRows, 'debit', 'credit');
    const closingBalance = entries.length > 0 ? entries[entries.length - 1].runningBalance : openingBalance;

    return {
      supplierId: id,
      supplierName: supplier.name,
      dateFrom,
      dateTo,
      openingBalance,
      closingBalance,
      entries,
    };
  }

  // ─── EP-8: Customer Statement ────────────────────────────────────────────────

  async getCustomerStatement(id: string, query: StatementQueryDto) {
    const tenantId = this.requireTenantId();
    const { dateFrom, dateTo } = query;

    const customer = await this.prisma.customer.findFirst({ where: { id, tenantId } });
    if (!customer) throw new NotFoundException('Customer not found');

    const [openingRows, entryRows] = await this.prisma.$transaction(
      async (tx) => Promise.all([
        // Pre-range AR balance: net AR = SUM(debit) - SUM(credit) on lines tagged with this customer
        tx.$queryRaw<Array<{ openingBalance: bigint }>>`
          SELECT COALESCE(SUM(jl.debit) - SUM(jl.credit), 0)::bigint AS "openingBalance"
          FROM journal_entry_lines jl
          JOIN journal_entries je ON je.id = jl.journal_entry_id AND je.is_void = false
          JOIN transactions t ON t.id = je.source_id AND t.status = 'POSTED'
          WHERE jl.customer_id = ${id}::uuid
            AND je.source_type = 'TRANSACTION'
            AND je.tenant_id = ${tenantId}::uuid
            AND je.date < ${dateFrom}::date
        `,
        // In-range entries:
        //   statement debit  = AR debit  (receivable increases: sales)
        //   statement credit = AR credit (receivable decreases: payments/returns)
        tx.$queryRaw<
          Array<{ date: Date; documentNumber: string | null; type: string; description: string | null; debit: bigint; credit: bigint }>
        >`
          SELECT
            je.date                                                 AS date,
            t.document_number                                       AS "documentNumber",
            t.type::text                                            AS type,
            t.notes                                                 AS description,
            CASE WHEN jl.debit  > 0 THEN jl.debit  ELSE 0 END::bigint AS debit,
            CASE WHEN jl.credit > 0 THEN jl.credit ELSE 0 END::bigint AS credit
          FROM journal_entry_lines jl
          JOIN journal_entries je ON je.id = jl.journal_entry_id AND je.is_void = false
          JOIN transactions t ON t.id = je.source_id AND t.status = 'POSTED'
          WHERE jl.customer_id = ${id}::uuid
            AND je.source_type = 'TRANSACTION'
            AND je.tenant_id = ${tenantId}::uuid
            AND je.date >= ${dateFrom}::date
            AND je.date <= ${dateTo}::date
          ORDER BY
            je.date ASC,
            je.created_at ASC,
            CASE WHEN jl.debit > 0 THEN 0 WHEN jl.credit > 0 THEN 1 ELSE 2 END ASC
        `,
      ]),
      { isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead },
    );

    const openingBalance = safeMoney(openingRows[0].openingBalance);
    const entries = this.buildRunningBalance(openingBalance, entryRows, 'debit', 'credit');
    const closingBalance = entries.length > 0 ? entries[entries.length - 1].runningBalance : openingBalance;

    return {
      customerId: id,
      customerName: customer.name,
      dateFrom,
      dateTo,
      openingBalance,
      closingBalance,
      entries,
    };
  }

  // ─── EP-9: Payment Account Statement ────────────────────────────────────────

  async getPaymentAccountStatement(id: string, query: StatementQueryDto) {
    const tenantId = this.requireTenantId();
    const { dateFrom, dateTo } = query;

    const account = await this.prisma.paymentAccount.findFirst({ where: { id, tenantId } });
    if (!account) throw new NotFoundException('Payment account not found');

    const [historicalRows, entryRows] = await this.prisma.$transaction(
      async (tx) => Promise.all([
        tx.$queryRaw<Array<{ historicalBalance: bigint }>>`
          SELECT COALESCE(SUM(jl.debit) - SUM(jl.credit), 0)::bigint AS "historicalBalance"
          FROM journal_entry_lines jl
          JOIN journal_entries je ON je.id = jl.journal_entry_id AND je.is_void = false
          WHERE jl.payment_account_id = ${id}::uuid
            AND je.tenant_id = ${tenantId}::uuid
            AND je.date < ${dateFrom}::date
        `,
        tx.$queryRaw<
          Array<{ date: Date; documentNumber: string | null; type: string; moneyIn: bigint; moneyOut: bigint; partyName: string | null }>
        >`
          SELECT
            je.date                                                                        AS date,
            CASE
              WHEN je.source_type = 'EXPENSE' THEN e.document_number
              WHEN je.source_type = 'OPENING_BALANCE' THEN je.entry_number
              ELSE t.document_number
            END AS "documentNumber",
            CASE
              WHEN je.source_type = 'EXPENSE' THEN 'EXPENSE'
              WHEN je.source_type = 'OPENING_BALANCE' THEN 'OPENING_BALANCE'
              ELSE t.type::text
            END AS type,
            jl.debit::bigint                                                               AS "moneyIn",
            jl.credit::bigint                                                              AS "moneyOut",
            CASE WHEN je.source_type = 'EXPENSE' THEN e.description ELSE COALESCE(s.name, c.name) END AS "partyName"
          FROM journal_entry_lines jl
          JOIN journal_entries je ON je.id = jl.journal_entry_id AND je.is_void = false
          LEFT JOIN transactions t ON t.id = je.source_id AND je.source_type = 'TRANSACTION' AND t.status = 'POSTED'
          LEFT JOIN expenses e    ON e.id  = je.source_id AND je.source_type = 'EXPENSE'
          LEFT JOIN suppliers s   ON s.id = t.supplier_id
          LEFT JOIN customers c   ON c.id = t.customer_id
          WHERE jl.payment_account_id = ${id}::uuid
            AND je.tenant_id = ${tenantId}::uuid
            AND je.date >= ${dateFrom}::date
            AND je.date <= ${dateTo}::date
          ORDER BY je.date ASC, je.created_at ASC
        `,
      ]),
      { isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead },
    );

    const openingBalance = safeMoney(historicalRows[0].historicalBalance);
    let running = openingBalance;
    const entries = entryRows.map((row) => {
      const moneyIn  = safeMoney(row.moneyIn);
      const moneyOut = safeMoney(row.moneyOut);
      running = running + moneyIn - moneyOut;
      return {
        date: row.date instanceof Date ? row.date.toISOString().split('T')[0] : row.date,
        documentNumber: row.documentNumber ?? null,
        type: row.type,
        partyName: row.partyName ?? null,
        moneyIn,
        moneyOut,
        runningBalance: running,
      };
    });
    const closingBalance = entries.length > 0 ? entries[entries.length - 1].runningBalance : openingBalance;

    return {
      accountId: id,
      accountName: account.name,
      dateFrom,
      dateTo,
      openingBalance,
      closingBalance,
      entries,
    };
  }

  // ─── EP-10: Profit & Loss Report ────────────────────────────────────────────

  async getProfitLoss(query: StatementQueryDto) {
    const tenantId = this.requireTenantId();
    const { dateFrom, dateTo } = query;

    // All figures from JournalEntryLine — filter by je.date BETWEEN dateFrom AND dateTo, is_void = false
    const [revenueRows, cogsRows, expenseRows] = await Promise.all([
      // SALES_REVENUE (credit-normal): net = SUM(credit) - SUM(debit)
      // SALES_RETURNS (debit-normal, contra-revenue): net = SUM(debit) - SUM(credit)
      this.prisma.$queryRaw<Array<{ subtype: string; net: bigint }>>`
        SELECT acct.subtype, COALESCE(SUM(jl.credit) - SUM(jl.debit), 0)::bigint AS net
        FROM journal_entry_lines jl
        JOIN journal_entries je ON je.id = jl.journal_entry_id AND je.is_void = false
        JOIN accounts acct ON acct.id = jl.account_id
                          AND acct.subtype IN ('SALES_REVENUE', 'SALES_RETURNS')
                          AND acct.tenant_id = ${tenantId}::uuid
        WHERE je.tenant_id = ${tenantId}::uuid
          AND je.date BETWEEN ${dateFrom}::date AND ${dateTo}::date
        GROUP BY acct.subtype
      `,
      // COST_OF_GOODS_SOLD (debit-normal): net = SUM(debit) - SUM(credit)
      this.prisma.$queryRaw<Array<{ cogs: bigint }>>`
        SELECT COALESCE(SUM(jl.debit) - SUM(jl.credit), 0)::bigint AS cogs
        FROM journal_entry_lines jl
        JOIN journal_entries je ON je.id = jl.journal_entry_id AND je.is_void = false
        JOIN accounts acct ON acct.id = jl.account_id
                          AND acct.subtype = 'COST_OF_GOODS_SOLD'
                          AND acct.tenant_id = ${tenantId}::uuid
        WHERE je.tenant_id = ${tenantId}::uuid
          AND je.date BETWEEN ${dateFrom}::date AND ${dateTo}::date
      `,
      // OPERATING_EXPENSE sub-accounts (debit-normal): grouped by account name
      this.prisma.$queryRaw<Array<{ categoryName: string; amount: bigint }>>`
        SELECT acct.name AS "categoryName",
               COALESCE(SUM(jl.debit) - SUM(jl.credit), 0)::bigint AS amount
        FROM journal_entry_lines jl
        JOIN journal_entries je ON je.id = jl.journal_entry_id AND je.is_void = false
        JOIN accounts acct ON acct.id = jl.account_id
                          AND acct.subtype = 'OPERATING_EXPENSE'
                          AND acct.tenant_id = ${tenantId}::uuid
        WHERE je.tenant_id = ${tenantId}::uuid
          AND je.date BETWEEN ${dateFrom}::date AND ${dateTo}::date
        GROUP BY acct.id, acct.name
        HAVING COALESCE(SUM(jl.debit) - SUM(jl.credit), 0) > 0
        ORDER BY acct.name ASC
      `,
    ]);

    // SALES_REVENUE: credit-normal so net = SUM(credit) - SUM(debit) > 0 means revenue
    const salesRevenueRow = revenueRows.find((r) => r.subtype === 'SALES_REVENUE');
    const salesReturnsRow = revenueRows.find((r) => r.subtype === 'SALES_RETURNS');

    const salesRevenue  = safeMoney(salesRevenueRow?.net ?? 0n);
    // SALES_RETURNS is debit-normal: in our query we computed SUM(credit) - SUM(debit) which is negative for debits;
    // flip sign so salesReturns is a positive number representing the contra-revenue amount.
    const salesReturnsNet = safeMoney(salesReturnsRow?.net ?? 0n);
    const salesReturns  = -salesReturnsNet; // positive value = amount of returns
    const netRevenue    = salesRevenue - salesReturns;

    const cogs          = safeMoney(cogsRows[0].cogs);
    const grossProfit   = netRevenue - cogs;

    const byCategory = expenseRows.map((r) => ({
      categoryName: r.categoryName,
      amount: safeMoney(r.amount),
    }));
    const totalExpenses = byCategory.reduce((sum, r) => sum + r.amount, 0);
    const netIncome     = grossProfit - totalExpenses;

    return {
      period: { from: dateFrom, to: dateTo },
      revenue: {
        salesRevenue,
        salesReturns: -salesReturns, // negative in the response to show it reduces revenue
        netRevenue,
      },
      costOfGoodsSold: cogs,
      grossProfit,
      operatingExpenses: {
        byCategory,
        total: totalExpenses,
      },
      netIncome,
    };
  }

  // ─── EP-11: Inventory Valuation Report ──────────────────────────────────────

  async getInventoryValuation(query: BalanceQueryDto) {
    const tenantId = this.requireTenantId();
    const asOfDate = query.asOfDate ?? await this.getBusinessDate(tenantId);

    // inventoryValue: from JournalEntryLine on INVENTORY sub-accounts (SUM(debit) - SUM(credit))
    // quantity + avgCost: computed from transaction_lines (operational data)
    const [jelRows, tlRows] = await Promise.all([
      this.prisma.$queryRaw<Array<{
        variantId: string;
        inventoryValue: bigint;
      }>>`
        SELECT
          jl.variant_id::text AS "variantId",
          COALESCE(SUM(jl.debit) - SUM(jl.credit), 0)::bigint AS "inventoryValue"
        FROM journal_entry_lines jl
        JOIN journal_entries je ON je.id = jl.journal_entry_id
          AND je.is_void = false
          AND je.date <= ${asOfDate}::date
        WHERE je.tenant_id = ${tenantId}::uuid
          AND jl.variant_id IS NOT NULL
        GROUP BY jl.variant_id
        HAVING COALESCE(SUM(jl.debit) - SUM(jl.credit), 0) != 0
      `,
      this.prisma.$queryRaw<Array<{
        variantId: string;
        productName: string;
        variantSize: string;
        qtyOnHand: bigint;
      }>>`
        SELECT
          pv.id::text AS "variantId",
          p.name      AS "productName",
          pv.size     AS "variantSize",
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
          )::bigint AS "qtyOnHand"
        FROM products p
        JOIN product_variants pv ON pv.product_id = p.id AND pv.tenant_id = ${tenantId}::uuid AND pv.status = 'ACTIVE'
        LEFT JOIN transaction_lines tl ON tl.variant_id = pv.id
        LEFT JOIN transactions t ON t.id = tl.transaction_id AND t.status = 'POSTED' AND t.transaction_date <= ${asOfDate}::date
        WHERE p.tenant_id = ${tenantId}::uuid AND p.status = 'ACTIVE'
        GROUP BY pv.id, p.name, pv.size
        ORDER BY p.name, pv.size
      `,
    ]);

    const jelMap = new Map(jelRows.map((r) => [r.variantId, r]));

    const variants = tlRows.map((row) => {
      const jel = jelMap.get(row.variantId);
      const inventoryValue = jel ? safeMoney(jel.inventoryValue) : 0;
      const quantity = safeMoney(row.qtyOnHand);
      const avgCost = quantity > 0 ? Math.round(inventoryValue / quantity) : 0;
      return {
        productName: row.productName,
        variantSize: row.variantSize,
        accountNumber: '1200',
        inventoryValue,
        quantity,
        avgCost,
      };
    });

    const totalInventoryValue = variants.reduce((sum, v) => sum + v.inventoryValue, 0);

    return { asOfDate, totalInventoryValue, variants };
  }

  // ─── EP-12: Trial Balance Report ─────────────────────────────────────────────

  async getTrialBalance(query: BalanceQueryDto) {
    const tenantId = this.requireTenantId();
    const asOfDate = query.asOfDate ?? await this.getBusinessDate(tenantId);

    // Query all accounts that have journal entry activity up to asOfDate.
    // Only leaf accounts (accounts that are actually posted to) will appear due to the HAVING clause.
    const rows = await this.prisma.$queryRaw<Array<{
      id: string;
      account_number: string;
      name: string;
      type: string;
      subtype: string;
      normal_balance: string;
      total_debit: bigint;
      total_credit: bigint;
    }>>`
      SELECT
        a.id::text,
        a.account_number,
        a.name,
        a.type::text,
        a.subtype::text,
        a.normal_balance,
        COALESCE(SUM(jl.debit), 0)::bigint  AS total_debit,
        COALESCE(SUM(jl.credit), 0)::bigint AS total_credit
      FROM accounts a
      LEFT JOIN (
        SELECT jl2.account_id, jl2.debit, jl2.credit
        FROM journal_entry_lines jl2
        INNER JOIN journal_entries je ON je.id = jl2.journal_entry_id
          AND je.is_void = false
          AND je.date <= ${asOfDate}::date
      ) jl ON jl.account_id = a.id
      WHERE a.tenant_id = ${tenantId}::uuid
      GROUP BY a.id, a.account_number, a.name, a.type, a.subtype, a.normal_balance
      HAVING COALESCE(SUM(jl.debit), 0) > 0 OR COALESCE(SUM(jl.credit), 0) > 0
      ORDER BY a.account_number ASC
    `;

    const accounts = rows.map((row) => {
      const totalDebit  = safeMoney(row.total_debit);
      const totalCredit = safeMoney(row.total_credit);
      const balance = row.normal_balance === 'DEBIT'
        ? totalDebit - totalCredit
        : totalCredit - totalDebit;
      return {
        accountNumber: row.account_number,
        accountName:   row.name,
        accountType:   row.type,
        totalDebit,
        totalCredit,
        balance,
        balanceSide:   row.normal_balance,
      };
    });

    const totalDebits  = accounts.reduce((sum, a) => sum + a.totalDebit,  0);
    const totalCredits = accounts.reduce((sum, a) => sum + a.totalCredit, 0);
    const isBalanced   = totalDebits === totalCredits;

    return {
      asOfDate,
      accounts,
      totals: { totalDebits, totalCredits, isBalanced },
    };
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

  // ─── Balance Sheet ────────────────────────────────────────────────────────────

  async getBalanceSheet(query: BalanceQueryDto) {
    const tenantId = this.requireTenantId();
    const asOfDate = query.asOfDate ?? await this.getBusinessDate(tenantId);

    const [cashRows, arRows, apRows, inventoryRows, openingCapitalRows, revenueRows, cogsRows, expenseRows] =
      await Promise.all([
        queryPaymentAccountBalances(this.prisma, tenantId, { asOfDate, status: 'ACTIVE' })
          .then((rows) => rows.map((row) => ({ name: row.name, balance: row.currentBalance }))),
        // AR per customer via customer_id FK (DEBIT-normal)
        this.prisma.$queryRaw<Array<{ name: string; balance: bigint }>>`
          SELECT
            c.name,
            COALESCE(SUM(
              CASE WHEN je.id IS NOT NULL THEN jl.debit - jl.credit ELSE 0 END
            ), 0)::bigint AS balance
          FROM customers c
          LEFT JOIN journal_entry_lines jl ON jl.customer_id = c.id
          LEFT JOIN journal_entries je ON je.id = jl.journal_entry_id
                                     AND je.is_void = false
                                     AND je.date <= ${asOfDate}::date
          WHERE c.tenant_id = ${tenantId}::uuid
          GROUP BY c.id, c.name
          HAVING COALESCE(SUM(
            CASE WHEN je.id IS NOT NULL THEN jl.debit - jl.credit ELSE 0 END
          ), 0) <> 0
          ORDER BY c.name
        `,
        // AP per supplier via supplier_id FK (CREDIT-normal)
        this.prisma.$queryRaw<Array<{ name: string; balance: bigint }>>`
          SELECT
            s.name,
            COALESCE(SUM(
              CASE WHEN je.id IS NOT NULL THEN jl.credit - jl.debit ELSE 0 END
            ), 0)::bigint AS balance
          FROM suppliers s
          LEFT JOIN journal_entry_lines jl ON jl.supplier_id = s.id
          LEFT JOIN journal_entries je ON je.id = jl.journal_entry_id
                                     AND je.is_void = false
                                     AND je.date <= ${asOfDate}::date
          WHERE s.tenant_id = ${tenantId}::uuid
          GROUP BY s.id, s.name
          HAVING COALESCE(SUM(
            CASE WHEN je.id IS NOT NULL THEN jl.credit - jl.debit ELSE 0 END
          ), 0) <> 0
          ORDER BY s.name
        `,
        // INV net balance via variant_id FK (DEBIT-normal)
        this.prisma.$queryRaw<Array<{ balance: bigint }>>`
          SELECT COALESCE(SUM(jl.debit) - SUM(jl.credit), 0)::bigint AS balance
          FROM journal_entry_lines jl
          JOIN journal_entries je ON je.id = jl.journal_entry_id AND je.is_void = false AND je.date <= ${asOfDate}::date
          WHERE je.tenant_id = ${tenantId}::uuid
            AND jl.variant_id IS NOT NULL
        `,
        // Opening Capital (3000) — CREDIT-normal
        this.prisma.$queryRaw<Array<{ balance: bigint }>>`
          SELECT COALESCE(SUM(jl.credit) - SUM(jl.debit), 0)::bigint AS balance
          FROM journal_entry_lines jl
          JOIN journal_entries je ON je.id = jl.journal_entry_id AND je.is_void = false AND je.date <= ${asOfDate}::date
          JOIN accounts acct ON acct.id = jl.account_id AND acct.subtype = 'OPENING_CAPITAL' AND acct.tenant_id = ${tenantId}::uuid
          WHERE je.tenant_id = ${tenantId}::uuid
        `,
        // Revenue (CREDIT-normal: SALES_REVENUE - SALES_RETURNS + INVENTORY_GAIN)
        this.prisma.$queryRaw<Array<{ balance: bigint }>>`
          SELECT COALESCE(SUM(jl.credit) - SUM(jl.debit), 0)::bigint AS balance
          FROM journal_entry_lines jl
          JOIN journal_entries je ON je.id = jl.journal_entry_id AND je.is_void = false AND je.date <= ${asOfDate}::date
          JOIN accounts acct ON acct.id = jl.account_id
                            AND acct.subtype IN ('SALES_REVENUE', 'SALES_RETURNS', 'INVENTORY_GAIN')
                            AND acct.tenant_id = ${tenantId}::uuid
          WHERE je.tenant_id = ${tenantId}::uuid
        `,
        // COGS (DEBIT-normal)
        this.prisma.$queryRaw<Array<{ balance: bigint }>>`
          SELECT COALESCE(SUM(jl.debit) - SUM(jl.credit), 0)::bigint AS balance
          FROM journal_entry_lines jl
          JOIN journal_entries je ON je.id = jl.journal_entry_id AND je.is_void = false AND je.date <= ${asOfDate}::date
          JOIN accounts acct ON acct.id = jl.account_id AND acct.subtype = 'COST_OF_GOODS_SOLD' AND acct.tenant_id = ${tenantId}::uuid
          WHERE je.tenant_id = ${tenantId}::uuid
        `,
        // Expenses (DEBIT-normal)
        this.prisma.$queryRaw<Array<{ balance: bigint }>>`
          SELECT COALESCE(SUM(jl.debit) - SUM(jl.credit), 0)::bigint AS balance
          FROM journal_entry_lines jl
          JOIN journal_entries je ON je.id = jl.journal_entry_id AND je.is_void = false AND je.date <= ${asOfDate}::date
          JOIN accounts acct ON acct.id = jl.account_id AND acct.subtype = 'OPERATING_EXPENSE' AND acct.tenant_id = ${tenantId}::uuid
          WHERE je.tenant_id = ${tenantId}::uuid
        `,
      ]);

    const cashAccounts    = cashRows.map((r) => ({ name: r.name, balance: safeMoney(r.balance) }));
    const arAccounts      = arRows.map((r) => ({ name: r.name, balance: safeMoney(r.balance) }));
    const apAccounts      = apRows.map((r) => ({ name: r.name, balance: safeMoney(r.balance) }));
    const inventoryBalance = safeMoney(inventoryRows[0]?.balance ?? 0n);

    const totalCash   = cashAccounts.reduce((s, a) => s + a.balance, 0);
    const totalAR     = arAccounts.reduce((s, a) => s + a.balance, 0);
    const totalAP     = apAccounts.reduce((s, a) => s + a.balance, 0);
    const totalAssets = totalCash + totalAR + inventoryBalance;

    const openingCapital   = safeMoney(openingCapitalRows[0]?.balance ?? 0n);
    const revenue          = safeMoney(revenueRows[0]?.balance ?? 0n);
    const cogs             = safeMoney(cogsRows[0]?.balance ?? 0n);
    const expenses         = safeMoney(expenseRows[0]?.balance ?? 0n);
    const retainedEarnings = revenue - cogs - expenses;

    const totalLiabilities          = totalAP;
    const totalEquity               = openingCapital + retainedEarnings;
    const totalLiabilitiesAndEquity = totalLiabilities + totalEquity;

    return {
      asOfDate,
      assets: {
        cash:                    cashAccounts,
        totalCash,
        accountsReceivable:      arAccounts,
        totalAccountsReceivable: totalAR,
        inventory:               [{ name: 'Inventory', balance: inventoryBalance }],
        totalInventory:          inventoryBalance,
        totalAssets,
      },
      liabilities: {
        accountsPayable:      apAccounts,
        totalAccountsPayable: totalAP,
        totalLiabilities,
      },
      equity: {
        openingCapital,
        retainedEarnings,
        totalEquity,
      },
      totalLiabilitiesAndEquity,
      isBalanced: totalAssets === totalLiabilitiesAndEquity,
    };
  }

  // ─── Cash Position ────────────────────────────────────────────────────────────

  async getCashPosition(query: BalanceQueryDto) {
    const tenantId = this.requireTenantId();
    const asOfDate = query.asOfDate ?? await this.getBusinessDate(tenantId);

    const rows = await queryPaymentAccountBalances(this.prisma, tenantId, {
      asOfDate,
      status: 'ACTIVE',
    });

    const accounts  = rows.map((r) => ({
      accountId:   r.id,
      accountName: r.name,
      accountType: r.type,
      balance:     safeMoney(r.currentBalance),
    }));
    const totalCash = accounts.reduce((s, a) => s + a.balance, 0);

    return { asOfDate, accounts, totalCash };
  }

  private buildRunningBalance<T extends Record<string, any>>(
    openingBalance: number,
    rows: T[],
    inKey: keyof T,
    outKey: keyof T,
  ) {
    let running = openingBalance;
    return rows.map((row) => {
      const inAmount  = safeMoney(row[inKey]);
      const outAmount = safeMoney(row[outKey]);
      running = running + inAmount - outAmount;
      return {
        date: row.date instanceof Date ? row.date.toISOString().split('T')[0] : row.date,
        documentNumber: row.documentNumber ?? null,
        type: row.type,
        description: row.description ?? null,
        [inKey as string]: inAmount,
        [outKey as string]: outAmount,
        runningBalance: running,
      };
    });
  }
}
