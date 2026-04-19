/**
 * COA-01: PURCHASE — Journal Entry Verification
 *
 * Tests that posting a PURCHASE creates a balanced JournalEntry with the correct
 * double-entry lines:
 *   DR INV (per line)   + DR Delivery 6001 (if fee)   | CR AP (totalAmount)
 *   + if paidNow > 0:   DR AP (paidNow)               | CR CASH (paidNow)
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
} from '../../../helpers/test-factories';
import { PrismaClient } from '@prisma/client';

describe('COA-01 — PURCHASE Journal Entry', () => {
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

  async function postPurchase(
    supplierId: string,
    variantId: string,
    qty: number,
    unitCost: number,
    opts: { paidNow?: number; paymentAccountId?: string; deliveryFee?: number } = {},
  ) {
    const draftRes = await request(app.getHttpServer())
      .post('/api/v1/transactions/purchases/draft')
      .set(authHeader(token))
      .send({
        supplierId,
        transactionDate: new Date().toISOString().split('T')[0],
        lines: [{ variantId, quantity: qty, unitCost }],
        deliveryFee: opts.deliveryFee,
      })
      .expect(201);

    const postRes = await request(app.getHttpServer())
      .post(`/api/v1/transactions/${draftRes.body.id}/post`)
      .set(authHeader(token))
      .send({
        idempotencyKey: uuid(),
        paidNow: opts.paidNow,
        paymentAccountId: opts.paymentAccountId,
      })
      .expect(200);

    return postRes.body;
  }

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

  it('creates a balanced JE for a basic purchase (no payment)', async () => {
    const supplier = await createTestSupplier(prisma, tenantId, userId);
    const product = await createTestProduct(prisma, tenantId, userId);

    const txn = await postPurchase(supplier.id, product.variants[0].id, 10, 500);
    const { je, lines } = await getJELines(txn.id);

    expect(je.sourceType).toBe('TRANSACTION');
    expect(je.isVoid).toBe(false);

    const totalDebit = lines.reduce((s, l) => s + Number(l.debit), 0);
    const totalCredit = lines.reduce((s, l) => s + Number(l.credit), 0);
    expect(totalDebit).toBe(totalCredit);
    expect(totalDebit).toBe(5000);

    // DR INV (INVENTORY)
    const invLine = lines.find((l) => l.account.subtype === 'INVENTORY');
    expect(invLine).toBeDefined();
    expect(Number(invLine!.debit)).toBe(5000);
    expect(Number(invLine!.credit)).toBe(0);

    // CR AP (ACCOUNTS_PAYABLE)
    const apLine = lines.find((l) => l.account.subtype === 'ACCOUNTS_PAYABLE' && Number(l.credit) > 0);
    expect(apLine).toBeDefined();
    expect(Number(apLine!.credit)).toBe(5000);
    expect(Number(apLine!.debit)).toBe(0);

    // Exactly 2 lines
    expect(lines).toHaveLength(2);
  });

  it('creates a balanced JE for a purchase with full paidNow', async () => {
    const supplier = await createTestSupplier(prisma, tenantId, userId);
    const product = await createTestProduct(prisma, tenantId, userId);
    const account = await createTestPaymentAccount(prisma, tenantId, userId);

    // 5 units × 1000 = 5000 total; paidNow = 5000
    const txn = await postPurchase(supplier.id, product.variants[0].id, 5, 1000, {
      paidNow: 5000,
      paymentAccountId: account.id,
    });
    const { lines } = await getJELines(txn.id);

    const totalDebit = lines.reduce((s, l) => s + Number(l.debit), 0);
    const totalCredit = lines.reduce((s, l) => s + Number(l.credit), 0);
    expect(totalDebit).toBe(totalCredit);

    // Lines: DR INV, CR AP, DR AP (paidNow), CR CASH
    // Total debit = INV 5000 + AP-paidNow 5000 = 10000
    // Total credit = AP 5000 + CASH 5000 = 10000
    expect(totalDebit).toBe(10000);
    expect(lines).toHaveLength(4);

    const invLine = lines.find((l) => l.account.subtype === 'INVENTORY');
    expect(Number(invLine!.debit)).toBe(5000);

    const apCredit = lines.find((l) => l.account.subtype === 'ACCOUNTS_PAYABLE' && Number(l.credit) > 0);
    expect(Number(apCredit!.credit)).toBe(5000);

    const apDebit = lines.find((l) => l.account.subtype === 'ACCOUNTS_PAYABLE' && Number(l.debit) > 0);
    expect(Number(apDebit!.debit)).toBe(5000);

    const cashLine = lines.find((l) => l.account.subtype === 'CASH' && Number(l.credit) > 0);
    expect(Number(cashLine!.credit)).toBe(5000);
  });

  it('creates a balanced JE for a purchase with partial paidNow', async () => {
    const supplier = await createTestSupplier(prisma, tenantId, userId);
    const product = await createTestProduct(prisma, tenantId, userId);
    const account = await createTestPaymentAccount(prisma, tenantId, userId);

    // 4 × 1000 = 4000 total; paidNow = 1500
    const txn = await postPurchase(supplier.id, product.variants[0].id, 4, 1000, {
      paidNow: 1500,
      paymentAccountId: account.id,
    });
    const { lines } = await getJELines(txn.id);

    const totalDebit = lines.reduce((s, l) => s + Number(l.debit), 0);
    const totalCredit = lines.reduce((s, l) => s + Number(l.credit), 0);
    expect(totalDebit).toBe(totalCredit);

    // DR INV 4000 + DR AP 1500 = 5500
    // CR AP 4000 + CR CASH 1500 = 5500
    expect(totalDebit).toBe(5500);
  });

  it('creates a balanced JE for a purchase with delivery fee', async () => {
    const supplier = await createTestSupplier(prisma, tenantId, userId);
    const product = await createTestProduct(prisma, tenantId, userId);

    // 2 × 1000 = 2000 lines + 300 delivery => AP = 2300
    const txn = await postPurchase(supplier.id, product.variants[0].id, 2, 1000, {
      deliveryFee: 300,
    });
    const { lines } = await getJELines(txn.id);

    const totalDebit = lines.reduce((s, l) => s + Number(l.debit), 0);
    const totalCredit = lines.reduce((s, l) => s + Number(l.credit), 0);
    expect(totalDebit).toBe(totalCredit);

    // DR INV 2000 + DR Delivery(6001) 300 = 2300; CR AP 2300
    expect(totalDebit).toBe(2300);
    expect(lines).toHaveLength(3);

    const deliveryLine = lines.find((l) => l.account.accountNumber === '6001');
    expect(deliveryLine).toBeDefined();
    expect(Number(deliveryLine!.debit)).toBe(300);

    const apLine = lines.find((l) => l.account.subtype === 'ACCOUNTS_PAYABLE' && Number(l.credit) > 0);
    expect(Number(apLine!.credit)).toBe(2300);
  });

  it('JE entryNumber matches the transaction documentNumber', async () => {
    const supplier = await createTestSupplier(prisma, tenantId, userId);
    const product = await createTestProduct(prisma, tenantId, userId);

    const txn = await postPurchase(supplier.id, product.variants[0].id, 1, 100);
    const je = await prisma.journalEntry.findFirstOrThrow({
      where: { sourceId: txn.id, tenantId },
    });

    expect(je.entryNumber).toBe(txn.documentNumber);
  });
});
