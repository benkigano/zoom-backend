-- CreateEnum
CREATE TYPE "CourtMemberAccountStatus" AS ENUM ('ACTIVE', 'SUSPENDED');

-- CreateTable
CREATE TABLE "CourtMember" (
    "id" TEXT NOT NULL,
    "displayName" TEXT,
    "primaryEmail" TEXT NOT NULL,
    "accountStatus" "CourtMemberAccountStatus" NOT NULL DEFAULT 'ACTIVE',
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "CourtMember_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "CourtMemberIdentity" (
    "id" TEXT NOT NULL,
    "courtMemberId" TEXT NOT NULL,
    "identityProvider" TEXT NOT NULL,
    "providerNamespace" TEXT NOT NULL,
    "providerMemberId" TEXT NOT NULL,
    "verifiedEmail" TEXT NOT NULL,
    "verifiedAt" TIMESTAMP(3) NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "CourtMemberIdentity_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "CourtMember_primaryEmail_key" ON "CourtMember"("primaryEmail");

-- CreateIndex
CREATE INDEX "CourtMember_accountStatus_idx" ON "CourtMember"("accountStatus");

-- CreateIndex
CREATE INDEX "CourtMemberIdentity_courtMemberId_idx" ON "CourtMemberIdentity"("courtMemberId");

-- CreateIndex
CREATE INDEX "CourtMemberIdentity_verifiedEmail_idx" ON "CourtMemberIdentity"("verifiedEmail");

-- CreateIndex
CREATE UNIQUE INDEX "CourtMemberIdentity_identityProvider_providerNamespace_prov_key" ON "CourtMemberIdentity"("identityProvider", "providerNamespace", "providerMemberId");

-- AddForeignKey
ALTER TABLE "CourtMemberIdentity" ADD CONSTRAINT "CourtMemberIdentity_courtMemberId_fkey" FOREIGN KEY ("courtMemberId") REFERENCES "CourtMember"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

