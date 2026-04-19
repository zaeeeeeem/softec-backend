import { Injectable, UnauthorizedException } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { PrismaService } from '../prisma/prisma.service';
import { getContext } from '../common/request-context';
import { safeMoney } from '../common/utils/money';
import { queryPaymentAccountBalances } from '../common/utils/payment-account-balances';
import { SearchResultItemDto } from './dto/search-response.dto';

const VALID_TYPES = ['customers', 'suppliers', 'products', 'accounts'] as const;
type SearchType = (typeof VALID_TYPES)[number];

@Injectable()
export class SearchService {
  constructor(private prisma: PrismaService) {}

  async search(q: string, types: string | undefined, limit: number) {
    const tenantId = getContext()?.tenantId;
    if (!tenantId) throw new UnauthorizedException();

    const requested: SearchType[] = types
      ? types
          .split(',')
          .map((t) => t.trim())
          .filter((t): t is SearchType => VALID_TYPES.includes(t as SearchType))
      : [...VALID_TYPES];

    const [customers, suppliers, products, accounts] = await Promise.all([
      requested.includes('customers') ? this.searchCustomers(q, limit, tenantId) : Promise.resolve([]),
      requested.includes('suppliers') ? this.searchSuppliers(q, limit, tenantId) : Promise.resolve([]),
      requested.includes('products') ? this.searchProducts(q, limit, tenantId) : Promise.resolve([]),
      requested.includes('accounts') ? this.searchAccounts(q, limit, tenantId) : Promise.resolve([]),
    ]);

    return { results: [...customers, ...suppliers, ...products, ...accounts] };
  }

  private async searchCustomers(q: string, limit: number, tenantId: string): Promise<SearchResultItemDto[]> {
    const customers = await this.prisma.customer.findMany({
      where: {
        tenantId,
        OR: [
          { name: { contains: q, mode: 'insensitive' } },
          { phone: { contains: q, mode: 'insensitive' } },
        ],
      },
      take: limit,
      orderBy: { name: 'asc' },
    });

    if (customers.length === 0) return [];

    const idsFragment = Prisma.join(customers.map((c) => Prisma.sql`${c.id}::uuid`));
    const balanceRows = await this.prisma.$queryRaw<Array<{ entity_id: string; balance: bigint }>>`
      SELECT
        jl.customer_id::text AS entity_id,
        COALESCE(SUM(jl.debit) - SUM(jl.credit), 0)::bigint AS balance
      FROM journal_entry_lines jl
      JOIN journal_entries je ON je.id = jl.journal_entry_id AND je.is_void = false
      WHERE je.tenant_id = ${tenantId}::uuid
        AND jl.customer_id IN (${idsFragment})
      GROUP BY jl.customer_id
    `;
    const balanceMap = new Map(balanceRows.map((r) => [r.entity_id, safeMoney(r.balance)]));

    return customers.map((c) => {
      const balance = balanceMap.get(c.id) ?? 0;
      return {
        type: 'customer',
        id: c.id,
        title: c.name,
        subtitle: `PKR ${balance.toLocaleString('en-US')}`,
        status: c.status,
        meta: { balance, phone: c.phone },
      };
    });
  }

  private async searchSuppliers(q: string, limit: number, tenantId: string): Promise<SearchResultItemDto[]> {
    const suppliers = await this.prisma.supplier.findMany({
      where: {
        tenantId,
        OR: [
          { name: { contains: q, mode: 'insensitive' } },
          { phone: { contains: q, mode: 'insensitive' } },
        ],
      },
      take: limit,
      orderBy: { name: 'asc' },
    });

    if (suppliers.length === 0) return [];

    const idsFragment = Prisma.join(suppliers.map((s) => Prisma.sql`${s.id}::uuid`));
    const balanceRows = await this.prisma.$queryRaw<Array<{ entity_id: string; balance: bigint }>>`
      SELECT
        jl.supplier_id::text AS entity_id,
        COALESCE(SUM(jl.credit) - SUM(jl.debit), 0)::bigint AS balance
      FROM journal_entry_lines jl
      JOIN journal_entries je ON je.id = jl.journal_entry_id AND je.is_void = false
      WHERE je.tenant_id = ${tenantId}::uuid
        AND jl.supplier_id IN (${idsFragment})
      GROUP BY jl.supplier_id
    `;
    const balanceMap = new Map(balanceRows.map((r) => [r.entity_id, safeMoney(r.balance)]));

    return suppliers.map((s) => {
      const balance = balanceMap.get(s.id) ?? 0;
      return {
        type: 'supplier',
        id: s.id,
        title: s.name,
        subtitle: `PKR ${balance.toLocaleString('en-US')}`,
        status: s.status,
        meta: { balance, phone: s.phone },
      };
    });
  }

  private async searchProducts(q: string, limit: number, tenantId: string): Promise<SearchResultItemDto[]> {
    const products = await this.prisma.product.findMany({
      where: {
        tenantId,
        OR: [
          { name: { contains: q, mode: 'insensitive' } },
          { sku: { contains: q, mode: 'insensitive' } },
        ],
      },
      take: limit,
      include: { variants: { select: { id: true } } },
      orderBy: { name: 'asc' },
    });

    if (products.length === 0) return [];

    // Build variant→product map from already-fetched data (avoid extra DB round-trip)
    const variantToProductId = new Map<string, string>();
    for (const p of products) {
      for (const v of p.variants) {
        variantToProductId.set(v.id, p.id);
      }
    }

    const stockByProductId = new Map<string, number>();

    const allVariantIds = products.flatMap((p) => p.variants.map((v) => v.id));
    if (allVariantIds.length > 0) {
      const idsFragment = Prisma.join(allVariantIds.map((id) => Prisma.sql`${id}::uuid`));
      const stockRows = await this.prisma.$queryRaw<Array<{ variant_id: string; stock: bigint }>>`
        SELECT
          tl.variant_id::text AS variant_id,
          COALESCE(
            SUM(CASE WHEN t.type IN ('PURCHASE', 'CUSTOMER_RETURN') THEN tl.quantity ELSE 0 END)
            - SUM(CASE WHEN t.type IN ('SALE', 'SUPPLIER_RETURN') THEN tl.quantity ELSE 0 END),
          0)::bigint AS stock
        FROM transaction_lines tl
        JOIN transactions t ON t.id = tl.transaction_id AND t.status = 'POSTED'
        WHERE tl.tenant_id = ${tenantId}::uuid
          AND tl.variant_id IN (${idsFragment})
        GROUP BY tl.variant_id
      `;
      for (const row of stockRows) {
        const productId = variantToProductId.get(row.variant_id);
        if (!productId) continue;
        stockByProductId.set(productId, (stockByProductId.get(productId) ?? 0) + safeMoney(row.stock));
      }
    }

    return products.map((p) => {
      const stock = stockByProductId.get(p.id) ?? 0;
      const skuPart = p.sku ? `SKU: ${p.sku} · ` : '';
      return {
        type: 'product',
        id: p.id,
        title: p.name,
        subtitle: `${skuPart}Stock: ${stock}`,
        status: p.status,
        meta: { sku: p.sku ?? null, stock },
      };
    });
  }

  private async searchAccounts(q: string, limit: number, tenantId: string): Promise<SearchResultItemDto[]> {
    const accounts = await this.prisma.paymentAccount.findMany({
      where: {
        tenantId,
        name: { contains: q, mode: 'insensitive' },
      },
      take: limit,
      orderBy: { name: 'asc' },
    });

    if (accounts.length === 0) return [];

    const balanceRows = await queryPaymentAccountBalances(this.prisma, tenantId, {
      accountIds: accounts.map((a) => a.id),
    });
    const balanceMap = new Map(balanceRows.map((r) => [r.id, safeMoney(r.currentBalance)]));

    return accounts.map((a) => {
      const balance = balanceMap.get(a.id) ?? 0;
      return {
        type: 'account',
        id: a.id,
        title: a.name,
        subtitle: `PKR ${balance.toLocaleString('en-US')}`,
        status: a.status,
        meta: { balance, accountType: a.type },
      };
    });
  }
}
