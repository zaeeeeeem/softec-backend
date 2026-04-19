/**
 * COA-08: INTERNAL_TRANSFER — Journal Entry Verification
 *
 * DR CASH (toAccount)    | CR CASH (fromAccount)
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
  createTestPaymentAccount,
} from '../../../helpers/test-factories';
import { PrismaClient } from '@prisma/client';

describe('COA-08 — INTERNAL_TRANSFER Journal Entry', () => {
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

  async function createAndPostTransfer(fromAccountId: string, toAccountId: string, amount: number) {
    const draftRes = await request(app.getHttpServer())
      .post('/api/v1/transactions/internal-transfers/draft')
      .set(authHeader(token))
      .send({
        fromPaymentAccountId: fromAccountId,
        toPaymentAccountId: toAccountId,
        amount,
        transactionDate: new Date().toISOString().split('T')[0],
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
      include: { account: { select: { subtype: true, sourceEntityId: true } } },
    });
    return { je, lines };
  }

  it('creates a balanced JE — DR CASH(to), CR CASH(from)', async () => {
    const fromAccount = await createTestPaymentAccount(prisma, tenantId, userId, { name: 'Main Cash' });
    const toAccount = await createTestPaymentAccount(prisma, tenantId, userId, { name: 'Petty Cash' });

    const txn = await createAndPostTransfer(fromAccount.id, toAccount.id, 2000);
    const { je, lines } = await getJELines(txn.id);

    expect(je.sourceType).toBe('TRANSACTION');
    expect(je.isVoid).toBe(false);
    expect(lines).toHaveLength(2);

    const totalDebit = lines.reduce((s, l) => s + Number(l.debit), 0);
    const totalCredit = lines.reduce((s, l) => s + Number(l.credit), 0);
    expect(totalDebit).toBe(totalCredit);
    expect(totalDebit).toBe(2000);

    // Both lines are CASH subtype
    expect(lines.every((l) => l.account.subtype === 'CASH')).toBe(true);

    // DR line → toAccount's sub-account
    const drLine = lines.find((l) => Number(l.debit) > 0);
    expect(drLine).toBeDefined();
    expect(drLine!.account.sourceEntityId).toBe(toAccount.id);
    expect(Number(drLine!.debit)).toBe(2000);

    // CR line → fromAccount's sub-account
    const crLine = lines.find((l) => Number(l.credit) > 0);
    expect(crLine).toBeDefined();
    expect(crLine!.account.sourceEntityId).toBe(fromAccount.id);
    expect(Number(crLine!.credit)).toBe(2000);
  });

  it('JE entryNumber matches the transaction documentNumber', async () => {
    const fromAccount = await createTestPaymentAccount(prisma, tenantId, userId);
    const toAccount = await createTestPaymentAccount(prisma, tenantId, userId);

    const txn = await createAndPostTransfer(fromAccount.id, toAccount.id, 500);
    const je = await prisma.journalEntry.findFirstOrThrow({ where: { sourceId: txn.id, tenantId } });
    expect(je.entryNumber).toBe(txn.documentNumber);
  });

  it('transfer does not affect INV or AP or AR accounts', async () => {
    const fromAccount = await createTestPaymentAccount(prisma, tenantId, userId);
    const toAccount = await createTestPaymentAccount(prisma, tenantId, userId);

    const txn = await createAndPostTransfer(fromAccount.id, toAccount.id, 1000);
    const je = await prisma.journalEntry.findFirstOrThrow({ where: { sourceId: txn.id, tenantId } });
    const lines = await prisma.journalEntryLine.findMany({
      where: { journalEntryId: je.id },
      include: { account: { select: { subtype: true } } },
    });

    const invalidSubtypes = ['ACCOUNTS_PAYABLE', 'ACCOUNTS_RECEIVABLE', 'INVENTORY'];
    const hasInvalidLine = lines.some((l) => invalidSubtypes.includes(l.account.subtype ?? ''));
    expect(hasInvalidLine).toBe(false);
  });
});
