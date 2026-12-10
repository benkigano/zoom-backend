import {
  resolveCommunityHostedStudyDuration,
} from "./courtStudyDuration.js";

export function resolveCourtStudyScheduleDuration(
  request,
  durationOverride
) {
  const intendedDuration =
    resolveCommunityHostedStudyDuration(request);

  if (durationOverride === undefined || durationOverride === null) {
    return intendedDuration;
  }

  const normalizedOverride = Number(durationOverride);

  if (
    normalizedOverride !== 40 ||
    intendedDuration <= 40
  ) {
    throw new Error(
      "Only an eligible Zoom Basic reduction to 40 minutes is allowed."
    );
  }

  return normalizedOverride;
}

export function buildNativeOrganizerStartUrl(
  zoomMeetingId,
  zoomJoinUrl
) {
  const meetingId = String(zoomMeetingId || "").trim();

  if (!/^\d{9,11}$/.test(meetingId)) {
    return "";
  }

  let parsedJoinUrl;
  try {
    parsedJoinUrl = new URL(String(zoomJoinUrl || ""));
  } catch {
    return "";
  }

  const hostname = parsedJoinUrl.hostname.toLowerCase();
  const zoomSubdomain = hostname.endsWith(".zoom.us")
    ? hostname.slice(0, -".zoom.us".length)
    : "";
  const hasValidZoomSubdomain =
    zoomSubdomain &&
    hostname.length <= 253 &&
    zoomSubdomain.split(".").every((label) =>
      label.length <= 63 &&
      /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/.test(label)
    );
  const meetingPathMatch =
    parsedJoinUrl.pathname.match(/^\/j\/(\d{9,11})\/?$/);

  if (
    parsedJoinUrl.protocol !== "https:" ||
    parsedJoinUrl.username ||
    parsedJoinUrl.password ||
    parsedJoinUrl.port ||
    (hostname !== "zoom.us" && !hasValidZoomSubdomain) ||
    !meetingPathMatch ||
    meetingPathMatch[1] !== meetingId
  ) {
    return "";
  }

  return new URL(`/s/${meetingId}`, parsedJoinUrl.origin).toString();
}

export function createUtcScheduleWindow(
  preferredStart,
  durationMinutes
) {
  const start = new Date(preferredStart);

  if (
    Number.isNaN(start.getTime()) ||
    !Number.isInteger(durationMinutes) ||
    durationMinutes <= 0
  ) {
    throw new Error("A valid start time and duration are required.");
  }

  return {
    scheduledStart: start.toISOString(),
    scheduledEnd: new Date(
      start.getTime() + durationMinutes * 60 * 1000
    ).toISOString(),
  };
}

export function getScheduledDurationMinutes(
  scheduledStart,
  scheduledEnd
) {
  const start = new Date(scheduledStart);
  const end = new Date(scheduledEnd);
  const difference = end.getTime() - start.getTime();

  if (
    Number.isNaN(start.getTime()) ||
    Number.isNaN(end.getTime()) ||
    difference <= 0 ||
    difference % 60000 !== 0
  ) {
    throw new Error(
      "Scheduled start and end must define a positive whole-minute duration."
    );
  }

  return difference / 60000;
}

export function resolveConfirmedPresentationTimezone({
  meetingTimezone,
  requestTimezone,
}) {
  const timezone =
    typeof meetingTimezone === "string" && meetingTimezone.trim()
      ? meetingTimezone.trim()
      : typeof requestTimezone === "string" && requestTimezone.trim()
        ? requestTimezone.trim()
        : null;

  if (!timezone) {
    throw new Error(
      "Confirmed study timezone is missing."
    );
  }

  try {
    new Intl.DateTimeFormat("en-US", {
      timeZone: timezone,
    }).format(new Date("2026-01-01T00:00:00Z"));
  } catch {
    throw new Error(
      "Confirmed study timezone is invalid."
    );
  }

  return timezone;
}

export function formatConfirmedStudySchedule({
  scheduledStart,
  scheduledEnd,
  timezone,
}) {
  const start = new Date(scheduledStart);
  const end = new Date(scheduledEnd);

  if (
    Number.isNaN(start.getTime()) ||
    Number.isNaN(end.getTime()) ||
    end.getTime() <= start.getTime()
  ) {
    throw new Error(
      "Confirmed study start and end times are invalid."
    );
  }

  const normalizedTimezone =
    typeof timezone === "string"
      ? timezone.trim()
      : "";

  if (!normalizedTimezone) {
    throw new Error(
      "Confirmed study timezone is missing."
    );
  }

  let dateFormatter;
  let timeFormatter;
  let timezoneFormatter;

  try {
    dateFormatter = new Intl.DateTimeFormat("en-US", {
      timeZone: normalizedTimezone,
      weekday: "long",
      year: "numeric",
      month: "long",
      day: "numeric",
    });
    timeFormatter = new Intl.DateTimeFormat("en-US", {
      timeZone: normalizedTimezone,
      hour: "numeric",
      minute: "2-digit",
      hour12: true,
    });
    timezoneFormatter = new Intl.DateTimeFormat("en-US", {
      timeZone: normalizedTimezone,
      timeZoneName: "short",
    });
  } catch {
    throw new Error(
      "Confirmed study timezone is invalid."
    );
  }

  const durationMinutes = getScheduledDurationMinutes(
    start,
    end
  );
  const timezoneName =
    timezoneFormatter
      .formatToParts(start)
      .find((part) => part.type === "timeZoneName")
      ?.value ||
    normalizedTimezone;
  const startDate = dateFormatter.format(start);
  const endDate = dateFormatter.format(end);
  const startTime = timeFormatter.format(start);
  const endTime = timeFormatter.format(end);

  return {
    startDate,
    endDate,
    date:
      startDate === endDate
        ? startDate
        : `${startDate} to ${endDate}`,
    startTime,
    endTime,
    durationMinutes,
    timezone: normalizedTimezone,
    timezoneLabel: timezoneName,
    readable:
      `${startDate}, ${startTime} to ${
        startDate === endDate ? "" : `${endDate}, `
      }${endTime} ${timezoneName} (${durationMinutes} minutes)`,
  };
}

export function formatZoomUtcStartTime(value) {
  const date = value instanceof Date
    ? value
    : new Date(normalizeExplicitTimestamp(value) || NaN);
  if (
    !Number.isFinite(date.getTime()) ||
    date.getUTCMilliseconds() !== 0 ||
    date.getUTCFullYear() < 1000 ||
    date.getUTCFullYear() > 9999
  ) {
    throw new Error("Zoom scheduling requires a valid whole-second timestamp.");
  }
  return date.toISOString().replace(".000Z", "Z");
}

export function createCommunityStudyZoomSchedule(scheduledStart, durationMinutes, timezone) {
  if (!Number.isSafeInteger(durationMinutes) || durationMinutes <= 0) {
    throw new Error("Zoom scheduling requires a positive whole-minute duration.");
  }
  const instant = new Date(formatZoomUtcStartTime(scheduledStart));
  if (typeof timezone !== "string" || !timezone.trim()) {
    throw new Error("Zoom scheduling requires a valid time zone.");
  }
  const zone = timezone.trim();
  const formatter = new Intl.DateTimeFormat("en-US-u-ca-iso8601-nu-latn", {
    timeZone: zone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hourCycle: "h23",
  });
  const parts = Object.fromEntries(
    formatter.formatToParts(instant)
      .filter((part) => part.type !== "literal")
      .map((part) => [part.type, part.value])
  );
  const { year, month, day, hour, minute, second } = parts;
  if (!/^\d{4}$/.test(year)) {
    throw new Error("Zoom scheduling requires a valid whole-second timestamp.");
  }
  const localAsUtc = Date.UTC(
    Number(year), Number(month) - 1, Number(day),
    Number(hour), Number(minute), Number(second)
  );
  const limit = 24 * 60 * 60 * 1000;
  if (Math.abs(instant.getTime() - localAsUtc) > limit) {
    throw new Error("Zoom scheduling requires a supported time zone offset.");
  }
  const localDisplay = formatter.format(instant);
  const candidate = new Date(localAsUtc - limit);
  // Check every possible whole-second instant within the IANA offset bounds.
  for (let time = localAsUtc - limit; time <= localAsUtc + limit; time += 1000) {
    if (time === instant.getTime()) continue;
    candidate.setTime(time);
    if (formatter.format(candidate) === localDisplay) {
      throw new Error("Zoom scheduling cannot use an ambiguous local time.");
    }
  }
  return {
    start_time: `${year}-${month}-${day}T${hour}:${minute}:${second}`,
    timezone: zone,
    duration: durationMinutes,
  };
}

function normalizeExplicitTimestamp(value) {
  if (typeof value !== "string") return null;
  const match = value.match(
    /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.(\d{1,3}))?(Z|[+-]\d{2}:\d{2})$/i
  );
  if (!match) return null;

  const [, year, month, day, hour, minute, second, , offset] = match;
  const numbers = [year, month, day, hour, minute, second].map(Number);
  if (
    numbers[0] < 1000 ||
    numbers[3] > 23 ||
    numbers[4] > 59 ||
    numbers[5] > 59 ||
    (offset.toUpperCase() !== "Z" &&
      (Number(offset.slice(1, 3)) > 23 || Number(offset.slice(4, 6)) > 59))
  ) return null;

  const calendar = new Date(Date.UTC(
    numbers[0], numbers[1] - 1, numbers[2],
    numbers[3], numbers[4], numbers[5]
  ));
  if (
    calendar.getUTCFullYear() !== numbers[0] ||
    calendar.getUTCMonth() !== numbers[1] - 1 ||
    calendar.getUTCDate() !== numbers[2]
  ) return null;

  const parsed = new Date(value);
  return Number.isFinite(parsed.getTime()) ? parsed.toISOString() : null;
}

function normalizeZoomDuration(value) {
  if (
    typeof value !== "number" &&
    !(typeof value === "string" && /^\d+$/.test(value))
  ) return null;
  const duration = Number(value);
  return Number.isSafeInteger(duration) && duration > 0
    ? duration
    : null;
}

export function verifyZoomCreatedSchedule({
  scheduledStart,
  durationMinutes,
  zoomStartTime,
  zoomDuration,
}) {
  const expectedStart = formatZoomUtcStartTime(scheduledStart);
  const returnedStart = normalizeExplicitTimestamp(zoomStartTime);
  const returnedDuration = normalizeZoomDuration(zoomDuration);
  let classification = null;

  if (zoomStartTime === undefined || zoomStartTime === null || zoomStartTime === "") {
    classification = "ZOOM_START_MISSING";
  } else if (!returnedStart) {
    classification = "ZOOM_START_INVALID";
  } else if (new Date(returnedStart).getTime() !== new Date(expectedStart).getTime()) {
    classification = "ZOOM_START_MISMATCH";
  } else if (zoomDuration === undefined || zoomDuration === null || zoomDuration === "") {
    classification = "ZOOM_DURATION_MISSING";
  } else if (returnedDuration === null) {
    classification = "ZOOM_DURATION_INVALID";
  } else if (returnedDuration !== durationMinutes) {
    classification = "ZOOM_DURATION_MISMATCH";
  }

  return { valid: classification === null, classification, returnedStart, returnedDuration };
}

const DIAGNOSTIC_CLASSIFICATIONS = new Set([
  "INVALID_OUTBOUND_SCHEDULE",
  "ZOOM_TRANSPORT_FAILURE",
  "ZOOM_REQUEST_REJECTED",
  "ZOOM_REQUEST_UNCERTAIN",
  "ZOOM_RESPONSE_INVALID_JSON",
  "ZOOM_RESPONSE_INCOMPLETE",
  "ZOOM_START_MISSING",
  "ZOOM_START_INVALID",
  "ZOOM_START_MISMATCH",
  "ZOOM_DURATION_MISSING",
  "ZOOM_DURATION_INVALID",
  "ZOOM_DURATION_MISMATCH",
  "DATABASE_PERSISTENCE_FAILURE",
  "INVITATION_NOT_SENT",
  "INVITATION_OUTCOME_UNCERTAIN",
]);

export function createCourtStudySchedulingDiagnostic({
  requestId,
  stage,
  classification,
  expectedStart,
  expectedDuration,
  returnedStart,
  returnedDuration,
  httpStatus,
}) {
  return {
    requestId: typeof requestId === "string" && /^[A-Za-z0-9_-]{1,128}$/.test(requestId)
      ? requestId : null,
    stage: ["zoom_creation", "invitation_delivery"].includes(stage) ? stage : "unknown",
    classification: DIAGNOSTIC_CLASSIFICATIONS.has(classification)
      ? classification : "UNKNOWN_FAILURE",
    expectedStart: normalizeExplicitTimestamp(expectedStart),
    expectedDuration: normalizeZoomDuration(expectedDuration),
    returnedStart: normalizeExplicitTimestamp(returnedStart),
    returnedDuration: normalizeZoomDuration(returnedDuration),
    httpStatus: Number.isInteger(httpStatus) && httpStatus >= 100 && httpStatus <= 599
      ? httpStatus : null,
  };
}

export function resolveZoomCreationDisposition({
  requestStatus,
  meetingStatus,
  zoomMeetingId,
  zoomJoinUrl,
  zoomRegistrationUrl,
}) {
  if (zoomMeetingId) {
    return "EXISTS";
  }

  if (zoomJoinUrl || zoomRegistrationUrl) {
    return "IN_PROGRESS_OR_RECONCILIATION_REQUIRED";
  }

  if (requestStatus !== "SCHEDULED") {
    return "INELIGIBLE";
  }

  if (meetingStatus === "CREATING") {
    return "IN_PROGRESS_OR_RECONCILIATION_REQUIRED";
  }

  if (
    meetingStatus === "SCHEDULED" ||
    meetingStatus === "FAILED"
  ) {
    return "CLAIM";
  }

  return "INELIGIBLE";
}

export async function createCourtStudyMeetingWithClaim({
  claim,
  createMeeting,
}) {
  const claimResult = await claim();

  if (claimResult?.count !== 1) {
    const error = new Error(
      "The Court Study request changed before it could be scheduled."
    );
    error.code = "COURT_STUDY_SCHEDULE_CLAIM_LOST";
    throw error;
  }

  return createMeeting();
}

export async function resolveCourtStudyInvitationToken({
  currentToken,
  createToken,
  claimToken,
  loadToken,
}) {
  if (currentToken) {
    return currentToken;
  }

  const candidateToken = createToken();
  const claimResult = await claimToken(candidateToken);

  if (claimResult?.count === 1) {
    return candidateToken;
  }

  const persistedToken = await loadToken();

  if (!persistedToken) {
    throw new Error(
      "The organizer invitation token could not be saved or recovered."
    );
  }

  return persistedToken;
}

export function formatCourtStudySetupFailure({
  studyName,
  failureType,
  durationMinutes,
}) {
  const name = studyName || "Court Study";
  const duration = Number.isInteger(durationMinutes)
    ? ` for ${durationMinutes} minutes`
    : "";

  switch (failureType) {
    case "SCHEDULING_FAILED":
      return `We could not schedule your ${name}, so this attempt did not create a Zoom meeting. Do not submit this choice again; please contact Court of Compassion using your study approval information.`;
    case "ZOOM_NOT_CREATED":
      return `Your ${name} is scheduled, but Zoom did not create its meeting. Court staff must review the setup before it continues. Please do not resubmit this choice.`;
    case "ZOOM_OUTCOME_UNCERTAIN":
      return `Your ${name} is scheduled, but we could not confirm whether Zoom created the meeting. Do not retry or create another meeting; Court staff must reconcile it first.`;
    case "INVITATION_NOT_SENT":
      return `Your ${name} Zoom meeting was created${duration}, but the Session Ready invitation was not sent. The meeting is preserved; Court staff must review and recover invitation delivery only.`;
    case "INVITATION_OUTCOME_UNCERTAIN":
      return `Your ${name} Zoom meeting was created${duration}, but invitation delivery is uncertain. Do not resend or create another meeting; Court staff must verify delivery before recovering the invitation only.`;
    default:
      return `We could not confirm that your ${name} setup is complete. Please do not retry; Court staff must review the study before taking another action.`;
  }
}

export async function runZoomCreationWithClaim({
  claim,
  create,
  persist,
  release,
  markDefinitiveFailure,
}) {
  const claimed = await claim();

  if (!claimed) {
    return { state: "NOT_CLAIMED" };
  }

  let externalRequestDispatched = false;
  const markExternalRequestDispatched = () => {
    externalRequestDispatched = true;
  };

  try {
    const creationResult = await create(
      markExternalRequestDispatched
    );

    if (!creationResult?.success) {
      if (!externalRequestDispatched) {
        await release();
        return {
          state: "PREPARATION_FAILED",
          result: creationResult,
        };
      }

      if (creationResult.definitive) {
        await markDefinitiveFailure();
        return {
          state: "DEFINITIVE_FAILURE",
          result: creationResult,
        };
      }

      return {
        state: "AMBIGUOUS",
        result: creationResult,
      };
    }

    await persist(creationResult.value);

    return {
      state: "CREATED",
      value: creationResult.value,
    };
  } catch (error) {
    if (!externalRequestDispatched) {
      await release();
      return {
        state: "PREPARATION_FAILED",
        error,
      };
    }

    return {
      state: "AMBIGUOUS",
      error,
    };
  }
}

export async function runCourtStudySetupStages({
  schedule,
  createZoom,
  sendInvitation,
}) {
  const scheduleResult = await schedule();

  if (!scheduleResult?.success) {
    return {
      success: false,
      failedStage: "SCHEDULING",
      failureType: "SCHEDULING_FAILED",
      stageResult: scheduleResult,
      error:
        scheduleResult?.error ||
        scheduleResult?.responseBody?.error ||
        "Court Study scheduling failed.",
    };
  }

  const zoomResult = await createZoom();
  const zoomBody =
    zoomResult?.responseBody ?? zoomResult;

  if (!zoomBody?.success) {
    const failureType =
      zoomBody?.reconciliationRequired
        ? "ZOOM_OUTCOME_UNCERTAIN"
        : zoomBody?.noMeetingCreated === true ||
            Number(zoomResult?.statusCode) < 500
          ? "ZOOM_NOT_CREATED"
          : "ZOOM_OUTCOME_UNCERTAIN";

    return {
      success: false,
      failedStage: "ZOOM_CREATION",
      failureType,
      stageResult: zoomResult,
      error:
        zoomBody?.error ||
        "Court Study Zoom creation failed.",
    };
  }

  if (
    scheduleResult?.meeting?.invitationSentAt
  ) {
    return {
      success: true,
      scheduleResult,
      zoomResult,
      invitationResult: {
        success: true,
        responseBody: {
          success: true,
          skipped: true,
          message:
            "The organizer invitation was already recorded as sent.",
        },
      },
    };
  }

  const invitationResult = await sendInvitation();
  const invitationBody =
    invitationResult?.responseBody ?? invitationResult;

  if (
    !invitationResult?.success ||
    !invitationBody?.success
  ) {
    const failureType =
      invitationBody?.deliveryMayHaveOccurred
        ? "INVITATION_OUTCOME_UNCERTAIN"
        : "INVITATION_NOT_SENT";

    return {
      success: false,
      failedStage: "INVITATION",
      failureType,
      stageResult: invitationResult,
      error:
        invitationBody?.error ||
        "Court Study invitation delivery failed.",
    };
  }

  return {
    success: true,
    scheduleResult,
    zoomResult,
    invitationResult,
  };
}
