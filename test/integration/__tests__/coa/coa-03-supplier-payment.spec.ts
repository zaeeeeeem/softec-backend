/**
 * COA-03: SUPPLIER_PAYMENT — Journal Entry Verification
 *
 * DR AP (supplier)    | CR CASH (paymentAccount)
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
  createTestProduct,
  createTestPaymentAccount,
  createAndPostPurchase,
  createAndPostSupplierPayment,
} from '../../../helpers/test-factories';
import { PrismaClient } from '@prisma/client';

describe('COA-03 — SUPPLIER_PAYMENT Journal Entry', () => {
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
      include: { account: { select: { subtype: true } } },
    });
    return { je, lines };
  }

  it('creates a balanced JE — DR AP, CR CASH', async () => {
    const supplier = await createTestSupplier(prisma, tenantId, userId);
    const product = await createTestProduct(prisma, tenantId, userId);
    const account = await createTestPaymentAccount(prisma, tenantId, userId);

    // Create an outstanding AP balance via purchase
    await createAndPostPurchase(app, token, {
      supplierId: supplier.id,
      lines: [{ variantId: product.variants[0].id, quantity: 5, unitCost: 1000 }],
    });

    const payment = await createAndPostSupplierPayment(app, token, {
      supplierId: supplier.id,
      amount: 3000,
      paymentAccountId: account.id,
    });

    const { je, lines } = await getJELines(payment.id);

    expect(je.sourceType).toBe('TRANSACTION');
    expect(je.isVoid).toBe(false);
    expect(lines).toHaveLength(2);

    const totalDebit = lines.reduce((s, l) => s + Number(l.debit), 0);
    const totalCredit = lines.reduce((s, l) => s + Number(l.credit), 0);
    expect(totalDebit).toBe(totalCredit);
    expect(totalDebit).toBe(3000);

    const apLine = lines.find((l) => l.account.subtype === 'ACCOUNTS_PAYABLE');
    expect(apLine).toBeDefined();
    expect(Number(apLine!.debit)).toBe(3000);
    expect(Number(apLine!.credit)).toBe(0);

    const cashLine = lines.find((l) => l.account.subtype === 'CASH');
    expect(cashLine).toBeDefined();
    expect(Number(cashLine!.credit)).toBe(3000);
    expect(Number(cashLine!.debit)).toBe(0);
  });

  it('JE entryNumber matches the transaction documentNumber', async () => {
    const supplier = await createTestSupplier(prisma, tenantId, userId);
    const product = await createTestProduct(prisma, tenantId, userId);
    const account = await createTestPaymentAccount(prisma, tenantId, userId);

    await createAndPostPurchase(app, token, {
      supplierId: supplier.id,
      lines: [{ variantId: product.variants[0].id, quantity: 2, unitCost: 500 }],
    });

    const payment = await createAndPostSupplierPayment(app, token, {
      supplierId: supplier.id,
      amount: 1000,
      paymentAccountId: account.id,
    });

    const je = await prisma.journalEntry.findFirstOrThrow({ where: { sourceId: payment.id, tenantId } });
    expect(je.entryNumber).toBe(payment.documentNumber);
  });

  it('creates separate JEs for two payments to the same supplier', async () => {
    const supplier = await createTestSupplier(prisma, tenantId, userId);
    const product = await createTestProduct(prisma, tenantId, userId);
    const account = await createTestPaymentAccount(prisma, tenantId, userId);

    await createAndPostPurchase(app, token, {
      supplierId: supplier.id,
      lines: [{ variantId: product.variants[0].id, quantity: 10, unitCost: 1000 }],
    });

    const p1 = await createAndPostSupplierPayment(app, token, {
      supplierId: supplier.id, amount: 2000, paymentAccountId: account.id,
    });
    const p2 = await createAndPostSupplierPayment(app, token, {
      supplierId: supplier.id, amount: 3000, paymentAccountId: account.id,
    });

    const [je1, je2] = await Promise.all([
      prisma.journalEntry.findFirst({ where: { sourceId: p1.id, tenantId } }),
      prisma.journalEntry.findFirst({ where: { sourceId: p2.id, tenantId } }),
    ]);

    expect(je1).not.toBeNull();
    expect(je2).not.toBeNull();
    expect(je1!.id).not.toBe(je2!.id);
  });
});
