/**
 * COA-06: CUSTOMER_RETURN STORE_CREDIT — Journal Entry Verification
 *
 * DR INV (per line, qty × avgCost)   | CR COGS (total qty × avgCost)
 * DR SalesReturns 4100 (totalAmount) | CR AR (customer, totalAmount)
 */
import { INestApplication } from '@nestjs/common';
import * as request from 'supertest';
import { v4 as uuid } from 'uuid';
import { AppModule } from '../../../../src/app.module';
import {
  cleanDatabase,
  setupTestDatabase,
  teardownTestDatabase,
  getTestPrismaClient,
} from '../../../helpers/test-database';
import { createTestApp, generateTestJWT, authHeader } from '../../../helpers/test-utils';
import {
  createTenantWithUser,
  createTestSupplier,
  createTestCustomer,
  createTestProduct,
  createAndPostPurchase,
  createAndPostSale,
  createAndPostCustomerReturn,
} from '../../../helpers/test-factories';
import { PrismaClient } from '@prisma/client';

describe('COA-06 — CUSTOMER_RETURN STORE_CREDIT Journal Entry', () => {
  let app: INestApplication;
  let prisma: PrismaClient;
  let token: string;
  let tenantId: string;
  let userId: string;

  beforeAll(async () => {
    await setupTestDatabase();
    app = await createTestApp({ imports: [AppModule] });
    prisma = getTestPrismaClient();
  });

  beforeEach(async () => {
    await cleanDatabase();
    const { tenant, user } = await createTenantWithUser(prisma);
    tenantId = tenant.id;
    userId = user.id;
    token = generateTestJWT({ userId, tenantId, email: user.email, role: user.role });
  });

  afterAll(async () => {
    await teardownTestDatabase();
    await app.close();
  });

  async function getJELines(transactionId: string) {
    const je = await prisma.journalEntry.findFirstOrThrow({
      where: { tenantId, sourceId: transactionId, sourceType: 'TRANSACTION' },
    });
    const lines = await prisma.journalEntryLine.findMany({
      where: { journalEntryId: je.id },
      include: { account: { select: { subtype: true, accountNumber: true } } },
    });
    return { je, lines };
  }

  it('creates a balanced JE with INV+SalesReturns DR and COGS+AR CR', async () => {
    const supplier = await createTestSupplier(prisma, tenantId, userId);
    const customer = await createTestCustomer(prisma, tenantId, userId);
    const product = await createTestProduct(prisma, tenantId, userId);

    // Purchase 10 × 500 = 5000 (avgCost = 500)
    await createAndPostPurchase(app, token, {
      supplierId: supplier.id,
      lines: [{ variantId: product.variants[0].id, quantity: 10, unitCost: 500 }],
    });

    // Sell 6 at 800 each → totalAmount = 4800
    const sale = await createAndPostSale(app, token, {
      customerId: customer.id,
      lines: [{ variantId: product.variants[0].id, quantity: 6, unitPrice: 800 }],
    });

    const sourceLineId = sale.transactionLines[0].id;

    // Return 2 units (STORE_CREDIT) → totalAmount = 2 × 800 = 1600, COGS refund = 2 × 500 = 1000
    const ret = await createAndPostCustomerReturn(app, token, {
      customerId: customer.id,
      lines: [{ sourceTransactionLineId: sourceLineId, quantity: 2 }],
      returnHandling: 'STORE_CREDIT',
    });

    const { je, lines } = await getJELines(ret.id);

    expect(je.isVoid).toBe(false);
    expect(je.sourceType).toBe('TRANSACTION');

    const totalDebit = lines.reduce((s, l) => s + Number(l.debit), 0);
    const totalCredit = lines.reduce((s, l) => s + Number(l.credit), 0);
    expect(totalDebit).toBe(totalCredit);

    // DR INV (1000) + DR SalesReturns (1600) = 2600
    // CR COGS (1000) + CR AR (1600) = 2600
    expect(totalDebit).toBe(2600);
    expect(lines).toHaveLength(4);

    const invLine = lines.find((l) => l.account.subtype === 'INVENTORY' && Number(l.debit) > 0);
    expect(Number(invLine!.debit)).toBe(1000); // qty(2) × avgCost(500)

    const salesReturnLine = lines.find((l) => l.account.accountNumber === '4100');
    expect(Number(salesReturnLine!.debit)).toBe(1600); // totalAmount

    const cogsLine = lines.find((l) => l.account.accountNumber === '5000');
    expect(Number(cogsLine!.credit)).toBe(1000); // COGS refund

    const arLine = lines.find((l) => l.account.subtype === 'ACCOUNTS_RECEIVABLE' && Number(l.credit) > 0);
    expect(Number(arLine!.credit)).toBe(1600); // STORE_CREDIT → CR AR
  });

  it('JE entryNumber matches the return documentNumber', async () => {
    const supplier = await createTestSupplier(prisma, tenantId, userId);
    const customer = await createTestCustomer(prisma, tenantId, userId);
    const product = await createTestProduct(prisma, tenantId, userId);

    await createAndPostPurchase(app, token, {
      supplierId: supplier.id,
      lines: [{ variantId: product.variants[0].id, quantity: 5, unitCost: 200 }],
    });

    const sale = await createAndPostSale(app, token, {
      customerId: customer.id,
      lines: [{ variantId: product.variants[0].id, quantity: 4, unitPrice: 400 }],
    });

    const ret = await createAndPostCustomerReturn(app, token, {
      customerId: customer.id,
      lines: [{ sourceTransactionLineId: sale.transactionLines[0].id, quantity: 1 }],
      returnHandling: 'STORE_CREDIT',
    });

    const je = await prisma.journalEntry.findFirstOrThrow({ where: { sourceId: ret.id, tenantId } });
    expect(je.entryNumber).toBe(ret.documentNumber);
  });
});
