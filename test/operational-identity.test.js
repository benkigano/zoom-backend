import test from 'node:test';
import assert from 'node:assert/strict';
import { readOperationalIdentityConfig, createOperationalIdentityMiddleware } from '../identity/operationalIdentity.js';

const valid = () => ({
  COURT_IDENTITY_ENABLED: 'true',
  COURT_IDENTITY_ASSERTION_SECRET: 'I'.repeat(32),
  COURT_IDENTITY_ASSERTION_AUDIENCE: 'operational-identity-example',
  COURT_IDENTITY_PROVIDER_NAMESPACE: 'operational-wix-example',
  MEMBER_PORTAL_ASSERTION_SECRET: 'L'.repeat(32),
  MEMBER_PORTAL_ASSERTION_AUDIENCE: 'legacy-example',
});
const invalidCases = [
  ['missing activation flag', { COURT_IDENTITY_ENABLED: undefined }],
  ['false activation flag', { COURT_IDENTITY_ENABLED: 'false' }],
  ['noncanonical activation flag', { COURT_IDENTITY_ENABLED: 'TRUE' }],
  ['missing secret despite legacy secret', { COURT_IDENTITY_ASSERTION_SECRET: undefined }],
  ['short secret', { COURT_IDENTITY_ASSERTION_SECRET: 'short' }],
  ['secret whitespace', { COURT_IDENTITY_ASSERTION_SECRET: ' '+ 'I'.repeat(32) }],
  ['secret newline', { COURT_IDENTITY_ASSERTION_SECRET: 'I'.repeat(32)+'\nX' }],
  ['legacy secret reuse', { COURT_IDENTITY_ASSERTION_SECRET: 'L'.repeat(32) }],
  ['missing audience despite legacy audience', { COURT_IDENTITY_ASSERTION_AUDIENCE: undefined }],
  ['malformed audience', { COURT_IDENTITY_ASSERTION_AUDIENCE: 'not valid' }],
  ['legacy audience reuse', { COURT_IDENTITY_ASSERTION_AUDIENCE: 'legacy-example' }],
  ['test audience reuse', { COURT_IDENTITY_ASSERTION_AUDIENCE: 'court-identity-integration' }],
  ['missing namespace', { COURT_IDENTITY_PROVIDER_NAMESPACE: undefined }],
  ['invalid namespace', { COURT_IDENTITY_PROVIDER_NAMESPACE: 'invalid / namespace' }],
  ['test namespace reuse', { COURT_IDENTITY_PROVIDER_NAMESPACE: 'court-wix-id43-integration' }],
];
for (const [name, patch] of invalidCases) test(`fail closed: ${name}`, () => {
  assert.equal(readOperationalIdentityConfig({ ...valid(), ...patch }), null);
});
test('dedicated valid configuration only; original environment untouched', () => {
  const env = valid(); const before = { ...env };
  assert.deepEqual(readOperationalIdentityConfig(env), {
    MEMBER_PORTAL_ASSERTION_SECRET: env.COURT_IDENTITY_ASSERTION_SECRET,
    MEMBER_PORTAL_ASSERTION_AUDIENCE: env.COURT_IDENTITY_ASSERTION_AUDIENCE,
    MEMBER_PORTAL_PROVIDER_NAMESPACE: env.COURT_IDENTITY_PROVIDER_NAMESPACE,
  });
  assert.deepEqual(env, before);
});
function fixture(env = valid()) {
  const calls = { delegated: 0, next: 0 };
  let dependencies;
  const middleware = createOperationalIdentityMiddleware({ prisma: {}, env,
    createIdentityApp: args => { dependencies = args; return () => { calls.delegated++; }; },
  });
  function invoke(path) {
    const res = { headers: {}, statusCode: 0, set(k,v) { this.headers[k]=v; return this; }, status(v) { this.statusCode=v; return this; }, json(v) { this.body=v; return this; } };
    middleware({ path }, res, () => { calls.next++; }); return res;
  }
  return { invoke, calls, dependencies, env };
}
test('disabled endpoints do not delegate or expose secrets', () => {
  const f = fixture({ ...valid(), COURT_IDENTITY_ENABLED: 'false' });
  for (const path of ['/api/member/profile/me','/api/member/profile/initialize']) {
    const res = f.invoke(path);
    assert.equal(res.statusCode, 503); assert.deepEqual(res.body, { success: false, code: 'PROFILE_UNAVAILABLE' });
    assert.equal(res.headers['Cache-Control'], 'no-store'); assert.equal(res.headers['X-Content-Type-Options'], 'nosniff');
    assert.equal(res.headers['Content-Security-Policy'], "default-src 'none'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'");
  }
  assert.deepEqual(f.calls, { delegated: 0, next: 0 });
});
test('only exact identity paths delegate; no interference with legacy/health/webhooks', () => {
  const f = fixture();
  for (const path of ['/api/membership/me','/health','/api/court-study-requests','/api/book-study','/zoom/webhook','/api/stripe/webhook','/api/member/profile/me/','/API/member/profile/me']) f.invoke(path);
  assert.deepEqual(f.calls, { delegated: 0, next: 8 });
  f.invoke('/api/member/profile/me'); f.invoke('/api/member/profile/initialize');
  assert.deepEqual(f.calls, { delegated: 2, next: 8 });
});
test('request-time flag and credential changes; no cached or legacy fallback', () => {
  const f = fixture(); const a = f.dependencies.assertionEnv;
  assert.equal(f.dependencies.isReady(), true);
  assert.equal(a.MEMBER_PORTAL_ASSERTION_SECRET, 'I'.repeat(32));
  f.env.COURT_IDENTITY_ASSERTION_SECRET = 'J'.repeat(32);
  assert.equal(a.MEMBER_PORTAL_ASSERTION_SECRET, 'J'.repeat(32));
  f.env.COURT_IDENTITY_ENABLED = 'false';
  assert.equal(f.dependencies.isReady(), false);
  assert.equal(a.MEMBER_PORTAL_ASSERTION_SECRET, undefined);
  assert.equal(f.invoke('/api/member/profile/me').statusCode, 503);
  assert.equal(f.calls.delegated, 0);
});
test('no health exposure and missing dependencies rejected', async () => {
  const f = fixture(); assert.equal(await f.dependencies.checkHealth(), false);
  assert.throws(() => createOperationalIdentityMiddleware({ prisma: {} }));
});
