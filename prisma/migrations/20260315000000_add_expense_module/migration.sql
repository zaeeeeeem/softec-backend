ALTER TYPE "LedgerEntryType" ADD VALUE IF NOT EXISTS 'EXPENSE_DEBIT';
ALTER TYPE "LedgerEntryType" ADD VALUE IF NOT EXISTS 'EXPENSE_CREDIT';
ALTER TYPE "LedgerEntryType" ADD VALUE IF NOT EXISTS 'OPENING_EQUITY_CREDIT';

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_type WHERE typname = 'ExpenseStatus') THEN
    CREATE TYPE "ExpenseStatus" AS ENUM ('DRAFT', 'POSTED', 'VOIDED');
  END IF;
END $$;

CREATE TABLE "expense_categories" (
  "id" UUID NOT NULL,
  "tenant_id" UUID NOT NULL,
  "name" TEXT NOT NULL,
  "description" TEXT,
  "is_system" BOOLEAN NOT NULL DEFAULT false,
  "status" TEXT NOT NULL DEFAULT 'ACTIVE',
  "created_by" UUID,
  "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updated_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,

  CONSTRAINT "expense_categories_pkey" PRIMARY KEY ("id")
);

CREATE TABLE "expenses" (
  "id" UUID NOT NULL,
  "tenant_id" UUID NOT NULL,
  "expense_date" DATE NOT NULL,
  "amount" INTEGER NOT NULL,
  "category_id" UUID NOT NULL,
  "payment_account_id" UUID,
  "note" TEXT,
  "status" "ExpenseStatus" NOT NULL DEFAULT 'DRAFT',
  "series" TEXT,
  "document_number" TEXT,
  "idempotency_key" TEXT,
  "void_reason" TEXT,
  "voided_at" TIMESTAMPTZ(6),
  "voided_by" UUID,
  "created_by" UUID,
  "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updated_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,

  CONSTRAINT "expenses_pkey" PRIMARY KEY ("id")
);

ALTER TABLE "ledger_entries"
  ALTER COLUMN "transaction_id" DROP NOT NULL,
  ADD COLUMN "expense_id" UUID,
  ADD COLUMN "expense_category_id" UUID;

ALTER TABLE "payment_entries"
  ALTER COLUMN "transaction_id" DROP NOT NULL,
  ADD COLUMN "expense_id" UUID;

CREATE UNIQUE INDEX "expense_categories_tenant_id_name_key"
ON "expense_categories"("tenant_id", "name");

CREATE INDEX "expense_categories_tenant_id_status_name_idx"
ON "expense_categories"("tenant_id", "status", "name");

CREATE UNIQUE INDEX "expenses_tenant_id_idempotency_key_key"
ON "expenses"("tenant_id", "idempotency_key");

CREATE UNIQUE INDEX "expenses_tenant_id_series_document_number_key"
ON "expenses"("tenant_id", "series", "document_number");

CREATE INDEX "expenses_tenant_id_expense_date_idx"
ON "expenses"("tenant_id", "expense_date");

CREATE INDEX "expenses_tenant_id_status_expense_date_idx"
ON "expenses"("tenant_id", "status", "expense_date");

CREATE INDEX "expenses_tenant_id_category_id_expense_date_idx"
ON "expenses"("tenant_id", "category_id", "expense_date");

CREATE INDEX "ledger_entries_tenant_id_expense_id_transaction_date_idx"
ON "ledger_entries"("tenant_id", "expense_id", "transaction_date");

CREATE INDEX "ledger_entries_tenant_id_expense_category_id_transaction_date_idx"
ON "ledger_entries"("tenant_id", "expense_category_id", "transaction_date");

CREATE INDEX "payment_entries_tenant_id_expense_id_transaction_date_idx"
ON "payment_entries"("tenant_id", "expense_id", "transaction_date");

ALTER TABLE "expense_categories"
  ADD CONSTRAINT "expense_categories_tenant_id_fkey"
  FOREIGN KEY ("tenant_id") REFERENCES "tenants"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
  ADD CONSTRAINT "expense_categories_created_by_fkey"
  FOREIGN KEY ("created_by") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;

ALTER TABLE "expenses"
  ADD CONSTRAINT "expenses_tenant_id_fkey"
  FOREIGN KEY ("tenant_id") REFERENCES "tenants"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
  ADD CONSTRAINT "expenses_category_id_fkey"
  FOREIGN KEY ("category_id") REFERENCES "expense_categories"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
  ADD CONSTRAINT "expenses_payment_account_id_fkey"
  FOREIGN KEY ("payment_account_id") REFERENCES "payment_accounts"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
  ADD CONSTRAINT "expenses_created_by_fkey"
  FOREIGN KEY ("created_by") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE,
  ADD CONSTRAINT "expenses_voided_by_fkey"
  FOREIGN KEY ("voided_by") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;

ALTER TABLE "ledger_entries"
  ADD CONSTRAINT "ledger_entries_expense_id_fkey"
  FOREIGN KEY ("expense_id") REFERENCES "expenses"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
  ADD CONSTRAINT "ledger_entries_expense_category_id_fkey"
  FOREIGN KEY ("expense_category_id") REFERENCES "expense_categories"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

ALTER TABLE "payment_entries"
  ADD CONSTRAINT "payment_entries_expense_id_fkey"
  FOREIGN KEY ("expense_id") REFERENCES "expenses"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

INSERT INTO "expense_categories" (
  "id", "tenant_id", "name", "description", "is_system", "status", "created_at", "updated_at"
)
SELECT
  gen_random_uuid(),
  t.id,
  v.name,
  v.description,
  true,
  'ACTIVE',
  CURRENT_TIMESTAMP,
  CURRENT_TIMESTAMP
FROM "tenants" t
CROSS JOIN (
  VALUES
    ('Opening Equity', 'System category for opening balance counterpart entries'),
    ('Delivery Expense', 'System category for delivery charges on purchases')
) AS v(name, description)
WHERE NOT EXISTS (
  SELECT 1
  FROM "expense_categories" ec
  WHERE ec."tenant_id" = t.id
    AND ec."name" = v.name
);
