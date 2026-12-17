// FG-A.4.4(d.3b): separate identity-only entry point. No operational server import.
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { getMemberPortalAssertionConfig } from './membership/memberPortal.js';
import { createIdentityApp } from './identity/createIdentityApp.js';

const NAMESPACE = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const DB_IDENTIFIER = /^court_identity_[a-z0-9_]{1,47}$/;
const LEDGER = Object.freeze([
  Object.freeze({ name: '20261210000000_pr18_portable_baseline', checksum: '9d30e7f948a60ae687e5a964540c91a6bc9c01b8b890255d4ba7ec3fbf26321a' }),
  Object.freeze({ name: '20261211022238_add_court_personal_identity', checksum: '08697dce6a923b52c9b96ed7159de8bfd38deac2ba5506df0f2558a7a52cf9ae' }),
]);
const STARTUP_LIMIT = 15_000;
const SHUTDOWN_LIMIT = 15_000;
const HEALTH_LIMIT = 4_000;
const fail = code => { throw new Error(code); };
const exact = (env, key) => {
  const value = env[key];
  if (typeof value !== 'string' || !value || value !== value.trim() || /[\r\n\0]/.test(value)) fail('IDENTITY_CONFIG_INVALID');
  return value;
};

export function validateIdentityConfig(env = process.env) {
  if (env.COURT_IDENTITY_SERVICE_MODE !== 'identity-integration') fail('IDENTITY_MODE_INVALID');
  const host = exact(env, 'COURT_IDENTITY_DB_EXPECTED_HOST');
  const database = exact(env, 'COURT_IDENTITY_DB_EXPECTED_NAME');
  const username = exact(env, 'COURT_IDENTITY_DB_EXPECTED_USER');
  // Deliberate reserved database/role names and Render internal hostname.
  // Never permit an existing production/staging destination or a public DB URL.
  if (!/^dpg-[a-z0-9][a-z0-9-]{1,100}$/.test(host) || !DB_IDENTIFIER.test(database) || !DB_IDENTIFIER.test(username)) fail('IDENTITY_DB_DESTINATION_INVALID');
  const portText = exact(env, 'PORT');
  if (!/^[1-9][0-9]{0,4}$/.test(portText) || Number(portText) > 65535) fail('IDENTITY_PORT_INVALID');
  const raw = exact(env, 'DATABASE_URL');
  let url, actualUser, actualDb, password;
  try {
    url = new URL(raw);
    actualUser = decodeURIComponent(url.username);
    actualDb = decodeURIComponent(url.pathname.slice(1));
    password = decodeURIComponent(url.password);
  } catch { fail('IDENTITY_DB_DESTINATION_INVALID'); }
  if (!['postgres:', 'postgresql:'].includes(url.protocol) || url.hostname !== host ||
      (url.port && url.port !== '5432') || actualUser !== username || actualDb !== database ||
      url.pathname !== `/${database}` || !password || /[\r\n\0]/.test(password) || url.hash || raw.includes('\\')) {
    fail('IDENTITY_DB_DESTINATION_INVALID');
  }
  // Reject duplicate or destination-changing options. Pin all driver options here.
  const seen = new Set();
  for (const [key, value] of url.searchParams) {
    if (seen.has(key) || !((key === 'schema' && value === 'public') || (key === 'sslmode' && value === 'require'))) fail('IDENTITY_DB_OPTIONS_INVALID');
    seen.add(key);
  }
  url.search = '';
  for (const [key, value] of Object.entries({
    schema: 'public', sslmode: 'require', sslaccept: 'accept_invalid_certs',
    connection_limit: '2', connect_timeout: '5', pool_timeout: '5', socket_timeout: '5',
    application_name: 'court-identity-integration',
  })) url.searchParams.set(key, value);
  // Render private PostgreSQL uses self-signed TLS certificates. Encryption is
  // required; server certificate authentication is NOT claimed for this mode.
  const assertion = getMemberPortalAssertionConfig(env);
  const namespace = exact(env, 'MEMBER_PORTAL_PROVIDER_NAMESPACE');
  if (!assertion || /\s/u.test(assertion.secret) || !NAMESPACE.test(namespace)) fail('IDENTITY_ASSERTION_CONFIG_INVALID');
  const assertionEnv = Object.freeze({
    MEMBER_PORTAL_ASSERTION_SECRET: assertion.secret,
    MEMBER_PORTAL_ASSERTION_AUDIENCE: assertion.audience,
    MEMBER_PORTAL_PROVIDER_NAMESPACE: namespace,
  });
  return Object.freeze({ host, database, username, port: Number(portText), datasourceUrl: url.toString(), assertionEnv });
}

const COLUMN_SPEC = Object.freeze({
  CourtMember: { id: 'text:NO', displayName: 'text:YES', primaryEmail: 'text:NO', accountStatus: 'CourtMemberAccountStatus:NO', createdAt: 'timestamp:NO', updatedAt: 'timestamp:NO' },
  CourtMemberIdentity: { id: 'text:NO', courtMemberId: 'text:NO', identityProvider: 'text:NO', providerNamespace: 'text:NO', providerMemberId: 'text:NO', verifiedEmail: 'text:NO', verifiedAt: 'timestamp:NO', createdAt: 'timestamp:NO', updatedAt: 'timestamp:NO' },
});

function verifyColumns(rows) {
  const expected = Object.entries(COLUMN_SPEC).flatMap(([table, columns]) => Object.entries(columns).map(([column, spec]) => `${table}.${column}:${spec}`)).sort();
  const observed = rows.map(r => `${r.table_name}.${r.column_name}:${r.udt_name}:${r.is_nullable}`).sort();
  if (JSON.stringify(expected) !== JSON.stringify(observed)) fail('IDENTITY_SCHEMA_INVALID');
}

// Static, read-only queries. No migration, DDL, seed, write or repair at startup.
export async function verifyDatabaseReadiness(prisma, config) {
  return prisma.$transaction(async tx => {
    await tx.$executeRaw`SET TRANSACTION READ ONLY`;
    const [identity] = await tx.$queryRaw`/* identity:destination */
      SELECT current_database()::text AS db, current_user::text AS usr,
             inet_server_port() AS port, current_schema()::text AS schema,
             current_setting('server_version_num')::int AS version,
             current_setting('transaction_read_only') AS read_only,
             current_setting('default_transaction_read_only') AS default_read_only,
             pg_is_in_recovery() AS replica,
             COALESCE((SELECT ssl FROM pg_stat_ssl WHERE pid = pg_backend_pid()), false) AS tls`;
    if (!identity || identity.db !== config.database || identity.usr !== config.username || identity.port !== 5432 || identity.schema !== 'public' || Math.floor(identity.version / 10000) !== 18 || identity.read_only !== 'on' || identity.default_read_only !== 'off' || identity.replica !== false || identity.tls !== true) fail('IDENTITY_DB_DESTINATION_INVALID');
    const ledger = await tx.$queryRaw`/* identity:ledger */
      SELECT migration_name, checksum, finished_at, rolled_back_at, applied_steps_count
      FROM public._prisma_migrations ORDER BY started_at, migration_name`;
    if (ledger.length !== LEDGER.length || ledger.some((row, i) => row.migration_name !== LEDGER[i].name || row.checksum !== LEDGER[i].checksum || !row.finished_at || row.rolled_back_at !== null || row.applied_steps_count < 1)) fail('IDENTITY_LEDGER_INVALID');
    const columns = await tx.$queryRaw`/* identity:columns */
      SELECT table_name, column_name, udt_name, is_nullable FROM information_schema.columns
      WHERE table_schema='public' AND table_name IN ('CourtMember','CourtMemberIdentity')`;
    verifyColumns(columns);
    const [structure] = await tx.$queryRaw`/* identity:structure */
      SELECT
        EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid='public."CourtMember"'::regclass AND contype='p' AND pg_get_constraintdef(oid)='PRIMARY KEY (id)' AND convalidated) AS member_pk,
        EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid='public."CourtMemberIdentity"'::regclass AND contype='p' AND pg_get_constraintdef(oid)='PRIMARY KEY (id)' AND convalidated) AS identity_pk,
        EXISTS (SELECT 1 FROM pg_index i WHERE i.indrelid='public."CourtMember"'::regclass AND i.indisunique AND i.indisvalid AND i.indisready AND i.indpred IS NULL AND i.indexprs IS NULL AND i.indnkeyatts=1 AND i.indnatts=1 AND pg_get_indexdef(i.indexrelid,1,true)='"primaryEmail"') AS email_unique,
        EXISTS (SELECT 1 FROM pg_index i WHERE i.indrelid='public."CourtMemberIdentity"'::regclass AND i.indisunique AND i.indisvalid AND i.indisready AND i.indpred IS NULL AND i.indexprs IS NULL AND i.indnkeyatts=3 AND i.indnatts=3 AND pg_get_indexdef(i.indexrelid,1,true)='"identityProvider"' AND pg_get_indexdef(i.indexrelid,2,true)='"providerNamespace"' AND pg_get_indexdef(i.indexrelid,3,true)='"providerMemberId"') AS identity_unique,
        EXISTS (SELECT 1 FROM pg_constraint c WHERE c.conrelid='public."CourtMemberIdentity"'::regclass AND c.confrelid='public."CourtMember"'::regclass AND c.contype='f' AND c.confdeltype='r' AND c.confupdtype='c' AND c.convalidated AND c.conkey=ARRAY[(SELECT attnum FROM pg_attribute WHERE attrelid=c.conrelid AND attname='courtMemberId')] AND c.confkey=ARRAY[(SELECT attnum FROM pg_attribute WHERE attrelid=c.confrelid AND attname='id')]) AS identity_fk,
        (SELECT array_agg(e.enumlabel::text ORDER BY e.enumsortorder)=ARRAY['ACTIVE','SUSPENDED']::text[] FROM pg_enum e JOIN pg_type t ON t.oid=e.enumtypid JOIN pg_namespace n ON n.oid=t.typnamespace WHERE n.nspname='public' AND t.typname='CourtMemberAccountStatus') AS status_enum,
        (has_schema_privilege('public','USAGE')
          AND has_table_privilege('public."CourtMember"','SELECT')
          AND has_table_privilege('public."CourtMember"','INSERT')
          AND has_table_privilege('public."CourtMember"','UPDATE')
          AND has_table_privilege('public."CourtMemberIdentity"','SELECT')
          AND has_table_privilege('public."CourtMemberIdentity"','INSERT')
          AND has_table_privilege('public."CourtMemberIdentity"','UPDATE')
          AND has_table_privilege('public._prisma_migrations','SELECT')) AS runtime_privileges`;
    if (!structure || ['member_pk','identity_pk','email_unique','identity_unique','identity_fk','status_enum','runtime_privileges'].some(k => structure[k] !== true)) fail('IDENTITY_SCHEMA_INVALID');
    return true;
  }, { maxWait: 5_000, timeout: 7_000 });
}

function deadline(promise, ms, code) {
  let timer;
  return Promise.race([Promise.resolve(promise), new Promise((_, reject) => { timer = setTimeout(() => reject(new Error(code)), ms); })]).finally(() => clearTimeout(timer));
}

async function defaultCreatePrisma(config) {
  const { PrismaClient } = await import('@prisma/client');
  return new PrismaClient({ datasourceUrl: config.datasourceUrl, log: [], errorFormat: 'minimal' });
}
function defaultListen(app, port) {
  return new Promise((resolveListen, reject) => {
    const server = app.listen(port, '0.0.0.0');
    server.once('error', reject);
    server.once('listening', () => {
      server.removeListener('error', reject);
      server.requestTimeout = 15_000;
      server.headersTimeout = 10_000;
      resolveListen(server);
    });
  });
}
function closeListener(server) {
  return new Promise((resolveClose, reject) => {
    server.close(error => error ? reject(error) : resolveClose());
    server.closeIdleConnections?.();
  });
}

// Injection is for local database-free acceptance tests; CLI uses fixed defaults.
export async function startIdentityServer({ env = process.env, createPrisma = defaultCreatePrisma, verifyReadiness = verifyDatabaseReadiness, listen = defaultListen } = {}) {
  const config = validateIdentityConfig(env); // before Prisma construction
  let prisma, server, ready = false, stopping = false, healthInFlight, shutdownPromise;
  const checkHealth = (limit = HEALTH_LIMIT) => {
    if (stopping) return Promise.resolve(false);
    if (!healthInFlight) {
      let settled = false;
      const operation = Promise.resolve().then(() => verifyReadiness(prisma, config)).finally(() => { settled = true; });
      const clear = () => { healthInFlight = undefined; };
      healthInFlight = deadline(operation, limit, 'IDENTITY_READINESS_TIMEOUT').then(ok => {
        ready = ok === true && !stopping;
        return ready;
      }, () => { ready = false; return false; }).finally(() => {
        // After a timeout, keep the single-flight slot until the underlying query settles.
        // Late successful results cannot mark the service ready.
        if (settled) clear();
        else operation.then(clear, clear);
      });
    }
    return healthInFlight;
  };
  try {
    prisma = await createPrisma(config);
    if (!await checkHealth(STARTUP_LIMIT)) fail('IDENTITY_DB_NOT_READY');
    const app = createIdentityApp({ prisma, assertionEnv: config.assertionEnv, checkHealth, isReady: () => ready && !stopping, logError: () => console.error('Member profile operation failed.') });
    server = await listen(app, config.port);
  } catch {
    stopping = true;
    ready = false;
    if (prisma) { try { await deadline(prisma.$disconnect(), 5_000, 'IDENTITY_DISCONNECT_TIMEOUT'); } catch { /* CLI exits fail-closed */ } }
    fail('IDENTITY_STARTUP_FAILED');
  }
  const shutdown = () => {
    if (!shutdownPromise) {
      stopping = true;
      ready = false;
      shutdownPromise = (async () => {
        try { await deadline(closeListener(server), SHUTDOWN_LIMIT, 'IDENTITY_DRAIN_TIMEOUT'); }
        catch { server.closeAllConnections?.(); throw new Error('IDENTITY_SHUTDOWN_FAILED'); }
        finally { await deadline(prisma.$disconnect(), 5_000, 'IDENTITY_DISCONNECT_TIMEOUT'); }
      })();
    }
    return shutdownPromise;
  };
  return { server, shutdown };
}

const invokedDirectly = process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url;
if (invokedDirectly) {
  try {
    const runtime = await startIdentityServer();
    console.log('Identity integration service ready.');
    let shuttingDown = false;
    const stop = async () => {
      if (shuttingDown) return;
      shuttingDown = true;
      try { await runtime.shutdown(); process.exitCode = 0; }
      catch { console.error('Identity integration shutdown failed.'); process.exit(1); }
    };
    process.once('SIGTERM', stop);
    process.once('SIGINT', stop);
  } catch {
    console.error('Identity integration startup refused.');
    process.exit(1);
  }
}
