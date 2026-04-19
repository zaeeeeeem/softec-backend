import { PrismaClient } from '@prisma/client';
import { hash } from 'bcrypt';
import { v4 as uuid } from 'uuid';
import * as request from 'supertest';
import { INestApplication } from '@nestjs/common';
import { authHeader } from './test-utils';
import * as XLSX from 'xlsx';
import { seedSystemAccounts } from '../../src/accounts/seed-system-accounts';

const PASSWORD_SALT_ROUNDS = 10; // Lower for tests (faster)

export interface CreateTenantOptions {
  name?: string;
  baseCurrency?: string;
  timezone?: string;
  status?: string;
}

export interface CreateUserOptions {
  tenantId: string;
  fullName?: string;
  email?: string;
  password?: string;
  role?: string;
  status?: string;
}

/**
 * Create a test tenant
 */
export async function createTestTenant(
  prisma: PrismaClient,
  options: CreateTenantOptions = {},
) {
  const id = uuid();
  const tenant = await prisma.tenant.create({
    data: {
      id,
      name: options.name || `Test Tenant ${id.substring(0, 8)}`,
      baseCurrency: options.baseCurrency || 'PKR',
      timezone: options.timezone || 'Asia/Karachi',
      status: options.status || 'ACTIVE',
    },
  });

  return tenant;
}

/**
 * Create a test user
 */
export async function createTestUser(
  prisma: PrismaClient,
  options: CreateUserOptions,
) {
  const id = uuid();
  const email = options.email || `user-${id.substring(0, 8)}@test.com`;
  const password = options.password || 'Test123!';
  const passwordHash = await hash(password, PASSWORD_SALT_ROUNDS);

  const user = await prisma.user.create({
    data: {
      id,
      tenantId: options.tenantId,
      fullName: options.fullName || `Test User ${id.substring(0, 8)}`,
      email: email.toLowerCase(),
      passwordHash,
      role: options.role || 'OWNER',
      status: options.status || 'ACTIVE',
    },
    include: {
      tenant: true,
    },
  });

  return {
    ...user,
    plainPassword: password, // Return plain password for testing
  };
}

/**
 * Create a complete test tenant with owner user
 */
export async function createTenantWithUser(
  prisma: PrismaClient,
  options: {
    tenantName?: string;
    userName?: string;
    userEmail?: string;
    userPassword?: string;
  } = {},
) {
  return prisma.$transaction(async (tx) => {
    const tenant = await createTestTenant(tx as unknown as PrismaClient, {
      name: options.tenantName,
    });

    const user = await createTestUser(tx as unknown as PrismaClient, {
      tenantId: tenant.id,
      fullName: options.userName,
      email: options.userEmail,
      password: options.userPassword,
    });

    await seedSystemAccounts(tx, tenant.id, user.id);

    return { tenant, user };
  });
}

/**
 * Create a test supplier
 */
export async function createTestSupplier(
  prisma: PrismaClient,
  tenantId: string,
  createdBy?: string,
  options: { name?: string; phone?: string; address?: string } = {},
) {
  const id = uuid();
  return prisma.supplier.create({
    data: {
      id,
      tenantId,
      name: options.name || `Supplier ${id.substring(0, 8)}`,
      phone: options.phone || `+92300${id.replace(/[^0-9]/g, '').slice(0, 7).padEnd(7, '0')}`,
      address: options.address,
      createdBy,
    },
  });
}

/**
 * Create a test customer
 */
export async function createTestCustomer(
  prisma: PrismaClient,
  tenantId: string,
  createdBy?: string,
  options: { name?: string; phone?: string; address?: string } = {},
) {
  const id = uuid();
  return prisma.customer.create({
    data: {
      id,
      tenantId,
      name: options.name || `Customer ${id.substring(0, 8)}`,
      phone: options.phone || `+92301${id.replace(/[^0-9]/g, '').slice(0, 7).padEnd(7, '0')}`,
      address: options.address,
      createdBy,
    },
  });
}

/**
 * Create a test product with a default 'one-size' variant.
 * Returns the product with `variants` included — use `product.variants[0].id` as variantId.
 */
export async function createTestProduct(
  prisma: PrismaClient,
  tenantId: string,
  createdBy?: string,
  options: {
    name?: string;
    sku?: string;
    category?: string;
    unit?: string;
    avgCost?: number;
  } = {},
) {
  const id = uuid();
  return prisma.product.create({
    data: {
      id,
      tenantId,
      name: options.name || `Product ${id.substring(0, 8)}`,
      sku: options.sku,
      category: options.category,
      unit: options.unit || 'piece',
      createdBy,
      variants: {
        create: [{ tenantId, size: 'one-size', avgCost: options.avgCost || 0, createdBy }],
      },
    },
    include: { variants: true },
  });
}

/**
 * Create a test payment account.
 * If openingBalance > 0, creates the opening-balance JournalEntry (DR CASH/1000 tagged
 * with paymentAccountId, CR Opening Capital/3000) so that balance queries based on
 * jl.payment_account_id return the correct opening balance.
 */
export async function createTestPaymentAccount(
  prisma: PrismaClient,
  tenantId: string,
  createdBy?: string,
  options: {
    name?: string;
    type?: 'CASH' | 'BANK' | 'WALLET' | 'CARD';
    openingBalance?: number;
  } = {},
) {
  return prisma.$transaction(async (tx) => {
    const id = uuid();
    const accountName = options.name || `Account ${id.substring(0, 8)}`;
    const openingBalance = options.openingBalance || 0;

    const paymentAccount = await tx.paymentAccount.create({
      data: {
        id,
        tenantId,
        name: accountName,
        type: options.type || 'CASH',
        legacyOpeningBalance: openingBalance,
        createdBy,
      },
    });

    if (openingBalance !== 0) {
      const today = new Date().toISOString().split('T')[0];
      const [cashControl, capitalAccount] = await Promise.all([
        tx.account.findFirst({ where: { tenantId, accountNumber: '1000' } }),
        tx.account.findFirst({ where: { tenantId, accountNumber: '3000' } }),
      ]);
      if (!cashControl || !capitalAccount) {
        throw new Error(
          'System accounts 1000/3000 not found. ' +
          'Ensure createTenantWithUser is called before creating payment accounts.',
        );
      }

      await tx.journalEntry.create({
        data: {
          tenantId,
          entryNumber: `OB-${id.substring(0, 8)}`,
          date: new Date(`${today}T00:00:00.000Z`),
          description: `Opening balance — ${accountName}`,
          sourceType: 'OPENING_BALANCE',
          sourceId: paymentAccount.id,
          isVoid: false,
          lines: {
            createMany: {
              data: openingBalance > 0
                ? [
                    { accountId: cashControl.id, debit: openingBalance, credit: 0,             paymentAccountId: paymentAccount.id },
                    { accountId: capitalAccount.id, debit: 0,            credit: openingBalance },
                  ]
                : [
                    // Negative opening balance: reverse the sides
                    { accountId: cashControl.id, debit: 0,                    credit: Math.abs(openingBalance), paymentAccountId: paymentAccount.id },
                    { accountId: capitalAccount.id, debit: Math.abs(openingBalance), credit: 0 },
                  ],
            },
          },
        },
      });
    }

    return paymentAccount;
  });
}

/**
 * Create a supplier payment draft and post it via the API.
 * Returns the posted transaction response body.
 */
export async function createAndPostSupplierPayment(
  app: INestApplication,
  token: string,
  options: {
    supplierId: string;
    amount: number;
    paymentAccountId: string;
    transactionDate?: string;
    idempotencyKey?: string;
    allocations?: Array<{ transactionId: string; amount: number }>;
  },
) {
  const transactionDate =
    options.transactionDate || new Date().toISOString().split('T')[0];

  const draftRes = await request(app.getHttpServer())
    .post('/api/v1/transactions/supplier-payments/draft')
    .set(authHeader(token))
    .send({
      supplierId: options.supplierId,
      amount: options.amount,
      paymentAccountId: options.paymentAccountId,
      transactionDate,
    })
    .expect(201);

  const transactionId = draftRes.body.id;

  const postRes = await request(app.getHttpServer())
    .post(`/api/v1/transactions/${transactionId}/post`)
    .set(authHeader(token))
    .send({
      idempotencyKey: options.idempotencyKey || uuid(),
      allocations: options.allocations,
    })
    .expect(200);

  return postRes.body;
}

/**
 * Create a purchase draft and post it via the API.
 * Returns the posted transaction response body.
 */
export async function createAndPostPurchase(
  app: INestApplication,
  token: string,
  options: {
    supplierId: string;
    lines: Array<{ variantId: string; quantity: number; unitCost: number; discountAmount?: number }>;
    transactionDate?: string;
    deliveryFee?: number;
    paidNow?: number;
    paymentAccountId?: string;
    idempotencyKey?: string;
  },
) {
  const transactionDate =
    options.transactionDate || new Date().toISOString().split('T')[0];

  const draftRes = await request(app.getHttpServer())
    .post('/api/v1/transactions/purchases/draft')
    .set(authHeader(token))
    .send({
      supplierId: options.supplierId,
      transactionDate,
      lines: options.lines,
      deliveryFee: options.deliveryFee,
    })
    .expect(201);

  const transactionId = draftRes.body.id;

  const postRes = await request(app.getHttpServer())
    .post(`/api/v1/transactions/${transactionId}/post`)
    .set(authHeader(token))
    .send({
      idempotencyKey: options.idempotencyKey || uuid(),
      paidNow: options.paidNow,
      paymentAccountId: options.paymentAccountId,
    })
    .expect(200);

  return postRes.body;
}

/**
 * Create a supplier return draft and post it via the API.
 * Returns the posted transaction DTO body after asserting the 200 response.
 */
export async function createAndPostSupplierReturn(
  app: INestApplication,
  token: string,
  options: {
    supplierId: string;
    lines: Array<{ sourceTransactionLineId: string; quantity: number }>;
    transactionDate?: string;
    idempotencyKey?: string;
  },
) {
  const transactionDate =
    options.transactionDate || new Date().toISOString().split('T')[0];

  const draftRes = await request(app.getHttpServer())
    .post('/api/v1/transactions/supplier-returns/draft')
    .set(authHeader(token))
    .send({
      supplierId: options.supplierId,
      transactionDate,
      lines: options.lines,
    })
    .expect(201);

  const transactionId = draftRes.body.id;

  const postRes = await request(app.getHttpServer())
    .post(`/api/v1/transactions/${transactionId}/post`)
    .set(authHeader(token))
    .send({ idempotencyKey: options.idempotencyKey || uuid() })
    .expect(200);

  return postRes.body;
}

/**
 * Create a customer payment draft and post it via the API.
 * Returns the posted transaction DTO body after asserting the 200 response.
 */
export async function createAndPostCustomerPayment(
  app: INestApplication,
  token: string,
  options: {
    customerId: string;
    amount: number;
    paymentAccountId: string;
    transactionDate?: string;
    idempotencyKey?: string;
    allocations?: Array<{ transactionId: string; amount: number }>;
  },
) {
  const transactionDate =
    options.transactionDate || new Date().toISOString().split('T')[0];

  const draftRes = await request(app.getHttpServer())
    .post('/api/v1/transactions/customer-payments/draft')
    .set(authHeader(token))
    .send({
      customerId: options.customerId,
      amount: options.amount,
      paymentAccountId: options.paymentAccountId,
      transactionDate,
    })
    .expect(201);

  const transactionId = draftRes.body.id;

  const postRes = await request(app.getHttpServer())
    .post(`/api/v1/transactions/${transactionId}/post`)
    .set(authHeader(token))
    .send({
      idempotencyKey: options.idempotencyKey || uuid(),
      allocations: options.allocations,
    })
    .expect(200);

  return postRes.body;
}

/**
 * Create a customer return draft and post it via the API.
 * Returns the posted transaction DTO body after asserting the 200 response.
 */
export async function createAndPostCustomerReturn(
  app: INestApplication,
  token: string,
  options: {
    customerId: string;
    lines: Array<{ sourceTransactionLineId: string; quantity: number }>;
    transactionDate?: string;
    idempotencyKey?: string;
    returnHandling?: 'REFUND_NOW' | 'STORE_CREDIT';
    paymentAccountId?: string;
  },
) {
  const transactionDate =
    options.transactionDate || new Date().toISOString().split('T')[0];

  const draftRes = await request(app.getHttpServer())
    .post('/api/v1/transactions/customer-returns/draft')
    .set(authHeader(token))
    .send({
      customerId: options.customerId,
      transactionDate,
      lines: options.lines,
    })
    .expect(201);

  const transactionId = draftRes.body.id;

  const postRes = await request(app.getHttpServer())
    .post(`/api/v1/transactions/${transactionId}/post`)
    .set(authHeader(token))
    .send({
      idempotencyKey: options.idempotencyKey || uuid(),
      // returnHandling is required; default to STORE_CREDIT for backwards-compat callers
      returnHandling: options.returnHandling ?? 'STORE_CREDIT',
      paymentAccountId: options.paymentAccountId,
    })
    .expect(200);

  return postRes.body;
}

/**
 * Create an in-memory CSV buffer for upload tests.
 */
export function createCsvBuffer(headers: string[], rows: string[][]): Buffer {
  const csvCell = (v: string) => (v.includes(',') || v.includes('"') || v.includes('\n') ? `"${v.replace(/"/g, '""')}"` : v);
  const lines = [headers.map(csvCell).join(','), ...rows.map((r) => r.map(csvCell).join(','))];
  return Buffer.from(lines.join('\n'), 'utf-8');
}

/**
 * Create an in-memory XLSX buffer for upload tests.
 */
export function createXlsxBuffer(headers: string[], rows: string[][]): Buffer {
  const ws = XLSX.utils.aoa_to_sheet([headers, ...rows]);
  const wb = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(wb, ws, 'Sheet1');
  return Buffer.from(XLSX.write(wb, { type: 'buffer', bookType: 'xlsx' }));
}

/**
 * Create a sale draft and post it via the API.
 * Returns the posted transaction response body.
 */
export async function createAndPostSale(
  app: INestApplication,
  token: string,
  options: {
    customerId: string;
    lines: Array<{ variantId: string; quantity: number; unitPrice: number; discountAmount?: number }>;
    transactionDate?: string;
    deliveryFee?: number;
    receivedNow?: number;
    paymentAccountId?: string;
    idempotencyKey?: string;
  },
) {
  const transactionDate =
    options.transactionDate || new Date().toISOString().split('T')[0];

  const draftRes = await request(app.getHttpServer())
    .post('/api/v1/transactions/sales/draft')
    .set(authHeader(token))
    .send({
      customerId: options.customerId,
      transactionDate,
      lines: options.lines,
      deliveryFee: options.deliveryFee,
    })
    .expect(201);

  const transactionId = draftRes.body.id;

  const postRes = await request(app.getHttpServer())
    .post(`/api/v1/transactions/${transactionId}/post`)
    .set(authHeader(token))
    .send({
      idempotencyKey: options.idempotencyKey || uuid(),
      receivedNow: options.receivedNow,
      paymentAccountId: options.paymentAccountId,
    })
    .expect(200);

  return postRes.body;
}
