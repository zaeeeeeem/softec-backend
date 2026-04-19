import {
  BadRequestException,
  ConflictException,
  Injectable,
  NotFoundException,
  UnauthorizedException,
  UnprocessableEntityException,
} from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { getContext } from '../common/request-context';
import { paginateResponse } from '../common/utils/paginate';
import { PrismaService } from '../prisma/prisma.service';
import { AccountsService } from '../accounts/accounts.service';
import { CreateExpenseDto } from './dto/create-expense.dto';
import { ListExpensesQueryDto } from './dto/list-expenses-query.dto';
import { PostExpenseDto } from './dto/post-expense.dto';
import { UpdateExpenseDto } from './dto/update-expense.dto';
import { VoidExpenseDto } from './dto/void-expense.dto';

type ExpenseWithRelations = Prisma.ExpenseGetPayload<{
  include: {
    category: { select: { name: true } };
    paymentAccount: { select: { name: true } };
    createdByUser: { select: { fullName: true } };
  };
}>;

@Injectable()
export class ExpensesService {
  constructor(
    private prisma: PrismaService,
    private accounts: AccountsService,
  ) {}

  async create(dto: CreateExpenseDto) {
    const tenantId = requireTenantId();
    const createdBy = getContext()?.userId;
    await this.assertDateNotFuture(dto.date, tenantId);

    await this.assertCategoryActive(dto.expenseCategoryId, tenantId);
    await this.assertPaymentAccountActive(dto.paymentAccountId, tenantId);

    return this.prisma.$transaction(async (tx) => {
      const { documentNumber, series } = await this.generateExpenseDocumentNumber(
        tx,
        tenantId,
        new Date(dto.date).getUTCFullYear(),
      );
      const expense = await tx.expense.create({
        data: {
          tenantId,
          expenseDate: new Date(dto.date),
          amount: dto.amount,
          expenseCategoryId: dto.expenseCategoryId,
          paymentAccountId: dto.paymentAccountId,
          description: dto.description.trim(),
          documentNumber,
          series,
          createdBy,
        },
        select: { id: true },
      });
      return this.loadExpenseWithClient(tx, expense.id, tenantId);
    });
  }

  async findAll(query: ListExpensesQueryDto) {
    const tenantId = requireTenantId();
    const { page, limit, dateFrom, dateTo, expenseCategoryId, status } = query;
    const skip = (page - 1) * limit;

    const where: Prisma.ExpenseWhereInput = { tenantId };
    if (dateFrom || dateTo) {
      where.expenseDate = {};
      if (dateFrom) where.expenseDate.gte = new Date(dateFrom);
      if (dateTo) where.expenseDate.lte = new Date(dateTo);
    }
    if (expenseCategoryId) where.expenseCategoryId = expenseCategoryId;
    if (status !== 'ALL') where.status = status;

    const [items, total] = await Promise.all([
      this.prisma.expense.findMany({
        where,
        skip,
        take: limit,
        orderBy: [{ expenseDate: 'desc' }, { createdAt: 'desc' }],
        include: {
          category: { select: { name: true } },
          paymentAccount: { select: { name: true } },
          createdByUser: { select: { fullName: true } },
        },
      }),
      this.prisma.expense.count({ where }),
    ]);

    return paginateResponse(items.map((item) => this.serializeExpense(item)), total, page, limit);
  }

  async findOne(id: string) {
    const tenantId = requireTenantId();
    return this.loadExpense(id, tenantId);
  }

  async update(id: string, dto: UpdateExpenseDto) {
    const tenantId = requireTenantId();
    const expense = await this.prisma.expense.findFirst({ where: { id, tenantId } });
    if (!expense) throw new NotFoundException('Expense not found');
    if (expense.status !== 'DRAFT') throw new BadRequestException('Only DRAFT expenses can be edited');

    if (dto.date) await this.assertDateNotFuture(dto.date, tenantId);
    if (dto.expenseCategoryId) await this.assertCategoryActive(dto.expenseCategoryId, tenantId);
    if (dto.paymentAccountId) await this.assertPaymentAccountActive(dto.paymentAccountId, tenantId);

    await this.prisma.expense.update({
      where: { id },
      data: {
        expenseDate: dto.date ? new Date(dto.date) : undefined,
        amount: dto.amount,
        expenseCategoryId: dto.expenseCategoryId,
        paymentAccountId: dto.paymentAccountId,
        description: dto.description?.trim(),
      },
    });

    return this.loadExpense(id, tenantId);
  }

  async remove(id: string) {
    const tenantId = requireTenantId();
    const expense = await this.prisma.expense.findFirst({ where: { id, tenantId } });
    if (!expense) throw new NotFoundException('Expense not found');
    if (expense.status !== 'DRAFT') throw new BadRequestException('Only DRAFT expenses can be deleted');

    await this.prisma.expense.delete({ where: { id } });
    return { message: 'Expense deleted' };
  }

  async post(id: string, dto: PostExpenseDto) {
    const tenantId = requireTenantId();
    const userId = getContext()?.userId;
    if (!userId) throw new UnauthorizedException();

    return this.prisma.$transaction(async (tx) => {
      const expense = await tx.expense.findFirst({
        where: { id, tenantId },
        include: { category: true, paymentAccount: true },
      });
      if (!expense) throw new NotFoundException('Expense not found');

      if (expense.status === 'POSTED') {
        if (expense.idempotencyKey === dto.idempotencyKey) {
          return this.loadExpenseWithClient(tx, id, tenantId);
        }
        throw new ConflictException('Expense already posted with a different idempotency key');
      }

      if (expense.status !== 'DRAFT') {
        throw new BadRequestException('Only DRAFT expenses can be posted');
      }

      if (expense.paymentAccount?.status !== 'ACTIVE') {
        throw new UnprocessableEntityException('Payment account not found or inactive');
      }

      if (expense.category.status !== 'ACTIVE') {
        throw new UnprocessableEntityException('Expense category not found or inactive');
      }

      const keyConflict = await tx.expense.findFirst({
        where: {
          tenantId,
          idempotencyKey: dto.idempotencyKey,
          NOT: { id },
        },
      });
      if (keyConflict) {
        throw new ConflictException('Idempotency key already used on a different expense');
      }

      await tx.expense.update({
        where: { id },
        data: {
          status: 'POSTED',
          idempotencyKey: dto.idempotencyKey,
        },
      });

      // DR Expense account (byEntity expenseCategoryId), CR CASH/1000 control account (paymentAccountId tagged)
      const [expenseAccount, cashControl] = await Promise.all([
        this.accounts.byEntity(tx, tenantId, expense.expenseCategoryId),
        this.accounts.byNumber(tx, tenantId, '1000'),
      ]);

      const expenseDateStr = expense.expenseDate instanceof Date
        ? expense.expenseDate.toISOString().split('T')[0]
        : String(expense.expenseDate);

      await tx.journalEntry.create({
        data: {
          tenantId,
          entryNumber: expense.documentNumber!,
          date: new Date(`${expenseDateStr}T00:00:00.000Z`),
          description: `${expense.category.name}${expense.description ? ' — ' + expense.description : ''}`,
          sourceType: 'EXPENSE',
          sourceId: expense.id,
          isVoid: false,
          lines: {
            createMany: {
              data: [
                { accountId: expenseAccount.id, debit: expense.amount, credit: 0 },
                { accountId: cashControl.id,    debit: 0, credit: expense.amount, paymentAccountId: expense.paymentAccountId },
              ],
            },
          },
        },
      });

      return this.loadExpenseWithClient(tx, id, tenantId);
    });
  }

  async void(id: string, dto: VoidExpenseDto) {
    const tenantId = requireTenantId();
    const userId = getContext()?.userId;
    if (!userId) throw new UnauthorizedException();

    return this.prisma.$transaction(async (tx) => {
      const expense = await tx.expense.findFirst({
        where: { id, tenantId },
        include: { paymentAccount: true },
      });
      if (!expense) throw new NotFoundException('Expense not found');
      if (expense.status !== 'POSTED') {
        throw new BadRequestException('Only POSTED expenses can be voided');
      }

      // Mark the original JE as void
      await tx.journalEntry.updateMany({
        where: { tenantId, sourceType: 'EXPENSE', sourceId: id, isVoid: false },
        data: { isVoid: true },
      });

      // Reversal JE: DR CASH/1000 control account (paymentAccountId tagged), CR Expense account
      const [expenseAccount, cashControl] = await Promise.all([
        this.accounts.byEntity(tx, tenantId, expense.expenseCategoryId),
        this.accounts.byNumber(tx, tenantId, '1000'),
      ]);

      const expenseDateStr = expense.expenseDate instanceof Date
        ? expense.expenseDate.toISOString().split('T')[0]
        : String(expense.expenseDate);

      await tx.journalEntry.create({
        data: {
          tenantId,
          entryNumber: `REV-${expense.documentNumber}`,
          date: new Date(`${expenseDateStr}T00:00:00.000Z`),
          description: `Void — ${expense.documentNumber}`,
          sourceType: 'EXPENSE',
          sourceId: expense.id,
          isVoid: false,
          lines: {
            createMany: {
              data: [
                { accountId: cashControl.id,    debit: expense.amount, credit: 0, paymentAccountId: expense.paymentAccountId },
                { accountId: expenseAccount.id, debit: 0, credit: expense.amount },
              ],
            },
          },
        },
      });

      await tx.expense.update({
        where: { id },
        data: {
          status: 'VOIDED',
          voidReason: dto.reason?.trim(),
          voidedAt: new Date(),
          voidedBy: userId,
        },
      });

      return this.loadExpenseWithClient(tx, id, tenantId);
    });
  }

  private async assertCategoryActive(expenseCategoryId: string, tenantId: string) {
    const category = await this.prisma.expenseCategory.findFirst({ where: { id: expenseCategoryId, tenantId } });
    if (!category || category.status !== 'ACTIVE') {
      throw new UnprocessableEntityException('Expense category not found or inactive');
    }
  }

  private async assertPaymentAccountActive(paymentAccountId: string, tenantId: string) {
    const account = await this.prisma.paymentAccount.findFirst({ where: { id: paymentAccountId, tenantId } });
    if (!account || account.status !== 'ACTIVE') {
      throw new UnprocessableEntityException('Payment account not found or inactive');
    }
  }

  private async assertDateNotFuture(dateStr: string, tenantId: string) {
    const expenseDate = dateStr.split('T')[0];
    const tenant = await this.prisma.tenant.findUnique({ where: { id: tenantId }, select: { timezone: true } });
    const tz = tenant?.timezone ?? 'Asia/Karachi';
    const today = new Intl.DateTimeFormat('en-CA', { timeZone: tz }).format(new Date());
    if (expenseDate > today) {
      throw new BadRequestException('date cannot be in the future');
    }
  }

  private async generateExpenseDocumentNumber(
    tx: Prisma.TransactionClient,
    tenantId: string,
    year: number,
  ) {
    const seqResult = await tx.$queryRaw<[{ last_value: number }]>`
      INSERT INTO document_sequences (id, tenant_id, transaction_type, last_value)
      VALUES (gen_random_uuid(), ${tenantId}::uuid, 'EXPENSE', 1)
      ON CONFLICT (tenant_id, transaction_type)
      DO UPDATE SET last_value = document_sequences.last_value + 1
      RETURNING last_value
    `;
    const sequence = Number(seqResult[0].last_value);
    return {
      series: String(year),
      documentNumber: `EXP-${year}-${String(sequence).padStart(4, '0')}`,
    };
  }

  private async loadExpense(id: string, tenantId: string) {
    return this.loadExpenseWithClient(this.prisma, id, tenantId);
  }

  private async loadExpenseWithClient(client: PrismaService | Prisma.TransactionClient, id: string, tenantId: string) {
    const expense = await client.expense.findFirst({
      where: { id, tenantId },
      include: {
        category: { select: { name: true } },
        paymentAccount: { select: { name: true } },
        createdByUser: { select: { fullName: true } },
      },
    });
    if (!expense) throw new NotFoundException('Expense not found');
    return this.serializeExpense(expense);
  }

  private serializeExpense(expense: ExpenseWithRelations) {
    return {
      id: expense.id,
      tenantId: expense.tenantId,
      expenseDate: expense.expenseDate instanceof Date ? expense.expenseDate.toISOString().split('T')[0] : expense.expenseDate,
      amount: expense.amount,
      expenseCategoryId: expense.expenseCategoryId,
      categoryName: expense.category?.name ?? null,
      paymentAccountId: expense.paymentAccountId,
      paymentAccountName: expense.paymentAccount?.name ?? null,
      description: expense.description,
      status: expense.status,
      series: expense.series,
      documentNumber: expense.documentNumber,
      idempotencyKey: expense.idempotencyKey,
      voidReason: expense.voidReason,
      voidedAt: expense.voidedAt,
      voidedBy: expense.voidedBy,
      createdBy: expense.createdBy,
      createdByUser: expense.createdByUser ?? null,
      createdAt: expense.createdAt,
      updatedAt: expense.updatedAt,
    };
  }
}

function requireTenantId() {
  const tenantId = getContext()?.tenantId;
  if (!tenantId) throw new UnauthorizedException();
  return tenantId;
}
