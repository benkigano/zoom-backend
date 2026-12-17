// Court of Compassion — FG-A.3.7-T1(c), T1/T2 local acceptance harness.
// Preparation only until separate Director authorization for the selected mode.
// Never import server.js, run migrations, start external services or use a supplied DB URL.
import assert from 'node:assert/strict';
import { readFileSync, realpathSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const DATABASE = 'dbr01_test_b';
const HOST = '127.0.0.1';
const PORT = 55443;
const USER = 'id43_test';
const MIGRATIONS = new Map([
  ['20261210000000_pr18_portable_baseline', '9d30e7f948a60ae687e5a964540c91a6bc9c01b8b890255d4ba7ec3fbf26321a'],
  ['20261211022238_add_court_personal_identity', '08697dce6a923b52c9b96ed7159de8bfd38deac2ba5506df0f2558a7a52cf9ae'],
]);
const canonicalPath = (value) => path.win32.normalize(value).replace(/[\\/]+$/, '').toLowerCase();
class HarnessCheckError extends Error {}
const requireCheck = (condition, label) => { if (!condition) throw new HarnessCheckError(label); };
let stage = 'argument and destination guards';

async function readiness(prisma, clusterData) {
  await prisma.$transaction(async (tx) => {
    await tx.$executeRaw`SET TRANSACTION READ ONLY`;
    const [row] = await tx.$queryRaw`
      SELECT current_database() AS db, current_user::text AS role,
             session_user::text AS session_role, host(inet_server_addr()) AS host,
             inet_server_port() AS port, current_setting('data_directory') AS data_dir,
             current_setting('server_version_num') AS version_num,
             current_setting('transaction_read_only') AS read_only`;
    requireCheck(row?.db === DATABASE && row.role === USER && row.session_role === USER &&
      row.host === HOST && row.port === PORT && row.read_only === 'on', 'destination identity mismatch');
    requireCheck(canonicalPath(row.data_dir) === canonicalPath(clusterData), 'cluster data directory mismatch');
    requireCheck(row.version_num === '180007', 'unexpected PostgreSQL version');
    const ledger = await tx.$queryRaw`
      SELECT migration_name, checksum, finished_at, rolled_back_at, applied_steps_count
      FROM public._prisma_migrations ORDER BY migration_name`;
    requireCheck(ledger.length === MIGRATIONS.size && new Set(ledger.map(x => x.migration_name)).size === MIGRATIONS.size,
      'unexpected migration ledger');
    for (const entry of ledger) {
      requireCheck(MIGRATIONS.get(entry.migration_name) === entry.checksum && entry.finished_at !== null &&
        entry.rolled_back_at === null && Number(entry.applied_steps_count) === 1, 'migration ledger mismatch');
    }
    const tables = await tx.$queryRaw`
      SELECT table_name FROM information_schema.tables
      WHERE table_schema = 'public' AND table_type = 'BASE TABLE' AND table_name <> '_prisma_migrations'`;
    const names = new Set(tables.map(t => t.table_name));
    requireCheck(names.size === 23 && names.has('CourtMember') && names.has('CourtMemberIdentity'), 'application table inventory mismatch');
    // Generated client must recognize and query both models. Counts only; no personal data returned.
    await tx.courtMember.count();
    await tx.courtMemberIdentity.count();
  }, { timeout: 15000 });
  console.log('T1: PASS — destination, cluster, 2/2 migration ledger entries, 23 application tables, model access; read-only');
}

async function identityTests(prisma) {
  // Load only the recovered profile module, never the operational server.
  const { initializeMemberProfile: init, retrieveMemberProfile: get } = await import('../membership/memberProfile.js');
  const namespace = `id43-acceptance-${randomUUID()}`;
  const run = namespace.slice('id43-acceptance-'.length);
  const emails = ['first','changed','race','owner','contested','suspend','unknown','second-race'].map(x => `${x}-${run}@example.com`);
  const [first, changed, race, owner, contested, suspend, unknown, secondRace] = emails;
  const now = Math.floor(Date.now() / 1000);
  const identity = (subject, email, issuedAt = now) => ({ identityProvider: 'wix', providerNamespace: namespace, providerMemberId: subject, email, issuedAt });
  const conflict = { status: 409, code: 'IDENTITY_REVIEW_REQUIRED' };
  const forbidden = { status: 403, code: 'PROFILE_ACCESS_DENIED' };
  let passed = 0;
  const check = async (label, fn) => {
    stage = `T2 ${label}`;
    await fn();
    passed++;
    console.log(`PASS — ${label}`);
  };
  const byIdentity = (subject) => ({ identityProvider: 'wix', providerNamespace: namespace, providerMemberId: subject });
  const expectOne = async (subject, memberId) => {
    const rows = await prisma.courtMemberIdentity.findMany({ where: byIdentity(subject), select: { courtMemberId: true } });
    assert.equal(rows.length, 1);
    assert.equal(rows[0].courtMemberId, memberId);
  };
  // Refuse any fixture collision before writes. No existing identities are used or modified.
  requireCheck(await prisma.courtMember.count({ where: { primaryEmail: { in: emails } } }) === 0 &&
    await prisma.courtMemberIdentity.count({ where: { providerNamespace: namespace } }) === 0, 'fixture collision');
  console.log(`T2 synthetic fixture namespace: ${namespace}`);
  let primary, competing;
  let failure;
  try {
    await check('01 creation and atomic association', async () => {
      primary = await init(prisma, identity('first', first));
      assert.ok(primary.id);
      assert.equal(primary.accountStatus, 'ACTIVE');
      assert.equal(primary.primaryEmail, first);
      await expectOne('first', primary.id);
    });
    await check('02 read-only retrieval and 404', async () => {
      const before = await prisma.courtMemberIdentity.findFirst({ where: byIdentity('first') });
      const memberBefore = await prisma.courtMember.findUnique({ where: { id: primary.id } });
      assert.equal((await get(prisma, identity('first', first))).id, primary.id);
      assert.deepEqual(await prisma.courtMemberIdentity.findFirst({ where: byIdentity('first') }), before);
      assert.deepEqual(await prisma.courtMember.findUnique({ where: { id: primary.id } }), memberBefore);
      await assert.rejects(() => get(prisma, identity('unknown', unknown)), { status: 404, code: 'PROFILE_NOT_INITIALIZED' });
    });
    await check('03 repeated initialization', async () => {
      assert.equal((await init(prisma, identity('first', first, now + 1))).id, primary.id);
      await expectOne('first', primary.id);
      assert.equal(await prisma.courtMember.count({ where: { primaryEmail: first } }), 1);
    });
    await check('04 four concurrent initializations', async () => {
      const results = await Promise.allSettled(Array.from({ length: 4 }, () => init(prisma, identity('race', race))));
      assert.ok(results.every(x => x.status === 'fulfilled'), 'not all concurrent calls succeeded');
      const ids = new Set(results.map(x => x.value.id));
      assert.equal(ids.size, 1);
      await expectOne('race', results[0].value.id);
      assert.equal(await prisma.courtMember.count({ where: { primaryEmail: race } }), 1);
    });
    await check('05 verified email change and stale assertion rejection', async () => {
      const updated = await init(prisma, identity('first', changed, now + 10));
      assert.equal(updated.id, primary.id);
      assert.equal(updated.primaryEmail, changed);
      assert.equal((await get(prisma, identity('first', changed, now + 10))).id, primary.id);
      for (const time of [now, now + 10]) await assert.rejects(() => init(prisma, identity('first', first, time)), conflict);
      await assert.rejects(() => get(prisma, identity('first', first)), conflict);
      assert.equal(await prisma.courtMember.count({ where: { primaryEmail: first } }), 0);
      const association = await prisma.courtMemberIdentity.findFirst({ where: byIdentity('first') });
      assert.equal(association.verifiedEmail, changed);
      assert.equal(association.verifiedAt.getTime(), (now + 10) * 1000);
      assert.equal((await prisma.courtMember.findUnique({ where: { id: primary.id } })).primaryEmail, changed);
    });
    await check('06 identity and email conflicts', async () => {
      competing = await init(prisma, identity('owner', owner));
      await assert.rejects(() => init(prisma, identity('different-subject', owner)), conflict);
      await assert.rejects(() => init(prisma, identity('first', owner, now + 20)), conflict);
      assert.equal(await prisma.courtMemberIdentity.count({ where: byIdentity('different-subject') }), 0);
      assert.equal((await get(prisma, identity('owner', owner))).id, competing.id);
      assert.equal((await get(prisma, identity('first', changed))).id, primary.id);
    });
    await check('07 competing concurrent identities for one email', async () => {
      const results = await Promise.allSettled([init(prisma, identity('contested-1', contested)), init(prisma, identity('contested-2', contested))]);
      const successes = results.filter(x => x.status === 'fulfilled');
      const failures = results.filter(x => x.status === 'rejected');
      assert.equal(successes.length, 1);
      assert.equal(failures.length, 1);
      assert.equal(failures[0].reason.status, 409);
      assert.equal(failures[0].reason.code, conflict.code);
      assert.equal(await prisma.courtMember.count({ where: { primaryEmail: contested } }), 1);
      assert.equal(await prisma.courtMemberIdentity.count({ where: { providerNamespace: namespace, verifiedEmail: contested } }), 1);
    });
    await check('08 suspension denies initialize and retrieve', async () => {
      const member = await init(prisma, identity('suspended', suspend));
      await prisma.courtMember.update({ where: { id: member.id }, data: { accountStatus: 'SUSPENDED' } });
      await assert.rejects(() => init(prisma, identity('suspended', suspend)), forbidden);
      await assert.rejects(() => get(prisma, identity('suspended', suspend)), forbidden);
    });
    await check('09 database unique and foreign-key constraints', async () => {
      const member = await init(prisma, identity('constraints', secondRace));
      await assert.rejects(() => prisma.courtMember.create({ data: { primaryEmail: secondRace } }), { code: 'P2002' });
      await assert.rejects(() => prisma.courtMemberIdentity.create({ data: { ...byIdentity('constraints'), courtMemberId: member.id, verifiedEmail: secondRace, verifiedAt: new Date(now * 1000) } }), { code: 'P2002' });
      await assert.rejects(() => prisma.courtMemberIdentity.create({ data: { ...byIdentity('orphan'), courtMemberId: `missing-${run}`, verifiedEmail: secondRace, verifiedAt: new Date(now * 1000) } }), { code: 'P2003' });
      await assert.rejects(() => prisma.courtMember.delete({ where: { id: member.id } }), { code: 'P2003' });
      await expectOne('constraints', member.id);
    });
  } catch (error) {
    failure = { stage, code: typeof error?.code === 'string' ? error.code : 'CHECK_FAILED' };
  } finally {
    // Cleanup is part of T2 only; it requires explicit authorization along with the writes.
    // Delete only synthetic identities and their verified exclusively-owned synthetic members.
    stage = 'T2 scoped fixture cleanup';
    await prisma.$transaction(async tx => {
      const members = await tx.courtMember.findMany({ where: { primaryEmail: { in: emails } }, select: { id: true, primaryEmail: true, identities: { select: { id: true, providerNamespace: true, verifiedEmail: true } } } });
      const associations = await tx.courtMemberIdentity.findMany({ where: { providerNamespace: namespace }, select: { id: true, courtMemberId: true, verifiedEmail: true } });
      const ids = new Set(members.map(m => m.id));
      requireCheck(associations.every(a => ids.has(a.courtMemberId) && emails.includes(a.verifiedEmail)), 'cleanup ownership mismatch');
      requireCheck(members.every(m => m.identities.length > 0 && m.identities.every(i => i.providerNamespace === namespace && emails.includes(i.verifiedEmail))), 'cleanup ownership mismatch or unexpected orphan; preserve for review');
      const removedIdentities = await tx.courtMemberIdentity.deleteMany({ where: { providerNamespace: namespace, id: { in: associations.map(a => a.id) } } });
      requireCheck(removedIdentities.count === associations.length, 'cleanup identity count mismatch');
      const removedMembers = await tx.courtMember.deleteMany({ where: { id: { in: [...ids] }, primaryEmail: { in: emails }, identities: { none: {} } } });
      requireCheck(removedMembers.count === members.length, 'cleanup member count mismatch');
      requireCheck(await tx.courtMemberIdentity.count({ where: { providerNamespace: namespace } }) === 0 && await tx.courtMember.count({ where: { primaryEmail: { in: emails } } }) === 0, 'cleanup residual fixtures');
    }, { isolationLevel: 'Serializable', timeout: 15000 });
    console.log('T2 fixture cleanup: PASS — exact run-owned rows only');
  }
  if (failure) { stage = failure.stage; throw Object.assign(new Error('T2 check failed'), { code: failure.code }); }
  console.log(`T2: PASS — ${passed}/9 checks`);
}

let prisma;
try {
  const args = process.argv.slice(2);
  requireCheck(args.length === 1 && ['--readiness', '--identity-tests'].includes(args[0]), 'explicit authorized mode required');
  requireCheck(process.platform === 'win32' && process.env.LOCALAPPDATA && process.env.USERPROFILE, 'expected isolated Windows environment');
  const expectedRoot = path.join(process.env.USERPROFILE, 'CourtOfCompassion-Development', 'zoom-backend-id43');
  requireCheck(canonicalPath(realpathSync(path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..'))) === canonicalPath(realpathSync(expectedRoot)), 'unexpected worktree');
  const clusterRoot = path.join(process.env.LOCALAPPDATA, 'CourtOfCompassion-ID43-TestDB-v2');
  const clusterData = path.join(clusterRoot, 'data');
  const password = readFileSync(path.join(clusterRoot, 'test-password.txt'), 'utf8').replace(/^\uFEFF/, '').trim();
  requireCheck(password.length > 0 && !/[\r\n\0]/.test(password), 'invalid local credential file');
  const url = `postgresql://${USER}:${encodeURIComponent(password)}@${HOST}:${PORT}/${DATABASE}?schema=public&connection_limit=5&connect_timeout=5`;
  // This process is dedicated to the harness. Explicit override, never reuse an inherited URL.
  process.env.DATABASE_URL = url;
  stage = 'Prisma client initialization';
  const { PrismaClient, Prisma } = await import('@prisma/client');
  requireCheck(['CourtMember', 'CourtMemberIdentity'].every(name => Prisma.dmmf.datamodel.models.some(m => m.name === name)), 'generated Prisma client lacks ID43 models');
  prisma = new PrismaClient({ datasourceUrl: url, log: [] });
  stage = 'T1 read-only readiness';
  await readiness(prisma, clusterData);
  if (args[0] === '--identity-tests') await identityTests(prisma);
  console.log('HARNESS COMPLETE — no migrations or operational server execution');
} catch (error) {
  // Never print raw errors, database URLs, passwords, assertion tokens or query parameters.
  console.error(`HARNESS STOP — ${stage}; code=${typeof error?.code === 'string' && /^[A-Z0-9_]+$/.test(error.code) ? error.code : 'CHECK_FAILED'}${error instanceof HarnessCheckError ? '; ' + error.message : ''}`);
  process.exitCode = 1;
} finally {
  if (prisma) {
    try { await prisma.$disconnect(); } catch { console.error('HARNESS STOP — disconnect failed'); process.exitCode = 1; }
  }
}
