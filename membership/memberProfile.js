import { normalizeMembershipEmail } from "./guards.js";

const MAX_TRANSACTION_ATTEMPTS = 3;

const MEMBER_SELECT = Object.freeze({
  id: true,
  displayName: true,
  primaryEmail: true,
  accountStatus: true,
  createdAt: true,
  updatedAt: true,
});

class MemberProfileError extends Error {
  constructor(status, code) {
    super(code);
    this.status = status;
    this.code = code;
  }
}

function getIdentityKey(identity) {
  return {
    identityProvider: identity.identityProvider,
    providerNamespace: identity.providerNamespace,
    providerMemberId: identity.providerMemberId,
  };
}

function getIdentityWhere(identity) {
  return {
    identityProvider_providerNamespace_providerMemberId:
      getIdentityKey(identity),
  };
}

function validateIdentity(identity) {
  if (
    !identity ||
    identity.identityProvider !== "wix" ||
    typeof identity.providerNamespace !== "string" ||
    !/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(
      identity.providerNamespace
    ) ||
    typeof identity.providerMemberId !== "string" ||
    !identity.providerMemberId.trim() ||
    identity.providerMemberId !== identity.providerMemberId.trim() ||
    identity.providerMemberId.length > 256 ||
    !Number.isSafeInteger(identity.issuedAt)
  ) {
    throw new MemberProfileError(401, "AUTHENTICATION_REQUIRED");
  }

  const email = normalizeMembershipEmail(identity.email);

  const verifiedAt = new Date(identity.issuedAt * 1000);

  if (!email || !Number.isFinite(verifiedAt.getTime())) {
    throw new MemberProfileError(401, "AUTHENTICATION_REQUIRED");
  }

  return { ...identity, email, verifiedAt };
}

function requireActiveMember(member) {
  if (!member || member.accountStatus !== "ACTIVE") {
    throw new MemberProfileError(403, "PROFILE_ACCESS_DENIED");
  }

  return member;
}

function identityConflict() {
  return new MemberProfileError(409, "IDENTITY_REVIEW_REQUIRED");
}

async function findIdentity(prisma, identity) {
  return prisma.courtMemberIdentity.findUnique({
    where: getIdentityWhere(identity),
    include: {
      courtMember: {
        select: MEMBER_SELECT,
      },
    },
  });
}

async function initializeMemberProfile(prisma, rawIdentity) {
  const identity = validateIdentity(rawIdentity);

  for (let attempt = 0; attempt < MAX_TRANSACTION_ATTEMPTS; attempt++) {
    try {
      return await prisma.$transaction(
        async (tx) => {
          const existing = await findIdentity(tx, identity);

          if (existing) {
            const member = requireActiveMember(existing.courtMember);

            if (existing.verifiedEmail !== identity.email) {
              // An older assertion must not reverse a newer email change.
              if (
                identity.verifiedAt.getTime() <=
                existing.verifiedAt.getTime()
              ) {
                throw identityConflict();
              }

              // Multiple-provider account linking is not implemented
              // in ID43.1. Ambiguous email changes require review.
              const identityCount =
                await tx.courtMemberIdentity.count({
                  where: { courtMemberId: member.id },
                });

              if (
                identityCount !== 1 ||
                member.primaryEmail !== existing.verifiedEmail
              ) {
                throw identityConflict();
              }

              const conflictingMember =
                await tx.courtMember.findUnique({
                  where: { primaryEmail: identity.email },
                  select: { id: true },
                });

              if (
                conflictingMember &&
                conflictingMember.id !== member.id
              ) {
                throw identityConflict();
              }

              const updatedMember = await tx.courtMember.update({
                where: { id: member.id },
                data: { primaryEmail: identity.email },
                select: MEMBER_SELECT,
              });

              await tx.courtMemberIdentity.update({
                where: { id: existing.id },
                data: {
                  verifiedEmail: identity.email,
                  verifiedAt: identity.verifiedAt,
                },
              });

              return updatedMember;
            }

            // Keep the latest accepted assertion timestamp.
            if (
              identity.verifiedAt.getTime() >
              existing.verifiedAt.getTime()
            ) {
              await tx.courtMemberIdentity.update({
                where: { id: existing.id },
                data: { verifiedAt: identity.verifiedAt },
              });
            }

            return member;
          }

          const emailOwner = await tx.courtMember.findUnique({
            where: { primaryEmail: identity.email },
            select: { id: true },
          });

          if (emailOwner) {
            throw identityConflict();
          }

          // Nested creation is atomic: neither record is created alone.
          return tx.courtMember.create({
            data: {
              primaryEmail: identity.email,
              identities: {
                create: {
                  ...getIdentityKey(identity),
                  verifiedEmail: identity.email,
                  verifiedAt: identity.verifiedAt,
                },
              },
            },
            select: MEMBER_SELECT,
          });
        },
        { isolationLevel: "Serializable" }
      );
    } catch (error) {
      const retryable =
        error?.code === "P2002" ||
        error?.code === "P2034";

      if (!retryable || attempt === MAX_TRANSACTION_ATTEMPTS - 1) {
        throw error;
      }
    }
  }

  throw new MemberProfileError(503, "PROFILE_UNAVAILABLE");
}

async function retrieveMemberProfile(prisma, rawIdentity) {
  const identity = validateIdentity(rawIdentity);
  const existing = await findIdentity(prisma, identity);

  if (!existing) {
    throw new MemberProfileError(404, "PROFILE_NOT_INITIALIZED");
  }

  const member = requireActiveMember(existing.courtMember);

  if (existing.verifiedEmail !== identity.email) {
    throw identityConflict();
  }

  return member;
}

function createProfileHandler(
  prisma,
  operation,
  logError = console.error
) {
  return async (req, res) => {
    res.set("Cache-Control", "no-store");

    try {
      const profile = await operation(
        prisma,
        req.memberProfileIdentity
      );

      return res.status(200).json({
        success: true,
        profile,
      });
    } catch (error) {
      if (error instanceof MemberProfileError) {
        return res.status(error.status).json({
          success: false,
          code: error.code,
        });
      }

      // Do not log emails, assertions, database URLs or raw errors.
      logError("Member profile operation failed.");

      return res.status(503).json({
        success: false,
        code: "PROFILE_UNAVAILABLE",
      });
    }
  };
}

function createMemberProfileInitializeHandler(
  prisma,
  logError = console.error
) {
  return createProfileHandler(
    prisma,
    initializeMemberProfile,
    logError
  );
}

function createMemberProfileMeHandler(
  prisma,
  logError = console.error
) {
  return createProfileHandler(
    prisma,
    retrieveMemberProfile,
    logError
  );
}

export {
  createMemberProfileInitializeHandler,
  createMemberProfileMeHandler,
  initializeMemberProfile,
  retrieveMemberProfile,
};
