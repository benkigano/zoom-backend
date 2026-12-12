// Court of Compassion — FG-A.3.7-T2(c), supplementary rollback-only constraint diagnostic.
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

async function constraintTests(prisma) {
  const run = randomUUID();
  const namespace = `id43-constraint-${run}`;
  const email = `constraint-${run}@example.com`;
  const orphanEmail = `orphan-${run}@example.com`;
  const emails = [email, orphanEmail];
  const ids = ['member', 'identity', 'duplicate-member', 'duplicate-identity', 'orphan', 'missing'].map(s => `${s}-${run}`);
  const [memberId, identityId, duplicateMemberId, duplicateIdentityId, orphanId, missingId] = ids;
  const now = new Date();
  const key = { identityProvider: 'wix', providerNamespace: namespace, providerMemberId: 'constraints' };
  const clean = async (tx) => {
    requireCheck(await tx.courtMember.count({ where: { OR: [{ id: { in: ids } }, { primaryEmail: { in: emails } }] } }) === 0 &&
      await tx.courtMemberIdentity.count({ where: { OR: [{ id: { in: ids } }, { providerNamespace: namespace }, { courtMemberId: { in: ids } }] } }) === 0,
      'fixture collision or residual rows; preserve for review');
  };
  const safeCode = (x) => typeof x === 'string' && /^[A-Z0-9_]{1,32}$/.test(x) ? x : 'UNAVAILABLE';
  const identityData = (id, subject, parent, verifiedEmail) => ({ id, identityProvider: 'wix', providerNamespace: namespace, providerMemberId: subject, courtMemberId: parent, verifiedEmail, verifiedAt: now });
  const rawIdentity = (tx, id, subject, parent, verifiedEmail) => tx.$executeRaw`
    INSERT INTO public."CourtMemberIdentity" ("id", "identityProvider", "providerNamespace", "providerMemberId", "courtMemberId", "verifiedEmail", "verifiedAt", "createdAt", "updatedAt")
    VALUES (${id}, ${'wix'}, ${namespace}, ${subject}, ${parent}, ${verifiedEmail}, ${now}, ${now}, ${now})`;
  const cases = [
    { label: '09(a) duplicate member email', prismaCode: 'P2002', sqlstate: '23505',
      orm: tx => tx.courtMember.create({ data: { id: duplicateMemberId, primaryEmail: email } }),
      sql: tx => tx.$executeRaw`INSERT INTO public."CourtMember" ("id", "primaryEmail", "createdAt", "updatedAt") VALUES (${duplicateMemberId}, ${email}, ${now}, ${now})` },
    { label: '09(b) duplicate external identity', prismaCode: 'P2002', sqlstate: '23505',
      orm: tx => tx.courtMemberIdentity.create({ data: identityData(duplicateIdentityId, 'constraints', memberId, email) }),
      sql: tx => rawIdentity(tx, duplicateIdentityId, 'constraints', memberId, email) },
    { label: '09(c) orphan identity', prismaCode: 'P2003', sqlstate: '23503',
      orm: tx => tx.courtMemberIdentity.create({ data: identityData(orphanId, 'orphan', missingId, orphanEmail) }),
      sql: tx => rawIdentity(tx, orphanId, 'orphan', missingId, orphanEmail) },
    { label: '09(d) restricted member deletion', prismaCode: 'P2003', sqlstate: '23503',
      orm: tx => tx.courtMember.delete({ where: { id: memberId } }),
      sql: tx => tx.$executeRaw`DELETE FROM public."CourtMember" WHERE "id" = ${memberId}` },
  ];
  await prisma.$transaction(async tx => { await tx.$executeRaw`SET TRANSACTION READ ONLY`; await clean(tx); });
  console.log(`T2-09 synthetic namespace: ${namespace}`);
  let ormPassed = 0, sqlPassed = 0, associationPassed = 0;
  const diagnosticFailures = [];
  for (const item of cases) {
    for (const mode of ['orm', 'sql']) {
      stage = `${item.label} ${mode}`;
      const rollback = new Error('intentional rollback-only probe');
      let observed, associationOK = false;
      try {
        await prisma.$transaction(async tx => {
          await clean(tx);
          await tx.courtMember.create({ data: { id: memberId, primaryEmail: email, identities: { create: { id: identityId, ...key, verifiedEmail: email, verifiedAt: now } } } });
          const before = await tx.courtMember.findUnique({ where: { id: memberId }, include: { identities: true } });
          requireCheck(before?.identities?.length === 1 && before.identities[0].id === identityId, 'fixture setup failed');
          await tx.$executeRaw`SAVEPOINT id43_probe`;
          try {
            await item[mode](tx);
            observed = { code: 'NO_ERROR', sqlstate: 'UNAVAILABLE' };
          } catch (error) {
            observed = { code: safeCode(error?.code), sqlstate: safeCode(error?.meta?.code) };
          }
          // Recover from PostgreSQL statement failure before reading the original association.
          await tx.$executeRaw`ROLLBACK TO SAVEPOINT id43_probe`;
          const after = await tx.courtMember.findUnique({ where: { id: memberId }, include: { identities: true } });
          assert.deepEqual(after, before);
          associationOK = true;
          // No path in the callback returns successfully. Even unexpected acceptance is rolled back.
          throw rollback;
        }, { isolationLevel: 'Serializable', timeout: 15000 });
        throw new HarnessCheckError('rollback-only transaction unexpectedly returned');
      } catch (error) {
        if (error !== rollback) {
          diagnosticFailures.push(`${item.label} ${mode}`);
          console.log(`${item.label} ${mode}: DIAGNOSTIC_INTERRUPTED; code=${safeCode(error?.code)}${error instanceof HarnessCheckError ? '; ' + error.message : ''}`);
        }
      }
      // Check for residual rows before proceeding to any other probe.
      await prisma.$transaction(async tx => { await tx.$executeRaw`SET TRANSACTION READ ONLY`; await clean(tx); });
      if (observed) {
        const expected = mode === 'orm' ? item.prismaCode : item.sqlstate;
        const actual = mode === 'orm' ? observed.code : observed.sqlstate;
        const matches = actual === expected && associationOK && !diagnosticFailures.includes(`${item.label} ${mode}`);
        if (matches && mode === 'orm') ormPassed++;
        if (matches && mode === 'sql') sqlPassed++;
        if (associationOK) associationPassed++;
        console.log(`${item.label} ${mode}: expected=${expected}; actual=${actual}; PrismaCode=${observed.code}; ${matches ? 'PASS' : 'REVIEW'}; association=${associationOK ? 'PRESERVED_AFTER_SAVEPOINT_ROLLBACK' : 'UNVERIFIED'}`);
      }
    }
  }
  console.log(`T2-09 Prisma expected-code checks: ${ormPassed}/4`);
  console.log(`T2-09 PostgreSQL SQLSTATE checks: ${sqlPassed}/4`);
  console.log(`T2-09(e) association checks after savepoint rollback: ${associationPassed}/8`);
  console.log('T2-09 fixture absence verified after each probe; no explicit cleanup deletes');
  requireCheck(ormPassed === 4 && sqlPassed === 4 && associationPassed === 8 && diagnosticFailures.length === 0, 'constraint diagnostic requires review');
  console.log('T2-09: PASS — constraint enforcement and expected Prisma codes');
}

let prisma;
try {
  const args = process.argv.slice(2);
  requireCheck(args.length === 1 && args[0] === '--constraint-tests', 'explicit authorized mode required');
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
  await constraintTests(prisma);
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
