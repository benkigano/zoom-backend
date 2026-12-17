import test from 'node:test';
import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import express from 'express';
import { createIdentityApp } from '../identity/createIdentityApp.js';
import { createOperationalIdentityMiddleware } from '../identity/operationalIdentity.js';

// Synthetic configuration and mock Prisma only. Listen on ephemeral loopback.
// Never import the operational server, contact Render or use a real database.
test('operational mount: actual HTTP, legacy isolation and scoped assertion checks', async t => {
  const env = {
    COURT_IDENTITY_ENABLED: 'false',
    COURT_IDENTITY_ASSERTION_SECRET: 'I'.repeat(32),
    COURT_IDENTITY_ASSERTION_AUDIENCE: 'operational-example',
    COURT_IDENTITY_PROVIDER_NAMESPACE: 'operational-wix-example',
    MEMBER_PORTAL_ASSERTION_SECRET: 'L'.repeat(32),
    MEMBER_PORTAL_ASSERTION_AUDIENCE: 'legacy-example',
  };
  let reads = 0;
  const prisma = { courtMemberIdentity: { findUnique: async args => {
    reads++;
    assert.equal(args.where.identityProvider_providerNamespace_providerMemberId.providerNamespace, 'operational-wix-example');
    return null;
  } } };
  const app = express();
  app.use(createOperationalIdentityMiddleware({ prisma, env, createIdentityApp, logError: () => {} }));
  app.use(express.json());
  app.get('/api/membership/me', (_req, res) => res.json({ legacy: true }));
  app.get('/health', (_req,res) => res.json({ originalHealth: true }));
  app.post('/legacy', (req,res) => res.json(req.body));
  app.use((_req,res) => res.status(404).end());
  const server = app.listen(0, '127.0.0.1');
  await new Promise((resolve, reject) => { server.once('listening',resolve); server.once('error',reject); });
  t.after(() => { server.closeAllConnections(); return new Promise(resolve => server.close(resolve)); });
  const base = `http://127.0.0.1:${server.address().port}`;
  const me = '/api/member/profile/me';
  const init = '/api/member/profile/initialize';
  const call = (path, options) => fetch(base+path, options);
  const token = ({ secret = env.COURT_IDENTITY_ASSERTION_SECRET, audience = env.COURT_IDENTITY_ASSERTION_AUDIENCE, endpoint = `GET ${me}` } = {}) => {
    const iat = Math.floor(Date.now()/1000);
    const payload = Buffer.from(JSON.stringify({ iss:'wix-astro-member-portal', aud:audience, endpoint, sub:'synthetic-test-member', email:'synthetic@example.invalid', email_verified:true, iat, exp:iat+60 })).toString('base64url');
    return `${payload}.${createHmac('sha256',secret).update(payload).digest('hex')}`;
  };
  const auth = value => ({ Authorization: `Bearer ${value}` });
  let r = await call(me); assert.equal(r.status,503); assert.equal(r.headers.get('cache-control'),'no-store'); assert.equal(reads,0);
  assert.deepEqual(await (await call('/api/membership/me')).json(),{legacy:true});
  assert.deepEqual(await (await call('/health')).json(),{originalHealth:true});
  assert.deepEqual(await (await call('/legacy',{method:'POST',headers:{'Content-Type':'application/json'},body:'{"x":1}'})).json(),{x:1});
  env.COURT_IDENTITY_ENABLED='true';
  assert.equal((await call(me)).status,401);
  assert.equal((await call(me,{headers:auth(token({secret:env.MEMBER_PORTAL_ASSERTION_SECRET}))})).status,401);
  assert.equal((await call(me,{headers:auth(token({audience:env.MEMBER_PORTAL_ASSERTION_AUDIENCE}))})).status,401);
  assert.equal((await call(me,{headers:auth(token({endpoint:`POST ${init}`}))})).status,401);
  assert.equal((await call(me+'?bad=1',{headers:auth(token())})).status,400);
  assert.equal((await call(init,{method:'POST',headers:{...auth(token({endpoint:`POST ${init}`})),'Content-Type':'text/plain'},body:'unexpected'})).status,400);
  assert.equal((await call(init,{method:'POST',headers:{...auth(token({endpoint:`POST ${init}`})),'Content-Type':'application/json'},body:'{"unexpected":true}'})).status,400);
  assert.equal((await call(init)).status,405);
  assert.equal(reads,0);
  r = await call(me,{headers:auth(token())}); assert.equal(r.status,404); assert.deepEqual(await r.json(),{success:false,code:'PROFILE_NOT_INITIALIZED'}); assert.equal(reads,1);
  env.COURT_IDENTITY_ENABLED='false';
  assert.equal((await call(me,{headers:auth(token())})).status,503); assert.equal(reads,1);
});
