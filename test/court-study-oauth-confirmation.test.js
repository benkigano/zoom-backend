import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";
import escapeHtml from "escape-html";

import {
  classifyZoomAccountType,
  createBasicDurationAuthorizationToken,
  createCommunityStudyOAuthRequestContext,
  createCommunityStudyOAuthStateSignature,
  hasConflictingOAuthCallbackRouting,
  matchesCommunityStudyOAuthRequestContext,
  normalizeZoomIdentityEmail,
  resolveBasicDurationContinuationRequest,
  resolveCommunityHostedStudyDuration,
  resolveCommunityHostedZoomDurationDecision,
  resolveCommunityStudyZoomAuthorizationMode,
  verifyBasicDurationAuthorizationToken,
  verifyCommunityStudyOAuthStateSignature,
} from "../courtStudyDuration.js";
import {
  createUtcScheduleWindow,
  formatConfirmedStudySchedule,
  formatCourtStudySetupFailure,
  resolveConfirmedPresentationTimezone,
  runCourtStudySetupStages,
} from "../courtStudyScheduling.js";

const source = readFileSync(new URL("../server.js", import.meta.url), "utf8")
  .replace(/\r\n/g, "\n");
function section(startMarker, endMarker) {
  const start = source.indexOf(startMarker);
  const end = source.indexOf(endMarker, start);
  assert.ok(start >= 0 && end > start, `Could not isolate ${startMarker}`);
  return source.slice(start, end).trim();
}

const rendererSource = section(
  "function renderProfessionalStudyConfirmation(",
  "\n// ========================================================\n// COURT STUDY ZOOM CONNECT — HOST ACCOUNT CONFIRMATION"
);
const callbackSource = section(
  'app.get(\n  [\n    "/court-study/zoom/callback",',
  '\napp.post(\n  "/api/book-study/use-basic-duration",'
);
const continuationSource = section(
  'app.post(\n  "/api/book-study/use-basic-duration",',
  "\n// ============================================================\n// COURT STUDY ZOOM CONNECT — TEST CREATE MEETING"
);

function response() {
  return {
    statusCode: 200,
    headers: {},
    sends: 0,
    status(value) { this.statusCode = value; return this; },
    type(value) { this.contentType = value; return this; },
    set(name, value) { this.headers[name] = value; return this; },
    send(value) {
      assert.equal(this.sends, 0, "response must not be sent twice");
      this.sends++;
      this.body = value;
      return this;
    },
  };
}

function harness({
  studyFocusType = "RULES_OF_PROCEDURE",
  duration = 60,
  accountType = 2,
  failStage = null,
  renderFailure = false,
  meetingDetails = "valid",
  invitationAlreadySent = false,
  connectedEmail = "organizer@example.test",
  oauthFailure = false,
  reauthOnly = false,
} = {}) {
  const secret = "isolated-test-secret";
  const invitationToken = reauthOnly ? "test-invitation" : "coc-study-v1.test-invitation";
  const email = "organizer@example.test";
  const request = {
    id: "request-1",
    organizerEmail: email,
    status: "APPROVED",
    meetingFormat: "COMMUNITY_HOSTED",
    studyFocusType,
    durationMinutes: duration,
    zoomOAuthEnvironment: "PRODUCTION",
    preferredStart: new Date("2026-12-09T11:10:00Z"),
    timezone: "America/Los_Angeles",
    courtStudyMeeting: null,
  };
  const invitation = {
    id: "invitation-1",
    organizerEmail: email,
    oauthEnvironment: "PRODUCTION",
    usedAt: null,
    expiresAt: new Date(Date.now() + 600000),
  };
  const hash = (value) => createHash("sha256").update(value).digest("hex");
  const studyState = {
    requestId: request.id,
    organizerEmail: email,
    oauthEnvironment: "PRODUCTION",
    invitationToken,
    studyRecheck: false,
    studyContext: createCommunityStudyOAuthRequestContext(request, {
      oauthEnvironment: "PRODUCTION", invitationToken, studyRecheck: false,
    }),
  };
  studyState.studyAuthorizationSignature = createCommunityStudyOAuthStateSignature({
    ...studyState, secret,
  });
  const state = reauthOnly
    ? { organizerEmail: email, invitationToken, reauthOnly: true }
    : studyState;
  const query = {
    code: "test-code",
    state: Buffer.from(JSON.stringify(state)).toString("base64url"),
  };
  const calls = { schedule: [], zoom: 0, invitation: 0, fetch: [], errors: [] };
  let savedMeeting = null;
  const prisma = {
    zoomOAuthInvitation: {
      findFirst: async ({ where }) =>
        where.organizerEmail === email && where.tokenHash === hash(invitationToken)
          ? invitation : null,
      updateMany: async ({ where, data }) => {
        if (where.id !== invitation.id || invitation.usedAt) return { count: 0 };
        Object.assign(invitation, data);
        return { count: 1 };
      },
    },
    courtStudyRequest: {
      findUnique: async () => request,
      updateMany: async ({ where, data }) => {
        if (request.status !== where.status || request.courtStudyMeeting) return { count: 0 };
        Object.assign(request, data);
        return { count: 1 };
      },
    },
    churchContactZoomConnection: { upsert: async () => ({}) },
    $transaction: async (fn) => fn(prisma),
  };
  const renderer = runInNewContext(`(${rendererSource})`, {
    escapeHtml: renderFailure
      ? () => { throw new Error("isolated renderer failure"); }
      : escapeHtml,
    resolveConfirmedPresentationTimezone,
    formatConfirmedStudySchedule,
  });
  let callback;
  let continuation;
  const context = {
    app: {
      get: (_routes, handler) => { callback = handler; },
      post: (_route, _middleware, handler) => { continuation = handler; },
    },
    express: { urlencoded: () => (_req, _res, next) => next() },
    withCourtStudyWorkflowGate: (handler) => handler,
    Buffer, URLSearchParams, Date,
    process: { env: {
      ADMIN_SESSION_SECRET: secret,
      ZOOM_CONNECT_CLIENT_ID: "test-client",
      ZOOM_CONNECT_CLIENT_SECRET: "test-secret",
      ZOOM_CONNECT_REDIRECT_URL: "https://example.test/callback",
    } },
    prisma,
    hashZoomOAuthToken: hash,
    hasConflictingOAuthCallbackRouting,
    verifyCommunityStudyOAuthStateSignature,
    matchesCommunityStudyOAuthRequestContext,
    classifyZoomAccountType,
    normalizeZoomIdentityEmail,
    resolveCommunityStudyZoomAuthorizationMode,
    resolveCommunityHostedZoomDurationDecision,
    resolveCommunityHostedStudyDuration,
    resolveBasicDurationContinuationRequest,
    createBasicDurationAuthorizationToken,
    verifyBasicDurationAuthorizationToken,
    createUtcScheduleWindow,
    runCourtStudySetupStages,
    formatCourtStudySetupFailure,
    escapeHtml,
    renderProfessionalStudyConfirmation: renderer,
    encryptZoomToken: (token) => `encrypted-${token}`,
    logCourtStudySchedulingDiagnostic: () => {},
    console: { log: () => {}, error: (...args) => calls.errors.push(args) },
    fetch: async (url) => {
      calls.fetch.push(url);
      if (url === "https://zoom.us/oauth/token") {
        if (oauthFailure) return { ok: false, json: async () => ({}) };
        return { ok: true, json: async () => ({
          access_token: "access", refresh_token: "refresh", expires_in: 3600,
        }) };
      }
      assert.equal(url, "https://api.zoom.us/v2/users/me");
      return { ok: true, json: async () => ({ id: "zoom-user", email: connectedEmail, type: accountType }) };
    },
    getCourtStudyHostZoomAccessToken: async () => "access",
    scheduleCourtStudyInternal: async (args) => {
      calls.schedule.push(args);
      if (failStage === "schedule") return { success: false };
      savedMeeting = {
        id: "meeting-1",
        scheduledStart: args.scheduledStart,
        scheduledEnd: args.scheduledEnd,
        timezone: args.timezone,
        ...(invitationAlreadySent ? { invitationSentAt: new Date() } : {}),
      };
      request.status = "SCHEDULED";
      request.courtStudyMeeting = ["missing", "schedule-only"].includes(meetingDetails)
        ? null : savedMeeting;
      if (["missing", "request-only"].includes(meetingDetails)) {
        return { success: true, meeting: null };
      }
      if (meetingDetails === "invalid") savedMeeting.scheduledEnd = "invalid";
      if (meetingDetails === "invalid-zone") savedMeeting.timezone = "Invalid/Zone";
      if (meetingDetails === "request-timezone") savedMeeting.timezone = null;
      return { success: true, meeting: savedMeeting };
    },
    createCourtStudyZoomInternal: async () => {
      calls.zoom++;
      if (failStage === "zoom") return { statusCode: 400, responseBody: { success: false, noMeetingCreated: true } };
      if (meetingDetails === "getter-error") {
        return { responseBody: {
          success: true,
          get meeting() {
            const error = new Error("isolated meeting selection failure");
            error.code = "STALE_COURT_STUDY_ZOOM_CALLBACK";
            throw error;
          },
        } };
      }
      const zoomMeeting = meetingDetails === "zoom-preferred"
        ? { ...savedMeeting, scheduledEnd: "2026-12-09T12:40:00Z" }
        : ["missing", "schedule-only", "request-only"].includes(meetingDetails)
          ? null : savedMeeting;
      return { responseBody: { success: true, meeting: zoomMeeting } };
    },
    sendCourtStudyInvitationInternal: async () => {
      calls.invitation++;
      if (failStage === "invitation") return { success: false, responseBody: { success: false } };
      return { success: true, responseBody: { success: true } };
    },
  };
  runInNewContext(callbackSource, context);
  runInNewContext(continuationSource, context);
  return {
    calls, request,
    async callback() {
      const res = response();
      await callback({ query }, res);
      return res;
    },
    async continuation(token) {
      const res = response();
      await continuation({ body: { requestId: request.id, token } }, res);
      return res;
    },
  };
}

test("direct OAuth renders the confirmed paid Court and Book Study schedules", async () => {
  for (const [studyFocusType, label] of [
    ["RULES_OF_PROCEDURE", "Court Study"],
    ["BOOK_STUDY", "Book Study"],
  ]) {
    const h = harness({ studyFocusType });
    const res = await h.callback();
    assert.equal(res.statusCode, 200);
    assert.match(res.body, new RegExp(`${label} Setup Complete`));
    assert.match(res.body, /Wednesday, December 9, 2026/);
    assert.match(res.body, /3:10 AM to 4:10 AM PST/);
    assert.match(res.body, /Duration:<\/strong> 60 minutes/);
    assert.match(res.body, /Timezone:<\/strong> America\/Los_Angeles/);
    assert.match(res.body, /organizer@example\.test/);
    assert.match(res.body, /Invite participants from the Session Ready email/);
    assert.match(res.body, /Do not distribute a direct Zoom link/);
    assert.equal(h.calls.schedule.length, 1);
    assert.equal(h.calls.zoom, 1);
    assert.equal(h.calls.invitation, 1);
  }
});

test("Basic Book Studies at 30 and 40 minutes complete through direct OAuth", async () => {
  for (const duration of [30, 40]) {
    const h = harness({ studyFocusType: "BOOK_STUDY", duration, accountType: 1 });
    const res = await h.callback();
    assert.equal(res.statusCode, 200);
    assert.match(res.body, /Book Study Setup Complete/);
    assert.match(res.body, new RegExp(`Duration:</strong> ${duration} minutes`));
    assert.equal(h.calls.zoom, 1);
    assert.equal(h.calls.invitation, 1);
  }
});

test("Basic over-40 studies retain the interstitial and signed continuation", async () => {
  for (const studyFocusType of ["RULES_OF_PROCEDURE", "BOOK_STUDY"]) {
    const h = harness({ studyFocusType, accountType: 1 });
    const interstitial = await h.callback();
    assert.equal(interstitial.statusCode, 200);
    assert.match(interstitial.body, /Continue with 40 Minutes/);
    assert.equal(interstitial.headers["Cache-Control"], "no-store");
    assert.equal(h.calls.zoom, 0);
    const match = interstitial.body.match(/name="token"\s+value="([^"]+)"/);
    assert.ok(match);
    const completed = await h.continuation(match[1]);
    assert.equal(completed.statusCode, 200);
    assert.match(completed.body, /Setup Complete/);
    assert.match(completed.body, /3:10 AM to 3:50 AM PST/);
    assert.match(completed.body, /Duration:<\/strong> 40 minutes/);
    assert.equal(h.calls.schedule[0].durationOverride, 40);
    assert.equal(h.calls.zoom, 1);
    assert.equal(h.calls.invitation, 1);
    const replay = await h.continuation(match[1]);
    assert.equal(replay.statusCode, 409);
    assert.equal(h.calls.zoom, 1);
    assert.equal(h.calls.invitation, 1);
  }
});

test("direct OAuth rejects genuine scheduling, Zoom and invitation failures", async () => {
  for (const [failStage, status, zoomCalls, invitationCalls] of [
    ["schedule", 409, 0, 0],
    ["zoom", 502, 1, 0],
    ["invitation", 502, 1, 1],
  ]) {
    const h = harness({ failStage });
    const res = await h.callback();
    assert.equal(res.statusCode, status);
    assert.doesNotMatch(res.body, /Setup Complete/);
    assert.equal(h.calls.zoom, zoomCalls);
    assert.equal(h.calls.invitation, invitationCalls);
  }
});

test("OAuth and organizer identity failures do not schedule or claim success", async () => {
  for (const [options, status] of [
    [{ oauthFailure: true }, 500],
    [{ connectedEmail: "other@example.test" }, 409],
  ]) {
    const h = harness(options);
    const res = await h.callback();
    assert.equal(res.statusCode, status);
    assert.doesNotMatch(res.body, /Setup Complete/);
    assert.equal(h.calls.schedule.length, 0);
    assert.equal(h.calls.zoom, 0);
    assert.equal(h.calls.invitation, 0);
    assert.equal(h.request.status, "APPROVED");
  }
});

test("post-setup failures require reconciliation without authorization retry", async () => {
  for (const options of [{ renderFailure: true }, { meetingDetails: "getter-error" }]) {
    const h = harness(options);
    const res = await h.callback();
    assert.equal(res.statusCode, 500);
    assert.match(res.body, /setup was completed/i);
    assert.match(res.body, /Do not restart authorization or create another meeting/);
    assert.match(res.body, /contact Court staff/);
    assert.equal(h.calls.zoom, 1);
    assert.equal(h.calls.invitation, 1);
    assert.equal(h.calls.errors.length, 1);
  }
});

test("direct OAuth preserves professional missing and invalid schedule fallbacks", async () => {
  for (const [meetingDetails, expected] of [
    ["missing", /saved meeting details are unavailable/],
    ["invalid", /Confirmed local schedule unavailable/],
    ["invalid-zone", /Confirmed local schedule unavailable/],
  ]) {
    const h = harness({ meetingDetails });
    const res = await h.callback();
    assert.equal(res.statusCode, 200);
    assert.match(res.body, expected);
    assert.match(res.body, /no additional scheduling attempt|do not create another meeting/i);
    assert.equal(h.calls.zoom, 1);
    assert.equal(h.calls.invitation, 1);
  }
});

test("direct OAuth uses the request timezone when the saved meeting has none", async () => {
  const h = harness({ meetingDetails: "request-timezone" });
  const res = await h.callback();
  assert.equal(res.statusCode, 200);
  assert.match(res.body, /3:10 AM to 4:10 AM PST/);
  assert.match(res.body, /Timezone:<\/strong> America\/Los_Angeles/);
});

test("direct OAuth selects Zoom, scheduled, then request meeting details", async () => {
  for (const [meetingDetails, duration] of [
    ["zoom-preferred", 90],
    ["schedule-only", 60],
    ["request-only", 60],
  ]) {
    const h = harness({ meetingDetails });
    const res = await h.callback();
    assert.equal(res.statusCode, 200);
    assert.match(res.body, new RegExp(`Duration:</strong> ${duration} minutes`));
  }
});

test("reauthorization without a study remains a connection-only confirmation", async () => {
  const h = harness({ reauthOnly: true });
  const res = await h.callback();
  assert.equal(res.statusCode, 200);
  assert.match(res.body, /Zoom Account Connected/);
  assert.match(res.body, /does not confirm meeting scheduling or invitation delivery/);
  assert.doesNotMatch(res.body, /Setup Complete/);
  assert.equal(h.calls.schedule.length, 0);
  assert.equal(h.calls.zoom, 0);
  assert.equal(h.calls.invitation, 0);
});

test("direct callback replay and already-sent invitations do not duplicate setup", async () => {
  const h = harness({ invitationAlreadySent: true });
  const first = await h.callback();
  assert.equal(first.statusCode, 200);
  assert.match(first.body, /Setup Complete/);
  assert.equal(h.calls.zoom, 1);
  assert.equal(h.calls.invitation, 0);
  const replay = await h.callback();
  assert.equal(replay.statusCode, 400);
  assert.match(replay.body, /already been used/);
  assert.equal(h.calls.zoom, 1);
  assert.equal(h.calls.invitation, 0);
});
