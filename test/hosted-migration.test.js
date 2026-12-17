import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { EXPECTED, authorizeHosted, classifyHistory, checkDestination, initializeUnderGuard, verifyWorkspace } from '../database-baseline/deploy-hosted.mjs';

const sha = 'a'.repeat(40);
const env = () => ({ RENDER: 'true', IS_PULL_REQUEST: 'false', RENDER_SERVICE_NAME: 'court-identity-integration', RENDER_SERVICE_TYPE: 'web', RENDER_GIT_REPO_SLUG: 'benkigano/zoom-backend', RENDER_GIT_BRANCH: 'feature/id43-personal-identity', RENDER_GIT_COMMIT: sha, COURT_IDENTITY_MIGRATION_COMMIT: sha, COURT_IDENTITY_MIGRATION_AUTHORIZATION: 'initialize-portable-id43', COURT_IDENTITY_SERVICE_MODE: 'identity-integration', COURT_IDENTITY_DB_EXPECTED_NAME: 'court_identity_test', COURT_IDENTITY_DB_EXPECTED_USER: 'court_identity_user', COURT_IDENTITY_DB_EXPECTED_HOST: 'dpg-synthetic-a' });
const config = { database: 'court_identity_test', username: 'court_identity_user' };
const rows = () => EXPECTED.map(m => ({ migration_name: m.name, checksum: m.sha256, finished_at: new Date(), rolled_back_at: null, applied_steps_count: 1 }));
const destination = () => ({ db: config.database, usr: config.username, addr: '10.0.0.1/32', port: 5432, schema: 'public', version: 180007, read_only: 'on', default_read_only: 'off', replica: false, tls: true });

function fixture(options = {}) {
  const state = { history: options.history ?? 'EMPTY', events: [], calls: 0 };
  const tx = {
    async $executeRaw(parts) { assert.match(parts.join(''), /SET TRANSACTION READ ONLY/); state.events.push('read-only'); },
    async $queryRaw(parts) {
      const sql = parts.join('');
      if (sql.includes('current_database()')) { state.calls++; state.events.push('destination'); return [{ ...destination(), ...(options.destination ?? {}), ...(options.changed && state.calls >= 2 ? { addr: '10.0.0.2/32' } : {}) }]; }
      if (sql.includes('pg_try_advisory_xact_lock')) { state.events.push('lock'); return [{ locked: !options.busy }]; }
      if (sql.includes('to_regclass')) return [{ present: state.history !== 'EMPTY' }];
      if (sql.includes('FROM public._prisma_migrations')) return state.history === 'COMPLETE' ? rows() : rows().slice(0,1);
      if (sql.includes('pg_namespace')) return [{ objects: options.objects ?? 0 }];
      throw Error('unexpected SQL');
    }
  };
  const prisma = { async $transaction(fn, opts) { assert.equal(opts.isolationLevel, 'ReadCommitted'); assert.equal(opts.timeout, 180000); return fn(tx); } };
  const deploy = async () => { state.events.push('deploy'); if (options.failure) { state.history = 'PARTIAL'; throw Error('synthetic deploy failure'); } if (!options.noLedger) state.history = 'COMPLETE'; };
  const verifyReady = async () => { state.events.push('readiness'); return !options.badReady; };
  return { state, args: { prisma, config, deploy, verifyReady } };
}

test('01 exact dedicated Render context and explicit commit-bound authorization', () => {
  assert.doesNotThrow(() => authorizeHosted(env(), 'linux'));
  for (const key of Object.keys(env())) { const bad = env(); delete bad[key]; assert.throws(() => authorizeHosted(bad, 'linux'), /HOSTED_AUTHORIZATION_INVALID/); }
  assert.throws(() => authorizeHosted(env(), 'win32'), /HOSTED_AUTHORIZATION_INVALID/);
});
test('02 rejects other services, preview, branch, repository and destination names', () => {
  for (const [key,value] of Object.entries({ RENDER_SERVICE_NAME:'zoom-backend', IS_PULL_REQUEST:'true', RENDER_GIT_BRANCH:'main', RENDER_GIT_REPO_SLUG:'other/repo', COURT_IDENTITY_DB_EXPECTED_NAME:'production', COURT_IDENTITY_DB_EXPECTED_USER:'production', COURT_IDENTITY_DB_EXPECTED_HOST:'db.example.com', COURT_IDENTITY_MIGRATION_COMMIT:'b'.repeat(40) })) assert.throws(() => authorizeHosted({...env(),[key]:value}, 'linux'), /HOSTED_AUTHORIZATION_INVALID/);
});
test('03 rejects environment overrides of database or migration machinery', () => {
  for (const key of ['PGHOST','PGOPTIONS','PGPASSWORD','PRISMA_SCHEMA_DISABLE_ADVISORY_LOCK','PRISMA_SCHEMA_ENGINE_BINARY','NODE_OPTIONS','NODE_PATH']) assert.throws(() => authorizeHosted({...env(),[key]:'synthetic'}, 'linux'), /HOSTED_ENV_OVERRIDE_PRESENT/);
});
test('04 only genuinely empty or exact complete ledger classifications', () => {
  assert.equal(classifyHistory({hasHistory:false,objects:0,rows:[]}), 'EMPTY');
  assert.equal(classifyHistory({hasHistory:true,rows:rows()}), 'COMPLETE');
  for (const r of [{hasHistory:false,objects:1,rows:[]},{hasHistory:false,objects:0,rows:rows()},{hasHistory:true,rows:[]},{hasHistory:true,rows:rows().slice(0,1)},{hasHistory:true,rows:[...rows(),rows()[0]]},{hasHistory:true,rows:rows().reverse()}]) assert.throws(() => classifyHistory(r), /HOSTED_HISTORY_UNSAFE/);
});
test('05 rejects failed, rolled-back, modified or unapplied migrations', () => {
  for (const patch of [{finished_at:null},{rolled_back_at:new Date()},{checksum:'b'.repeat(64)},{applied_steps_count:0},{migration_name:'unexpected'}]) { const r=rows(); Object.assign(r[0],patch); assert.throws(()=>classifyHistory({hasHistory:true,rows:r}), /HOSTED_HISTORY_UNSAFE/); }
});
test('06 read-only connected destination requires PostgreSQL 18, TLS, correct writable primary', async () => {
  assert.equal(await checkDestination({$queryRaw:async()=>[destination()]},config), destination().addr);
  for (const patch of [{db:'other'},{usr:'other'},{addr:null},{port:5433},{schema:'other'},{version:170000},{read_only:'off'},{default_read_only:'on'},{replica:true},{tls:false}]) await assert.rejects(checkDestination({$queryRaw:async()=>[{...destination(),...patch}]},config),/HOSTED_DESTINATION_INVALID/);
});
test('07 empty database executes only after lock and revalidation; final readiness mandatory', async () => {
  const f=fixture(); assert.equal(await initializeUnderGuard(f.args),'INITIALIZED');
  assert.deepEqual(f.state.events,['read-only','destination','lock','destination','deploy','destination','readiness']);
});
test('08 already complete database is a verified no-op', async () => {
  const f=fixture({history:'COMPLETE'}); assert.equal(await initializeUnderGuard(f.args),'ALREADY_COMPLETE'); assert.ok(!f.state.events.includes('deploy')); assert.ok(f.state.events.includes('readiness'));
});
test('09 concurrent initialization, wrong destination and changed address refuse writes', async () => {
  for (const [opts,pattern] of [[{busy:true},/HOSTED_CONCURRENT_EXECUTION/],[{destination:{db:'other'}},/HOSTED_DESTINATION_INVALID/],[{changed:true},/HOSTED_DESTINATION_CHANGED/]]) { const f=fixture(opts); await assert.rejects(initializeUnderGuard(f.args),pattern); assert.ok(!f.state.events.includes('deploy')); }
});
test('10 nonempty untracked database or baseline-only history refuses writes', async () => {
  for(const opts of [{objects:1},{history:'PARTIAL'}]) { const f=fixture(opts); await assert.rejects(initializeUnderGuard(f.args),/HOSTED_HISTORY_UNSAFE/); assert.ok(!f.state.events.includes('deploy')); }
});
test('11 migration failure is not retried; partial evidence remains', async () => {
  const f=fixture({failure:true}); await assert.rejects(initializeUnderGuard(f.args),/synthetic deploy failure/); assert.equal(f.state.history,'PARTIAL'); assert.equal(f.state.events.filter(e=>e==='deploy').length,1); assert.ok(!f.state.events.includes('readiness'));
  await assert.rejects(initializeUnderGuard(f.args),/HOSTED_HISTORY_UNSAFE/); assert.equal(f.state.events.filter(e=>e==='deploy').length,1);
});
test('12 missing final ledger or failed identity readiness prevents acceptance', async () => {
  for(const [opts,pattern] of [[{noLedger:true},/HOSTED_FINAL_LEDGER_INVALID/],[{badReady:true},/HOSTED_FINAL_READINESS_INVALID/],[{history:'COMPLETE',badReady:true},/HOSTED_FINAL_READINESS_INVALID/]]) { const f=fixture(opts); await assert.rejects(initializeUnderGuard(f.args),pattern); }
});
test('13 workspace manifest, datasource, unexpected files and altered SQL fail closed', async () => {
  const dir=await fs.mkdtemp(path.join(os.tmpdir(),'coc-hosted-test-'));
  try {
    const schema=Buffer.from('datasource db {\n provider = "postgresql"\n url = env("DATABASE_URL")\n}\n');
    const manifest={pathway:'PORTABLE',applicationRevision:'2c45f72968cd0c8a2929a36ec4547b7e3c9df125',historicalMigrationsExcluded:26,schemaSha256:createHash('sha256').update(schema).digest('hex'),migrations:EXPECTED};
    const mf=path.join(dir,'prepared-manifest.json');
    await fs.writeFile(path.join(dir,'schema.prisma'),schema); await fs.mkdir(path.join(dir,'migrations')); await fs.writeFile(path.join(dir,'migrations','migration_lock.toml'),'provider = "postgresql"\n');
    await fs.writeFile(mf,JSON.stringify({...manifest,historicalMigrationsExcluded:25})); await assert.rejects(verifyWorkspace(dir,schema),/HOSTED_MANIFEST_INVALID/);
    await fs.writeFile(mf,JSON.stringify(manifest)); await assert.rejects(verifyWorkspace(dir,Buffer.from('wrong schema')),/HOSTED_MANIFEST_INVALID/);
    await assert.rejects(verifyWorkspace(dir,schema),/HOSTED_WORKSPACE_INVALID/);
    for(const m of EXPECTED) { const d=path.join(dir,'migrations',m.name); await fs.mkdir(d); await fs.writeFile(path.join(d,'migration.sql'),'-- altered'); }
    await assert.rejects(verifyWorkspace(dir,schema),/HOSTED_SQL_INVALID/);
  } finally { await fs.rm(dir,{recursive:true,force:true}); }
});
