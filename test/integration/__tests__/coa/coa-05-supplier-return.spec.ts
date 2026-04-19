/**
 * COA-05: SUPPLIER_RETURN — Journal Entry Verification
 *
 * DR AP (supplier)     | CR INV per line (lineTotal)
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
  createAndPostPurchase,
  createAndPostSupplierReturn,
} from '../../../helpers/test-factories';
import { PrismaClient } from '@prisma/client';

describe('COA-05 — SUPPLIER_RETURN Journal Entry', () => {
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

  it('creates a balanced JE — DR AP, CR INV', async () => {
    const supplier = await createTestSupplier(prisma, tenantId, userId);
    const product = await createTestProduct(prisma, tenantId, userId);

    // Purchase 10 × 500 = 5000
    const purchase = await createAndPostPurchase(app, token, {
      supplierId: supplier.id,
      lines: [{ variantId: product.variants[0].id, quantity: 10, unitCost: 500 }],
    });

    const sourceLineId = purchase.transactionLines[0].id;

    // Return 3 units → lineTotal = 3 × 500 = 1500
    const ret = await createAndPostSupplierReturn(app, token, {
      supplierId: supplier.id,
      lines: [{ sourceTransactionLineId: sourceLineId, quantity: 3 }],
    });

    const { je, lines } = await getJELines(ret.id);

    expect(je.sourceType).toBe('TRANSACTION');
    expect(je.isVoid).toBe(false);
    expect(lines).toHaveLength(2);

    const totalDebit = lines.reduce((s, l) => s + Number(l.debit), 0);
    const totalCredit = lines.reduce((s, l) => s + Number(l.credit), 0);
    expect(totalDebit).toBe(totalCredit);
    expect(totalDebit).toBe(1500);

    const apLine = lines.find((l) => l.account.subtype === 'ACCOUNTS_PAYABLE');
    expect(apLine).toBeDefined();
    expect(Number(apLine!.debit)).toBe(1500);
    expect(Number(apLine!.credit)).toBe(0);

    const invLine = lines.find((l) => l.account.subtype === 'INVENTORY');
    expect(invLine).toBeDefined();
    expect(Number(invLine!.credit)).toBe(1500);
    expect(Number(invLine!.debit)).toBe(0);
  });

  it('JE entryNumber matches the return documentNumber', async () => {
    const supplier = await createTestSupplier(prisma, tenantId, userId);
    const product = await createTestProduct(prisma, tenantId, userId);

    const purchase = await createAndPostPurchase(app, token, {
      supplierId: supplier.id,
      lines: [{ variantId: product.variants[0].id, quantity: 5, unitCost: 200 }],
    });

    const ret = await createAndPostSupplierReturn(app, token, {
      supplierId: supplier.id,
      lines: [{ sourceTransactionLineId: purchase.transactionLines[0].id, quantity: 2 }],
    });

    const je = await prisma.journalEntry.findFirstOrThrow({ where: { sourceId: ret.id, tenantId } });
    expect(je.entryNumber).toBe(ret.documentNumber);
  });
});
