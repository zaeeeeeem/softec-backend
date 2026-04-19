-- Control Account Model: add entity FK columns to journal_entry_lines
-- Replaces sub-account-per-entity pattern (capped at 99 per type).
-- Control accounts: 1000 (CASH), 1100 (AR), 1200 (INV), 2000 (AP)
-- Subsidiary ledger lives on these FK columns instead.

ALTER TABLE "journal_entry_lines"
  ADD COLUMN "customer_id"        UUID,
  ADD COLUMN "supplier_id"        UUID,
  ADD COLUMN "variant_id"         UUID,
  ADD COLUMN "payment_account_id" UUID;

ALTER TABLE "journal_entry_lines"
  ADD CONSTRAINT "journal_entry_lines_customer_id_fkey"
    FOREIGN KEY ("customer_id") REFERENCES "customers"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
  ADD CONSTRAINT "journal_entry_lines_supplier_id_fkey"
    FOREIGN KEY ("supplier_id") REFERENCES "suppliers"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
  ADD CONSTRAINT "journal_entry_lines_variant_id_fkey"
    FOREIGN KEY ("variant_id") REFERENCES "product_variants"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
  ADD CONSTRAINT "journal_entry_lines_payment_account_id_fkey"
    FOREIGN KEY ("payment_account_id") REFERENCES "payment_accounts"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

CREATE INDEX "journal_entry_lines_customer_id_idx"        ON "journal_entry_lines"("customer_id");
CREATE INDEX "journal_entry_lines_supplier_id_idx"        ON "journal_entry_lines"("supplier_id");
CREATE INDEX "journal_entry_lines_variant_id_idx"         ON "journal_entry_lines"("variant_id");
CREATE INDEX "journal_entry_lines_payment_account_id_idx" ON "journal_entry_lines"("payment_account_id");
