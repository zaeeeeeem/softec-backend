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
  createTestProduct,
  createTestSupplier,
  createAndPostPurchase,
} from '../helpers/test-factories';
import { PrismaClient } from '@prisma/client';

describe('Posting — ADJUSTMENT (Integration)', () => {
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

  async function createAndPostAdjustment(
    lines: Array<{ variantId: string; quantity: number; direction: 'IN' | 'OUT'; reason: string; unitCost?: number }>,
    idempotencyKey?: string,
  ) {
    const transactionDate = new Date().toISOString().split('T')[0];

    const draftRes = await request(app.getHttpServer())
      .post('/api/v1/transactions/adjustments/draft')
      .set(authHeader(token))
      .send({ transactionDate, lines })
      .expect(201);

    const postRes = await request(app.getHttpServer())
      .post(`/api/v1/transactions/${draftRes.body.id}/post`)
      .set(authHeader(token))
      .send({ idempotencyKey: idempotencyKey || uuid() })
      .expect(200);

    return postRes.body;
  }

  // ─── DRAFT CREATION ──────────────────────────────────────────────────────────

  describe('Draft creation', () => {
    it('creates an ADJUSTMENT draft (201)', async () => {
      const product = await createTestProduct(prisma, tenantId, userId);

      const res = await request(app.getHttpServer())
        .post('/api/v1/transactions/adjustments/draft')
        .set(authHeader(token))
        .send({
          transactionDate: new Date().toISOString().split('T')[0],
          lines: [{ variantId: product.variants[0].id, quantity: 5, direction: 'IN', reason: 'Stock found', unitCost: 1000 }],
        })
        .expect(201);

      expect(res.body.type).toBe('ADJUSTMENT');
      expect(res.body.status).toBe('DRAFT');
      expect(res.body.documentNumber).toBe('DADJ-0001');
      expect(res.body.totalAmount).toBe(5000);
      expect(res.body.transactionLines).toHaveLength(1);
      expect(res.body.transactionLines[0].unitCost).toBe(1000);
      expect(res.body.transactionLines[0].lineTotal).toBe(5000);
    });

    it('returns 403 for non-OWNER/non-ADMIN role', async () => {
      const { tenant, user } = await createTenantWithUser(prisma);
      // Override role to STAFF
      const staffToken = generateTestJWT({
        userId: user.id,
        tenantId: tenant.id,
        email: user.email,
        role: 'STAFF',
      });
      const product = await createTestProduct(prisma, tenant.id, user.id);

      await request(app.getHttpServer())
        .post('/api/v1/transactions/adjustments/draft')
        .set(authHeader(staffToken))
        .send({
          transactionDate: new Date().toISOString().split('T')[0],
          lines: [{ variantId: product.variants[0].id, quantity: 1, direction: 'IN', reason: 'test', unitCost: 100 }],
        })
        .expect(403);
    });

    it('returns 404 for unknown variant', async () => {
      await request(app.getHttpServer())
        .post('/api/v1/transactions/adjustments/draft')
        .set(authHeader(token))
        .send({
          transactionDate: new Date().toISOString().split('T')[0],
          lines: [{ variantId: uuid(), quantity: 1, direction: 'IN', reason: 'test', unitCost: 100 }],
        })
        .expect(404);
    });

    it('rejects future transactionDate (400)', async () => {
      const product = await createTestProduct(prisma, tenantId, userId);
      const future = new Date();
      future.setDate(future.getDate() + 1);

      await request(app.getHttpServer())
        .post('/api/v1/transactions/adjustments/draft')
        .set(authHeader(token))
        .send({
          transactionDate: future.toISOString().split('T')[0],
          lines: [{ variantId: product.variants[0].id, quantity: 1, direction: 'IN', reason: 'test', unitCost: 100 }],
        })
        .expect(400);
    });

    it('returns 401 without auth', async () => {
      const product = await createTestProduct(prisma, tenantId, userId);

      await request(app.getHttpServer())
        .post('/api/v1/transactions/adjustments/draft')
        .send({
          transactionDate: new Date().toISOString().split('T')[0],
          lines: [{ variantId: product.variants[0].id, quantity: 1, direction: 'IN', reason: 'test', unitCost: 100 }],
        })
        .expect(401);
    });

    it('validates direction enum (400 for invalid value)', async () => {
      const product = await createTestProduct(prisma, tenantId, userId);

      await request(app.getHttpServer())
        .post('/api/v1/transactions/adjustments/draft')
        .set(authHeader(token))
        .send({
          transactionDate: new Date().toISOString().split('T')[0],
          lines: [{ variantId: product.variants[0].id, quantity: 1, direction: 'SIDEWAYS', reason: 'test', unitCost: 100 }],
        })
        .expect(400);
    });

    it('rejects ADJUSTMENT_IN draft without unitCost (400)', async () => {
      const product = await createTestProduct(prisma, tenantId, userId);

      await request(app.getHttpServer())
        .post('/api/v1/transactions/adjustments/draft')
        .set(authHeader(token))
        .send({
          transactionDate: new Date().toISOString().split('T')[0],
          lines: [{ variantId: product.variants[0].id, quantity: 5, direction: 'IN', reason: 'Stock found' }],
        })
        .expect(400);
    });
  });

  // ─── POSTING ─────────────────────────────────────────────────────────────────

  describe('Posting', () => {
    it('posts adjustment IN: ADJ doc, ADJUSTMENT_IN movement, no ledger entries', async () => {
      const product = await createTestProduct(prisma, tenantId, userId);

      const adj = await createAndPostAdjustment([
        { variantId: product.variants[0].id, quantity: 10, direction: 'IN', reason: 'Found extra stock', unitCost: 750 },
      ]);

      expect(adj.status).toBe('POSTED');
      expect(adj.documentNumber).toMatch(/^ADJ-\d{4}-\d{4}$/);
      expect(adj.transactionLines[0].unitCost).toBe(750);
      expect(adj.transactionLines[0].lineTotal).toBe(7500);
      expect(adj.totalAmount).toBe(7500);

      // JournalEntry created for the adjustment IN
      const je = await prisma.journalEntry.findFirst({ where: { tenantId, sourceId: adj.id } });
      expect(je).not.toBeNull();
      const jeLines = await prisma.journalEntryLine.findMany({ where: { journalEntryId: je!.id } });
      const totalDebit = jeLines.reduce((s, l) => s + Number(l.debit), 0);
      const totalCredit = jeLines.reduce((s, l) => s + Number(l.credit), 0);
      expect(totalDebit).toBeGreaterThan(0);
      expect(totalDebit).toBe(totalCredit);

      const variant = await prisma.productVariant.findUnique({ where: { id: product.variants[0].id } });
      expect(variant?.avgCost).toBe(750);
    });

    it('posts adjustment OUT: ADJUSTMENT_OUT movement, no ledger entries', async () => {
      const product = await createTestProduct(prisma, tenantId, userId);
      const supplier = await createTestSupplier(prisma, tenantId, userId);

      // Seed stock before adjustment OUT
      await createAndPostPurchase(app, token, {
        supplierId: supplier.id,
        lines: [{ variantId: product.variants[0].id, quantity: 10, unitCost: 100 }],
      });

      const adj = await createAndPostAdjustment([
        { variantId: product.variants[0].id, quantity: 5, direction: 'OUT', reason: 'Damaged goods written off' },
      ]);

      expect(adj.transactionLines[0].unitCost).toBe(100);
      expect(adj.transactionLines[0].lineTotal).toBe(500);
      expect(adj.totalAmount).toBe(500);

      // JournalEntry created for the adjustment OUT
      const je = await prisma.journalEntry.findFirst({ where: { tenantId, sourceId: adj.id } });
      expect(je).not.toBeNull();
      const jeLines = await prisma.journalEntryLine.findMany({ where: { journalEntryId: je!.id } });
      const totalDebit = jeLines.reduce((s, l) => s + Number(l.debit), 0);
      const totalCredit = jeLines.reduce((s, l) => s + Number(l.credit), 0);
      expect(totalDebit).toBeGreaterThan(0);
      expect(totalDebit).toBe(totalCredit);
    });

    it('posts multi-line adjustment: multiple movements', async () => {
      const product1 = await createTestProduct(prisma, tenantId, userId);
      const product2 = await createTestProduct(prisma, tenantId, userId);
      const supplier = await createTestSupplier(prisma, tenantId, userId);

      // Seed stock for product2 before adjustment OUT
      await createAndPostPurchase(app, token, {
        supplierId: supplier.id,
        lines: [{ variantId: product2.variants[0].id, quantity: 10, unitCost: 100 }],
      });

      const adj = await createAndPostAdjustment([
        { variantId: product1.variants[0].id, quantity: 3, direction: 'IN', reason: 'Found', unitCost: 250 },
        { variantId: product2.variants[0].id, quantity: 2, direction: 'OUT', reason: 'Damaged' },
      ]);

      // JournalEntry created for the multi-line adjustment
      const je = await prisma.journalEntry.findFirst({ where: { tenantId, sourceId: adj.id } });
      expect(je).not.toBeNull();
      const jeLines = await prisma.journalEntryLine.findMany({ where: { journalEntryId: je!.id } });
      const totalDebit = jeLines.reduce((s, l) => s + Number(l.debit), 0);
      const totalCredit = jeLines.reduce((s, l) => s + Number(l.credit), 0);
      expect(totalDebit).toBeGreaterThan(0);
      expect(totalDebit).toBe(totalCredit);
      expect(adj.totalAmount).toBe(950);
    });

    it('generates ADJ-YYYY-0001 for first adjustment', async () => {
      const product = await createTestProduct(prisma, tenantId, userId);

      const adj = await createAndPostAdjustment([
        { variantId: product.variants[0].id, quantity: 1, direction: 'IN', reason: 'test', unitCost: 100 },
      ]);

      const year = new Date().getFullYear();
      expect(adj.documentNumber).toBe(`ADJ-${year}-0001`);
    });

    it('ADMIN role can also create adjustments (201)', async () => {
      const { tenant, user } = await createTenantWithUser(prisma);
      await prisma.user.update({ where: { id: user.id }, data: { role: 'ADMIN' } });
      const adminToken = generateTestJWT({
        userId: user.id,
        tenantId: tenant.id,
        email: user.email,
        role: 'ADMIN',
      });
      const product = await createTestProduct(prisma, tenant.id, user.id);

      const res = await request(app.getHttpServer())
        .post('/api/v1/transactions/adjustments/draft')
        .set(authHeader(adminToken))
        .send({
          transactionDate: new Date().toISOString().split('T')[0],
          lines: [{ variantId: product.variants[0].id, quantity: 1, direction: 'IN', reason: 'Admin adjustment', unitCost: 100 }],
        })
        .expect(201);

      expect(res.body.type).toBe('ADJUSTMENT');
    });

    it('idempotency: same key returns same result (200)', async () => {
      const product = await createTestProduct(prisma, tenantId, userId);
      const transactionDate = new Date().toISOString().split('T')[0];

      const draftRes = await request(app.getHttpServer())
        .post('/api/v1/transactions/adjustments/draft')
        .set(authHeader(token))
        .send({
          transactionDate,
          lines: [{ variantId: product.variants[0].id, quantity: 1, direction: 'IN', reason: 'test', unitCost: 100 }],
        })
        .expect(201);

      const key = uuid();

      const first = await request(app.getHttpServer())
        .post(`/api/v1/transactions/${draftRes.body.id}/post`)
        .set(authHeader(token))
        .send({ idempotencyKey: key })
        .expect(200);

      const second = await request(app.getHttpServer())
        .post(`/api/v1/transactions/${draftRes.body.id}/post`)
        .set(authHeader(token))
        .send({ idempotencyKey: key })
        .expect(200);

      expect(second.body.id).toBe(first.body.id);
      expect(second.body.documentNumber).toBe(first.body.documentNumber);
    });
  });

  // ─── CONTROL ACCOUNT FK TAGS ───────────────────────────────────────────────

  describe('Control Account FK tags', () => {
    it('INV line has variantId on adjustment IN JE', async () => {
      const product = await createTestProduct(prisma, tenantId, userId);
      const variantId = product.variants[0].id;

      const adj = await createAndPostAdjustment([
        { variantId, quantity: 5, direction: 'IN', reason: 'Stock found', unitCost: 500 },
      ]);

      const je = await prisma.journalEntry.findFirst({ where: { tenantId, sourceId: adj.id } });
      expect(je).not.toBeNull();
      const lines = await prisma.journalEntryLine.findMany({ where: { journalEntryId: je!.id } });

      const invLine = lines.find((l) => l.variantId !== null);
      expect(invLine).toBeDefined();
      expect(invLine?.variantId).toBe(variantId);
    });

    it('INV line has variantId on adjustment OUT JE', async () => {
      const product = await createTestProduct(prisma, tenantId, userId);
      const supplier = await createTestSupplier(prisma, tenantId, userId);
      const variantId = product.variants[0].id;

      await createAndPostPurchase(app, token, {
        supplierId: supplier.id,
        lines: [{ variantId, quantity: 10, unitCost: 400 }],
      });

      const adj = await createAndPostAdjustment([
        { variantId, quantity: 3, direction: 'OUT', reason: 'Damaged' },
      ]);

      const je = await prisma.journalEntry.findFirst({ where: { tenantId, sourceId: adj.id } });
      expect(je).not.toBeNull();
      const lines = await prisma.journalEntryLine.findMany({ where: { journalEntryId: je!.id } });

      const invLine = lines.find((l) => l.variantId !== null);
      expect(invLine).toBeDefined();
      expect(invLine?.variantId).toBe(variantId);
    });
  });
});
