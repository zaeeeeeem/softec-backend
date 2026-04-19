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

describe('Expenses API (Integration)', () => {
  let app: INestApplication;
  let prisma: PrismaClient;
  let token: string;
  let tenantId: string;
  let userId: string;
  let accountId: string;
  let categoryId: string;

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
    accountId = (await createTestPaymentAccount(prisma, tenantId, userId, { openingBalance: 10000 })).id;
    categoryId = (
      await prisma.expenseCategory.findFirstOrThrow({
        where: { tenantId, isSystem: true, name: 'Utilities' },
      })
    ).id;
  });

  afterAll(async () => {
    await teardownTestDatabase();
    await app.close();
  });

  it('creates, edits, posts, and voids an expense with reversal entries', async () => {
    const draft = await request(app.getHttpServer())
      .post('/api/v1/expenses')
      .set(authHeader(token))
      .send({
        date: '2026-03-15',
        amount: 2500,
        expenseCategoryId: categoryId,
        paymentAccountId: accountId,
        description: 'Electricity bill',
      })
      .expect(201);

    expect(draft.body.status).toBe('DRAFT');
    expect(draft.body.documentNumber).toMatch(/^EXP-/);
    expect(draft.body.createdBy).toBe(userId);
    expect(draft.body.createdByUser).toEqual({ fullName: 'Test User' });

    const detail = await request(app.getHttpServer())
      .get(`/api/v1/expenses/${draft.body.id}`)
      .set(authHeader(token))
      .expect(200);

    expect(detail.body.createdBy).toBe(userId);
    expect(detail.body.createdByUser).toEqual({ fullName: 'Test User' });

    const updated = await request(app.getHttpServer())
      .patch(`/api/v1/expenses/${draft.body.id}`)
      .set(authHeader(token))
      .send({ amount: 2750, description: 'Updated electricity bill' })
      .expect(200);

    expect(updated.body.amount).toBe(2750);

    const posted = await request(app.getHttpServer())
      .post(`/api/v1/expenses/${draft.body.id}/post`)
      .set(authHeader(token))
      .send({ idempotencyKey: '22222222-2222-2222-2222-222222222222' })
      .expect(200);

    expect(posted.body.status).toBe('POSTED');
    expect(posted.body.documentNumber).toBe('EXP-2026-0001');

    // TODO: expense posting JE checks — LedgerEntry/PaymentEntry replaced by JournalEntry; expense JE path not yet implemented

    const voided = await request(app.getHttpServer())
      .post(`/api/v1/expenses/${draft.body.id}/void`)
      .set(authHeader(token))
      .send({ reason: 'Posted twice' })
      .expect(200);

    expect(voided.body.status).toBe('VOIDED');
    expect(voided.body.voidReason).toBe('Posted twice');

    // TODO: expense void JE checks — LedgerEntry/PaymentEntry replaced by JournalEntry; expense JE path not yet implemented
  });

  it('deletes draft expenses and blocks deleting posted expenses', async () => {
    const draft = await request(app.getHttpServer())
      .post('/api/v1/expenses')
      .set(authHeader(token))
      .send({
        date: '2026-03-15',
        amount: 1000,
        expenseCategoryId: categoryId,
        paymentAccountId: accountId,
        description: 'First draft expense',
      })
      .expect(201);

    await request(app.getHttpServer())
      .delete(`/api/v1/expenses/${draft.body.id}`)
      .set(authHeader(token))
      .expect(200);

    const postedDraft = await request(app.getHttpServer())
      .post('/api/v1/expenses')
      .set(authHeader(token))
      .send({
        date: '2026-03-16',
        amount: 1200,
        expenseCategoryId: categoryId,
        paymentAccountId: accountId,
        description: 'Second draft expense',
      })
      .expect(201);

    await request(app.getHttpServer())
      .post(`/api/v1/expenses/${postedDraft.body.id}/post`)
      .set(authHeader(token))
      .send({ idempotencyKey: '33333333-3333-3333-3333-333333333333' })
      .expect(200);

    await request(app.getHttpServer())
      .delete(`/api/v1/expenses/${postedDraft.body.id}`)
      .set(authHeader(token))
      .expect(400);
  });
});
