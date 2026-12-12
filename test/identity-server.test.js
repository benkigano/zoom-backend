// FG-A.4.4(d.3b): database-free candidate acceptance tests.
// Only synthetic assertions and loopback HTTP listeners are used. No external I/O.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { request as httpRequest } from 'node:http';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { once } from 'node:events';
import { createIdentityApp } from '../identity/createIdentityApp.js';
import { validateIdentityConfig, verifyDatabaseReadiness, startIdentityServer } from '../identity-server.js';

const INIT = '/api/member/profile/initialize';
const ME = '/api/member/profile/me';
const ENV = Object.freeze({
  COURT_IDENTITY_SERVICE_MODE: 'identity-integration',
  COURT_IDENTITY_DB_EXPECTED_HOST: 'dpg-synthetic-a',
  COURT_IDENTITY_DB_EXPECTED_NAME: 'court_identity_test',
  COURT_IDENTITY_DB_EXPECTED_USER: 'court_identity_runtime',
  DATABASE_URL: 'postgresql://court_identity_runtime:synthetic-only@dpg-synthetic-a/court_identity_test',
  MEMBER_PORTAL_ASSERTION_SECRET: 'synthetic-test-key-not-a-real-credential-001',
  MEMBER_PORTAL_ASSERTION_AUDIENCE: 'synthetic-identity-audience',
  MEMBER_PORTAL_PROVIDER_NAMESPACE: 'synthetic-test-site',
  PORT: '10000',
});
const profile = {
  id: 'synthetic-court-id', displayName: null, primaryEmail: 'identity@example.invalid',
  accountStatus: 'ACTIVE', createdAt: new Date('2026-01-01T00:00:00Z'), updatedAt: new Date('2026-01-01T00:00:00Z'),
};
function sign(endpoint, changes = {}) {
  const iat = Math.floor(Date.now() / 1000);
  const data = { iss: 'wix-astro-member-portal', aud: ENV.MEMBER_PORTAL_ASSERTION_AUDIENCE, endpoint,
    sub: 'synthetic-provider-member', email: profile.primaryEmail, email_verified: true, iat, exp: iat + 60, ...changes };
  const payload = Buffer.from(JSON.stringify(data)).toString('base64url');
  return `Bearer ${payload}.${createHmac('sha256', ENV.MEMBER_PORTAL_ASSERTION_SECRET).update(payload).digest('hex')}`;
}
function fakeProfiles() {
  let identity = null;
  const calls = { transactions: 0, creates: 0, reads: 0 };
  const prisma = {
    async $transaction(fn) { calls.transactions++; return fn(prisma); },
    courtMemberIdentity: {
      async findUnique() { calls.reads++; return identity; },
      async update({ data }) { identity = { ...identity, ...data }; return identity; },
    },
    courtMember: {
      async findUnique() { return null; },
      async create({ data }) {
        calls.creates++;
        identity = { id: 'synthetic-identity-id', ...data.identities.create, courtMember: { ...profile, primaryEmail: data.primaryEmail } };
        return identity.courtMember;
      },
    },
  };
  return { prisma, calls };
}
async function listenLocal(app) {
  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return server;
}
async function closeLocal(server) {
  await new Promise((resolve, reject) => {
    server.close(err => err ? reject(err) : resolve());
    server.closeIdleConnections?.();
  });
}
function call(server, path, { method = 'GET', auth, body, headers = {} } = {}) {
  return new Promise((resolve, reject) => {
    const requestHeaders = { Connection: 'close', ...headers };
    if (auth) requestHeaders.Authorization = auth;
    if (body !== undefined) requestHeaders['Content-Length'] = Buffer.byteLength(body);
    const req = httpRequest({ host: '127.0.0.1', port: server.address().port, path, method, headers: requestHeaders }, res => {
      const chunks = [];
      res.on('data', data => chunks.push(data));
      res.on('error', reject);
      res.on('end', () => {
        const raw = Buffer.concat(chunks).toString();
        try { resolve({ status: res.statusCode, headers: res.headers, body: raw ? JSON.parse(raw) : null }); }
        catch (error) { reject(error); }
      });
    });
    req.setTimeout(3000, () => req.destroy(new Error('Loopback test timeout')));
    req.on('error', reject);
    req.end(body);
  });
}
async function withApp(run, { ready = true, health = async () => true } = {}) {
  const { prisma, calls } = fakeProfiles();
  const app = createIdentityApp({ prisma, assertionEnv: ENV, isReady: () => ready, checkHealth: health });
  const server = await listenLocal(app);
  try { await run(server, calls, app); } finally { await closeLocal(server); }
}
function assertNoStore(r) { assert.equal(r.headers['cache-control'], 'no-store'); }

// No real DB client is constructed or used in this fixture.
function fakeReadiness(overrides = {}) {
  const config = validateIdentityConfig(ENV);
  const id = { db: config.database, usr: config.username, port: 5432, schema: 'public', version: 180007, read_only: 'on', default_read_only: 'off', replica: false, tls: true };
  const ledger = [
    { migration_name: '20261210000000_pr18_portable_baseline', checksum: '9d30e7f948a60ae687e5a964540c91a6bc9c01b8b890255d4ba7ec3fbf26321a', finished_at: new Date(), rolled_back_at: null, applied_steps_count: 1 },
    { migration_name: '20261211022238_add_court_personal_identity', checksum: '08697dce6a923b52c9b96ed7159de8bfd38deac2ba5506df0f2558a7a52cf9ae', finished_at: new Date(), rolled_back_at: null, applied_steps_count: 1 },
  ];
  const columns = [];
  const add = (table, names, type = 'text', nullable = 'NO') => {
    for (const name of names) columns.push({ table_name: table, column_name: name, udt_name: type, is_nullable: nullable });
  };
  add('CourtMember', ['id','primaryEmail']);
  add('CourtMember', ['displayName'], 'text', 'YES');
  add('CourtMember', ['accountStatus'], 'CourtMemberAccountStatus');
  add('CourtMember', ['createdAt','updatedAt'], 'timestamp');
  add('CourtMemberIdentity', ['id','courtMemberId','identityProvider','providerNamespace','providerMemberId','verifiedEmail']);
  add('CourtMemberIdentity', ['verifiedAt','createdAt','updatedAt'], 'timestamp');
  const structure = { member_pk: true, identity_pk: true, email_unique: true, identity_unique: true, identity_fk: true, status_enum: true, runtime_privileges: true };
  const values = { destination: [id], ledger, columns, structure: [structure], ...overrides };
  const calls = [];
  const tx = {
    async $executeRaw(strings) { assert.equal(strings.join(''), 'SET TRANSACTION READ ONLY'); calls.push('read-only'); return 0; },
    async $queryRaw(strings) {
      assert.equal(calls[0], 'read-only');
      const key = strings.join('').match(/identity:(\w+)/)?.[1];
      assert.ok(key && Object.hasOwn(values,key));
      calls.push(key);
      return values[key];
    },
  };
  return { config, calls, prisma: { async $transaction(fn, opts) { assert.equal(opts.timeout, 7000); return fn(tx); } } };
}

test('01 imports finish without starting a persistent listener or requiring DB configuration', async () => {
  const childEnv = {};
  for (const key of ['PATH','Path','SystemRoot','WINDIR','TEMP','TMP']) if (process.env[key]) childEnv[key] = process.env[key];
  const appUrl = new URL('../identity/createIdentityApp.js', import.meta.url).href;
  const serverUrl = new URL('../identity-server.js', import.meta.url).href;
  const code = `await import(${JSON.stringify(appUrl)}); await import(${JSON.stringify(serverUrl)}); console.log('IMPORT_ONLY_OK');`;
  const result = await promisify(execFile)(process.execPath, ['--input-type=module','-e',code], { timeout: 5000, env: childEnv });
  assert.equal(result.stdout.trim(), 'IMPORT_ONLY_OK');
});

test('02 explicit integration mode and complete configuration required before constructing Prisma', async () => {
  let attempted = 0;
  const createPrisma = async () => { attempted++; throw new Error('unexpected construction'); };
  for (const env of [{}, {...ENV, COURT_IDENTITY_SERVICE_MODE:'production'}, {...ENV, PORT:'0'}]) {
    await assert.rejects(startIdentityServer({ env, createPrisma }), /IDENTITY_(MODE|PORT)_INVALID/);
  }
  assert.equal(attempted,0);
});

test('03 assertion configuration rejects weak, malformed, missing and whitespace values', () => {
  for (const changes of [
    {MEMBER_PORTAL_ASSERTION_SECRET:'short'}, {MEMBER_PORTAL_ASSERTION_SECRET:'x'.repeat(32)+' x'},
    {MEMBER_PORTAL_ASSERTION_AUDIENCE:'invalid audience'}, {MEMBER_PORTAL_PROVIDER_NAMESPACE:'../bad'},
    {MEMBER_PORTAL_PROVIDER_NAMESPACE:undefined},
  ]) assert.throws(() => validateIdentityConfig({...ENV,...changes}), /IDENTITY_(ASSERTION_CONFIG|CONFIG)_INVALID/);
});

test('04 reject mismatched or ambiguous database destinations and unsafe URL options before connection', async () => {
  let attempted = 0;
  for (const url of [
    ENV.DATABASE_URL.replace('dpg-synthetic-a','dpg-other-a'),
    ENV.DATABASE_URL.replace('court_identity_test','production'),
    ENV.DATABASE_URL.replace('court_identity_runtime','other_role'),
    ENV.DATABASE_URL.replace('/court_identity_test',':5433/court_identity_test'),
    ENV.DATABASE_URL+'?host=/tmp', ENV.DATABASE_URL+'?schema=private',
    ENV.DATABASE_URL+'?schema=public&schema=public', ENV.DATABASE_URL+'?sslmode=disable',
    ENV.DATABASE_URL+'#fragment', ENV.DATABASE_URL+'?connection_limit=100',
  ]) await assert.rejects(startIdentityServer({env:{...ENV,DATABASE_URL:url},createPrisma:async()=>{attempted++;throw new Error('unexpected');}}), /IDENTITY_DB_(DESTINATION|OPTIONS)_INVALID/);
  assert.equal(attempted,0);
  assert.throws(()=>validateIdentityConfig({...ENV,COURT_IDENTITY_DB_EXPECTED_NAME:'production',DATABASE_URL:ENV.DATABASE_URL.replace('court_identity_test','production')}), /IDENTITY_DB_DESTINATION_INVALID/);
});

test('05 validated private connection pins bounded pool, timeouts, TLS and schema', () => {
  const config=validateIdentityConfig(ENV);
  const url=new URL(config.datasourceUrl);
  assert.equal(url.hostname,ENV.COURT_IDENTITY_DB_EXPECTED_HOST);
  for (const [key,value] of Object.entries({schema:'public',sslmode:'require',sslaccept:'accept_invalid_certs',connection_limit:'2',connect_timeout:'5',pool_timeout:'5',socket_timeout:'5'})) assert.equal(url.searchParams.get(key),value);
  assert.equal(config.port,10000);
});

test('06 readiness validates connected destination, exact two-migration ledger and identity structure in read-only transaction', async () => {
  const fixture=fakeReadiness();
  assert.equal(await verifyDatabaseReadiness(fixture.prisma,fixture.config),true);
  assert.deepEqual(fixture.calls,['read-only','destination','ledger','columns','structure']);
});

test('07 readiness rejects wrong destination, missing or failed ledger, missing columns and missing constraints', async () => {
  for (const [overrides, expected] of [
    [{destination:[{db:'wrong'}]}, /IDENTITY_DB_DESTINATION_INVALID/],
    [{ledger:[]}, /IDENTITY_LEDGER_INVALID/],
    [{ledger:[{migration_name:'wrong',rolled_back_at:new Date()}]}, /IDENTITY_LEDGER_INVALID/],
    [{columns:[]}, /IDENTITY_SCHEMA_INVALID/],
    [{structure:[{member_pk:true,identity_pk:true,email_unique:true,identity_unique:false,identity_fk:true,status_enum:true,runtime_privileges:true}]}, /IDENTITY_SCHEMA_INVALID/],
  ]) { const fixture=fakeReadiness(overrides); await assert.rejects(verifyDatabaseReadiness(fixture.prisma,fixture.config),expected); }
});

test('08 failed database readiness prevents listening and disconnects candidate client', async () => {
  let listenCalls=0, disconnects=0;
  await assert.rejects(startIdentityServer({env:ENV,createPrisma:async()=>({$disconnect:async()=>{disconnects++;}}),verifyReadiness:async()=>false,listen:async()=>{listenCalls++;}}),/IDENTITY_STARTUP_FAILED/);
  assert.equal(listenCalls,0); assert.equal(disconnects,1);
});

test('09 only exact approved routes and methods are exposed; health is generic and no-store', async () => {
  await withApp(async(server,calls,app)=>{
    assert.equal(app.get('trust proxy'),false);
    const health=await call(server,'/health'); assert.equal(health.status,200); assert.deepEqual(health.body,{success:true,status:'ready'}); assertNoStore(health);
    for(const path of ['/','/ping','/api/health','/api/membership/me','/api/zoom/meetings','/api/stripe/webhook','/admin','/api/member/profile/me/','/API/member/profile/me']) {
      const r=await call(server,path); assert.equal(r.status,404); assertNoStore(r); assert.equal(r.headers['access-control-allow-origin'],undefined);
    }
    for(const [path,method] of [[INIT,'GET'],[ME,'POST'],[ME,'HEAD'],[INIT,'OPTIONS'],['/health','POST']]) {const r=await call(server,path,{method});assert.equal(r.status,405);assertNoStore(r);}
    assert.equal(calls.transactions,0);assert.equal(calls.reads,0);
  });
});

test('10 actual accepted handlers initialize and retrieve an authenticated synthetic profile', async () => {
  await withApp(async(server,calls)=>{
    const missing=await call(server,ME,{auth:sign('GET '+ME)});assert.equal(missing.status,404);assert.equal(missing.body.code,'PROFILE_NOT_INITIALIZED');assertNoStore(missing);
    const init=await call(server,INIT,{method:'POST',auth:sign('POST '+INIT)});assert.equal(init.status,200);assert.equal(init.body.success,true);assert.equal(init.body.profile.id,profile.id);assert.equal(init.body.profile.displayName,null);assertNoStore(init);
    const get=await call(server,ME,{auth:sign('GET '+ME)});assert.equal(get.status,200);assert.deepEqual(get.body.profile,init.body.profile);assertNoStore(get);
    assert.equal(calls.creates,1);assert.equal(calls.transactions,1);
  });
});

test('11 auth rejection, wrong endpoint, unverified email and malformed bodies do not invoke identity operations', async () => {
  await withApp(async(server,calls)=>{
    for(const auth of [undefined,'Bearer broken',sign('GET '+ME),sign('POST '+INIT,{email_verified:false})]) { const r=await call(server,INIT,{method:'POST',auth}); assert.equal(r.status,401);assertNoStore(r); }
    const auth=sign('POST '+INIT);
    for(const [path,body,headers] of [[INIT+'?email=a',undefined,{}],[INIT+'?__proto__=x',undefined,{}],[INIT,'{"email":"fake@example.invalid"}',{'Content-Type':'application/json'}],[INIT,'not-json',{'Content-Type':'text/plain'}],[INIT,'[]',{'Content-Type':'application/json'}],[INIT,'{',{'Content-Type':'application/json'}]]) {
      const r=await call(server,path,{method:'POST',auth,body,headers});assert.equal(r.status,400);assertNoStore(r);
    }
    const getBody=await call(server,ME,{auth:sign('GET '+ME),body:'{}',headers:{'Content-Type':'application/json'}});assert.equal(getBody.status,400);assertNoStore(getBody);
    const large=await call(server,INIT,{method:'POST',auth,body:'x'.repeat(16385),headers:{'Content-Type':'text/plain'}});assert.equal(large.status,413);assertNoStore(large);
    assert.equal(calls.transactions,0);assert.equal(calls.reads,0);
  });
});

test('12 one shared 30-per-minute limiter ignores spoofed forwarded addresses and preserves no-store on 429', async () => {
  await withApp(async(server,calls)=>{
    for(let i=0;i<30;i++) {const path=i%2?INIT:ME;const r=await call(server,path,{method:path===INIT?'POST':'GET',headers:{'X-Forwarded-For':`198.51.100.${i+1}`}});assert.equal(r.status,401);assertNoStore(r);}
    const r=await call(server,ME,{headers:{'X-Forwarded-For':'203.0.113.1'}});assert.equal(r.status,429);assert.equal(r.body.code,'PROFILE_RATE_LIMITED');assertNoStore(r);assert.ok(r.headers.ratelimit);assert.equal(r.headers['x-ratelimit-limit'],undefined);assert.equal(calls.transactions,0);
  });
});

test('13 unhealthy service fails closed for health and profile routes', async () => {
  await withApp(async(server,calls)=>{
    const h=await call(server,'/health');assert.equal(h.status,503);assertNoStore(h);
    const r=await call(server,INIT,{method:'POST',auth:sign('POST '+INIT)});assert.equal(r.status,503);assertNoStore(r);assert.equal(calls.transactions,0);
  },{ready:false,health:async()=>{throw new Error('synthetic unavailable');}});
});

test('14 startup binds only after readiness; health failure blocks requests; shutdown closes listener and disconnects once', async () => {
  let ready=true, checks=0, disconnects=0;
  const {prisma}=fakeProfiles();prisma.$disconnect=async()=>{disconnects++;};
  const runtime=await startIdentityServer({env:ENV,createPrisma:async()=>prisma,verifyReadiness:async()=>{checks++;return ready;},listen:async app=>{assert.equal(checks,1);return listenLocal(app);}});
  try {
    assert.equal((await call(runtime.server,'/health')).status,200);
    ready=false;assert.equal((await call(runtime.server,'/health')).status,503);
    assert.equal((await call(runtime.server,ME,{auth:sign('GET '+ME)})).status,503);
    ready=true;assert.equal((await call(runtime.server,'/health')).status,200);
  } finally {await Promise.all([runtime.shutdown(),runtime.shutdown()]);}
  assert.equal(runtime.server.listening,false);assert.equal(disconnects,1);
});
