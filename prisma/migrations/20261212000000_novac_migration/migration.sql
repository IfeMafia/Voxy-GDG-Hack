-- Migration: Voxy x Novac Integration (T4)
-- Adds provider-neutral payment tracking, Voxy Points, and Subscription tables.

-- 1. Alter Business table to support Voxy Points & Subscriptions
ALTER TABLE "Business"
  ADD COLUMN IF NOT EXISTS "voxyPoints" INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS "subscriptionPlan" TEXT NOT NULL DEFAULT 'free',
  ADD COLUMN IF NOT EXISTS "subscriptionStatus" TEXT NOT NULL DEFAULT 'inactive',
  ADD COLUMN IF NOT EXISTS "subscriptionExpiresAt" TIMESTAMP(3);

-- 2. Alter Payment table for Novac & multi-purpose payments
ALTER TABLE "Payment"
  ADD COLUMN IF NOT EXISTS "purpose" TEXT NOT NULL DEFAULT 'ORDER',
  ADD COLUMN IF NOT EXISTS "ownerId" TEXT,
  ADD COLUMN IF NOT EXISTS "rawVerifyResponse" JSONB,
  ADD COLUMN IF NOT EXISTS "fulfilledAt" TIMESTAMP(3);

ALTER TABLE "Payment"
  ALTER COLUMN "orderId" DROP NOT NULL,
  ALTER COLUMN "provider" SET DEFAULT 'novac';

CREATE INDEX IF NOT EXISTS "Payment_purpose_idx" ON "Payment"("purpose");
CREATE INDEX IF NOT EXISTS "Payment_ownerId_idx" ON "Payment"("ownerId");
CREATE INDEX IF NOT EXISTS "Payment_providerReference_idx" ON "Payment"("providerReference");

-- 3. Alter Withdrawal default provider
ALTER TABLE "Withdrawal"
  ALTER COLUMN "provider" SET DEFAULT 'novac';

-- 4. Create VoxyPointTransaction table
CREATE TABLE IF NOT EXISTS "VoxyPointTransaction" (
  "id" TEXT NOT NULL,
  "businessId" TEXT NOT NULL,
  "paymentId" TEXT,
  "points" INTEGER NOT NULL,
  "amountKobo" INTEGER NOT NULL DEFAULT 0,
  "type" TEXT NOT NULL,
  "reference" TEXT NOT NULL,
  "description" TEXT,
  "metadata" JSONB,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

  CONSTRAINT "VoxyPointTransaction_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX IF NOT EXISTS "VoxyPointTransaction_paymentId_key" ON "VoxyPointTransaction"("paymentId");
CREATE UNIQUE INDEX IF NOT EXISTS "VoxyPointTransaction_reference_key" ON "VoxyPointTransaction"("reference");
CREATE INDEX IF NOT EXISTS "VoxyPointTransaction_businessId_idx" ON "VoxyPointTransaction"("businessId");
CREATE INDEX IF NOT EXISTS "VoxyPointTransaction_type_idx" ON "VoxyPointTransaction"("type");

ALTER TABLE "VoxyPointTransaction"
  ADD CONSTRAINT "VoxyPointTransaction_businessId_fkey"
  FOREIGN KEY ("businessId") REFERENCES "Business"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

ALTER TABLE "VoxyPointTransaction"
  ADD CONSTRAINT "VoxyPointTransaction_paymentId_fkey"
  FOREIGN KEY ("paymentId") REFERENCES "Payment"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- 5. Create SubscriptionPayment table
CREATE TABLE IF NOT EXISTS "SubscriptionPayment" (
  "id" TEXT NOT NULL,
  "businessId" TEXT NOT NULL,
  "paymentId" TEXT NOT NULL,
  "plan" TEXT NOT NULL,
  "amountKobo" INTEGER NOT NULL,
  "currency" TEXT NOT NULL DEFAULT 'NGN',
  "periodStart" TIMESTAMP(3) NOT NULL,
  "periodEnd" TIMESTAMP(3) NOT NULL,
  "status" TEXT NOT NULL DEFAULT 'ACTIVE',
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

  CONSTRAINT "SubscriptionPayment_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX IF NOT EXISTS "SubscriptionPayment_paymentId_key" ON "SubscriptionPayment"("paymentId");
CREATE INDEX IF NOT EXISTS "SubscriptionPayment_businessId_idx" ON "SubscriptionPayment"("businessId");
CREATE INDEX IF NOT EXISTS "SubscriptionPayment_status_idx" ON "SubscriptionPayment"("status");

ALTER TABLE "SubscriptionPayment"
  ADD CONSTRAINT "SubscriptionPayment_businessId_fkey"
  FOREIGN KEY ("businessId") REFERENCES "Business"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

ALTER TABLE "SubscriptionPayment"
  ADD CONSTRAINT "SubscriptionPayment_paymentId_fkey"
  FOREIGN KEY ("paymentId") REFERENCES "Payment"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
