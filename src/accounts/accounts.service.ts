import { Injectable, NotFoundException } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { PrismaService } from '../prisma/prisma.service';

@Injectable()
export class AccountsService {
  constructor(private prisma: PrismaService) {}

  /**
   * Look up a system account by its fixed account number.
   * Used by the posting engine (e.g. '3000' for Opening Capital, '5000' for COGS).
   */
  async byNumber(
    tx: Prisma.TransactionClient | PrismaService,
    tenantId: string,
    accountNumber: string,
  ) {
    const account = await tx.account.findFirst({
      where: { tenantId, accountNumber },
    });
    if (!account) throw new NotFoundException(`Account ${accountNumber} not found`);
    return account;
  }

  /**
   * Look up the sub-account linked to an entity (supplier, customer, variant, paymentAccount, expenseCategory).
   */
  async byEntity(
    tx: Prisma.TransactionClient | PrismaService,
    tenantId: string,
    sourceEntityId: string,
  ) {
    const account = await tx.account.findFirst({
      where: { tenantId, sourceEntityId },
    });
    if (!account) throw new NotFoundException(`Account for entity ${sourceEntityId} not found`);
    return account;
  }

  // ─── Sub-account management (expense categories only) ────────────────────────

  /**
   * Create a numbered sub-account within a given range.
   * Only used for expense categories (6011–6999). All other entity types use FK columns.
   */
  async createSubAccount(
    tx: Prisma.TransactionClient | PrismaService,
    tenantId: string,
    params: {
      parentNumber: string;
      min: number;
      max: number;
      type: string;
      subtype: string;
      normalBalance: string;
      name: string;
      sourceEntityId: string;
      userId?: string | null;
    },
  ) {
    const parent = await tx.account.findFirst({
      where: { tenantId, accountNumber: params.parentNumber },
      select: { id: true },
    });
    if (!parent) throw new NotFoundException(`Parent account ${params.parentNumber} not found`);

    const rows = await (tx as any).$queryRaw<Array<{ max_num: string }>>`
      SELECT COALESCE(MAX(account_number::int), ${params.min - 1}) AS max_num
      FROM accounts
      WHERE tenant_id = ${tenantId}::uuid
        AND parent_id = ${parent.id}::uuid
        AND account_number::int BETWEEN ${params.min} AND ${params.max}
    `;
    const next = parseInt(rows[0].max_num, 10) + 1;
    if (next > params.max) {
      throw new Error(`Account range ${params.min}–${params.max} exhausted`);
    }

    return tx.account.create({
      data: {
        tenantId,
        accountNumber: String(next),
        name: params.name,
        type: params.type as any,
        subtype: params.subtype as any,
        normalBalance: params.normalBalance,
        parentId: parent.id,
        sourceEntityId: params.sourceEntityId,
        isSystem: false,
        isActive: true,
      },
    });
  }

  /**
   * Sync the name of the account linked to an entity (expense category rename).
   */
  async syncName(
    tx: Prisma.TransactionClient | PrismaService,
    tenantId: string,
    sourceEntityId: string,
    name: string,
  ) {
    await tx.account.updateMany({
      where: { tenantId, sourceEntityId },
      data: { name },
    });
  }

  // ─── Read-only endpoints (AccountsController) ─────────────────────────────

  /**
   * List all accounts for the tenant with optional type/subtype filters.
   */
  async listAccounts(tenantId: string, filters: { type?: string; subtype?: string }) {
    return this.prisma.account.findMany({
      where: {
        tenantId,
        ...(filters.type    ? { type:    filters.type    as any } : {}),
        ...(filters.subtype ? { subtype: filters.subtype as any } : {}),
      },
      orderBy: [{ accountNumber: 'asc' }],
      select: {
        id: true,
        accountNumber: true,
        name: true,
        type: true,
        subtype: true,
        normalBalance: true,
        parentId: true,
        isSystem: true,
        isActive: true,
      },
    });
  }

  /**
   * Get a paginated ledger statement for a specific account (by accountId).
   * Returns opening balance, line entries with running balance, and closing balance.
   */
  async getAccountLedger(
    tenantId: string,
    accountId: string,
    dateFrom?: string,
    dateTo?: string,
  ) {
    const account = await this.prisma.account.findFirst({ where: { id: accountId, tenantId } });
    if (!account) throw new NotFoundException(`Account ${accountId} not found`);

    const isDebitNormal = account.normalBalance === 'DEBIT';

    // Opening balance: sum of all JEL before dateFrom
    let openingBalance = 0;
    if (dateFrom) {
      const rows = await this.prisma.$queryRaw<Array<{ ob: bigint }>>`
        SELECT COALESCE(
          ${isDebitNormal
            ? Prisma.sql`SUM(jl.debit) - SUM(jl.credit)`
            : Prisma.sql`SUM(jl.credit) - SUM(jl.debit)`}
        , 0)::bigint AS ob
        FROM journal_entry_lines jl
        JOIN journal_entries je ON je.id = jl.journal_entry_id
                               AND je.is_void = false
                               AND je.date < ${dateFrom}::date
        WHERE jl.account_id = ${accountId}::uuid
          AND je.tenant_id = ${tenantId}::uuid
      `;
      openingBalance = Number(rows[0].ob);
    }

    // In-range entries
    const entries = await this.prisma.$queryRaw<
      Array<{
        date: Date;
        entryNumber: string;
        description: string | null;
        debit: bigint;
        credit: bigint;
      }>
    >`
      SELECT
        je.date,
        je.entry_number  AS "entryNumber",
        jl.description,
        jl.debit::bigint,
        jl.credit::bigint
      FROM journal_entry_lines jl
      JOIN journal_entries je ON je.id = jl.journal_entry_id
                             AND je.is_void = false
                             ${dateFrom ? Prisma.sql`AND je.date >= ${dateFrom}::date` : Prisma.sql``}
                             ${dateTo   ? Prisma.sql`AND je.date <= ${dateTo}::date`   : Prisma.sql``}
      WHERE jl.account_id = ${accountId}::uuid
        AND je.tenant_id = ${tenantId}::uuid
      ORDER BY je.date ASC, je.created_at ASC
    `;

    let running = openingBalance;
    const lines = entries.map((e) => {
      const debit  = Number(e.debit);
      const credit = Number(e.credit);
      running += isDebitNormal ? (debit - credit) : (credit - debit);
      return {
        date:           e.date.toISOString().split('T')[0],
        entryNumber:    e.entryNumber,
        description:    e.description ?? null,
        debit,
        credit,
        runningBalance: running,
      };
    });

    return {
      account: {
        id:            account.id,
        accountNumber: account.accountNumber,
        name:          account.name,
        type:          account.type,
        subtype:       account.subtype,
        normalBalance: account.normalBalance,
      },
      openingBalance,
      entries: lines,
      closingBalance: running,
    };
  }
}
