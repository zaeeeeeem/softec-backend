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
import { safeMoney } from '../common/utils/money';
import { paginateResponse } from '../common/utils/paginate';
import { CreateCustomerDto } from './dto/create-customer.dto';
import { UpdateCustomerDto } from './dto/update-customer.dto';
import { ListCustomersQueryDto } from './dto/list-customers-query.dto';
import { UpdateStatusDto } from '../common/dto/update-status.dto';

@Injectable()
export class CustomersService {
  constructor(private prisma: PrismaService) {}

  private customerUniqueConstraintMessage(error: any) {
    const targets = Array.isArray(error?.meta?.target) ? error.meta.target : [];
    if (targets.includes('phone')) {
      return 'Customer phone already exists';
    }
    return 'Customer name already exists';
  }

  async create(dto: CreateCustomerDto) {
    const tenantId = getContext()?.tenantId;
    if (!tenantId) throw new UnauthorizedException();
    const createdBy = getContext()?.userId;

    try {
      return await this.prisma.customer.create({
        data: { tenantId, createdBy, ...dto },
      });
    } catch (e: any) {
      if (e.code === 'P2002') throw new ConflictException(this.customerUniqueConstraintMessage(e));
      throw e;
    }
  }

  async findAll(query: ListCustomersQueryDto) {
    const tenantId = getContext()?.tenantId;
    if (!tenantId) throw new UnauthorizedException();

    const { page, limit, search, status = 'ACTIVE', sortBy = 'name', sortOrder = 'asc' } = query;
    const skip = (page - 1) * limit;

    const where: Prisma.CustomerWhereInput = { tenantId };

    if (status !== 'ALL') {
      where.status = status;
    }

    if (search) {
      where.OR = [
        { name: { contains: search, mode: 'insensitive' } },
        { phone: { contains: search, mode: 'insensitive' } },
      ];
    }

    if (sortBy === 'balance') {
      return this.findAllSortedByBalance({ tenantId, where, search, status, page, limit, skip, sortOrder });
    }

    const [customers, total] = await Promise.all([
      this.prisma.customer.findMany({
        where,
        skip,
        take: limit,
        orderBy: { [sortBy]: sortOrder },
      }),
      this.prisma.customer.count({ where }),
    ]);

    if (customers.length === 0) return paginateResponse(customers, total, page, limit);

    const idsFragment = Prisma.join(customers.map((c) => Prisma.sql`${c.id}::uuid`));
    const balanceRows = await this.prisma.$queryRaw<
      Array<{ entity_id: string; balance: bigint }>
    >`
      SELECT
        jl.customer_id::text AS entity_id,
        COALESCE(SUM(jl.debit) - SUM(jl.credit), 0)::bigint AS balance
      FROM journal_entry_lines jl
      JOIN journal_entries je ON je.id = jl.journal_entry_id AND je.is_void = false
      WHERE je.tenant_id = ${tenantId}::uuid
        AND jl.customer_id IN (${idsFragment})
      GROUP BY jl.customer_id
    `;
    const balanceMap = new Map(
      balanceRows.map((r) => [r.entity_id, safeMoney(r.balance)]),
    );
    const data = customers.map((c) => ({ ...c, currentBalance: balanceMap.get(c.id) ?? 0 }));

    return paginateResponse(data, total, page, limit);
  }

  private async findAllSortedByBalance(params: {
    tenantId: string;
    where: Prisma.CustomerWhereInput;
    search?: string;
    status: 'ACTIVE' | 'INACTIVE' | 'ALL';
    page: number;
    limit: number;
    skip: number;
    sortOrder: 'asc' | 'desc';
  }) {
    const { tenantId, where, search, status, page, limit, skip, sortOrder } = params;

    const [total, customers] = await Promise.all([
      this.prisma.customer.count({ where }),
      this.prisma.$queryRaw<
        Array<{
          id: string;
          tenantId: string;
          name: string;
          phone: string;
          address: string | null;
          notes: string | null;
          status: string;
          createdBy: string | null;
          createdAt: Date;
          updatedAt: Date;
          currentBalance: bigint;
        }>
      >`
        SELECT
          c.id::text AS id,
          c.tenant_id::text AS "tenantId",
          c.name,
          c.phone,
          c.address,
          c.notes,
          c.status,
          c.created_by::text AS "createdBy",
          c.created_at AS "createdAt",
          c.updated_at AS "updatedAt",
          COALESCE(SUM(jl.debit) - SUM(jl.credit), 0)::bigint AS "currentBalance"
        FROM customers c
        LEFT JOIN journal_entry_lines jl ON jl.customer_id = c.id
        LEFT JOIN journal_entries je ON je.id = jl.journal_entry_id AND je.is_void = false
        WHERE c.tenant_id = ${tenantId}::uuid
          ${status !== 'ALL' ? Prisma.sql`AND c.status = ${status}` : Prisma.empty}
          ${search
            ? Prisma.sql`AND (c.name ILIKE ${`%${search}%`} OR c.phone ILIKE ${`%${search}%`})`
            : Prisma.empty}
        GROUP BY
          c.id, c.tenant_id, c.name, c.phone, c.address, c.notes,
          c.status, c.created_by, c.created_at, c.updated_at
        ORDER BY "currentBalance" ${Prisma.raw(sortOrder.toUpperCase())}, c.name ASC, c.id ASC
        LIMIT ${limit}
        OFFSET ${skip}
      `,
    ]);

    if (customers.length === 0) return paginateResponse([], total, page, limit);

    return paginateResponse(
      customers.map((customer) => ({
        ...customer,
        currentBalance: safeMoney(customer.currentBalance),
      })),
      total,
      page,
      limit,
    );
  }

  async findOne(id: string) {
    const tenantId = getContext()?.tenantId;
    if (!tenantId) throw new UnauthorizedException();

    const customer = await this.prisma.customer.findFirst({
      where: { id, tenantId },
    });
    if (!customer) throw new NotFoundException('Customer not found');

    return customer;
  }

  async update(id: string, dto: UpdateCustomerDto) {
    const tenantId = getContext()?.tenantId;
    if (!tenantId) throw new UnauthorizedException();

    if (Object.keys(dto).filter((k) => (dto as any)[k] !== undefined).length === 0) {
      throw new BadRequestException('At least one field must be provided for update');
    }

    const existing = await this.prisma.customer.findFirst({
      where: { id, tenantId },
    });
    if (!existing) throw new NotFoundException('Customer not found');

    try {
      return await this.prisma.customer.update({
        where: { id, tenantId },
        data: dto,
      });
    } catch (e: any) {
      if (e.code === 'P2002') throw new ConflictException(this.customerUniqueConstraintMessage(e));
      throw e;
    }
  }

  async updateStatus(id: string, dto: UpdateStatusDto) {
    const tenantId = getContext()?.tenantId;
    if (!tenantId) throw new UnauthorizedException();

    const existing = await this.prisma.customer.findFirst({
      where: { id, tenantId },
    });
    if (!existing) throw new NotFoundException('Customer not found');

    // Block deactivation when customer has an open AR balance
    if (dto.status === 'INACTIVE') {
      const balanceRows = await this.prisma.$queryRaw<Array<{ balance: bigint }>>`
        SELECT COALESCE(SUM(jl.debit) - SUM(jl.credit), 0)::bigint AS balance
        FROM journal_entry_lines jl
        JOIN journal_entries je ON je.id = jl.journal_entry_id AND je.is_void = false
        WHERE je.tenant_id = ${tenantId}::uuid
          AND jl.customer_id = ${id}::uuid
      `;
      if (safeMoney(balanceRows[0]?.balance) > 0) {
        throw new BadRequestException('Cannot deactivate customer with outstanding receivable balance');
      }
    }

    const [updated] = await this.prisma.$transaction([
      this.prisma.customer.update({ where: { id, tenantId }, data: { status: dto.status } }),
      this.prisma.statusChangeLog.create({
        data: {
          tenantId,
          entityType: 'CUSTOMER',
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

    const customer = await this.prisma.customer.findFirst({
      where: { id, tenantId },
    });
    if (!customer) throw new NotFoundException('Customer not found');

    const result = await this.prisma.$queryRaw<
      Array<{ ar_debit: bigint; ar_payments: bigint; ar_returns: bigint }>
    >`
      SELECT
        COALESCE(SUM(jl.debit), 0)::bigint AS ar_debit,
        COALESCE(SUM(CASE WHEN t.type != 'CUSTOMER_RETURN' THEN jl.credit ELSE 0 END), 0)::bigint AS ar_payments,
        COALESCE(SUM(CASE WHEN t.type = 'CUSTOMER_RETURN'  THEN jl.credit ELSE 0 END), 0)::bigint AS ar_returns
      FROM journal_entry_lines jl
      JOIN journal_entries je ON je.id = jl.journal_entry_id AND je.is_void = false
      LEFT JOIN transactions t ON t.id = je.source_id
      WHERE je.tenant_id = ${tenantId}::uuid
        AND jl.customer_id = ${id}::uuid
    `;

    const totalSales = safeMoney(result[0]?.ar_debit);
    const totalPayments = safeMoney(result[0]?.ar_payments);
    const totalReturns = safeMoney(result[0]?.ar_returns);

    return {
      customerId: id,
      totalSales,
      totalPayments,
      totalReturns,
      currentBalance: totalSales - totalPayments - totalReturns,
    };
  }

  async getOpenDocuments(id: string) {
    const tenantId = getContext()?.tenantId;
    if (!tenantId) throw new UnauthorizedException();

    const customer = await this.prisma.customer.findFirst({
      where: { id, tenantId },
    });
    if (!customer) throw new NotFoundException('Customer not found');

    const rows = await this.prisma.$queryRaw<
      Array<{
        id: string;
        document_number: string;
        transaction_date: Date;
        total_amount: bigint;
        paid_amount: bigint;
        outstanding: bigint;
      }>
    >`
      SELECT
        t.id,
        t.document_number,
        t.transaction_date,
        t.total_amount,
        COALESCE(SUM(CASE WHEN settlement_t.id IS NOT NULL THEN a.amount_applied ELSE 0 END), 0) AS paid_amount,
        t.total_amount - COALESCE(SUM(CASE WHEN settlement_t.id IS NOT NULL THEN a.amount_applied ELSE 0 END), 0) AS outstanding
      FROM transactions t
      LEFT JOIN allocations a
        ON a.applies_to_transaction_id = t.id
       AND a.tenant_id = ${tenantId}::uuid
      LEFT JOIN transactions settlement_t
        ON settlement_t.id = a.payment_transaction_id
       AND settlement_t.status = 'POSTED'
      WHERE t.tenant_id = ${tenantId}::uuid
        AND t.customer_id = ${id}::uuid
        AND t.type = 'SALE'
        AND t.status = 'POSTED'
      GROUP BY t.id, t.document_number, t.transaction_date, t.total_amount
      HAVING t.total_amount - COALESCE(SUM(CASE WHEN settlement_t.id IS NOT NULL THEN a.amount_applied ELSE 0 END), 0) > 0
      ORDER BY t.transaction_date ASC
    `;

    const totalOutstanding = rows.reduce((sum, r) => sum + safeMoney(r.outstanding), 0);

    // Unapplied return credits: total credit on AR lines tagged with this customer from CUSTOMER_RETURN transactions
    const creditRows = await this.prisma.$queryRaw<Array<{ return_credits: bigint; allocated_return_credits: bigint }>>`
      SELECT
        COALESCE(SUM(jl.credit), 0)::bigint AS return_credits,
        COALESCE((
          SELECT SUM(a.amount_applied)::bigint
          FROM allocations a
          JOIN transactions pt ON pt.id = a.payment_transaction_id
          WHERE a.tenant_id = ${tenantId}::uuid
            AND pt.customer_id = ${id}::uuid
            AND pt.type = 'CUSTOMER_RETURN'
            AND pt.status = 'POSTED'
        ), 0)::bigint AS allocated_return_credits
      FROM journal_entry_lines jl
      JOIN journal_entries je ON je.id = jl.journal_entry_id AND je.is_void = false
      JOIN transactions t ON t.id = je.source_id
        AND t.type = 'CUSTOMER_RETURN'
        AND t.status = 'POSTED'
        AND t.customer_id = ${id}::uuid
      WHERE je.tenant_id = ${tenantId}::uuid
        AND jl.customer_id = ${id}::uuid
    `;
    const unappliedCredits = Math.max(
      0,
      safeMoney(creditRows[0]?.return_credits) - safeMoney(creditRows[0]?.allocated_return_credits),
    );

    return {
      customerId: id,
      customerName: customer.name,
      totalOutstanding,
      unappliedCredits,
      netOutstanding: Math.max(0, totalOutstanding - unappliedCredits),
      documents: rows.map((r) => ({
        id: r.id,
        documentNumber: r.document_number,
        transactionDate: r.transaction_date,
        totalAmount: safeMoney(r.total_amount),
        paidAmount: safeMoney(r.paid_amount),
        outstanding: safeMoney(r.outstanding),
      })),
    };
  }
}
