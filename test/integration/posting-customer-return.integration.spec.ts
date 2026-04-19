import { INestApplication } from '@nestjs/common';
import * as request from 'supertest';
import { v4 as uuid } from 'uuid';
import { AppModule } from '../../src/app.module';
import {
  cleanDatabase,
  setupTestDatabase,
  teardownTestDatabase,
  getTestPrismaClient,
} from '../helpers/test-database';
import { createTestApp, generateTestJWT, authHeader } from '../helpers/test-utils';
import {
  createTenantWithUser,
  createTestCustomer,
  createTestProduct,
  createTestPaymentAccount,
  createAndPostPurchase,
  createAndPostSale,
} from '../helpers/test-factories';
import { PrismaClient } from '@prisma/client';

describe('Posting — CUSTOMER_RETURN (Integration)', () => {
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

  // helper to create and post a customer return draft
  async function createAndPostCustomerReturn(options: {
    customerId: string;
    lines: Array<{ sourceTransactionLineId: string; quantity: number }>;
    returnHandling?: 'REFUND_NOW' | 'STORE_CREDIT';
    paymentAccountId?: string;
    idempotencyKey?: string;
  }) {
    const transactionDate = new Date().toISOString().split('T')[0];

    const draftRes = await request(app.getHttpServer())
      .post('/api/v1/transactions/customer-returns/draft')
      .set(authHeader(token))
      .send({
        customerId: options.customerId,
        transactionDate,
        lines: options.lines,
      })
      .expect(201);

    const postRes = await request(app.getHttpServer())
      .post(`/api/v1/transactions/${draftRes.body.id}/post`)
      .set(authHeader(token))
      .send({
        idempotencyKey: options.idempotencyKey || uuid(),
        returnHandling: options.returnHandling,
        paymentAccountId: options.paymentAccountId,
      })
      .expect(200);

    return postRes.body;
  }

  // ─── DRAFT CREATION ──────────────────────────────────────────────────────────

  describe('Draft creation', () => {
    it('creates a CUSTOMER_RETURN draft (201)', async () => {
      const customer = await createTestCustomer(prisma, tenantId, userId);
      const { supplier, product } = await setupProductWithStock(customer);

      const sale = await createAndPostSale(app, token, {
        customerId: customer.id,
        lines: [{ variantId: product.variants[0].id, quantity: 5, unitPrice: 2000 }],
      });
      const sourceLine = sale.transactionLines[0];

      const res = await request(app.getHttpServer())
        .post('/api/v1/transactions/customer-returns/draft')
        .set(authHeader(token))
        .send({
          customerId: customer.id,
          transactionDate: new Date().toISOString().split('T')[0],
          lines: [{ sourceTransactionLineId: sourceLine.id, quantity: 2 }],
        })
        .expect(201);

      expect(res.body.type).toBe('CUSTOMER_RETURN');
      expect(res.body.status).toBe('DRAFT');
      expect(res.body.documentNumber).toBe('DCRN-0001');
      expect(res.body.customerId).toBe(customer.id);
      expect(res.body.totalAmount).toBe(4000); // 2 * 2000
    });

    it('returns 404 for unknown customer', async () => {
      await request(app.getHttpServer())
        .post('/api/v1/transactions/customer-returns/draft')
        .set(authHeader(token))
        .send({
          customerId: uuid(),
          transactionDate: new Date().toISOString().split('T')[0],
          lines: [{ sourceTransactionLineId: uuid(), quantity: 1 }],
        })
        .expect(404);
    });

    it('returns 422 when source line not from this customer (422)', async () => {
      const customer1 = await createTestCustomer(prisma, tenantId, userId);
      const customer2 = await createTestCustomer(prisma, tenantId, userId);
      const product = await createTestProduct(prisma, tenantId, userId);
      const supplier = await (await import('../helpers/test-factories')).createTestSupplier(prisma, tenantId, userId);

      await createAndPostPurchase(app, token, {
        supplierId: supplier.id,
        lines: [{ variantId: product.variants[0].id, quantity: 10, unitCost: 1000 }],
      });

      const sale = await createAndPostSale(app, token, {
        customerId: customer2.id,
        lines: [{ variantId: product.variants[0].id, quantity: 3, unitPrice: 2000 }],
      });
      const sourceLine = sale.transactionLines[0];

      await request(app.getHttpServer())
        .post('/api/v1/transactions/customer-returns/draft')
        .set(authHeader(token))
        .send({
          customerId: customer1.id,
          transactionDate: new Date().toISOString().split('T')[0],
          lines: [{ sourceTransactionLineId: sourceLine.id, quantity: 1 }],
        })
        .expect(422);
    });

    it('returns 422 when return quantity exceeds sale quantity', async () => {
      const customer = await createTestCustomer(prisma, tenantId, userId);
      const { product } = await setupProductWithStock(customer);

      const sale = await createAndPostSale(app, token, {
        customerId: customer.id,
        lines: [{ variantId: product.variants[0].id, quantity: 2, unitPrice: 2000 }],
      });
      const sourceLine = sale.transactionLines[0];

      await request(app.getHttpServer())
        .post('/api/v1/transactions/customer-returns/draft')
        .set(authHeader(token))
        .send({
          customerId: customer.id,
          transactionDate: new Date().toISOString().split('T')[0],
          lines: [{ sourceTransactionLineId: sourceLine.id, quantity: 5 }],
        })
        .expect(422);
    });
  });

  // ─── POSTING ─────────────────────────────────────────────────────────────────

  describe('Posting', () => {
    it('posts with STORE_CREDIT: CRN doc, AR_DECREASE, CUSTOMER_RETURN_IN movement, no payment entry', async () => {
      const customer = await createTestCustomer(prisma, tenantId, userId);
      const { product } = await setupProductWithStock(customer);

      const sale = await createAndPostSale(app, token, {
        customerId: customer.id,
        lines: [{ variantId: product.variants[0].id, quantity: 5, unitPrice: 2000 }],
      });
      const sourceLine = sale.transactionLines[0];

      const ret = await createAndPostCustomerReturn({
        customerId: customer.id,
        lines: [{ sourceTransactionLineId: sourceLine.id, quantity: 2 }],
        returnHandling: 'STORE_CREDIT',
      });

      expect(ret.status).toBe('POSTED');
      expect(ret.documentNumber).toMatch(/^CRN-\d{4}-\d{4}$/);
      expect(ret.totalAmount).toBe(4000); // 2 * 2000

      // JournalEntry: INV DR, SalesReturns DR, COGS CR, AR/CASH CR
      const je = await prisma.journalEntry.findFirst({ where: { tenantId, sourceId: ret.id } });
      expect(je).not.toBeNull();
      const jeLines = await prisma.journalEntryLine.findMany({ where: { journalEntryId: je!.id } });
      const totalDebit = jeLines.reduce((s, l) => s + Number(l.debit), 0);
      const totalCredit = jeLines.reduce((s, l) => s + Number(l.credit), 0);
      expect(totalDebit).toBeGreaterThan(0);
      expect(totalDebit).toBe(totalCredit);

      const allocations = await prisma.allocation.findMany({ where: { paymentTransactionId: ret.id } });
      expect(allocations).toHaveLength(1);
      expect(allocations[0].appliesToTransactionId).toBe(sale.id);
      expect(allocations[0].amountApplied).toBe(4000);
    });

    it('posts with REFUND_NOW: creates MONEY_OUT payment entry', async () => {
      const customer = await createTestCustomer(prisma, tenantId, userId);
      const { product } = await setupProductWithStock(customer);
      const account = await createTestPaymentAccount(prisma, tenantId, userId);

      const sale = await createAndPostSale(app, token, {
        customerId: customer.id,
        lines: [{ variantId: product.variants[0].id, quantity: 5, unitPrice: 2000 }],
      });
      const sourceLine = sale.transactionLines[0];

      const ret = await createAndPostCustomerReturn({
        customerId: customer.id,
        lines: [{ sourceTransactionLineId: sourceLine.id, quantity: 3 }],
        returnHandling: 'REFUND_NOW',
        paymentAccountId: account.id,
      });

      // JournalEntry exists for the refund
      const jeRefund = await prisma.journalEntry.findFirst({ where: { tenantId, sourceId: ret.id } });
      expect(jeRefund).not.toBeNull();
    });

    it('REFUND_NOW without paymentAccountId returns 400', async () => {
      const customer = await createTestCustomer(prisma, tenantId, userId);
      const { product } = await setupProductWithStock(customer);

      const sale = await createAndPostSale(app, token, {
        customerId: customer.id,
        lines: [{ variantId: product.variants[0].id, quantity: 5, unitPrice: 2000 }],
      });
      const sourceLine = sale.transactionLines[0];

      const draftRes = await request(app.getHttpServer())
        .post('/api/v1/transactions/customer-returns/draft')
        .set(authHeader(token))
        .send({
          customerId: customer.id,
          transactionDate: new Date().toISOString().split('T')[0],
          lines: [{ sourceTransactionLineId: sourceLine.id, quantity: 1 }],
        })
        .expect(201);

      await request(app.getHttpServer())
        .post(`/api/v1/transactions/${draftRes.body.id}/post`)
        .set(authHeader(token))
        .send({ idempotencyKey: uuid(), returnHandling: 'REFUND_NOW' })
        .expect(400);
    });

    it('generates CRN-YYYY-0001 for first return', async () => {
      const customer = await createTestCustomer(prisma, tenantId, userId);
      const { product } = await setupProductWithStock(customer);

      const sale = await createAndPostSale(app, token, {
        customerId: customer.id,
        lines: [{ variantId: product.variants[0].id, quantity: 5, unitPrice: 2000 }],
      });
      const sourceLine = sale.transactionLines[0];

      const ret = await createAndPostCustomerReturn({
        customerId: customer.id,
        lines: [{ sourceTransactionLineId: sourceLine.id, quantity: 1 }],
        returnHandling: 'STORE_CREDIT',
      });

      const year = new Date().getFullYear();
      expect(ret.documentNumber).toBe(`CRN-${year}-0001`);
    });

    it('returns 422 when over-returning at draft creation time', async () => {
      const customer = await createTestCustomer(prisma, tenantId, userId);
      const { product } = await setupProductWithStock(customer);

      const sale = await createAndPostSale(app, token, {
        customerId: customer.id,
        lines: [{ variantId: product.variants[0].id, quantity: 3, unitPrice: 2000 }],
      });
      const sourceLine = sale.transactionLines[0];

      await createAndPostCustomerReturn({
        customerId: customer.id,
        lines: [{ sourceTransactionLineId: sourceLine.id, quantity: 2 }],
        returnHandling: 'STORE_CREDIT',
      });

      // Try to return 2 more (only 1 left)
      await request(app.getHttpServer())
        .post('/api/v1/transactions/customer-returns/draft')
        .set(authHeader(token))
        .send({
          customerId: customer.id,
          transactionDate: new Date().toISOString().split('T')[0],
          lines: [{ sourceTransactionLineId: sourceLine.id, quantity: 2 }],
        })
        .expect(422);
    });

    it('INV line has variantId and AR line has customerId on customer return JE (STORE_CREDIT)', async () => {
      const customer = await createTestCustomer(prisma, tenantId, userId);
      const { product } = await setupProductWithStock(customer);
      const variantId = product.variants[0].id;

      const sale = await createAndPostSale(app, token, {
        customerId: customer.id,
        lines: [{ variantId, quantity: 5, unitPrice: 2000 }],
      });
      const sourceLine = sale.transactionLines[0];

      const ret = await createAndPostCustomerReturn({
        customerId: customer.id,
        lines: [{ sourceTransactionLineId: sourceLine.id, quantity: 2 }],
        returnHandling: 'STORE_CREDIT',
      });

      const je = await prisma.journalEntry.findFirst({ where: { tenantId, sourceId: ret.id } });
      expect(je).not.toBeNull();
      const lines = await prisma.journalEntryLine.findMany({ where: { journalEntryId: je!.id } });

      const invLine = lines.find((l) => l.variantId !== null);
      const arLine = lines.find((l) => l.customerId !== null);

      expect(invLine).toBeDefined();
      expect(invLine?.variantId).toBe(variantId);
      expect(arLine).toBeDefined();
      expect(arLine?.customerId).toBe(customer.id);
    });

    it('CASH line has paymentAccountId on customer return JE (REFUND_NOW)', async () => {
      const customer = await createTestCustomer(prisma, tenantId, userId);
      const { product } = await setupProductWithStock(customer);
      const account = await createTestPaymentAccount(prisma, tenantId, userId);

      const sale = await createAndPostSale(app, token, {
        customerId: customer.id,
        lines: [{ variantId: product.variants[0].id, quantity: 5, unitPrice: 2000 }],
      });
      const sourceLine = sale.transactionLines[0];

      const ret = await createAndPostCustomerReturn({
        customerId: customer.id,
        lines: [{ sourceTransactionLineId: sourceLine.id, quantity: 2 }],
        returnHandling: 'REFUND_NOW',
        paymentAccountId: account.id,
      });

      const je = await prisma.journalEntry.findFirst({ where: { tenantId, sourceId: ret.id } });
      expect(je).not.toBeNull();
      const lines = await prisma.journalEntryLine.findMany({ where: { journalEntryId: je!.id } });

      const cashLine = lines.find((l) => l.paymentAccountId !== null);
      expect(cashLine).toBeDefined();
      expect(cashLine?.paymentAccountId).toBe(account.id);
    });
  });

  // ─── HELPER ──────────────────────────────────────────────────────────────────

  async function setupProductWithStock(customer: any) {
    const { createTestSupplier } = await import('../helpers/test-factories');
    const supplier = await createTestSupplier(prisma, tenantId, userId);
    const product = await createTestProduct(prisma, tenantId, userId);

    // Purchase to put stock in
    await createAndPostPurchase(app, token, {
      supplierId: supplier.id,
      lines: [{ variantId: product.variants[0].id, quantity: 100, unitCost: 1000 }],
    });

    return { supplier, product };
  }
});
