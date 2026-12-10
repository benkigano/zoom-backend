import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";

import {
  classifyZoomAccountType,
  normalizeZoomIdentityEmail,
  resolveCommunityHostedStudyDuration,
  resolveCommunityHostedZoomDurationDecision,
} from "../courtStudyDuration.js";
import {
  buildNativeOrganizerStartUrl,
  createCommunityStudyZoomSchedule,
  createCourtStudySchedulingDiagnostic,
  createUtcScheduleWindow,
  formatConfirmedStudySchedule,
  formatCourtStudySetupFailure,
  getScheduledDurationMinutes,
  resolveCourtStudyScheduleDuration,
  resolveCourtStudyInvitationToken,
  resolveZoomCreationDisposition,
  runCourtStudySetupStages,
  runZoomCreationWithClaim,
  resolveConfirmedPresentationTimezone,
  verifyZoomCreatedSchedule,
} from "../courtStudyScheduling.js";

test("native organizer start URL builder accepts verified Zoom meeting URLs", () => {
  for (const [joinUrl, expected] of [
    [
      "https://zoom.us/j/987654321?pwd=private-value#source-fragment",
      "https://zoom.us/s/987654321",
    ],
    [
      "https://us02web.zoom.us/j/987654321?pwd=private-value#source-fragment",
      "https://us02web.zoom.us/s/987654321",
    ],
    [
      "https://courtofcompassion-org.zoom.us/j/987654321?pwd=private-value#source-fragment",
      "https://courtofcompassion-org.zoom.us/s/987654321",
    ],
  ]) {
    assert.equal(
      buildNativeOrganizerStartUrl("987654321", joinUrl),
      expected
    );
  }
});

test("native organizer start URL builder rejects unverified meeting data", () => {
  for (const [meetingId, joinUrl, label] of [
    ["98765x321", "https://zoom.us/j/98765x321", "malformed meeting ID"],
    ["987654321", "https://zoom.us/j/987654322", "mismatched meeting ID"],
    ["987654321", "not a URL", "malformed URL"],
    ["987654321", "http://zoom.us/j/987654321", "HTTP URL"],
    ["987654321", "https://example.test/j/987654321", "untrusted hostname"],
    [
      "987654321",
      "https://zoom.us.attacker.test/j/987654321",
      "deceptive hostname suffix",
    ],
    [
      "987654321",
      "https://bad_label.zoom.us/j/987654321",
      "invalid Zoom subdomain label",
    ],
    [
      "987654321",
      "https://organizer:private-secret@zoom.us/j/987654321",
      "embedded URL credentials",
    ],
    [
      "987654321",
      "https://zoom.us:8443/j/987654321",
      "non-default port",
    ],
    [
      "987654321",
      "https://zoom.us/s/987654321",
      "unrecognized meeting path",
    ],
  ]) {
    assert.equal(
      buildNativeOrganizerStartUrl(meetingId, joinUrl),
      "",
      label
    );
  }
});

const source = readFileSync(new URL("../server.js", import.meta.url), "utf8")
  .replace(/\r\n/g, "\n");
const start = source.indexOf("async function createCourtStudyZoomInternal(");
const end = source.indexOf(
  "\n\n// ==========================================================\n// Admin route: manually create the Zoom meeting",
  start
);
assert.ok(start >= 0 && end > start, "Could not isolate the shared creation function");
const creationSource = source.slice(start, end).trim();
const loggerStart = source.indexOf("function logCourtStudySchedulingDiagnostic(");
const loggerEnd = source.indexOf("\n\napp.disable(", loggerStart);
assert.ok(loggerStart >= 0 && loggerEnd > loggerStart, "Could not isolate the diagnostic logger");
const loggerSource = source.slice(loggerStart, loggerEnd).trim();
const registrationStart = source.indexOf(
  'app.post(\n  "/api/court-study/participant-registration/:token",'
);
const registrationEnd = source.indexOf(
  "\n\n// =====================================================\n// Public: load Court Study post-session reflection",
  registrationStart
);
assert.ok(
  registrationStart >= 0 && registrationEnd > registrationStart,
  "Could not isolate the participant registration endpoint"
);
const registrationSource = source.slice(registrationStart, registrationEnd).trim();

function createTestLogger(failure, diagnostics, warnings) {
  const testConsole = {
    error: (...args) => {
      if (args[0] === "Community study scheduling diagnostic") {
        if (failure === "sync" || failure === "warning" || failure === "warningAsync") {
          throw new Error("private diagnostic failure");
        }
        if (failure === "async") return Promise.reject(new Error("private diagnostic failure"));
        diagnostics.push(args[1]);
        return;
      }
      diagnostics.push(args);
    },
  };
  const log = runInNewContext(`(${loggerSource})`, {
    console: testConsole,
    createCourtStudySchedulingDiagnostic: failure === "formatter"
      ? () => { throw new Error("private diagnostic formatter failure"); }
      : createCourtStudySchedulingDiagnostic,
    process: {
      emitWarning: (message) => {
        if (failure === "warning") throw new Error("private warning failure");
        if (failure === "warningAsync") {
          return Promise.reject(new Error("private warning failure"));
        }
        warnings.push(message);
      },
    },
  });
  return { log, console: testConsole };
}

function harness({
  studyFocusType = "BOOK_STUDY",
  accountType = 1,
  duration = 40,
  returned = { start_time: "2026-12-05T03:00:00Z", duration: 40 },
  transportFailure = false,
  invalidJson = false,
  persistenceFailure = false,
  httpStatus = 201,
  diagnosticFailure = null,
  meetingFormat = "COMMUNITY_HOSTED",
  s2sAccessToken = null,
} = {}) {
  const meeting = {
    id: "local-meeting",
    courtStudyRequestId: "test-request",
    status: "SCHEDULED",
    scheduledStart: new Date("2026-12-05T03:00:00Z"),
    scheduledEnd: new Date(Date.parse("2026-12-05T03:00:00Z") + duration * 60000),
    timezone: "America/Los_Angeles",
    zoomMeetingId: null,
    zoomJoinUrl: null,
    zoomRegistrationUrl: null,
    title: "Test study",
  };
  const request = {
    id: "test-request",
    status: "SCHEDULED",
    meetingFormat,
    studyFocusType,
    durationMinutes: duration,
    organizerEmail: "private@example.test",
    courtStudyMeeting: meeting,
  };
  const diagnostics = [];
  const warnings = [];
  const payloads = [];
  let invitationCalls = 0;
  const logger = createTestLogger(diagnosticFailure, diagnostics, warnings);
  const prisma = {
    courtStudyRequest: {
      findUnique: async () => request,
    },
    courtStudyMeeting: {
      findUnique: async () => meeting,
      updateMany: async ({ where, data }) => {
        if (where.status !== meeting.status || meeting.zoomMeetingId !== null) {
          return { count: 0 };
        }
        if (data.zoomMeetingId && persistenceFailure) {
          throw new Error("private database exception");
        }
        Object.assign(meeting, data);
        return { count: 1 };
      },
    },
  };
  const createZoom = runInNewContext(`(${creationSource})`, {
    Date,
    Intl,
    prisma,
    getScheduledDurationMinutes,
    resolveCommunityHostedStudyDuration,
    resolveZoomCreationDisposition,
    createCommunityStudyZoomSchedule,
    runZoomCreationWithClaim,
    verifyZoomCreatedSchedule,
    normalizeZoomIdentityEmail,
    classifyZoomAccountType,
    getCourtStudyHostZoomAccessToken: async () => "private-access-token",
    getS2SAccessToken: async () =>
      s2sAccessToken || assert.fail("Unexpected S2S request"),
    logCourtStudySchedulingDiagnostic: logger.log,
    console: logger.console,
    fetch: async (url, options) => {
      if (url.endsWith("/users/me")) {
        return {
          ok: true,
          json: async () => ({
            id: "host",
            email: "private@example.test",
            type: accountType,
          }),
        };
      }
      assert.equal(url, "https://api.zoom.us/v2/users/me/meetings");
      payloads.push(JSON.parse(options.body));
      if (transportFailure) throw new Error("private transport exception");
      return {
        ok: httpStatus >= 200 && httpStatus < 300,
        status: httpStatus,
        json: async () => {
          if (invalidJson) throw new Error("private response");
          return { id: "zoom-123", join_url: "https://zoom.us/private-link", ...returned };
        },
      };
    },
  });

  return {
    meeting,
    diagnostics,
    warnings,
    payloads,
    createZoom: () => createZoom({ requestId: request.id }),
    setup: () => runCourtStudySetupStages({
      schedule: async () => ({ success: true, meeting }),
      createZoom: () => createZoom({ requestId: request.id }),
      sendInvitation: async () => {
        invitationCalls += 1;
        return { success: true, responseBody: { success: true } };
      },
    }),
    get invitationCalls() { return invitationCalls; },
  };
}

async function submitParticipantRegistration({
  invitationToken = "participant-token",
  participant = {},
  body = { firstName: "Ada", lastName: "Lovelace" },
}) {
  const record = {
    id: "participant-id",
    email: "participant@example.test",
    firstName: null,
    lastName: null,
    status: "INVITED",
    registeredAt: null,
    preSurveyScore: null,
    preSurveyStatement: null,
    preSurveySubmittedAt: null,
    courtStudyMeeting: {
      zoomRegistrationUrl: null,
      publicInvitationToken: "organizer-token",
    },
    ...participant,
  };
  let handler;
  const prisma = {
    courtStudyParticipant: {
      findUnique: async ({ where }) =>
        where.invitationToken === invitationToken ? record : null,
      update: async ({ where, data }) => {
        assert.equal(where.id, record.id);
        Object.assign(record, data);
        return record;
      },
    },
  };
  runInNewContext(registrationSource, {
    app: {
      post: (_route, routeHandler) => {
        handler = routeHandler;
      },
    },
    prisma,
    console,
  });
  const response = {
    statusCode: 200,
    status(code) {
      this.statusCode = code;
      return this;
    },
    json(value) {
      this.body = value;
      return this;
    },
  };
  await handler(
    { params: { token: invitationToken }, body },
    response
  );
  return { response, record };
}

test("shared creation preserves timezone and duration while selecting approval by verified account type", async () => {
  for (const [studyFocusType, accountType, duration] of [
    ["BOOK_STUDY", 1, 40],
    ["BOOK_STUDY", 2, 60],
    ["RULES_OF_PROCEDURE", 1, 40],
    ["RULES_OF_PROCEDURE", 2, 60],
    ["INTERVIEW_RECORDING", 1, 40],
    ["INTERVIEW_RECORDING", 2, 60],
  ]) {
    const request = {
      meetingFormat: "COMMUNITY_HOSTED",
      studyFocusType,
      durationMinutes: 60,
    };
    const decision = resolveCommunityHostedZoomDurationDecision(
      request, classifyZoomAccountType(accountType)
    );
    const scheduledDuration = decision.requiresBasicDurationChoice
      ? resolveCourtStudyScheduleDuration(request, 40)
      : decision.scheduledDurationMinutes;
    assert.equal(scheduledDuration, duration);
    const window = createUtcScheduleWindow("2026-12-05T03:00:00Z", scheduledDuration);
    const h = harness({
      studyFocusType, accountType, duration,
      returned: { start_time: "2026-12-05T03:00:00Z", duration },
    });
    const result = await h.setup();
    assert.equal(result.success, true);
    assert.equal(h.payloads.length, 1);
    assert.equal(h.payloads[0].start_time, "2026-12-04T19:00:00");
    assert.equal(h.payloads[0].timezone, "America/Los_Angeles");
    assert.equal(h.payloads[0].duration, duration);
    assert.equal(
      h.payloads[0].settings.approval_type,
      accountType === 2 ? 2 : 0
    );
    assert.equal(h.meeting.scheduledStart.toISOString(), window.scheduledStart);
    assert.equal(h.meeting.scheduledEnd.toISOString(), window.scheduledEnd);
    assert.equal(h.meeting.timezone, "America/Los_Angeles");
    assert.equal(h.invitationCalls, 1);
  }
});

test("unknown community Zoom account types are rejected before meeting creation", async () => {
  const h = harness({ accountType: 3 });
  const result = await h.createZoom();
  assert.equal(result.statusCode, 409);
  assert.match(result.responseBody.error, /account type is unknown/i);
  assert.equal(result.responseBody.noMeetingCreated, true);
  assert.equal(h.meeting.status, "SCHEDULED");
  assert.equal(h.payloads.length, 0);
});

test("non-community meeting formats retain the existing approval configuration", async () => {
  const h = harness({
    meetingFormat: "COURT_HOSTED",
    s2sAccessToken: "private-s2s-access-token",
  });
  const result = await h.createZoom();
  assert.equal(result.statusCode, 201);
  assert.equal(h.payloads.length, 1);
  assert.equal(h.payloads[0].settings.approval_type, 0);
});

test("existing Zoom meetings are reused without applying new creation settings", async () => {
  const h = harness({ accountType: 2 });
  h.meeting.zoomMeetingId = "existing-zoom-meeting";
  h.meeting.zoomJoinUrl = "https://zoom.us/j/existing";
  const result = await h.createZoom();
  assert.equal(result.statusCode, 200);
  assert.equal(result.responseBody.idempotent, true);
  assert.equal(h.payloads.length, 0);
});

test("Zoom registration URLs are persisted and participant navigation retains both paths", async () => {
  const registrationUrl = "https://zoom.us/meeting/register/paid";
  const h = harness({
    accountType: 2,
    studyFocusType: "BOOK_STUDY",
    duration: 60,
    returned: {
      start_time: "2026-12-05T03:00:00Z",
      duration: 60,
      registration_url: registrationUrl,
    },
  });
  const result = await h.createZoom();
  assert.equal(result.statusCode, 201);
  assert.equal(h.meeting.zoomRegistrationUrl, registrationUrl);
  assert.equal(result.responseBody.zoom.registrationUrl, registrationUrl);

  for (const [studyFocusType, zoomRegistrationUrl, expectedStep, expectedUrl] of [
    [
      "BOOK_STUDY",
      registrationUrl,
      "ZOOM_REGISTRATION",
      registrationUrl,
    ],
    [
      "RULES_OF_PROCEDURE",
      null,
      "COURT_WAITING_ROOM",
      "https://courtofcompassion.com/court-study/waiting?token=organizer-token",
    ],
  ]) {
    const { response, record } = await submitParticipantRegistration({
      participant: {
        courtStudyMeeting: {
          zoomRegistrationUrl,
          publicInvitationToken: "organizer-token",
          studyFocusType,
        },
        preSurveyScore: 7,
        preSurveyStatement: "Previously saved reflection",
      },
      body: {
        firstName: "Ada",
        lastName: "Lovelace",
        preSurveyScore: "",
        preSurveyStatement: "",
      },
    });
    assert.equal(response.statusCode, 200);
    assert.equal(response.body.nextStep, expectedStep);
    assert.equal(response.body.nextUrl, expectedUrl);
    assert.equal(response.body.participant.status, "REGISTERED");
    assert.equal(record.preSurveyScore, 7);
    assert.equal(record.preSurveyStatement, "Previously saved reflection");
  }
});

test("local payload preserves instants in supported zones and across daylight-saving transitions", () => {
  const cases = [
    ["2026-12-06T03:00:00Z", "America/Los_Angeles", "2026-12-05T19:00:00"],
    ["2026-12-07T03:00:00Z", "America/Los_Angeles", "2026-12-06T19:00:00"],
    ["2026-07-01T02:00:00Z", "America/Los_Angeles", "2026-06-30T19:00:00"],
    ["2026-03-08T09:30:00Z", "America/Los_Angeles", "2026-03-08T01:30:00"],
    ["2026-03-08T10:30:00Z", "America/Los_Angeles", "2026-03-08T03:30:00"],
    ["2026-11-01T07:30:00Z", "America/Los_Angeles", "2026-11-01T00:30:00"],
    ["2026-11-01T10:30:00Z", "America/Los_Angeles", "2026-11-01T02:30:00"],
    ["2026-12-06T03:00:00Z", "America/Denver", "2026-12-05T20:00:00"],
    ["2026-12-06T03:00:00Z", "America/Chicago", "2026-12-05T21:00:00"],
    ["2026-12-06T03:00:00Z", "America/New_York", "2026-12-05T22:00:00"],
    ["2026-12-06T03:00:00Z", "America/Anchorage", "2026-12-05T18:00:00"],
    ["2026-12-06T03:00:00Z", "Pacific/Honolulu", "2026-12-05T17:00:00"],
    ["2026-12-06T03:00:00Z", "Asia/Kathmandu", "2026-12-06T08:45:00"],
    ["2026-12-06T03:00:00Z", "UTC", "2026-12-06T03:00:00"],
  ];
  for (const [instant, timezone, expectedLocal] of cases) {
    const schedule = createCommunityStudyZoomSchedule(new Date(instant), 40, timezone);
    assert.equal(schedule.start_time, expectedLocal);
    assert.equal(schedule.timezone, timezone);
  }
});

test("unsupported outbound precision fails before claim or Zoom dispatch", async () => {
  assert.throws(
    () => createCommunityStudyZoomSchedule(new Date("2026-12-05T03:00:00.001Z"), 40, "UTC"),
    /whole-second/
  );
  assert.throws(() => createCommunityStudyZoomSchedule(null, 40, "UTC"), /whole-second/);
  const h = harness();
  h.meeting.scheduledStart = new Date("2026-12-05T03:00:00.001Z");
  h.meeting.scheduledEnd = new Date("2026-12-05T03:40:00.001Z");
  const result = await h.createZoom();
  assert.equal(result.statusCode, 409);
  assert.equal(h.meeting.status, "SCHEDULED");
  assert.equal(h.payloads.length, 0);
  assert.equal(h.diagnostics[0].classification, "INVALID_OUTBOUND_SCHEDULE");
});

test("ambiguous fall-back times and invalid zones fail before Zoom dispatch", async () => {
  for (const instant of ["2026-11-01T08:30:00Z", "2026-11-01T09:30:00Z"]) {
    const h = harness();
    h.meeting.scheduledStart = new Date(instant);
    h.meeting.scheduledEnd = new Date(Date.parse(instant) + 40 * 60000);
    const result = await h.createZoom();
    assert.equal(result.statusCode, 409);
    assert.match(result.responseBody.error, /ambiguous local time/);
    assert.equal(h.meeting.status, "SCHEDULED");
    assert.equal(h.payloads.length, 0);
  }
  const h = harness();
  h.meeting.timezone = "Invalid/Zone";
  assert.equal((await h.createZoom()).statusCode, 409);
  assert.equal(h.meeting.status, "SCHEDULED");
  assert.equal(h.payloads.length, 0);
});

test("equivalent explicit offsets are verified as the same instant", async () => {
  const h = harness({
    returned: { start_time: "2026-12-04T19:00:00-08:00", duration: 40 },
  });
  assert.equal((await h.setup()).success, true);
  assert.equal(h.meeting.zoomMeetingId, "zoom-123");
});

test("mismatched and unverifiable returned schedules preserve claims and block invitations and retries", async () => {
  const cases = [
    [{ start_time: "2026-12-05T11:00:00Z", duration: 40 }, "ZOOM_START_MISMATCH"],
    [{ duration: 40 }, "ZOOM_START_MISSING"],
    [{ start_time: "2026-12-05T03:00:00", duration: 40 }, "ZOOM_START_INVALID"],
    [{ start_time: "2026-02-30T03:00:00Z", duration: 40 }, "ZOOM_START_INVALID"],
    [{ start_time: "not-a-timestamp", duration: 40 }, "ZOOM_START_INVALID"],
    [{ start_time: "2026-12-05T03:00:00.0001Z", duration: 40 }, "ZOOM_START_INVALID"],
    [{ start_time: "2026-12-05T03:00:00Z" }, "ZOOM_DURATION_MISSING"],
    [{ start_time: "2026-12-05T03:00:00Z", duration: true }, "ZOOM_DURATION_INVALID"],
    [{ start_time: "2026-12-05T03:00:00Z", duration: 60 }, "ZOOM_DURATION_MISMATCH"],
  ];
  for (const [returned, classification] of cases) {
    const h = harness({ returned });
    const result = await h.setup();
    assert.equal(result.failureType, "ZOOM_OUTCOME_UNCERTAIN", classification);
    assert.equal(h.diagnostics[0].classification, classification);
    assert.equal(h.meeting.status, "CREATING");
    assert.equal(h.meeting.zoomMeetingId, null);
    assert.equal(h.invitationCalls, 0);
    assert.equal((await h.createZoom()).responseBody.reconciliationRequired, true);
    assert.equal(h.payloads.length, 1);
  }
});

test("transport, incomplete response, and persistence failures have distinct safe diagnostics", async () => {
  for (const [options, classification] of [
    [{ transportFailure: true }, "ZOOM_TRANSPORT_FAILURE"],
    [{ invalidJson: true }, "ZOOM_RESPONSE_INVALID_JSON"],
    [{ returned: { id: null } }, "ZOOM_RESPONSE_INCOMPLETE"],
    [{ persistenceFailure: true }, "DATABASE_PERSISTENCE_FAILURE"],
  ]) {
    const h = harness(options);
    assert.equal((await h.setup()).failureType, "ZOOM_OUTCOME_UNCERTAIN");
    assert.equal(h.meeting.status, "CREATING");
    assert.equal(h.invitationCalls, 0);
    assert.ok(h.diagnostics.some((entry) => entry.classification === classification));
    assert.doesNotMatch(JSON.stringify(h.diagnostics), /private|zoom-123|example\.test/i);
  }
});

test("Zoom HTTP failures distinguish definitive rejection from uncertain outcomes", async () => {
  for (const [status, classification, state, failureType] of [
    [400, "ZOOM_REQUEST_REJECTED", "FAILED", "ZOOM_NOT_CREATED"],
    [503, "ZOOM_REQUEST_UNCERTAIN", "CREATING", "ZOOM_OUTCOME_UNCERTAIN"],
  ]) {
    const h = harness({ httpStatus: status });
    const result = await h.setup();
    assert.equal(result.failureType, failureType);
    assert.equal(h.meeting.status, state);
    assert.equal(h.invitationCalls, 0);
    assert.equal(h.diagnostics[0].classification, classification);
    assert.equal(h.diagnostics[0].httpStatus, status);
  }
});

test("diagnostic failures preserve creation outcomes and claim dispositions", async () => {
  for (const options of [
    { httpStatus: 400 },
    { httpStatus: 503 },
    { transportFailure: true },
    { returned: { start_time: "2026-12-05T11:00:00Z", duration: 40 } },
    { persistenceFailure: true },
    { invalidPrecision: true },
  ]) {
    let expected;
    for (const diagnosticFailure of [null, "sync", "async", "formatter", "warning", "warningAsync"]) {
      const h = harness({ ...options, diagnosticFailure });
      if (options.invalidPrecision) {
        h.meeting.scheduledStart = new Date("2026-12-05T03:00:00.001Z");
        h.meeting.scheduledEnd = new Date("2026-12-05T03:40:00.001Z");
      }
      const result = await h.setup();
      await new Promise((resolve) => setImmediate(resolve));
      const observed = {
        result: JSON.parse(JSON.stringify(result)),
        status: h.meeting.status,
        savedZoomId: h.meeting.zoomMeetingId,
        requests: h.payloads.length,
        invitations: h.invitationCalls,
      };
      if (!diagnosticFailure) {
        expected = observed;
      } else {
        assert.deepEqual(observed, expected, `${diagnosticFailure}: ${JSON.stringify(options)}`);
        if (diagnosticFailure !== "warning" && diagnosticFailure !== "warningAsync") {
          assert.ok(h.warnings.length > 0);
          assert.ok(h.warnings.every(
            (message) => message === "Community study scheduling diagnostic unavailable."
          ));
        }
      }
    }
  }
});

test("invitation diagnostic failures preserve both continuation and OAuth responses", async () => {
  const callbackStart = source.indexOf(
    "  if (!setupResult.success) {",
    source.indexOf("const automaticDurationMinutes")
  );
  const callbackEnd = source.indexOf("\n\n  connectedStudySetupCompleted = true;", callbackStart);
  const continuationStart = source.indexOf(
    "\nif (!setupResult.success) {",
    source.indexOf('"/api/book-study/use-basic-duration"')
  );
  const continuationEnd = source.indexOf(
    "\n\ncontinuationStage = \"setup_complete\";",
    continuationStart
  );
  assert.ok(callbackStart >= 0 && callbackEnd > callbackStart);
  assert.ok(continuationStart >= 0 && continuationEnd > continuationStart);

  for (const block of [
    source.slice(callbackStart, callbackEnd),
    source.slice(continuationStart, continuationEnd),
  ]) {
    for (const failureType of ["INVITATION_NOT_SENT", "INVITATION_OUTCOME_UNCERTAIN"]) {
      let expected;
      for (const diagnosticFailure of [null, "sync", "async", "formatter", "warning", "warningAsync"]) {
        const diagnostics = [];
        const warnings = [];
        const logger = createTestLogger(diagnosticFailure, diagnostics, warnings);
        const response = {
          statusCode: null,
          contentType: null,
          body: null,
          status(value) { this.statusCode = value; return this; },
          type(value) { this.contentType = value; return this; },
          send(value) { this.body = value; return this; },
        };
        const execute = runInNewContext(`(async () => { ${block} })`, {
          setupResult: { success: false, failedStage: "INVITATION", failureType },
          requestId: "test-request",
          scheduleWindow: { scheduledStart: "2026-12-05T03:00:00Z" },
          automaticDurationMinutes: 60,
          studyName: "Court Study",
          studyDisplayName: "Book Study",
          callbackStage: "invitation_delivery",
          continuationStage: "invitation_delivery",
          logCourtStudySchedulingDiagnostic: logger.log,
          console: logger.console,
          formatCourtStudySetupFailure,
          res: response,
        });
        await execute();
        await new Promise((resolve) => setImmediate(resolve));
        const observed = {
          statusCode: response.statusCode,
          contentType: response.contentType,
          body: response.body,
        };
        if (!diagnosticFailure) {
          expected = observed;
        } else {
          assert.deepEqual(observed, expected);
          if (diagnosticFailure !== "warning" && diagnosticFailure !== "warningAsync") {
            assert.ok(warnings.length > 0);
          }
        }
        assert.equal(response.statusCode, 502);
        assert.match(response.body, failureType === "INVITATION_NOT_SENT"
          ? /invitation was not sent/
          : /invitation delivery is uncertain/);
      }
    }
  }
});

test("public organizer invitation API returns additive authoritative schedule fields", async () => {
  const endpointStart = source.indexOf(
    'app.get(\n  "/api/court-study/public-invitation/:token",'
  );
  const endpointEnd = source.indexOf(
    "\n\n// =====================================================\n// Public: send branded Court Study participant invitations",
    endpointStart
  );
  assert.ok(endpointStart >= 0 && endpointEnd > endpointStart);

  const endpointSource = source.slice(endpointStart, endpointEnd).trim();

  for (const scenario of [
    {
      studyFocusType: "RULES_OF_PROCEDURE",
      start: "2026-12-06T03:00:00Z",
      end: "2026-12-06T03:40:00Z",
      timezone: "America/Los_Angeles",
      duration: 40,
    },
    {
      studyFocusType: "RULES_OF_PROCEDURE",
      start: "2026-12-06T03:00:00Z",
      end: "2026-12-06T04:00:00Z",
      timezone: "America/Los_Angeles",
      duration: 60,
    },
    {
      studyFocusType: "BOOK_STUDY",
      start: "2026-12-06T03:00:00Z",
      end: "2026-12-06T03:45:00Z",
      timezone: "America/New_York",
      duration: 45,
    },
    {
      studyFocusType: "RULES_OF_PROCEDURE",
      start: "2026-12-06T07:50:00Z",
      end: "2026-12-06T08:30:00Z",
      timezone: "America/Los_Angeles",
      duration: 40,
      crossingMidnight: true,
    },
  ]) {
    const meeting = {
      publicInvitationToken: "organizer-token",
      scheduledStart: new Date(scenario.start),
      scheduledEnd: new Date(scenario.end),
      timezone: scenario.timezone,
      zoomJoinUrl: "https://example.test/host-join",
      zoomRegistrationUrl: null,
      zoomMeetingId: "zoom-local",
      title: "Test Study",
      courtStudyRequest: {
        id: "test-request",
        studyFocusType: scenario.studyFocusType,
        meetingFormat: "COMMUNITY_HOSTED",
        timezone: scenario.timezone,
        selectedRulesSections: [],
        organizerName: "Private Test Organizer",
        hostGroupName: "Test Community",
        recording: null,
      },
    };

    let handler;
    runInNewContext(endpointSource, {
      app: {
        get: (_route, wrapped) => {
          handler = wrapped;
        },
      },
      prisma: {
        courtStudyMeeting: {
          findUnique: async () => meeting,
        },
      },
      formatConfirmedStudySchedule,
      resolveConfirmedPresentationTimezone,
      console,
      Date,
      Intl,
    });

    const response = {
      statusCode: 200,
      body: null,
      status(code) {
        this.statusCode = code;
        return this;
      },
      json(body) {
        this.body = body;
        return this;
      },
    };

    await handler(
      { params: { token: "organizer-token" } },
      response
    );

    assert.equal(response.statusCode, 200);
    assert.equal(typeof response.body.invitation.scheduledStart, "string");
    assert.equal(typeof response.body.invitation.readableSessionTime, "string");
    assert.equal(
      response.body.invitation.sessionDurationMinutes,
      scenario.duration
    );
    assert.equal(
      response.body.invitation.sessionTimezone,
      scenario.timezone
    );
    const expectedSchedule =
      formatConfirmedStudySchedule({
        scheduledStart: scenario.start,
        scheduledEnd: scenario.end,
        timezone: scenario.timezone,
      });
    assert.equal(
      response.body.invitation.sessionStartTime,
      expectedSchedule.startTime
    );
    assert.equal(
      response.body.invitation.sessionEndTime,
      expectedSchedule.endTime
    );
    assert.equal(
      response.body.invitation.sessionDate,
      expectedSchedule.startDate
    );
    assert.equal(
      response.body.invitation.sessionEndDate,
      expectedSchedule.endDate
    );
    assert.equal(
      response.body.invitation.sessionTimezoneLabel,
      expectedSchedule.timezoneLabel
    );
  }
});

test("public organizer invitation API preserves token rejection and closing-window behavior", async () => {
  const endpointStart = source.indexOf(
    'app.get(\n  "/api/court-study/public-invitation/:token",'
  );
  const endpointEnd = source.indexOf(
    "\n\n// =====================================================\n// Public: send branded Court Study participant invitations",
    endpointStart
  );
  assert.ok(endpointStart >= 0 && endpointEnd > endpointStart);
  const endpointSource = source.slice(endpointStart, endpointEnd);

  let handler;
  runInNewContext(endpointSource, {
    app: {
      get: (_route, wrapped) => {
        handler = wrapped;
      },
    },
    prisma: {
      courtStudyMeeting: {
        findUnique: async () => null,
      },
    },
    formatConfirmedStudySchedule,
    resolveConfirmedPresentationTimezone,
    console,
    Date,
    Intl,
  });

  const response = {
    statusCode: 200,
    body: null,
    status(code) {
      this.statusCode = code;
      return this;
    },
    json(body) {
      this.body = body;
      return this;
    },
  };

  await handler(
    { params: { token: "invalid-token" } },
    response
  );
  assert.equal(response.statusCode, 404);
  assert.equal(response.body.success, false);
  assert.equal(
    response.body.error,
    "Court Study invitation not found"
  );
  assert.match(
    endpointSource,
    /scheduledStart\.getTime\(\) - 15 \* 60 \* 1000/
  );
  assert.match(
    endpointSource,
    /nowMs >= joinWindowOpensAt\.getTime\(\)/
  );
  assert.match(
    endpointSource,
    /nowMs < scheduledEndMs/
  );
});

test("public organizer invitation API represents missing and invalid schedule presentation safely", async () => {
  for (const timezone of [null, "Invalid/Zone"]) {
    const meeting = {
      publicInvitationToken: "organizer-token",
      scheduledStart: new Date("2026-12-06T03:00:00Z"),
      scheduledEnd: new Date("2026-12-06T03:40:00Z"),
      timezone,
      zoomJoinUrl: "https://example.test/host-join",
      zoomRegistrationUrl: null,
      title: "Test Study",
      courtStudyRequest: {
        id: "test-request",
        studyFocusType: "RULES_OF_PROCEDURE",
        meetingFormat: "COMMUNITY_HOSTED",
        timezone: null,
        selectedRulesSections: [],
        organizerName: "Private Test Organizer",
        hostGroupName: "Test Community",
        recording: null,
      },
    };

    const endpointStart = source.indexOf(
      'app.get(\n  "/api/court-study/public-invitation/:token",'
    );
    const endpointEnd = source.indexOf(
      "\n\n// =====================================================\n// Public: send branded Court Study participant invitations",
      endpointStart
    );
    let handler;
    runInNewContext(
      source.slice(endpointStart, endpointEnd).trim(),
      {
        app: {
          get: (_route, wrapped) => {
            handler = wrapped;
          },
        },
        prisma: {
          courtStudyMeeting: {
            findUnique: async () => meeting,
          },
        },
        formatConfirmedStudySchedule,
        resolveConfirmedPresentationTimezone,
        console,
        Date,
        Intl,
      }
    );

    const response = {
      statusCode: 200,
      body: null,
      status(code) {
        this.statusCode = code;
        return this;
      },
      json(body) {
        this.body = body;
        return this;
      },
    };

    await handler(
      { params: { token: "organizer-token" } },
      response
    );
    assert.equal(response.statusCode, 200);
    assert.equal(
      response.body.invitation.readableSessionTime,
      "Confirmed local session details unavailable"
    );
    assert.equal(response.body.invitation.sessionDate, null);
    assert.equal(response.body.invitation.sessionStartTime, null);
    assert.equal(response.body.invitation.sessionEndDate, null);
    assert.equal(response.body.invitation.sessionEndTime, null);
    assert.equal(response.body.invitation.sessionDurationMinutes, null);
    assert.equal(response.body.invitation.sessionTimezone, null);
  }
});

test("confirmed presentation rejects missing and invalid timezone without a Pacific fallback", () => {
  assert.throws(
    () => resolveConfirmedPresentationTimezone({
      meetingTimezone: null,
      requestTimezone: null,
    }),
    /timezone is missing/
  );
  assert.throws(
    () => resolveConfirmedPresentationTimezone({
      meetingTimezone: "Invalid/Zone",
      requestTimezone: "America/Los_Angeles",
    }),
    /timezone is invalid/
  );
  assert.equal(
    resolveConfirmedPresentationTimezone({
      meetingTimezone: "America/New_York",
      requestTimezone: "America/Los_Angeles",
    }),
    "America/New_York"
  );
  assert.equal(
    resolveConfirmedPresentationTimezone({
      meetingTimezone: null,
      requestTimezone: "Europe/London",
    }),
    "Europe/London"
  );
});

test("confirmed schedule formatting uses saved local start, end, timezone and duration", () => {
  const schedule = formatConfirmedStudySchedule({
    scheduledStart: "2026-12-05T03:00:00Z",
    scheduledEnd: "2026-12-05T03:40:00Z",
    timezone: "America/Los_Angeles",
  });
  assert.equal(schedule.startTime, "7:00 PM");
  assert.equal(schedule.endTime, "7:40 PM");
  assert.equal(schedule.durationMinutes, 40);
  assert.equal(schedule.timezone, "America/Los_Angeles");
  assert.match(schedule.readable, /7:00 PM/);
  assert.match(schedule.readable, /7:40 PM/);
  assert.match(schedule.readable, /40 minutes/);

  const crossingMidnight = formatConfirmedStudySchedule({
    scheduledStart: "2026-12-06T07:50:00Z",
    scheduledEnd: "2026-12-06T08:30:00Z",
    timezone: "America/Los_Angeles",
  });
  assert.match(crossingMidnight.date, /to/);
  assert.match(crossingMidnight.readable, /11:50 PM/);
  assert.match(crossingMidnight.readable, /12:30 AM/);

  assert.throws(
    () => formatConfirmedStudySchedule({
      scheduledStart: "2026-12-06T07:50:00Z",
      scheduledEnd: "2026-12-06T07:40:00Z",
      timezone: "America/Los_Angeles",
    }),
    /invalid/
  );
});

test("Package A source keeps the professional renderer shared and updates organizer communications", () => {
  assert.ok(
    source.indexOf("function renderProfessionalStudyConfirmation(") >= 0,
    "Shared professional confirmation renderer is missing"
  );
  assert.ok(
    source.indexOf("renderProfessionalStudyConfirmation({", source.indexOf("const continuationMeeting")) > source.indexOf("const continuationMeeting"),
    "Duration continuation should use the shared professional renderer"
  );
  assert.doesNotMatch(
    source.slice(
      source.indexOf("function renderProfessionalStudyConfirmation("),
      source.indexOf("// ========================================================\n// COURT STUDY ZOOM CONNECT")
    ),
    /America\/Los_Angeles/
  );
  assert.match(
    source.slice(
      source.indexOf("function renderProfessionalStudyConfirmation("),
      source.indexOf("// ========================================================\n// COURT STUDY ZOOM CONNECT")
    ),
    /Confirmed local schedule unavailable/
  );

  assert.ok(
    source.indexOf("INVITE COURT STUDY PARTICIPANTS") >= 0,
    "Court Study organizer invitation action is missing"
  );
  assert.ok(
    source.indexOf("INVITE BOOK STUDY PARTICIPANTS") >= 0,
    "Book Study organizer invitation action is missing"
  );
  assert.ok(
    source.indexOf("Private organizer meeting access") >= 0,
    "Private organizer meeting access is missing"
  );
  assert.ok(
    source.indexOf("Study Request Reference") >= 0,
    "Approval email request reference is missing"
  );
  assert.ok(
    source.indexOf("If you are already signed in to Zoom") >= 0,
    "Approval email signed-in guidance is missing"
  );
});

test("invalid non-community meeting duration retains baseline HTTP 500 behavior", async () => {
  const h = harness({ meetingFormat: "COURT_HOSTED" });
  h.meeting.scheduledEnd = new Date("2026-12-05T03:00:30Z");
  const result = await h.createZoom();
  assert.equal(result.statusCode, 500);
  assert.equal(result.responseBody.success, false);
  assert.equal(result.responseBody.noMeetingCreated, true);
  assert.equal(
    result.responseBody.error,
    "Scheduled start and end must define a positive whole-minute duration."
  );
  assert.equal(h.meeting.status, "SCHEDULED");
  assert.equal(h.payloads.length, 0);
});

test("automatic and admin paths generate both study invitations without Zoom registration", async () => {
  const invitationStart = source.indexOf("async function sendCourtStudyInvitationInternal(");
  const invitationEnd = source.indexOf(
    "\n\n// =====================================================\n// Admin route: manually send/resend Court Study invitation",
    invitationStart
  );
  const adminStart = source.indexOf('app.post(\n  "/api/court-study-requests/:id/send-invitation"', invitationEnd);
  const adminEnd = source.indexOf("\n\n// =====================================================", adminStart);
  assert.ok(invitationStart >= 0 && invitationEnd > invitationStart);
  assert.ok(adminStart > invitationEnd && adminEnd > adminStart);

  const automaticStart = source.indexOf(
    "  const setupResult =\n    await runCourtStudySetupStages({",
    source.indexOf("const automaticDurationMinutes")
  );
  const automaticEnd = source.indexOf("\n    });", automaticStart) + "\n    });".length;
  const continuationStart = source.indexOf(
    "const setupResult =\n  await runCourtStudySetupStages({",
    source.indexOf('"/api/book-study/use-basic-duration"')
  );
  const continuationEnd = source.indexOf("\n  });", continuationStart) + "\n  });".length;
  assert.ok(automaticStart >= 0 && automaticEnd > automaticStart);
  assert.ok(continuationStart >= 0 && continuationEnd > continuationStart);

  for (const studyFocusType of ["BOOK_STUDY", "RULES_OF_PROCEDURE"]) {
    for (const path of ["automatic", "continuation", "admin"]) {
      const meeting = {
        id: "local-meeting",
        status: "SCHEDULED",
        zoomMeetingId: "987654321",
        zoomJoinUrl: "https://zoom.us/j/987654321",
        zoomRegistrationUrl: null,
        publicInvitationToken: "mock-token",
        scheduledStart: new Date("2026-12-06T03:00:00Z"),
        scheduledEnd: new Date("2026-12-06T03:40:00Z"),
        timezone: "America/Los_Angeles",
        title: "Test study",
        invitationSendCount: 0,
      };
      const request = {
        id: "test-request",
        status: "SCHEDULED",
        meetingFormat: "COMMUNITY_HOSTED",
        studyFocusType,
        organizerName: "Test Organizer",
        organizerEmail: "organizer@example.test",
        hostGroupName: "Test Group",
        selectedRulesSections: [],
        bookExcerptHtml: "Test excerpt",
        courtStudyMeeting: meeting,
      };
      const sent = [];
      const tx = {
        courtStudyRequest: {
          updateMany: async ({ data }) => {
            Object.assign(request, data);
            return { count: 1 };
          },
        },
        courtStudyMeeting: {
          updateMany: async ({ data }) => {
            meeting.invitationSendCount += data.invitationSendCount.increment;
            meeting.invitationSentAt = data.invitationSentAt;
            return { count: 1 };
          },
          findUnique: async () => meeting,
        },
      };
      const prisma = {
        courtStudyRequest: { findUnique: async () => request },
        $transaction: async (operation) => operation(tx),
      };
      const sendInvitation = runInNewContext(
        `(${source.slice(invitationStart, invitationEnd).trim()})`,
        {
          prisma,
          buildNativeOrganizerStartUrl,
          getScheduledDurationMinutes,
          formatConfirmedStudySchedule,
          resolveConfirmedPresentationTimezone,
          resolveCourtStudyInvitationToken,
          convert: (text) => text,
          safeEmailHtml: (text) => text,
          safeEmailWebUrl: (text) => text,
          sendEmail: async (...args) => { sent.push(args); },
          console,
        }
      );
      if (path === "admin") {
        let handler;
        runInNewContext(source.slice(adminStart, adminEnd), {
          app: { post: (_route, _auth, wrapped) => { handler = wrapped; } },
          requireAdminToken: () => {},
          withCourtStudyWorkflowGate: (wrapped) => wrapped,
          sendCourtStudyInvitationInternal: sendInvitation,
          console,
        });
        const response = {
          status(code) { this.statusCode = code; return this; },
          json(body) { this.body = body; return this; },
        };
        await handler({ params: { id: request.id } }, response);
        assert.equal(response.statusCode, 200);
        assert.equal(response.body.success, true);
      } else {
        const block = path === "automatic"
          ? source.slice(automaticStart, automaticEnd)
          : source.slice(continuationStart, continuationEnd);
        const execute = runInNewContext(`(async () => { ${block}\nreturn setupResult; })`, {
          runCourtStudySetupStages,
          scheduleCourtStudyInternal: async () => ({ success: true, meeting }),
          createCourtStudyZoomInternal: async () => ({
            success: true, responseBody: { success: true },
          }),
          sendCourtStudyInvitationInternal: sendInvitation,
          requestId: request.id,
          scheduleWindow: {},
          requestTimeZone: meeting.timezone,
          callbackStage: "",
          continuationStage: "",
        });
        assert.equal((await execute()).success, true);
      }
      assert.equal(sent.length, 1, `${studyFocusType} ${path}`);
      assert.match(sent[0][1], studyFocusType === "BOOK_STUDY" ? /Book Study Session Ready/ : /Court Study Session Ready/);
      assert.match(sent[0][2], /December 5, 2026.*7:00 PM.*7:40 PM.*40 minutes.*America\/Los_Angeles/);
      assert.match(sent[0][2], /https:\/\/zoom\.us\/s\/987654321/);
      assert.match(sent[0][3], /href="https:\/\/zoom\.us\/s\/987654321"/);
      assert.match(
        sent[0][2],
        studyFocusType === "BOOK_STUDY"
          ? /Start My Book Study/
          : /Start My Court Study/
      );
      assert.match(
        sent[0][3],
        studyFocusType === "BOOK_STUDY"
          ? /Start My Book Study/
          : /Start My Court Study/
      );
      if (studyFocusType === "RULES_OF_PROCEDURE") {
        assert.doesNotMatch(
          sent[0][3],
          /Watch (?:Selected )?Court Study Video|Watch the Selected Court Study Video/i
        );
        assert.match(
          source,
          /participantVideoUrlPlaceholder/
        );
        assert.match(
          source,
          /Watch Court Study Video/
        );
      } else {
        assert.match(sent[0][2], /Read Full Excerpt:/);
        assert.match(sent[0][3], /Read Full Excerpt/);
      }
      assert.equal(request.status, "SESSION_READY");
      assert.equal(meeting.invitationSendCount, 1);
    }
  }
});

test("community-hosted Session Ready emails construct and validate native organizer start links", async () => {
  const invitationStart = source.indexOf(
    "async function sendCourtStudyInvitationInternal("
  );
  const invitationEnd = source.indexOf(
    "\n\n// =====================================================\n// Admin route: manually send/resend Court Study invitation",
    invitationStart
  );
  assert.ok(invitationStart >= 0 && invitationEnd > invitationStart);

  const registrationUrl =
    "https://zoom.us/meeting/register/participant-link";
  const renderEmail = async ({
    studyFocusType = "COURT_INTERVIEW",
    zoomMeetingId = "987654321",
    zoomJoinUrl = "https://zoom.us/j/987654321",
  } = {}) => {
    const meeting = {
      id: "local-meeting",
      status: "SCHEDULED",
      zoomMeetingId,
      zoomJoinUrl,
      zoomRegistrationUrl: registrationUrl,
      publicInvitationToken: "mock-token",
      scheduledStart: new Date("2026-12-06T03:00:00Z"),
      scheduledEnd: new Date("2026-12-06T03:40:00Z"),
      timezone: "America/Los_Angeles",
      title: "Test study",
      invitationSendCount: 0,
    };
    const request = {
      id: "test-request",
      status: "SCHEDULED",
      meetingFormat: "COMMUNITY_HOSTED",
      studyFocusType,
      organizerName: "Test Organizer",
      organizerEmail: "organizer@example.test",
      hostGroupName: "Test Group",
      selectedRulesSections: studyFocusType === "RULES_OF_PROCEDURE"
        ? [{ videoUrl: "https://court.example.test/rules" }]
        : [],
      bookExcerptHtml: "Test excerpt",
      recording: {
        recordingUrl: "https://court.example.test/recording",
        title: "Test interview",
      },
      courtStudyMeeting: meeting,
    };
    const warnings = [];
    const sent = [];
    const tx = {
      courtStudyRequest: {
        updateMany: async ({ data }) => {
          Object.assign(request, data);
          return { count: 1 };
        },
      },
      courtStudyMeeting: {
        updateMany: async ({ data }) => {
          meeting.invitationSendCount += data.invitationSendCount.increment;
          meeting.invitationSentAt = data.invitationSentAt;
          return { count: 1 };
        },
        findUnique: async () => meeting,
      },
    };
    const prisma = {
      courtStudyRequest: { findUnique: async () => request },
      $transaction: async (operation) => operation(tx),
    };
    const sendInvitation = runInNewContext(
      `(${source.slice(invitationStart, invitationEnd).trim()})`,
      {
        prisma,
        buildNativeOrganizerStartUrl,
        getScheduledDurationMinutes,
        formatConfirmedStudySchedule,
        resolveConfirmedPresentationTimezone,
        resolveCourtStudyInvitationToken,
        convert: (text) => text,
        safeEmailHtml: (text) => text,
        safeEmailWebUrl: (text) => text,
        sendEmail: async (...args) => { sent.push(args); },
        console: {
          warn: (...args) => warnings.push(args),
          error: (...args) => warnings.push(args),
        },
      }
    );

    await sendInvitation({ requestId: request.id });
    assert.equal(sent.length, 1);
    assert.equal(request.status, "SESSION_READY");
    assert.equal(meeting.status, "SCHEDULED");
    assert.equal(meeting.invitationSendCount, 1);

    return {
      plainText: sent[0][2],
      html: sent[0][3],
      warnings,
    };
  };

  for (const scenario of [
    { label: "Court Study interview branch", studyFocusType: "COURT_INTERVIEW" },
    { label: "Book Study branch", studyFocusType: "BOOK_STUDY" },
    { label: "Court Study rules branch", studyFocusType: "RULES_OF_PROCEDURE" },
  ]) {
    const { plainText, html } = await renderEmail(scenario);
    const studyLabel = scenario.studyFocusType === "BOOK_STUDY"
      ? "Book Study"
      : "Court Study";
    assert.match(plainText, new RegExp(`Start My ${studyLabel}:`), scenario.label);
    assert.match(html, new RegExp(`Start My ${studyLabel}`), scenario.label);
    assert.match(plainText, /https:\/\/zoom\.us\/s\/987654321/, scenario.label);
    assert.match(
      html,
      /href="https:\/\/zoom\.us\/s\/987654321"/,
      scenario.label
    );
    assert.match(plainText, /https:\/\/zoom\.us\/meeting\/register\/participant-link/);
    assert.match(html, /background:#0b2a68;color:#ffffff/);
  }

  for (const [joinUrl, expectedHost] of [
    [
      "https://zoom.us/j/987654321?pwd=private-value#source-fragment",
      "zoom.us",
    ],
    [
      "https://us02web.zoom.us/j/987654321?pwd=private-value#source-fragment",
      "us02web.zoom.us",
    ],
    [
      "https://courtofcompassion-org.zoom.us/j/987654321?pwd=private-value#source-fragment",
      "courtofcompassion-org.zoom.us",
    ],
  ]) {
    const { plainText, html } = await renderEmail({ zoomJoinUrl: joinUrl });
    const organizerUrl = `https://${expectedHost}/s/987654321`;
    assert.ok(plainText.includes(organizerUrl));
    assert.ok(html.includes(`href="${organizerUrl}"`));
    assert.doesNotMatch(plainText, /private-value|source-fragment/);
    assert.doesNotMatch(html, /private-value|source-fragment/);
  }

  for (const invalid of [
    {
      label: "mismatched meeting identifier",
      studyFocusType: "BOOK_STUDY",
      zoomJoinUrl: "https://zoom.us/j/987654322",
    },
    {
      label: "malformed meeting identifier",
      studyFocusType: "RULES_OF_PROCEDURE",
      zoomMeetingId: "98765x321",
      zoomJoinUrl: "https://zoom.us/j/98765x321",
    },
    {
      label: "malformed URL",
      zoomJoinUrl: "https://zoom.us:bad-port/j/987654321?secret=hidden",
    },
    {
      label: "HTTP URL",
      zoomJoinUrl: "http://zoom.us/j/987654321",
    },
    {
      label: "untrusted hostname",
      zoomJoinUrl: "https://example.test/j/987654321",
    },
    {
      label: "deceptive hostname suffix",
      zoomJoinUrl: "https://zoom.us.attacker.test/j/987654321",
    },
    {
      label: "invalid Zoom subdomain label",
      zoomJoinUrl: "https://bad_label.zoom.us/j/987654321",
    },
    {
      label: "embedded URL credentials",
      zoomJoinUrl: "https://organizer:private-secret@zoom.us/j/987654321",
    },
    {
      label: "non-default port",
      zoomJoinUrl: "https://zoom.us:8443/j/987654321",
    },
    {
      label: "unrecognized meeting path",
      zoomJoinUrl: "https://zoom.us/s/987654321",
    },
  ]) {
    const { plainText, html, warnings } = await renderEmail(invalid);
    assert.doesNotMatch(plainText, /Start My (?:Court|Book) Study:/, invalid.label);
    assert.doesNotMatch(html, /Start My (?:Court|Book) Study/, invalid.label);
    assert.match(plainText, /organizer start link could not be verified/i);
    assert.match(html, /organizer start link could not be verified/i);
    assert.match(plainText, /https:\/\/zoom\.us\/meeting\/register\/participant-link/);
    assert.doesNotMatch(
      JSON.stringify(warnings),
      /private-secret|hidden|zoom\.us|attacker\.test/i,
      invalid.label
    );
  }
});

test("diagnostics include only allowlisted safe fields and normalized timestamps", () => {
  const diagnostic = createCourtStudySchedulingDiagnostic({
    requestId: "test-request",
    stage: "zoom_creation",
    classification: "ZOOM_START_MISMATCH",
    expectedStart: "2026-12-05T03:00:00Z",
    expectedDuration: 40,
    returnedStart: "2026-12-05T03:00:00-08:00",
    returnedDuration: 40,
    token: "secret",
    email: "private@example.test",
    error: new Error("private exception"),
  });
  assert.deepEqual(diagnostic, {
    requestId: "test-request",
    stage: "zoom_creation",
    classification: "ZOOM_START_MISMATCH",
    expectedStart: "2026-12-05T03:00:00.000Z",
    expectedDuration: 40,
    returnedStart: "2026-12-05T11:00:00.000Z",
    returnedDuration: 40,
    httpStatus: null,
  });
  const untrusted = createCourtStudySchedulingDiagnostic({
    requestId: "private@example.test",
    stage: "secret",
    classification: "secret",
    returnedStart: "https://zoom.us/private-link",
    returnedDuration: "private",
    httpStatus: "private",
  });
  assert.doesNotMatch(JSON.stringify(untrusted), /private|secret|zoom\.us/i);
  const invitation = createCourtStudySchedulingDiagnostic({
    requestId: "test-request",
    stage: "invitation_delivery",
    classification: "INVITATION_OUTCOME_UNCERTAIN",
    expectedStart: "2026-12-05T03:00:00Z",
    expectedDuration: 40,
  });
  assert.equal(invitation.stage, "invitation_delivery");
  assert.equal(invitation.classification, "INVITATION_OUTCOME_UNCERTAIN");
});
