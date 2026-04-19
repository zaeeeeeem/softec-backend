import { Prisma } from '@prisma/client';

interface SystemAccountDef {
  accountNumber: string;
  name: string;
  type: string;
  subtype: string;
  normalBalance: string;
}

const SYSTEM_PARENT_ACCOUNTS: SystemAccountDef[] = [
  { accountNumber: '1000', name: 'Cash',                       type: 'ASSET',     subtype: 'CASH',                normalBalance: 'DEBIT'  },
  { accountNumber: '1100', name: 'Accounts Receivable',        type: 'ASSET',     subtype: 'ACCOUNTS_RECEIVABLE', normalBalance: 'DEBIT'  },
  { accountNumber: '1200', name: 'Inventory',                  type: 'ASSET',     subtype: 'INVENTORY',           normalBalance: 'DEBIT'  },
  { accountNumber: '2000', name: 'Accounts Payable',           type: 'LIABILITY', subtype: 'ACCOUNTS_PAYABLE',    normalBalance: 'CREDIT' },
  { accountNumber: '3000', name: 'Opening Capital',            type: 'EQUITY',    subtype: 'OPENING_CAPITAL',     normalBalance: 'CREDIT' },
  { accountNumber: '3100', name: 'Retained Earnings',          type: 'EQUITY',    subtype: 'RETAINED_EARNINGS',   normalBalance: 'CREDIT' },
  { accountNumber: '4000', name: 'Sales Revenue',              type: 'REVENUE',   subtype: 'SALES_REVENUE',       normalBalance: 'CREDIT' },
  { accountNumber: '4100', name: 'Sales Returns & Allowances', type: 'REVENUE',   subtype: 'SALES_RETURNS',       normalBalance: 'DEBIT'  },
  { accountNumber: '4200', name: 'Inventory Gain',             type: 'REVENUE',   subtype: 'INVENTORY_GAIN',      normalBalance: 'CREDIT' },
  { accountNumber: '5000', name: 'Cost of Goods Sold',         type: 'COGS',      subtype: 'COST_OF_GOODS_SOLD',  normalBalance: 'DEBIT'  },
  { accountNumber: '6000', name: 'Operating Expenses',         type: 'EXPENSE',   subtype: 'OPERATING_EXPENSE',   normalBalance: 'DEBIT'  },
];

const SYSTEM_EXPENSE_NAMES = [
  { accountNumber: '6001', name: 'Delivery & Shipping' },
  { accountNumber: '6002', name: 'Office Supplies' },
  { accountNumber: '6003', name: 'Utilities' },
  { accountNumber: '6004', name: 'Rent & Lease' },
  { accountNumber: '6005', name: 'Salaries & Wages' },
  { accountNumber: '6006', name: 'Maintenance & Repairs' },
  { accountNumber: '6007', name: 'Bank Charges & Fees' },
  { accountNumber: '6008', name: 'Marketing & Advertising' },
  { accountNumber: '6009', name: 'Professional Services' },
  { accountNumber: '6010', name: 'Miscellaneous' },
];

export async function seedSystemAccounts(
  tx: Prisma.TransactionClient,
  tenantId: string,
  userId: string | null,
): Promise<void> {
  // 1. Create the 11 parent/system accounts
  await tx.account.createMany({
    data: SYSTEM_PARENT_ACCOUNTS.map((a) => ({
      tenantId,
      accountNumber: a.accountNumber,
      name: a.name,
      type: a.type as any,
      subtype: a.subtype as any,
      normalBalance: a.normalBalance,
      isSystem: true,
      isActive: true,
    })),
    skipDuplicates: true,
  });

  // 2. Create the 10 system ExpenseCategory rows
  await tx.expenseCategory.createMany({
    data: SYSTEM_EXPENSE_NAMES.map((e) => ({
      tenantId,
      name: e.name,
      isSystem: true,
      status: 'ACTIVE',
      createdBy: userId,
    })),
    skipDuplicates: true,
  });

  // 3. Find the created categories and the 6000 parent
  const [expenseParent, categories] = await Promise.all([
    tx.account.findFirst({ where: { tenantId, accountNumber: '6000' }, select: { id: true } }),
    tx.expenseCategory.findMany({
      where: { tenantId, name: { in: SYSTEM_EXPENSE_NAMES.map((e) => e.name) }, isSystem: true },
      select: { id: true, name: true },
    }),
  ]);
  if (!expenseParent) throw new Error('System account 6000 not found after seeding');

  const categoryByName = new Map(categories.map((c) => [c.name, c.id]));

  // 4. Create the 10 expense sub-accounts (6001–6010) with sourceEntityId = category.id
  //    This allows getEntityAccount(tenantId, category.id) to resolve to the right account
  await tx.account.createMany({
    data: SYSTEM_EXPENSE_NAMES.map((e) => {
      const categoryId = categoryByName.get(e.name);
      return {
        tenantId,
        accountNumber: e.accountNumber,
        name: e.name,
        type: 'EXPENSE' as any,
        subtype: 'OPERATING_EXPENSE' as any,
        normalBalance: 'DEBIT',
        parentId: expenseParent.id,
        sourceEntityId: categoryId ?? null,
        isSystem: true,
        isActive: true,
      };
    }),
    skipDuplicates: true,
  });
}
