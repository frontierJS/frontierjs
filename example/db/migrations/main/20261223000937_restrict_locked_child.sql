-- Litestone migration
-- Created:   2026-12-23T00:09:37.715Z
-- Class:     unknown
-- Changes:
--     ~ payment  [rebuild]
--         ~ foreign keys changed


PRAGMA foreign_keys = OFF;
BEGIN;

-- ─── modified tables ───────────────────────────────────────────────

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
  FOREIGN KEY ("orderId") REFERENCES "order" ("id") ON DELETE RESTRICT,
  FOREIGN KEY ("invoiceId") REFERENCES "invoice" ("id") ON DELETE RESTRICT,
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

COMMIT;
PRAGMA foreign_keys = ON;