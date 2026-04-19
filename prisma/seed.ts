import 'reflect-metadata';
import { PrismaClient, PaymentAccountType } from '@prisma/client';
import { hash } from 'bcrypt';
import { randomUUID } from 'crypto';
import { NestFactory } from '@nestjs/core';
import { AppModule } from '../src/app.module';
import { seedSystemAccounts } from '../src/accounts/seed-system-accounts';
import { runWithContext, RequestContext } from '../src/common/request-context';
import { TransactionsService } from '../src/transactions/transactions.service';
import { ExpensesService } from '../src/expenses/expenses.service';
import { ExpenseCategoriesService } from '../src/expense-categories/expense-categories.service';

const prisma = new PrismaClient();

const OPENING_BALANCE_DATE = '2025-10-01';
const PROFIT_LOSS_FROM = '2025-11-30';
const PROFIT_LOSS_TO = '2026-03-20';

type SeedUser = {
  id: string;
  role: string;
  email: string;
};

type SeedVariantRef = {
  id: string;
  size: string;
};

type SeedProductRef = {
  id: string;
  name: string;
  sku: string;
  variants: SeedVariantRef[];
};

function date(value: string): Date {
  return new Date(`${value}T00:00:00.000Z`);
}

function dateTime(value: string): Date {
  return new Date(value);
}

async function truncateAll() {
  await prisma.$executeRaw`
    TRUNCATE TABLE
      import_rows,
      import_batches,
      journal_entry_lines,
      journal_entries,
      expenses,
      expense_categories,
      accounts,
      allocations,
      transaction_lines,
      transactions,
      document_sequences,
      payment_accounts,
      product_variants,
      products,
      status_change_logs,
      customers,
      suppliers,
      refresh_tokens,
      users,
      tenants
    RESTART IDENTITY CASCADE
  `;
  console.log('✓ Database truncated — fresh seed starting...\n');
}


async function withSeedContext<T>(context: RequestContext, callback: () => Promise<T>): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    runWithContext(context, () => {
      callback().then(resolve).catch(reject);
    });
  });
}

async function seed() {
  await truncateAll();

  console.log('🌱 Starting comprehensive seed...\n');

  const app = await NestFactory.createApplicationContext(AppModule, { logger: false });

  try {
    const transactionsService = app.get(TransactionsService);
    const expensesService = app.get(ExpensesService);
    const expenseCategoriesService = app.get(ExpenseCategoriesService);

    const tenant = await prisma.tenant.create({
      data: {
        name: 'Persona Wholesale Trading',
        baseCurrency: 'PKR',
        timezone: 'Asia/Karachi',
      },
    });
    const tenantId = tenant.id;
    console.log(`✓ Tenant: ${tenant.name} (${tenantId})`);

    const ownerPassword = await hash('Owner@123', 12);
    const owner = await prisma.user.create({
      data: { tenantId, fullName: 'Ahmed Khan', email: 'owner@persona.pk', passwordHash: ownerPassword, role: 'OWNER' },
    });
    const admin = await prisma.user.create({
      data: { tenantId, fullName: 'Sara Malik', email: 'admin@persona.pk', passwordHash: await hash('Admin@123', 12), role: 'ADMIN' },
    });
    const staff = await prisma.user.create({
      data: { tenantId, fullName: 'Ali Raza', email: 'staff@persona.pk', passwordHash: await hash('Staff@123', 12), role: 'STAFF' },
    });
    console.log(`✓ Users: owner=${owner.email}, admin=${admin.email}, staff=${staff.email}`);

    await prisma.$transaction((tx) => seedSystemAccounts(tx, tenantId, owner.id));
    console.log('✓ System accounts + expense categories seeded');

    const ownerCtx: SeedUser = owner;
    const adminCtx: SeedUser = admin;
    const staffCtx: SeedUser = staff;

    async function asUser<T>(user: SeedUser, callback: () => Promise<T>) {
      return withSeedContext<T>(
        {
          requestId: `seed-${user.role.toLowerCase()}-${randomUUID()}`,
          tenantId,
          userId: user.id,
          userEmail: user.email,
          userRole: user.role,
        },
        callback,
      );
    }

    async function createSupplierWithAccount(input: {
      name: string;
      phone: string;
      address: string;
      notes: string;
      createdBy: string;
      status?: 'ACTIVE' | 'INACTIVE';
    }) {
      return prisma.supplier.create({
        data: {
          tenantId,
          createdBy: input.createdBy,
          name: input.name,
          phone: input.phone,
          address: input.address,
          notes: input.notes,
          status: input.status ?? 'ACTIVE',
        },
      });
    }

    async function createCustomerWithAccount(input: {
      name: string;
      phone: string;
      address: string;
      notes: string;
      createdBy: string;
      status?: 'ACTIVE' | 'INACTIVE';
    }) {
      return prisma.customer.create({
        data: {
          tenantId,
          createdBy: input.createdBy,
          name: input.name,
          phone: input.phone,
          address: input.address,
          notes: input.notes,
          status: input.status ?? 'ACTIVE',
        },
      });
    }

    async function createProductWithAccounts(input: {
      name: string;
      sku: string;
      category: string;
      unit: string;
      sizes: string[];
      createdBy: string;
      status?: 'ACTIVE' | 'INACTIVE';
      variantStatusBySize?: Record<string, 'ACTIVE' | 'INACTIVE'>;
    }): Promise<SeedProductRef> {
      return prisma.$transaction(async (tx) => {
        const created = await tx.product.create({
          data: {
            tenantId,
            name: input.name,
            sku: input.sku,
            category: input.category,
            unit: input.unit,
            status: input.status ?? 'ACTIVE',
            createdBy: input.createdBy,
            variants: {
              create: input.sizes.map((size) => ({
                tenantId,
                size,
                status: input.variantStatusBySize?.[size] ?? 'ACTIVE',
                createdBy: input.createdBy,
              })),
            },
          },
          include: { variants: true },
        });

        return {
          id: created.id,
          name: created.name,
          sku: created.sku ?? input.sku,
          variants: created.variants.map((variant) => ({ id: variant.id, size: variant.size })),
        };
      });
    }

    async function createPaymentAccountWithOpeningBalance(input: {
      name: string;
      type: PaymentAccountType;
      openingBalance: number;
      createdBy: string;
      status?: 'ACTIVE' | 'INACTIVE';
    }) {
      return prisma.$transaction(async (tx) => {
        const created = await tx.paymentAccount.create({
          data: {
            tenantId,
            createdBy: input.createdBy,
            name: input.name,
            type: input.type,
            legacyOpeningBalance: input.openingBalance,
            status: input.status ?? 'ACTIVE',
          },
        });

        if (input.openingBalance > 0) {
          const sequenceResult = await tx.$queryRaw<Array<{ last_value: number }>>`
            INSERT INTO document_sequences (id, tenant_id, transaction_type, last_value)
            VALUES (gen_random_uuid(), ${tenantId}::uuid, 'JOURNAL_ENTRY', 1)
            ON CONFLICT (tenant_id, transaction_type)
            DO UPDATE SET last_value = document_sequences.last_value + 1
            RETURNING last_value
          `;

          const [cashControl, capitalAccount] = await Promise.all([
            tx.account.findFirstOrThrow({ where: { tenantId, accountNumber: '1000' }, select: { id: true } }),
            tx.account.findFirstOrThrow({ where: { tenantId, accountNumber: '3000' }, select: { id: true } }),
          ]);
          const sequence = Number(sequenceResult[0].last_value);
          const openingYear = new Date(`${OPENING_BALANCE_DATE}T00:00:00Z`).getUTCFullYear();
          await tx.journalEntry.create({
            data: {
              tenantId,
              entryNumber: `JE-${openingYear}-${String(sequence).padStart(4, '0')}`,
              date: date(OPENING_BALANCE_DATE),
              description: `Opening balance - ${created.name}`,
              sourceType: 'OPENING_BALANCE',
              sourceId: created.id,
              isVoid: false,
              lines: {
                createMany: {
                  data: [
                    { accountId: cashControl.id, debit: input.openingBalance, credit: 0, description: 'Opening balance', paymentAccountId: created.id },
                    { accountId: capitalAccount.id, debit: 0, credit: input.openingBalance, description: 'Opening equity contribution' },
                  ],
                },
              },
            },
          });
        }

        return created;
      });
    }

    const supplierInputs = [
      { name: 'ABC Textiles', phone: '+92-300-1234567', address: '23-A Industrial Area, Faisalabad', notes: 'Primary fabric supplier' },
      { name: 'XYZ Fabrics', phone: '+92-321-9876543', address: '45-B Cloth Market, Lahore', notes: 'Premium silk and cotton' },
      { name: 'Pakistan Garments Co', phone: '+92-333-4567890', address: 'Plot 12, SITE Area, Karachi', notes: 'Ready-made garments' },
      { name: 'Eastern Thread Mills', phone: '+92-300-5551234', address: '67 Mill Road, Multan', notes: 'Thread and accessories' },
      { name: 'Royal Button House', phone: '+92-312-7778888', address: 'Shop 8, Jodia Bazar, Karachi', notes: 'Buttons, zippers, trims' },
      { name: 'Star Packaging', phone: '+92-345-1112222', address: '99 Packaging Lane, Lahore', notes: 'Boxes, bags, labels' },
    ];
    const suppliers = [];
    for (const [index, supplier] of supplierInputs.entries()) {
      suppliers.push(await createSupplierWithAccount({
        ...supplier,
        createdBy: owner.id,
        status: index === 5 ? 'INACTIVE' : 'ACTIVE',
      }));
    }
    console.log(`✓ Suppliers: ${suppliers.length} (1 inactive, each with AP sub-account)`);

    const customerInputs = [
      { name: 'Fashion Hub Karachi', phone: '+92-321-1111111', address: 'Shop 12, Tariq Road, Karachi', notes: 'Large retail store' },
      { name: 'Style Corner Lahore', phone: '+92-321-2222222', address: 'M.M. Alam Road, Lahore', notes: 'Premium boutique' },
      { name: 'Budget Mart Islamabad', phone: '+92-333-3333333', address: 'F-6 Markaz, Islamabad', notes: 'Budget retail chain' },
      { name: 'Al-Noor Collection', phone: '+92-300-4444444', address: 'Saddar, Rawalpindi', notes: 'Wholesale reseller' },
      { name: 'Trendy Wear Multan', phone: '+92-345-5555555', address: 'Hussain Agahi, Multan', notes: 'Regional distributor' },
      { name: 'Classic Garments', phone: '+92-312-6666666', address: 'Burns Garden, Karachi', notes: 'Wedding and formal wear' },
      { name: 'Quick Fashion Online', phone: '+92-333-7777777', address: 'DHA Phase 5, Lahore', notes: 'E-commerce store' },
      { name: 'Sana Boutique', phone: '+92-300-8888888', address: 'Zamzama, Karachi', notes: 'Women specialty' },
    ];
    const customers = [];
    for (const [index, customer] of customerInputs.entries()) {
      customers.push(await createCustomerWithAccount({
        ...customer,
        createdBy: owner.id,
        status: index === 7 ? 'INACTIVE' : 'ACTIVE',
      }));
    }
    console.log(`✓ Customers: ${customers.length} (1 inactive, each with AR sub-account)`);

    const sizesSML = ['S', 'M', 'L', 'XL', 'XXL'];
    const sizesShoe = ['40', '41', '42', '43', '44'];

    const productInputs = [
      { name: 'Men Suit - Black', sku: 'SUIT-BLK', category: 'Suits', unit: 'piece', sizes: sizesSML },
      { name: 'Men Suit - Navy Blue', sku: 'SUIT-NAV', category: 'Suits', unit: 'piece', sizes: sizesSML },
      { name: 'Men Suit - Charcoal', sku: 'SUIT-CHR', category: 'Suits', unit: 'piece', sizes: ['M', 'L', 'XL'] },
      { name: 'Dress Shirt - White', sku: 'SHRT-WHT', category: 'Shirts', unit: 'piece', sizes: sizesSML },
      { name: 'Dress Shirt - Blue', sku: 'SHRT-BLU', category: 'Shirts', unit: 'piece', sizes: sizesSML },
      { name: 'Silk Tie - Red', sku: 'TIE-RED', category: 'Accessories', unit: 'piece', sizes: ['one-size'] },
      { name: 'Leather Belt - Brown', sku: 'BELT-BRN', category: 'Accessories', unit: 'piece', sizes: ['S', 'M', 'L'] },
      { name: 'Formal Shoes - Black', sku: 'SHOE-BLK', category: 'Footwear', unit: 'pair', sizes: sizesShoe },
    ];
    const products: SeedProductRef[] = [];
    for (const product of productInputs) {
      products.push(await createProductWithAccounts({
        ...product,
        createdBy: owner.id,
      }));
    }
    products.push(await createProductWithAccounts({
      name: 'Legacy Waistcoat - Grey',
      sku: 'LEG-WST-GRY',
      category: 'Legacy',
      unit: 'piece',
      sizes: ['one-size'],
      createdBy: owner.id,
      status: 'INACTIVE',
      variantStatusBySize: { 'one-size': 'INACTIVE' },
    }));
    console.log(`✓ Products: ${products.length} (${products.reduce((sum, product) => sum + product.variants.length, 0)} variants total, with inactive product + variant)`);

    function v(productIndex: number, size: string): string {
      const variant = products[productIndex].variants.find((item) => item.size === size);
      if (!variant) {
        throw new Error(`Variant not found: product=${products[productIndex].name} size=${size}`);
      }
      return variant.id;
    }

    const paymentAccountInputs: Array<{ name: string; type: PaymentAccountType; openingBalance: number; status?: 'ACTIVE' | 'INACTIVE' }> = [
      { name: 'Main Cash', type: 'CASH', openingBalance: 500000 },
      { name: 'HBL Business', type: 'BANK', openingBalance: 2000000 },
      { name: 'JazzCash Wallet', type: 'WALLET', openingBalance: 50000 },
      { name: 'Meezan Bank', type: 'BANK', openingBalance: 1000000 },
      { name: 'Corporate Card', type: 'CARD', openingBalance: 25000 },
      { name: 'Archived Cashbox', type: 'CASH', openingBalance: 0, status: 'INACTIVE' },
    ];
    const paymentAccounts = [];
    for (const account of paymentAccountInputs) {
      paymentAccounts.push(await createPaymentAccountWithOpeningBalance({
        ...account,
        createdBy: owner.id,
      }));
    }
    console.log(`✓ Payment Accounts: ${paymentAccounts.length} (opening balances posted on ${OPENING_BALANCE_DATE})`);

    const showroomCategory = await asUser(ownerCtx, () => expenseCategoriesService.create({
      name: 'Showroom Styling',
      description: 'Visual merchandising and store display material',
    })) as { id: string; name: string };
    const refreshmentsCategory = await asUser(adminCtx, () => expenseCategoriesService.create({
      name: 'Tea & Refreshments',
      description: 'Staff and guest refreshments for showroom and warehouse',
    })) as { id: string; name: string };
    console.log('✓ Custom expense categories: Showroom Styling, Tea & Refreshments');

    async function createPostedPurchase(actor: SeedUser, params: any) {
      const draft = await asUser(actor, () => transactionsService.createPurchaseDraft({
        supplierId: params.supplierId,
        transactionDate: params.transactionDate,
        lines: params.lines,
        deliveryFee: params.deliveryFee,
        notes: params.notes,
        idempotencyKey: randomUUID(),
      }));
      return asUser(actor, () => transactionsService.post(draft!.id, {
        idempotencyKey: randomUUID(),
        paidNow: params.paidNow ?? 0,
        paymentAccountId: params.paidNow ? params.paymentAccountId : undefined,
      }));
    }

    async function createDraftPurchase(actor: SeedUser, params: any) {
      return asUser(actor, () => transactionsService.createPurchaseDraft({
        supplierId: params.supplierId,
        transactionDate: params.transactionDate,
        lines: params.lines,
        deliveryFee: params.deliveryFee,
        notes: params.notes,
        idempotencyKey: randomUUID(),
      }));
    }

    async function createPostedSale(actor: SeedUser, params: any) {
      const draft = await asUser(actor, () => transactionsService.createSaleDraft({
        customerId: params.customerId,
        transactionDate: params.transactionDate,
        lines: params.lines,
        deliveryFee: params.deliveryFee,
        deliveryType: params.deliveryType,
        deliveryAddress: params.deliveryAddress,
        notes: params.notes,
        idempotencyKey: randomUUID(),
      }));
      return asUser(actor, () => transactionsService.post(draft!.id, {
        idempotencyKey: randomUUID(),
        receivedNow: params.receivedNow ?? 0,
        paymentAccountId: params.receivedNow ? params.paymentAccountId : undefined,
      }));
    }

    async function createDraftSale(actor: SeedUser, params: any) {
      return asUser(actor, () => transactionsService.createSaleDraft({
        customerId: params.customerId,
        transactionDate: params.transactionDate,
        lines: params.lines,
        deliveryFee: params.deliveryFee,
        deliveryType: params.deliveryType,
        deliveryAddress: params.deliveryAddress,
        notes: params.notes,
        idempotencyKey: randomUUID(),
      }));
    }

    async function createPostedSupplierPayment(actor: SeedUser, params: any) {
      const draft = await asUser(actor, () => transactionsService.createSupplierPaymentDraft({
        supplierId: params.supplierId,
        amount: params.amount,
        paymentAccountId: params.paymentAccountId,
        transactionDate: params.transactionDate,
        notes: params.notes,
        idempotencyKey: randomUUID(),
      }));
      return asUser(actor, () => transactionsService.post(draft.id, {
        idempotencyKey: randomUUID(),
        allocations: params.allocations,
      }));
    }

    async function createPostedCustomerPayment(actor: SeedUser, params: any) {
      const draft = await asUser(actor, () => transactionsService.createCustomerPaymentDraft({
        customerId: params.customerId,
        amount: params.amount,
        paymentAccountId: params.paymentAccountId,
        transactionDate: params.transactionDate,
        notes: params.notes,
        idempotencyKey: randomUUID(),
      }));
      return asUser(actor, () => transactionsService.post(draft.id, {
        idempotencyKey: randomUUID(),
        allocations: params.allocations,
      }));
    }

    async function createPostedSupplierReturn(actor: SeedUser, params: any) {
      const draft = await asUser(actor, () => transactionsService.createSupplierReturnDraft({
        supplierId: params.supplierId,
        transactionDate: params.transactionDate,
        lines: params.lines,
        notes: params.notes,
        idempotencyKey: randomUUID(),
      }));
      return asUser(actor, () => transactionsService.post(draft!.id, {
        idempotencyKey: randomUUID(),
      }));
    }

    async function createPostedCustomerReturn(actor: SeedUser, params: any) {
      const draft = await asUser(actor, () => transactionsService.createCustomerReturnDraft({
        customerId: params.customerId,
        transactionDate: params.transactionDate,
        lines: params.lines,
        notes: params.notes,
        idempotencyKey: randomUUID(),
      }));
      return asUser(actor, () => transactionsService.post(draft!.id, {
        idempotencyKey: randomUUID(),
        returnHandling: params.returnHandling,
        paymentAccountId: params.paymentAccountId,
      }));
    }

    async function createPostedInternalTransfer(actor: SeedUser, params: any) {
      const draft = await asUser(actor, () => transactionsService.createInternalTransferDraft({
        fromPaymentAccountId: params.fromPaymentAccountId,
        toPaymentAccountId: params.toPaymentAccountId,
        amount: params.amount,
        transactionDate: params.transactionDate,
        notes: params.notes,
        idempotencyKey: randomUUID(),
      }));
      return asUser(actor, () => transactionsService.post(draft.id, {
        idempotencyKey: randomUUID(),
      }));
    }

    async function createPostedAdjustment(actor: SeedUser, params: any) {
      const draft = await asUser(actor, () => transactionsService.createAdjustmentDraft({
        transactionDate: params.transactionDate,
        lines: params.lines,
        notes: params.notes,
        idempotencyKey: randomUUID(),
      }));
      return asUser(actor, () => transactionsService.post(draft!.id, {
        idempotencyKey: randomUUID(),
      }));
    }

    async function createExpenseDraft(actor: SeedUser, params: any) {
      return asUser(actor, () => expensesService.create({
        date: params.date,
        amount: params.amount,
        expenseCategoryId: params.expenseCategoryId,
        paymentAccountId: params.paymentAccountId,
        description: params.description,
      }));
    }

    async function postExpense(actor: SeedUser, expenseId: string) {
      return asUser(actor, () => expensesService.post(expenseId, {
        idempotencyKey: randomUUID(),
      }));
    }

    async function voidExpense(actor: SeedUser, expenseId: string, reason: string) {
      return asUser(actor, () => expensesService.void(expenseId, { reason }));
    }

    console.log('\n─── Creating posted transactions through the real posting engine ───');

    const pur1 = await createPostedPurchase(ownerCtx, {
      supplierId: suppliers[0].id,
      transactionDate: '2025-10-15',
      lines: [
        { variantId: v(0, 'S'), quantity: 20, unitCost: 8000, discountAmount: 0 },
        { variantId: v(0, 'M'), quantity: 40, unitCost: 8000, discountAmount: 0 },
        { variantId: v(0, 'L'), quantity: 30, unitCost: 8500, discountAmount: 0 },
        { variantId: v(0, 'XL'), quantity: 20, unitCost: 8500, discountAmount: 0 },
        { variantId: v(0, 'XXL'), quantity: 10, unitCost: 9000, discountAmount: 0 },
      ],
      deliveryFee: 5000,
      paidNow: 200000,
      paymentAccountId: paymentAccounts[1].id,
      notes: 'Initial season opening stock for black suits',
    });
    console.log(`  ✓ ${pur1.documentNumber} posted`);

    const pur2 = await createPostedPurchase(ownerCtx, {
      supplierId: suppliers[1].id,
      transactionDate: '2026-01-08',
      lines: [
        { variantId: v(1, 'M'), quantity: 25, unitCost: 8500, discountAmount: 500 },
        { variantId: v(1, 'L'), quantity: 25, unitCost: 8500, discountAmount: 500 },
        { variantId: v(1, 'XL'), quantity: 15, unitCost: 9000, discountAmount: 0 },
        { variantId: v(3, 'M'), quantity: 50, unitCost: 2500, discountAmount: 0 },
        { variantId: v(3, 'L'), quantity: 50, unitCost: 2500, discountAmount: 0 },
      ],
      deliveryFee: 3000,
      notes: 'Navy suits plus white shirts for winter restock',
    });
    console.log(`  ✓ ${pur2.documentNumber} posted`);

    const pur3 = await createPostedPurchase(adminCtx, {
      supplierId: suppliers[4].id,
      transactionDate: '2026-01-05',
      lines: [
        { variantId: v(5, 'one-size'), quantity: 100, unitCost: 1200, discountAmount: 0 },
        { variantId: v(6, 'M'), quantity: 50, unitCost: 2000, discountAmount: 0 },
        { variantId: v(6, 'L'), quantity: 30, unitCost: 2000, discountAmount: 0 },
      ],
      deliveryFee: 1000,
      paidNow: 100000,
      paymentAccountId: paymentAccounts[0].id,
      notes: 'Accessories restock for Q1 wedding season',
    });
    console.log(`  ✓ ${pur3.documentNumber} posted`);

    const pur4 = await createPostedPurchase(ownerCtx, {
      supplierId: suppliers[2].id,
      transactionDate: '2026-02-14',
      lines: [
        { variantId: v(7, '41'), quantity: 20, unitCost: 5000, discountAmount: 0 },
        { variantId: v(7, '42'), quantity: 30, unitCost: 5000, discountAmount: 0 },
        { variantId: v(7, '43'), quantity: 20, unitCost: 5000, discountAmount: 0 },
      ],
      deliveryFee: 2000,
      paidNow: 352000,
      paymentAccountId: paymentAccounts[1].id,
      notes: 'Formal shoes first batch for showroom and e-commerce',
    });
    console.log(`  ✓ ${pur4.documentNumber} posted`);

    const pur5 = await createPostedPurchase(ownerCtx, {
      supplierId: suppliers[1].id,
      transactionDate: '2026-01-15',
      lines: [
        { variantId: v(4, 'S'), quantity: 30, unitCost: 2800, discountAmount: 200 },
        { variantId: v(4, 'M'), quantity: 50, unitCost: 2800, discountAmount: 200 },
        { variantId: v(4, 'L'), quantity: 40, unitCost: 2800, discountAmount: 200 },
        { variantId: v(4, 'XL'), quantity: 20, unitCost: 3000, discountAmount: 0 },
      ],
      deliveryFee: 2000,
      paidNow: 150000,
      paymentAccountId: paymentAccounts[0].id,
      notes: 'Blue dress shirts replenishment for January sale campaign',
    });
    console.log(`  ✓ ${pur5.documentNumber} posted`);

    const pur6 = await createPostedPurchase(ownerCtx, {
      supplierId: suppliers[0].id,
      transactionDate: '2026-03-02',
      lines: [
        { variantId: v(2, 'M'), quantity: 12, unitCost: 9000, discountAmount: 0 },
        { variantId: v(2, 'L'), quantity: 12, unitCost: 9000, discountAmount: 0 },
        { variantId: v(2, 'XL'), quantity: 8, unitCost: 9500, discountAmount: 0 },
      ],
      deliveryFee: 2500,
      paidNow: 100000,
      paymentAccountId: paymentAccounts[3].id,
      notes: 'Charcoal suits received for March corporate orders',
    });
    console.log(`  ✓ ${pur6.documentNumber} posted`);

    const purDraft = await createDraftPurchase(ownerCtx, {
      supplierId: suppliers[0].id,
      transactionDate: '2026-03-14',
      lines: [
        { variantId: v(2, 'M'), quantity: 6, unitCost: 9100, discountAmount: 0 },
        { variantId: v(2, 'L'), quantity: 6, unitCost: 9100, discountAmount: 0 },
      ],
      deliveryFee: 1200,
      notes: 'Awaiting owner approval before placing follow-up charcoal order',
    });
    console.log(`  ✓ ${purDraft!.documentNumber} remains DRAFT`);

    const sal1 = await createPostedSale(staffCtx, {
      customerId: customers[0].id,
      transactionDate: '2025-10-25',
      lines: [
        { variantId: v(0, 'M'), quantity: 10, unitPrice: 14000, discountAmount: 1000 },
        { variantId: v(0, 'L'), quantity: 8, unitPrice: 14500, discountAmount: 0 },
        { variantId: v(3, 'M'), quantity: 15, unitPrice: 4500, discountAmount: 0 },
        { variantId: v(5, 'one-size'), quantity: 20, unitPrice: 2500, discountAmount: 0 },
      ],
      deliveryFee: 2000,
      deliveryType: 'HOME_DELIVERY',
      deliveryAddress: 'Fashion Hub Warehouse, Tariq Road, Karachi',
      receivedNow: 100000,
      paymentAccountId: paymentAccounts[0].id,
      notes: 'Bulk order for Fashion Hub launch week',
    });
    console.log(`  ✓ ${sal1.documentNumber} posted`);

    const sal2 = await createPostedSale(staffCtx, {
      customerId: customers[1].id,
      transactionDate: '2025-12-10',
      lines: [
        { variantId: v(1, 'M'), quantity: 5, unitPrice: 15000, discountAmount: 0 },
        { variantId: v(1, 'L'), quantity: 5, unitPrice: 15000, discountAmount: 0 },
        { variantId: v(6, 'M'), quantity: 10, unitPrice: 3500, discountAmount: 0 },
      ],
      deliveryFee: 3000,
      deliveryType: 'STORE_PICKUP',
      notes: 'Style Corner purchase on 21-day credit',
    });
    console.log(`  ✓ ${sal2.documentNumber} posted`);

    const sal3 = await createPostedSale(ownerCtx, {
      customerId: customers[2].id,
      transactionDate: '2026-01-10',
      lines: [
        { variantId: v(0, 'XL'), quantity: 5, unitPrice: 13000, discountAmount: 500 },
        { variantId: v(3, 'L'), quantity: 20, unitPrice: 4200, discountAmount: 0 },
        { variantId: v(4, 'M'), quantity: 15, unitPrice: 4800, discountAmount: 300 },
      ],
      deliveryFee: 1500,
      deliveryType: 'HOME_DELIVERY',
      deliveryAddress: 'Budget Mart Central DC, Islamabad',
      receivedNow: 50000,
      paymentAccountId: paymentAccounts[2].id,
      notes: 'Mixed order for Budget Mart branch expansion',
    });
    console.log(`  ✓ ${sal3.documentNumber} posted`);

    const sal4 = await createPostedSale(ownerCtx, {
      customerId: customers[3].id,
      transactionDate: '2026-02-05',
      lines: [
        { variantId: v(0, 'S'), quantity: 10, unitPrice: 12000, discountAmount: 0 },
        { variantId: v(0, 'M'), quantity: 15, unitPrice: 12000, discountAmount: 0 },
        { variantId: v(7, '42'), quantity: 10, unitPrice: 8000, discountAmount: 0 },
        { variantId: v(7, '43'), quantity: 8, unitPrice: 8000, discountAmount: 0 },
      ],
      deliveryFee: 5000,
      deliveryType: 'HOME_DELIVERY',
      deliveryAddress: 'Al-Noor main warehouse, Rawalpindi',
      receivedNow: 200000,
      paymentAccountId: paymentAccounts[1].id,
      notes: 'Wholesale order for northern region distributor',
    });
    console.log(`  ✓ ${sal4.documentNumber} posted`);

    const sal5 = await createPostedSale(staffCtx, {
      customerId: customers[4].id,
      transactionDate: '2026-02-18',
      lines: [
        { variantId: v(7, '41'), quantity: 8, unitPrice: 8500, discountAmount: 0 },
        { variantId: v(7, '42'), quantity: 10, unitPrice: 8500, discountAmount: 500 },
        { variantId: v(4, 'S'), quantity: 10, unitPrice: 4500, discountAmount: 0 },
      ],
      deliveryFee: 2000,
      deliveryType: 'HOME_DELIVERY',
      deliveryAddress: 'Trendy Wear showroom, Multan',
      notes: 'Net 30 sale to regional distributor',
    });
    console.log(`  ✓ ${sal5.documentNumber} posted`);

    const sal6 = await createPostedSale(ownerCtx, {
      customerId: customers[6].id,
      transactionDate: '2026-03-05',
      lines: [
        { variantId: v(2, 'M'), quantity: 4, unitPrice: 16500, discountAmount: 1000 },
        { variantId: v(2, 'L'), quantity: 4, unitPrice: 16500, discountAmount: 1000 },
        { variantId: v(5, 'one-size'), quantity: 12, unitPrice: 2600, discountAmount: 0 },
      ],
      deliveryFee: 1800,
      deliveryType: 'HOME_DELIVERY',
      deliveryAddress: 'Quick Fashion fulfillment center, Lahore',
      receivedNow: 75000,
      paymentAccountId: paymentAccounts[3].id,
      notes: 'Online pre-Eid launch bundle order',
    });
    console.log(`  ✓ ${sal6.documentNumber} posted`);

    const salDraft = await createDraftSale(staffCtx, {
      customerId: customers[5].id,
      transactionDate: '2026-03-14',
      lines: [
        { variantId: v(1, 'L'), quantity: 3, unitPrice: 16000, discountAmount: 0 },
        { variantId: v(1, 'XL'), quantity: 2, unitPrice: 16500, discountAmount: 0 },
      ],
      deliveryFee: 1500,
      deliveryType: 'STORE_PICKUP',
      notes: 'Pending client confirmation before converting to invoice',
    });
    console.log(`  ✓ ${salDraft!.documentNumber} remains DRAFT`);

    const spy1 = await createPostedSupplierPayment(ownerCtx, {
      supplierId: suppliers[0].id,
      amount: 300000,
      paymentAccountId: paymentAccounts[1].id,
      transactionDate: '2025-11-01',
      allocations: [{ transactionId: pur1.id, amount: 300000 }],
      notes: 'Partial payment against initial black suit invoice',
    });
    console.log(`  ✓ ${spy1.documentNumber} posted`);

    const spy2 = await createPostedSupplierPayment(ownerCtx, {
      supplierId: suppliers[1].id,
      amount: 320000,
      paymentAccountId: paymentAccounts[0].id,
      transactionDate: '2026-01-28',
      allocations: [
        { transactionId: pur2.id, amount: 200000 },
        { transactionId: pur5.id, amount: 120000 },
      ],
      notes: 'Manual split settlement across January XYZ Fabrics bills',
    });
    console.log(`  ✓ ${spy2.documentNumber} posted`);

    const cpy1 = await createPostedCustomerPayment(ownerCtx, {
      customerId: customers[0].id,
      amount: 150000,
      paymentAccountId: paymentAccounts[0].id,
      transactionDate: '2025-11-20',
      allocations: [{ transactionId: sal1.id, amount: 150000 }],
      notes: 'Fashion Hub payment received in cash',
    });
    console.log(`  ✓ ${cpy1.documentNumber} posted`);

    const cpy2 = await createPostedCustomerPayment(ownerCtx, {
      customerId: customers[1].id,
      amount: 100000,
      paymentAccountId: paymentAccounts[1].id,
      transactionDate: '2026-01-15',
      allocations: [{ transactionId: sal2.id, amount: 100000 }],
      notes: 'Style Corner first installment',
    });
    console.log(`  ✓ ${cpy2.documentNumber} posted`);

    const cpy3 = await createPostedCustomerPayment(ownerCtx, {
      customerId: customers[3].id,
      amount: 250000,
      paymentAccountId: paymentAccounts[1].id,
      transactionDate: '2026-02-18',
      notes: 'Al-Noor collection payment auto-allocated oldest first',
    });
    console.log(`  ✓ ${cpy3.documentNumber} posted`);

    const cpy4 = await createPostedCustomerPayment(ownerCtx, {
      customerId: customers[4].id,
      amount: 90000,
      paymentAccountId: paymentAccounts[3].id,
      transactionDate: '2026-03-09',
      allocations: [{ transactionId: sal5.id, amount: 90000 }],
      notes: 'Trendy Wear part-payment before month end',
    });
    console.log(`  ✓ ${cpy4.documentNumber} posted`);

    const tiePurchaseLine = pur3.transactionLines.find((line: any) => line.variantId === v(5, 'one-size'));
    if (!tiePurchaseLine) throw new Error('Silk tie purchase line not found');
    const srn1 = await createPostedSupplierReturn(ownerCtx, {
      supplierId: suppliers[4].id,
      transactionDate: '2026-01-15',
      lines: [{ sourceTransactionLineId: tiePurchaseLine.id, quantity: 10 }],
      notes: '10 ties returned to supplier due to stitching defect',
    });
    console.log(`  ✓ ${srn1.documentNumber} posted`);

    const blackSuitSaleLine = sal1.transactionLines.find((line: any) => line.variantId === v(0, 'M'));
    if (!blackSuitSaleLine) throw new Error('Black suit sale line not found');
    const crn1 = await createPostedCustomerReturn(ownerCtx, {
      customerId: customers[0].id,
      transactionDate: '2025-12-01',
      lines: [{ sourceTransactionLineId: blackSuitSaleLine.id, quantity: 2 }],
      returnHandling: 'STORE_CREDIT',
      notes: 'Customer returned wrong size black suits and kept store credit',
    });
    console.log(`  ✓ ${crn1.documentNumber} posted`);

    const shirtSaleLine = sal3.transactionLines.find((line: any) => line.variantId === v(3, 'L'));
    if (!shirtSaleLine) throw new Error('White shirt sale line not found');
    const crn2 = await createPostedCustomerReturn(ownerCtx, {
      customerId: customers[2].id,
      transactionDate: '2026-03-08',
      lines: [{ sourceTransactionLineId: shirtSaleLine.id, quantity: 2 }],
      returnHandling: 'REFUND_NOW',
      paymentAccountId: paymentAccounts[0].id,
      notes: 'Budget Mart returned two shirts with immediate cash refund',
    });
    console.log(`  ✓ ${crn2.documentNumber} posted`);

    const trf1 = await createPostedInternalTransfer(ownerCtx, {
      fromPaymentAccountId: paymentAccounts[0].id,
      toPaymentAccountId: paymentAccounts[1].id,
      amount: 200000,
      transactionDate: '2026-02-12',
      notes: 'Monthly cash deposit to HBL business account',
    });
    console.log(`  ✓ ${trf1.documentNumber} posted`);

    const trf2 = await createPostedInternalTransfer(adminCtx, {
      fromPaymentAccountId: paymentAccounts[1].id,
      toPaymentAccountId: paymentAccounts[2].id,
      amount: 30000,
      transactionDate: '2026-02-18',
      notes: 'Top up JazzCash wallet for courier and COD settlements',
    });
    console.log(`  ✓ ${trf2.documentNumber} posted`);

    const adj1 = await createPostedAdjustment(ownerCtx, {
      transactionDate: '2026-02-13',
      lines: [
        { variantId: v(3, 'M'), quantity: 5, direction: 'IN', reason: 'Cycle count found extra stock', unitCost: 2500 },
        { variantId: v(3, 'L'), quantity: 3, direction: 'IN', reason: 'Cycle count found extra stock', unitCost: 2500 },
      ],
      notes: 'Quarterly stock reconciliation - positive variance',
    });
    console.log(`  ✓ ${adj1.documentNumber} posted`);

    const adj2 = await createPostedAdjustment(ownerCtx, {
      transactionDate: '2026-02-18',
      lines: [
        { variantId: v(0, 'XXL'), quantity: 2, direction: 'OUT', reason: 'Water damage in warehouse' },
        { variantId: v(4, 'L'), quantity: 3, direction: 'OUT', reason: 'Damaged during handling' },
      ],
      notes: 'Damaged inventory write-off',
    });
    console.log(`  ✓ ${adj2.documentNumber} posted`);

    console.log('\n─── Creating expenses through the real expense posting flow ───');

    const systemCategories = await prisma.expenseCategory.findMany({
      where: { tenantId, isSystem: true },
      select: { id: true, name: true },
    });
    const categoryIdByName = new Map(systemCategories.map((item) => [item.name, item.id]));
    categoryIdByName.set(showroomCategory.name, showroomCategory.id);
    categoryIdByName.set(refreshmentsCategory.name, refreshmentsCategory.id);

    const exp1 = await createExpenseDraft(ownerCtx, {
      date: '2025-12-12',
      amount: 18000,
      expenseCategoryId: categoryIdByName.get('Utilities'),
      paymentAccountId: paymentAccounts[1].id,
      description: 'December warehouse electricity bill',
    });
    await postExpense(ownerCtx, exp1.id);
    console.log(`  ✓ ${exp1.documentNumber} posted`);

    const exp2 = await createExpenseDraft(ownerCtx, {
      date: '2026-01-01',
      amount: 95000,
      expenseCategoryId: categoryIdByName.get('Rent & Lease'),
      paymentAccountId: paymentAccounts[1].id,
      description: 'January showroom rent paid to landlord',
    });
    await postExpense(ownerCtx, exp2.id);
    console.log(`  ✓ ${exp2.documentNumber} posted`);

    const exp3 = await createExpenseDraft(adminCtx, {
      date: '2026-02-07',
      amount: 42000,
      expenseCategoryId: categoryIdByName.get('Marketing & Advertising'),
      paymentAccountId: paymentAccounts[3].id,
      description: 'Spring campaign spend for social media and local radio',
    });
    await postExpense(adminCtx, exp3.id);
    console.log(`  ✓ ${exp3.documentNumber} posted`);

    const exp4 = await createExpenseDraft(ownerCtx, {
      date: '2026-02-22',
      amount: 16000,
      expenseCategoryId: categoryIdByName.get('Showroom Styling'),
      paymentAccountId: paymentAccounts[0].id,
      description: 'New mannequins, hangers, and display fabric for premium rack',
    });
    await postExpense(ownerCtx, exp4.id);
    console.log(`  ✓ ${exp4.documentNumber} posted`);

    const exp5 = await createExpenseDraft(adminCtx, {
      date: '2026-03-03',
      amount: 3500,
      expenseCategoryId: categoryIdByName.get('Bank Charges & Fees'),
      paymentAccountId: paymentAccounts[1].id,
      description: 'Quarterly bank charges and interbank fee reconciliation',
    });
    await postExpense(adminCtx, exp5.id);
    console.log(`  ✓ ${exp5.documentNumber} posted`);

    const exp6 = await createExpenseDraft(adminCtx, {
      date: '2026-03-11',
      amount: 6500,
      expenseCategoryId: categoryIdByName.get('Tea & Refreshments'),
      paymentAccountId: paymentAccounts[2].id,
      description: 'Refreshments for buyer meetings and warehouse staff',
    });
    await postExpense(adminCtx, exp6.id);
    console.log(`  ✓ ${exp6.documentNumber} posted`);

    const exp7 = await createExpenseDraft(ownerCtx, {
      date: '2026-03-12',
      amount: 7000,
      expenseCategoryId: categoryIdByName.get('Miscellaneous'),
      paymentAccountId: paymentAccounts[0].id,
      description: 'Temporary cash expense posted in error for duplicated petty cash slip',
    });
    await postExpense(ownerCtx, exp7.id);
    await voidExpense(ownerCtx, exp7.id, 'Duplicate petty cash slip - replaced by corrected voucher');
    console.log(`  ✓ ${exp7.documentNumber} posted then VOIDED`);

    const expDraft = await createExpenseDraft(adminCtx, {
      date: '2026-03-14',
      amount: 9000,
      expenseCategoryId: categoryIdByName.get('Office Supplies'),
      paymentAccountId: paymentAccounts[0].id,
      description: 'Draft stationery purchase pending manager verification',
    });
    console.log(`  ✓ ${expDraft.documentNumber} remains DRAFT`);

    console.log('\n─── Creating import history ───');

    const importedSupplierA = await createSupplierWithAccount({
      name: 'Imported Supplier Alpha',
      phone: '+92-300-9000101',
      address: 'Import Lane, Karachi',
      notes: 'Created via simulated import commit',
      createdBy: admin.id,
    });
    const importedSupplierB = await createSupplierWithAccount({
      name: 'Imported Supplier Beta',
      phone: '+92-300-9000102',
      address: 'Import Lane, Lahore',
      notes: 'Created via simulated import commit',
      createdBy: admin.id,
    });
    const importedProductA = await createProductWithAccounts({
      name: 'Imported Cufflinks - Silver',
      sku: 'IMP-CUFF-SLV',
      category: 'Accessories',
      unit: 'piece',
      sizes: ['one-size'],
      createdBy: admin.id,
    });
    const importedProductB = await createProductWithAccounts({
      name: 'Imported Pocket Square - Navy',
      sku: 'IMP-PSQ-NAV',
      category: 'Accessories',
      unit: 'piece',
      sizes: ['one-size'],
      createdBy: admin.id,
    });

    const importPendingBatch = await prisma.importBatch.create({
      data: {
        tenantId,
        sourceType: 'CSV',
        module: 'SUPPLIERS',
        fileName: 'suppliers-pending.csv',
        status: 'PENDING_MAPPING',
        totalRows: 3,
        successRows: 0,
        failedRows: 0,
        createdBy: admin.id,
        createdAt: dateTime('2026-02-12T08:15:00.000Z'),
        updatedAt: dateTime('2026-02-12T08:15:00.000Z'),
      },
    });
    await prisma.importRow.createMany({
      data: [
        { tenantId, importBatchId: importPendingBatch.id, rowNumber: 1, rawDataJson: { Company: 'Nisa Fabrics', Phone: '+92-300-1000001' }, status: 'PENDING' },
        { tenantId, importBatchId: importPendingBatch.id, rowNumber: 2, rawDataJson: { Company: 'Raza Traders', Phone: '+92-300-1000002' }, status: 'PENDING' },
        { tenantId, importBatchId: importPendingBatch.id, rowNumber: 3, rawDataJson: { Company: 'Memon Threads', Phone: '+92-300-1000003' }, status: 'PENDING' },
      ],
    });

    const importValidatedBatch = await prisma.importBatch.create({
      data: {
        tenantId,
        sourceType: 'EXCEL',
        module: 'CUSTOMERS',
        fileName: 'customers-validated.xlsx',
        status: 'VALIDATED',
        totalRows: 4,
        successRows: 0,
        failedRows: 0,
        createdBy: owner.id,
        createdAt: dateTime('2026-02-13T09:10:00.000Z'),
        updatedAt: dateTime('2026-02-13T09:25:00.000Z'),
      },
    });
    await prisma.importRow.createMany({
      data: [
        { tenantId, importBatchId: importValidatedBatch.id, rowNumber: 1, rawDataJson: { name: 'Hassan Menswear', phone: '+92-321-0000001' }, status: 'VALID' },
        { tenantId, importBatchId: importValidatedBatch.id, rowNumber: 2, rawDataJson: { name: '', phone: '+92-321-0000002' }, status: 'INVALID', errorMessage: 'name is required' },
        { tenantId, importBatchId: importValidatedBatch.id, rowNumber: 3, rawDataJson: { name: 'Prime Cloth House', phone: '+92-321-0000003' }, status: 'VALID' },
        { tenantId, importBatchId: importValidatedBatch.id, rowNumber: 4, rawDataJson: { name: 'Boutique Hub', phone: 'abc' }, status: 'INVALID', errorMessage: 'phone format is invalid' },
      ],
    });

    const importCompletedBatch = await prisma.importBatch.create({
      data: {
        tenantId,
        sourceType: 'CSV',
        module: 'PRODUCTS',
        fileName: 'products-completed.csv',
        status: 'COMPLETED',
        totalRows: 3,
        successRows: 2,
        failedRows: 1,
        createdBy: admin.id,
        createdAt: dateTime('2026-02-14T10:40:00.000Z'),
        updatedAt: dateTime('2026-02-14T11:05:00.000Z'),
      },
    });
    await prisma.importRow.createMany({
      data: [
        { tenantId, importBatchId: importCompletedBatch.id, rowNumber: 1, rawDataJson: { name: importedProductA.name, sku: importedProductA.sku, category: 'Accessories', unit: 'piece' }, status: 'SUCCESS', createdRecordType: 'PRODUCT', createdRecordId: importedProductA.id },
        { tenantId, importBatchId: importCompletedBatch.id, rowNumber: 2, rawDataJson: { name: 'Imported Duplicate SKU', sku: 'SUIT-BLK', category: 'Accessories', unit: 'piece' }, status: 'FAILED', errorMessage: 'Duplicate SKU' },
        { tenantId, importBatchId: importCompletedBatch.id, rowNumber: 3, rawDataJson: { name: importedProductB.name, sku: importedProductB.sku, category: 'Accessories', unit: 'piece' }, status: 'SUCCESS', createdRecordType: 'PRODUCT', createdRecordId: importedProductB.id },
      ],
    });

    const importRollbackReadyBatch = await prisma.importBatch.create({
      data: {
        tenantId,
        sourceType: 'CSV',
        module: 'SUPPLIERS',
        fileName: 'suppliers-rollback-ready.csv',
        status: 'COMPLETED',
        totalRows: 2,
        successRows: 2,
        failedRows: 0,
        createdBy: owner.id,
        createdAt: dateTime('2026-02-15T07:20:00.000Z'),
        updatedAt: dateTime('2026-02-15T07:28:00.000Z'),
      },
    });
    await prisma.importRow.createMany({
      data: [
        { tenantId, importBatchId: importRollbackReadyBatch.id, rowNumber: 1, rawDataJson: { name: importedSupplierA.name, phone: importedSupplierA.phone }, status: 'SUCCESS', createdRecordType: 'SUPPLIER', createdRecordId: importedSupplierA.id },
        { tenantId, importBatchId: importRollbackReadyBatch.id, rowNumber: 2, rawDataJson: { name: importedSupplierB.name, phone: importedSupplierB.phone }, status: 'SUCCESS', createdRecordType: 'SUPPLIER', createdRecordId: importedSupplierB.id },
      ],
    });

    const importRolledBackBatch = await prisma.importBatch.create({
      data: {
        tenantId,
        sourceType: 'EXCEL',
        module: 'OPENING_BALANCES',
        fileName: 'opening-balances-rolled-back.xlsx',
        status: 'ROLLED_BACK',
        totalRows: 2,
        successRows: 2,
        failedRows: 0,
        createdBy: owner.id,
        createdAt: dateTime('2026-02-16T06:30:00.000Z'),
        updatedAt: dateTime('2026-02-16T06:45:00.000Z'),
      },
    });
    await prisma.importRow.createMany({
      data: [
        { tenantId, importBatchId: importRolledBackBatch.id, rowNumber: 1, rawDataJson: { accountName: 'Main Cash', amount: '450000', previousOpeningBalance: 500000 }, status: 'VALID' },
        { tenantId, importBatchId: importRolledBackBatch.id, rowNumber: 2, rawDataJson: { accountName: 'HBL Business', amount: '1800000', previousOpeningBalance: 2000000 }, status: 'VALID' },
      ],
    });
    console.log('  ✓ Imports: 5 batches seeded (pending, validated, completed, rollback-ready, rolled-back)');

    const [supplierCount, customerCount, productCount, variantCount, paymentAccountCount, importBatchCount] = await Promise.all([
      prisma.supplier.count({ where: { tenantId } }),
      prisma.customer.count({ where: { tenantId } }),
      prisma.product.count({ where: { tenantId } }),
      prisma.productVariant.count({ where: { tenantId } }),
      prisma.paymentAccount.count({ where: { tenantId } }),
      prisma.importBatch.count({ where: { tenantId } }),
    ]);
    const transactionCounts = await prisma.transaction.groupBy({
      by: ['type', 'status'],
      where: { tenantId },
      _count: true,
    });
    const expenseCounts = await prisma.expense.groupBy({
      by: ['status'],
      where: { tenantId },
      _count: true,
    });
    const journalCounts = await prisma.journalEntry.groupBy({
      by: ['sourceType'],
      where: { tenantId },
      _count: true,
    });
    const profitLossPreview = await prisma.$queryRaw<Array<{
      sales_revenue: bigint;
      sales_returns: bigint;
      cogs: bigint;
      operating_expenses: bigint;
    }>>`
      WITH revenue AS (
        SELECT
          COALESCE(SUM(CASE WHEN a.subtype = 'SALES_REVENUE' THEN jl.credit - jl.debit ELSE 0 END), 0)::bigint AS sales_revenue,
          COALESCE(SUM(CASE WHEN a.subtype = 'SALES_RETURNS' THEN jl.debit - jl.credit ELSE 0 END), 0)::bigint AS sales_returns
        FROM journal_entry_lines jl
        JOIN journal_entries je ON je.id = jl.journal_entry_id
        JOIN accounts a ON a.id = jl.account_id
        WHERE je.tenant_id = ${tenantId}::uuid
          AND je.is_void = false
          AND je.date BETWEEN ${PROFIT_LOSS_FROM}::date AND ${PROFIT_LOSS_TO}::date
          AND a.subtype IN ('SALES_REVENUE', 'SALES_RETURNS')
      ),
      cogs AS (
        SELECT COALESCE(SUM(jl.debit - jl.credit), 0)::bigint AS cogs
        FROM journal_entry_lines jl
        JOIN journal_entries je ON je.id = jl.journal_entry_id
        JOIN accounts a ON a.id = jl.account_id
        WHERE je.tenant_id = ${tenantId}::uuid
          AND je.is_void = false
          AND je.date BETWEEN ${PROFIT_LOSS_FROM}::date AND ${PROFIT_LOSS_TO}::date
          AND a.subtype = 'COST_OF_GOODS_SOLD'
      ),
      expenses AS (
        SELECT COALESCE(SUM(jl.debit - jl.credit), 0)::bigint AS operating_expenses
        FROM journal_entry_lines jl
        JOIN journal_entries je ON je.id = jl.journal_entry_id
        JOIN accounts a ON a.id = jl.account_id
        WHERE je.tenant_id = ${tenantId}::uuid
          AND je.is_void = false
          AND je.date BETWEEN ${PROFIT_LOSS_FROM}::date AND ${PROFIT_LOSS_TO}::date
          AND a.subtype = 'OPERATING_EXPENSE'
      )
      SELECT revenue.sales_revenue, revenue.sales_returns, cogs.cogs, expenses.operating_expenses
      FROM revenue, cogs, expenses
    `;

    console.log('\n═══ SEED SUMMARY ═══');
    console.log(`Tenant:           ${tenant.name}`);
    console.log('Users:            3 (OWNER, ADMIN, STAFF)');
    console.log(`Suppliers:        ${supplierCount}`);
    console.log(`Customers:        ${customerCount}`);
    console.log(`Products:         ${productCount} (${variantCount} variants)`);
    console.log(`Payment Accounts: ${paymentAccountCount}`);
    console.log(`Import Batches:   ${importBatchCount}`);
    console.log('Transactions:');
    for (const row of transactionCounts) {
      console.log(`  ${row.type} [${row.status}]: ${row._count}`);
    }
    console.log('Expenses:');
    for (const row of expenseCounts) {
      console.log(`  ${row.status}: ${row._count}`);
    }
    console.log('Journal Entries:');
    for (const row of journalCounts) {
      console.log(`  ${row.sourceType}: ${row._count}`);
    }
    console.log('Profit/Loss Preview:');
    console.log(`  Range: ${PROFIT_LOSS_FROM} to ${PROFIT_LOSS_TO}`);
    console.log(`  Sales Revenue:      PKR ${Number(profitLossPreview[0].sales_revenue).toLocaleString()}`);
    console.log(`  Sales Returns:      PKR ${Number(profitLossPreview[0].sales_returns).toLocaleString()}`);
    console.log(`  Cost of Goods Sold: PKR ${Number(profitLossPreview[0].cogs).toLocaleString()}`);
    console.log(`  Operating Expenses: PKR ${Number(profitLossPreview[0].operating_expenses).toLocaleString()}`);
    console.log('\nLogin credentials:');
    console.log('  OWNER: owner@persona.pk / Owner@123');
    console.log('  ADMIN: admin@persona.pk / Admin@123');
    console.log('  STAFF: staff@persona.pk / Staff@123');
    console.log('\n✅ Seed complete!\n');
  } finally {
    await app.close();
  }
}

seed()
  .catch((error) => {
    console.error('Seed failed:', error);
    process.exit(1);
  })
  .finally(async () => {
    await prisma.$disconnect();
  });
