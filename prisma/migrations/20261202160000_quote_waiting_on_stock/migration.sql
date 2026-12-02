-- Waiting on stock (Deliveries board, lib/stockWait.ts): a paid deal whose stock isn't in yet, set by hand.
-- Additive and nullable: null = not waiting, which is every quote today.
ALTER TABLE "Quote" ADD COLUMN IF NOT EXISTS "stockWaitingSince" TIMESTAMP(3);
ALTER TABLE "Quote" ADD COLUMN IF NOT EXISTS "stockExpectedAt" TIMESTAMP(3);
ALTER TABLE "Quote" ADD COLUMN IF NOT EXISTS "stockSupplier" TEXT;
ALTER TABLE "Quote" ADD COLUMN IF NOT EXISTS "stockReference" TEXT;
