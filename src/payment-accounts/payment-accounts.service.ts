import {
  Injectable,
  UnauthorizedException,
  NotFoundException,
  ConflictException,
  BadRequestException,
} from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { PrismaService } from '../prisma/prisma.service';
import { getContext } from '../common/request-context';
import { paginateResponse } from '../common/utils/paginate';
import { safeMoney } from '../common/utils/money';
import {
  queryPaymentAccountBalanceById,
  queryPaymentAccountBalances,
} from '../common/utils/payment-account-balances';
import { CreatePaymentAccountDto } from './dto/create-payment-account.dto';
import { UpdatePaymentAccountDto } from './dto/update-payment-account.dto';
import { ListPaymentAccountsQueryDto } from './dto/list-payment-accounts-query.dto';
import { UpdateStatusDto } from '../common/dto/update-status.dto';

@Injectable()
export class PaymentAccountsService {
  constructor(
    private prisma: PrismaService,
  ) {}

  async create(dto: CreatePaymentAccountDto) {
    const tenantId = getContext()?.tenantId;
    if (!tenantId) throw new UnauthorizedException();
    const createdBy = getContext()?.userId;

    try {
      const account = await this.prisma.$transaction(async (tx) => {
        const openingBalance = dto.openingBalance ?? 0;
        const created = await tx.paymentAccount.create({
          data: {
            tenantId,
            createdBy,
            name: dto.name,
            type: dto.type,
            legacyOpeningBalance: openingBalance,
          },
        });

        // Opening balances must enter the system through the ledger for both
        // positive and negative starting positions.
        if (openingBalance !== 0) {
          const today = new Date().toISOString().split('T')[0];
          const absoluteOpeningBalance = Math.abs(openingBalance);

          const [cashControl, capitalAccount] = await Promise.all([
            tx.account.findFirst({ where: { tenantId, accountNumber: '1000' } }),
            tx.account.findFirst({ where: { tenantId, accountNumber: '3000' } }),
          ]);
          if (!cashControl)    throw new Error('Cash control account 1000 not found');
          if (!capitalAccount) throw new Error('Opening capital account 3000 not found');

          const seqResult = await tx.$queryRaw<[{ last_value: number }]>`
            INSERT INTO document_sequences (id, tenant_id, transaction_type, last_value)
            VALUES (gen_random_uuid(), ${tenantId}::uuid, 'JOURNAL_ENTRY', 1)
            ON CONFLICT (tenant_id, transaction_type)
            DO UPDATE SET last_value = document_sequences.last_value + 1
            RETURNING last_value
          `;
          const entryNumber = `JE-${new Date().getFullYear()}-${String(seqResult[0].last_value).padStart(4, '0')}`;

          await tx.journalEntry.create({
            data: {
              tenantId,
              entryNumber,
              date: new Date(`${today}T00:00:00.000Z`),
              description: `Opening balance — ${created.name}`,
              sourceType: 'OPENING_BALANCE',
              sourceId: created.id,
              isVoid: false,
              lines: {
                createMany: {
                  data: openingBalance > 0
                    ? [
                      { accountId: cashControl.id,    debit: absoluteOpeningBalance, credit: 0,                      paymentAccountId: created.id },
                      { accountId: capitalAccount.id, debit: 0,                      credit: absoluteOpeningBalance },
                    ]
                    : [
                      { accountId: capitalAccount.id, debit: absoluteOpeningBalance, credit: 0 },
                      { accountId: cashControl.id,    debit: 0,                      credit: absoluteOpeningBalance, paymentAccountId: created.id },
                    ],
                },
              },
            },
          });
        }

        return created;
      });
      return account;
    } catch (err: any) {
      if (err.code === 'P2002') throw new ConflictException('Payment account name already exists');
      throw err;
    }
  }

  async findAll(query: ListPaymentAccountsQueryDto) {
    const tenantId = getContext()?.tenantId;
    if (!tenantId) throw new UnauthorizedException();

    const { page, limit, type, status = 'ACTIVE', sortBy = 'name', sortOrder = 'asc' } = query;
    const skip = (page - 1) * limit;

    const where: Prisma.PaymentAccountWhereInput = { tenantId };

    if (status !== 'ALL') {
      where.status = status;
    }

    if (type) {
      where.type = type;
    }

    if (sortBy === 'balance') {
      return this.findAllSortedByBalance({ tenantId, where, type, status, page, limit, skip, sortOrder });
    }

    const [accounts, total] = await Promise.all([
      this.prisma.paymentAccount.findMany({
        where,
        skip,
        take: limit,
        orderBy: { [sortBy]: sortOrder },
      }),
      this.prisma.paymentAccount.count({ where }),
    ]);

    if (accounts.length === 0) return paginateResponse(accounts, total, page, limit);

    const balanceRows = await queryPaymentAccountBalances(this.prisma, tenantId, {
      accountIds: accounts.map((account) => account.id),
    });

    const balanceMap = new Map(
      balanceRows.map((row) => [
        row.id,
        {
          openingBalance: safeMoney(row.openingBalance),
          currentBalance: safeMoney(row.currentBalance),
        },
      ]),
    );

    const data = accounts.map((a) => {
      const summary = balanceMap.get(a.id);
      return {
        ...a,
        openingBalance: summary?.openingBalance ?? 0,
        _computed: {
          currentBalance: summary?.currentBalance ?? 0,
          lastTransactionDate: null,
        },
      };
    });

    return paginateResponse(data, total, page, limit);
  }

  private async findAllSortedByBalance(params: {
    tenantId: string;
    where: Prisma.PaymentAccountWhereInput;
    type?: 'CASH' | 'BANK' | 'WALLET' | 'CARD';
    status: 'ACTIVE' | 'INACTIVE' | 'ALL';
    page: number;
    limit: number;
    skip: number;
    sortOrder: 'asc' | 'desc';
  }) {
    const { tenantId, where, type, status, page, limit, skip, sortOrder } = params;

    const [total, accounts] = await Promise.all([
      this.prisma.paymentAccount.count({ where }),
      this.prisma.$queryRaw<
        Array<{
          id: string;
          tenantId: string;
          name: string;
          type: string;
          status: string;
          createdBy: string | null;
          createdAt: Date;
          updatedAt: Date;
          currentBalance: bigint;
        }>
      >(Prisma.sql`
        WITH balance_rows AS (
          SELECT
            pa.id,
            COALESCE(SUM(
              CASE WHEN je.id IS NOT NULL THEN jl.debit - jl.credit ELSE 0 END
            ), 0)::bigint AS "currentBalance"
          FROM payment_accounts pa
          LEFT JOIN journal_entry_lines jl ON jl.payment_account_id = pa.id
          LEFT JOIN journal_entries je
            ON je.id = jl.journal_entry_id
           AND je.tenant_id = ${tenantId}::uuid
           AND je.is_void = false
          WHERE pa.tenant_id = ${tenantId}::uuid
          GROUP BY pa.id
        )
        SELECT
          pa.id::text AS id,
          pa.tenant_id::text AS "tenantId",
          pa.name,
          pa.type::text AS type,
          pa.status,
          pa.created_by::text AS "createdBy",
          pa.created_at AS "createdAt",
          pa.updated_at AS "updatedAt",
          br."currentBalance"
        FROM payment_accounts pa
        JOIN balance_rows br ON br.id = pa.id
        WHERE pa.tenant_id = ${tenantId}::uuid
          ${status !== 'ALL' ? Prisma.sql`AND pa.status = ${status}` : Prisma.empty}
          ${type ? Prisma.sql`AND pa.type = ${type}::"PaymentAccountType"` : Prisma.empty}
        ORDER BY br."currentBalance" ${Prisma.raw(sortOrder.toUpperCase())}, pa.name ASC, pa.id ASC
        LIMIT ${limit}
        OFFSET ${skip}
      `),
    ]);

    if (accounts.length === 0) return paginateResponse([], total, page, limit);

    const balanceRows = await queryPaymentAccountBalances(this.prisma, tenantId, {
      accountIds: accounts.map((account) => account.id),
    });
    const openingBalanceMap = new Map(
      balanceRows.map((row) => [row.id, safeMoney(row.openingBalance)]),
    );

    return paginateResponse(
      accounts.map((account) => ({
        id: account.id,
        tenantId: account.tenantId,
        name: account.name,
        type: account.type,
        openingBalance: openingBalanceMap.get(account.id) ?? 0,
        status: account.status,
        createdBy: account.createdBy,
        createdAt: account.createdAt,
        updatedAt: account.updatedAt,
        _computed: {
          currentBalance: safeMoney(account.currentBalance),
          lastTransactionDate: null,
        },
      })),
      total,
      page,
      limit,
    );
  }

  async findOne(id: string) {
    const tenantId = getContext()?.tenantId;
    if (!tenantId) throw new UnauthorizedException();

    const account = await this.prisma.paymentAccount.findFirst({
      where: { id, tenantId },
    });
    if (!account) throw new NotFoundException('Payment account not found');

    const summary = await queryPaymentAccountBalanceById(this.prisma, tenantId, id);

    return {
      ...account,
      openingBalance: safeMoney(summary?.openingBalance ?? 0n),
    };
  }

  async update(id: string, dto: UpdatePaymentAccountDto) {
    const tenantId = getContext()?.tenantId;
    if (!tenantId) throw new UnauthorizedException();

    if (Object.keys(dto).filter((k) => (dto as any)[k] !== undefined).length === 0) {
      throw new BadRequestException('At least one field must be provided for update');
    }

    const existing = await this.prisma.paymentAccount.findFirst({
      where: { id, tenantId },
    });
    if (!existing) throw new NotFoundException('Payment account not found');

    try {
      return await this.prisma.paymentAccount.update({ where: { id, tenantId }, data: dto });
    } catch (err: any) {
      if (err.code === 'P2002') throw new ConflictException('Payment account name already exists');
      throw err;
    }
  }

  async updateStatus(id: string, dto: UpdateStatusDto) {
    const tenantId = getContext()?.tenantId;
    if (!tenantId) throw new UnauthorizedException();

    const existing = await this.prisma.paymentAccount.findFirst({
      where: { id, tenantId },
    });
    if (!existing) throw new NotFoundException('Payment account not found');

    // Block deactivation when cash account has a non-zero balance
    if (dto.status === 'INACTIVE') {
      const summary = await queryPaymentAccountBalanceById(this.prisma, tenantId, id);
      const bal = safeMoney(summary?.currentBalance ?? 0n);
      if (bal !== 0) {
        throw new BadRequestException('Cannot deactivate payment account with non-zero balance');
      }
    }

    const [updated] = await this.prisma.$transaction([
      this.prisma.paymentAccount.update({ where: { id, tenantId }, data: { status: dto.status } }),
      this.prisma.statusChangeLog.create({
        data: {
          tenantId,
          entityType: 'PAYMENT_ACCOUNT',
          entityId: id,
          actorUserId: getContext()?.userId ?? null,
          previousStatus: existing.status,
          newStatus: dto.status,
          reason: dto.reason ?? null,
        },
      }),
    ]);

    return updated;
  }

  async getBalance(id: string) {
    const tenantId = getContext()?.tenantId;
    if (!tenantId) throw new UnauthorizedException();

    const account = await this.prisma.paymentAccount.findFirst({
      where: { id, tenantId },
    });
    if (!account) throw new NotFoundException('Payment account not found');

    const summary = await queryPaymentAccountBalanceById(this.prisma, tenantId, id);
    const openingBalance = safeMoney(summary?.openingBalance ?? 0n);
    const totalIn = safeMoney(summary?.moneyIn ?? 0n);
    const totalOut = safeMoney(summary?.moneyOut ?? 0n);
    const currentBalance = safeMoney(summary?.currentBalance ?? 0n);

    return {
      paymentAccountId: id,
      openingBalance,
      totalIn,
      totalOut,
      currentBalance,
    };
  }

}
