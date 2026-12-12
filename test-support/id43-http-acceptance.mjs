// Court of Compassion — FG-A.3.7-T3(b), isolated HTTP component acceptance.
// Preparation only until separate Director authorization for the selected mode.
// Never import server.js, run migrations, start external services or use a supplied DB URL.
import assert from 'node:assert/strict';
import { readFileSync, realpathSync } from 'node:fs';
import { randomUUID, randomBytes, createHmac } from 'node:crypto';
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

async function httpTests(prisma) {
  const { default: express } = await import('express');
  const { rateLimit } = await import('express-rate-limit');
  const { MEMBER_PROFILE_ENDPOINTS: endpoints, createMemberProfileAuthenticationMiddleware: auth } = await import('../membership/memberPortal.js');
  const { createMemberProfileInitializeHandler: initHandler, createMemberProfileMeHandler: meHandler } = await import('../membership/memberProfile.js');
  const INIT = 'POST /api/member/profile/initialize', ME = 'GET /api/member/profile/me';
  requireCheck(endpoints.INITIALIZE === INIT && endpoints.ME === ME, 'endpoint contract mismatch');
  const run = randomUUID(), namespace = `id43-http-${run}`;
  const secret = randomBytes(48).toString('hex');
  const env = { MEMBER_PORTAL_ASSERTION_SECRET: secret, MEMBER_PORTAL_ASSERTION_AUDIENCE: 'id43-http-test', MEMBER_PORTAL_PROVIDER_NAMESPACE: namespace };
  const now = Math.floor(Date.now() / 1000), nowMs = now * 1000;
  const email = label => `${label}-${run}@example.com`;
  const emails = ['primary', 'unknown', 'suspended', 'override'].map(email);
  const token = (endpoint, overrides = {}, signingKey = secret) => {
    const payload = Buffer.from(JSON.stringify({ iss: 'wix-astro-member-portal', aud: env.MEMBER_PORTAL_ASSERTION_AUDIENCE, sub: 'primary', email: email('primary'), email_verified: true, endpoint, iat: now, exp: now + 60, ...overrides })).toString('base64url');
    return `${payload}.${createHmac('sha256', signingKey).update(payload).digest('hex')}`;
  };
  const snapshot = async (tx = prisma) => ({
    members: await tx.courtMember.findMany({ where: { primaryEmail: { in: emails } }, orderBy: { id: 'asc' }, include: { identities: { orderBy: { id: 'asc' } } } }),
    identities: await tx.courtMemberIdentity.findMany({ where: { providerNamespace: namespace }, orderBy: { id: 'asc' } }),
  });
  const empty = async () => { const s = await snapshot(); requireCheck(s.members.length === 0 && s.identities.length === 0, 'fixture collision or residue'); };
  // Each group uses a new limiter, except the rate-limit group which deliberately shares one across both routes.
  // This is a component HTTP assembly, not an import or start of the operational server.
  const withApp = async (work, config = env, client = prisma, log = () => {}) => {
    const app = express();
    const active = new Set();
    const tracked = handler => (req, res, next) => {
      const p = Promise.resolve().then(() => handler(req, res)).catch(next);
      active.add(p); p.finally(() => active.delete(p));
    };
    const noStore = (req, res, next) => { res.set('Cache-Control', 'no-store'); next(); };
    const limiter = rateLimit({ windowMs: 60000, limit: 30, standardHeaders: 'draft-8', legacyHeaders: false, message: { success: false, code: 'PROFILE_RATE_LIMITED' } });
    app.use(express.json({ limit: '16kb' }));
    app.post('/api/member/profile/initialize', noStore, limiter, auth({ endpoint: INIT, env: config, now: () => nowMs }), tracked(initHandler(client, log)));
    app.get('/api/member/profile/me', noStore, limiter, auth({ endpoint: ME, env: config, now: () => nowMs }), tracked(meHandler(client, log)));
    app.use((err, req, res, next) => { if (res.headersSent) return next(err); res.set('Cache-Control', 'no-store').status(500).json({ success: false, code: 'TEST_APP_FAILURE' }); });
    const server = await new Promise((resolve, reject) => {
      const s = app.listen(0, HOST, () => resolve(s)); s.once('error', reject);
    });
    try {
      requireCheck(server.address()?.address === HOST, 'HTTP listener not loopback');
      const request = async (endpoint, { assertion = token(endpoint), header, query = '', body, extraHeaders = {} } = {}) => {
        const [method, route] = endpoint.split(' ');
        const headers = { ...extraHeaders };
        if (header !== undefined) headers.Authorization = header;
        else if (assertion !== null) headers.Authorization = `Bearer ${assertion}`;
        if (body !== undefined) headers['Content-Type'] = 'application/json';
        const response = await fetch(`http://${HOST}:${server.address().port}${route}${query}`, { method, headers, ...(body !== undefined ? { body: JSON.stringify(body) } : {}), redirect: 'error', signal: AbortSignal.timeout(15000) });
        requireCheck(response.headers.get('cache-control') === 'no-store', 'cache-control mismatch');
        requireCheck((response.headers.get('content-type') || '').includes('application/json'), 'non-JSON response');
        const json = await response.json();
        return { status: response.status, json, headers: response.headers };
      };
      return await work(request);
    } finally {
      // Close listener first and wait for handler completion before inspecting/cleaning DB rows.
      await new Promise((resolve, reject) => { server.close(error => error ? reject(error) : resolve()); server.closeIdleConnections?.(); });
      await Promise.allSettled([...active]);
    }
  };
  const fail = (r, status, key, value) => {
    requireCheck(r.status === status, `unexpected HTTP status ${r.status}; expected ${status}`);
    assert.deepEqual(r.json, { success: false, [key]: value });
  };
  const unauthorized = r => fail(r, 401, 'error', 'Authentication required.');
  const invalid = r => fail(r, 400, 'error', 'Invalid request.');
  const unavailable = r => fail(r, 503, 'error', 'Personal profile is temporarily unavailable.');
  const profile = (r, expectedEmail) => {
    requireCheck(r.status === 200, `unexpected HTTP status ${r.status}; expected 200`);
    assert.deepEqual(Object.keys(r.json).sort(), ['profile', 'success']);
    assert.equal(r.json.success, true);
    const p = r.json.profile;
    assert.deepEqual(Object.keys(p).sort(), ['accountStatus','createdAt','displayName','id','primaryEmail','updatedAt']);
    assert.ok(typeof p.id === 'string' && p.id.length > 0);
    assert.equal(p.primaryEmail, expectedEmail); assert.equal(p.accountStatus, 'ACTIVE');
    assert.equal(p.displayName, null);
    assert.ok(Number.isFinite(Date.parse(p.createdAt)) && Number.isFinite(Date.parse(p.updatedAt)));
    return p;
  };
  let passed = 0, primary, failure;
  const check = async (label, work, unchanged = false) => {
    stage = `T3 ${label}`;
    const before = unchanged ? await snapshot() : null;
    await work();
    if (unchanged) assert.deepEqual(await snapshot(), before);
    passed++; console.log(`PASS — ${label}`);
  };
  await empty();
  console.log(`T3 synthetic namespace: ${namespace}`);
  try {
    await check('01 authenticated initialization', () => withApp(async request => {
      primary = profile(await request(INIT, { body: {} }), email('primary'));
      const s = await snapshot(); assert.equal(s.members.length, 1); assert.equal(s.identities.length, 1);
      assert.equal(s.identities[0].courtMemberId, primary.id); assert.equal(s.identities[0].identityProvider, 'wix'); assert.equal(s.identities[0].providerMemberId, 'primary');
    }));
    await check('02 authenticated retrieval and missing profile', () => withApp(async request => {
      assert.equal(profile(await request(ME), email('primary')).id, primary.id);
      fail(await request(ME, { assertion: token(ME, { sub: 'unknown', email: email('unknown') }) }), 404, 'code', 'PROFILE_NOT_INITIALIZED');
    }), true);
    await check('03 missing and malformed authentication', () => withApp(async request => {
      for (const endpoint of [INIT, ME]) for (const opts of [{ assertion: null }, { header: 'Basic abc' }, { header: 'Bearer a b' }, { assertion: 'bad.token' }]) unauthorized(await request(endpoint, opts));
    }), true);
    await check('04 forged and modified assertion', () => withApp(async request => {
      unauthorized(await request(INIT, { assertion: token(INIT, {}, randomBytes(48).toString('hex')) }));
      const [p, s] = token(INIT).split('.'); const changed = JSON.parse(Buffer.from(p, 'base64url').toString('utf8')); changed.email = email('override');
      unauthorized(await request(INIT, { assertion: `${Buffer.from(JSON.stringify(changed)).toString('base64url')}.${s}` }));
    }), true);
    await check('05 expired and improperly dated assertions', () => withApp(async request => {
      for (const patch of [{ iat: now - 91, exp: now - 31 }, { iat: now + 31, exp: now + 60 }, { exp: now + 61 }, { exp: now }, { iat: now + 0.5 }, { iat: now - 91, exp: now - 30 }]) unauthorized(await request(INIT, { assertion: token(INIT, patch) }));
    }), true);
    await check('06 issuer audience and endpoint scope', () => withApp(async request => {
      for (const patch of [{ iss: 'wrong' }, { aud: 'wrong' }, { endpoint: 'GET /api/membership/me' }]) unauthorized(await request(INIT, { assertion: token(INIT, patch) }));
    }), true);
    await check('07 verified email and subject requirements', () => withApp(async request => {
      for (const patch of [{ email_verified: false }, { email_verified: 'true' }, { email: 'invalid' }, { sub: ' padded ' }, { sub: '' }, { sub: 'x'.repeat(257) }]) unauthorized(await request(INIT, { assertion: token(INIT, patch) }));
    }), true);
    await check('08 browser-supplied identity overrides', () => withApp(async request => {
      invalid(await request(INIT, { body: { email: email('override'), providerMemberId: 'override' } }));
      invalid(await request(INIT, { body: [] }));
      for (const endpoint of [INIT, ME]) invalid(await request(endpoint, { query: `?email=${encodeURIComponent(email('override'))}` }));
      assert.equal(profile(await request(ME, { extraHeaders: { 'X-Member-Id': 'override', 'X-Member-Email': email('override') } }), email('primary')).id, primary.id);
    }), true);
    await check('09 cross-endpoint assertion rejection', () => withApp(async request => {
      unauthorized(await request(ME, { assertion: token(INIT) })); unauthorized(await request(INIT, { assertion: token(ME) }));
    }), true);
    await check('10 suspended member access denied', () => withApp(async request => {
      const claim = { sub: 'suspended', email: email('suspended') };
      const p = profile(await request(INIT, { assertion: token(INIT, claim) }), email('suspended'));
      await prisma.courtMember.update({ where: { id: p.id }, data: { accountStatus: 'SUSPENDED' } });
      const before = await snapshot();
      for (const endpoint of [INIT, ME]) fail(await request(endpoint, { assertion: token(endpoint, claim) }), 403, 'code', 'PROFILE_ACCESS_DENIED');
      assert.deepEqual(await snapshot(), before);
    }));
    await check('11 conflicting identity denied', () => withApp(async request => {
      fail(await request(INIT, { assertion: token(INIT, { sub: 'different-subject' }) }), 409, 'code', 'IDENTITY_REVIEW_REQUIRED');
      fail(await request(ME, { assertion: token(ME, { email: email('override') }) }), 409, 'code', 'IDENTITY_REVIEW_REQUIRED');
    }), true);
    await check('12 invalid configuration fails closed', async () => {
      for (const bad of [{ ...env, MEMBER_PORTAL_ASSERTION_SECRET: '' }, { ...env, MEMBER_PORTAL_ASSERTION_AUDIENCE: '' }, { ...env, MEMBER_PORTAL_PROVIDER_NAMESPACE: '' }]) await withApp(async request => { for (const endpoint of [INIT, ME]) unavailable(await request(endpoint)); }, bad);
    }, true);
    await check('13 response field allowlist and generic internal error', async () => {
      await withApp(async request => { profile(await request(ME), email('primary')); });
      // Only this fault-injection case substitutes the client; no operational error is forced.
      const logs = [], marker = `synthetic-private-${run}`;
      const fake = { courtMemberIdentity: { async findUnique() { throw new Error(marker); } }, async $transaction() { throw new Error(marker); } };
      await withApp(async request => { for (const endpoint of [INIT, ME]) fail(await request(endpoint), 503, 'code', 'PROFILE_UNAVAILABLE'); }, env, fake, (...args) => logs.push(args));
      assert.deepEqual(logs, [['Member profile operation failed.'], ['Member profile operation failed.']]);
    }, true);
    await check('14 no-store on success and rejected requests', () => withApp(async request => {
      profile(await request(ME), email('primary')); unauthorized(await request(ME, { assertion: null })); invalid(await request(INIT, { body: { email: email('override') } }));
    }), true);
    await check('15 shared rate limiting across both routes', () => withApp(async request => {
      for (let i = 0; i < 30; i++) unauthorized(await request(i % 2 ? INIT : ME, { assertion: null }));
      for (const endpoint of [INIT, ME]) { const r = await request(endpoint, { assertion: null }); fail(r, 429, 'code', 'PROFILE_RATE_LIMITED'); requireCheck(r.headers.has('ratelimit') && r.headers.has('retry-after'), 'missing rate limit headers'); }
    }), true);
  } catch (error) { failure = { stage, code: error?.code }; }
  finally {
    stage = 'T3 scoped fixture cleanup';
    await prisma.$transaction(async tx => {
      const { members, identities } = await snapshot(tx);
      const ids = new Set(members.map(m => m.id));
      requireCheck(identities.every(i => ids.has(i.courtMemberId) && i.identityProvider === 'wix' && emails.includes(i.verifiedEmail)), 'cleanup ownership mismatch; preserve for review');
      requireCheck(members.every(m => m.identities.length > 0 && m.identities.every(i => i.providerNamespace === namespace && i.identityProvider === 'wix' && emails.includes(i.verifiedEmail))), 'cleanup ownership mismatch; preserve for review');
      const a = await tx.courtMemberIdentity.deleteMany({ where: { providerNamespace: namespace, id: { in: identities.map(i => i.id) } } });
      requireCheck(a.count === identities.length, 'cleanup association count mismatch');
      const m = await tx.courtMember.deleteMany({ where: { id: { in: [...ids] }, primaryEmail: { in: emails }, identities: { none: {} } } });
      requireCheck(m.count === members.length, 'cleanup member count mismatch');
      const after = await snapshot(tx); requireCheck(after.members.length === 0 && after.identities.length === 0, 'cleanup residual fixtures');
    }, { isolationLevel: 'Serializable', timeout: 15000 });
    await empty();
    console.log('T3 fixture cleanup: PASS — exact run-owned rows only; zero residual fixtures');
  }
  if (failure) { stage = failure.stage; throw Object.assign(new Error('HTTP check failed'), { code: failure.code }); }
  requireCheck(passed === 15, 'incomplete HTTP acceptance');
  console.log('T3: PASS — 15/15 HTTP test groups; isolated component assembly only');
}

let prisma;
try {
  const args = process.argv.slice(2);
  requireCheck(args.length === 1 && args[0] === '--http-tests', 'explicit authorized mode required');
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
  await httpTests(prisma);
  console.log('HARNESS COMPLETE — no migrations or operational server execution; test listeners closed');
} catch (error) {
  // Never print raw errors, database URLs, passwords, assertion tokens or query parameters.
  console.error(`HARNESS STOP — ${stage}; code=${typeof error?.code === 'string' && /^[A-Z0-9_]+$/.test(error.code) ? error.code : 'CHECK_FAILED'}${error instanceof HarnessCheckError ? '; ' + error.message : ''}`);
  process.exitCode = 1;
} finally {
  if (prisma) {
    try { await prisma.$disconnect(); } catch { console.error('HARNESS STOP — disconnect failed'); process.exitCode = 1; }
  }
}
