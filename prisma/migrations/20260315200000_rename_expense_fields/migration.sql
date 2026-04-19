-- Rename expense fields to match plan API contract
-- note → description, category_id → expense_category_id

ALTER TABLE expenses RENAME COLUMN note TO description;
ALTER TABLE expenses RENAME COLUMN category_id TO expense_category_id;

-- Drop and recreate the index that referenced category_id
DROP INDEX IF EXISTS "expenses_tenant_id_category_id_expense_date_idx";
CREATE INDEX "expenses_tenant_id_expense_category_id_expense_date_idx"
  ON expenses (tenant_id, expense_category_id, expense_date);
