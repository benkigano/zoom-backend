import test from "node:test";
import assert from "node:assert/strict";
import { createHmac } from "node:crypto";

import {
  MEMBER_PROFILE_ENDPOINTS,
  createMemberProfileAuthenticationMiddleware,
} from "../membership/memberPortal.js";

import {
  initializeMemberProfile,
  retrieveMemberProfile,
  createMemberProfileInitializeHandler,
  createMemberProfileMeHandler,
} from "../membership/memberProfile.js";

const NOW = Date.parse("2026-12-10T20:00:00Z");
const NOW_SECONDS = Math.floor(NOW / 1000);

const ENV = {
  MEMBER_PORTAL_ASSERTION_SECRET:
    "synthetic-test-secret-" + "x".repeat(40),
  MEMBER_PORTAL_ASSERTION_AUDIENCE: "id43-test",
  MEMBER_PORTAL_PROVIDER_NAMESPACE: "wix-test-site",
};

const INIT = MEMBER_PROFILE_ENDPOINTS.INITIALIZE;
const ME = MEMBER_PROFILE_ENDPOINTS.ME;

function assertion(overrides = {}) {
  const claims = {
    iss: "wix-astro-member-portal",
    aud: ENV.MEMBER_PORTAL_ASSERTION_AUDIENCE,
    sub: "wix-test-member-1",
    email: " Member@Example.com ",
    email_verified: true,
    endpoint: INIT,
    iat: NOW_SECONDS,
    exp: NOW_SECONDS + 60,
    ...overrides,
  };

  const payload = Buffer.from(
    JSON.stringify(claims)
  ).toString("base64url");

  const signature = createHmac(
    "sha256",
    ENV.MEMBER_PORTAL_ASSERTION_SECRET
  ).update(payload).digest("hex");

  return `${payload}.${signature}`;
}

function response() {
  return {
    statusCode: 200,
    headers: {},
    body: undefined,

    set(name, value) {
      this.headers[name.toLowerCase()] = value;
      return this;
    },

    status(code) {
      this.statusCode = code;
      return this;
    },

    json(body) {
      this.body = body;
      return this;
    },
  };
}

function authenticate({
  endpoint = INIT,
  token = assertion(),
  env = ENV,
  body,
  query = {},
  method,
  path,
} = {}) {
  const [expectedMethod, expectedPath] = endpoint.split(" ");

  const req = {
    method: method ?? expectedMethod,
    path: path ?? expectedPath,
    headers: token
      ? { authorization: `Bearer ${token}` }
      : {},
    query,
    body,
  };

  const res = response();
  let nextCalled = false;

  const middleware =
    createMemberProfileAuthenticationMiddleware({
      endpoint,
      env,
      now: () => NOW,
    });

  middleware(req, res, () => {
    nextCalled = true;
  });

  return { req, res, nextCalled };
}

function verifiedIdentity(overrides = {}) {
  return {
    identityProvider: "wix",
    providerNamespace: "wix-test-site",
    providerMemberId: "wix-test-member-1",
    email: "member@example.com",
    issuedAt: NOW_SECONDS,
    ...overrides,
  };
}

// In-memory test double only.
// This does not establish actual PostgreSQL concurrency behavior.

function makeDatabase() {
  let state = {
    members: [],
    identities: [],
    sequence: 0,
  };

  const retryErrors = [];
  let transactionAttempts = 0;

  function databaseMethods(data) {
    return {
      courtMember: {
        async findUnique({ where }) {
          return data.members.find(
            (member) => member.primaryEmail === where.primaryEmail
          ) ?? null;
        },

        async create({ data: input }) {
          assert.equal(input.identities.create.identityProvider, "wix");

          if (data.members.some(
            (member) => member.primaryEmail === input.primaryEmail
          )) {
            throw Object.assign(new Error("Unique conflict"), {
              code: "P2002",
            });
          }

          const member = {
            id: `court-member-${++data.sequence}`,
            displayName: null,
            primaryEmail: input.primaryEmail,
            accountStatus: "ACTIVE",
            createdAt: new Date(NOW),
            updatedAt: new Date(NOW),
          };

          data.members.push(member);

          data.identities.push({
            id: `identity-${data.sequence}`,
            courtMemberId: member.id,
            ...input.identities.create,
          });

          return structuredClone(member);
        },

        async update({ where, data: input }) {
          const member = data.members.find(
            (item) => item.id === where.id
          );

          assert.ok(member);

          Object.assign(member, input);

          return structuredClone(member);
        },
      },

      courtMemberIdentity: {
        async findUnique({ where }) {
          const key =
            where.identityProvider_providerNamespace_providerMemberId;

          const identity = data.identities.find(
            (item) =>
              item.identityProvider === key.identityProvider &&
              item.providerNamespace === key.providerNamespace &&
              item.providerMemberId === key.providerMemberId
          );

          if (!identity) return null;

          return {
            ...structuredClone(identity),
            courtMember: structuredClone(
              data.members.find(
                (member) => member.id === identity.courtMemberId
              )
            ),
          };
        },

        async count({ where }) {
          return data.identities.filter(
            (item) => item.courtMemberId === where.courtMemberId
          ).length;
        },

        async update({ where, data: input }) {
          const identity = data.identities.find(
            (item) => item.id === where.id
          );

          assert.ok(identity);

          Object.assign(identity, input);

          return structuredClone(identity);
        },
      },
    };
  }

  const prisma = {
    get courtMember() {
      return databaseMethods(state).courtMember;
    },

    get courtMemberIdentity() {
      return databaseMethods(state).courtMemberIdentity;
    },

    async $transaction(callback, options) {
      transactionAttempts++;

      assert.equal(options.isolationLevel, "Serializable");

      if (retryErrors.length) {
        throw Object.assign(new Error("Simulated transaction conflict"), {
          code: retryErrors.shift(),
        });
      }

      const draft = structuredClone(state);
      const result = await callback(databaseMethods(draft));

      state = draft;

      return result;
    },
  };

  return {
    prisma,
    retryErrors,

    get state() {
      return state;
    },

    get transactionAttempts() {
      return transactionAttempts;
    },
  };
}

test("valid initialization assertion supplies verified identity", () => {
  const { req, res, nextCalled } = authenticate();

  assert.equal(nextCalled, true);
  assert.deepEqual(req.memberProfileIdentity, verifiedIdentity());
  assert.equal(Object.isFrozen(req.memberProfileIdentity), true);
  assert.equal(res.headers["cache-control"], "no-store");
});

test("valid retrieval assertion is accepted for retrieval only", () => {
  const result = authenticate({
    endpoint: ME,
    token: assertion({ endpoint: ME }),
  });

  assert.equal(result.nextCalled, true);

  assert.equal(
    authenticate({ endpoint: ME }).res.statusCode,
    401
  );
});

test("membership assertion cannot authorize profile access", () => {
  const result = authenticate({
    token: assertion({ endpoint: "GET /api/membership/me" }),
  });

  assert.equal(result.res.statusCode, 401);
  assert.equal(result.nextCalled, false);
});

test("profile authentication rejects missing or forged assertions", () => {
  const token = assertion();
  const [payload, signature] = token.split(".");

  const forged =
    (signature[0] === "0" ? "1" : "0") + signature.slice(1);

  for (const invalid of [null, "invalid", `${payload}.${forged}`]) {
    const result = authenticate({ token: invalid });

    assert.equal(result.res.statusCode, 401);
    assert.equal(result.nextCalled, false);
  }
});

test("invalid assertion claims fail securely", () => {
  for (const claims of [
    { iss: "untrusted" },
    { aud: "wrong-audience" },
    { email_verified: false },
    { email: "invalid-email" },
    { sub: "" },
    { sub: " padded-subject " },
    { iat: NOW_SECONDS - 180, exp: NOW_SECONDS - 120 },
    { iat: NOW_SECONDS + 60, exp: NOW_SECONDS + 120 },
    { exp: NOW_SECONDS + 61 },
  ]) {
    const result = authenticate({ token: assertion(claims) });

    assert.equal(result.res.statusCode, 401);
    assert.equal(result.nextCalled, false);
  }
});

test("browser-supplied identity fields are rejected", () => {
  for (const options of [
    { query: { email: "other@example.com" } },
    { body: { providerMemberId: "other-member" } },
    { body: { courtMemberId: "other-court-member" } },
    { body: [] },
  ]) {
    const result = authenticate(options);

    assert.equal(result.res.statusCode, 400);
    assert.equal(result.nextCalled, false);
  }
});

test("missing namespace or signing configuration fails closed", () => {
  for (const env of [
    { ...ENV, MEMBER_PORTAL_PROVIDER_NAMESPACE: undefined },
    { ...ENV, MEMBER_PORTAL_PROVIDER_NAMESPACE: "invalid namespace" },
    { ...ENV, MEMBER_PORTAL_ASSERTION_SECRET: "short" },
  ]) {
    const result = authenticate({ env });

    assert.equal(result.res.statusCode, 503);
    assert.equal(result.nextCalled, false);
  }
});

test("incorrect HTTP method or route is rejected", () => {
  for (const options of [
    { method: "GET" },
    { path: "/api/member/profile/me" },
  ]) {
    const result = authenticate(options);

    assert.equal(result.res.statusCode, 401);
    assert.equal(result.nextCalled, false);
  }
});

test("new verified identity creates a permanent Court member", async () => {
  const db = makeDatabase();

  const member = await initializeMemberProfile(
    db.prisma,
    verifiedIdentity()
  );

  assert.ok(member.id);
  assert.equal(member.accountStatus, "ACTIVE");
  assert.equal(member.primaryEmail, "member@example.com");
  assert.equal(db.state.members.length, 1);
  assert.equal(db.state.identities.length, 1);

  assert.equal(
    db.state.identities[0].courtMemberId,
    member.id
  );
});

test("repeated initialization preserves permanent member identity", async () => {
  const db = makeDatabase();

  const first = await initializeMemberProfile(
    db.prisma,
    verifiedIdentity()
  );

  const second = await initializeMemberProfile(
    db.prisma,
    verifiedIdentity({ issuedAt: NOW_SECONDS + 1 })
  );

  assert.equal(first.id, second.id);
  assert.equal(db.state.members.length, 1);
  assert.equal(db.state.identities.length, 1);
});

test("profile retrieval is read-only and preserves identity", async () => {
  const db = makeDatabase();

  const member = await initializeMemberProfile(
    db.prisma,
    verifiedIdentity()
  );

  const before = structuredClone(db.state);
  const transactionCount = db.transactionAttempts;

  const retrieved = await retrieveMemberProfile(
    db.prisma,
    verifiedIdentity()
  );

  assert.equal(retrieved.id, member.id);
  assert.deepEqual(db.state, before);
  assert.equal(db.transactionAttempts, transactionCount);
});

test("uninitialized identity returns not-found", async () => {
  const db = makeDatabase();

  await assert.rejects(
    retrieveMemberProfile(db.prisma, verifiedIdentity()),
    { status: 404, code: "PROFILE_NOT_INITIALIZED" }
  );

  assert.equal(db.state.members.length, 0);
});

test("verified email change preserves permanent member ID", async () => {
  const db = makeDatabase();

  const original = await initializeMemberProfile(
    db.prisma,
    verifiedIdentity()
  );

  const changed = await initializeMemberProfile(
    db.prisma,
    verifiedIdentity({
      email: "new@example.com",
      issuedAt: NOW_SECONDS + 10,
    })
  );

  assert.equal(changed.id, original.id);
  assert.equal(changed.primaryEmail, "new@example.com");
  assert.equal(db.state.identities[0].verifiedEmail, "new@example.com");
  assert.equal(db.state.members.length, 1);
});

test("older or equal-time assertions cannot reverse an email change", async () => {
  const db = makeDatabase();

  await initializeMemberProfile(db.prisma, verifiedIdentity());

  await initializeMemberProfile(
    db.prisma,
    verifiedIdentity({
      email: "new@example.com",
      issuedAt: NOW_SECONDS + 10,
    })
  );

  for (const issuedAt of [NOW_SECONDS, NOW_SECONDS + 10]) {
    await assert.rejects(
      initializeMemberProfile(
        db.prisma,
        verifiedIdentity({ issuedAt })
      ),
      { status: 409, code: "IDENTITY_REVIEW_REQUIRED" }
    );
  }

  assert.equal(db.state.members[0].primaryEmail, "new@example.com");
});

test("different external identity cannot claim an existing email", async () => {
  const db = makeDatabase();

  await initializeMemberProfile(db.prisma, verifiedIdentity());

  for (const overrides of [
    { providerMemberId: "different-member" },
    { providerNamespace: "different-site" },
  ]) {
    await assert.rejects(
      initializeMemberProfile(
        db.prisma,
        verifiedIdentity(overrides)
      ),
      { status: 409, code: "IDENTITY_REVIEW_REQUIRED" }
    );
  }

  assert.equal(db.state.members.length, 1);
  assert.equal(db.state.identities.length, 1);
});

test("email change cannot take another member's email", async () => {
  const db = makeDatabase();

  await initializeMemberProfile(db.prisma, verifiedIdentity());

  await initializeMemberProfile(
    db.prisma,
    verifiedIdentity({
      providerMemberId: "second-member",
      email: "second@example.com",
    })
  );

  await assert.rejects(
    initializeMemberProfile(
      db.prisma,
      verifiedIdentity({
        email: "second@example.com",
        issuedAt: NOW_SECONDS + 10,
      })
    ),
    { status: 409, code: "IDENTITY_REVIEW_REQUIRED" }
  );

  assert.equal(db.state.members.length, 2);
  assert.equal(db.state.members[0].primaryEmail, "member@example.com");
});

test("suspended accounts cannot initialize or retrieve profiles", async () => {
  const db = makeDatabase();

  await initializeMemberProfile(db.prisma, verifiedIdentity());

  db.state.members[0].accountStatus = "SUSPENDED";

  for (const operation of [
    initializeMemberProfile,
    retrieveMemberProfile,
  ]) {
    await assert.rejects(
      operation(db.prisma, verifiedIdentity()),
      { status: 403, code: "PROFILE_ACCESS_DENIED" }
    );
  }
});

test("transaction conflicts trigger bounded retries", async () => {
  const db = makeDatabase();

  db.retryErrors.push("P2034", "P2002");

  const member = await initializeMemberProfile(
    db.prisma,
    verifiedIdentity()
  );

  assert.ok(member.id);
  assert.equal(db.transactionAttempts, 3);
  assert.equal(db.state.members.length, 1);
  assert.equal(db.state.identities.length, 1);
});

test("persistent transaction conflicts stop after three attempts", async () => {
  const db = makeDatabase();

  db.retryErrors.push("P2034", "P2034", "P2034");

  await assert.rejects(
    initializeMemberProfile(db.prisma, verifiedIdentity()),
    { code: "P2034" }
  );

  assert.equal(db.transactionAttempts, 3);
  assert.equal(db.state.members.length, 0);
});

test("authenticated handlers return authorized profile information", async () => {
  const db = makeDatabase();

  const req = { memberProfileIdentity: verifiedIdentity() };

  const initialized = response();

  await createMemberProfileInitializeHandler(db.prisma)(
    req,
    initialized
  );

  assert.equal(initialized.statusCode, 200);
  assert.equal(initialized.body.success, true);

  const retrieved = response();

  await createMemberProfileMeHandler(db.prisma)(
    req,
    retrieved
  );

  assert.equal(retrieved.statusCode, 200);

  assert.equal(
    retrieved.body.profile.id,
    initialized.body.profile.id
  );

  assert.equal(retrieved.headers["cache-control"], "no-store");
});

test("handler rejects requests without authenticated identity", async () => {
  const db = makeDatabase();
  const res = response();

  await createMemberProfileInitializeHandler(db.prisma)({}, res);

  assert.equal(res.statusCode, 401);
  assert.equal(db.state.members.length, 0);
});

test("database failures return controlled errors without sensitive details", async () => {
  const logged = [];
  const res = response();

  const prisma = {
    async $transaction() {
      throw new Error("synthetic-sensitive-database-detail");
    },
  };

  const handler = createMemberProfileInitializeHandler(
    prisma,
    (...args) => logged.push(args)
  );

  await handler(
    { memberProfileIdentity: verifiedIdentity() },
    res
  );

  assert.equal(res.statusCode, 503);

  assert.deepEqual(res.body, {
    success: false,
    code: "PROFILE_UNAVAILABLE",
  });

  assert.equal(
    JSON.stringify(logged).includes("synthetic-sensitive"),
    false
  );
});
