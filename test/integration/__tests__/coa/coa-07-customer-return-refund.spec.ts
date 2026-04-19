/**
 * COA-07: CUSTOMER_RETURN REFUND_NOW — Journal Entry Verification
 *
 * DR INV (per line, qty × avgCost)   | CR COGS (total qty × avgCost)
 * DR SalesReturns 4100 (totalAmount) | CR CASH (paymentAccount, totalAmount)
 *
 * Key difference from STORE_CREDIT: CR goes to CASH not AR.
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
  createTestPaymentAccount,
  createAndPostPurchase,
  createAndPostSale,
  createAndPostCustomerReturn,
} from '../../../helpers/test-factories';
import { PrismaClient } from '@prisma/client';

describe('COA-07 — CUSTOMER_RETURN REFUND_NOW Journal Entry', () => {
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

  it('creates a balanced JE with INV+SalesReturns DR and COGS+CASH CR', async () => {
    const supplier = await createTestSupplier(prisma, tenantId, userId);
    const customer = await createTestCustomer(prisma, tenantId, userId);
    const product = await createTestProduct(prisma, tenantId, userId);
    const account = await createTestPaymentAccount(prisma, tenantId, userId);

    // Purchase 10 × 600 = 6000 (avgCost = 600)
    await createAndPostPurchase(app, token, {
      supplierId: supplier.id,
      lines: [{ variantId: product.variants[0].id, quantity: 10, unitCost: 600 }],
    });

    // Sell 5 at 900 each → totalAmount = 4500
    const sale = await createAndPostSale(app, token, {
      customerId: customer.id,
      lines: [{ variantId: product.variants[0].id, quantity: 5, unitPrice: 900 }],
    });

    const sourceLineId = sale.transactionLines[0].id;

    // Return 2 units REFUND_NOW → totalAmount = 2 × 900 = 1800, COGS refund = 2 × 600 = 1200
    const ret = await createAndPostCustomerReturn(app, token, {
      customerId: customer.id,
      lines: [{ sourceTransactionLineId: sourceLineId, quantity: 2 }],
      returnHandling: 'REFUND_NOW',
      paymentAccountId: account.id,
    });

    const { je, lines } = await getJELines(ret.id);

    expect(je.isVoid).toBe(false);
    expect(je.sourceType).toBe('TRANSACTION');

    const totalDebit = lines.reduce((s, l) => s + Number(l.debit), 0);
    const totalCredit = lines.reduce((s, l) => s + Number(l.credit), 0);
    expect(totalDebit).toBe(totalCredit);

    // DR INV (1200) + DR SalesReturns (1800) = 3000
    // CR COGS (1200) + CR CASH (1800) = 3000
    expect(totalDebit).toBe(3000);
    expect(lines).toHaveLength(4);

    const invLine = lines.find((l) => l.account.subtype === 'INVENTORY' && Number(l.debit) > 0);
    expect(Number(invLine!.debit)).toBe(1200); // 2 × 600

    const salesReturnLine = lines.find((l) => l.account.accountNumber === '4100');
    expect(Number(salesReturnLine!.debit)).toBe(1800); // totalAmount

    const cogsLine = lines.find((l) => l.account.accountNumber === '5000');
    expect(Number(cogsLine!.credit)).toBe(1200);

    // REFUND_NOW: CR CASH, not AR
    const cashLine = lines.find((l) => l.account.subtype === 'CASH' && Number(l.credit) > 0);
    expect(cashLine).toBeDefined();
    expect(Number(cashLine!.credit)).toBe(1800);

    // No AR line
    const arLine = lines.find((l) => l.account.subtype === 'ACCOUNTS_RECEIVABLE');
    expect(arLine).toBeUndefined();
  });

  it('STORE_CREDIT vs REFUND_NOW: different credit account', async () => {
    const supplier = await createTestSupplier(prisma, tenantId, userId);
    const customer = await createTestCustomer(prisma, tenantId, userId);
    const product = await createTestProduct(prisma, tenantId, userId);
    const account = await createTestPaymentAccount(prisma, tenantId, userId);

    await createAndPostPurchase(app, token, {
      supplierId: supplier.id,
      lines: [{ variantId: product.variants[0].id, quantity: 20, unitCost: 500 }],
    });

    const sale = await createAndPostSale(app, token, {
      customerId: customer.id,
      lines: [{ variantId: product.variants[0].id, quantity: 10, unitPrice: 800 }],
    });

    const lineId = sale.transactionLines[0].id;

    // REFUND_NOW return
    const refundReturn = await createAndPostCustomerReturn(app, token, {
      customerId: customer.id,
      lines: [{ sourceTransactionLineId: lineId, quantity: 2 }],
      returnHandling: 'REFUND_NOW',
      paymentAccountId: account.id,
    });

    const jeRefund = await prisma.journalEntry.findFirstOrThrow({ where: { sourceId: refundReturn.id, tenantId } });
    const refundLines = await prisma.journalEntryLine.findMany({
      where: { journalEntryId: jeRefund.id },
      include: { account: { select: { subtype: true } } },
    });

    const hasCashCredit = refundLines.some((l) => l.account.subtype === 'CASH' && Number(l.credit) > 0);
    const hasArCredit = refundLines.some((l) => l.account.subtype === 'ACCOUNTS_RECEIVABLE' && Number(l.credit) > 0);

    expect(hasCashCredit).toBe(true);
    expect(hasArCredit).toBe(false);
  });
});
