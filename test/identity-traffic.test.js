import test from 'node:test';
import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { createIdentityTrafficGuard } from '../identity/trafficGuard.js';
const who = (sub='a', email='a@example.invalid', ns='site') => ({identityProvider:'wix',providerNamespace:ns,providerMemberId:sub,email});
test('unit 01 service ceiling, bounded retry and reset', () => {
  let now=0; const g=createIdentityTrafficGuard({now:()=>now,serviceLimit:3,identityLimit:2});
  for(let i=0;i<3;i++) assert.equal(g.service().allowed,true);
  assert.deepEqual(g.service(),{allowed:false,retryAfter:60});
  now=59_001; assert.deepEqual(g.service(),{allowed:false,retryAfter:1});
  now=60_000; assert.equal(g.service().allowed,true);
});
test('unit 02 verified identity ignores email, separates subjects and namespaces', () => {
  const g=createIdentityTrafficGuard({serviceLimit:5,identityLimit:2});
  assert.equal(g.identity(who()).allowed,true);
  assert.equal(g.identity(who('a','changed@example.invalid')).allowed,true);
  assert.equal(g.identity(who()).allowed,false);
  assert.equal(g.identity(who('b')).allowed,true);
  assert.equal(g.identity(who('a','a@example.invalid','other')).allowed,true);
});
test('unit 03 identity storage bounded and reset; missing verified identity denied', () => {
  let now=0; const g=createIdentityTrafficGuard({now:()=>now,serviceLimit:2,identityLimit:1});
  assert.equal(g.identity(undefined).allowed,false);
  assert.equal(g.identity(who('a')).allowed,true); assert.equal(g.identity(who('b')).allowed,true);
  assert.equal(g.identity(who('c')).allowed,false);
  now=60_000; assert.equal(g.identity(who('c')).allowed,true); assert.equal(g.identity(who('a')).allowed,true);
});
test('unit 04 invalid limit configuration rejected', () => {
  for(const options of [{windowMs:0},{serviceLimit:0},{identityLimit:301},{identityLimit:1.5}]) assert.throws(()=>createIdentityTrafficGuard(options));
});
const ME='/api/member/profile/me', INIT='/api/member/profile/initialize';
const env={MEMBER_PORTAL_ASSERTION_SECRET:'synthetic-traffic-test-secret-00000000001',MEMBER_PORTAL_ASSERTION_AUDIENCE:'synthetic-traffic',MEMBER_PORTAL_PROVIDER_NAMESPACE:'synthetic-site'};
function token(endpoint, sub='a', email='a@example.invalid') {
  const iat=Math.floor(Date.now()/1000);
  const p=Buffer.from(JSON.stringify({iss:'wix-astro-member-portal',aud:env.MEMBER_PORTAL_ASSERTION_AUDIENCE,endpoint,sub,email,email_verified:true,iat,exp:iat+60})).toString('base64url');
  return `Bearer ${p}.${createHmac('sha256',env.MEMBER_PORTAL_ASSERTION_SECRET).update(p).digest('hex')}`;
}
async function withApp(run) {
  const {createIdentityApp}=await import('../identity/createIdentityApp.js');
  let reads=0, transactions=0, index=0;
  const prisma={courtMemberIdentity:{async findUnique(){reads++;return null;}},courtMember:{async findUnique(){return null;},async create({data}){return {id:'synthetic',primaryEmail:data.primaryEmail,accountStatus:'ACTIVE'};}},async $transaction(fn){transactions++;return fn(prisma);}};
  const app=createIdentityApp({prisma,assertionEnv:env,checkHealth:async()=>true,isReady:()=>true});
  assert.equal(app.get('trust proxy'),false);
  // Test-only simulated distinct transport peers; forwarded headers remain untrusted.
  const server=createServer((req,res)=>{const n=index++;Object.defineProperty(req.socket,'remoteAddress',{configurable:true,value:`198.18.${Math.floor(n/250)}.${n%250+1}`});app(req,res);});
  server.listen(0,'127.0.0.1'); await once(server,'listening');
  const call=async(path,method='GET',auth)=>{
    const headers={Connection:'close','X-Forwarded-For':'203.0.113.1'};if(auth)headers.Authorization=auth;
    const r=await fetch(`http://127.0.0.1:${server.address().port}${path}`,{method,headers,signal:AbortSignal.timeout(5000)});
    const body=await r.json();assert.equal(r.headers.get('cache-control'),'no-store');return {status:r.status,body,headers:r.headers};
  };
  try{await run(call,()=>({reads,transactions}));}finally{await new Promise((resolve,reject)=>{server.close(e=>e?reject(e):resolve());server.closeAllConnections?.();});}
}
test('http 05 rotating peers share authenticated identity budget across both routes',async()=>withApp(async(call,counts)=>{
  for(let i=0;i<30;i++){const post=i%2===1;const path=post?INIT:ME;const method=post?'POST':'GET';const r=await call(path,method,token(`${method} ${path}`,'a',`a${i}@example.invalid`));assert.equal(r.status,post?200:404);}
  const before=counts();const r=await call(ME,'GET',token(`GET ${ME}`));assert.equal(r.status,429);assert.equal(r.body.code,'PROFILE_RATE_LIMITED');assert.ok(Number(r.headers.get('retry-after'))>0);assert.deepEqual(counts(),before);
  assert.equal((await call(ME,'GET',token(`GET ${ME}`,'b'))).status,404);
}));
test('http 06 invalid assertions do not consume a verified identity budget',async()=>withApp(async(call,counts)=>{
  for(let i=0;i<31;i++)assert.equal((await call(ME,'GET','Bearer invalid')).status,401);
  assert.deepEqual(counts(),{reads:0,transactions:0});
  for(let i=0;i<30;i++)assert.equal((await call(ME,'GET',token(`GET ${ME}`))).status,404);
  assert.equal((await call(ME,'GET',token(`GET ${ME}`))).status,429);
}));
test('http 07 aggregate non-health ceiling survives peer rotation and leaves health observable',async()=>withApp(async(call,counts)=>{
  for(let i=0;i<300;i++){const path=i%2?ME:'/unknown';const r=await call(path);assert.equal(r.status,path===ME?401:404);}
  const r=await call(ME,'GET',token(`GET ${ME}`));assert.equal(r.status,429);assert.equal(r.body.code,'PROFILE_RATE_LIMITED');assert.ok(Number(r.headers.get('retry-after'))>0);assert.deepEqual(counts(),{reads:0,transactions:0});
  assert.equal((await call('/health')).status,200);
}));
