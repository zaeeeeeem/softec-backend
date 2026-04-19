/**
 * COA-04: CUSTOMER_PAYMENT — Journal Entry Verification
 *
 * DR CASH (paymentAccount)  | CR AR (customer)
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
  createAndPostCustomerPayment,
} from '../../../helpers/test-factories';
import { PrismaClient } from '@prisma/client';

describe('COA-04 — CUSTOMER_PAYMENT Journal Entry', () => {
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

  it('creates a balanced JE — DR CASH, CR AR', async () => {
    const supplier = await createTestSupplier(prisma, tenantId, userId);
    const customer = await createTestCustomer(prisma, tenantId, userId);
    const product = await createTestProduct(prisma, tenantId, userId);
    const account = await createTestPaymentAccount(prisma, tenantId, userId);

    await createAndPostPurchase(app, token, {
      supplierId: supplier.id,
      lines: [{ variantId: product.variants[0].id, quantity: 10, unitCost: 500 }],
    });

    // Create AR balance via sale
    await createAndPostSale(app, token, {
      customerId: customer.id,
      lines: [{ variantId: product.variants[0].id, quantity: 5, unitPrice: 1000 }],
    });

    const payment = await createAndPostCustomerPayment(app, token, {
      customerId: customer.id,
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

    const cashLine = lines.find((l) => l.account.subtype === 'CASH');
    expect(cashLine).toBeDefined();
    expect(Number(cashLine!.debit)).toBe(3000);
    expect(Number(cashLine!.credit)).toBe(0);

    const arLine = lines.find((l) => l.account.subtype === 'ACCOUNTS_RECEIVABLE');
    expect(arLine).toBeDefined();
    expect(Number(arLine!.credit)).toBe(3000);
    expect(Number(arLine!.debit)).toBe(0);
  });

  it('JE entryNumber matches the transaction documentNumber', async () => {
    const supplier = await createTestSupplier(prisma, tenantId, userId);
    const customer = await createTestCustomer(prisma, tenantId, userId);
    const product = await createTestProduct(prisma, tenantId, userId);
    const account = await createTestPaymentAccount(prisma, tenantId, userId);

    await createAndPostPurchase(app, token, {
      supplierId: supplier.id,
      lines: [{ variantId: product.variants[0].id, quantity: 5, unitCost: 500 }],
    });

    await createAndPostSale(app, token, {
      customerId: customer.id,
      lines: [{ variantId: product.variants[0].id, quantity: 3, unitPrice: 800 }],
    });

    const payment = await createAndPostCustomerPayment(app, token, {
      customerId: customer.id, amount: 1500, paymentAccountId: account.id,
    });

    const je = await prisma.journalEntry.findFirstOrThrow({ where: { sourceId: payment.id, tenantId } });
    expect(je.entryNumber).toBe(payment.documentNumber);
  });
});
