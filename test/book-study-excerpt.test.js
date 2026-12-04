import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { runInNewContext } from "node:vm";

const require = createRequire(import.meta.url);
const { convert } = require("html-to-text");
const express = require("express");
const cors = require("cors");
const source = readFileSync(new URL("../server.js", import.meta.url), "utf8")
  .replace(/\r\n/g, "\n");

const excerptStart = source.indexOf("function getBookStudyExcerptContent(");
const excerptEnd = source.indexOf(
  "// =====================================================\n// Public: get Court Study participant invitation by token",
  excerptStart
);
const middlewareStart = source.indexOf("function isStructuredBookExcerptPath(");
const middlewareEnd = source.indexOf(
  'app.use((req, res, next) => {\n  if (req.path.replace',
  middlewareStart
);
const loggerStart = source.indexOf(
  'app.use((req, res, next) => {\n  console.log(\n    "➡️"'
);
const loggerEnd = source.indexOf('\n\napp.get(\n  "/api/zoom-reviewer/check"', loggerStart);
const corsStart = source.indexOf("const allowedCorsOrigins = [");
const corsEnd = source.indexOf("\n\napp.use(apiRateLimiter);", corsStart);
assert.ok(excerptStart >= 0 && excerptEnd > excerptStart);
assert.ok(middlewareStart >= 0 && middlewareEnd > middlewareStart);
assert.ok(loggerStart >= 0 && loggerEnd > loggerStart);
assert.ok(corsStart >= 0 && corsEnd > corsStart);

const organizerToken = "legacy-organizer-token";
const participantToken = "a".repeat(64);
const otherParticipantToken = "b".repeat(64);
const excerptHtml = "<p>Café — “welcome”.</p><p>Second <strong>paragraph</strong> &amp; more!</p>";
const excerptText = "Café — “welcome”.\n\nSecond paragraph & more!";

function escapeHtml(value) {
  return String(value).replace(/[&<>"']/g, (character) => ({
    "&": "&amp;",
    "<": "&lt;",
    ">": "&gt;",
    '"': "&quot;",
    "'": "&#39;",
  })[character]);
}

function setup({
  status = "INVITED",
  requestStatus = "SCHEDULED",
  studyFocusType = "BOOK_STUDY",
  excerpt = excerptHtml,
  association = true,
  collision = false,
  failLookup = false,
  organizer = organizerToken,
  expressApp = null,
} = {}) {
  const request = {
    studyFocusType,
    status: requestStatus,
    bookPartNumber: 2,
    bookPartTitle: "Example Part",
    bookChapterNumber: 3,
    bookExcerptHtml: excerpt,
    privateRequestData: "do-not-disclose",
  };
  const meeting = {
    id: "meeting",
    publicInvitationToken: organizer,
    courtStudyRequest: request,
    zoomJoinUrl: "private-meeting-link",
  };
  const participant = {
    id: "participant",
    invitationToken: participantToken,
    status,
    courtStudyMeeting: association ? meeting : null,
    email: "private@example.test",
  };
  const before = JSON.stringify({ request, meeting, participant });
  const logs = [];
  const lookups = [];
  const routes = new Map();
  const middleware = [];
  const app = expressApp || {
    get: (path, handler) => routes.set(path, handler),
    use: (handler) => {
      if (handler.length !== 4) middleware.push(handler);
    },
  };
  const prisma = {
    courtStudyMeeting: {
      findUnique: async (query) => {
        lookups.push(query);
        if (failLookup) throw new Error("private database detail " + organizerToken);
        const token = query.where.publicInvitationToken;
        if (token === organizer || (collision && token === participantToken)) {
          return meeting;
        }
        return null;
      },
    },
    courtStudyParticipant: {
      findUnique: async (query) => {
        lookups.push(query);
        if (failLookup) throw new Error("private database detail " + participantToken);
        const token = query.where.invitationToken;
        if (token === participantToken || (collision && token === organizer)) {
          return participant;
        }
        return null;
      },
    },
  };
  const testConsole = {
    log: (...args) => logs.push(args),
    error: (...args) => logs.push(args),
  };
  const context = {
    app,
    prisma,
    convert,
    escapeHtml,
    URIError,
    URL,
    cors,
    console: testConsole,
  };
  runInNewContext(source.slice(middlewareStart, middlewareEnd), context);
  if (expressApp) {
    runInNewContext(source.slice(corsStart, corsEnd), context);
  }
  runInNewContext(source.slice(loggerStart, loggerEnd), context);
  if (expressApp) {
    expressApp.get("/unrelated/:token", (_req, res) => res.send("ok"));
  }
  runInNewContext(source.slice(excerptStart, excerptEnd), context);

  async function invoke(path, token, { rawPath, originalUrl } = {}) {
    const response = {
      statusCode: 200,
      headers: {},
      body: undefined,
      contentType: undefined,
      set(name, value) {
        this.headers[name.toLowerCase()] = value;
        return this;
      },
      status(code) {
        this.statusCode = code;
        return this;
      },
      type(value) {
        this.contentType = value;
        return this;
      },
      json(value) {
        this.body = JSON.parse(JSON.stringify(value));
        return this;
      },
      send(value) {
        this.body = value;
        return this;
      },
    };
    const request = {
      method: "GET",
      path: rawPath || path.replace(/:(?:participantToken|token)/, token),
      originalUrl: originalUrl || `/request/${token}`,
      params: path.includes(":participantToken")
        ? { participantToken: token }
        : { token },
    };
    for (const handler of middleware) handler(request, response, () => {});
    await routes.get(path)(request, response);
    return response;
  }

  return {
    invoke,
    logs,
    lookups,
    unchanged: () => assert.equal(JSON.stringify({ request, meeting, participant }), before),
  };
}

const organizerApi = "/api/book-study/excerpt/:token";
const participantApi = "/api/book-study/participant-excerpt/:participantToken";
const organizerHtml = "/book-study/excerpt/:token";
const participantHtml = "/book-study/participant-excerpt/:participantToken";

function assertProtected(response, status) {
  assert.equal(response.statusCode, status);
  assert.equal(response.headers["cache-control"], "no-store");
  assert.equal(response.headers["referrer-policy"], "no-referrer");
}

test("authorized organizer and participants receive only the saved plain-text excerpt", async () => {
  for (const [path, token, status] of [
    [organizerApi, organizerToken, "INVITED"],
    [participantApi, participantToken, "INVITED"],
    [participantApi, participantToken, "REGISTERED"],
  ]) {
    const fixture = setup({ status });
    const response = await fixture.invoke(path, token);
    assertProtected(response, 200);
    assert.deepEqual(response.body, {
      materialTitle: "Emet the Amicus — Part 2 — Example Part — Chapter 3",
      excerptText,
    });
    assert.doesNotMatch(JSON.stringify(response.body), /private|<strong>|token/i);
    fixture.unchanged();
  }
});

test("plain text preserves long paragraphs and literal markup characters without wrapping", async () => {
  const longText = "Long line ".repeat(20).trim();
  const fixture = setup({
    excerpt: `<p>${longText}</p><p>&lt;example&gt; &amp; text</p>`,
  });
  const response = await fixture.invoke(organizerApi, organizerToken);
  assertProtected(response, 200);
  assert.equal(response.body.excerptText, `${longText}\n\n<example> & text`);
  fixture.unchanged();
});

test("organizer endpoint rejects invalid, participant and colliding tokens", async () => {
  for (const [token, options] of [
    ["", {}],
    ["unknown-organizer", {}],
    [participantToken, {}],
    [organizerToken, { collision: true }],
  ]) {
    const fixture = setup(options);
    const response = await fixture.invoke(organizerApi, token);
    assertProtected(response, 404);
    assert.deepEqual(response.body, { error: "Book Study excerpt not found." });
    fixture.unchanged();
  }
});

test("participant endpoint rejects malformed, unknown, organizer and colliding tokens", async () => {
  for (const [token, options] of [
    ["", {}],
    ["not-a-hex-token", {}],
    [otherParticipantToken, {}],
    [organizerToken, {}],
    ["c".repeat(64), { organizer: "c".repeat(64) }],
    [participantToken, { collision: true }],
  ]) {
    const fixture = setup(options);
    const response = await fixture.invoke(participantApi, token);
    assertProtected(response, 404);
    assert.deepEqual(response.body, { error: "Book Study excerpt not found." });
    fixture.unchanged();
  }
});

test("structured routes reject ineligible requests and missing excerpts", async () => {
  for (const options of [
    { studyFocusType: "RULES_OF_PROCEDURE" },
    { requestStatus: "CANCELLED" },
    { requestStatus: "DECLINED" },
    { excerpt: "" },
  ]) {
    for (const [path, token] of [
      [organizerApi, organizerToken],
      [participantApi, participantToken],
    ]) {
      const fixture = setup(options);
      const response = await fixture.invoke(path, token);
      assertProtected(response, 404);
      assert.deepEqual(response.body, { error: "Book Study excerpt not found." });
      fixture.unchanged();
    }
  }
});

test("participant endpoint rejects ineligible status and missing associations", async () => {
  for (const options of [
    { status: "CANCELLED" },
    { status: "PENDING" },
    { status: "" },
    { association: false },
  ]) {
    const fixture = setup(options);
    const response = await fixture.invoke(participantApi, participantToken);
    assertProtected(response, 404);
    fixture.unchanged();
  }
});

test("unexpected errors do not disclose tokens or database details", async () => {
  for (const [path, token] of [
    [organizerApi, organizerToken],
    [participantApi, participantToken],
  ]) {
    const fixture = setup({ failLookup: true });
    const response = await fixture.invoke(path, token, {
      originalUrl: path.replace(/:(?:participantToken|token)/, token) + "?secret=hidden",
    });
    assertProtected(response, 500);
    assert.deepEqual(response.body, { error: "Unable to load Book Study excerpt." });
    assert.doesNotMatch(JSON.stringify(fixture.logs), /private database|secret=hidden|legacy-organizer|a{64}/);
    fixture.unchanged();
  }
});

test("token-bearing excerpt paths are redacted without changing other request logging", async () => {
  const fixture = setup();
  await fixture.invoke(organizerApi, organizerToken, {
    rawPath: `/API/BOOK-STUDY/EXCERPT/${organizerToken}`,
    originalUrl: `/API/BOOK-STUDY/EXCERPT/${organizerToken}?token=secret`,
  });
  assert.match(JSON.stringify(fixture.logs), /book-study\/\\?\[excerpt\\?\]/);
  assert.doesNotMatch(JSON.stringify(fixture.logs), /legacy-organizer|token=secret/);

  const legacy = setup({ status: "REGISTERED" });
  await legacy.invoke(participantHtml, participantToken, {
    originalUrl: "/unrelated-path",
  });
  assert.match(JSON.stringify(legacy.logs), /unrelated-path/);
});

test("historical HTML routes retain their output and registered-only participant access", async () => {
  for (const [path, token] of [
    [organizerHtml, organizerToken],
    [participantHtml, participantToken],
  ]) {
    const fixture = setup({ status: "REGISTERED" });
    const response = await fixture.invoke(path, token);
    assert.equal(response.statusCode, 200);
    assert.equal(response.contentType, "html");
    assert.match(response.body, /Emet the Amicus — Part 2 — Example Part — Chapter 3/);
    assert.ok(response.body.includes("Café — “welcome”.\n\nSecond paragraph &amp; more!"));
    assert.match(response.body, /white-space:pre-wrap/);
    assert.match(response.body, /window\.close\(\)/);
    fixture.unchanged();
  }

  const invited = setup();
  const response = await invited.invoke(participantHtml, participantToken);
  assert.equal(response.statusCode, 403);
  assert.equal(response.body, "Participant registration is required.");
  assert.equal(response.headers["cache-control"], "no-store");
  invited.unchanged();
});

for (const mode of ["default", "production"]) {
  test(`HTTP routing sanitizes malformed excerpt tokens in ${mode} mode`, async () => {
    const previousEnv = process.env.NODE_ENV;
    let app;
    try {
      if (mode === "default") {
        delete process.env.NODE_ENV;
      } else {
        process.env.NODE_ENV = mode;
      }
      app = express();
    } finally {
      if (previousEnv === undefined) {
        delete process.env.NODE_ENV;
      } else {
        process.env.NODE_ENV = previousEnv;
      }
    }
    assert.equal(app.get("env"), mode === "default" ? "development" : mode);

    const fixture = setup({ expressApp: app });
    const frameworkLogs = [];
    const previousConsoleError = console.error;
    let server;
    try {
      console.error = (...args) => frameworkLogs.push(args.map(String).join(" "));
      await new Promise((resolve, reject) => {
        server = app.listen(0, "127.0.0.1", resolve);
        server.once("error", reject);
      });
      const base = `http://127.0.0.1:${server.address().port}`;

      for (const [prefix, token, origin] of [
        ["/api/book-study/excerpt", organizerToken, "https://courtofcompassion.com"],
        ["/api/book-study/participant-excerpt", participantToken, "https://sample.wix-vibe.com"],
      ]) {
        const malformedToken = `${token}%ZZ`;
        const beforeLookups = fixture.lookups.length;
        const response = await fetch(`${base}${prefix}/${malformedToken}?private=query`, {
          headers: { Origin: origin },
        });
        const text = await response.text();
        await new Promise((resolve) => setImmediate(resolve));
        assert.equal(response.status, 400);
        assert.match(response.headers.get("content-type"), /^application\/json\b/);
        assert.equal(response.headers.get("cache-control"), "no-store");
        assert.equal(response.headers.get("referrer-policy"), "no-referrer");
        assert.equal(response.headers.get("access-control-allow-origin"), origin);
        assert.deepEqual(JSON.parse(text), { error: "Invalid Book Study excerpt token." });
        assert.ok(!text.includes(token));
        assert.doesNotMatch(text, /URIError|stack|decodeURIComponent/);
        assert.ok(!JSON.stringify([...fixture.logs, ...frameworkLogs]).includes(token));
        assert.doesNotMatch(JSON.stringify([...fixture.logs, ...frameworkLogs]), /private=query|%ZZ/);
        assert.doesNotMatch(JSON.stringify(fixture.logs), /URIError|decodeURIComponent/);
        assert.equal(frameworkLogs.length, 0);
        assert.equal(fixture.lookups.length, beforeLookups);
        fixture.unchanged();

        const valid = await fetch(`${base}${prefix}/${token}`, {
          headers: { Origin: origin },
        });
        assert.equal(valid.status, 200);
        assert.equal(valid.headers.get("cache-control"), "no-store");
        assert.equal(valid.headers.get("referrer-policy"), "no-referrer");
        assert.equal(valid.headers.get("access-control-allow-origin"), origin);
        assert.deepEqual(await valid.json(), {
          materialTitle: "Emet the Amicus — Part 2 — Example Part — Chapter 3",
          excerptText,
        });
        assert.ok(!JSON.stringify([...fixture.logs, ...frameworkLogs]).includes(token));
        fixture.unchanged();
      }

      const unrelatedToken = "synthetic-unrelated-%ZZ";
      const unrelated = await fetch(`${base}/unrelated/${unrelatedToken}`);
      await unrelated.text();
      await new Promise((resolve) => setImmediate(resolve));
      assert.equal(unrelated.status, 400);
      assert.match(unrelated.headers.get("content-type"), /^text\/html\b/);
      assert.ok(frameworkLogs.some((message) => message.includes(unrelatedToken)));
      assert.ok(JSON.stringify(fixture.logs).includes(unrelatedToken));
      fixture.unchanged();
    } finally {
      try {
        if (server) {
          await new Promise((resolve, reject) =>
            server.close((error) => error ? reject(error) : resolve())
          );
        }
      } finally {
        console.error = previousConsoleError;
      }
    }
  });
}
