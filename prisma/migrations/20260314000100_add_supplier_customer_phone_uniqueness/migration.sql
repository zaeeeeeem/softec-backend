-- Enforce required, per-tenant unique phone numbers for suppliers and customers.
-- Existing legacy rows may have blank or duplicate phones, so remediate them first
-- before switching the columns to NOT NULL and creating the unique indexes.

UPDATE suppliers
SET phone = NULL
WHERE btrim(COALESCE(phone, '')) = '';

UPDATE suppliers s
SET phone = '+999' || LPAD(m.seq::text, 9, '0')
FROM (
  SELECT id, ROW_NUMBER() OVER (ORDER BY created_at, id) AS seq
  FROM suppliers
  WHERE phone IS NULL
) m
WHERE s.id = m.id;

UPDATE suppliers s
SET phone = '+998' || LPAD(d.seq::text, 9, '0')
FROM (
  SELECT
    id,
    ROW_NUMBER() OVER (ORDER BY tenant_id, created_at, id) AS seq
  FROM (
    SELECT
      id,
      tenant_id,
      created_at,
      ROW_NUMBER() OVER (
        PARTITION BY tenant_id, phone
        ORDER BY created_at, id
      ) AS phone_rank
    FROM suppliers
  ) ranked
  WHERE phone_rank > 1
) d
WHERE s.id = d.id;

UPDATE customers
SET phone = NULL
WHERE btrim(COALESCE(phone, '')) = '';

UPDATE customers c
SET phone = '+997' || LPAD(m.seq::text, 9, '0')
FROM (
  SELECT id, ROW_NUMBER() OVER (ORDER BY created_at, id) AS seq
  FROM customers
  WHERE phone IS NULL
) m
WHERE c.id = m.id;

UPDATE customers c
SET phone = '+996' || LPAD(d.seq::text, 9, '0')
FROM (
  SELECT
    id,
    ROW_NUMBER() OVER (ORDER BY tenant_id, created_at, id) AS seq
  FROM (
    SELECT
      id,
      tenant_id,
      created_at,
      ROW_NUMBER() OVER (
        PARTITION BY tenant_id, phone
        ORDER BY created_at, id
      ) AS phone_rank
    FROM customers
  ) ranked
  WHERE phone_rank > 1
) d
WHERE c.id = d.id;

ALTER TABLE suppliers
  ALTER COLUMN phone SET NOT NULL;

ALTER TABLE customers
  ALTER COLUMN phone SET NOT NULL;

CREATE UNIQUE INDEX suppliers_tenant_phone_unique
  ON suppliers(tenant_id, phone);

CREATE UNIQUE INDEX customers_tenant_phone_unique
  ON customers(tenant_id, phone);
