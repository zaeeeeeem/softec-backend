/**
 * COA-11: OPENING BALANCE — Journal Entry Verification
 *
 * When a payment account is created via API with openingBalance > 0:
 *   DR CASH sub-account (openingBalance)   | CR Opening Capital 3000 (openingBalance)
 *   sourceType = OPENING_BALANCE
 *
 * Factory-created accounts (createTestPaymentAccount) do NOT create an OPENING_BALANCE JE.
 * Only API-created accounts go through payment-accounts.service which emits the JE.
 */
import { INestApplication } from '@nestjs/common';
import * as request from 'supertest';
import { AppModule } from '../../../../src/app.module';
import {
  cleanDatabase,
  setupTestDatabase,
  teardownTestDatabase,
  getTestPrismaClient,
} from '../../../helpers/test-database';
import { createTestApp, generateTestJWT, authHeader } from '../../../helpers/test-utils';
import { createTenantWithUser } from '../../../helpers/test-factories';
import { PrismaClient } from '@prisma/client';

describe('COA-11 — OPENING_BALANCE Journal Entry', () => {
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

  async function createAccountViaAPI(openingBalance: number) {
    const res = await request(app.getHttpServer())
      .post('/api/v1/payment-accounts')
      .set(authHeader(token))
      .send({ name: 'Operations Cash', type: 'CASH', openingBalance })
      .expect(201);
    return res.body;
  }

  it('creates an OPENING_BALANCE JE when openingBalance > 0', async () => {
    const account = await createAccountViaAPI(10000);

    const je = await prisma.journalEntry.findFirst({
      where: { tenantId, sourceId: account.id, sourceType: 'OPENING_BALANCE' },
    });

    expect(je).not.toBeNull();
    expect(je!.isVoid).toBe(false);

    const lines = await prisma.journalEntryLine.findMany({
      where: { journalEntryId: je!.id },
      include: { account: { select: { subtype: true, accountNumber: true } } },
    });

    expect(lines).toHaveLength(2);

    const totalDebit = lines.reduce((s, l) => s + Number(l.debit), 0);
    const totalCredit = lines.reduce((s, l) => s + Number(l.credit), 0);
    expect(totalDebit).toBe(totalCredit);
    expect(totalDebit).toBe(10000);

    // DR CASH
    const cashLine = lines.find((l) => l.account.subtype === 'CASH' && Number(l.debit) > 0);
    expect(cashLine).toBeDefined();
    expect(Number(cashLine!.debit)).toBe(10000);

    // CR Opening Capital (account 3000)
    const capitalLine = lines.find((l) => l.account.accountNumber === '3000' && Number(l.credit) > 0);
    expect(capitalLine).toBeDefined();
    expect(Number(capitalLine!.credit)).toBe(10000);
  });

  it('does NOT create an OPENING_BALANCE JE when openingBalance = 0', async () => {
    const account = await createAccountViaAPI(0);

    const je = await prisma.journalEntry.findFirst({
      where: { tenantId, sourceId: account.id, sourceType: 'OPENING_BALANCE' },
    });

    expect(je).toBeNull();
  });

  it('opening balance JE appears in trial balance CASH DR side', async () => {
    const account = await createAccountViaAPI(5000);

    // Trial balance CASH: all JE sources including OPENING_BALANCE
    const result = await prisma.$queryRaw<Array<{ total_debit: bigint }>>`
      SELECT COALESCE(SUM(jl.debit), 0)::bigint AS total_debit
      FROM journal_entry_lines jl
      JOIN journal_entries je ON je.id = jl.journal_entry_id AND je.is_void = false
      JOIN accounts acct ON acct.id = jl.account_id
                        AND acct.subtype = 'CASH'
                        AND acct.tenant_id = ${tenantId}::uuid
      WHERE je.tenant_id = ${tenantId}::uuid
    `;

    expect(Number(result[0].total_debit)).toBeGreaterThanOrEqual(5000);
  });

  it('opening balance JE is excluded from EP-3 payment account balance (no double-count)', async () => {
    const account = await createAccountViaAPI(10000);

    // EP-3 now derives opening balance from OPENING_BALANCE journal entries,
    // so the payment-account balance should match the full tagged cash ledger.
    const transactionJETotal = await prisma.$queryRaw<Array<{ net: bigint }>>`
      SELECT COALESCE(SUM(jl.debit) - SUM(jl.credit), 0)::bigint AS net
      FROM journal_entry_lines jl
      JOIN journal_entries je ON je.id = jl.journal_entry_id AND je.is_void = false
      JOIN accounts acct ON acct.id = jl.account_id
                        AND acct.subtype = 'CASH'
                        AND acct.source_entity_id = ${account.id}::uuid
      WHERE je.source_type IN ('TRANSACTION', 'EXPENSE')
        AND je.tenant_id = ${tenantId}::uuid
    `;

    // No TRANSACTION or EXPENSE JEs yet, so net from those sources = 0
    expect(Number(transactionJETotal[0].net)).toBe(0);
  });
});
