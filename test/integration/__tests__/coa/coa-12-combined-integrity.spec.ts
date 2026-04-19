/**
 * COA-12: COMBINED INTEGRITY — Trial Balance Balances After All Transaction Types
 *
 * Posts one of each transaction type across a full business scenario, then
 * verifies that the total debits across ALL journal_entry_lines equal total credits
 * (the fundamental double-entry invariant).
 *
 * This is the integration smoke test that catches any posting logic bug that
 * breaks the balanced-books invariant.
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
  createAndPostSupplierPayment,
  createAndPostCustomerPayment,
  createAndPostSupplierReturn,
  createAndPostCustomerReturn,
} from '../../../helpers/test-factories';
import { PrismaClient } from '@prisma/client';

describe('COA-12 — Combined Double-Entry Integrity', () => {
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

  async function assertTotalDebitsEqualCredits() {
    const result = await prisma.$queryRaw<Array<{ total_debit: bigint; total_credit: bigint }>>`
      SELECT
        COALESCE(SUM(jl.debit), 0)::bigint  AS total_debit,
        COALESCE(SUM(jl.credit), 0)::bigint AS total_credit
      FROM journal_entry_lines jl
      JOIN journal_entries je ON je.id = jl.journal_entry_id
                              AND je.is_void = false
                              AND je.tenant_id = ${tenantId}::uuid
    `;
    const totalDebit = Number(result[0].total_debit);
    const totalCredit = Number(result[0].total_credit);
    expect(totalDebit).toBe(totalCredit);
    return { totalDebit, totalCredit };
  }

  it('books balance after PURCHASE', async () => {
    const supplier = await createTestSupplier(prisma, tenantId, userId);
    const product = await createTestProduct(prisma, tenantId, userId);

    await createAndPostPurchase(app, token, {
      supplierId: supplier.id,
      lines: [{ variantId: product.variants[0].id, quantity: 10, unitCost: 500 }],
    });

    const { totalDebit } = await assertTotalDebitsEqualCredits();
    expect(totalDebit).toBe(5000);
  });

  it('books balance after PURCHASE + SALE', async () => {
    const supplier = await createTestSupplier(prisma, tenantId, userId);
    const customer = await createTestCustomer(prisma, tenantId, userId);
    const product = await createTestProduct(prisma, tenantId, userId);

    await createAndPostPurchase(app, token, {
      supplierId: supplier.id,
      lines: [{ variantId: product.variants[0].id, quantity: 10, unitCost: 500 }],
    });

    await createAndPostSale(app, token, {
      customerId: customer.id,
      lines: [{ variantId: product.variants[0].id, quantity: 4, unitPrice: 800 }],
    });

    await assertTotalDebitsEqualCredits();
  });

  it('books balance after full AP cycle: purchase → supplier payment → supplier return', async () => {
    const supplier = await createTestSupplier(prisma, tenantId, userId);
    const product = await createTestProduct(prisma, tenantId, userId);
    const account = await createTestPaymentAccount(prisma, tenantId, userId);

    const purchase = await createAndPostPurchase(app, token, {
      supplierId: supplier.id,
      lines: [{ variantId: product.variants[0].id, quantity: 10, unitCost: 1000 }],
    });

    await createAndPostSupplierPayment(app, token, {
      supplierId: supplier.id,
      amount: 5000,
      paymentAccountId: account.id,
    });

    await createAndPostSupplierReturn(app, token, {
      supplierId: supplier.id,
      lines: [{ sourceTransactionLineId: purchase.transactionLines[0].id, quantity: 2 }],
    });

    await assertTotalDebitsEqualCredits();
  });

  it('books balance after full AR cycle: purchase → sale → customer payment → customer return (STORE_CREDIT)', async () => {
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

    await createAndPostCustomerPayment(app, token, {
      customerId: customer.id,
      amount: 4000,
      paymentAccountId: account.id,
    });

    await createAndPostCustomerReturn(app, token, {
      customerId: customer.id,
      lines: [{ sourceTransactionLineId: sale.transactionLines[0].id, quantity: 2 }],
      returnHandling: 'STORE_CREDIT',
    });

    await assertTotalDebitsEqualCredits();
  });

  it('books balance after INTERNAL_TRANSFER', async () => {
    const fromAccount = await createTestPaymentAccount(prisma, tenantId, userId);
    const toAccount = await createTestPaymentAccount(prisma, tenantId, userId);

    const draftRes = await request(app.getHttpServer())
      .post('/api/v1/transactions/internal-transfers/draft')
      .set(authHeader(token))
      .send({
        fromPaymentAccountId: fromAccount.id,
        toPaymentAccountId: toAccount.id,
        amount: 3000,
        transactionDate: new Date().toISOString().split('T')[0],
      })
      .expect(201);

    await request(app.getHttpServer())
      .post(`/api/v1/transactions/${draftRes.body.id}/post`)
      .set(authHeader(token))
      .send({ idempotencyKey: uuid() })
      .expect(200);

    await assertTotalDebitsEqualCredits();
  });

  it('books balance after ADJUSTMENT IN + ADJUSTMENT OUT', async () => {
    const supplier = await createTestSupplier(prisma, tenantId, userId);
    const product = await createTestProduct(prisma, tenantId, userId);

    // Stock up first
    await createAndPostPurchase(app, token, {
      supplierId: supplier.id,
      lines: [{ variantId: product.variants[0].id, quantity: 10, unitCost: 500 }],
    });

    // Adjustment IN
    const inDraft = await request(app.getHttpServer())
      .post('/api/v1/transactions/adjustments/draft')
      .set(authHeader(token))
      .send({
        transactionDate: new Date().toISOString().split('T')[0],
        lines: [{ variantId: product.variants[0].id, quantity: 5, direction: 'IN', reason: 'Stock found', unitCost: 500 }],
      })
      .expect(201);

    await request(app.getHttpServer())
      .post(`/api/v1/transactions/${inDraft.body.id}/post`)
      .set(authHeader(token))
      .send({ idempotencyKey: uuid() })
      .expect(200);

    // Adjustment OUT
    const outDraft = await request(app.getHttpServer())
      .post('/api/v1/transactions/adjustments/draft')
      .set(authHeader(token))
      .send({
        transactionDate: new Date().toISOString().split('T')[0],
        lines: [{ variantId: product.variants[0].id, quantity: 3, direction: 'OUT', reason: 'Damaged' }],
      })
      .expect(201);

    await request(app.getHttpServer())
      .post(`/api/v1/transactions/${outDraft.body.id}/post`)
      .set(authHeader(token))
      .send({ idempotencyKey: uuid() })
      .expect(200);

    await assertTotalDebitsEqualCredits();
  });

  it('books balance after expense post + void', async () => {
    const account = await createTestPaymentAccount(prisma, tenantId, userId);
    const category = await prisma.expenseCategory.findFirstOrThrow({
      where: { tenantId, name: 'Utilities' },
    });

    const expenseRes = await request(app.getHttpServer())
      .post('/api/v1/expenses')
      .set(authHeader(token))
      .send({
        date: new Date().toISOString().split('T')[0],
        amount: 2000,
        expenseCategoryId: category.id,
        paymentAccountId: account.id,
        description: 'Test expense',
      })
      .expect(201);

    const postRes = await request(app.getHttpServer())
      .post(`/api/v1/expenses/${expenseRes.body.id}/post`)
      .set(authHeader(token))
      .send({ idempotencyKey: uuid() })
      .expect(200);

    // After post: balanced
    await assertTotalDebitsEqualCredits();

    await request(app.getHttpServer())
      .post(`/api/v1/expenses/${postRes.body.id}/void`)
      .set(authHeader(token))
      .send({ reason: 'Reversal test' })
      .expect(200);

    // After void (reversal JE added): still balanced
    await assertTotalDebitsEqualCredits();
  });

  it('books balance after OPENING_BALANCE JE (API-created payment account)', async () => {
    const accountRes = await request(app.getHttpServer())
      .post('/api/v1/payment-accounts')
      .set(authHeader(token))
      .send({ name: 'Startup Cash', type: 'CASH', openingBalance: 50000 })
      .expect(201);

    expect(accountRes.body.openingBalance).toBe(50000);
    await assertTotalDebitsEqualCredits();
  });

  it('full multi-type scenario: books always balance at each step', async () => {
    const supplier = await createTestSupplier(prisma, tenantId, userId);
    const customer = await createTestCustomer(prisma, tenantId, userId);
    const product = await createTestProduct(prisma, tenantId, userId);
    const account = await createTestPaymentAccount(prisma, tenantId, userId);

    // Step 1: purchase
    const purchase = await createAndPostPurchase(app, token, {
      supplierId: supplier.id,
      lines: [{ variantId: product.variants[0].id, quantity: 20, unitCost: 1000 }],
    });
    await assertTotalDebitsEqualCredits();

    // Step 2: sale
    const sale = await createAndPostSale(app, token, {
      customerId: customer.id,
      lines: [{ variantId: product.variants[0].id, quantity: 5, unitPrice: 1500 }],
    });
    await assertTotalDebitsEqualCredits();

    // Step 3: supplier payment
    await createAndPostSupplierPayment(app, token, {
      supplierId: supplier.id,
      amount: 10000,
      paymentAccountId: account.id,
    });
    await assertTotalDebitsEqualCredits();

    // Step 4: customer payment
    await createAndPostCustomerPayment(app, token, {
      customerId: customer.id,
      amount: 5000,
      paymentAccountId: account.id,
    });
    await assertTotalDebitsEqualCredits();

    // Step 5: supplier return
    await createAndPostSupplierReturn(app, token, {
      supplierId: supplier.id,
      lines: [{ sourceTransactionLineId: purchase.transactionLines[0].id, quantity: 2 }],
    });
    await assertTotalDebitsEqualCredits();

    // Step 6: customer return (STORE_CREDIT)
    await createAndPostCustomerReturn(app, token, {
      customerId: customer.id,
      lines: [{ sourceTransactionLineId: sale.transactionLines[0].id, quantity: 1 }],
      returnHandling: 'STORE_CREDIT',
    });
    await assertTotalDebitsEqualCredits();
  });
});
