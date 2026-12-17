// Court of Compassion — COMP-01-B(c), rollback-only compatibility validation.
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

async function compatibilityTests(prisma) {
  const { CourtMemberRestrictionError, deleteCourtMemberWithRestriction: remove } =
    await import('../database/prismaCompatibility.js');
  const run = randomUUID();
  const namespace = `id43-compat-${run}`;
  const memberId = `member-${run}`, identityId = `identity-${run}`;
  const missingId = `missing-${run}`, hostileId = `${missingId}' OR 1=1 --`;
  const email = `compat-${run}@example.com`;
  const ids = [memberId, identityId, missingId, hostileId];
  const clean = async tx => {
    requireCheck(await tx.courtMember.count({ where: { OR: [{ id: { in: ids } }, { primaryEmail: email }] } }) === 0 &&
      await tx.courtMemberIdentity.count({ where: { OR: [{ id: { in: ids } }, { courtMemberId: { in: ids } }, { providerNamespace: namespace }] } }) === 0,
      'fixture collision or residual records; preserve for review');
  };
  const verifyClean = () => prisma.$transaction(async tx => {
    await tx.$executeRaw`SET TRANSACTION READ ONLY`;
    await clean(tx);
  });
  const seed = async (tx, linked) => {
    await clean(tx);
    await tx.courtMember.create({ data: { id: memberId, primaryEmail: email,
      ...(linked ? { identities: { create: { id: identityId, identityProvider: 'wix',
        providerNamespace: namespace, providerMemberId: 'compat', verifiedEmail: email, verifiedAt: new Date() } } } : {}) } });
  };
  const restricted = error => error instanceof CourtMemberRestrictionError &&
    error.code === 'RESTRICTED_OPERATION' && error.sqlState === '23001';
  let passed = 0;
  const probe = async (label, work, expected, readOnly = false) => {
    stage = label;
    const rollback = new Error('intentional rollback');
    let observed;
    try {
      await prisma.$transaction(async tx => {
        if (readOnly) await tx.$executeRaw`SET TRANSACTION READ ONLY`;
        await work(tx);
        throw rollback;
      }, { isolationLevel: 'Serializable', timeout: 15000 });
    } catch (error) { observed = error; }
    await verifyClean();
    requireCheck(expected ? expected(observed) : observed === rollback, 'unexpected operation or rollback outcome');
    passed++;
    console.log(`PASS — ${label}; zero residual fixtures`);
  };
  await verifyClean();
  console.log(`COMP-01-B synthetic namespace: ${namespace}`);
  await probe('01 restricted deletion propagates classified error', async tx => {
    await seed(tx, true);
    await remove(tx, memberId);
  }, restricted);
  await probe('02 restricted deletion preserves original association', async tx => {
    await seed(tx, true);
    const before = await tx.courtMember.findUnique({ where: { id: memberId }, include: { identities: true } });
    assert.equal(before.identities.length, 1);
    await tx.$executeRaw`SAVEPOINT compat_probe`;
    let error;
    try { await remove(tx, memberId); } catch (e) { error = e; }
    await tx.$executeRaw`ROLLBACK TO SAVEPOINT compat_probe`;
    requireCheck(restricted(error), 'restriction classification mismatch');
    assert.deepEqual(await tx.courtMember.findUnique({ where: { id: memberId }, include: { identities: true } }), before);
  });
  await probe('03 unlinked synthetic deletion returns DELETED', async tx => {
    await seed(tx, false);
    assert.equal(await remove(tx, memberId), 'DELETED');
    assert.equal(await tx.courtMember.count({ where: { id: memberId } }), 0);
  });
  await probe('04 missing and SQL-like identifiers return NOT_FOUND', async tx => {
    await seed(tx, false);
    assert.equal(await remove(tx, missingId), 'NOT_FOUND');
    assert.equal(await remove(tx, hostileId), 'NOT_FOUND');
    assert.equal(await tx.courtMember.count({ where: { id: memberId } }), 1);
  });
  await probe('05 unrelated read-only error is not misclassified', async tx => {
    await clean(tx);
    await remove(tx, missingId);
  }, error => !(error instanceof CourtMemberRestrictionError) &&
    error?.code === 'P2010' && error?.meta?.code === '25006', true);
  requireCheck(passed === 5, 'incomplete compatibility validation');
  console.log('COMP-01-B: PASS — 5/5 rollback-only probes; no residual synthetic fixtures');
}

let prisma;
try {
  const args = process.argv.slice(2);
  requireCheck(args.length === 1 && args[0] === '--compatibility-tests', 'explicit authorized mode required');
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
  await compatibilityTests(prisma);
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
