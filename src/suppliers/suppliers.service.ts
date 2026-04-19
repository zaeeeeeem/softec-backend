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
import { CreateSupplierDto } from './dto/create-supplier.dto';
import { UpdateSupplierDto } from './dto/update-supplier.dto';
import { ListSuppliersQueryDto } from './dto/list-suppliers-query.dto';
import { UpdateStatusDto } from '../common/dto/update-status.dto';

@Injectable()
export class SuppliersService {
  constructor(private prisma: PrismaService) {}

  private supplierUniqueConstraintMessage(error: any) {
    const targets = Array.isArray(error?.meta?.target) ? error.meta.target : [];
    if (targets.includes('phone')) {
      return 'Supplier phone already exists';
    }
    return 'Supplier name already exists';
  }

  async create(dto: CreateSupplierDto) {
    const tenantId = getContext()?.tenantId;
    if (!tenantId) throw new UnauthorizedException();
    const createdBy = getContext()?.userId;

    try {
      return await this.prisma.supplier.create({
        data: { tenantId, createdBy, ...dto },
      });
    } catch (e: any) {
      if (e.code === 'P2002') throw new ConflictException(this.supplierUniqueConstraintMessage(e));
      throw e;
    }
  }

  async findAll(query: ListSuppliersQueryDto) {
    const tenantId = getContext()?.tenantId;
    if (!tenantId) throw new UnauthorizedException();

    const { page, limit, search, status = 'ACTIVE', sortBy = 'name', sortOrder = 'asc' } = query;
    const skip = (page - 1) * limit;

    const where: Prisma.SupplierWhereInput = { tenantId };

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

    const [suppliers, total] = await Promise.all([
      this.prisma.supplier.findMany({
        where,
        skip,
        take: limit,
        orderBy: { [sortBy]: sortOrder },
      }),
      this.prisma.supplier.count({ where }),
    ]);

    if (suppliers.length === 0) return paginateResponse(suppliers, total, page, limit);

    const idsFragment = Prisma.join(suppliers.map((s) => Prisma.sql`${s.id}::uuid`));
    const balanceRows = await this.prisma.$queryRaw<
      Array<{ entity_id: string; balance: bigint }>
    >`
      SELECT
        jl.supplier_id::text AS entity_id,
        COALESCE(SUM(jl.credit) - SUM(jl.debit), 0)::bigint AS balance
      FROM journal_entry_lines jl
      JOIN journal_entries je ON je.id = jl.journal_entry_id AND je.is_void = false
      WHERE je.tenant_id = ${tenantId}::uuid
        AND jl.supplier_id IN (${idsFragment})
      GROUP BY jl.supplier_id
    `;
    const balanceMap = new Map(
      balanceRows.map((r) => [r.entity_id, safeMoney(r.balance)]),
    );
    const data = suppliers.map((s) => ({ ...s, currentBalance: balanceMap.get(s.id) ?? 0 }));

    return paginateResponse(data, total, page, limit);
  }

  private async findAllSortedByBalance(params: {
    tenantId: string;
    where: Prisma.SupplierWhereInput;
    search?: string;
    status: 'ACTIVE' | 'INACTIVE' | 'ALL';
    page: number;
    limit: number;
    skip: number;
    sortOrder: 'asc' | 'desc';
  }) {
    const { tenantId, where, search, status, page, limit, skip, sortOrder } = params;

    const [total, suppliers] = await Promise.all([
      this.prisma.supplier.count({ where }),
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
          s.id::text AS id,
          s.tenant_id::text AS "tenantId",
          s.name,
          s.phone,
          s.address,
          s.notes,
          s.status,
          s.created_by::text AS "createdBy",
          s.created_at AS "createdAt",
          s.updated_at AS "updatedAt",
          COALESCE(SUM(jl.credit) - SUM(jl.debit), 0)::bigint AS "currentBalance"
        FROM suppliers s
        LEFT JOIN journal_entry_lines jl ON jl.supplier_id = s.id
        LEFT JOIN journal_entries je ON je.id = jl.journal_entry_id AND je.is_void = false
        WHERE s.tenant_id = ${tenantId}::uuid
          ${status !== 'ALL' ? Prisma.sql`AND s.status = ${status}` : Prisma.empty}
          ${search
            ? Prisma.sql`AND (s.name ILIKE ${`%${search}%`} OR s.phone ILIKE ${`%${search}%`})`
            : Prisma.empty}
        GROUP BY
          s.id, s.tenant_id, s.name, s.phone, s.address, s.notes,
          s.status, s.created_by, s.created_at, s.updated_at
        ORDER BY "currentBalance" ${Prisma.raw(sortOrder.toUpperCase())}, s.name ASC, s.id ASC
        LIMIT ${limit}
        OFFSET ${skip}
      `,
    ]);

    if (suppliers.length === 0) return paginateResponse([], total, page, limit);

    return paginateResponse(
      suppliers.map((supplier) => ({
        ...supplier,
        currentBalance: safeMoney(supplier.currentBalance),
      })),
      total,
      page,
      limit,
    );
  }

  async findOne(id: string) {
    const tenantId = getContext()?.tenantId;
    if (!tenantId) throw new UnauthorizedException();

    const supplier = await this.prisma.supplier.findFirst({
      where: { id, tenantId },
    });
    if (!supplier) throw new NotFoundException('Supplier not found');

    return supplier;
  }

  async update(id: string, dto: UpdateSupplierDto) {
    const tenantId = getContext()?.tenantId;
    if (!tenantId) throw new UnauthorizedException();

    if (Object.keys(dto).filter((k) => (dto as any)[k] !== undefined).length === 0) {
      throw new BadRequestException('At least one field must be provided for update');
    }

    const existing = await this.prisma.supplier.findFirst({
      where: { id, tenantId },
    });
    if (!existing) throw new NotFoundException('Supplier not found');

    try {
      return await this.prisma.supplier.update({
        where: { id, tenantId },
        data: dto,
      });
    } catch (e: any) {
      if (e.code === 'P2002') throw new ConflictException(this.supplierUniqueConstraintMessage(e));
      throw e;
    }
  }

  async updateStatus(id: string, dto: UpdateStatusDto) {
    const tenantId = getContext()?.tenantId;
    if (!tenantId) throw new UnauthorizedException();

    const existing = await this.prisma.supplier.findFirst({
      where: { id, tenantId },
    });
    if (!existing) throw new NotFoundException('Supplier not found');

    // Block deactivation when supplier has an open AP balance
    if (dto.status === 'INACTIVE') {
      const balanceRows = await this.prisma.$queryRaw<Array<{ balance: bigint }>>`
        SELECT COALESCE(SUM(jl.credit) - SUM(jl.debit), 0)::bigint AS balance
        FROM journal_entry_lines jl
        JOIN journal_entries je ON je.id = jl.journal_entry_id AND je.is_void = false
        WHERE je.tenant_id = ${tenantId}::uuid
          AND jl.supplier_id = ${id}::uuid
      `;
      if (safeMoney(balanceRows[0]?.balance) > 0) {
        throw new BadRequestException('Cannot deactivate supplier with outstanding payable balance');
      }
    }

    const [updated] = await this.prisma.$transaction([
      this.prisma.supplier.update({ where: { id, tenantId }, data: { status: dto.status } }),
      this.prisma.statusChangeLog.create({
        data: {
          tenantId,
          entityType: 'SUPPLIER',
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

    const supplier = await this.prisma.supplier.findFirst({
      where: { id, tenantId },
    });
    if (!supplier) throw new NotFoundException('Supplier not found');

    const result = await this.prisma.$queryRaw<
      Array<{ ap_credit: bigint; ap_payments: bigint; ap_returns: bigint }>
    >`
      SELECT
        COALESCE(SUM(jl.credit), 0)::bigint AS ap_credit,
        COALESCE(SUM(CASE WHEN t.type != 'SUPPLIER_RETURN' THEN jl.debit ELSE 0 END), 0)::bigint AS ap_payments,
        COALESCE(SUM(CASE WHEN t.type = 'SUPPLIER_RETURN'  THEN jl.debit ELSE 0 END), 0)::bigint AS ap_returns
      FROM journal_entry_lines jl
      JOIN journal_entries je ON je.id = jl.journal_entry_id AND je.is_void = false
      LEFT JOIN transactions t ON t.id = je.source_id
      WHERE je.tenant_id = ${tenantId}::uuid
        AND jl.supplier_id = ${id}::uuid
    `;

    const totalPurchases = safeMoney(result[0]?.ap_credit);
    const totalPayments = safeMoney(result[0]?.ap_payments);
    const totalReturns = safeMoney(result[0]?.ap_returns);

    return {
      supplierId: id,
      totalPurchases,
      totalPayments,
      totalReturns,
      currentBalance: totalPurchases - totalPayments - totalReturns,
    };
  }

  async getOpenDocuments(id: string) {
    const tenantId = getContext()?.tenantId;
    if (!tenantId) throw new UnauthorizedException();

    const supplier = await this.prisma.supplier.findFirst({
      where: { id, tenantId },
    });
    if (!supplier) throw new NotFoundException('Supplier not found');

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
        AND t.supplier_id = ${id}::uuid
        AND t.type = 'PURCHASE'
        AND t.status = 'POSTED'
      GROUP BY t.id, t.document_number, t.transaction_date, t.total_amount
      HAVING t.total_amount - COALESCE(SUM(CASE WHEN settlement_t.id IS NOT NULL THEN a.amount_applied ELSE 0 END), 0) > 0
      ORDER BY t.transaction_date ASC
    `;

    const totalOutstanding = rows.reduce((sum, r) => sum + safeMoney(r.outstanding), 0);

    // Unapplied return credits: total debit on AP lines tagged with this supplier from SUPPLIER_RETURN transactions
    const creditRows = await this.prisma.$queryRaw<Array<{ return_credits: bigint; allocated_return_credits: bigint }>>`
      SELECT
        COALESCE(SUM(jl.debit), 0)::bigint AS return_credits,
        COALESCE((
          SELECT SUM(a.amount_applied)::bigint
          FROM allocations a
          JOIN transactions pt ON pt.id = a.payment_transaction_id
          WHERE a.tenant_id = ${tenantId}::uuid
            AND pt.supplier_id = ${id}::uuid
            AND pt.type = 'SUPPLIER_RETURN'
            AND pt.status = 'POSTED'
        ), 0)::bigint AS allocated_return_credits
      FROM journal_entry_lines jl
      JOIN journal_entries je ON je.id = jl.journal_entry_id AND je.is_void = false
      JOIN transactions t ON t.id = je.source_id
        AND t.type = 'SUPPLIER_RETURN'
        AND t.status = 'POSTED'
        AND t.supplier_id = ${id}::uuid
      WHERE je.tenant_id = ${tenantId}::uuid
        AND jl.supplier_id = ${id}::uuid
    `;
    const unappliedCredits = Math.max(
      0,
      safeMoney(creditRows[0]?.return_credits) - safeMoney(creditRows[0]?.allocated_return_credits),
    );

    return {
      supplierId: id,
      supplierName: supplier.name,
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
