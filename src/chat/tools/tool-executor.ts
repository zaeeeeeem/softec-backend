import { Injectable, Logger } from '@nestjs/common';
import { PrismaService } from '../../prisma/prisma.service';
import { ReportsService } from '../../reports/reports.service';
import { DashboardService } from '../../dashboard/dashboard.service';
import { SearchService } from '../../search/search.service';
import { TransactionsService } from '../../transactions/transactions.service';
import { getContext } from '../../common/request-context';
import { TOOL_ROLES } from './tool-registry';
import { resolveDateRange, resolveAsOfDate } from './date-resolver';

const MAX_ROWS = 30;

type ToolResult = Record<string, unknown> | unknown[];

function capArray<T>(arr: T[]): { data: T[]; truncated: boolean } {
  if (arr.length <= MAX_ROWS) return { data: arr, truncated: false };
  return { data: arr.slice(0, MAX_ROWS), truncated: true };
}

@Injectable()
export class ToolExecutor {
  private readonly logger = new Logger(ToolExecutor.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly reports: ReportsService,
    private readonly dashboard: DashboardService,
    private readonly search: SearchService,
    private readonly transactions: TransactionsService,
  ) {}

  async execute(toolName: string, args: Record<string, unknown>): Promise<ToolResult> {
    const ctx = getContext();
    const tenantId = ctx?.tenantId;
    const userRole = ctx?.userRole;

    if (!tenantId) return { error: 'not_authenticated' };

    const allowedRoles = TOOL_ROLES[toolName] ?? [];
    if (!allowedRoles.includes(userRole ?? '')) {
      return { error: 'not_authorized', message: `Your role cannot access ${toolName}.` };
    }

    const tenant = await this.prisma.tenant.findUnique({
      where: { id: tenantId },
      select: { timezone: true },
    });
    const tz = tenant?.timezone ?? 'Asia/Karachi';

    try {
      return await this.dispatch(toolName, args, tenantId, tz);
    } catch (err) {
      this.logger.warn(`Tool ${toolName} error: ${(err as Error).message}`);
      return { error: 'tool_failed', tool: toolName, message: (err as Error).message };
    }
  }

  private async dispatch(
    toolName: string,
    args: Record<string, unknown>,
    tenantId: string,
    tz: string,
  ): Promise<ToolResult> {
    switch (toolName) {
      case 'search_anything': {
        const results = await this.search.search(String(args['query'] ?? ''), undefined, 20);
        return capArray(results as unknown as unknown[]);
      }

      case 'get_product_stock': {
        const nameOrSku = String(args['name_or_sku'] ?? '');
        const product = await this.prisma.product.findFirst({
          where: {
            tenantId,
            OR: [
              { name: { contains: nameOrSku, mode: 'insensitive' } },
              { sku: { contains: nameOrSku, mode: 'insensitive' } },
            ],
          },
          select: { id: true, name: true },
        });
        if (!product) return { error: 'not_found', message: `No product matching "${nameOrSku}"` };
        return this.reports.getProductStock(product.id, {}) as Promise<ToolResult>;
      }

      case 'get_low_stock': {
        const threshold = Number(args['threshold'] ?? 10);
        const valuation = (await this.reports.getInventoryValuation({})) as {
          variants: Array<{ quantity: number } & Record<string, unknown>>;
        };
        const low = valuation.variants.filter((v) => v.quantity <= threshold);
        return { threshold, ...capArray(low) };
      }

      case 'get_dashboard_summary': {
        const asOfDate = resolveAsOfDate(String(args['period'] ?? 'today'), tz);
        return this.dashboard.getSummary({ asOfDate }) as Promise<ToolResult>;
      }

      case 'get_top_customers': {
        const limit = Math.min(Number(args['limit'] ?? 5), MAX_ROWS);
        const result = (await this.reports.getPendingReceivables({})) as { customers: unknown[] };
        return { customers: result.customers.slice(0, limit) };
      }

      case 'get_top_suppliers': {
        const limit = Math.min(Number(args['limit'] ?? 5), MAX_ROWS);
        const result = (await this.reports.getPendingPayables({})) as { suppliers: unknown[] };
        return { suppliers: result.suppliers.slice(0, limit) };
      }

      case 'get_pending_receivables': {
        const asOfDate = resolveAsOfDate(String(args['period'] ?? 'today'), tz);
        return this.reports.getPendingReceivables({ asOfDate }) as Promise<ToolResult>;
      }

      case 'get_pending_payables': {
        const asOfDate = resolveAsOfDate(String(args['period'] ?? 'today'), tz);
        return this.reports.getPendingPayables({ asOfDate }) as Promise<ToolResult>;
      }

      case 'get_cash_position': {
        return this.reports.getCashPosition({}) as Promise<ToolResult>;
      }

      case 'get_sales_summary': {
        const { dateFrom, dateTo } = resolveDateRange(String(args['period'] ?? 'this_month'), tz);
        const pl = (await this.reports.getProfitLoss({ dateFrom, dateTo })) as {
          period: unknown;
          revenue: unknown;
          costOfGoodsSold: unknown;
          grossProfit: unknown;
        };
        return { period: pl.period, revenue: pl.revenue, costOfGoodsSold: pl.costOfGoodsSold, grossProfit: pl.grossProfit };
      }

      case 'get_profit_and_loss': {
        const { dateFrom, dateTo } = resolveDateRange(String(args['period'] ?? 'this_month'), tz);
        return this.reports.getProfitLoss({ dateFrom, dateTo }) as Promise<ToolResult>;
      }

      case 'get_customer_balance': {
        const name = String(args['name'] ?? '');
        const customer = await this.prisma.customer.findFirst({
          where: { tenantId, name: { contains: name, mode: 'insensitive' } },
          select: { id: true, name: true },
        });
        if (!customer) return { error: 'not_found', message: `No customer matching "${name}"` };
        return this.reports.getCustomerBalance(customer.id, {}) as Promise<ToolResult>;
      }

      case 'get_supplier_balance': {
        const name = String(args['name'] ?? '');
        const supplier = await this.prisma.supplier.findFirst({
          where: { tenantId, name: { contains: name, mode: 'insensitive' } },
          select: { id: true, name: true },
        });
        if (!supplier) return { error: 'not_found', message: `No supplier matching "${name}"` };
        return this.reports.getSupplierBalance(supplier.id, {}) as Promise<ToolResult>;
      }

      case 'get_recent_transactions': {
        const limit = Math.min(Number(args['limit'] ?? 10), MAX_ROWS);
        const type = args['type'] as string | undefined;
        return this.transactions.findAll({
          page: 1,
          limit,
          status: 'POSTED' as any,
          ...(type && { type: type as any }),
        } as any) as Promise<ToolResult>;
      }

      default:
        return { error: 'unknown_tool', tool: toolName };
    }
  }
}
