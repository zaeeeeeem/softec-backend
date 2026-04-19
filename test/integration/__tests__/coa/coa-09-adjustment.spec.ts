/**
 * COA-09: ADJUSTMENT — Journal Entry Verification
 *
 * IN:  DR INV (lineTotal)   | CR InventoryGain 4200 (lineTotal)
 * OUT: DR COGS 5000         | CR INV (lineTotal at avgCost)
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
  createTestProduct,
  createTestSupplier,
  createAndPostPurchase,
} from '../../../helpers/test-factories';
import { PrismaClient } from '@prisma/client';

describe('COA-09 — ADJUSTMENT Journal Entry', () => {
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
  ) {
    const draftRes = await request(app.getHttpServer())
      .post('/api/v1/transactions/adjustments/draft')
      .set(authHeader(token))
      .send({
        transactionDate: new Date().toISOString().split('T')[0],
        lines,
      })
      .expect(201);

    const postRes = await request(app.getHttpServer())
      .post(`/api/v1/transactions/${draftRes.body.id}/post`)
      .set(authHeader(token))
      .send({ idempotencyKey: uuid() })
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

  describe('ADJUSTMENT IN', () => {
    it('creates a balanced JE — DR INV, CR InventoryGain 4200', async () => {
      const product = await createTestProduct(prisma, tenantId, userId);

      // 5 units at unitCost 1000 → lineTotal = 5000
      const txn = await createAndPostAdjustment([
        { variantId: product.variants[0].id, quantity: 5, direction: 'IN', reason: 'Stock found', unitCost: 1000 },
      ]);

      const { je, lines } = await getJELines(txn.id);

      expect(je.sourceType).toBe('TRANSACTION');
      expect(je.isVoid).toBe(false);
      expect(lines).toHaveLength(2);

      const totalDebit = lines.reduce((s, l) => s + Number(l.debit), 0);
      const totalCredit = lines.reduce((s, l) => s + Number(l.credit), 0);
      expect(totalDebit).toBe(totalCredit);
      expect(totalDebit).toBe(5000);

      const invLine = lines.find((l) => l.account.subtype === 'INVENTORY' && Number(l.debit) > 0);
      expect(invLine).toBeDefined();
      expect(Number(invLine!.debit)).toBe(5000);

      const gainLine = lines.find((l) => l.account.accountNumber === '4200');
      expect(gainLine).toBeDefined();
      expect(Number(gainLine!.credit)).toBe(5000);
    });

    it('updates variant avgCost after IN adjustment', async () => {
      const product = await createTestProduct(prisma, tenantId, userId);
      const variantId = product.variants[0].id;

      await createAndPostAdjustment([
        { variantId, quantity: 4, direction: 'IN', reason: 'Initial stock', unitCost: 800 },
      ]);

      const variant = await prisma.productVariant.findFirstOrThrow({ where: { id: variantId } });
      // New avgCost = (0 × 0 + 4 × 800) / (0 + 4) = 800
      expect(variant.avgCost).toBe(800);
    });
  });

  describe('ADJUSTMENT OUT', () => {
    it('creates a balanced JE — DR COGS, CR INV', async () => {
      const supplier = await createTestSupplier(prisma, tenantId, userId);
      const product = await createTestProduct(prisma, tenantId, userId);

      // First stock up: 10 × 600 = 6000 (avgCost = 600)
      await createAndPostPurchase(app, token, {
        supplierId: supplier.id,
        lines: [{ variantId: product.variants[0].id, quantity: 10, unitCost: 600 }],
      });

      // OUT adjustment: 3 units (lineTotal = 3 × 600 = 1800 at avgCost)
      const txn = await createAndPostAdjustment([
        { variantId: product.variants[0].id, quantity: 3, direction: 'OUT', reason: 'Damaged' },
      ]);

      const { je, lines } = await getJELines(txn.id);

      expect(je.sourceType).toBe('TRANSACTION');
      expect(lines).toHaveLength(2);

      const totalDebit = lines.reduce((s, l) => s + Number(l.debit), 0);
      const totalCredit = lines.reduce((s, l) => s + Number(l.credit), 0);
      expect(totalDebit).toBe(totalCredit);
      expect(totalDebit).toBe(1800); // 3 × 600

      const cogsLine = lines.find((l) => l.account.accountNumber === '5000' && Number(l.debit) > 0);
      expect(cogsLine).toBeDefined();
      expect(Number(cogsLine!.debit)).toBe(1800);

      const invLine = lines.find((l) => l.account.subtype === 'INVENTORY' && Number(l.credit) > 0);
      expect(invLine).toBeDefined();
      expect(Number(invLine!.credit)).toBe(1800);
    });
  });

  it('JE entryNumber matches the adjustment documentNumber', async () => {
    const product = await createTestProduct(prisma, tenantId, userId);

    const txn = await createAndPostAdjustment([
      { variantId: product.variants[0].id, quantity: 2, direction: 'IN', reason: 'Test', unitCost: 500 },
    ]);

    const je = await prisma.journalEntry.findFirstOrThrow({ where: { sourceId: txn.id, tenantId } });
    expect(je.entryNumber).toBe(txn.documentNumber);
  });
});
