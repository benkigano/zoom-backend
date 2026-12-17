// FG-A.4.4(d.4d): explicitly authorized, isolated Render pre-deploy only.
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createHash } from 'node:crypto';
import { spawn } from 'node:child_process';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
export const EXPECTED = Object.freeze([
  Object.freeze({ name: '20261210000000_pr18_portable_baseline', sha256: '9d30e7f948a60ae687e5a964540c91a6bc9c01b8b890255d4ba7ec3fbf26321a' }),
  Object.freeze({ name: '20261211022238_add_court_personal_identity', sha256: '08697dce6a923b52c9b96ed7159de8bfd38deac2ba5506df0f2558a7a52cf9ae' }),
]);
const BASE_REV = '2c45f72968cd0c8a2929a36ec4547b7e3c9df125';
const AUTH = 'initialize-portable-id43';
const fail = code => { throw new Error(code); };
const hash = bytes => createHash('sha256').update(bytes).digest('hex');
const normalize = bytes => Buffer.from(bytes.toString('utf8').replace(/\r\n/g, '\n'), 'utf8');

export function authorizeHosted(env, platform = process.platform) {
  if (platform !== 'linux' || env.RENDER !== 'true' || env.IS_PULL_REQUEST !== 'false' ||
      env.RENDER_SERVICE_NAME !== 'court-identity-integration' || env.RENDER_SERVICE_TYPE !== 'web' ||
      env.RENDER_GIT_REPO_SLUG !== 'benkigano/zoom-backend' || env.RENDER_GIT_BRANCH !== 'feature/id43-personal-identity' ||
      !/^[a-f0-9]{40}$/.test(env.RENDER_GIT_COMMIT ?? '') ||
      env.COURT_IDENTITY_MIGRATION_COMMIT !== env.RENDER_GIT_COMMIT ||
      env.COURT_IDENTITY_MIGRATION_AUTHORIZATION !== AUTH ||
      env.COURT_IDENTITY_SERVICE_MODE !== 'identity-integration' ||
      env.COURT_IDENTITY_DB_EXPECTED_NAME !== 'court_identity_test' ||
      env.COURT_IDENTITY_DB_EXPECTED_USER !== 'court_identity_user' ||
      !/^dpg-[a-z0-9][a-z0-9-]{1,100}$/.test(env.COURT_IDENTITY_DB_EXPECTED_HOST ?? '')) fail('HOSTED_AUTHORIZATION_INVALID');
  if (Object.keys(env).some(k => /^(PG[A-Z_]+|PRISMA_[A-Z0-9_]+|NODE_OPTIONS|NODE_PATH)$/.test(k) && env[k])) fail('HOSTED_ENV_OVERRIDE_PRESENT');
}

async function regular(file) {
  if (!(await fs.lstat(file)).isFile()) fail('HOSTED_WORKSPACE_INVALID');
  return fs.readFile(file);
}
export async function verifyWorkspace(workspace, sourceSchema) {
  const manifest = JSON.parse(await regular(path.join(workspace, 'prepared-manifest.json')));
  const schema = await regular(path.join(workspace, 'schema.prisma'));
  const lock = await regular(path.join(workspace, 'migrations', 'migration_lock.toml'));
  if (manifest.pathway !== 'PORTABLE' || manifest.applicationRevision !== BASE_REV ||
      manifest.historicalMigrationsExcluded !== 26 || manifest.schemaSha256 !== hash(schema) ||
      !schema.equals(normalize(sourceSchema)) || !/^provider\s*=\s*"postgresql"\s*$/m.test(lock.toString('utf8')) ||
      !Array.isArray(manifest.migrations) || manifest.migrations.length !== 2 ||
      manifest.migrations.some((m, i) => m.name !== EXPECTED[i].name || m.sha256 !== EXPECTED[i].sha256)) fail('HOSTED_MANIFEST_INVALID');
  const ds = schema.toString('utf8').match(/datasource\s+\w+\s*\{([^}]+)\}/g);
  if (ds?.length !== 1 || !/^datasource\s+\w+\s*\{\s*provider\s*=\s*"postgresql"\s+url\s*=\s*env\("DATABASE_URL"\)\s*\}$/.test(ds[0])) fail('HOSTED_SCHEMA_INVALID');
  const names = (await fs.readdir(path.join(workspace, 'migrations'))).sort();
  if (JSON.stringify(names) !== JSON.stringify([...EXPECTED.map(m => m.name), 'migration_lock.toml'].sort())) fail('HOSTED_WORKSPACE_INVALID');
  for (const m of EXPECTED) {
    const dir = path.join(workspace, 'migrations', m.name);
    if (!(await fs.lstat(dir)).isDirectory() || JSON.stringify(await fs.readdir(dir)) !== '["migration.sql"]' || hash(await regular(path.join(dir, 'migration.sql'))) !== m.sha256) fail('HOSTED_SQL_INVALID');
  }
  return path.join(workspace, 'schema.prisma');
}

export function classifyHistory({ hasHistory, objects, rows }) {
  if (hasHistory === false && objects === 0 && Array.isArray(rows) && rows.length === 0) return 'EMPTY';
  if (hasHistory === true && Array.isArray(rows) && rows.length === EXPECTED.length && rows.every((r, i) => r.migration_name === EXPECTED[i].name && r.checksum === EXPECTED[i].sha256 && r.finished_at && r.rolled_back_at === null && r.applied_steps_count >= 1)) return 'COMPLETE';
  // Even a successfully applied baseline alone is refused: preserve partial evidence.
  fail('HOSTED_HISTORY_UNSAFE');
}

export async function checkDestination(tx, config) {
  const [r] = await tx.$queryRaw`SELECT current_database()::text AS db, current_user::text AS usr,
    inet_server_addr()::text AS addr, inet_server_port() AS port, current_schema()::text AS schema,
    current_setting('server_version_num')::int AS version,
    current_setting('transaction_read_only') AS read_only,
    current_setting('default_transaction_read_only') AS default_read_only,
    pg_is_in_recovery() AS replica,
    COALESCE((SELECT ssl FROM pg_stat_ssl WHERE pid=pg_backend_pid()),false) AS tls`;
  if (!r || r.db !== config.database || r.usr !== config.username || !r.addr || r.port !== 5432 || r.schema !== 'public' || Math.floor(r.version/10000) !== 18 || r.read_only !== 'on' || r.default_read_only !== 'off' || r.replica !== false || r.tls !== true) fail('HOSTED_DESTINATION_INVALID');
  return r.addr;
}

async function inspectHistory(tx) {
  const [r] = await tx.$queryRaw`SELECT to_regclass('public._prisma_migrations') IS NOT NULL AS present`;
  if (r?.present === true) {
    const rows = await tx.$queryRaw`SELECT migration_name, checksum, finished_at, rolled_back_at, applied_steps_count FROM public._prisma_migrations ORDER BY started_at,migration_name`;
    return classifyHistory({ hasHistory: true, rows });
  }
  if (r?.present !== false) fail('HOSTED_HISTORY_UNSAFE');
  const [o] = await tx.$queryRaw`SELECT ((SELECT COUNT(*) FROM pg_namespace WHERE nspname NOT IN ('public','pg_catalog','information_schema','pg_toast')) + (SELECT COUNT(*) FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname='public') + (SELECT COUNT(*) FROM pg_type t JOIN pg_namespace n ON n.oid=t.typnamespace WHERE n.nspname='public') + (SELECT COUNT(*) FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace WHERE n.nspname='public') + (SELECT COUNT(*) FROM pg_depend d JOIN pg_namespace n ON n.oid=d.refobjid WHERE d.refclassid='pg_namespace'::regclass AND n.nspname='public') + (SELECT COUNT(*) FROM pg_extension WHERE extname <> 'plpgsql'))::int AS objects`;
  return classifyHistory({ hasHistory: false, objects: o?.objects, rows: [] });
}

// Injected dependencies make the orchestration testable without any database.
export async function initializeUnderGuard({ prisma, config, deploy, verifyReady }) {
  return prisma.$transaction(async tx => {
    await tx.$executeRaw`SET TRANSACTION READ ONLY`;
    const addr = await checkDestination(tx, config);
    const [lock] = await tx.$queryRaw`SELECT pg_try_advisory_xact_lock(439301, 4404) AS locked`;
    if (lock?.locked !== true) fail('HOSTED_CONCURRENT_EXECUTION');
    const before = await inspectHistory(tx);
    if (await checkDestination(tx, config) !== addr) fail('HOSTED_DESTINATION_CHANGED');
    if (before === 'EMPTY') await deploy();
    if (await checkDestination(tx, config) !== addr) fail('HOSTED_DESTINATION_CHANGED');
    if (await inspectHistory(tx) !== 'COMPLETE') fail('HOSTED_FINAL_LEDGER_INVALID');
    if (await verifyReady(prisma, config) !== true) fail('HOSTED_FINAL_READINESS_INVALID');
    return before === 'EMPTY' ? 'INITIALIZED' : 'ALREADY_COMPLETE';
  }, { isolationLevel: 'ReadCommitted', maxWait: 5000, timeout: 180000 });
}

function childEnvironment(datasourceUrl) {
  const env = {};
  for (const key of ['PATH','HOME','LANG','LC_ALL','TMPDIR','SYSTEMROOT','WINDIR','TEMP','TMP']) if (process.env[key]) env[key] = process.env[key];
  if (datasourceUrl) env.DATABASE_URL = datasourceUrl;
  env.CHECKPOINT_DISABLE = '1';
  return env;
}

// No shell, no credentials in arguments, no raw child logs. Linux process group
// termination includes Prisma's engine on a timeout; a failure is never retried here.
function runNode(args, { cwd, env, timeout, capture = false }) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, args, { cwd, env, detached: true, stdio: ['ignore', capture ? 'pipe' : 'ignore', 'ignore'] });
    let output = '', bad = false;
    const kill = () => { bad = true; try { process.kill(-child.pid, 'SIGKILL'); } catch { child.kill('SIGKILL'); } };
    const timer = setTimeout(kill, timeout);
    const cleanup = () => { clearTimeout(timer); process.removeListener('SIGTERM', kill); process.removeListener('SIGINT', kill); };
    process.once('SIGTERM', kill);
    process.once('SIGINT', kill);
    child.stdout?.on('data', b => { output += b.toString(); if (output.length > 65536) kill(); });
    child.once('error', () => { cleanup(); reject(new Error('HOSTED_CHILD_FAILED')); });
    child.once('close', code => { cleanup(); if (bad || code !== 0) reject(new Error('HOSTED_CHILD_FAILED')); else resolve(output); });
  });
}

async function prepare() {
  const out = await runNode([path.join(ROOT, 'database-baseline', 'prepare-portable.mjs')], { cwd: ROOT, env: childEnvironment(), timeout: 20000, capture: true });
  const matches = [...out.matchAll(/^Prepared workspace:\s*(.+)$/gm)];
  if (matches.length !== 1 || !out.includes('PORTABLE MIGRATION PREPARATION PASSED')) fail('HOSTED_PREPARATION_INVALID');
  const workspace = await fs.realpath(matches[0][1].trim());
  if (path.dirname(workspace) !== await fs.realpath(os.tmpdir()) || !path.basename(workspace).startsWith('coc-portable-prisma-')) fail('HOSTED_WORKSPACE_INVALID');
  const schema = await verifyWorkspace(workspace, await regular(path.join(ROOT, 'prisma', 'schema.prisma')));
  return { workspace, schema };
}

export async function main(env = process.env) {
  authorizeHosted(env);
  // Runtime validation is reused; pre-deploy may lack PORT, which is not used here.
  const { validateIdentityConfig, verifyDatabaseReadiness } = await import('../identity-server.js');
  const config = validateIdentityConfig({ ...env, PORT: env.PORT || '10000' });
  const version = JSON.parse(await regular(path.join(ROOT,'node_modules','prisma','package.json'))).version;
  const clientVersion = JSON.parse(await regular(path.join(ROOT,'node_modules','@prisma','client','package.json'))).version;
  if (version !== '6.19.0' || clientVersion !== '6.19.0') fail('HOSTED_PRISMA_VERSION_INVALID');
  const prepared = await prepare();
  console.log('HOSTED PORTABLE SOURCE VERIFIED: 26 excluded, 2 approved');
  const { PrismaClient } = await import('@prisma/client');
  const prisma = new PrismaClient({ datasourceUrl: config.datasourceUrl, log: [], errorFormat: 'minimal' });
  let success = false;
  try {
    const result = await initializeUnderGuard({ prisma, config, verifyReady: verifyDatabaseReadiness, deploy: async () => {
      // Recheck bytes immediately before invoking the installed Prisma CLI.
      await verifyWorkspace(prepared.workspace, await regular(path.join(ROOT,'prisma','schema.prisma')));
      console.log('HOSTED EMPTY DESTINATION VERIFIED; EXECUTING APPROVED PORTABLE MIGRATIONS');
      await runNode([path.join(ROOT,'node_modules','prisma','build','index.js'),'migrate','deploy','--schema',prepared.schema], { cwd: prepared.workspace, env: childEnvironment(config.datasourceUrl), timeout: 90000 });
    } });
    console.log(`HOSTED MIGRATION ACCEPTANCE: ${result}; EXACT LEDGER AND IDENTITY READINESS VERIFIED`);
    success = true;
  } finally {
    await prisma.$disconnect();
    // Failure evidence remains in the database; Render pre-deploy filesystem is ephemeral.
    if (success) await fs.rm(prepared.workspace, { recursive: true, force: false });
  }
}

if (process.argv[1] && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url) {
  try { await main(); }
  catch (error) {
    const code = /^HOSTED_[A-Z_]+$/.test(error?.message ?? '') ? error.message : 'HOSTED_EXECUTION_FAILED';
    console.error(`STOP: ${code}. Preserve database and deployment evidence. No automatic repair or retry.`);
    process.exit(1);
  }
}
