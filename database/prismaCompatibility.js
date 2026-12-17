export class CourtMemberRestrictionError extends Error {
  constructor(sqlState) {
    super('Court member removal is restricted by existing references.');
    this.name = 'CourtMemberRestrictionError';
    this.code = 'RESTRICTED_OPERATION';
    this.sqlState = sqlState;
  }
}

// Internal operation only. The caller owns the interactive transaction,
// must authorize removal separately, and must let errors abort that transaction.
export async function deleteCourtMemberWithRestriction(tx, memberId) {
  if (!tx || typeof tx.$executeRaw !== 'function' ||
      typeof tx.$transaction === 'function') {
    throw new TypeError('An interactive transaction client is required.');
  }
  if (typeof memberId !== 'string' || !memberId.trim() ||
      memberId !== memberId.trim() || memberId.includes('\0')) {
    throw new TypeError('Invalid Court member identifier.');
  }

  let affected;
  try {
    affected = await tx.$executeRaw`
      DELETE FROM public."CourtMember" WHERE "id" = ${memberId}`;
  } catch (error) {
    const state = error?.meta?.code;
    if (error?.code === 'P2010' &&
        (state === '23001' || state === '23503')) {
      throw new CourtMemberRestrictionError(state);
    }
    throw error;
  }

  if (affected === 1) return 'DELETED';
  if (affected === 0) return 'NOT_FOUND';
  throw new Error('Unexpected Court member deletion row count.');
}
