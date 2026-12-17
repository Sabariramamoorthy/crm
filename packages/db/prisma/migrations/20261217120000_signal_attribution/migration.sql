-- AlterEnum
ALTER TYPE "RecordSource" ADD VALUE 'SIGNAL';

-- CreateEnum
CREATE TYPE "SourceChannel" AS ENUM ('CLOSER_SIGNALS');

-- CreateEnum
CREATE TYPE "SignalLinkKind" AS ENUM ('SOURCED', 'INFLUENCED');

-- AlterTable
ALTER TABLE "company" ADD COLUMN "sourceSignalId" TEXT;
ALTER TABLE "company" ADD COLUMN "sourceChannel" "SourceChannel";

-- AlterTable
ALTER TABLE "contact" ADD COLUMN "sourceSignalId" TEXT;
ALTER TABLE "contact" ADD COLUMN "sourceChannel" "SourceChannel";

-- AlterTable
ALTER TABLE "deal" ADD COLUMN "sourceSignalId" TEXT;
ALTER TABLE "deal" ADD COLUMN "sourceChannel" "SourceChannel";

-- CreateTable
CREATE TABLE "dealSignal" (
    "dealId" TEXT NOT NULL,
    "signalId" TEXT NOT NULL,
    "kind" "SignalLinkKind" NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "dealSignal_pkey" PRIMARY KEY ("dealId","signalId")
);

-- CreateTable
CREATE TABLE "contactSignal" (
    "signalId" TEXT NOT NULL,
    "contactId" TEXT NOT NULL,
    "companyId" TEXT,
    "kind" "SignalLinkKind" NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "contactSignal_pkey" PRIMARY KEY ("signalId")
);

-- CreateTable
CREATE TABLE "deletedDealSignal" (
    "dealId" TEXT NOT NULL,
    "sourceSignalId" TEXT,
    "signalIds" TEXT[],
    "deletedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "deletedDealSignal_pkey" PRIMARY KEY ("dealId")
);

-- CreateIndex
CREATE INDEX "company_sourceSignalId_idx" ON "company"("sourceSignalId");

-- CreateIndex
CREATE INDEX "contact_sourceSignalId_idx" ON "contact"("sourceSignalId");

-- CreateIndex
CREATE INDEX "deal_sourceSignalId_idx" ON "deal"("sourceSignalId");

-- CreateIndex
CREATE INDEX "deal_updatedAt_idx" ON "deal"("updatedAt");

-- CreateIndex
CREATE INDEX "dealSignal_signalId_idx" ON "dealSignal"("signalId");

-- CreateIndex
CREATE INDEX "contactSignal_contactId_idx" ON "contactSignal"("contactId");

-- CreateIndex
CREATE INDEX "deletedDealSignal_deletedAt_idx" ON "deletedDealSignal"("deletedAt");

-- AddForeignKey
ALTER TABLE "dealSignal" ADD CONSTRAINT "dealSignal_dealId_fkey" FOREIGN KEY ("dealId") REFERENCES "deal"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "contactSignal" ADD CONSTRAINT "contactSignal_contactId_fkey" FOREIGN KEY ("contactId") REFERENCES "contact"("id") ON DELETE CASCADE ON UPDATE CASCADE;
