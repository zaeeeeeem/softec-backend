import {
  BadRequestException,
  ConflictException,
  Injectable,
  NotFoundException,
  UnauthorizedException,
} from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { AccountsService } from '../accounts/accounts.service';
import { getContext } from '../common/request-context';
import { paginateResponse } from '../common/utils/paginate';
import { PrismaService } from '../prisma/prisma.service';
import { CreateExpenseCategoryDto } from './dto/create-expense-category.dto';
import { ListExpenseCategoriesQueryDto } from './dto/list-expense-categories-query.dto';
import { UpdateExpenseCategoryDto } from './dto/update-expense-category.dto';

@Injectable()
export class ExpenseCategoriesService {
  constructor(
    private prisma: PrismaService,
    private accounts: AccountsService,
  ) {}

  async create(dto: CreateExpenseCategoryDto) {
    const tenantId = getTenantId();
    const createdBy = getContext()?.userId;

    return this.prisma.$transaction(async (tx) => {
      let category: { id: string; name: string };
      try {
        category = await tx.expenseCategory.create({
          data: {
            tenantId,
            createdBy,
            name: dto.name.trim(),
            description: dto.description?.trim(),
          },
          select: { id: true, name: true },
        });
      } catch (err: any) {
        if (err.code === 'P2002') {
          throw new ConflictException('Expense category name already exists');
        }
        throw err;
      }

      // Create the linked expense sub-account (6100–6999 for user-defined categories)
      await this.accounts.createSubAccount(tx, tenantId, {
        parentNumber: '6000',
        min: 6011,
        max: 6999,
        type: 'EXPENSE',
        subtype: 'OPERATING_EXPENSE',
        normalBalance: 'DEBIT',
        name: category.name,
        sourceEntityId: category.id,
        userId: createdBy,
      });

      return tx.expenseCategory.findFirst({ where: { id: category.id } });
    });
  }

  async findAll(query: ListExpenseCategoriesQueryDto) {
    const tenantId = getTenantId();
    const { page, limit, search, status } = query;
    const skip = (page - 1) * limit;

    const where: Prisma.ExpenseCategoryWhereInput = { tenantId };

    if (status !== 'ALL') where.status = status;
    if (search) where.name = { contains: search, mode: 'insensitive' };

    const [data, total] = await Promise.all([
      this.prisma.expenseCategory.findMany({
        where,
        skip,
        take: limit,
        orderBy: [{ isSystem: 'desc' }, { name: 'asc' }],
      }),
      this.prisma.expenseCategory.count({ where }),
    ]);

    return paginateResponse(data, total, page, limit);
  }

  async findOne(id: string) {
    const tenantId = getTenantId();
    const category = await this.prisma.expenseCategory.findFirst({ where: { id, tenantId } });
    if (!category) throw new NotFoundException('Expense category not found');
    return category;
  }

  async update(id: string, dto: UpdateExpenseCategoryDto) {
    const tenantId = getTenantId();
    const fields = Object.keys(dto).filter((key) => (dto as Record<string, unknown>)[key] !== undefined);
    if (fields.length === 0) {
      throw new BadRequestException('At least one field must be provided for update');
    }

    const existing = await this.findOne(id);
    if (existing.tenantId !== tenantId) throw new NotFoundException('Expense category not found');
    if (existing.isSystem) {
      throw new BadRequestException('System expense categories cannot be modified');
    }

    return this.prisma.$transaction(async (tx) => {
      let updated: { id: string; name: string };
      try {
        updated = await tx.expenseCategory.update({
          where: { id },
          data: {
            name: dto.name?.trim(),
            description: dto.description?.trim(),
          },
          select: { id: true, name: true },
        });
      } catch (err: any) {
        if (err.code === 'P2002') {
          throw new ConflictException('Expense category name already exists');
        }
        throw err;
      }

      // Keep the linked account name in sync when the category name changes
      if (dto.name) {
        await this.accounts.syncName(tx, tenantId, id, updated.name);
      }

      return tx.expenseCategory.findFirst({ where: { id } });
    });
  }

  async remove(id: string) {
    const tenantId = getTenantId();
    const existing = await this.findOne(id);
    if (existing.tenantId !== tenantId) throw new NotFoundException('Expense category not found');
    if (existing.isSystem) {
      throw new BadRequestException('System expense categories cannot be deleted');
    }

    const postedUsage = await this.prisma.expense.count({
      where: { tenantId, expenseCategoryId: id, status: 'POSTED' },
    });
    if (postedUsage > 0) {
      throw new BadRequestException('Cannot delete a category used by posted expenses');
    }

    return this.prisma.expenseCategory.update({
      where: { id },
      data: { status: 'INACTIVE' },
    });
  }
}

function getTenantId() {
  const tenantId = getContext()?.tenantId;
  if (!tenantId) throw new UnauthorizedException();
  return tenantId;
}
