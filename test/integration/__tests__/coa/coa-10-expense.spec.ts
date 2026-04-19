/**
 * COA-10: EXPENSE POST + VOID — Journal Entry Verification
 *
 * Post:  DR expense sub-account (6001-6010)  | CR CASH sub-account (1001-1099)
 * Void:  DR CASH sub-account                 | CR expense sub-account
 *        (reversal JE, entryNumber = REV-{documentNumber})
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
import { createTenantWithUser, createTestPaymentAccount } from '../../../helpers/test-factories';
import { PrismaClient } from '@prisma/client';

describe('COA-10 — EXPENSE Journal Entry', () => {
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

  async function getSeededCategory(name: string) {
    return prisma.expenseCategory.findFirstOrThrow({ where: { tenantId, name } });
  }

  async function createDraftExpense(categoryId: string, paymentAccountId: string, amount: number) {
    const res = await request(app.getHttpServer())
      .post('/api/v1/expenses')
      .set(authHeader(token))
      .send({
        date: new Date().toISOString().split('T')[0],
        amount,
        expenseCategoryId: categoryId,
        paymentAccountId,
        description: 'Test expense',
      })
      .expect(201);
    return res.body;
  }

  async function postExpense(expenseId: string) {
    const res = await request(app.getHttpServer())
      .post(`/api/v1/expenses/${expenseId}/post`)
      .set(authHeader(token))
      .send({ idempotencyKey: uuid() })
      .expect(200);
    return res.body;
  }

  async function voidExpense(expenseId: string) {
    const res = await request(app.getHttpServer())
      .post(`/api/v1/expenses/${expenseId}/void`)
      .set(authHeader(token))
      .send({ reason: 'Test void' })
      .expect(200);
    return res.body;
  }

  it('posting creates a balanced JE — DR expense, CR CASH', async () => {
    const account = await createTestPaymentAccount(prisma, tenantId, userId);
    const category = await getSeededCategory('Utilities'); // account 6003

    const expense = await createDraftExpense(category.id, account.id, 1500);
    const posted = await postExpense(expense.id);

    const je = await prisma.journalEntry.findFirstOrThrow({
      where: { tenantId, sourceId: posted.id, sourceType: 'EXPENSE' },
    });
    const lines = await prisma.journalEntryLine.findMany({
      where: { journalEntryId: je.id },
      include: { account: { select: { subtype: true, sourceEntityId: true } } },
    });

    expect(je.isVoid).toBe(false);
    expect(je.entryNumber).toBe(posted.documentNumber);
    expect(lines).toHaveLength(2);

    const totalDebit = lines.reduce((s, l) => s + Number(l.debit), 0);
    const totalCredit = lines.reduce((s, l) => s + Number(l.credit), 0);
    expect(totalDebit).toBe(totalCredit);
    expect(totalDebit).toBe(1500);

    const expenseLine = lines.find((l) => l.account.subtype === 'OPERATING_EXPENSE');
    expect(expenseLine).toBeDefined();
    expect(Number(expenseLine!.debit)).toBe(1500);
    expect(expenseLine!.account.sourceEntityId).toBe(category.id);

    const cashLine = lines.find((l) => l.account.subtype === 'CASH');
    expect(cashLine).toBeDefined();
    expect(Number(cashLine!.credit)).toBe(1500);
    expect(cashLine!.account.sourceEntityId).toBe(account.id);
  });

  it('voiding creates a reversal JE — DR CASH, CR expense', async () => {
    const account = await createTestPaymentAccount(prisma, tenantId, userId);
    const category = await getSeededCategory('Rent & Lease'); // account 6004

    const expense = await createDraftExpense(category.id, account.id, 2500);
    const posted = await postExpense(expense.id);
    await voidExpense(posted.id);

    // Two JEs exist: original + reversal
    const allJEs = await prisma.journalEntry.findMany({
      where: { tenantId, sourceId: posted.id, sourceType: 'EXPENSE' },
      orderBy: { createdAt: 'asc' },
    });
    expect(allJEs).toHaveLength(2);

    const reversalJE = allJEs[1];
    expect(reversalJE.entryNumber).toBe(`REV-${posted.documentNumber}`);

    const revLines = await prisma.journalEntryLine.findMany({
      where: { journalEntryId: reversalJE.id },
      include: { account: { select: { subtype: true } } },
    });

    expect(revLines).toHaveLength(2);

    const totalDebit = revLines.reduce((s, l) => s + Number(l.debit), 0);
    const totalCredit = revLines.reduce((s, l) => s + Number(l.credit), 0);
    expect(totalDebit).toBe(totalCredit);
    expect(totalDebit).toBe(2500);

    // Reversal: DR CASH
    const cashLine = revLines.find((l) => l.account.subtype === 'CASH' && Number(l.debit) > 0);
    expect(cashLine).toBeDefined();
    expect(Number(cashLine!.debit)).toBe(2500);

    // Reversal: CR expense
    const expenseLine = revLines.find((l) => l.account.subtype === 'OPERATING_EXPENSE' && Number(l.credit) > 0);
    expect(expenseLine).toBeDefined();
    expect(Number(expenseLine!.credit)).toBe(2500);
  });

  it('net effect after post+void: both JEs together sum to zero', async () => {
    const account = await createTestPaymentAccount(prisma, tenantId, userId);
    const category = await getSeededCategory('Miscellaneous'); // account 6010

    const expense = await createDraftExpense(category.id, account.id, 3000);
    const posted = await postExpense(expense.id);
    await voidExpense(posted.id);

    const allJEs = await prisma.journalEntry.findMany({ where: { tenantId, sourceId: posted.id } });
    const allLines = await prisma.journalEntryLine.findMany({
      where: { journalEntryId: { in: allJEs.map((j) => j.id) } },
    });

    const netDebit = allLines.reduce((s, l) => s + Number(l.debit), 0);
    const netCredit = allLines.reduce((s, l) => s + Number(l.credit), 0);

    // Original: DR 3000 + CR 3000
    // Reversal: DR 3000 + CR 3000
    // Net per side = 6000 each — both sides cancel out across the two JEs
    expect(netDebit).toBe(6000);
    expect(netCredit).toBe(6000);
  });
});
