/**
 * COA-02: SALE — Journal Entry Verification
 *
 * DR AR (totalAmount)      | CR INV per line (qty × avgCost)
 * DR COGS (total)          | CR Revenue 4000 (totalAmount)
 * + if receivedNow > 0:
 *   DR CASH (receivedNow)  | CR AR (receivedNow)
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
} from '../../../helpers/test-factories';
import { PrismaClient } from '@prisma/client';

describe('COA-02 — SALE Journal Entry', () => {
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

  async function postSale(
    customerId: string,
    variantId: string,
    qty: number,
    unitPrice: number,
    opts: { receivedNow?: number; paymentAccountId?: string } = {},
  ) {
    const draftRes = await request(app.getHttpServer())
      .post('/api/v1/transactions/sales/draft')
      .set(authHeader(token))
      .send({
        customerId,
        transactionDate: new Date().toISOString().split('T')[0],
        lines: [{ variantId, quantity: qty, unitPrice }],
      })
      .expect(201);

    const postRes = await request(app.getHttpServer())
      .post(`/api/v1/transactions/${draftRes.body.id}/post`)
      .set(authHeader(token))
      .send({
        idempotencyKey: uuid(),
        receivedNow: opts.receivedNow,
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

  it('creates a balanced JE for a sale with no payment (COGS = 0 when avgCost = 0)', async () => {
    const supplier = await createTestSupplier(prisma, tenantId, userId);
    const customer = await createTestCustomer(prisma, tenantId, userId);
    const product = await createTestProduct(prisma, tenantId, userId);

    // Purchase first to create stock (avgCost = 500)
    await createAndPostPurchase(app, token, {
      supplierId: supplier.id,
      lines: [{ variantId: product.variants[0].id, quantity: 10, unitCost: 500 }],
    });

    // Sell 5 at 800 each → totalAmount = 4000, COGS = 5 × 500 = 2500
    const txn = await postSale(customer.id, product.variants[0].id, 5, 800);
    const { je, lines } = await getJELines(txn.id);

    expect(je.sourceType).toBe('TRANSACTION');
    expect(je.isVoid).toBe(false);

    const totalDebit = lines.reduce((s, l) => s + Number(l.debit), 0);
    const totalCredit = lines.reduce((s, l) => s + Number(l.credit), 0);
    expect(totalDebit).toBe(totalCredit);

    // DR AR (4000) + DR COGS (2500) = 6500; CR INV (2500) + CR Revenue (4000) = 6500
    expect(totalDebit).toBe(6500);
    expect(lines).toHaveLength(4);

    const arLine = lines.find((l) => l.account.subtype === 'ACCOUNTS_RECEIVABLE' && Number(l.debit) > 0);
    expect(Number(arLine!.debit)).toBe(4000);

    const cogsLine = lines.find((l) => l.account.accountNumber === '5000');
    expect(Number(cogsLine!.debit)).toBe(2500);

    const invLine = lines.find((l) => l.account.subtype === 'INVENTORY' && Number(l.credit) > 0);
    expect(Number(invLine!.credit)).toBe(2500);

    const revLine = lines.find((l) => l.account.accountNumber === '4000');
    expect(Number(revLine!.credit)).toBe(4000);
  });

  it('creates a balanced JE for a sale with receivedNow', async () => {
    const supplier = await createTestSupplier(prisma, tenantId, userId);
    const customer = await createTestCustomer(prisma, tenantId, userId);
    const product = await createTestProduct(prisma, tenantId, userId);
    const account = await createTestPaymentAccount(prisma, tenantId, userId);

    await createAndPostPurchase(app, token, {
      supplierId: supplier.id,
      lines: [{ variantId: product.variants[0].id, quantity: 10, unitCost: 500 }],
    });

    // Sell 4 at 1000 each → totalAmount = 4000; receivedNow = 4000
    const txn = await postSale(customer.id, product.variants[0].id, 4, 1000, {
      receivedNow: 4000,
      paymentAccountId: account.id,
    });
    const { lines } = await getJELines(txn.id);

    const totalDebit = lines.reduce((s, l) => s + Number(l.debit), 0);
    const totalCredit = lines.reduce((s, l) => s + Number(l.credit), 0);
    expect(totalDebit).toBe(totalCredit);

    // DR AR 4000 + DR COGS 2000 + DR CASH 4000 = 10000
    // CR INV 2000 + CR Revenue 4000 + CR AR 4000 = 10000
    expect(totalDebit).toBe(10000);
    expect(lines).toHaveLength(6);

    const cashLine = lines.find((l) => l.account.subtype === 'CASH' && Number(l.debit) > 0);
    expect(Number(cashLine!.debit)).toBe(4000);

    const arCredit = lines.find((l) => l.account.subtype === 'ACCOUNTS_RECEIVABLE' && Number(l.credit) > 0);
    expect(Number(arCredit!.credit)).toBe(4000);
  });

  it('entryNumber matches the transaction documentNumber', async () => {
    const supplier = await createTestSupplier(prisma, tenantId, userId);
    const customer = await createTestCustomer(prisma, tenantId, userId);
    const product = await createTestProduct(prisma, tenantId, userId);

    await createAndPostPurchase(app, token, {
      supplierId: supplier.id,
      lines: [{ variantId: product.variants[0].id, quantity: 5, unitCost: 200 }],
    });

    const txn = await postSale(customer.id, product.variants[0].id, 2, 400);
    const je = await prisma.journalEntry.findFirstOrThrow({ where: { sourceId: txn.id, tenantId } });
    expect(je.entryNumber).toBe(txn.documentNumber);
  });
});
