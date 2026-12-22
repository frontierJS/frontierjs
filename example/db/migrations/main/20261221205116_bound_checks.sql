-- Litestone migration
-- Created:   2026-12-21T20:51:16.133Z
-- Class:     unknown
-- Changes:
--     ~ flow  [rebuild]
--         ~ CHECK constraints changed (an enum's members, a numeric bound, or an @check)
--     ~ discount  [rebuild]
--         ~ CHECK constraints changed (an enum's members, a numeric bound, or an @check)
--     ~ shipping_method  [rebuild]
--         ~ CHECK constraints changed (an enum's members, a numeric bound, or an @check)
--     ~ tax_rate  [rebuild]
--         ~ CHECK constraints changed (an enum's members, a numeric bound, or an @check)
--     ~ pay_rate  [rebuild]
--         ~ CHECK constraints changed (an enum's members, a numeric bound, or an @check)
--     ~ pay_run  [rebuild]
--         ~ CHECK constraints changed (an enum's members, a numeric bound, or an @check)
--     ~ product_variant  [rebuild]
--         ~ CHECK constraints changed (an enum's members, a numeric bound, or an @check)
--     ~ order  [rebuild]
--         ~ CHECK constraints changed (an enum's members, a numeric bound, or an @check)
--     ~ payment_method  [rebuild]
--         ~ CHECK constraints changed (an enum's members, a numeric bound, or an @check)
--     ~ plan_version  [rebuild]
--         ~ CHECK constraints changed (an enum's members, a numeric bound, or an @check)
--     ~ pay_window  [rebuild]
--         ~ CHECK constraints changed (an enum's members, a numeric bound, or an @check)
--     ~ inventory_movement  [rebuild]
--         ~ CHECK constraints changed (an enum's members, a numeric bound, or an @check)
--     ~ stocktake_count  [rebuild]
--         ~ CHECK constraints changed (an enum's members, a numeric bound, or an @check)
--     ~ order_line  [rebuild]
--         ~ CHECK constraints changed (an enum's members, a numeric bound, or an @check)
--     ~ cart_line  [rebuild]
--         ~ CHECK constraints changed (an enum's members, a numeric bound, or an @check)
--     ~ stock_reservation  [rebuild]
--         ~ CHECK constraints changed (an enum's members, a numeric bound, or an @check)
--     ~ subscription  [rebuild]
--         ~ CHECK constraints changed (an enum's members, a numeric bound, or an @check)
--     ~ payslip  [rebuild]
--         ~ CHECK constraints changed (an enum's members, a numeric bound, or an @check)
--     ~ invoice  [rebuild]
--         ~ CHECK constraints changed (an enum's members, a numeric bound, or an @check)
--     ~ payment  [rebuild]
--         ~ CHECK constraints changed (an enum's members, a numeric bound, or an @check)
--     ~ invoice_line  [rebuild]
--         ~ CHECK constraints changed (an enum's members, a numeric bound, or an @check)
--     ~ credit_note  [rebuild]
--         ~ CHECK constraints changed (an enum's members, a numeric bound, or an @check)


PRAGMA foreign_keys = OFF;
BEGIN;

-- ─── modified tables ───────────────────────────────────────────────

-- rebuild "flow" — full table reconstruction required
CREATE TABLE "flow__new" (
  "id" TEXT NOT NULL PRIMARY KEY DEFAULT (lower(hex(randomblob(4))) || '-' || lower(hex(randomblob(2))) || '-4' || substr(lower(hex(randomblob(2))),2) || '-' || substr('89ab',abs(random()) % 4 + 1, 1) || substr(lower(hex(randomblob(2))),2) || '-' || lower(hex(randomblob(6)))),
  "name" TEXT NOT NULL,
  "description" TEXT,
  "status" TEXT NOT NULL DEFAULT 'draft',
  "currentVersion" INTEGER,
  "ownerId" TEXT NOT NULL,
  "runsPerMinute" INTEGER CHECK (("runsPerMinute") >= 1),
  "maxWrites" INTEGER NOT NULL DEFAULT 1000 CHECK (("maxWrites") >= 0),
  "createdAt" TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  "updatedAt" TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  CHECK ("status" IN ('draft', 'active', 'paused', 'archived'))
) STRICT;

INSERT INTO "flow__new" ("id", "name", "description", "status", "currentVersion", "ownerId", "runsPerMinute", "maxWrites", "createdAt", "updatedAt")
  SELECT "id", "name", "description", "status", "currentVersion", "ownerId", "runsPerMinute", "maxWrites", "createdAt", "updatedAt" FROM "flow";

-- the copy must not have lost rows — the next statement drops the original
CREATE TEMP TABLE "_litestone_rowcount" (
  ok INTEGER CONSTRAINT "rebuild of flow lost rows" CHECK (ok = 1)
);
INSERT INTO "_litestone_rowcount" (ok)
  SELECT CASE WHEN (SELECT count(*) FROM "flow__new") = (SELECT count(*) FROM "flow") THEN 1 ELSE 0 END;
DROP TABLE "_litestone_rowcount";

DROP TABLE "flow";
ALTER TABLE "flow__new" RENAME TO "flow";

-- recreate indexes for "flow"
CREATE INDEX IF NOT EXISTS "idx_flow_status" ON "flow" ("status");
CREATE INDEX IF NOT EXISTS "idx_flow_ownerId" ON "flow" ("ownerId");

-- rebuild "discount" — full table reconstruction required
CREATE TABLE "discount__new" (
  "id" INTEGER NOT NULL PRIMARY KEY AUTOINCREMENT,
  "code" TEXT NOT NULL UNIQUE,
  "label" TEXT NOT NULL,
  "kind" TEXT NOT NULL DEFAULT 'percent',
  "value" INTEGER NOT NULL CONSTRAINT "value_scale_2" CHECK ("value" BETWEEN -9007199254740991 AND 9007199254740991) CHECK (("value") >= 0),
  "minSubtotal" INTEGER NOT NULL DEFAULT 0 CHECK ("minSubtotal" BETWEEN -9007199254740991 AND 9007199254740991) CHECK (("minSubtotal") >= 0),
  "audience" TEXT,
  "startsAt" TEXT,
  "endsAt" TEXT,
  "maxRedemptions" INTEGER CHECK (("maxRedemptions") >= 1),
  "redemptions" INTEGER NOT NULL DEFAULT 0 CHECK (("redemptions") >= 0),
  "isActive" INTEGER NOT NULL DEFAULT 1,
  "createdAt" TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  CHECK ("kind" IN ('percent', 'fixed')),
  CHECK (maxRedemptions IS NULL OR redemptions <= maxRedemptions),
  CHECK (startsAt IS NULL OR endsAt IS NULL OR startsAt < endsAt),
  CHECK (kind != 'percent' OR value <= 10000)
) STRICT;

INSERT INTO "discount__new" ("id", "code", "label", "kind", "value", "minSubtotal", "audience", "startsAt", "endsAt", "maxRedemptions", "redemptions", "isActive", "createdAt")
  SELECT "id", "code", "label", "kind", "value", "minSubtotal", "audience", "startsAt", "endsAt", "maxRedemptions", "redemptions", "isActive", "createdAt" FROM "discount";

-- the copy must not have lost rows — the next statement drops the original
CREATE TEMP TABLE "_litestone_rowcount" (
  ok INTEGER CONSTRAINT "rebuild of discount lost rows" CHECK (ok = 1)
);
INSERT INTO "_litestone_rowcount" (ok)
  SELECT CASE WHEN (SELECT count(*) FROM "discount__new") = (SELECT count(*) FROM "discount") THEN 1 ELSE 0 END;
DROP TABLE "_litestone_rowcount";

DROP TABLE "discount";
ALTER TABLE "discount__new" RENAME TO "discount";

-- rebuild "shipping_method" — full table reconstruction required
CREATE TABLE "shipping_method__new" (
  "id" INTEGER NOT NULL PRIMARY KEY AUTOINCREMENT,
  "name" TEXT NOT NULL UNIQUE,
  "description" TEXT,
  "price" INTEGER NOT NULL CHECK ("price" BETWEEN -9007199254740991 AND 9007199254740991) CHECK (("price") >= 0),
  "freeOver" INTEGER CHECK ("freeOver" BETWEEN -9007199254740991 AND 9007199254740991) CHECK (("freeOver") >= 0),
  "position" INTEGER NOT NULL DEFAULT 0,
  "isActive" INTEGER NOT NULL DEFAULT 1,
  "version" INTEGER NOT NULL DEFAULT 1
) STRICT;

INSERT INTO "shipping_method__new" ("id", "name", "description", "price", "freeOver", "position", "isActive", "version")
  SELECT "id", "name", "description", "price", "freeOver", "position", "isActive", "version" FROM "shipping_method";

-- the copy must not have lost rows — the next statement drops the original
CREATE TEMP TABLE "_litestone_rowcount" (
  ok INTEGER CONSTRAINT "rebuild of shipping_method lost rows" CHECK (ok = 1)
);
INSERT INTO "_litestone_rowcount" (ok)
  SELECT CASE WHEN (SELECT count(*) FROM "shipping_method__new") = (SELECT count(*) FROM "shipping_method") THEN 1 ELSE 0 END;
DROP TABLE "_litestone_rowcount";

DROP TABLE "shipping_method";
ALTER TABLE "shipping_method__new" RENAME TO "shipping_method";

-- rebuild "tax_rate" — full table reconstruction required
CREATE TABLE "tax_rate__new" (
  "id" INTEGER NOT NULL PRIMARY KEY AUTOINCREMENT,
  "label" TEXT NOT NULL,
  "rate" REAL NOT NULL CHECK (("rate") >= 0) CHECK (("rate") <= 1),
  "isDefault" INTEGER NOT NULL DEFAULT 0,
  "isActive" INTEGER NOT NULL DEFAULT 1,
  "version" INTEGER NOT NULL DEFAULT 1
) STRICT;

INSERT INTO "tax_rate__new" ("id", "label", "rate", "isDefault", "isActive", "version")
  SELECT "id", "label", "rate", "isDefault", "isActive", "version" FROM "tax_rate";

-- the copy must not have lost rows — the next statement drops the original
CREATE TEMP TABLE "_litestone_rowcount" (
  ok INTEGER CONSTRAINT "rebuild of tax_rate lost rows" CHECK (ok = 1)
);
INSERT INTO "_litestone_rowcount" (ok)
  SELECT CASE WHEN (SELECT count(*) FROM "tax_rate__new") = (SELECT count(*) FROM "tax_rate") THEN 1 ELSE 0 END;
DROP TABLE "_litestone_rowcount";

DROP TABLE "tax_rate";
ALTER TABLE "tax_rate__new" RENAME TO "tax_rate";

-- rebuild "pay_rate" — full table reconstruction required
CREATE TABLE "pay_rate__new" (
  "id" INTEGER NOT NULL PRIMARY KEY AUTOINCREMENT,
  "kind" TEXT NOT NULL,
  "fromAmount" INTEGER NOT NULL DEFAULT 0 CHECK ("fromAmount" BETWEEN -9007199254740991 AND 9007199254740991) CHECK (("fromAmount") >= 0),
  "toAmount" INTEGER CHECK ("toAmount" BETWEEN -9007199254740991 AND 9007199254740991) CHECK (("toAmount") >= 0),
  "percent" INTEGER NOT NULL CONSTRAINT "percent_scale_2" CHECK ("percent" BETWEEN -9007199254740991 AND 9007199254740991) CHECK (("percent") >= 0) CHECK (("percent") <= 10000),
  "effectiveFrom" TEXT NOT NULL,
  "effectiveTo" TEXT,
  CHECK ("kind" IN ('incomeTax', 'employeePension', 'employerPension', 'employerNI')),
  CHECK (toAmount IS NULL OR fromAmount < toAmount),
  CHECK (effectiveTo IS NULL OR effectiveFrom < effectiveTo)
) STRICT;

INSERT INTO "pay_rate__new" ("id", "kind", "fromAmount", "toAmount", "percent", "effectiveFrom", "effectiveTo")
  SELECT "id", "kind", "fromAmount", "toAmount", "percent", "effectiveFrom", "effectiveTo" FROM "pay_rate";

-- the copy must not have lost rows — the next statement drops the original
CREATE TEMP TABLE "_litestone_rowcount" (
  ok INTEGER CONSTRAINT "rebuild of pay_rate lost rows" CHECK (ok = 1)
);
INSERT INTO "_litestone_rowcount" (ok)
  SELECT CASE WHEN (SELECT count(*) FROM "pay_rate__new") = (SELECT count(*) FROM "pay_rate") THEN 1 ELSE 0 END;
DROP TABLE "_litestone_rowcount";

DROP TABLE "pay_rate";
ALTER TABLE "pay_rate__new" RENAME TO "pay_rate";

-- recreate indexes for "pay_rate"
CREATE UNIQUE INDEX IF NOT EXISTS "uniq_pay_rate_kind_fromAmount" ON "pay_rate" ("kind", "fromAmount") WHERE "effectiveTo" IS NULL;

-- rebuild "pay_run" — full table reconstruction required
CREATE TABLE "pay_run__new" (
  "id" INTEGER NOT NULL PRIMARY KEY AUTOINCREMENT,
  "reference" TEXT NOT NULL UNIQUE,
  "periodStart" TEXT NOT NULL,
  "periodEnd" TEXT NOT NULL,
  "payDate" TEXT NOT NULL,
  "periodsPerYear" INTEGER NOT NULL DEFAULT 12 CHECK (("periodsPerYear") >= 1) CHECK (("periodsPerYear") <= 53),
  "periodIndex" INTEGER NOT NULL DEFAULT 0 CHECK (("periodIndex") >= 0) CHECK (("periodIndex") <= 52),
  "status" TEXT NOT NULL DEFAULT 'draft',
  "headcount" INTEGER,
  "approvedBy" TEXT,
  "approvedAt" TEXT,
  "paidAt" TEXT,
  CHECK ("status" IN ('draft', 'calculated', 'approved', 'paid')),
  CHECK (periodStart < periodEnd),
  CHECK (periodIndex < periodsPerYear)
) STRICT;

INSERT INTO "pay_run__new" ("id", "reference", "periodStart", "periodEnd", "payDate", "periodsPerYear", "periodIndex", "status", "headcount", "approvedBy", "approvedAt", "paidAt")
  SELECT "id", "reference", "periodStart", "periodEnd", "payDate", "periodsPerYear", "periodIndex", "status", "headcount", "approvedBy", "approvedAt", "paidAt" FROM "pay_run";

-- the copy must not have lost rows — the next statement drops the original
CREATE TEMP TABLE "_litestone_rowcount" (
  ok INTEGER CONSTRAINT "rebuild of pay_run lost rows" CHECK (ok = 1)
);
INSERT INTO "_litestone_rowcount" (ok)
  SELECT CASE WHEN (SELECT count(*) FROM "pay_run__new") = (SELECT count(*) FROM "pay_run") THEN 1 ELSE 0 END;
DROP TABLE "_litestone_rowcount";

DROP TABLE "pay_run";
ALTER TABLE "pay_run__new" RENAME TO "pay_run";

-- rebuild "product_variant" — full table reconstruction required
CREATE TABLE "product_variant__new" (
  "id" INTEGER NOT NULL PRIMARY KEY AUTOINCREMENT,
  "productId" INTEGER NOT NULL,
  "sku" TEXT NOT NULL UNIQUE,
  "color" TEXT NOT NULL DEFAULT 'Default',
  "size" TEXT NOT NULL DEFAULT 'one',
  "price" INTEGER NOT NULL CHECK ("price" BETWEEN -9007199254740991 AND 9007199254740991) CHECK (("price") >= 0),
  "barcode" TEXT UNIQUE,
  "stock" INTEGER NOT NULL DEFAULT 0 CHECK (("stock") >= 0),
  "version" INTEGER NOT NULL DEFAULT 1,
  "isActive" INTEGER NOT NULL DEFAULT 1,
  "createdAt" TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  "deletedAt" TEXT,
  CHECK ("size" IN ('one', 'xs', 's', 'm', 'l', 'xl', 'xxl')),
  UNIQUE ("productId", "color", "size"),
  FOREIGN KEY ("productId") REFERENCES "product" ("id") ON DELETE CASCADE
) STRICT;

INSERT INTO "product_variant__new" ("id", "productId", "sku", "color", "size", "price", "barcode", "stock", "version", "isActive", "createdAt", "deletedAt")
  SELECT "id", "productId", "sku", "color", "size", "price", "barcode", "stock", "version", "isActive", "createdAt", "deletedAt" FROM "product_variant";

-- the copy must not have lost rows — the next statement drops the original
CREATE TEMP TABLE "_litestone_rowcount" (
  ok INTEGER CONSTRAINT "rebuild of product_variant lost rows" CHECK (ok = 1)
);
INSERT INTO "_litestone_rowcount" (ok)
  SELECT CASE WHEN (SELECT count(*) FROM "product_variant__new") = (SELECT count(*) FROM "product_variant") THEN 1 ELSE 0 END;
DROP TABLE "_litestone_rowcount";

DROP TABLE "product_variant";
ALTER TABLE "product_variant__new" RENAME TO "product_variant";

-- recreate indexes for "product_variant"
CREATE INDEX IF NOT EXISTS "idx_product_variant_productId" ON "product_variant" ("productId") WHERE ("deletedAt" IS NULL) AND ("isActive" = 1);
CREATE INDEX IF NOT EXISTS "idx_product_variant_deletedAt" ON "product_variant" ("deletedAt") WHERE "deletedAt" IS NULL;

-- "order": views over it, dropped for the rebuild and restored after
DROP VIEW IF EXISTS "revenueByStatus";

-- rebuild "order" — full table reconstruction required
CREATE TABLE "order__new" (
  "id" INTEGER NOT NULL PRIMARY KEY AUTOINCREMENT,
  "reference" TEXT NOT NULL UNIQUE,
  "status" TEXT NOT NULL DEFAULT 'pending',
  "subtotal" INTEGER NOT NULL DEFAULT 0 CHECK ("subtotal" BETWEEN -9007199254740991 AND 9007199254740991) CHECK (("subtotal") >= 0),
  "discountCode" TEXT,
  "discountLabel" TEXT,
  "discount" INTEGER NOT NULL DEFAULT 0 CHECK ("discount" BETWEEN -9007199254740991 AND 9007199254740991) CHECK (("discount") >= 0),
  "shippingLabel" TEXT,
  "shipping" INTEGER NOT NULL DEFAULT 0 CHECK ("shipping" BETWEEN -9007199254740991 AND 9007199254740991) CHECK (("shipping") >= 0),
  "taxLabel" TEXT,
  "taxRate" REAL NOT NULL DEFAULT 0 CHECK (("taxRate") >= 0),
  "tax" INTEGER NOT NULL DEFAULT 0 CHECK ("tax" BETWEEN -9007199254740991 AND 9007199254740991) CHECK (("tax") >= 0),
  "total" INTEGER NOT NULL DEFAULT 0 CHECK ("total" BETWEEN -9007199254740991 AND 9007199254740991) CHECK (("total") >= 0),
  "note" TEXT,
  "customerId" INTEGER NOT NULL,
  "trackingCode" TEXT,
  "createdAt" TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  "deletedAt" TEXT,
  CHECK ("status" IN ('pending', 'paid', 'shipped', 'refunded', 'cancelled')),
  CHECK (subtotal = 0 OR total = subtotal - discount + shipping + tax),
  CHECK (discount <= subtotal),
  FOREIGN KEY ("customerId") REFERENCES "customer" ("id") ON DELETE CASCADE
) STRICT;

INSERT INTO "order__new" ("id", "reference", "status", "subtotal", "discountCode", "discountLabel", "discount", "shippingLabel", "shipping", "taxLabel", "taxRate", "tax", "total", "note", "customerId", "trackingCode", "createdAt", "deletedAt")
  SELECT "id", "reference", "status", "subtotal", "discountCode", "discountLabel", "discount", "shippingLabel", "shipping", "taxLabel", "taxRate", "tax", "total", "note", "customerId", "trackingCode", "createdAt", "deletedAt" FROM "order";

-- the copy must not have lost rows — the next statement drops the original
CREATE TEMP TABLE "_litestone_rowcount" (
  ok INTEGER CONSTRAINT "rebuild of order lost rows" CHECK (ok = 1)
);
INSERT INTO "_litestone_rowcount" (ok)
  SELECT CASE WHEN (SELECT count(*) FROM "order__new") = (SELECT count(*) FROM "order") THEN 1 ELSE 0 END;
DROP TABLE "_litestone_rowcount";

DROP TABLE "order";
ALTER TABLE "order__new" RENAME TO "order";

-- recreate indexes for "order"
CREATE INDEX IF NOT EXISTS "idx_order_customerId" ON "order" ("customerId") WHERE "deletedAt" IS NULL;
CREATE INDEX IF NOT EXISTS "idx_order_deletedAt" ON "order" ("deletedAt") WHERE "deletedAt" IS NULL;

CREATE VIEW "revenueByStatus" AS
SELECT status, COUNT(*) AS orders, SUM(total) AS total FROM [order] WHERE deletedAt IS NULL GROUP BY status;
SELECT 1 FROM "revenueByStatus" LIMIT 0;

-- rebuild "payment_method" — full table reconstruction required
CREATE TABLE "payment_method__new" (
  "id" INTEGER NOT NULL PRIMARY KEY AUTOINCREMENT,
  "customerId" INTEGER NOT NULL,
  "providerRef" TEXT NOT NULL UNIQUE,
  "brand" TEXT NOT NULL,
  "last4" TEXT NOT NULL,
  "expMonth" INTEGER NOT NULL CHECK (("expMonth") >= 1) CHECK (("expMonth") <= 12),
  "expYear" INTEGER NOT NULL CHECK (("expYear") >= 2000) CHECK (("expYear") <= 2100),
  "isDefault" INTEGER NOT NULL DEFAULT 0,
  "createdAt" TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  FOREIGN KEY ("customerId") REFERENCES "customer" ("id") ON DELETE RESTRICT
) STRICT;

INSERT INTO "payment_method__new" ("id", "customerId", "providerRef", "brand", "last4", "expMonth", "expYear", "isDefault", "createdAt")
  SELECT "id", "customerId", "providerRef", "brand", "last4", "expMonth", "expYear", "isDefault", "createdAt" FROM "payment_method";

-- the copy must not have lost rows — the next statement drops the original
CREATE TEMP TABLE "_litestone_rowcount" (
  ok INTEGER CONSTRAINT "rebuild of payment_method lost rows" CHECK (ok = 1)
);
INSERT INTO "_litestone_rowcount" (ok)
  SELECT CASE WHEN (SELECT count(*) FROM "payment_method__new") = (SELECT count(*) FROM "payment_method") THEN 1 ELSE 0 END;
DROP TABLE "_litestone_rowcount";

DROP TABLE "payment_method";
ALTER TABLE "payment_method__new" RENAME TO "payment_method";

-- recreate indexes for "payment_method"
CREATE INDEX IF NOT EXISTS "idx_payment_method_customerId" ON "payment_method" ("customerId");
CREATE UNIQUE INDEX IF NOT EXISTS "uniq_payment_method_customerId" ON "payment_method" ("customerId") WHERE "isDefault" = 1;

-- rebuild "plan_version" — full table reconstruction required
CREATE TABLE "plan_version__new" (
  "id" INTEGER NOT NULL PRIMARY KEY AUTOINCREMENT,
  "planId" INTEGER NOT NULL,
  "price" INTEGER NOT NULL CHECK ("price" BETWEEN -9007199254740991 AND 9007199254740991) CHECK (("price") >= 0),
  "effectiveFrom" TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  "effectiveTo" TEXT,
  CHECK (effectiveTo IS NULL OR effectiveFrom < effectiveTo),
  FOREIGN KEY ("planId") REFERENCES "plan" ("id") ON DELETE RESTRICT
) STRICT;

INSERT INTO "plan_version__new" ("id", "planId", "price", "effectiveFrom", "effectiveTo")
  SELECT "id", "planId", "price", "effectiveFrom", "effectiveTo" FROM "plan_version";

-- the copy must not have lost rows — the next statement drops the original
CREATE TEMP TABLE "_litestone_rowcount" (
  ok INTEGER CONSTRAINT "rebuild of plan_version lost rows" CHECK (ok = 1)
);
INSERT INTO "_litestone_rowcount" (ok)
  SELECT CASE WHEN (SELECT count(*) FROM "plan_version__new") = (SELECT count(*) FROM "plan_version") THEN 1 ELSE 0 END;
DROP TABLE "_litestone_rowcount";

DROP TABLE "plan_version";
ALTER TABLE "plan_version__new" RENAME TO "plan_version";

-- recreate indexes for "plan_version"
CREATE INDEX IF NOT EXISTS "idx_plan_version_planId_effectiveFrom" ON "plan_version" ("planId", "effectiveFrom");
CREATE UNIQUE INDEX IF NOT EXISTS "uniq_plan_version_planId" ON "plan_version" ("planId") WHERE "effectiveTo" IS NULL;

-- rebuild "pay_window" — full table reconstruction required
CREATE TABLE "pay_window__new" (
  "id" INTEGER NOT NULL PRIMARY KEY AUTOINCREMENT,
  "employeeId" INTEGER NOT NULL,
  "basis" TEXT NOT NULL,
  "rate" INTEGER NOT NULL CHECK ("rate" BETWEEN -9007199254740991 AND 9007199254740991) CHECK (("rate") >= 0),
  "hoursPerWeek" INTEGER NOT NULL DEFAULT 40 CHECK (("hoursPerWeek") >= 0) CHECK (("hoursPerWeek") <= 168),
  "effectiveFrom" TEXT NOT NULL,
  "effectiveTo" TEXT,
  CHECK ("basis" IN ('salary', 'hourly')),
  CHECK (effectiveTo IS NULL OR effectiveFrom < effectiveTo),
  FOREIGN KEY ("employeeId") REFERENCES "employee" ("id") ON DELETE RESTRICT
) STRICT;

INSERT INTO "pay_window__new" ("id", "employeeId", "basis", "rate", "hoursPerWeek", "effectiveFrom", "effectiveTo")
  SELECT "id", "employeeId", "basis", "rate", "hoursPerWeek", "effectiveFrom", "effectiveTo" FROM "pay_window";

-- the copy must not have lost rows — the next statement drops the original
CREATE TEMP TABLE "_litestone_rowcount" (
  ok INTEGER CONSTRAINT "rebuild of pay_window lost rows" CHECK (ok = 1)
);
INSERT INTO "_litestone_rowcount" (ok)
  SELECT CASE WHEN (SELECT count(*) FROM "pay_window__new") = (SELECT count(*) FROM "pay_window") THEN 1 ELSE 0 END;
DROP TABLE "_litestone_rowcount";

DROP TABLE "pay_window";
ALTER TABLE "pay_window__new" RENAME TO "pay_window";

-- recreate indexes for "pay_window"
CREATE INDEX IF NOT EXISTS "idx_pay_window_employeeId_effectiveFrom" ON "pay_window" ("employeeId", "effectiveFrom");
CREATE UNIQUE INDEX IF NOT EXISTS "uniq_pay_window_employeeId" ON "pay_window" ("employeeId") WHERE "effectiveTo" IS NULL;

-- rebuild "inventory_movement" — full table reconstruction required
CREATE TABLE "inventory_movement__new" (
  "id" INTEGER NOT NULL PRIMARY KEY AUTOINCREMENT,
  "variantId" INTEGER NOT NULL,
  "kind" TEXT NOT NULL,
  "quantity" INTEGER NOT NULL,
  "stockBefore" INTEGER NOT NULL CHECK (("stockBefore") >= 0),
  "stockAfter" INTEGER NOT NULL CHECK (("stockAfter") >= 0),
  "reference" TEXT,
  "note" TEXT,
  "createdAt" TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  CHECK ("kind" IN ('received', 'sold', 'returned', 'adjusted', 'damaged')),
  FOREIGN KEY ("variantId") REFERENCES "product_variant" ("id") ON DELETE RESTRICT
) STRICT;

INSERT INTO "inventory_movement__new" ("id", "variantId", "kind", "quantity", "stockBefore", "stockAfter", "reference", "note", "createdAt")
  SELECT "id", "variantId", "kind", "quantity", "stockBefore", "stockAfter", "reference", "note", "createdAt" FROM "inventory_movement";

-- the copy must not have lost rows — the next statement drops the original
CREATE TEMP TABLE "_litestone_rowcount" (
  ok INTEGER CONSTRAINT "rebuild of inventory_movement lost rows" CHECK (ok = 1)
);
INSERT INTO "_litestone_rowcount" (ok)
  SELECT CASE WHEN (SELECT count(*) FROM "inventory_movement__new") = (SELECT count(*) FROM "inventory_movement") THEN 1 ELSE 0 END;
DROP TABLE "_litestone_rowcount";

DROP TABLE "inventory_movement";
ALTER TABLE "inventory_movement__new" RENAME TO "inventory_movement";

-- recreate indexes for "inventory_movement"
CREATE INDEX IF NOT EXISTS "idx_inventory_movement_variantId" ON "inventory_movement" ("variantId");
CREATE INDEX IF NOT EXISTS "idx_inventory_movement_reference_kind" ON "inventory_movement" ("reference", "kind");

-- rebuild "stocktake_count" — full table reconstruction required
CREATE TABLE "stocktake_count__new" (
  "id" TEXT NOT NULL PRIMARY KEY DEFAULT (lower(hex(randomblob(4))) || '-' || lower(hex(randomblob(2))) || '-4' || substr(lower(hex(randomblob(2))),2) || '-' || substr('89ab',abs(random()) % 4 + 1, 1) || substr(lower(hex(randomblob(2))),2) || '-' || lower(hex(randomblob(6)))),
  "sheetId" TEXT NOT NULL,
  "variantId" INTEGER NOT NULL,
  "counted" INTEGER NOT NULL CHECK (("counted") >= 0),
  "expected" INTEGER NOT NULL,
  "damage" TEXT,
  "note" TEXT,
  "createdAt" TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  FOREIGN KEY ("sheetId") REFERENCES "stocktake_sheet" ("id") ON DELETE CASCADE,
  FOREIGN KEY ("variantId") REFERENCES "product_variant" ("id") ON DELETE RESTRICT
) STRICT;

INSERT INTO "stocktake_count__new" ("id", "sheetId", "variantId", "counted", "expected", "damage", "note", "createdAt")
  SELECT "id", "sheetId", "variantId", "counted", "expected", "damage", "note", "createdAt" FROM "stocktake_count";

-- the copy must not have lost rows — the next statement drops the original
CREATE TEMP TABLE "_litestone_rowcount" (
  ok INTEGER CONSTRAINT "rebuild of stocktake_count lost rows" CHECK (ok = 1)
);
INSERT INTO "_litestone_rowcount" (ok)
  SELECT CASE WHEN (SELECT count(*) FROM "stocktake_count__new") = (SELECT count(*) FROM "stocktake_count") THEN 1 ELSE 0 END;
DROP TABLE "_litestone_rowcount";

DROP TABLE "stocktake_count";
ALTER TABLE "stocktake_count__new" RENAME TO "stocktake_count";

-- recreate indexes for "stocktake_count"
CREATE INDEX IF NOT EXISTS "idx_stocktake_count_sheetId" ON "stocktake_count" ("sheetId");
CREATE INDEX IF NOT EXISTS "idx_stocktake_count_variantId" ON "stocktake_count" ("variantId");

-- rebuild "order_line" — full table reconstruction required
CREATE TABLE "order_line__new" (
  "id" INTEGER NOT NULL PRIMARY KEY AUTOINCREMENT,
  "orderId" INTEGER NOT NULL,
  "variantId" INTEGER NOT NULL,
  "sku" TEXT NOT NULL,
  "description" TEXT NOT NULL,
  "quantity" INTEGER NOT NULL CHECK (("quantity") >= 1) CHECK (("quantity") <= 99),
  "unitPrice" INTEGER NOT NULL CHECK ("unitPrice" BETWEEN -9007199254740991 AND 9007199254740991) CHECK (("unitPrice") >= 0),
  "lineTotal" INTEGER NOT NULL CHECK ("lineTotal" BETWEEN -9007199254740991 AND 9007199254740991) CHECK (("lineTotal") >= 0),
  "createdAt" TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  "deletedAt" TEXT,
  FOREIGN KEY ("orderId") REFERENCES "order" ("id") ON DELETE CASCADE,
  FOREIGN KEY ("variantId") REFERENCES "product_variant" ("id") ON DELETE RESTRICT
) STRICT;

INSERT INTO "order_line__new" ("id", "orderId", "variantId", "sku", "description", "quantity", "unitPrice", "lineTotal", "createdAt", "deletedAt")
  SELECT "id", "orderId", "variantId", "sku", "description", "quantity", "unitPrice", "lineTotal", "createdAt", "deletedAt" FROM "order_line";

-- the copy must not have lost rows — the next statement drops the original
CREATE TEMP TABLE "_litestone_rowcount" (
  ok INTEGER CONSTRAINT "rebuild of order_line lost rows" CHECK (ok = 1)
);
INSERT INTO "_litestone_rowcount" (ok)
  SELECT CASE WHEN (SELECT count(*) FROM "order_line__new") = (SELECT count(*) FROM "order_line") THEN 1 ELSE 0 END;
DROP TABLE "_litestone_rowcount";

DROP TABLE "order_line";
ALTER TABLE "order_line__new" RENAME TO "order_line";

-- recreate indexes for "order_line"
CREATE INDEX IF NOT EXISTS "idx_order_line_orderId" ON "order_line" ("orderId") WHERE "deletedAt" IS NULL;
CREATE INDEX IF NOT EXISTS "idx_order_line_variantId" ON "order_line" ("variantId") WHERE "deletedAt" IS NULL;
CREATE INDEX IF NOT EXISTS "idx_order_line_deletedAt" ON "order_line" ("deletedAt") WHERE "deletedAt" IS NULL;

-- rebuild "cart_line" — full table reconstruction required
CREATE TABLE "cart_line__new" (
  "id" INTEGER NOT NULL PRIMARY KEY AUTOINCREMENT,
  "cartId" INTEGER NOT NULL,
  "variantId" INTEGER NOT NULL,
  "quantity" INTEGER NOT NULL DEFAULT 1 CHECK (("quantity") >= 1) CHECK (("quantity") <= 99),
  "unitPrice" INTEGER NOT NULL CHECK ("unitPrice" BETWEEN -9007199254740991 AND 9007199254740991) CHECK (("unitPrice") >= 0),
  "createdAt" TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  UNIQUE ("cartId", "variantId"),
  FOREIGN KEY ("cartId") REFERENCES "cart" ("id") ON DELETE CASCADE,
  FOREIGN KEY ("variantId") REFERENCES "product_variant" ("id") ON DELETE CASCADE
) STRICT;

INSERT INTO "cart_line__new" ("id", "cartId", "variantId", "quantity", "unitPrice", "createdAt")
  SELECT "id", "cartId", "variantId", "quantity", "unitPrice", "createdAt" FROM "cart_line";

-- the copy must not have lost rows — the next statement drops the original
CREATE TEMP TABLE "_litestone_rowcount" (
  ok INTEGER CONSTRAINT "rebuild of cart_line lost rows" CHECK (ok = 1)
);
INSERT INTO "_litestone_rowcount" (ok)
  SELECT CASE WHEN (SELECT count(*) FROM "cart_line__new") = (SELECT count(*) FROM "cart_line") THEN 1 ELSE 0 END;
DROP TABLE "_litestone_rowcount";

DROP TABLE "cart_line";
ALTER TABLE "cart_line__new" RENAME TO "cart_line";

-- recreate indexes for "cart_line"
CREATE INDEX IF NOT EXISTS "idx_cart_line_variantId" ON "cart_line" ("variantId");

-- rebuild "stock_reservation" — full table reconstruction required
CREATE TABLE "stock_reservation__new" (
  "id" INTEGER NOT NULL PRIMARY KEY AUTOINCREMENT,
  "variantId" INTEGER NOT NULL,
  "cartId" INTEGER NOT NULL,
  "quantity" INTEGER NOT NULL CHECK (("quantity") >= 1) CHECK (("quantity") <= 99),
  "expiresAt" TEXT NOT NULL,
  "createdAt" TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  UNIQUE ("cartId", "variantId"),
  FOREIGN KEY ("variantId") REFERENCES "product_variant" ("id") ON DELETE CASCADE,
  FOREIGN KEY ("cartId") REFERENCES "cart" ("id") ON DELETE CASCADE
) STRICT;

INSERT INTO "stock_reservation__new" ("id", "variantId", "cartId", "quantity", "expiresAt", "createdAt")
  SELECT "id", "variantId", "cartId", "quantity", "expiresAt", "createdAt" FROM "stock_reservation";

-- the copy must not have lost rows — the next statement drops the original
CREATE TEMP TABLE "_litestone_rowcount" (
  ok INTEGER CONSTRAINT "rebuild of stock_reservation lost rows" CHECK (ok = 1)
);
INSERT INTO "_litestone_rowcount" (ok)
  SELECT CASE WHEN (SELECT count(*) FROM "stock_reservation__new") = (SELECT count(*) FROM "stock_reservation") THEN 1 ELSE 0 END;
DROP TABLE "_litestone_rowcount";

DROP TABLE "stock_reservation";
ALTER TABLE "stock_reservation__new" RENAME TO "stock_reservation";

-- recreate indexes for "stock_reservation"
CREATE INDEX IF NOT EXISTS "idx_stock_reservation_variantId_expiresAt" ON "stock_reservation" ("variantId", "expiresAt");

-- rebuild "subscription" — full table reconstruction required
CREATE TABLE "subscription__new" (
  "id" INTEGER NOT NULL PRIMARY KEY AUTOINCREMENT,
  "reference" TEXT NOT NULL UNIQUE,
  "customerId" INTEGER NOT NULL,
  "planVersionId" INTEGER NOT NULL,
  "status" TEXT NOT NULL DEFAULT 'trialing',
  "quantity" INTEGER NOT NULL DEFAULT 1 CHECK (("quantity") >= 1),
  "trialEndsAt" TEXT,
  "cancelledAt" TEXT,
  "isCancelingAtPeriodEnd" INTEGER NOT NULL DEFAULT 0,
  "createdAt" TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  CHECK ("status" IN ('trialing', 'active', 'pastDue', 'cancelled')),
  FOREIGN KEY ("customerId") REFERENCES "customer" ("id") ON DELETE RESTRICT,
  FOREIGN KEY ("planVersionId") REFERENCES "plan_version" ("id") ON DELETE RESTRICT
) STRICT;

INSERT INTO "subscription__new" ("id", "reference", "customerId", "planVersionId", "status", "quantity", "trialEndsAt", "cancelledAt", "isCancelingAtPeriodEnd", "createdAt")
  SELECT "id", "reference", "customerId", "planVersionId", "status", "quantity", "trialEndsAt", "cancelledAt", "isCancelingAtPeriodEnd", "createdAt" FROM "subscription";

-- the copy must not have lost rows — the next statement drops the original
CREATE TEMP TABLE "_litestone_rowcount" (
  ok INTEGER CONSTRAINT "rebuild of subscription lost rows" CHECK (ok = 1)
);
INSERT INTO "_litestone_rowcount" (ok)
  SELECT CASE WHEN (SELECT count(*) FROM "subscription__new") = (SELECT count(*) FROM "subscription") THEN 1 ELSE 0 END;
DROP TABLE "_litestone_rowcount";

DROP TABLE "subscription";
ALTER TABLE "subscription__new" RENAME TO "subscription";

-- recreate indexes for "subscription"
CREATE INDEX IF NOT EXISTS "idx_subscription_customerId" ON "subscription" ("customerId");
CREATE INDEX IF NOT EXISTS "idx_subscription_planVersionId" ON "subscription" ("planVersionId");

-- rebuild "payslip" — full table reconstruction required
CREATE TABLE "payslip__new" (
  "id" INTEGER NOT NULL PRIMARY KEY AUTOINCREMENT,
  "reference" TEXT NOT NULL UNIQUE,
  "payRunId" INTEGER NOT NULL,
  "employeeId" INTEGER NOT NULL,
  "payWindowId" INTEGER NOT NULL,
  "periodStart" TEXT NOT NULL,
  "periodEnd" TEXT NOT NULL,
  "gross" INTEGER NOT NULL CHECK ("gross" BETWEEN -9007199254740991 AND 9007199254740991) CHECK (("gross") >= 0),
  "deductions" INTEGER NOT NULL CHECK ("deductions" BETWEEN -9007199254740991 AND 9007199254740991) CHECK (("deductions") >= 0),
  "net" INTEGER NOT NULL CHECK ("net" BETWEEN -9007199254740991 AND 9007199254740991) CHECK (("net") >= 0),
  "employerCost" INTEGER NOT NULL CHECK ("employerCost" BETWEEN -9007199254740991 AND 9007199254740991) CHECK (("employerCost") >= 0),
  "sentAt" TEXT,
  UNIQUE ("payRunId", "employeeId"),
  CHECK (net = gross - deductions),
  FOREIGN KEY ("payRunId") REFERENCES "pay_run" ("id") ON DELETE CASCADE,
  FOREIGN KEY ("employeeId") REFERENCES "employee" ("id") ON DELETE RESTRICT,
  FOREIGN KEY ("payWindowId") REFERENCES "pay_window" ("id") ON DELETE RESTRICT
) STRICT;

INSERT INTO "payslip__new" ("id", "reference", "payRunId", "employeeId", "payWindowId", "periodStart", "periodEnd", "gross", "deductions", "net", "employerCost", "sentAt")
  SELECT "id", "reference", "payRunId", "employeeId", "payWindowId", "periodStart", "periodEnd", "gross", "deductions", "net", "employerCost", "sentAt" FROM "payslip";

-- the copy must not have lost rows — the next statement drops the original
CREATE TEMP TABLE "_litestone_rowcount" (
  ok INTEGER CONSTRAINT "rebuild of payslip lost rows" CHECK (ok = 1)
);
INSERT INTO "_litestone_rowcount" (ok)
  SELECT CASE WHEN (SELECT count(*) FROM "payslip__new") = (SELECT count(*) FROM "payslip") THEN 1 ELSE 0 END;
DROP TABLE "_litestone_rowcount";

DROP TABLE "payslip";
ALTER TABLE "payslip__new" RENAME TO "payslip";

-- recreate indexes for "payslip"
CREATE INDEX IF NOT EXISTS "idx_payslip_employeeId" ON "payslip" ("employeeId");
CREATE INDEX IF NOT EXISTS "idx_payslip_payWindowId" ON "payslip" ("payWindowId");

-- rebuild "invoice" — full table reconstruction required
CREATE TABLE "invoice__new" (
  "id" INTEGER NOT NULL PRIMARY KEY AUTOINCREMENT,
  "number" TEXT NOT NULL UNIQUE,
  "status" TEXT NOT NULL DEFAULT 'draft',
  "customerId" INTEGER NOT NULL,
  "subscriptionId" INTEGER,
  "subtotal" INTEGER NOT NULL CHECK ("subtotal" BETWEEN -9007199254740991 AND 9007199254740991) CHECK (("subtotal") >= 0),
  "tax" INTEGER NOT NULL DEFAULT 0 CHECK ("tax" BETWEEN -9007199254740991 AND 9007199254740991) CHECK (("tax") >= 0),
  "total" INTEGER NOT NULL CHECK ("total" BETWEEN -9007199254740991 AND 9007199254740991) CHECK (("total") >= 0),
  "periodStart" TEXT NOT NULL,
  "periodEnd" TEXT NOT NULL,
  "issuedAt" TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  "dueOn" TEXT NOT NULL,
  "graceDays" INTEGER NOT NULL,
  "dunningDays" INTEGER NOT NULL,
  "paidAt" TEXT,
  "isReminded" INTEGER NOT NULL DEFAULT 0,
  CHECK ("status" IN ('draft', 'issued', 'paid', 'void')),
  CHECK (total = subtotal + tax),
  FOREIGN KEY ("customerId") REFERENCES "customer" ("id") ON DELETE RESTRICT,
  FOREIGN KEY ("subscriptionId") REFERENCES "subscription" ("id") ON DELETE RESTRICT
) STRICT;

INSERT INTO "invoice__new" ("id", "number", "status", "customerId", "subscriptionId", "subtotal", "tax", "total", "periodStart", "periodEnd", "issuedAt", "dueOn", "graceDays", "dunningDays", "paidAt", "isReminded")
  SELECT "id", "number", "status", "customerId", "subscriptionId", "subtotal", "tax", "total", "periodStart", "periodEnd", "issuedAt", "dueOn", "graceDays", "dunningDays", "paidAt", "isReminded" FROM "invoice";

-- the copy must not have lost rows — the next statement drops the original
CREATE TEMP TABLE "_litestone_rowcount" (
  ok INTEGER CONSTRAINT "rebuild of invoice lost rows" CHECK (ok = 1)
);
INSERT INTO "_litestone_rowcount" (ok)
  SELECT CASE WHEN (SELECT count(*) FROM "invoice__new") = (SELECT count(*) FROM "invoice") THEN 1 ELSE 0 END;
DROP TABLE "_litestone_rowcount";

DROP TABLE "invoice";
ALTER TABLE "invoice__new" RENAME TO "invoice";

-- recreate indexes for "invoice"
CREATE INDEX IF NOT EXISTS "idx_invoice_customerId" ON "invoice" ("customerId");
CREATE INDEX IF NOT EXISTS "idx_invoice_subscriptionId" ON "invoice" ("subscriptionId");

-- rebuild "payment" — full table reconstruction required
CREATE TABLE "payment__new" (
  "id" INTEGER NOT NULL PRIMARY KEY AUTOINCREMENT,
  "providerRef" TEXT NOT NULL UNIQUE,
  "status" TEXT NOT NULL DEFAULT 'pending',
  "amount" INTEGER NOT NULL CHECK ("amount" BETWEEN -9007199254740991 AND 9007199254740991) CHECK (("amount") >= 0),
  "currency" TEXT NOT NULL DEFAULT 'USD',
  "orderId" INTEGER,
  "invoiceId" INTEGER,
  "paymentMethodId" INTEGER,
  "refundedAmount" INTEGER NOT NULL DEFAULT 0 CHECK ("refundedAmount" BETWEEN -9007199254740991 AND 9007199254740991) CHECK (("refundedAmount") >= 0),
  "failureReason" TEXT,
  "actionUrl" TEXT,
  "createdAt" TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  "settledAt" TEXT,
  CHECK ("status" IN ('pending', 'requiresAction', 'succeeded', 'failed', 'refunded')),
  CHECK ((("orderId" IS NOT NULL) + ("invoiceId" IS NOT NULL)) = 1),
  FOREIGN KEY ("orderId") REFERENCES "order" ("id") ON DELETE CASCADE,
  FOREIGN KEY ("invoiceId") REFERENCES "invoice" ("id") ON DELETE CASCADE,
  FOREIGN KEY ("paymentMethodId") REFERENCES "payment_method" ("id") ON DELETE RESTRICT
) STRICT;

INSERT INTO "payment__new" ("id", "providerRef", "status", "amount", "currency", "orderId", "invoiceId", "paymentMethodId", "refundedAmount", "failureReason", "actionUrl", "createdAt", "settledAt")
  SELECT "id", "providerRef", "status", "amount", "currency", "orderId", "invoiceId", "paymentMethodId", "refundedAmount", "failureReason", "actionUrl", "createdAt", "settledAt" FROM "payment";

-- the copy must not have lost rows — the next statement drops the original
CREATE TEMP TABLE "_litestone_rowcount" (
  ok INTEGER CONSTRAINT "rebuild of payment lost rows" CHECK (ok = 1)
);
INSERT INTO "_litestone_rowcount" (ok)
  SELECT CASE WHEN (SELECT count(*) FROM "payment__new") = (SELECT count(*) FROM "payment") THEN 1 ELSE 0 END;
DROP TABLE "_litestone_rowcount";

DROP TABLE "payment";
ALTER TABLE "payment__new" RENAME TO "payment";

-- recreate indexes for "payment"
CREATE INDEX IF NOT EXISTS "idx_payment_orderId" ON "payment" ("orderId");
CREATE INDEX IF NOT EXISTS "idx_payment_invoiceId" ON "payment" ("invoiceId");
CREATE INDEX IF NOT EXISTS "idx_payment_paymentMethodId" ON "payment" ("paymentMethodId");
CREATE UNIQUE INDEX IF NOT EXISTS "uniq_payment_orderId" ON "payment" ("orderId") WHERE ("status" = 'pending' OR "status" = 'requiresAction');

-- rebuild "invoice_line" — full table reconstruction required
CREATE TABLE "invoice_line__new" (
  "id" INTEGER NOT NULL PRIMARY KEY AUTOINCREMENT,
  "invoiceId" INTEGER NOT NULL,
  "description" TEXT NOT NULL,
  "quantity" INTEGER NOT NULL DEFAULT 1 CHECK (("quantity") >= 1),
  "unitAmount" INTEGER NOT NULL CHECK ("unitAmount" BETWEEN -9007199254740991 AND 9007199254740991),
  "amount" INTEGER NOT NULL CHECK ("amount" BETWEEN -9007199254740991 AND 9007199254740991),
  "periodStart" TEXT,
  "periodEnd" TEXT,
  FOREIGN KEY ("invoiceId") REFERENCES "invoice" ("id") ON DELETE CASCADE
) STRICT;

INSERT INTO "invoice_line__new" ("id", "invoiceId", "description", "quantity", "unitAmount", "amount", "periodStart", "periodEnd")
  SELECT "id", "invoiceId", "description", "quantity", "unitAmount", "amount", "periodStart", "periodEnd" FROM "invoice_line";

-- the copy must not have lost rows — the next statement drops the original
CREATE TEMP TABLE "_litestone_rowcount" (
  ok INTEGER CONSTRAINT "rebuild of invoice_line lost rows" CHECK (ok = 1)
);
INSERT INTO "_litestone_rowcount" (ok)
  SELECT CASE WHEN (SELECT count(*) FROM "invoice_line__new") = (SELECT count(*) FROM "invoice_line") THEN 1 ELSE 0 END;
DROP TABLE "_litestone_rowcount";

DROP TABLE "invoice_line";
ALTER TABLE "invoice_line__new" RENAME TO "invoice_line";

-- recreate indexes for "invoice_line"
CREATE INDEX IF NOT EXISTS "idx_invoice_line_invoiceId" ON "invoice_line" ("invoiceId");

-- rebuild "credit_note" — full table reconstruction required
CREATE TABLE "credit_note__new" (
  "id" INTEGER NOT NULL PRIMARY KEY AUTOINCREMENT,
  "number" TEXT NOT NULL UNIQUE,
  "invoiceId" INTEGER NOT NULL,
  "amount" INTEGER NOT NULL CHECK ("amount" BETWEEN -9007199254740991 AND 9007199254740991) CHECK (("amount") > 0),
  "reason" TEXT NOT NULL,
  "issuedAt" TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  FOREIGN KEY ("invoiceId") REFERENCES "invoice" ("id") ON DELETE RESTRICT
) STRICT;

INSERT INTO "credit_note__new" ("id", "number", "invoiceId", "amount", "reason", "issuedAt")
  SELECT "id", "number", "invoiceId", "amount", "reason", "issuedAt" FROM "credit_note";

-- the copy must not have lost rows — the next statement drops the original
CREATE TEMP TABLE "_litestone_rowcount" (
  ok INTEGER CONSTRAINT "rebuild of credit_note lost rows" CHECK (ok = 1)
);
INSERT INTO "_litestone_rowcount" (ok)
  SELECT CASE WHEN (SELECT count(*) FROM "credit_note__new") = (SELECT count(*) FROM "credit_note") THEN 1 ELSE 0 END;
DROP TABLE "_litestone_rowcount";

DROP TABLE "credit_note";
ALTER TABLE "credit_note__new" RENAME TO "credit_note";

-- recreate indexes for "credit_note"
CREATE INDEX IF NOT EXISTS "idx_credit_note_invoiceId" ON "credit_note" ("invoiceId");

COMMIT;
PRAGMA foreign_keys = ON;