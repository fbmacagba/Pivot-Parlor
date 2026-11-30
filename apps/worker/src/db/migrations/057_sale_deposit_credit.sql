-- 057: the deposit a customer already paid online, credited against a sale.
-- Chain-only like 035/039 (sales is not in schema.sql, so schema.sql is untouched).
ALTER TABLE sales ADD COLUMN deposit_credit_pence INTEGER NOT NULL DEFAULT 0;
