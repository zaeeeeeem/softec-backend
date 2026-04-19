import { ConflictException, BadRequestException, NotFoundException } from '@nestjs/common';
import { PostingService } from '../../src/transactions/posting.service';
import { AccountsService } from '../../src/accounts/accounts.service';
import * as requestContext from '../../src/common/request-context';

// Mock getContext so OWNER role is available where needed
jest.spyOn(requestContext, 'getContext').mockReturnValue({
  requestId: 'test-req',
  tenantId: 'tenant-1',
  userId: 'user-1',
  userEmail: 'test@test.com',
  userRole: 'OWNER',
} as any);

// ─── Helpers ─────────────────────────────────────────────────────────────────

function makeTxn(overrides: Record<string, any> = {}) {
  return {
    id: 'txn-1',
    tenantId: 'tenant-1',
    type: 'PURCHASE',
    status: 'DRAFT',
    totalAmount: 5000,
    subtotal: 5000,
    discountTotal: 0,
    deliveryFee: 0,
    supplierId: 'supplier-1',
    customerId: null,
    fromPaymentAccountId: null,
    toPaymentAccountId: null,
    transactionDate: new Date('2026-02-01'),
    idempotencyKey: null,
    transactionLines: [
      {
        id: 'line-1',
        variantId: 'variant-1',
        quantity: 5,
        unitCost: 1000,
        unitPrice: 0,
        lineTotal: 5000,
        costTotal: 5000,
        sourceTransactionLineId: null,
        variant: { id: 'variant-1', avgCost: 0, size: 'M', product: { name: 'Test Product' } },
      },
    ],
    ...overrides,
  };
}

function makeTx(txn: any) {
  return {
    transaction: {
      findFirst: jest.fn().mockResolvedValue(txn),
      update: jest.fn().mockResolvedValue({ ...txn, status: 'POSTED' }),
    },
    transactionLine: {
      // Smart mock: return [] for the ADJUSTMENT stock query, actual lines otherwise
      findMany: jest.fn().mockImplementation((args: any) => {
        if (args?.where?.transaction?.type === 'ADJUSTMENT') return Promise.resolve([]);
        return Promise.resolve(txn?.transactionLines ?? []);
      }),
      update: jest.fn().mockResolvedValue({}),
    },
    productVariant: {
      findFirst: jest.fn().mockResolvedValue({ id: 'variant-1', avgCost: 1000, status: 'ACTIVE' }),
      update: jest.fn().mockResolvedValue({}),
    },
    journalEntry: {
      create: jest.fn().mockResolvedValue({ id: 'je-1' }),
    },
    journalEntryLine: {
      createMany: jest.fn().mockResolvedValue({ count: 2 }),
    },
    paymentAccount: {
      findFirst: jest.fn().mockResolvedValue({ id: 'acct-1', status: 'ACTIVE' }),
    },
    allocation: {
      create: jest.fn().mockResolvedValue({}),
      findMany: jest.fn().mockResolvedValue([]),
    },
    supplier: { findFirst: jest.fn().mockResolvedValue({ id: 'supplier-1', status: 'ACTIVE' }) },
    customer: { findFirst: jest.fn().mockResolvedValue(null) },
    $queryRaw: jest.fn().mockResolvedValue([{ stock: BigInt(0) }]),
    $executeRaw: jest.fn().mockResolvedValue([{ last_value: BigInt(1) }]),
  };
}

function makeMockAccounts() {
  return {
    byEntity: jest.fn().mockResolvedValue({ id: 'mock-account-id' }),
    byNumber: jest.fn().mockResolvedValue({ id: 'mock-sys-account-id' }),
  } as unknown as AccountsService;
}

function makePrisma(txn: any) {
  const tx = makeTx(txn);
  const prisma: any = {
    $transaction: jest.fn().mockImplementation((callback: any) => callback(tx)),
  };
  return { prisma, tx };
}

// ─── Tests ───────────────────────────────────────────────────────────────────

describe('PostingService (Unit)', () => {
  const dto = { idempotencyKey: 'key-1' };
  const tenantId = 'tenant-1';
  const userId = 'user-1';

  describe('post() — idempotency guards', () => {
    it('throws NotFoundException when transaction does not exist', async () => {
      const { prisma, tx } = makePrisma(null);
      tx.transaction.findFirst.mockResolvedValue(null);
      const service = new PostingService(prisma, makeMockAccounts());

      await expect(service.post('unknown-id', dto, tenantId, userId)).rejects.toThrow(
        NotFoundException,
      );
    });

    it('returns existing transaction when already POSTED with same idempotency key', async () => {
      const postedTxn = makeTxn({ status: 'POSTED', idempotencyKey: 'key-1' });
      const { prisma, tx } = makePrisma(postedTxn);
      tx.transaction.findFirst
        .mockResolvedValueOnce(postedTxn)  // initial check
        .mockResolvedValueOnce(postedTxn); // fetchFullTransaction
      const service = new PostingService(prisma, makeMockAccounts());

      const result = await service.post('txn-1', dto, tenantId, userId);
      expect(result).toMatchObject({ status: 'POSTED' });
    });

    it('throws ConflictException when already POSTED with different idempotency key', async () => {
      const postedTxn = makeTxn({ status: 'POSTED', idempotencyKey: 'other-key' });
      const { prisma } = makePrisma(postedTxn);
      const service = new PostingService(prisma, makeMockAccounts());

      await expect(service.post('txn-1', dto, tenantId, userId)).rejects.toThrow(ConflictException);
    });

    it('throws BadRequestException when transaction is not DRAFT', async () => {
      const voidedTxn = makeTxn({ status: 'VOIDED' });
      const { prisma } = makePrisma(voidedTxn);
      const service = new PostingService(prisma, makeMockAccounts());

      await expect(service.post('txn-1', dto, tenantId, userId)).rejects.toThrow(BadRequestException);
    });

    it('throws ConflictException when idempotency key used on different transaction', async () => {
      const txn = makeTxn();
      const { prisma, tx } = makePrisma(txn);
      tx.transaction.findFirst
        .mockResolvedValueOnce(txn)
        .mockResolvedValueOnce({ id: 'other-txn', status: 'POSTED' }); // key conflict check
      const service = new PostingService(prisma, makeMockAccounts());

      await expect(service.post('txn-1', dto, tenantId, userId)).rejects.toThrow(ConflictException);
    });

    it('throws BadRequestException when paidNow > 0 but no paymentAccountId', async () => {
      const txn = makeTxn();
      const { prisma, tx } = makePrisma(txn);
      tx.transaction.findFirst
        .mockResolvedValueOnce(txn)
        .mockResolvedValueOnce(null);
      const service = new PostingService(prisma, makeMockAccounts());

      await expect(
        service.post('txn-1', { idempotencyKey: 'key-1', paidNow: 500 }, tenantId, userId),
      ).rejects.toThrow(BadRequestException);
    });

    it('throws BadRequestException when paidNow exceeds totalAmount', async () => {
      const txn = makeTxn({ totalAmount: 5000 });
      const { prisma, tx } = makePrisma(txn);
      tx.transaction.findFirst
        .mockResolvedValueOnce(txn)
        .mockResolvedValueOnce(null);
      tx.paymentAccount.findFirst.mockResolvedValue({ id: 'acct-1', status: 'ACTIVE' });
      const service = new PostingService(prisma, makeMockAccounts());

      await expect(
        service.post('txn-1', { idempotencyKey: 'key-1', paidNow: 9999, paymentAccountId: 'acct-1' }, tenantId, userId),
      ).rejects.toThrow(BadRequestException);
    });
  });

  describe('post() — PURCHASE journal entry creation', () => {
    async function postPurchase(txnOverrides = {}, dtoOverrides = {}) {
      const txn = makeTxn({ type: 'PURCHASE', ...txnOverrides });
      const { prisma, tx } = makePrisma(txn);
      tx.transaction.findFirst
        .mockResolvedValueOnce(txn)
        .mockResolvedValueOnce(null)  // no key conflict
        .mockResolvedValueOnce(txn);  // fetchFullTransaction
      tx.$queryRaw
        .mockResolvedValueOnce([{ stock: BigInt(0) }])      // preStock for variant
        .mockResolvedValueOnce([{ last_value: BigInt(1) }]); // document sequence
      const service = new PostingService(prisma, makeMockAccounts());
      await service.post('txn-1', { idempotencyKey: 'key-1', ...dtoOverrides }, tenantId, userId);
      return tx;
    }

    it('creates a JournalEntry for the purchase invoice', async () => {
      const tx = await postPurchase();
      expect(tx.journalEntry.create).toHaveBeenCalledTimes(1);
      expect(tx.journalEntry.create).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({ sourceType: 'TRANSACTION', sourceId: 'txn-1', isVoid: false }),
        }),
      );
    });

    it('updates variant avgCost: preStock=0, qty=5, cost=1000 → avgCost=1000', async () => {
      const tx = await postPurchase();
      expect(tx.productVariant.update).toHaveBeenCalledWith(
        expect.objectContaining({ data: { avgCost: 1000 } }),
      );
    });

    it('creates JE lines (INV debit + AP credit) when paidNow = 0', async () => {
      const tx = await postPurchase();
      expect(tx.journalEntryLine.createMany).toHaveBeenCalledTimes(1);
      const lines: any[] = tx.journalEntryLine.createMany.mock.calls[0][0].data;
      const debits = lines.filter((l) => l.debit > 0);
      const credits = lines.filter((l) => l.credit > 0);
      expect(debits).toHaveLength(1);  // INV
      expect(credits).toHaveLength(1); // AP
      expect(debits[0].debit).toBe(5000);
      expect(credits[0].credit).toBe(5000);
      // FK tags: INV line tagged with variantId, AP line tagged with supplierId
      expect(debits[0].variantId).toBe('variant-1');
      expect(credits[0].supplierId).toBe('supplier-1');
    });

    it('adds AP debit and CASH credit lines to JE when paidNow > 0', async () => {
      const tx = await postPurchase({}, { paidNow: 2000, paymentAccountId: 'acct-1' });
      expect(tx.journalEntry.create).toHaveBeenCalledTimes(1); // single JE with all entries
      const lines: any[] = tx.journalEntryLine.createMany.mock.calls[0][0].data;
      const debits = lines.filter((l) => l.debit > 0).map((l) => l.debit).sort((a, b) => a - b);
      const credits = lines.filter((l) => l.credit > 0).map((l) => l.credit).sort((a, b) => a - b);
      // DR: INV=5000, AP=2000 (payment portion)
      // CR: AP=5000 (invoice), CASH=2000
      expect(debits).toContain(5000); // INV
      expect(debits).toContain(2000); // AP payment
      expect(credits).toContain(5000); // AP invoice
      expect(credits).toContain(2000); // CASH
      // FK tags: CASH line (credit=2000) tagged with paymentAccountId
      const cashLine = lines.find((l) => l.credit === 2000);
      expect(cashLine?.paymentAccountId).toBe('acct-1');
    });

    it('creates an allocation when paidNow > 0', async () => {
      const tx = await postPurchase({}, { paidNow: 2000, paymentAccountId: 'acct-1' });
      expect(tx.allocation.create).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({ amountApplied: 2000, paymentTransactionId: 'txn-1' }),
        }),
      );
    });
  });

  describe('post() — SALE journal entry creation', () => {
    async function postSale(dtoOverrides = {}) {
      const txn = makeTxn({
        type: 'SALE',
        customerId: 'customer-1',
        supplierId: null,
        transactionLines: [
          {
            id: 'line-1',
            variantId: 'variant-1',
            quantity: 3,
            unitCost: 0,
            unitPrice: 1500,
            lineTotal: 4500,
            costTotal: 4500,
            sourceTransactionLineId: null,
            variant: { id: 'variant-1', avgCost: 1000, size: 'M', product: { name: 'Product' } },
          },
        ],
        totalAmount: 4500,
      });
      const { prisma, tx } = makePrisma(txn);
      tx.transaction.findFirst
        .mockResolvedValueOnce(txn)
        .mockResolvedValueOnce(null)
        .mockResolvedValueOnce(txn);
      tx.$queryRaw
        .mockResolvedValueOnce([{ stock: BigInt(10) }])   // stock check
        .mockResolvedValueOnce([{ last_value: BigInt(1) }]); // document sequence
      const service = new PostingService(prisma, makeMockAccounts());
      await service.post('txn-1', { idempotencyKey: 'key-1', ...dtoOverrides }, tenantId, userId);
      return tx;
    }

    it('creates a JournalEntry for the sale invoice', async () => {
      const tx = await postSale();
      expect(tx.journalEntry.create).toHaveBeenCalledTimes(1);
      expect(tx.journalEntry.create).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({ sourceType: 'TRANSACTION', isVoid: false }),
        }),
      );
    });

    it('creates JE with AR debit, INV credit, COGS debit, Revenue credit', async () => {
      const tx = await postSale();
      const lines: any[] = tx.journalEntryLine.createMany.mock.calls[0][0].data;
      // AR debit = totalAmount = 4500
      // INV credit = qty * avgCost = 3 * 1000 = 3000
      // COGS debit = 3000
      // Revenue credit = 4500
      const debitAmounts = lines.filter((l) => l.debit > 0).map((l) => l.debit).sort((a, b) => a - b);
      const creditAmounts = lines.filter((l) => l.credit > 0).map((l) => l.credit).sort((a, b) => a - b);
      expect(debitAmounts).toContain(4500); // AR
      expect(debitAmounts).toContain(3000); // COGS
      expect(creditAmounts).toContain(3000); // INV
      expect(creditAmounts).toContain(4500); // Revenue
      // FK tags: AR line (debit=4500) tagged with customerId, INV line (credit=3000) tagged with variantId
      const arLine = lines.find((l) => l.debit === 4500);
      const invLine = lines.find((l) => l.credit === 3000);
      expect(arLine?.customerId).toBe('customer-1');
      expect(invLine?.variantId).toBe('variant-1');
    });
  });

  describe('post() — INTERNAL_TRANSFER journal entry creation', () => {
    it('creates a single JE with CASH DR (to) and CASH CR (from), no ledger/payment entries', async () => {
      const txn = makeTxn({
        type: 'INTERNAL_TRANSFER',
        supplierId: null,
        customerId: null,
        fromPaymentAccountId: 'acct-from',
        toPaymentAccountId: 'acct-to',
        totalAmount: 3000,
        transactionLines: [],
      });
      const { prisma, tx } = makePrisma(txn);
      tx.transaction.findFirst
        .mockResolvedValueOnce(txn)
        .mockResolvedValueOnce(null)
        .mockResolvedValueOnce(txn);
      tx.$queryRaw.mockResolvedValueOnce([{ last_value: BigInt(1) }]); // document sequence
      tx.paymentAccount.findFirst
        .mockResolvedValueOnce({ id: 'acct-from', status: 'ACTIVE' })
        .mockResolvedValueOnce({ id: 'acct-to', status: 'ACTIVE' });
      const service = new PostingService(prisma, makeMockAccounts());

      await service.post('txn-1', dto, tenantId, userId);

      expect(tx.journalEntry.create).toHaveBeenCalledTimes(1);
      const lines: any[] = tx.journalEntryLine.createMany.mock.calls[0][0].data;
      expect(lines).toHaveLength(2);
      const debitLine = lines.find((l) => l.debit === 3000);
      const creditLine = lines.find((l) => l.credit === 3000);
      expect(debitLine).toBeDefined();
      expect(creditLine).toBeDefined();
      // FK tags: each CASH line tagged with its respective paymentAccountId
      expect(debitLine?.paymentAccountId).toBe('acct-to');
      expect(creditLine?.paymentAccountId).toBe('acct-from');
    });
  });

  describe('post() — ADJUSTMENT journal entry creation', () => {
    it('creates JE with INV debit and InventoryGain credit for ADJUSTMENT_IN, updates avgCost and line totals', async () => {
      const txn = makeTxn({
        type: 'ADJUSTMENT',
        supplierId: null,
        totalAmount: 0,
        transactionLines: [
          {
            id: 'line-1',
            variantId: 'variant-1',
            quantity: 5,
            unitCost: 0,
            lineTotal: 0,
            costTotal: 0,
            description: JSON.stringify({ direction: 'IN', reason: 'Stock count', unitCost: 600 }),
            sourceTransactionLineId: null,
            variant: { id: 'variant-1', avgCost: 1000, size: 'M', product: { name: 'P' } },
          },
        ],
      });
      const { prisma, tx } = makePrisma(txn);
      tx.transaction.findFirst
        .mockResolvedValueOnce(txn)
        .mockResolvedValueOnce(null)
        .mockResolvedValueOnce(txn);
      tx.$queryRaw
        .mockResolvedValueOnce([{ stock: BigInt(10) }])    // preStock for avgCost
        .mockResolvedValueOnce([{ last_value: BigInt(1) }]); // document sequence
      const service = new PostingService(prisma, makeMockAccounts());

      await service.post('txn-1', dto, tenantId, userId);

      // JE created
      expect(tx.journalEntry.create).toHaveBeenCalledTimes(1);
      const lines: any[] = tx.journalEntryLine.createMany.mock.calls[0][0].data;
      // INV debit = 5 * 600 = 3000, InventoryGain credit = 3000
      const debitLine = lines.find((l) => l.debit === 3000);
      const creditLine = lines.find((l) => l.credit === 3000);
      expect(debitLine).toBeDefined();
      expect(creditLine).toBeDefined();
      // FK tag: INV line (debit) tagged with variantId
      expect(debitLine?.variantId).toBe('variant-1');

      // avgCost: round((10*1000 + 5*600) / 15) = round(866.67) = 867
      expect(tx.productVariant.update).toHaveBeenCalledWith(
        expect.objectContaining({ data: { avgCost: 867 } }),
      );

      // line totals updated
      expect(tx.transactionLine.update).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({ unitCost: 600, lineTotal: 3000, costTotal: 3000 }),
        }),
      );

      // transaction total updated
      expect(tx.transaction.update).toHaveBeenLastCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({ subtotal: 3000, totalAmount: 3000 }),
        }),
      );
    });
  });
});
