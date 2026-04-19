import { INestApplication } from '@nestjs/common';
import * as request from 'supertest';
import { AppModule } from '../../src/app.module';
import {
  cleanDatabase,
  getTestPrismaClient,
  setupTestDatabase,
  teardownTestDatabase,
} from '../helpers/test-database';
import { authHeader, createTestApp, generateTestJWT } from '../helpers/test-utils';
import { createTenantWithUser, createTestPaymentAccount } from '../helpers/test-factories';
import { PrismaClient } from '@prisma/client';

describe('Expense Categories API (Integration)', () => {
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

  it('lists seeded system categories for the tenant', async () => {
    const res = await request(app.getHttpServer())
      .get('/api/v1/expense-categories')
      .set(authHeader(token))
      .expect(200);

    // System categories seeded per plan: 6001-6010 (Delivery & Shipping, Office Supplies, etc.)
    expect(res.body.data.length).toBeGreaterThan(0);
    expect(res.body.data.every((row: any) => row.isSystem)).toBe(true);
  });

  it('creates and updates a tenant expense category', async () => {
    const created = await request(app.getHttpServer())
      .post('/api/v1/expense-categories')
      .set(authHeader(token))
      .send({ name: 'Custom Transport', description: 'Custom transport costs' })
      .expect(201);

    expect(created.body.name).toBe('Custom Transport');
    expect(created.body.isSystem).toBe(false);

    const updated = await request(app.getHttpServer())
      .patch(`/api/v1/expense-categories/${created.body.id}`)
      .set(authHeader(token))
      .send({ name: 'Office Utilities' })
      .expect(200);

    expect(updated.body.name).toBe('Office Utilities');
  });

  it('blocks deleting a system category', async () => {
    const systemCategory = await prisma.expenseCategory.findFirstOrThrow({
      where: { tenantId, isSystem: true },
    });

    await request(app.getHttpServer())
      .delete(`/api/v1/expense-categories/${systemCategory.id}`)
      .set(authHeader(token))
      .expect(400);
  });

  it('soft-deletes a tenant category when unused and blocks deletion after posted usage', async () => {
    const category = await prisma.expenseCategory.create({
      data: {
        tenantId,
        name: 'Snacks',
        description: 'Office snacks',
        createdBy: userId,
      },
    });

    await request(app.getHttpServer())
      .delete(`/api/v1/expense-categories/${category.id}`)
      .set(authHeader(token))
      .expect(200);

    const afterDelete = await prisma.expenseCategory.findUniqueOrThrow({ where: { id: category.id } });
    expect(afterDelete.status).toBe('INACTIVE');

    const categoryInUse = await prisma.expenseCategory.create({
      data: {
        tenantId,
        name: 'Travel',
        description: 'Business travel',
        createdBy: userId,
      },
    });
    const account = await createTestPaymentAccount(prisma, tenantId, userId);

    const expenseDraft = await request(app.getHttpServer())
      .post('/api/v1/expenses')
      .set(authHeader(token))
      .send({
        date: '2026-03-15',
        amount: 1800,
        expenseCategoryId: categoryInUse.id,
        paymentAccountId: account.id,
        description: 'Ride hailing',
      })
      .expect(201);

    await request(app.getHttpServer())
      .post(`/api/v1/expenses/${expenseDraft.body.id}/post`)
      .set(authHeader(token))
      .send({ idempotencyKey: '11111111-1111-1111-1111-111111111111' })
      .expect(200);

    await request(app.getHttpServer())
      .delete(`/api/v1/expense-categories/${categoryInUse.id}`)
      .set(authHeader(token))
      .expect(400);
  });
});
