import "dotenv/config";
import express from "express";
import { rateLimit, ipKeyGenerator } from "express-rate-limit";
import cors from "cors";
import nodemailer from "nodemailer";
import crypto from "crypto";
import { prisma } from "./prisma/client.js";
import escapeHtml from "escape-html";
import { convert } from "html-to-text";
import Stripe from "stripe";
import { shouldIgnoreGeneralMembershipEvent } from "./webhooks/generalMembershipQuarantine.js";

import {
  normalizeMembershipEmail,
  normalizeMembershipPlan,
  isMembershipPlan,
  getMembershipPlanName,
  getMembershipPriceId,
  getMembershipPlanFromPriceId,
  validateMembershipSubscriptionMetadata,
  isMembershipCheckoutEligible,
} from "./membership/guards.js";
import { claimMembershipCheckout } from "./membership/checkout.js";
import {
  getMembershipDeploymentEnvironment,
  membershipWebhookRouting,
  requireMembershipEnvironment,
} from "./membership/environment.js";
import {
  MEMBER_PORTAL_PATH,
  MEMBER_PROFILE_ENDPOINTS,
  createMemberProfileAuthenticationMiddleware,
  createMemberPortalAuthenticationMiddleware,
  createMemberPortalSubscriptionHandler,
} from "./membership/memberPortal.js";
import {
  createMemberProfileInitializeHandler,
  createMemberProfileMeHandler,
} from "./membership/memberProfile.js";
import {
  sendMembershipActivationConfirmation,
  createMembershipCheckoutStatusHandler,
} from "./membership/activation.js";
import {
  classifyZoomAccountType,
  createBasicDurationAuthorizationToken,
  createCommunityStudyOAuthStateSignature,
  createCommunityStudyOAuthRequestContext,
  hasConflictingOAuthCallbackRouting,
  matchesCommunityStudyOAuthRequestContext,
  normalizeZoomIdentityEmail,
  resolveBasicDurationContinuationRequest,
  resolveCommunityHostedZoomDurationDecision,
  resolveCommunityHostedStudyDuration,
  resolveCommunityStudyZoomAuthorizationMode,
  verifyBasicDurationAuthorizationToken,
  verifyCommunityStudyOAuthStateSignature,
} from "./courtStudyDuration.js";
import {
  buildMembershipVerificationUrl,
  createCourtStudyMembershipEnrollmentHandler,
  createCourtStudyMembershipContinuationHandler,
  releaseCourtStudyRequestForActiveSubscriber,
} from "./membership/courtStudyContinuation.js";
import {
  buildNativeOrganizerStartUrl,
  createCourtStudyMeetingWithClaim,
  createCourtStudySchedulingDiagnostic,
  createCommunityStudyZoomSchedule,
  createUtcScheduleWindow,
  formatConfirmedStudySchedule,
  formatCourtStudySetupFailure,
  getScheduledDurationMinutes,
  resolveConfirmedPresentationTimezone,
  resolveCourtStudyScheduleDuration,
  resolveCourtStudyInvitationToken,
  resolveZoomCreationDisposition,
  runCourtStudySetupStages,
  runZoomCreationWithClaim,
  verifyZoomCreatedSchedule,
} from "./courtStudyScheduling.js";
import {
  fetchVerifiedZoomMeeting,
  isCourtStudyDiagnosticZoomMeetingEnabled,
} from "./courtStudyZoomRecovery.js";
import {
  classifyCourtStudyOAuthCallbackState,
  createCourtStudyWorkflowGate,
  getCourtStudyWorkflowRoute,
  isCommunityHostedStudyRequest,
} from "./courtStudyWorkflowGate.js";


const stripe = process.env.STRIPE_SECRET_KEY
  ? new Stripe(process.env.STRIPE_SECRET_KEY)
  : null;

const emetsaysStripe = process.env.EMETSAYS_STRIPE_SECRET_KEY
  ? new Stripe(process.env.EMETSAYS_STRIPE_SECRET_KEY)
  : null;

const courtStudyOneTimePriceId = String(
  process.env.STRIPE_PRICE_COURT_STUDY_ONE_TIME || ""
).trim();

const ADMIN_SESSION_TTL_MS = 30 * 60 * 1000; // 30 minutes

function createAdminSessionToken() {
  const sessionSecret = process.env.ADMIN_SESSION_SECRET;

  if (!sessionSecret) {
    throw new Error("ADMIN_SESSION_SECRET is not configured");
  }

  const payload = Buffer.from(
    JSON.stringify({
      exp: Date.now() + ADMIN_SESSION_TTL_MS,
      nonce: crypto.randomBytes(16).toString("hex"),
    })
  ).toString("base64url");

  const signature = crypto
    .createHmac("sha256", sessionSecret)
    .update(payload)
    .digest("hex");

  return `${payload}.${signature}`;
}

function verifyAdminSessionToken(token) {
  const sessionSecret = process.env.ADMIN_SESSION_SECRET;

  if (!sessionSecret || !token) {
    return false;
  }

  try {
    const [payload, providedSignature] = String(token).split(".");

    if (!payload || !providedSignature) {
      return false;
    }

    const expectedSignature = crypto
      .createHmac("sha256", sessionSecret)
      .update(payload)
      .digest("hex");

    const providedBuffer = Buffer.from(providedSignature, "hex");
    const expectedBuffer = Buffer.from(expectedSignature, "hex");

    if (
      providedBuffer.length !== expectedBuffer.length ||
      !crypto.timingSafeEqual(providedBuffer, expectedBuffer)
    ) {
      return false;
    }

    const sessionData = JSON.parse(
      Buffer.from(payload, "base64url").toString("utf8")
    );

    return (
      Number.isFinite(sessionData.exp) &&
      sessionData.exp > Date.now()
    );
  } catch {
    return false;
  }
}

// ============================================================
// ZOOM MARKETPLACE REVIEWER AUTHENTICATION
// ============================================================

const ZOOM_REVIEWER_SESSION_TTL_MS =
  24 * 60 * 60 * 1000; // 24 hours

function createZoomReviewerSessionToken() {
  const sessionSecret =
    process.env.ZOOM_REVIEWER_SESSION_SECRET;

  if (!sessionSecret) {
    throw new Error(
    "ZOOM_REVIEWER_SESSION_SECRET is not configured"  
    );
  }

  const payload = Buffer.from(
    JSON.stringify({
      exp:
        Date.now() +
        ZOOM_REVIEWER_SESSION_TTL_MS,
      nonce:
        crypto.randomBytes(16).toString("hex"),
      role: "ZOOM_REVIEWER",
    })
  ).toString("base64url");

  const signature = crypto
    .createHmac("sha256", sessionSecret)
    .update(payload)
    .digest("hex");

  return `${payload}.${signature}`;
}

function verifyZoomReviewerSessionToken(token) {
  const sessionSecret =
  process.env.ZOOM_REVIEWER_SESSION_SECRET;  

  if (!sessionSecret || !token) {
    return false;
  }

  try {
    const [payload, providedSignature] =
      String(token).split(".");

    if (!payload || !providedSignature) {
      return false;
    }

    const expectedSignature = crypto
      .createHmac("sha256", sessionSecret)
      .update(payload)
      .digest("hex");

    const providedBuffer =
      Buffer.from(providedSignature, "hex");

    const expectedBuffer =
      Buffer.from(expectedSignature, "hex");

    if (
      providedBuffer.length !==
        expectedBuffer.length ||
      !crypto.timingSafeEqual(
        providedBuffer,
        expectedBuffer
      )
    ) {
      return false;
    }

    const sessionData = JSON.parse(
      Buffer.from(
        payload,
        "base64url"
      ).toString("utf8")
    );

    return (
      Number.isFinite(sessionData.exp) &&
      sessionData.exp > Date.now() &&
      sessionData.role === "ZOOM_REVIEWER"
    );
  } catch {
    return false;
  }
}

// ============================================================
// MYZOOM BACKEND AUTHENTICATION
// ============================================================

const MYZOOM_SESSION_TTL_MS = 24 * 60 * 60 * 1000; // 24 hours

const MYZOOM_PERMISSIONS = Object.freeze({
  guest: Object.freeze({
    canScheduleInterview: true,
    canCreateMeeting: false,
    canViewMeetings: false,
    canViewRecordings: false,
    canDeleteMeetings: false,
    canDeleteRecordings: false,
  }),

  // Keep "journalist" as the internal technical role name.
  // Public-facing UI will display "Court Correspondent".
  journalist: Object.freeze({
    canScheduleInterview: false,
    canCreateMeeting: true,
    canViewMeetings: false,
    canViewRecordings: false,
    canDeleteMeetings: false,
    canDeleteRecordings: false,
  }),

  admin: Object.freeze({
    canScheduleInterview: true,
    canCreateMeeting: true,
    canViewMeetings: true,
    canViewRecordings: true,
    canDeleteMeetings: true,
    canDeleteRecordings: true,
  }),
});

function secureStringEquals(leftValue, rightValue) {
  const left = Buffer.from(String(leftValue ?? ""), "utf8");
  const right = Buffer.from(String(rightValue ?? ""), "utf8");

  if (left.length !== right.length) {
    return false;
  }

  return crypto.timingSafeEqual(left, right);
}

function getMyZoomRoleForPin(pin) {
  const candidatePin = String(pin ?? "").trim();

  if (!candidatePin) {
    return null;
  }

  const configuredPins = [
    ["guest", String(process.env.MYZOOM_GUEST_PIN ?? "").trim()],
    ["journalist", String(process.env.MYZOOM_JOURNALIST_PIN ?? "").trim()],
    ["admin", String(process.env.MYZOOM_ADMIN_PIN ?? "").trim()],
  ];

  for (const [role, configuredPin] of configuredPins) {
    if (
      configuredPin &&
      secureStringEquals(candidatePin, configuredPin)
    ) {
      return role;
    }
  }

  return null;
}

function getMyZoomPermissions(role) {
  return MYZOOM_PERMISSIONS[role] || null;
}

function createMyZoomSessionToken(role) {
  const sessionSecret = process.env.MYZOOM_SESSION_SECRET;

  if (!sessionSecret) {
    throw new Error("MYZOOM_SESSION_SECRET is not configured");
  }

  if (!MYZOOM_PERMISSIONS[role]) {
    throw new Error("Invalid MyZoom role");
  }

  const expiresAt = Date.now() + MYZOOM_SESSION_TTL_MS;

  const payload = Buffer.from(
    JSON.stringify({
      role,
      exp: expiresAt,
      nonce: crypto.randomBytes(16).toString("hex"),
    })
  ).toString("base64url");

  const signature = crypto
    .createHmac("sha256", sessionSecret)
    .update(payload)
    .digest("base64url");

  return {
    token: `${payload}.${signature}`,
    expiresAt,
  };
}

function verifyMyZoomSessionToken(token) {
  try {
    const sessionSecret = process.env.MYZOOM_SESSION_SECRET;

    if (!sessionSecret) {
      return null;
    }

    const tokenText = String(token ?? "").trim();
    const parts = tokenText.split(".");

    if (parts.length !== 2) {
      return null;
    }

    const [payloadPart, signaturePart] = parts;

    const expectedSignature = crypto
      .createHmac("sha256", sessionSecret)
      .update(payloadPart)
      .digest();

    const suppliedSignature = Buffer.from(signaturePart, "base64url");

    if (
      expectedSignature.length !== suppliedSignature.length ||
      !crypto.timingSafeEqual(expectedSignature, suppliedSignature)
    ) {
      return null;
    }

    const payload = JSON.parse(
      Buffer.from(payloadPart, "base64url").toString("utf8")
    );

    const role = String(payload?.role ?? "");
    const expiresAt = Number(payload?.exp);

    if (!MYZOOM_PERMISSIONS[role]) {
      return null;
    }

    if (!Number.isFinite(expiresAt) || expiresAt <= Date.now()) {
      return null;
    }

    return {
      role,
      expiresAt,
      permissions: getMyZoomPermissions(role),
    };
  } catch {
    return null;
  }
}

function getMyZoomBearerToken(req) {
  const authorization = String(req.headers.authorization ?? "").trim();

  if (!authorization.toLowerCase().startsWith("bearer ")) {
    return "";
  }

  return authorization.slice(7).trim();
}

function requireMyZoomSession(requiredPermission = null) {
  return (req, res, next) => {
    const token = getMyZoomBearerToken(req);
    const session = verifyMyZoomSessionToken(token);

    if (!session) {
      return res.status(401).json({
        success: false,
        error: "MyZoom authentication required.",
      });
    }

    if (
      requiredPermission &&
      session.permissions?.[requiredPermission] !== true
    ) {
      return res.status(403).json({
        success: false,
        error: "You do not have permission to perform this action.",
      });
    }

    req.myZoomSession = session;
    next();
  };
}

function requireZoomReviewerToken(req, res, next) {
  const cookieHeader = String(
    req.headers.cookie || ""
  );

  const sessionCookie = cookieHeader
    .split(";")
    .map((part) => part.trim())
    .find((part) =>
      part.startsWith("zoom_reviewer_session=")
    );

  const sessionToken = sessionCookie
    ? decodeURIComponent(
        sessionCookie.slice(
          "zoom_reviewer_session=".length
        )
      )
    : "";

  if (
    sessionToken &&
    verifyZoomReviewerSessionToken(sessionToken)
  ) {
    return next();
  }

  return res.status(401).json({
    success: false,
    error: "Reviewer authentication required",
  });
}

function hasValidZoomReviewerSession(req) {
  const cookieHeader = String(
    req.headers.cookie || ""
  );

  const sessionCookie = cookieHeader
    .split(";")
    .map((part) => part.trim())
    .find((part) =>
      part.startsWith("zoom_reviewer_session=")
    );

  if (!sessionCookie) {
    return false;
  }

  const sessionToken = decodeURIComponent(
    sessionCookie.slice(
      "zoom_reviewer_session=".length
    )
  );

  return verifyZoomReviewerSessionToken(
    sessionToken
  );
}

function requireAdminToken(req, res, next) {
  const cookieHeader = String(req.headers.cookie || "");

  const sessionCookie = cookieHeader
    .split(";")
    .map((part) => part.trim())
    .find((part) => part.startsWith("court_admin_session="));

  const sessionToken = sessionCookie
    ? decodeURIComponent(
        sessionCookie.slice("court_admin_session=".length)
      )
    : "";

  // Preferred method: short-lived HttpOnly admin session cookie
  if (sessionToken && verifyAdminSessionToken(sessionToken)) {
    return next();
  }

  // Backward-compatible fallback: existing permanent x-admin-token header
  const providedToken = req.headers["x-admin-token"];
  const expectedToken = process.env.ADMIN_API_TOKEN;

  if (!expectedToken) {
    console.error("❌ ADMIN_API_TOKEN is not configured");
    return res.status(500).json({
      success: false,
      error: "Admin security token is not configured",
    });
  }

  if (!providedToken || providedToken !== expectedToken) {
    return res.status(401).json({
      success: false,
      error: "Unauthorized",
    });
  }

  next();
}

async function queryWixCollection(collectionId) {
  const apiKey = process.env.WIX_API_KEY;
  const siteId = process.env.WIX_SITE_ID;

  if (!apiKey || !siteId) {
    throw new Error("WIX_API_KEY or WIX_SITE_ID is not configured");
  }

  const response = await fetch(
    "https://www.wixapis.com/wix-data/v2/items/query",
    {
      method: "POST",
      headers: {
        Authorization: apiKey,
        "wix-site-id": siteId,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        dataCollectionId: collectionId,
        query: {
          paging: {
            limit: 1000,
            offset: 0,
          },
        },
        consistentRead: true,
      }),
    }
  );

  const responseText = await response.text();

  let result;
  try {
    result = responseText ? JSON.parse(responseText) : {};
  } catch {
    result = {};
  }

  if (!response.ok) {
    console.error(
      `Wix Data query failed for ${collectionId}:`,
      response.status,
      responseText
    );

    throw new Error(
      `Wix Data query failed for ${collectionId} (${response.status})`
    );
  }

  return (result.dataItems || []).map((item) => ({
    ...(item.data || {}),
    _id: item.data?._id || item.id,
  }));
}

const app = express();
const courtStudyWorkflowGate =
  createCourtStudyWorkflowGate();

function logCourtStudySchedulingDiagnostic(fields) {
  const reportFailure = () => {
    try {
      const result = process.emitWarning(
        "Community study scheduling diagnostic unavailable."
      );
      if (result && typeof result.then === "function") {
        Promise.resolve(result).catch(() => {});
      }
    } catch {
      // Logging failures must not change the study operation.
    }
  };

  try {
    const result = console.error(
      "Community study scheduling diagnostic",
      createCourtStudySchedulingDiagnostic(fields)
    );
    if (result && typeof result.then === "function") {
      Promise.resolve(result).catch(reportFailure);
    }
  } catch {
    reportFailure();
  }
}

app.disable("x-powered-by");

function sendCourtStudyWorkflowGateResponse(res, decision) {
  res.set("Cache-Control", "no-store");

  if (decision.reason === "REQUEST_NOT_ALLOWLISTED") {
    return res.status(403).type("text/plain").send(
      "This study is not included in the authorized controlled test. If a previous attempt may have created a meeting or sent an invitation, do not retry; contact Court staff for reconciliation. Otherwise restart securely after the test window."
    );
  }

  res.set("Retry-After", "60");
  return res.status(503).type("text/plain").send(
    "Study setup is temporarily unavailable. This attempt was not admitted. If a previous attempt may have created a meeting or sent an invitation, do not retry; Court staff must reconcile it first. Otherwise restart securely when study setup resumes."
  );
}

function decodeCourtStudyOAuthCallbackState(rawState) {
  if (typeof rawState !== "string" || !rawState.trim()) {
    return { kind: "AMBIGUOUS" };
  }

  try {
    const state = JSON.parse(
      Buffer.from(rawState, "base64url").toString("utf8")
    );
    return classifyCourtStudyOAuthCallbackState(state);
  } catch {
    return { kind: "AMBIGUOUS" };
  }
}

function getWorkflowRequestId(req, source) {
  if (source === "params.requestId") {
    return String(req.params?.requestId || "").trim();
  }

  if (source === "params.id") {
    return String(req.params?.id || "").trim();
  }

  if (source === "body.requestId") {
    return String(req.body?.requestId || "").trim();
  }

  return "";
}

function withCourtStudyWorkflowGate(handler) {
  return async (req, res, next) => {
    const route = getCourtStudyWorkflowRoute(
      req.method,
      req.route?.path
    );

    if (!route) {
      return handler(req, res, next);
    }

    if (route.trackingOnly) {
      let result;

      try {
        result = await courtStudyWorkflowGate.runTracked(
          () => handler(req, res, next)
        );
      } catch (error) {
        return next(error);
      }

      if (!result.admitted) {
        return res.status(503).json({
          success: false,
          error:
            "The server is draining. Retry reconciliation after service is available.",
        });
      }

      return result.value;
    }

    let requestId = "";

    if (route.sharedOAuthCallback) {
      const callbackClassification =
        decodeCourtStudyOAuthCallbackState(req.query?.state);

      if (callbackClassification.kind === "UNRELATED") {
        return handler(req, res, next);
      }

      if (callbackClassification.kind !== "STUDY") {
        return res.status(400).type("text/plain").send(
          "Zoom authorization could not be safely matched to an eligible study. No authorization changes were made. Restart from the current study approval information or contact Court staff."
        );
      }

      requestId = callbackClassification.requestId;
    } else {
      requestId = getWorkflowRequestId(
        req,
        route.requestIdSource
      );

      if (route.lookupCommunityRequest && requestId) {
        let request;

        try {
          request =
            await prisma.courtStudyRequest.findUnique({
              where: {
                id: requestId,
              },
              select: {
                meetingFormat: true,
              },
            });
        } catch (error) {
          console.error("Court Study workflow gate lookup failed", {
            stage: "gate_request_lookup",
            code: error?.code || "GATE_LOOKUP_FAILED",
          });
          return res.status(503).type("text/plain").send(
            "Study eligibility could not be verified, so this setup operation was not admitted. If a previous attempt may have created a meeting or sent an invitation, do not retry; contact Court staff for reconciliation."
          );
        }

        if (
          !request ||
          !isCommunityHostedStudyRequest(request)
        ) {
          return handler(req, res, next);
        }
      }
    }

    let result;

    try {
      result = await courtStudyWorkflowGate.run(
        requestId,
        () => handler(req, res, next)
      );
    } catch (error) {
      return next(error);
    }

    if (!result.admitted) {
      return sendCourtStudyWorkflowGateResponse(res, result);
    }

    return result.value;
  };
}

app.use((req, res, next) => {
  res.setHeader(
    "Strict-Transport-Security",
    "max-age=31536000; includeSubDomains"
  );
  res.setHeader("X-Content-Type-Options", "nosniff");
  next();
});

function isStructuredBookExcerptPath(path) {
  return /^\/api\/book-study\/(?:participant-)?excerpt(?:\/|$)/i.test(path);
}

app.use((req, res, next) => {
  if (isStructuredBookExcerptPath(req.path)) {
    res.set("Cache-Control", "no-store");
    res.set("Referrer-Policy", "no-referrer");
  }
  next();
});

app.use((req, res, next) => {
  if (req.path.replace(/\/+$/, "") === MEMBER_PORTAL_PATH) {
    res.setHeader("Cache-Control", "no-store");
  }
  next();
});

const apiRateLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: 300,
  standardHeaders: "draft-8",
  legacyHeaders: false,
  keyGenerator: (req) => {
    const forwardedFor = req.headers["x-forwarded-for"];
    const forwardedValue = Array.isArray(forwardedFor)
      ? forwardedFor[0]
      : forwardedFor;

    const clientIp =
      String(forwardedValue || "")
        .split(",")[0]
        .trim() || req.ip;

    return ipKeyGenerator(clientIp);
  },
  skip: (req) =>
  req.method === "OPTIONS" ||
  req.path === "/" ||
  req.path === "/health" ||
  req.path === "/api/health",
  message: {
    success: false,
    error: "Too many requests. Please try again later.",
  },
});



const allowedCorsOrigins = [
  "https://courtofcompassion.com",
  "https://www.courtofcompassion.com",
  "https://api.courtofcompassion.com",
];

app.use(cors({
  origin(origin, callback) {
    // Allow requests with no origin (e.g. server-to-server, curl)
    if (!origin) return callback(null, true);

    // Allow the two exact Court of Compassion hostnames
    if (allowedCorsOrigins.includes(origin)) return callback(null, true);

   // Allow HTTPS Wix Vibe preview hostnames
    try {
      const parsed = new URL(origin);
      const isHttps = parsed.protocol === "https:";
      const hostname = parsed.hostname.toLowerCase();
      const isWixVibe =
  isHttps &&
  (hostname.endsWith(".wix-vibe.com") ||
    hostname.endsWith(".wix-vibe-site.com"));

      if (isWixVibe) return callback(null, true);
    } catch (err) {
      // Invalid origin falls through to rejection
    }

    return callback(new Error("Not allowed by CORS"));
  },

  methods: ["GET", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"],

  allowedHeaders: ["Content-Type", "Authorization", "x-admin-token"],

  credentials: true,
}));

app.use(apiRateLimiter);

function parseDateTimeInTimeZone(value, timeZone) {
  const dateTimeText = String(value || "").trim();
  const zone = String(timeZone || "").trim();

  if (!dateTimeText || !zone) {
    return new Date(NaN);
  }

  // Respect values that already contain UTC or an explicit offset.
  if (/[zZ]$|[+-]\d{2}:\d{2}$/.test(dateTimeText)) {
    return new Date(dateTimeText);
  }

  const match = dateTimeText.match(
    /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::(\d{2}))?$/
  );

  if (!match) {
    return new Date(NaN);
  }

  const desired = {
    year: Number(match[1]),
    month: Number(match[2]),
    day: Number(match[3]),
    hour: Number(match[4]),
    minute: Number(match[5]),
    second: Number(match[6] || 0),
  };

  let formatter;

  try {
    formatter = new Intl.DateTimeFormat("en-US", {
      timeZone: zone,
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
      hourCycle: "h23",
    });
  } catch {
    return new Date(NaN);
  }

  const getZonedParts = (date) => {
    const parts = {};

    for (const part of formatter.formatToParts(date)) {
      if (part.type !== "literal") {
        parts[part.type] = Number(part.value);
      }
    }

    return parts;
  };

  const desiredAsUtc = Date.UTC(
    desired.year,
    desired.month - 1,
    desired.day,
    desired.hour,
    desired.minute,
    desired.second
  );

  let utcMilliseconds = desiredAsUtc;

  // Adjust until the selected timezone renders the requested local time.
  for (let attempt = 0; attempt < 3; attempt += 1) {
    const rendered = getZonedParts(new Date(utcMilliseconds));

    const renderedAsUtc = Date.UTC(
      rendered.year,
      rendered.month - 1,
      rendered.day,
      rendered.hour,
      rendered.minute,
      rendered.second
    );

    const adjustment = desiredAsUtc - renderedAsUtc;
    utcMilliseconds += adjustment;

    if (adjustment === 0) {
      break;
    }
  }

  const result = new Date(utcMilliseconds);
  const finalParts = getZonedParts(result);

  const matchesRequestedTime =
    finalParts.year === desired.year &&
    finalParts.month === desired.month &&
    finalParts.day === desired.day &&
    finalParts.hour === desired.hour &&
    finalParts.minute === desired.minute &&
    finalParts.second === desired.second;

  return matchesRequestedTime ? result : new Date(NaN);
}

function getZoomEncryptionKey() {
  const secret = process.env.ZOOM_TOKEN_ENCRYPTION_KEY;

  if (!secret) {
    throw new Error("ZOOM_TOKEN_ENCRYPTION_KEY is not configured");
  }

  return crypto
    .createHash("sha256")
    .update(secret, "utf8")
    .digest();
}

function encryptZoomToken(token) {
  if (!token) {
    throw new Error("Cannot encrypt an empty Zoom token");
  }

  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv(
    "aes-256-gcm",
    getZoomEncryptionKey(),
    iv
  );

  const encrypted = Buffer.concat([
    cipher.update(String(token), "utf8"),
    cipher.final(),
  ]);

  const authTag = cipher.getAuthTag();

  return [
    iv.toString("base64url"),
    authTag.toString("base64url"),
    encrypted.toString("base64url"),
  ].join(".");
}

function decryptZoomToken(encryptedToken) {
  if (!encryptedToken) {
    throw new Error("Cannot decrypt an empty Zoom token");
  }

  const parts = String(encryptedToken).split(".");

  if (parts.length !== 3) {
    throw new Error("Invalid encrypted Zoom token format");
  }

  const [ivValue, authTagValue, encryptedValue] = parts;

  const decipher = crypto.createDecipheriv(
    "aes-256-gcm",
    getZoomEncryptionKey(),
    Buffer.from(ivValue, "base64url")
  );

  decipher.setAuthTag(Buffer.from(authTagValue, "base64url"));

  const decrypted = Buffer.concat([
    decipher.update(Buffer.from(encryptedValue, "base64url")),
    decipher.final(),
  ]);

  return decrypted.toString("utf8");
}

function hashZoomOAuthToken(token) {
  return crypto
    .createHash("sha256")
    .update(String(token), "utf8")
    .digest("hex");
}

async function getCourtStudyHostZoomAccessToken({
  churchContactId = null,
  organizerEmail = null,
  oauthEnvironment = "PRODUCTION",
} = {}) {
  const normalizedChurchContactId = churchContactId
    ? String(churchContactId).trim()
    : "";

  const normalizedOrganizerEmail = organizerEmail
    ? String(organizerEmail).trim().toLowerCase()
    : "";

  const normalizedOAuthEnvironment = String(
    oauthEnvironment || "PRODUCTION"
  )
    .trim()
    .toUpperCase();

  if (!normalizedChurchContactId && !normalizedOrganizerEmail) {
    throw new Error(
      "A church contact ID or organizer email is required"
    );
  }

  if (normalizedChurchContactId && normalizedOrganizerEmail) {
    throw new Error(
      "Use either a church contact ID or organizer email, not both"
    );
  }

  if (
    normalizedOAuthEnvironment !== "PRODUCTION" &&
    normalizedOAuthEnvironment !== "DEVELOPMENT"
  ) {
    throw new Error(
      "Invalid Zoom OAuth environment"
    );
  }

  const connectionWhere = normalizedChurchContactId
    ? {
        churchContactId_oauthEnvironment: {
          churchContactId: normalizedChurchContactId,
          oauthEnvironment: normalizedOAuthEnvironment,
        },
      }
    : {
        organizerEmail_oauthEnvironment: {
          organizerEmail: normalizedOrganizerEmail,
          oauthEnvironment: normalizedOAuthEnvironment,
        },
      };

  const connection =
    await prisma.churchContactZoomConnection.findUnique({
      where: connectionWhere,
    });

  if (!connection) {
    throw new Error(
      "This Court Study host has not connected a Zoom account"
    );
  }

  if (connection.status === "REVOKED") {
    throw new Error(
      "This Court Study host's Zoom authorization has been revoked"
    );
  }

  if (connection.status === "DISCONNECTED") {
    throw new Error(
      "This Court Study host's Zoom account is disconnected"
    );
  }

  const refreshThresholdMs = 60 * 1000;

  const tokenExpiresAtMs = new Date(
    connection.tokenExpiresAt
  ).getTime();

  /*
   * Reuse the saved access token while it remains valid for
   * more than 60 seconds.
   */
  if (
    Number.isFinite(tokenExpiresAtMs) &&
    Date.now() < tokenExpiresAtMs - refreshThresholdMs
  ) {
    return decryptZoomToken(
      connection.accessTokenEncrypted
    );
  }

  const refreshToken = decryptZoomToken(
    connection.refreshTokenEncrypted
  );

  const isDevelopmentOAuth =
  normalizedOAuthEnvironment === "DEVELOPMENT";

const clientId = isDevelopmentOAuth
  ? process.env.ZOOM_CONNECT_DEV_CLIENT_ID
  : process.env.ZOOM_CONNECT_CLIENT_ID;

const clientSecret = isDevelopmentOAuth
  ? process.env.ZOOM_CONNECT_DEV_CLIENT_SECRET
  : process.env.ZOOM_CONNECT_CLIENT_SECRET;

if (!clientId || !clientSecret) {
  throw new Error(
    `${normalizedOAuthEnvironment} Zoom Connect OAuth credentials are not configured`
  );
}

  const basicAuthorization = Buffer.from(
    `${clientId}:${clientSecret}`
  ).toString("base64");

  const refreshResponse = await fetch(
    "https://zoom.us/oauth/token",
    {
      method: "POST",
      headers: {
        Authorization: `Basic ${basicAuthorization}`,
        "Content-Type":
          "application/x-www-form-urlencoded",
      },
      body: new URLSearchParams({
        grant_type: "refresh_token",
        refresh_token: refreshToken,
      }),
    }
  );

  const refreshedTokens = await refreshResponse
    .json()
    .catch(() => ({}));

  if (!refreshResponse.ok) {
    await prisma.churchContactZoomConnection.update({
      where: connectionWhere,
      data: {
        status: "REAUTHORIZATION_REQUIRED",
      },
    });

    throw new Error(
      `Court Study host Zoom token refresh failed: ${
        refreshedTokens.reason ||
        refreshedTokens.message ||
        JSON.stringify(refreshedTokens)
      }`
    );
  }

  if (
    !refreshedTokens.access_token ||
    !refreshedTokens.refresh_token
  ) {
    throw new Error(
      "Zoom did not return the required refreshed tokens"
    );
  }

  const expiresInSeconds = Number(
    refreshedTokens.expires_in || 3600
  );

  const newExpiration = new Date(
    Date.now() + expiresInSeconds * 1000
  );

  await prisma.churchContactZoomConnection.update({
    where: connectionWhere,
    data: {
      accessTokenEncrypted: encryptZoomToken(
        refreshedTokens.access_token
      ),
      refreshTokenEncrypted: encryptZoomToken(
        refreshedTokens.refresh_token
      ),
      tokenExpiresAt: newExpiration,
      authorizedScopes:
        refreshedTokens.scope ||
        connection.authorizedScopes,
      status: "CONNECTED",
      disconnectedAt: null,
    },
  });

  return refreshedTokens.access_token;
}

async function isActiveSubscriberEmail(email) {
  const normalizedEmail = String(email || "")
    .trim()
    .toLowerCase();

  if (!normalizedEmail) {
    return false;
  }

  const subscription = await prisma.subscription.findUnique({
    where: {
      email: normalizedEmail,
    },
    select: {
      status: true,
      currentPeriodEnd: true,
    },
  });

  if (!subscription) {
    return false;
  }

  const normalizedStatus = String(subscription.status || "")
    .trim()
    .toUpperCase();

  if (normalizedStatus !== "ACTIVE") {
    return false;
  }

  if (
    subscription.currentPeriodEnd &&
    subscription.currentPeriodEnd.getTime() <= Date.now()
  ) {
    return false;
  }

  return true;
}

/*
 * Backward-compatible wrapper for the existing pastor/church
 * workflow while the remaining Court Study routes are migrated.
 */
async function getChurchContactZoomAccessToken(churchContactId) {
  return getCourtStudyHostZoomAccessToken({
    churchContactId,
  });
}

// ============================================================
// COURT CORRESPONDENT ADMIN — WIX CMS READ ROUTES
// ============================================================

app.get(
  "/api/admin/journalist-applications",
  requireAdminToken,
  async (req, res) => {
    try {
      const applications = await queryWixCollection(
        "journalistapplications"
      );

      return res.status(200).json({
        applications,
      });
    } catch (error) {
      console.error(
        "COURT CORRESPONDENT APPLICATIONS FETCH ERROR:",
        error
      );

      return res.status(502).json({
        success: false,
        error: "Unable to retrieve Court Correspondent applications.",
      });
    }
  }
);

app.get(
  "/api/admin/journalist-profiles",
  requireAdminToken,
  async (req, res) => {
    try {
      const profiles = await queryWixCollection("journalists");

      return res.status(200).json({
        profiles,
      });
    } catch (error) {
      console.error(
        "COURT CORRESPONDENT PROFILES FETCH ERROR:",
        error
      );

      return res.status(502).json({
        success: false,
        error: "Unable to retrieve Court Correspondent profiles.",
      });
    }
  }
);

// Approve a journalist application and create journalist profile if needed
app.post(
  "/api/admin/journalist-applications/:id/approve",
  requireAdminToken,
  async (req, res) => {
    try {
      const applicationId = String(req.params.id || "").trim();

      if (!applicationId) {
        return res.status(400).json({
          success: false,
          error: "Application ID is required",
        });
      }

      const apiKey = process.env.WIX_API_KEY;
      const siteId = process.env.WIX_SITE_ID;

      if (!apiKey || !siteId) {
        console.error("❌ WIX_API_KEY or WIX_SITE_ID is not configured");
        return res.status(500).json({
          success: false,
          error: "Wix configuration is missing",
        });
      }

      // A. Query journalistapplications and find the specific application
      let applications = [];
      try {
        applications = await queryWixCollection(
          "journalistapplications"
        );
      } catch (err) {
        console.error(
          "❌ Failed to query journalistapplications:",
          err
        );
        return res.status(502).json({
          success: false,
          error: "Unable to retrieve applications from Wix",
        });
      }

      // B. Return 404 if application does not exist
      const application = applications.find(
        (app) => app._id === applicationId
      );

      if (!application) {
        return res.status(404).json({
          success: false,
          error: "Application not found",
        });
      }

      // C. Normalize the application's email with trim().toLowerCase()
      const normalizedEmail = (
        application.email || ""
      )
        .trim()
        .toLowerCase();

      // D. If normalized email is empty, return an error and do not approve
      if (!normalizedEmail) {
        return res.status(400).json({
          success: false,
          error:
            "Application email is required before approval",
        });
      }

      // E. Query "journalists"
      let existingProfiles = [];
      try {
        existingProfiles = await queryWixCollection(
          "journalists"
        );
      } catch (err) {
        console.error(
          "❌ Failed to query journalists:",
          err
        );
        return res.status(502).json({
          success: false,
          error: "Unable to retrieve journalist profiles from Wix",
        });
      }

      // F. Check for an existing profile using normalized lowercase email
      const duplicateProfile = existingProfiles.find(
        (profile) =>
          (profile.email || "")
            .trim()
            .toLowerCase() === normalizedEmail
      );

      let createdProfileId = null;

      // G. If no matching profile exists, create the profile FIRST
      if (!duplicateProfile) {
        const fullName = `${
          application.firstName || ""
        } ${application.lastName || ""}`.trim();

        const profileData = {
          fullName,
          title: "Court Correspondent",
          email: normalizedEmail,
          bio: application.bio || "",
          hideFromPublicDirectory: true,
        };

        // Only include website if portfolioLink has a value
        if (application.portfolioLink) {
          profileData.website = application.portfolioLink;
        }

        // Only include resumeUrl if resumeLink has a value
        if (application.resumeLink) {
          profileData.resumeUrl = application.resumeLink;
        }

        const insertUrl =
          "https://www.wixapis.com/wix-data/v2/items";

        const insertBody = {
          dataCollectionId: "journalists",
          dataItem: {
            data: profileData,
          },
        };

        try {
          const insertRes = await fetch(insertUrl, {
            method: "POST",
            headers: {
              Authorization: apiKey,
              "wix-site-id": siteId,
              "Content-Type": "application/json",
            },
            body: JSON.stringify(insertBody),
          });

          if (!insertRes.ok) {
            const text = await insertRes.text().catch(() => "");
            console.error(
              "❌ WIX POST journalist profile failed:",
              insertRes.status,
              text
            );

            // If profile creation fails, do NOT mark application Approved
            return res.status(502).json({
              success: false,
              error:
                "Failed to create journalist profile on Wix",
            });
          }

          let insertResponseBody = null;
          try {
            const insertText = await insertRes.text();
            insertResponseBody = insertText
              ? JSON.parse(insertText)
              : null;
          } catch {
            insertResponseBody = null;
          }

          createdProfileId =
            insertResponseBody?.dataItem?.id || null;

          console.log(
            "✅ Created journalist profile for email:",
            normalizedEmail,
            "Profile ID:",
            createdProfileId
          );
        } catch (err) {
          console.error(
            "❌ Error creating journalist profile:",
            err
          );

          // If profile creation fails, do NOT mark application Approved
          return res.status(500).json({
            success: false,
            error: String(err),
          });
        }
      } else {
        // If matching profile exists, do not create another profile
        console.log(
          `ℹ️  Journalist profile already exists for email: ${normalizedEmail}`
        );
      }

      // H. Only after profile exists or was created,
      // PATCH applicationStatus to "Approved"
      const patchUrl = `https://www.wixapis.com/wix-data/v2/items/${encodeURIComponent(
        applicationId
      )}`;

      const patchBody = {
        dataCollectionId: "journalistapplications",
        patch: {
          dataItemId: applicationId,
          fieldModifications: [
            {
              fieldPath: "applicationStatus",
              action: "SET_FIELD",
              setFieldOptions: {
                value: "Approved",
              },
            },
          ],
        },
      };

      // Record the original approval decision time only once
if (!application.decisionDate) {
  patchBody.patch.fieldModifications.push({
    fieldPath: "decisionDate",
    action: "SET_FIELD",
    setFieldOptions: {
      value: new Date().toISOString(),
    },
  });
}
      
      const patchRes = await fetch(patchUrl, {
        method: "PATCH",
        headers: {
          Authorization: apiKey,
          "wix-site-id": siteId,
          "Content-Type": "application/json",
        },
        body: JSON.stringify(patchBody),
      });

      if (patchRes.status === 404) {
        return res.status(404).json({
          success: false,
          error: "Application not found",
        });
      }

      if (!patchRes.ok) {
        const text = await patchRes.text().catch(() => "");
        console.error(
          "❌ WIX PATCH journalistapplication failed:",
          patchRes.status,
          text
        );

        return res.status(502).json({
          success: false,
          error: "Failed to update application on Wix",
        });
      }

      let patchResponseBody = null;
      try {
        const text = await patchRes.text();
        patchResponseBody = text ? JSON.parse(text) : null;
      } catch {
        patchResponseBody = null;
      }

          // ------------------------------------------------------------
    // COURT CORRESPONDENT — ADMIN APPROVAL NOTIFICATION
    // ------------------------------------------------------------
    const shouldSendAdminNotification =
      application.adminNotificationStatus !== "Approved" ||
      !application.adminNotificationSentAt;

    if (shouldSendAdminNotification) {
      const adminEmail = String(
        process.env.ADMIN_EMAIL ||
          process.env.GMAIL_USER ||
          ""
      ).trim();

      if (!adminEmail) {
        console.error(
          "⚠️ Court Correspondent approval admin notification skipped: admin email is not configured"
        );
      } else {
        try {
          const applicantName =
            `${String(application.firstName || "").trim()} ${String(
              application.lastName || ""
            ).trim()}`.trim() || "Unknown applicant";

          const applicantEmail =
            String(application.email || "").trim() || "Not provided";

          const adminNotificationSentAt = new Date().toISOString();

          const decisionTimestamp =
            String(application.decisionDate || "").trim() ||
            adminNotificationSentAt;

          const adminSubject =
            `Court Correspondent application approved — ${applicantName}`;

          const adminBody = [
            "A Court Correspondent application has been approved.",
            "",
            `Applicant: ${applicantName}`,
            `Email: ${applicantEmail}`,
            "Status: Approved",
            `Decision timestamp: ${decisionTimestamp}`,
            `Application ID: ${applicationId}`,
          ].join("\n");

          await sendEmail(
            adminEmail,
            adminSubject,
            adminBody
          );

          const notificationAuditUrl =
            `https://www.wixapis.com/wix-data/v2/items/${encodeURIComponent(
              applicationId
            )}`;

          const notificationAuditBody = {
            dataCollectionId: "journalistapplications",
            patch: {
              dataItemId: applicationId,
              fieldModifications: [
                {
                  fieldPath: "adminNotificationSentAt",
                  action: "SET_FIELD",
                  setFieldOptions: {
                    value: adminNotificationSentAt,
                  },
                },
                {
                  fieldPath: "adminNotificationStatus",
                  action: "SET_FIELD",
                  setFieldOptions: {
                    value: "Approved",
                  },
                },
              ],
            },
          };

          const notificationAuditRes = await fetch(
            notificationAuditUrl,
            {
              method: "PATCH",
              headers: {
                Authorization: apiKey,
                "wix-site-id": siteId,
                "Content-Type": "application/json",
              },
              body: JSON.stringify(notificationAuditBody),
            }
          );

          if (!notificationAuditRes.ok) {
            const auditErrorText =
              await notificationAuditRes.text().catch(() => "");

            console.error(
              "⚠️ Approval admin notification email sent, but audit save failed:",
              notificationAuditRes.status,
              auditErrorText
            );
          } else {
            console.log(
              "✅ Court Correspondent approval admin notification sent:",
              applicationId
            );
          }
        } catch (notificationErr) {
          console.error(
            "⚠️ Court Correspondent approval succeeded, but admin notification failed:",
            notificationErr
          );
        }
      }
    }
      
      return res.status(200).json({
        success: true,
        application: patchResponseBody,
        message: duplicateProfile
          ? "Application approved. Journalist profile already exists."
          : "Application approved. Journalist profile created.",
        profileCreated: !duplicateProfile,
        profileId: createdProfileId,
      });
    } catch (err) {
      console.error(
        "❌ POST /api/admin/journalist-applications/:id/approve error:",
        err
      );
      return res.status(500).json({
        success: false,
        error: String(err),
      });
    }
  }
);

// ============================================================
// COURT CORRESPONDENT ADMIN — REJECT APPLICATION
// ============================================================

app.post(
  "/api/admin/journalist-applications/:id/reject",
  requireAdminToken,
  async (req, res) => {
    try {
      const applicationId = String(req.params.id || "").trim();

      if (!applicationId) {
        return res.status(400).json({
          success: false,
          error: "Application ID is required",
        });
      }

      const apiKey = process.env.WIX_API_KEY;
      const siteId = process.env.WIX_SITE_ID;

      if (!apiKey || !siteId) {
        console.error("❌ WIX_API_KEY or WIX_SITE_ID is not configured");
        return res.status(500).json({
          success: false,
          error: "Wix configuration is missing",
        });
      }

      // A. Query journalistapplications and find the specific application
      let applications = [];
      try {
        applications = await queryWixCollection(
          "journalistapplications"
        );
      } catch (err) {
        console.error(
          "❌ Failed to query journalistapplications:",
          err
        );
        return res.status(502).json({
          success: false,
          error: "Unable to retrieve applications from Wix",
        });
      }

      // B. Return 404 if application does not exist
      const application = applications.find(
        (app) => app._id === applicationId
      );

      if (!application) {
        return res.status(404).json({
          success: false,
          error: "Application not found",
        });
      }

      // C. PATCH applicationStatus to "Rejected"
      const patchUrl =
        `https://www.wixapis.com/wix-data/v2/items/${encodeURIComponent(
          applicationId
        )}`;

      const patchBody = {
        dataCollectionId: "journalistapplications",
        patch: {
          dataItemId: applicationId,
          fieldModifications: [
            {
              fieldPath: "applicationStatus",
              action: "SET_FIELD",
              setFieldOptions: {
                value: "Rejected",
              },
            },
          ],
        },
      };

      // Record the original decision time only once
      if (!application.decisionDate) {
        patchBody.patch.fieldModifications.push({
          fieldPath: "decisionDate",
          action: "SET_FIELD",
          setFieldOptions: {
            value: new Date().toISOString(),
          },
        });
      }

      const patchRes = await fetch(patchUrl, {
        method: "PATCH",
        headers: {
          Authorization: apiKey,
          "wix-site-id": siteId,
          "Content-Type": "application/json",
        },
        body: JSON.stringify(patchBody),
      });

      if (patchRes.status === 404) {
        return res.status(404).json({
          success: false,
          error: "Application not found",
        });
      }

      if (!patchRes.ok) {
        const text = await patchRes.text().catch(() => "");
        console.error(
          "❌ WIX PATCH rejected journalistapplication failed:",
          patchRes.status,
          text
        );

        return res.status(502).json({
          success: false,
          error: "Failed to reject application on Wix",
        });
      }

      let patchResponseBody = null;
      try {
        const text = await patchRes.text();
        patchResponseBody = text ? JSON.parse(text) : null;
      } catch {
        patchResponseBody = null;
      }

    // ------------------------------------------------------------
    // COURT CORRESPONDENT — ADMIN REJECTION NOTIFICATION
    // ------------------------------------------------------------
    const shouldSendAdminNotification =
      application.adminNotificationStatus !== "Rejected" ||
      !application.adminNotificationSentAt;

    if (shouldSendAdminNotification) {
      const adminEmail = String(
        process.env.ADMIN_EMAIL ||
          process.env.GMAIL_USER ||
          ""
      ).trim();

      if (!adminEmail) {
        console.error(
          "⚠️ Court Correspondent rejection admin notification skipped: admin email is not configured"
        );
      } else {
        try {
          const applicantName =
            `${String(application.firstName || "").trim()} ${String(
              application.lastName || ""
            ).trim()}`.trim() || "Unknown applicant";

          const applicantEmail =
            String(application.email || "").trim() || "Not provided";

          const adminNotificationSentAt = new Date().toISOString();

          const decisionTimestamp =
            String(application.decisionDate || "").trim() ||
            adminNotificationSentAt;

          const adminSubject =
            `Court Correspondent application rejected — ${applicantName}`;

          const adminBody = [
            "A Court Correspondent application has been rejected.",
            "",
            `Applicant: ${applicantName}`,
            `Email: ${applicantEmail}`,
            "Status: Rejected",
            `Decision timestamp: ${decisionTimestamp}`,
            `Application ID: ${applicationId}`,
          ].join("\n");

          await sendEmail(
            adminEmail,
            adminSubject,
            adminBody
          );

          const notificationAuditUrl =
            `https://www.wixapis.com/wix-data/v2/items/${encodeURIComponent(
              applicationId
            )}`;

          const notificationAuditBody = {
            dataCollectionId: "journalistapplications",
            patch: {
              dataItemId: applicationId,
              fieldModifications: [
                {
                  fieldPath: "adminNotificationSentAt",
                  action: "SET_FIELD",
                  setFieldOptions: {
                    value: adminNotificationSentAt,
                  },
                },
                {
                  fieldPath: "adminNotificationStatus",
                  action: "SET_FIELD",
                  setFieldOptions: {
                    value: "Rejected",
                  },
                },
              ],
            },
          };

          const notificationAuditRes = await fetch(
            notificationAuditUrl,
            {
              method: "PATCH",
              headers: {
                Authorization: apiKey,
                "wix-site-id": siteId,
                "Content-Type": "application/json",
              },
              body: JSON.stringify(notificationAuditBody),
            }
          );

          if (!notificationAuditRes.ok) {
            const auditErrorText =
              await notificationAuditRes.text().catch(() => "");

            console.error(
              "⚠️ Rejection admin notification email sent, but audit save failed:",
              notificationAuditRes.status,
              auditErrorText
            );
          } else {
            console.log(
              "✅ Court Correspondent rejection admin notification sent:",
              applicationId
            );
          }
        } catch (notificationErr) {
          console.error(
            "⚠️ Court Correspondent rejection succeeded, but admin notification failed:",
            notificationErr
          );
        }
      }
    }
      
      return res.status(200).json({
        success: true,
        application: patchResponseBody,
        message: "Application rejected.",
      });
    } catch (err) {
      console.error(
        "❌ POST /api/admin/journalist-applications/:id/reject error:",
        err
      );

      return res.status(500).json({
        success: false,
        error: String(err),
      });
    }
  }
);

// ============================================================
// COURT CORRESPONDENT ADMIN — DELETE APPLICATION
// ============================================================

app.delete(
  "/api/admin/journalist-applications/:id",
  requireAdminToken,
  async (req, res) => {
    try {
      const applicationId = String(req.params.id || "").trim();

      if (!applicationId) {
        return res.status(400).json({
          success: false,
          error: "Application ID is required",
        });
      }

      const apiKey = process.env.WIX_API_KEY;
      const siteId = process.env.WIX_SITE_ID;

      if (!apiKey || !siteId) {
        console.error("❌ WIX_API_KEY or WIX_SITE_ID is not configured");
        return res.status(500).json({
          success: false,
          error: "Wix configuration is missing",
        });
      }

      const deleteUrl =
  `https://www.wixapis.com/wix-data/v2/items/${encodeURIComponent(
    applicationId
  )}?dataCollectionId=${encodeURIComponent("journalistapplications")}`;

      const deleteRes = await fetch(deleteUrl, {
        method: "DELETE",
        headers: {
          Authorization: apiKey,
          "wix-site-id": siteId,
        },
      });

      if (deleteRes.status === 404) {
        return res.status(404).json({
          success: false,
          error: "Application not found",
        });
      }

      if (!deleteRes.ok) {
        const text = await deleteRes.text().catch(() => "");

        console.error(
          "❌ WIX DELETE journalistapplication failed:",
          deleteRes.status,
          text
        );

        return res.status(502).json({
          success: false,
          error: "Failed to delete application from Wix",
        });
      }

      console.log(
        "✅ Journalist application deleted:",
        applicationId
      );

      return res.status(200).json({
        success: true,
        message: "Application deleted successfully",
      });
    } catch (err) {
      console.error(
        "❌ DELETE /api/admin/journalist-applications/:id error:",
        err
      );

      return res.status(500).json({
        success: false,
        error: String(err),
      });
    }
  }
);


// ============================================================
// COURT CORRESPONDENT ADMIN — DELETE PROFILE
// ============================================================

app.delete(
  "/api/admin/journalist-profiles/:id",
  requireAdminToken,
  async (req, res) => {
    try {
      const profileId = String(req.params.id || "").trim();

      if (!profileId) {
        return res.status(400).json({
          success: false,
          error: "Profile ID is required",
        });
      }

      const apiKey = process.env.WIX_API_KEY;
      const siteId = process.env.WIX_SITE_ID;

      if (!apiKey || !siteId) {
        console.error("❌ WIX_API_KEY or WIX_SITE_ID is not configured");
        return res.status(500).json({
          success: false,
          error: "Wix configuration is missing",
        });
      }

      const deleteUrl =
  `https://www.wixapis.com/wix-data/v2/items/${encodeURIComponent(
    profileId
  )}?dataCollectionId=${encodeURIComponent("journalists")}`;

      const deleteRes = await fetch(deleteUrl, {
        method: "DELETE",
        headers: {
          Authorization: apiKey,
          "wix-site-id": siteId,
        },
      });

      if (deleteRes.status === 404) {
        return res.status(404).json({
          success: false,
          error: "Profile not found",
        });
      }

      if (!deleteRes.ok) {
        const text = await deleteRes.text().catch(() => "");

        console.error(
          "❌ WIX DELETE journalist profile failed:",
          deleteRes.status,
          text
        );

        return res.status(502).json({
          success: false,
          error: "Failed to delete profile from Wix",
        });
      }

      console.log(
        "✅ Journalist profile deleted:",
        profileId
      );

      return res.status(200).json({
        success: true,
        message: "Profile deleted successfully",
      });
    } catch (err) {
      console.error(
        "❌ DELETE /api/admin/journalist-profiles/:id error:",
        err
      );

      return res.status(500).json({
        success: false,
        error: String(err),
      });
    }
  }
);

// ============================================================
// COURT CORRESPONDENT ADMIN — SAVE ADMIN NOTES
// ============================================================

app.post(
  "/api/admin/journalist-applications/:id/notes",
  express.json(),
  requireAdminToken,
  async (req, res) => {
    try {
      const applicationId = String(req.params.id || "").trim();
      const adminNotes =
        typeof req.body?.adminNotes === "string"
          ? req.body.adminNotes
          : "";

      if (!applicationId) {
        return res.status(400).json({
          success: false,
          error: "Application ID is required",
        });
      }

      const apiKey = process.env.WIX_API_KEY;
      const siteId = process.env.WIX_SITE_ID;

      if (!apiKey || !siteId) {
        console.error("❌ WIX_API_KEY or WIX_SITE_ID is not configured");
        return res.status(500).json({
          success: false,
          error: "Wix configuration is missing",
        });
      }

      const patchUrl =
        `https://www.wixapis.com/wix-data/v2/items/${encodeURIComponent(
          applicationId
        )}`;

      const patchBody = {
        dataCollectionId: "journalistapplications",
        patch: {
          dataItemId: applicationId,
          fieldModifications: [
            {
              fieldPath: "adminNotes",
              action: "SET_FIELD",
              setFieldOptions: {
                value: adminNotes,
              },
            },
          ],
        },
      };

      const patchRes = await fetch(patchUrl, {
        method: "PATCH",
        headers: {
          Authorization: apiKey,
          "wix-site-id": siteId,
          "Content-Type": "application/json",
        },
        body: JSON.stringify(patchBody),
      });

      if (patchRes.status === 404) {
        return res.status(404).json({
          success: false,
          error: "Application not found",
        });
      }

      if (!patchRes.ok) {
        const text = await patchRes.text().catch(() => "");

        console.error(
          "❌ WIX PATCH adminNotes failed:",
          patchRes.status,
          text
        );

        return res.status(502).json({
          success: false,
          error: "Failed to save admin notes",
        });
      }

      return res.status(200).json({
        success: true,
        applicationId,
        adminNotes,
        message: "Admin notes saved successfully",
      });
    } catch (err) {
      console.error(
        "❌ POST /api/admin/journalist-applications/:id/notes error:",
        err
      );

      return res.status(500).json({
        success: false,
        error: String(err),
      });
    }
  }
);

// ============================================================
// COURT CORRESPONDENT ADMIN — APPEND ADMIN NOTE
// ============================================================

app.post(
  "/api/admin/journalist-applications/:id/notes/append",
  express.json(),
  requireAdminToken,
  async (req, res) => {
    try {
      const applicationId = String(req.params.id || "").trim();

      if (!applicationId) {
        return res.status(400).json({
          success: false,
          error: "Application ID is required",
        });
      }

      const requestBody =
        req.body && typeof req.body === "object" ? req.body : {};

      const bodyKeys = Object.keys(requestBody);

      if (
        bodyKeys.length !== 1 ||
        bodyKeys[0] !== "note" ||
        typeof requestBody.note !== "string"
      ) {
        return res.status(400).json({
          success: false,
          error: "Request body must contain only a note string",
        });
      }

      const trimmedNote = requestBody.note.trim();

      if (!trimmedNote) {
        return res.status(400).json({
          success: false,
          error: "Note is required",
        });
      }

      const apiKey = process.env.WIX_API_KEY;
      const siteId = process.env.WIX_SITE_ID;

      if (!apiKey || !siteId) {
        console.error("❌ WIX_API_KEY or WIX_SITE_ID is not configured");
        return res.status(500).json({
          success: false,
          error: "Wix configuration is missing",
        });
      }

      let applications = [];

      try {
        applications = await queryWixCollection(
          "journalistapplications"
        );
      } catch (err) {
        console.error(
          "❌ Failed to query journalistapplications for admin note append:",
          err
        );

        return res.status(502).json({
          success: false,
          error: "Unable to retrieve applications from Wix",
        });
      }

      const application = applications.find(
        (app) => app._id === applicationId
      );

      if (!application) {
        return res.status(404).json({
          success: false,
          error: "Application not found",
        });
      }

      const existingAdminNotes =
        typeof application.adminNotes === "string"
          ? application.adminNotes
          : "";

      const now = new Date();

      const datePart = new Intl.DateTimeFormat("en-US", {
        timeZone: "America/Los_Angeles",
        month: "short",
        day: "numeric",
        year: "numeric",
      }).format(now);

      const timePart = new Intl.DateTimeFormat("en-US", {
        timeZone: "America/Los_Angeles",
        hour: "numeric",
        minute: "2-digit",
        hour12: true,
      }).format(now);

      const timestamp = `${datePart} • ${timePart}`;

      const appendedNote =
        `[${timestamp}] Admin\n${trimmedNote}`;

      const nextAdminNotes = existingAdminNotes
        ? `${existingAdminNotes}\n\n${appendedNote}`
        : appendedNote;

      const patchUrl =
        `https://www.wixapis.com/wix-data/v2/items/${encodeURIComponent(
          applicationId
        )}`;

      const patchBody = {
        dataCollectionId: "journalistapplications",
        patch: {
          dataItemId: applicationId,
          fieldModifications: [
            {
              fieldPath: "adminNotes",
              action: "SET_FIELD",
              setFieldOptions: {
                value: nextAdminNotes,
              },
            },
          ],
        },
      };

      const patchRes = await fetch(patchUrl, {
        method: "PATCH",
        headers: {
          Authorization: apiKey,
          "wix-site-id": siteId,
          "Content-Type": "application/json",
        },
        body: JSON.stringify(patchBody),
      });

      if (patchRes.status === 404) {
        return res.status(404).json({
          success: false,
          error: "Application not found",
        });
      }

      if (!patchRes.ok) {
        const text = await patchRes.text().catch(() => "");

        console.error(
          "❌ WIX PATCH adminNotes append failed:",
          patchRes.status,
          text
        );

        return res.status(502).json({
          success: false,
          error: "Failed to append admin note in Wix",
        });
      }

      console.log(
        "✅ Admin note appended:",
        applicationId,
        timestamp
      );

      return res.status(200).json({
        success: true,
        applicationId,
        appendedNote,
        adminNotes: nextAdminNotes,
        message: "Admin note appended successfully",
      });
    } catch (err) {
      console.error(
        "❌ POST /api/admin/journalist-applications/:id/notes/append error:",
        err
      );

      return res.status(500).json({
        success: false,
        error: String(err),
      });
    }
  }
);

// ============================================================
// COURT STUDY MEETINGS — PASTOR ZOOM OAUTH
// ============================================================

app.get("/court-study/zoom/connect/:churchContactId", async (req, res) => {
  try {
    const churchContactId = String(req.params.churchContactId || "").trim();

    if (!churchContactId) {
      return res.status(400).json({
        success: false,
        error: "A church contact ID is required.",
      });
    }

    const churchContact = await prisma.churchContact.findUnique({
      where: {
        id: churchContactId,
      },
      include: {
        church: true,
      },
    });

    if (!churchContact) {
      return res.status(404).json({
        success: false,
        error: "Church contact not found.",
      });
    }

    if (!churchContact.canCreateCourtStudyMeetings) {
      return res.status(403).json({
        success: false,
        error:
          "This church contact is not authorized to create Court Study Meetings.",
      });
    }

    const oauthEnvironment = String(
  req.query.oauthEnvironment || "PRODUCTION"
)
  .trim()
  .toUpperCase();

if (
  oauthEnvironment !== "PRODUCTION" &&
  oauthEnvironment !== "DEVELOPMENT"
) {
  return res.status(400).json({
    success: false,
    error: "Invalid Zoom OAuth environment.",
  });
}

const isDevelopmentOAuth =
  oauthEnvironment === "DEVELOPMENT";

const clientId = isDevelopmentOAuth
  ? process.env.ZOOM_CONNECT_DEV_CLIENT_ID
  : process.env.ZOOM_CONNECT_CLIENT_ID;

const redirectUri = isDevelopmentOAuth
  ? process.env.ZOOM_CONNECT_DEV_REDIRECT_URL
  : process.env.ZOOM_CONNECT_REDIRECT_URL;

if (!clientId || !redirectUri) {
  return res.status(500).json({
    success: false,
    error: `${oauthEnvironment} Zoom OAuth is not fully configured.`,
  });
}

    const invitationToken = crypto.randomBytes(32).toString("hex");
    const tokenHash = hashZoomOAuthToken(invitationToken);

    await prisma.zoomOAuthInvitation.create({
  data: {
    churchContactId,
    oauthEnvironment,
    tokenHash,
    expiresAt: new Date(Date.now() + 15 * 60 * 1000),
  },
});

    const state = Buffer.from(
      JSON.stringify({
        churchContactId,
        invitationToken,
      }),
      "utf8"
    ).toString("base64url");

    const authorizationUrl = new URL("https://zoom.us/oauth/authorize");
    authorizationUrl.searchParams.set("response_type", "code");
    authorizationUrl.searchParams.set("client_id", clientId);
    authorizationUrl.searchParams.set("redirect_uri", redirectUri);
    authorizationUrl.searchParams.set("state", state);

    return res.redirect(authorizationUrl.toString());
  } catch (error) {
    console.error("Court Study Zoom connection authorization failed", {
      stage: "invitation_preparation",
      code: error?.code || "AUTHORIZATION_START_FAILED",
    });

    return res.status(500).json({
      success: false,
      error: "Unable to begin Zoom authorization.",
    });
  }
});

function renderProfessionalStudyConfirmation({
  studyName,
  meeting,
  request,
  organizerEmail,
  invitationDelivered = false,
  setupCompleted = false,
}) {
  const safeStudyName = escapeHtml(studyName);
  const safeEmail = escapeHtml(
    String(organizerEmail || "").trim() || "Not available"
  );

  if (!setupCompleted) {
    return `
<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>Zoom Account Connected | Court of Compassion</title>
  <style>
    body { margin:0; background:#f7f2e9; color:#24324a; font-family:Arial,Helvetica,sans-serif; }
    .page { min-height:100vh; display:flex; align-items:center; justify-content:center; padding:32px 18px; box-sizing:border-box; }
    .card { width:100%; max-width:620px; background:#fff; border:1px solid #e5e7eb; border-radius:14px; overflow:hidden; box-shadow:0 8px 24px rgba(0,0,0,.06); }
    .header { background:#0b2a68; color:#fff; text-align:center; padding:30px 24px; border-bottom:4px solid #d8b24c; }
    .brand { color:#f2c94c; font-size:13px; font-weight:700; letter-spacing:2px; margin-bottom:12px; }
    .header h1 { margin:0; font-size:28px; line-height:1.25; }
    .content { padding:32px; line-height:1.65; font-size:16px; }
    .notice { margin:24px 0; padding:18px; background:#fff8df; border-left:4px solid #b38a00; }
    .continue { font-weight:700; color:#0b2a68; }
    .footer { border-top:1px solid #e5e7eb; padding:20px 32px; text-align:center; color:#687386; font-size:13px; }
  </style>
</head>
<body>
  <div class="page">
    <main class="card">
      <header class="header">
        <div class="brand">COURT OF COMPASSION</div>
        <h1>Zoom Account Connected</h1>
      </header>
      <div class="content">
        <p>Your Zoom account is connected. No ${safeStudyName} meeting was created by this authorization step.</p>
        <p><strong>Hosting Zoom account:</strong> ${safeEmail}</p>
        <div class="notice">This page confirms only the Zoom account connection. It does not confirm meeting scheduling or invitation delivery.</div>
        <p class="continue">Follow the next instructions from the Court of Compassion.</p>
      </div>
      <footer class="footer">Court of Compassion<br />Justice • Truth • Social Relevance</footer>
    </main>
  </div>
</body>
</html>`;
  }

  if (!meeting) {
    return `
<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>${safeStudyName} Setup Outcome | Court of Compassion</title>
  <style>
    body { margin:0; background:#f7f2e9; color:#24324a; font-family:Arial,Helvetica,sans-serif; }
    .page { min-height:100vh; display:flex; align-items:center; justify-content:center; padding:32px 18px; box-sizing:border-box; }
    .card { max-width:620px; background:#fff; border:1px solid #e5e7eb; border-radius:14px; padding:32px; box-shadow:0 8px 24px rgba(0,0,0,.06); }
  </style>
</head>
<body>
  <div class="page">
    <main class="card">
      <h1>${safeStudyName} setup outcome</h1>
      <p>Meeting setup was reported as complete, but saved meeting details are unavailable for schedule presentation.</p>
      <p><strong>Hosting Zoom account:</strong> ${safeEmail}</p>
      ${invitationDelivered
        ? `<p>The ${safeStudyName} Session Ready invitation was reported as sent.</p>`
        : `<p>Invitation delivery is not confirmed.</p>`}
      <p>Contact Court of Compassion for the saved schedule; do not create another meeting or retry authorization.</p>
    </main>
  </div>
</body>
</html>`;
  }

  let schedule = null;
  let schedulePresentationError = null;

  try {
    const presentationTimezone =
      resolveConfirmedPresentationTimezone({
        meetingTimezone: meeting.timezone,
        requestTimezone: request?.timezone,
      });
    schedule = formatConfirmedStudySchedule({
      scheduledStart: meeting.scheduledStart,
      scheduledEnd: meeting.scheduledEnd,
      timezone: presentationTimezone,
    });
  } catch (presentationError) {
    schedulePresentationError =
      presentationError?.message ||
      "Confirmed local schedule information is unavailable.";
  }

  const safeDate = schedule
    ? escapeHtml(schedule.date)
    : "";
  const safeStart = schedule
    ? escapeHtml(schedule.startTime)
    : "";
  const safeEnd = schedule
    ? escapeHtml(schedule.endTime)
    : "";
  const safeTimezone = schedule
    ? escapeHtml(schedule.timezone)
    : "";
  const safeTimezoneLabel = schedule
    ? escapeHtml(schedule.timezoneLabel)
    : "";
  const safePresentationError =
    escapeHtml(schedulePresentationError || "");

  return `
<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>${safeStudyName} Setup Complete | Court of Compassion</title>
  <style>
    body { margin:0; background:#f7f2e9; color:#24324a; font-family:Arial,Helvetica,sans-serif; }
    .page { min-height:100vh; display:flex; align-items:center; justify-content:center; padding:32px 18px; box-sizing:border-box; }
    .card { width:100%; max-width:620px; background:#fff; border:1px solid #e5e7eb; border-radius:14px; overflow:hidden; box-shadow:0 8px 24px rgba(0,0,0,.06); }
    .header { background:#0b2a68; color:#fff; text-align:center; padding:30px 24px; border-bottom:4px solid #d8b24c; }
    .brand { color:#f2c94c; font-size:13px; font-weight:700; letter-spacing:2px; margin-bottom:12px; }
    .header h1 { margin:0; font-size:28px; line-height:1.25; }
    .content { padding:32px; line-height:1.65; font-size:16px; }
    .success { width:54px; height:54px; margin:0 auto 24px auto; border-radius:50%; background:#eaf7ed; color:#17823b; display:flex; align-items:center; justify-content:center; font-size:30px; font-weight:700; }
    .schedule { margin:24px 0; padding:18px; background:#ecfdf3; border:1px solid #abefc6; border-radius:10px; }
    .notice { margin:24px 0; padding:18px; background:#fff8df; border-left:4px solid #b38a00; }
    .continue { font-weight:700; color:#0b2a68; }
    .close { margin-top:28px; color:#6b7280; font-size:14px; }
    .footer { border-top:1px solid #e5e7eb; padding:20px 32px; text-align:center; color:#687386; font-size:13px; }
  </style>
</head>
<body>
  <div class="page">
    <main class="card">
      <header class="header">
        <div class="brand">COURT OF COMPASSION</div>
        <h1>${safeStudyName} Setup Complete</h1>
      </header>
      <div class="content">
        <div class="success">✓</div>
        <p>Your <strong>${safeStudyName}</strong> Zoom meeting was created and scheduled.</p>
        ${schedule
          ? `<div class="schedule">
               <strong>Confirmed session</strong><br />
               ${safeDate}<br />
               ${safeStart} to ${safeEnd} ${safeTimezoneLabel}<br />
               <strong>Duration:</strong> ${schedule.durationMinutes} minutes<br />
               <strong>Timezone:</strong> ${safeTimezone}
             </div>`
          : `<div class="notice"><strong>Confirmed local schedule unavailable.</strong><br />${safePresentationError}<br />The meeting outcome is confirmed separately below; no additional scheduling attempt is required.</div>`}
        <p><strong>Hosting Zoom account:</strong> ${safeEmail}</p>
        ${invitationDelivered
          ? `<p>The <strong>${safeStudyName} Session Ready</strong> invitation was sent to the organizer.</p>
             <p class="continue">Invite participants from the Session Ready email. Do not distribute a direct Zoom link in place of Court-managed participant invitations.</p>`
          : `<div class="notice">The Zoom meeting was created, but the Session Ready invitation delivery is not confirmed. Court staff will verify or recover invitation delivery only.</div>`}
        <p class="close">You may now close this page.</p>
      </div>
      <footer class="footer">Court of Compassion<br />Justice • Truth • Social Relevance</footer>
    </main>
  </div>
</body>
</html>`;
}

// ========================================================
// COURT STUDY ZOOM CONNECT — HOST ACCOUNT CONFIRMATION
// ========================================================

app.get(
  "/court-study/zoom/connect-organizer/:requestId",
  async (req, res) => {
    try {
      const requestId = String(req.params.requestId || "").trim();

      if (!requestId) {
        return res.status(400).send(
          "A Court Study request ID is required."
        );
      }

      const courtStudyRequest =
        await prisma.courtStudyRequest.findUnique({
          where: {
            id: requestId,
          },
          include: {
            courtStudyMeeting: {
              select: {
                id: true,
              },
            },
          },
        });

      if (!courtStudyRequest) {
        return res.status(404).send(
          "Study request not found."
        );
      }

      const isBookStudyRequest =
        courtStudyRequest.studyFocusType === "BOOK_STUDY";
      const studyDisplayName =
        isBookStudyRequest ? "Book Study" : "Court Study";

      if (
        String(courtStudyRequest.meetingFormat || "")
          .trim()
          .toUpperCase() !== "COMMUNITY_HOSTED"
      ) {
        return res.status(400).send(
          `This ${studyDisplayName} is not configured for a community-hosted Zoom meeting.`
        );
      }

      const requestStatus = String(
        courtStudyRequest.status || ""
      )
        .trim()
        .toUpperCase();
      const isStudyRecheck =
        requestStatus === "ZOOM_CONNECTED";

      try {
        resolveCommunityStudyZoomAuthorizationMode(
          courtStudyRequest,
          { studyRecheck: isStudyRecheck }
        );
      } catch {
        return res.status(403).send(
          `This ${studyDisplayName} is no longer eligible for Zoom authorization or duration-decision recovery. If it has already been scheduled, check the Session Ready email; otherwise contact Court staff using your study approval information.`
        );
      }

      const oauthEnvironment = String(
        courtStudyRequest.zoomOAuthEnvironment || "PRODUCTION"
      )
        .trim()
        .toUpperCase();

      if (
        oauthEnvironment !== "PRODUCTION" &&
        oauthEnvironment !== "DEVELOPMENT"
      ) {
        return res.status(409).send(
          "This study has an invalid Zoom OAuth environment and cannot be reauthorized."
        );
      }
      
      const expectedZoomEmail = escapeHtml(
  String(courtStudyRequest.organizerEmail || "")
    .trim()
    .toLowerCase()
);

      const continueUrl =
        `/court-study/zoom/authorize-organizer/${encodeURIComponent(
          requestId
        )}?oauthEnvironment=${encodeURIComponent(
          oauthEnvironment
        )}${isStudyRecheck ? "&amp;studyRecheck=1" : ""}`;

      return res.status(200).type("html").send(`
<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta
    name="viewport"
    content="width=device-width, initial-scale=1"
  >
  <title>${isStudyRecheck ? "Recheck" : "Connect"} Hosting Zoom Account</title>

  <style>
    body {
      margin: 0;
      background: #f6f1e8;
      color: #10295f;
      font-family: Arial, Helvetica, sans-serif;
    }

    .page {
      min-height: 100vh;
      display: flex;
      justify-content: center;
      align-items: center;
      padding: 32px 18px;
      box-sizing: border-box;
    }

    .card {
      width: 100%;
      max-width: 620px;
      background: #ffffff;
      border-radius: 14px;
      overflow: hidden;
      box-shadow: 0 8px 28px rgba(0,0,0,0.08);
    }

    .header {
      background: #123574;
      color: #ffffff;
      text-align: center;
      padding: 30px 28px;
      border-bottom: 4px solid #d4a900;
    }

    .court {
      color: #f4c430;
      font-size: 13px;
      letter-spacing: 2px;
      font-weight: 700;
      margin-bottom: 12px;
    }

    .header h1 {
      margin: 0;
      font-size: 28px;
    }

    .content {
      padding: 34px;
      font-size: 17px;
      line-height: 1.55;
    }

    .notice {
      background: #fff7d9;
      border-left: 4px solid #c99a00;
      padding: 18px;
      margin: 24px 0;
    }

    .important {
      font-weight: 700;
    }

    .button {
      display: inline-block;
      margin-top: 10px;
      padding: 15px 24px;
      background: #123574;
      color: #ffffff !important;
      text-decoration: none;
      font-weight: 700;
      border-radius: 5px;
    }

    .small {
      color: #667085;
      margin-top: 22px;
      font-size: 14px;
    }

    .footer {
      border-top: 1px solid #e5e7eb;
      text-align: center;
      padding: 20px;
      color: #667085;
      font-size: 13px;
    }
  </style>
</head>

<body>
  <div class="page">
    <div class="card">

      <div class="header">
        <div class="court">
          COURT OF COMPASSION
        </div>

       <h1>
  ${isStudyRecheck
    ? "Recheck the Zoom Account for This Study"
    : isBookStudyRequest
      ? "Connect the Zoom Account That Will Host This Book Study"
      : "Connect the Zoom Account That Will Host This Court Study"}
</h1> 
      </div>

      <div class="content">

       <p>
  ${isStudyRecheck
    ? "Your study is connected to Zoom but is still waiting for a duration decision."
    : isBookStudyRequest
      ? "Your Book Study request has been approved."
      : "Your Court Study request has been approved."}
</p> 

      <p>
  ${isStudyRecheck
    ? "Reauthorize the same organizer account to receive a fresh duration decision. If it is now paid, the requested duration will be used."
    : isBookStudyRequest
      ? "The next step is to authorize the Zoom account that should host this Book Study session."
      : "The next step is to authorize the Zoom account that should host this Court Study session."}
</p> 

       <div class="notice">
  <div class="important">
  ${isBookStudyRequest
    ? "Zoom account expected for this Book Study"
    : "Zoom account expected for this Court Study"}
</div>

  <p style="font-size:18px;font-weight:700;">
    ${expectedZoomEmail}
  </p>

  <p>
    If your Zoom account uses the email address shown above,
    make sure that Zoom account is currently
    <strong>active/open</strong>.
    <a
      href="https://zoom.us/profile"
      target="_blank"
      rel="noopener noreferrer"
    >
      Click that link to open Zoom to check your account
    </a>.
  </p>

  <p>
  Check the email shown in your Zoom profile.
  ${isBookStudyRequest
    ? "If it is not the account you want to use for this Book Study,"
    : "If it is not the account you want to use for this Court Study,"}
  use Zoom's <strong>Switch Account</strong> option before continuing.
</p>

  <p>
    If Zoom opens under a different account, Court of Compassion
    will verify the Zoom email before creating the meeting and
    will give you an opportunity to switch accounts if necessary.
  </p>
</div>

<p>
  ${isStudyRecheck
    ? "After confirming the correct Zoom account is active/open, continue to recheck its plan."
    : "After the correct Zoom account is active/open, return to this page and continue."}
</p>

<a
  class="button"
  href="${continueUrl}"
>
  Continue to Zoom
</a>

 <div class="small">
  ${isStudyRecheck
    ? "Court of Compassion will verify the organizer email and Zoom account plan before presenting a fresh duration choice or scheduling the requested duration."
    : isBookStudyRequest
      ? "Court of Compassion will verify the Zoom account email before saving the connection or creating the Book Study meeting."
      : "Court of Compassion will verify the Zoom account email before saving the connection or creating the Court Study meeting."}
</div>

      </div>

      <div class="footer">
        Court of Compassion<br>
        Justice • Truth • Social Relevance
      </div>

    </div>
  </div>
</body>
</html>
      `);
    } catch (error) {
      console.error(
        "Community study Zoom host confirmation failed",
        {
          stage: "authorization_confirmation",
          code: error?.code || "CONFIRMATION_FAILED",
        }
      );

      return res.status(500).send(
        "Unable to prepare Zoom authorization."
      );
    }
  }
);

// ========================================================
// COURT STUDY ZOOM CONNECT — COMMUNITY ORGANIZER OAUTH
// ========================================================

app.get(
  "/court-study/zoom/authorize-organizer/:requestId",
  withCourtStudyWorkflowGate(async (req, res) => {
    try {
      const requestId = String(req.params.requestId || "").trim();

      if (!requestId) {
        return res.status(400).json({
          success: false,
          error: "A Court Study request ID is required.",
        });
      }

      const courtStudyRequest =
        await prisma.courtStudyRequest.findUnique({
          where: {
            id: requestId,
          },
          include: {
            courtStudyMeeting: {
              select: {
                id: true,
              },
            },
          },
        });

      if (!courtStudyRequest) {
        return res.status(404).json({
          success: false,
          error: "Court Study request not found.",
        });
      }

      if (courtStudyRequest.meetingFormat !== "COMMUNITY_HOSTED") {
        return res.status(400).json({
          success: false,
          error:
            `This ${courtStudyRequest.studyFocusType === "BOOK_STUDY" ? "Book Study" : "Court Study"} is not a community-hosted session.`,
        });
      }

      if (
        String(req.query.reauthOnly || "").trim() === "1"
      ) {
        return res.status(400).json({
          success: false,
          error:
            "Use the study-specific recheck flow for a community-hosted study.",
        });
      }

      const requestedStudyRecheck =
        String(req.query.studyRecheck || "").trim() === "1";

      const requestStatus = String(
        courtStudyRequest.status || ""
      )
        .trim()
        .toUpperCase();
      const studyRecheck =
        requestedStudyRecheck ||
        requestStatus === "ZOOM_CONNECTED";

      try {
        resolveCommunityStudyZoomAuthorizationMode(
          courtStudyRequest,
          { studyRecheck }
        );
      } catch {
        const studyDisplayName =
          courtStudyRequest.studyFocusType === "BOOK_STUDY"
            ? "Book Study"
            : "Court Study";
        return res.status(403).json({
          success: false,
          error: `This ${studyDisplayName} is no longer eligible for Zoom authorization or duration-decision recovery. If it has already been scheduled, check the Session Ready email; otherwise contact Court staff using your study approval information.`,
        });
      }

      const organizerEmail = String(
        courtStudyRequest.organizerEmail || ""
      )
        .trim()
        .toLowerCase();

      if (!organizerEmail) {
        return res.status(400).json({
          success: false,
          error:
            "This Court Study request does not have an organizer email.",
        });
      }

      const storedOAuthEnvironment = String(
        courtStudyRequest.zoomOAuthEnvironment || "PRODUCTION"
      )
        .trim()
        .toUpperCase();
      const requestedOAuthEnvironment = String(
        req.query.oauthEnvironment || ""
      )
        .trim()
        .toUpperCase();
      const oauthEnvironment =
        requestedOAuthEnvironment || storedOAuthEnvironment;

      if (
        studyRecheck &&
        requestedOAuthEnvironment &&
        requestedOAuthEnvironment !== storedOAuthEnvironment
      ) {
        return res.status(409).json({
          success: false,
          error:
            "The requested Zoom OAuth environment does not match the study's current connection.",
        });
      }

if (
  oauthEnvironment !== "PRODUCTION" &&
  oauthEnvironment !== "DEVELOPMENT"
) {
  return res.status(400).json({
    success: false,
    error: "Invalid Zoom OAuth environment.",
  });
}

const isDevelopmentOAuth =
  oauthEnvironment === "DEVELOPMENT";

const clientId = isDevelopmentOAuth
  ? process.env.ZOOM_CONNECT_DEV_CLIENT_ID
  : process.env.ZOOM_CONNECT_CLIENT_ID;

const redirectUri = isDevelopmentOAuth
  ? process.env.ZOOM_CONNECT_DEV_REDIRECT_URL
  : process.env.ZOOM_CONNECT_REDIRECT_URL;

if (!clientId || !redirectUri) {
  return res.status(500).json({
    success: false,
    error: `${oauthEnvironment} Zoom OAuth is not fully configured.`,
  });
}

      const invitationToken =
        `coc-study-v1.${crypto
          .randomBytes(32)
          .toString("hex")}`;

      const tokenHash =
        hashZoomOAuthToken(invitationToken);

      const statePayload = {
        requestId,
        organizerEmail,
        invitationToken,
        oauthEnvironment,
        studyRecheck,
        studyContext:
          createCommunityStudyOAuthRequestContext(
            courtStudyRequest,
            {
              oauthEnvironment,
              invitationToken,
              studyRecheck,
            }
          ),
      };

      statePayload.studyAuthorizationSignature =
        createCommunityStudyOAuthStateSignature({
          ...statePayload,
          secret: process.env.ADMIN_SESSION_SECRET,
        });

      await prisma.zoomOAuthInvitation.create({
        data: {
          organizerEmail,
          oauthEnvironment,
          tokenHash,
          expiresAt: new Date(
            Date.now() + 15 * 60 * 1000
          ),
        },
      });

const state = Buffer.from(
  JSON.stringify(statePayload),
  "utf8"
).toString("base64url");

      const authorizationUrl = new URL(
        "https://zoom.us/oauth/authorize"
      );

      authorizationUrl.searchParams.set(
        "response_type",
        "code"
      );

      authorizationUrl.searchParams.set(
        "client_id",
        clientId
      );

      authorizationUrl.searchParams.set(
        "redirect_uri",
        redirectUri
      );

      authorizationUrl.searchParams.set(
        "state",
        state
      );

      return res.redirect(
        authorizationUrl.toString()
      );
    } catch (error) {
      console.error("Community study Zoom authorization start failed", {
        stage: "invitation_preparation",
        code: error?.code || "AUTHORIZATION_START_FAILED",
      });

      return res.status(500).json({
        success: false,
        error:
          "Unable to begin organizer Zoom authorization.",
      });
    }
  }
  )
);

// =====================================================
// COURT STUDY ZOOM CONNECT — OAUTH CALLBACK
// =====================================================
app.get(
  [
    "/court-study/zoom/callback",
    "/court-study/zoom/callback/dev",
  ],
  withCourtStudyWorkflowGate(async (req, res) => {
  let callbackStage = "authorization";
  let callbackRequestId = null;
  let connectedStudySetupCompleted = false;
  let connectedStudyDurationMinutes = null;

  try {
    const code = String(req.query.code || "").trim();
    const state = String(req.query.state || "").trim();

    if (!code || !state) {
      return res.status(400).send(
        "Missing Zoom authorization code or state."
      );
    }

    // Decode the state created by the Court Study Connect route.
    let stateData;

    try {
      stateData = JSON.parse(
        Buffer.from(state, "base64url").toString("utf8")
      );
    } catch {
      return res.status(400).send(
        "Invalid Zoom authorization state."
      );
    }

  const requestId = String(
  stateData?.requestId || ""
).trim();
  callbackRequestId = requestId || null;

const churchContactId = String(
  stateData?.churchContactId || ""
).trim();

const organizerEmail = String(
  stateData?.organizerEmail || ""
)
  .trim()
  .toLowerCase();

const reauthOnly =
  stateData?.reauthOnly === true;

const studyRecheck =
  stateData?.studyRecheck === true;

const hasStudyAuthorizationSignature =
  Boolean(
    String(
      stateData?.studyAuthorizationSignature || ""
    ).trim()
  );

const reviewerFlow =
  stateData?.reviewerFlow === true;

const hasStudyAuthorizationContext =
  Boolean(requestId || hasStudyAuthorizationSignature) ||
  Object.prototype.hasOwnProperty.call(
    stateData || {},
    "studyRecheck"
  ) ||
  Object.prototype.hasOwnProperty.call(
    stateData || {},
    "studyContext"
  );

const hasConflictingCallbackRouting =
  hasConflictingOAuthCallbackRouting(stateData);
    
const invitationToken = String(
  stateData?.invitationToken || ""
).trim();

if (
  hasConflictingCallbackRouting ||
  (
    hasStudyAuthorizationContext &&
    (
      !requestId ||
      !hasStudyAuthorizationSignature ||
      !stateData?.studyContext ||
      typeof stateData.studyRecheck !== "boolean" ||
      !verifyCommunityStudyOAuthStateSignature(
        stateData,
        process.env.ADMIN_SESSION_SECRET
      )
    )
  )
) {
  return res.status(400).send(
    "Invalid or altered community study Zoom authorization state."
  );
}

if (
  !invitationToken ||
  (
    !churchContactId &&
    (
      !organizerEmail ||
      (!requestId && !reauthOnly)
    )
  )
) {
  return res.status(400).send(
    "Invalid Zoom connection request."
  );
}

if (churchContactId && organizerEmail) {
  return res.status(400).send(
    "Invalid Zoom connection request."
  );
} 
    
   // Verify that this is a valid, unused Court Study Zoom invitation.
const tokenHash = hashZoomOAuthToken(invitationToken);

const invitationIdentityWhere = churchContactId
  ? { churchContactId }
  : { organizerEmail };

const invitation =
  await prisma.zoomOAuthInvitation.findFirst({
    where: {
      ...invitationIdentityWhere,
      tokenHash,
    },
  }); 

    if (!invitation) {
      return res.status(400).send(
        "This Zoom connection invitation is invalid."
      );
    }

    if (invitation.usedAt) {
      return res.status(400).send(
        "This Zoom connection invitation has already been used."
      );
    }

    if (invitation.expiresAt <= new Date()) {
      if (hasStudyAuthorizationContext && requestId) {
        const restartQuery = new URLSearchParams({
          oauthEnvironment: String(
            stateData.oauthEnvironment || "PRODUCTION"
          ),
        });
        if (studyRecheck) {
          restartQuery.set("studyRecheck", "1");
        }
        const restartUrl =
          `/court-study/zoom/authorize-organizer/${encodeURIComponent(
            requestId
          )}?${restartQuery.toString()}`;

        return res.status(410).type("html").send(`
          <h1>This Zoom invitation has expired</h1>
          <p>No Zoom connection or meeting was changed.</p>
          <p>
            <a href="${restartUrl.replaceAll("&", "&amp;")}">Start a fresh secure authorization</a>
            if the study is still eligible.
          </p>
        `);
      }

      if (churchContactId) {
        const restartUrl =
          `/court-study/zoom/connect/${encodeURIComponent(
            churchContactId
          )}`;
        return res.status(410).type("html").send(`
          <h1>This Zoom invitation has expired</h1>
          <p>No Zoom connection or meeting was changed.</p>
          <p>
            <a href="${restartUrl}">Start a fresh secure authorization</a>
            if this church contact is still authorized.
          </p>
        `);
      }

      return res.status(410).type("text/plain").send(
        "This Zoom connection invitation has expired. Ask the Court to issue a fresh invitation; do not retry this link."
      );
    }

    // IMPORTANT:
    // Court Study Zoom Connect has its own OAuth credentials.
    const callbackOAuthEnvironment = String(
  invitation.oauthEnvironment || "PRODUCTION"
)
  .trim()
  .toUpperCase();

   if (
  callbackOAuthEnvironment !== "PRODUCTION" &&
  callbackOAuthEnvironment !== "DEVELOPMENT"
) {
  throw new Error(
    "Invalid Zoom OAuth environment"
  );
} 

if (
  hasStudyAuthorizationSignature &&
  (
    String(stateData.oauthEnvironment || "")
      .trim()
      .toUpperCase() !== callbackOAuthEnvironment ||
    String(invitation.organizerEmail || "")
      .trim()
      .toLowerCase() !== organizerEmail
  )
) {
  return res.status(400).send(
    "This community study authorization does not match its Zoom invitation."
  );
}

const isDevelopmentOAuth =
  callbackOAuthEnvironment === "DEVELOPMENT";

const clientId = isDevelopmentOAuth
  ? process.env.ZOOM_CONNECT_DEV_CLIENT_ID
  : process.env.ZOOM_CONNECT_CLIENT_ID;

const clientSecret = isDevelopmentOAuth
  ? process.env.ZOOM_CONNECT_DEV_CLIENT_SECRET
  : process.env.ZOOM_CONNECT_CLIENT_SECRET;

const redirectUri = isDevelopmentOAuth
  ? process.env.ZOOM_CONNECT_DEV_REDIRECT_URL
  : process.env.ZOOM_CONNECT_REDIRECT_URL;

if (!clientId || !clientSecret || !redirectUri) {
  throw new Error(
    `${callbackOAuthEnvironment} Court Study Zoom Connect OAuth is not fully configured`
  );
}

    const basicAuthorization = Buffer.from(
      `${clientId}:${clientSecret}`
    ).toString("base64");

    // Exchange Zoom's one-time authorization code for tokens.
    callbackStage = "oauth_token_exchange";
    const tokenResponse = await fetch(
      "https://zoom.us/oauth/token",
      {
        method: "POST",
        headers: {
          Authorization: `Basic ${basicAuthorization}`,
          "Content-Type":
            "application/x-www-form-urlencoded",
        },
        body: new URLSearchParams({
          grant_type: "authorization_code",
          code,
          redirect_uri: redirectUri,
        }),
      }
    );

    const tokenData = await tokenResponse
      .json()
      .catch(() => ({}));

    if (!tokenResponse.ok) {
      throw new Error(
        `Court Study Zoom token exchange failed: ${
          tokenData.reason ||
          tokenData.message ||
          JSON.stringify(tokenData)
        }`
      );
    }

    if (
      !tokenData.access_token ||
      !tokenData.refresh_token
    ) {
      throw new Error(
        "Zoom did not return the required OAuth tokens"
      );
    }

    // Identify the Zoom account that was connected.
    callbackStage = "zoom_account_verification";
    const userResponse = await fetch(
      "https://api.zoom.us/v2/users/me",
      {
        headers: {
          Authorization: `Bearer ${tokenData.access_token}`,
        },
      }
    );

    const zoomUser = await userResponse
      .json()
      .catch(() => ({}));

    if (!userResponse.ok || !zoomUser.id) {
      throw new Error(
        `Unable to identify connected Zoom user: ${
          zoomUser.message || JSON.stringify(zoomUser)
        }`
      );
    }

    const zoomAccountType =
      classifyZoomAccountType(zoomUser.type);
    
    const connectedZoomEmail = String(
  zoomUser.email || ""
)
  .trim()
  .toLowerCase();

// For community-hosted Court Studies, verify that the
// Zoom account being authorized matches the organizer
// email carried by this Court Study invitation.
//
// IMPORTANT:
// This check happens BEFORE tokens are saved,
// BEFORE the invitation is marked used,
// BEFORE the request becomes ZOOM_CONNECTED,
// and BEFORE any Zoom meeting is created.

if (reauthOnly) {
  if (
    !connectedZoomEmail ||
    connectedZoomEmail !== organizerEmail
  ) {
    return res
      .status(409)
      .type("text/plain")
      .send(
        [
          "Unable to reauthorize this Zoom account.",
          "",
          `Expected Zoom account: ${organizerEmail}`,
          `Connected Zoom account: ${
            connectedZoomEmail || "Not available"
          }`,
          "",
          "No Zoom connection was saved.",
        ].join("\n")
      );
  }
}
    
let callbackCourtStudyRequest = null;
let professionalConfirmationMeeting = null;
let callbackDurationMinutes = null;
let callbackZoomDurationDecision = null;
let durationAuthorizationToken = null;

if (requestId) {
  if (!connectedZoomEmail) {
    return res
      .status(409)
      .type("text/plain")
      .send(
        [
          "Unable to verify the Zoom account.",
          "",
          `Court Study request email: ${organizerEmail}`,
          "Zoom did not return an email address for the connected account.",
          "",
          "No Court Study meeting has been created.",
        ].join("\n")
      );
  }

const zoomEmailMatchesOrganizer =
  normalizeZoomIdentityEmail(connectedZoomEmail) ===
  normalizeZoomIdentityEmail(organizerEmail);

if (!zoomEmailMatchesOrganizer) {
  
  const safeExpectedZoomEmail =
    escapeHtml(organizerEmail);

  const safeConnectedZoomEmail =
    escapeHtml(connectedZoomEmail);

  const retryZoomUrl =
    `/court-study/zoom/authorize-organizer/${encodeURIComponent(
      requestId
    )}`;

  return res.status(409).type("html").send(`
<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta
    name="viewport"
    content="width=device-width, initial-scale=1"
  >
  <title>Different Zoom Account Detected</title>

  <style>
    body {
      margin: 0;
      background: #f6f1e8;
      color: #10295f;
      font-family: Arial, Helvetica, sans-serif;
    }

    .page {
      min-height: 100vh;
      display: flex;
      justify-content: center;
      align-items: center;
      padding: 32px 18px;
      box-sizing: border-box;
    }

    .card {
      width: 100%;
      max-width: 640px;
      background: #ffffff;
      border-radius: 14px;
      overflow: hidden;
      box-shadow: 0 8px 28px rgba(0,0,0,0.08);
    }

    .header {
      background: #123574;
      color: #ffffff;
      text-align: center;
      padding: 30px 28px;
      border-bottom: 4px solid #d4a900;
    }

    .court {
      color: #f4c430;
      font-size: 13px;
      letter-spacing: 2px;
      font-weight: 700;
      margin-bottom: 12px;
    }

    .header h1 {
      margin: 0;
      font-size: 27px;
    }

    .content {
      padding: 34px;
      font-size: 17px;
      line-height: 1.55;
    }

    .warning {
      background: #fff7d9;
      border-left: 4px solid #c99a00;
      padding: 18px;
      margin: 22px 0;
    }

    .account {
      margin: 10px 0 18px 0;
      padding: 12px 14px;
      background: #f7f8fa;
      border-radius: 6px;
    }

    .label {
      font-size: 13px;
      color: #667085;
      font-weight: 700;
      margin-bottom: 4px;
    }

    .email {
      font-size: 18px;
      font-weight: 700;
      overflow-wrap: anywhere;
    }

    .button {
      display: inline-block;
      margin: 8px 8px 8px 0;
      padding: 14px 20px;
      background: #123574;
      color: #ffffff !important;
      text-decoration: none;
      font-weight: 700;
      border-radius: 5px;
    }

    .secondary {
      background: #8a6500;
    }

    .safe {
      margin-top: 22px;
      font-weight: 700;
    }

    .footer {
      border-top: 1px solid #e5e7eb;
      text-align: center;
      padding: 20px;
      color: #667085;
      font-size: 13px;
    }
  </style>
</head>

<body>
  <div class="page">
    <div class="card">

      <div class="header">
        <div class="court">
          COURT OF COMPASSION
        </div>

        <h1>
          Different Zoom Account Detected
        </h1>
      </div>

      <div class="content">

        <p>
          The Zoom account currently active/open does not
          match the email used for this Court Study request.
        </p>

        <div class="account">
          <div class="label">
            Court Study request email
          </div>
          <div class="email">
            ${safeExpectedZoomEmail}
          </div>
        </div>

        <div class="account">
          <div class="label">
            Zoom account currently connected
          </div>
          <div class="email">
            ${safeConnectedZoomEmail}
          </div>
        </div>

        <div class="warning">
          <strong>No Court Study meeting has been created.</strong>
          Court of Compassion stopped the process before saving
          this Zoom connection or creating the meeting.
        </div>

        <p>
          <strong>Step 1 — Switch the Zoom account.</strong>
          Click the link below to open Zoom in a new tab.
          Check the email shown in your Zoom profile and use
          Zoom's <strong>Switch Account</strong> option if needed.
        </p>

        <a
          class="button secondary"
          href="https://zoom.us/profile"
          target="_blank"
          rel="noopener noreferrer"
        >
          Open Zoom to Switch Account
        </a>

        <p style="margin-top:24px;">
          <strong>Step 2 — Try the connection again.</strong>
          After the correct Zoom account is active/open,
          return to this page and click the button below.
        </p>

        <a
          class="button"
          href="${retryZoomUrl}"
        >
          Try Zoom Connection Again
        </a>

        <div class="safe">
          Court of Compassion will verify the Zoom email again
          before saving the connection or creating the meeting.
        </div>

      </div>

      <div class="footer">
        Court of Compassion<br>
        Justice • Truth • Social Relevance
      </div>

    </div>
  </div>
</body>
</html>
  `);
} 

  callbackCourtStudyRequest =
    await prisma.courtStudyRequest.findUnique({
      where: {
        id: requestId,
      },
      include: {
        courtStudyMeeting: {
          select: {
            id: true,
          },
        },
      },
    });

  if (!callbackCourtStudyRequest) {
    return res.status(409).type("text/plain").send(
      "The Court Study request no longer exists. No Zoom connection or meeting was changed."
    );
  }

  if (
    !matchesCommunityStudyOAuthRequestContext(
      stateData,
      callbackCourtStudyRequest
    )
  ) {
    const changedStudyName =
      callbackCourtStudyRequest.studyFocusType === "BOOK_STUDY"
        ? "Book Study"
        : "Court Study";
    const restartQuery = new URLSearchParams({
      oauthEnvironment: String(
        stateData.oauthEnvironment || "PRODUCTION"
      ),
    });
    if (studyRecheck) {
      restartQuery.set("studyRecheck", "1");
    }
    const restartAuthorizationUrl =
      `/court-study/zoom/authorize-organizer/${encodeURIComponent(
        requestId
      )}?${restartQuery.toString()}`;

    return res.status(409).type("html").send(`
      <p>
        The ${changedStudyName} details changed while Zoom authorization
        was in progress. This authorization was not saved or used.
      </p>
      <p>
        <a href="${restartAuthorizationUrl.replaceAll("&", "&amp;")}">
          Restart secure authorization if the study is still eligible
        </a>
        and confirm the current study details before continuing.
      </p>
    `);
  }

  if (
    callbackCourtStudyRequest.meetingFormat !==
      "COMMUNITY_HOSTED" ||
    normalizeZoomIdentityEmail(
      callbackCourtStudyRequest.organizerEmail
    ) !== normalizeZoomIdentityEmail(organizerEmail)
  ) {
    return res.status(409).type("text/plain").send(
      "We could not match this Zoom authorization to the study organizer or an eligible community-hosted request. Restart from the study approval link using the organizer's Zoom account, or contact Court staff if the study is no longer eligible."
    );
  }

  if (zoomAccountType === "UNKNOWN") {
    return res.status(409).type("text/plain").send(
      "Zoom could not verify this account as Basic or paid. Check that the organizer's correct Zoom account is active and that its plan is recognized, then restart secure authorization. No connection or meeting was changed."
    );
  }

  try {
    const authorizationMode =
      resolveCommunityStudyZoomAuthorizationMode(
        callbackCourtStudyRequest,
        { studyRecheck }
      );
    callbackZoomDurationDecision =
      resolveCommunityHostedZoomDurationDecision(
        callbackCourtStudyRequest,
        zoomAccountType
      );
    callbackDurationMinutes =
      callbackZoomDurationDecision.requestedDurationMinutes;

    if (
      callbackDurationMinutes !==
      authorizationMode.requestedDurationMinutes
    ) {
      throw new Error(
        "The study duration changed during Zoom authorization."
      );
    }
  } catch {
    const changedStudyName =
      callbackCourtStudyRequest.studyFocusType === "BOOK_STUDY"
        ? "Book Study"
        : "Court Study";
    return res.status(409).type("text/plain").send(
      `This ${changedStudyName} is no longer eligible for this Zoom authorization. No connection or meeting was changed. Return to the current study approval information; if the request has already been scheduled, check the Session Ready email or contact Court staff.`
    );
  }

  if (callbackZoomDurationDecision.requiresBasicDurationChoice) {
    durationAuthorizationToken =
      createBasicDurationAuthorizationToken({
        requestId,
        organizerEmail,
        oauthEnvironment: callbackOAuthEnvironment,
        zoomUserId: zoomUser.id,
        secret: process.env.ADMIN_SESSION_SECRET,
      });
  }
}

    const expiresInSeconds = Number(
      tokenData.expires_in || 3600
    );

    const tokenExpiresAt = new Date(
      Date.now() + expiresInSeconds * 1000
    );

    const now = new Date();

    // Save the connected Zoom account securely.
    
    const oauthEnvironment = String(
  invitation.oauthEnvironment || "PRODUCTION"
)
  .trim()
  .toUpperCase();

const zoomConnectionWhere = churchContactId
  ? {
      churchContactId_oauthEnvironment: {
        churchContactId,
        oauthEnvironment,
      },
    }
  : {
      organizerEmail_oauthEnvironment: {
        organizerEmail,
        oauthEnvironment,
      },
    };

const zoomConnectionIdentity = churchContactId
  ? {
      churchContactId,
      organizerEmail: null,
      oauthEnvironment,
    }
  : {
      churchContactId: null,
      organizerEmail,
      oauthEnvironment,
    };
    
    callbackStage = "connection_persistence";
    await prisma.$transaction(async (tx) => {
      if (callbackCourtStudyRequest) {
        const requestClaim =
          await tx.courtStudyRequest.updateMany({
            where: {
              id: requestId,
              status: studyRecheck
                ? "ZOOM_CONNECTED"
                : "APPROVED",
              meetingFormat: "COMMUNITY_HOSTED",
              studyFocusType:
                callbackCourtStudyRequest.studyFocusType,
              durationMinutes:
                callbackCourtStudyRequest.durationMinutes,
              organizerEmail:
                callbackCourtStudyRequest.organizerEmail,
              zoomOAuthEnvironment:
                callbackCourtStudyRequest.zoomOAuthEnvironment,
              preferredStart:
                callbackCourtStudyRequest.preferredStart,
              timezone:
                callbackCourtStudyRequest.timezone,
              courtStudyMeeting: {
                is: null,
              },
            },
            data: {
              ...(studyRecheck
                ? {}
                : { status: "ZOOM_CONNECTED" }),
              zoomOAuthEnvironment: oauthEnvironment,
            },
          });

        if (requestClaim.count !== 1) {
          const error = new Error(
            "The Court Study request changed during Zoom authorization."
          );
          error.code = "STALE_COURT_STUDY_ZOOM_CALLBACK";
          throw error;
        }
      }

      const invitationClaim =
        await tx.zoomOAuthInvitation.updateMany({
          where: {
            id: invitation.id,
            ...invitationIdentityWhere,
            tokenHash,
            oauthEnvironment,
            usedAt: null,
            expiresAt: {
              gt: now,
            },
          },
          data: {
            usedAt: now,
          },
        });

      if (invitationClaim.count !== 1) {
        const error = new Error(
          "The Zoom authorization invitation is no longer valid."
        );
        error.code = "STALE_COURT_STUDY_ZOOM_CALLBACK";
        throw error;
      }

      await tx.churchContactZoomConnection.upsert({
        where: zoomConnectionWhere,
        create: {
          ...zoomConnectionIdentity,
          zoomUserId: String(zoomUser.id),
          zoomAccountId: zoomUser.account_id
            ? String(zoomUser.account_id)
            : null,
          zoomEmail: zoomUser.email
            ? String(zoomUser.email)
            : null,
          accessTokenEncrypted: encryptZoomToken(
            tokenData.access_token
          ),
          refreshTokenEncrypted: encryptZoomToken(
            tokenData.refresh_token
          ),
          tokenExpiresAt,
          authorizedScopes: tokenData.scope || null,
          status: "CONNECTED",
          connectedAt: now,
          disconnectedAt: null,
        },
        update: {
          zoomUserId: String(zoomUser.id),
          zoomAccountId: zoomUser.account_id
            ? String(zoomUser.account_id)
            : null,
          zoomEmail: zoomUser.email
            ? String(zoomUser.email)
            : null,
          accessTokenEncrypted: encryptZoomToken(
            tokenData.access_token
          ),
          refreshTokenEncrypted: encryptZoomToken(
            tokenData.refresh_token
          ),
          tokenExpiresAt,
          authorizedScopes: tokenData.scope || null,
          status: "CONNECTED",
          connectedAt: now,
          disconnectedAt: null,
        },
      });
    });

    if (reviewerFlow) {
  return res.redirect(
    "/zoom-reviewer?zoomConnected=1"
  );
}

     let connectedRequestIsBookStudy = false;
    
    if (requestId) {
  const courtStudyRequest = callbackCourtStudyRequest;
  connectedRequestIsBookStudy =
  courtStudyRequest.studyFocusType === "BOOK_STUDY";

const isBookStudyRequest =
  courtStudyRequest.studyFocusType === "BOOK_STUDY";

const studyDisplayName =
  isBookStudyRequest ? "Book Study" : "Court Study";

const requestedStudyDuration =
  callbackDurationMinutes;

const basicDurationChoiceRequired =
  callbackZoomDurationDecision.requiresBasicDurationChoice;

if (basicDurationChoiceRequired) {
  res.set("Cache-Control", "no-store");

  return res.status(200).type("html").send(`
  <!doctype html>
  <html lang="en">
  <head>
    <meta charset="utf-8" />
    <meta
      name="viewport"
      content="width=device-width, initial-scale=1"
    />
    <title>${studyDisplayName} Duration | Court of Compassion</title>

    <style>
      * {
        box-sizing: border-box;
      }

      body {
        margin: 0;
        background: #f7f2e9;
        color: #14285c;
        font-family: Arial, Helvetica, sans-serif;
        line-height: 1.55;
      }

      .page {
        min-height: 100vh;
        padding: 48px 20px;
      }

      .card {
        width: 100%;
        max-width: 760px;
        margin: 0 auto;
        background: #ffffff;
        border: 1px solid #e5e7eb;
        border-radius: 16px;
        overflow: hidden;
        box-shadow: 0 12px 32px rgba(15, 35, 80, 0.08);
      }

      .header {
        background: #0b2a68;
        color: #ffffff;
        text-align: center;
        padding: 30px 32px 26px;
        border-bottom: 4px solid #d6ad2f;
      }

      .court-name {
        margin: 0 0 8px;
        color: #f2c94c;
        font-size: 13px;
        font-weight: 700;
        letter-spacing: 2px;
        text-transform: uppercase;
      }

      .header h1 {
        margin: 0;
        font-size: 30px;
        line-height: 1.2;
      }

      .content {
        padding: 34px;
      }

      .intro {
        margin: 0 0 28px;
        font-size: 17px;
        color: #344054;
      }

      .duration-box {
        display: grid;
        grid-template-columns: 1fr 1fr;
        gap: 14px;
        margin-bottom: 30px;
      }

      .duration-item {
        background: #f8fafc;
        border: 1px solid #e2e8f0;
        border-radius: 10px;
        padding: 18px;
      }

      .duration-label {
        display: block;
        margin-bottom: 5px;
        color: #667085;
        font-size: 13px;
        font-weight: 700;
        text-transform: uppercase;
        letter-spacing: .6px;
      }

      .duration-value {
        color: #0b2a68;
        font-size: 22px;
        font-weight: 700;
      }

      .option {
        border-top: 1px solid #e5e7eb;
        padding: 27px 0;
      }

      .option:first-of-type {
        border-top: 0;
        padding-top: 0;
      }

      .option h2 {
        margin: 0 0 8px;
        color: #0b2a68;
        font-size: 20px;
      }

      .option p {
        margin: 0 0 18px;
        color: #475467;
      }

      .primary-button,
      .secondary-button,
      .link-button {
        display: inline-block;
        border: 0;
        border-radius: 7px;
        padding: 13px 22px;
        font-size: 15px;
        font-weight: 700;
        text-decoration: none;
        cursor: pointer;
      }

      .primary-button {
        background: #0b2a68;
        color: #ffffff;
      }

      .secondary-button {
        background: #b58a12;
        color: #ffffff;
      }

      .link-button {
        background: #ffffff;
        color: #0b2a68;
        border: 2px solid #0b2a68;
      }

      .note {
        margin-top: 28px;
        padding: 16px 18px;
        background: #fff8df;
        border-left: 4px solid #d6ad2f;
        color: #5c4a12;
        font-size: 14px;
      }

      .footer {
        padding: 20px 34px 28px;
        text-align: center;
        color: #667085;
        font-size: 12px;
      }

      @media (max-width: 600px) {
        .page {
          padding: 20px 12px;
        }

        .content {
          padding: 25px 20px;
        }

        .header {
          padding: 25px 20px;
        }

        .header h1 {
          font-size: 25px;
        }

        .duration-box {
          grid-template-columns: 1fr;
        }

        .primary-button,
        .secondary-button,
        .link-button {
          display: block;
          width: 100%;
          text-align: center;
        }
      }
    </style>
  </head>

  <body>
    <div class="page">
      <main class="card">

        <header class="header">
          <div class="court-name">Court of Compassion</div>
         <h1>${studyDisplayName} Duration</h1>
        </header>

        <div class="content">

          <p class="intro">
            Your connected Zoom account is a
            <strong>Basic account</strong>.
            Your ${studyDisplayName} is intended to run for
            <strong>${requestedStudyDuration} minutes</strong>.
            Zoom Basic group meetings are limited to
            <strong>40 minutes</strong>.
          </p>

          <div class="duration-box">
            <div class="duration-item">
              <span class="duration-label">
                Requested Duration
              </span>
              <span class="duration-value">
                ${requestedStudyDuration} minutes
              </span>
            </div>

            <div class="duration-item">
              <span class="duration-label">
                Basic Account Limit
              </span>
              <span class="duration-value">
                40 minutes
              </span>
            </div>
          </div>

          <section class="option">
            <h2>Continue with 40 Minutes</h2>

            <p>
             Court of Compassion will create your ${studyDisplayName}
              meeting for 40 minutes using the Zoom account
              you just authorized.
            </p>

            <form
              method="post"
              action="/api/book-study/use-basic-duration"
            >
              <input
                type="hidden"
                name="requestId"
                value="${escapeHtml(requestId)}"
              />

              <input
                type="hidden"
                name="token"
                value="${escapeHtml(durationAuthorizationToken)}"
              />

              <button
                class="primary-button"
                type="submit"
              >
                Continue with 40 Minutes
              </button>
            </form>
          </section>

          <section class="option">
            <h2>Keep Your Requested Duration</h2>

            <p>
              If you want the full
              ${requestedStudyDuration}-minute session,
              you may upgrade the Zoom account you just
              authorized to a paid Zoom plan.
            </p>

            <a
              class="secondary-button"
              href="https://zoom.us/pricing?plan=personal"
              target="_blank"
              rel="noopener noreferrer"
            >
              View Zoom Upgrade Options
            </a>
          </section>

          <section class="option">
            <h2>Already Upgraded?</h2>

            <p>
              After upgrading, return here and ask
              Court of Compassion to check your Zoom
              account again before creating the meeting.
            </p>

            <a
              class="link-button"
              href="/court-study/zoom/authorize-organizer/${encodeURIComponent(
                requestId
              )}?studyRecheck=1&amp;oauthEnvironment=${encodeURIComponent(
                oauthEnvironment
              )}"
            >
              Recheck My Zoom Account
            </a>
          </section>

          <div class="note">
            <strong>No meeting has been created yet.</strong>
            Court of Compassion will create the ${studyDisplayName}
            meeting only after you choose how you want to
            proceed.
          </div>

        </div>

        <footer class="footer">
          Court of Compassion &nbsp;•&nbsp;
          Justice • Truth • Social Relevance
        </footer>

      </main>
    </div>
  </body>
  </html>
`);
}
      
// ==========================================================
// COMMUNITY-HOSTED COURT STUDY:
// automatically schedule and create Zoom after OAuth success
// ==========================================================
if (
  courtStudyRequest.meetingFormat === "COMMUNITY_HOSTED" &&
  requestId
) {
  if (!courtStudyRequest.preferredStart) {
    throw new Error(
      "Cannot automatically schedule this Court Study because preferredStart is missing."
    );
  }

  const requestTimeZone =
    courtStudyRequest.timezone || "America/Los_Angeles";

  const preferredStart =
    new Date(courtStudyRequest.preferredStart);

  if (Number.isNaN(preferredStart.getTime())) {
    throw new Error(
      "Cannot automatically schedule this Court Study because preferredStart is invalid."
    );
  }

  const automaticDurationMinutes =
    resolveCommunityHostedStudyDuration(
      courtStudyRequest
    );
  const studyName =
    courtStudyRequest.studyFocusType === "BOOK_STUDY"
      ? "Book Study"
      : "Court Study";
  callbackDurationMinutes = automaticDurationMinutes;
  const scheduleWindow = createUtcScheduleWindow(
    preferredStart,
    automaticDurationMinutes
  );
  const setupResult =
    await runCourtStudySetupStages({
      schedule: () => {
        callbackStage = "scheduling";
        return scheduleCourtStudyInternal({
          requestId,
          ...scheduleWindow,
          timezone: requestTimeZone,
        });
      },
      createZoom: () => {
        callbackStage = "zoom_creation";
        return createCourtStudyZoomInternal({ requestId });
      },
      sendInvitation: () => {
        callbackStage = "invitation_delivery";
        return sendCourtStudyInvitationInternal({ requestId });
      },
    });

  if (!setupResult.success) {
    if (setupResult.failedStage === "INVITATION") {
      logCourtStudySchedulingDiagnostic({
        requestId,
        stage: "invitation_delivery",
        classification: setupResult.failureType,
        expectedStart: scheduleWindow.scheduledStart,
        expectedDuration: automaticDurationMinutes,
      });
    }
    callbackStage = String(
      setupResult.failedStage || callbackStage
    ).toLowerCase();
    console.error("Community study OAuth setup incomplete", {
      requestId,
      stage: callbackStage,
      outcome: setupResult.failureType || "SETUP_INCOMPLETE",
    });
    return res
      .status(
        setupResult.failedStage === "SCHEDULING"
          ? 409
          : 502
      )
      .type("text/plain")
      .send(
        formatCourtStudySetupFailure({
          studyName,
          failureType: setupResult.failureType,
          durationMinutes: automaticDurationMinutes,
        })
      );
  }

  connectedStudySetupCompleted = true;
  connectedStudyDurationMinutes = automaticDurationMinutes;
  professionalConfirmationMeeting =
    setupResult.zoomResult?.responseBody?.meeting ||
    setupResult.scheduleResult?.meeting ||
    courtStudyRequest.courtStudyMeeting ||
    null;
  callbackStage = "setup_complete";
  console.log("Community study OAuth setup complete", {
    requestId,
    stage: callbackStage,
    durationMinutes: automaticDurationMinutes,
    meetingCreated: true,
    invitationSent: true,
  });
}
      
}
    
    console.log("Court Study Zoom OAuth connection complete", {
      requestId: requestId || null,
      connectionType: churchContactId
        ? "CHURCH_CONTACT"
        : requestId
          ? "COMMUNITY_STUDY"
          : reauthOnly
            ? "REAUTHORIZATION"
            : reviewerFlow
              ? "REVIEWER"
              : "GENERIC",
      stage: "authorization_complete",
    });

   const connectedStudyName = connectedRequestIsBookStudy
     ? "Book Study"
     : "Court Study";
   return res.status(200).type("html").send(
     renderProfessionalStudyConfirmation({
       studyName: connectedStudyName,
       meeting: professionalConfirmationMeeting,
       request: callbackCourtStudyRequest,
       organizerEmail: connectedZoomEmail,
       invitationDelivered:
         connectedStudySetupCompleted === true,
       setupCompleted: connectedStudySetupCompleted,
     })
   );
    
  } catch (error) {
    if (
      !connectedStudySetupCompleted &&
      error?.code ===
      "STALE_COURT_STUDY_ZOOM_CALLBACK"
    ) {
      return res.status(409).type("text/plain").send(
        "The study or invitation changed before authorization could be saved. No Zoom connection or meeting was changed. Restart from the current study approval information; if the request may already be scheduled, contact Court staff before trying again."
      );
    }

    console.error("Court Study Zoom OAuth callback failed", {
      requestId: callbackRequestId,
      stage: callbackStage,
      code: error?.code || "CALLBACK_FAILED",
    });

    return res
      .status(500)
      .type("text/plain")
      .send(
        connectedStudySetupCompleted
          ? "Study setup was completed, but the confirmation page could not be displayed. Do not restart authorization or create another meeting; check the Session Ready email or contact Court staff to verify the existing setup."
          : callbackStage === "scheduling"
          ? "Study scheduling could not be completed. This attempt did not proceed to Zoom creation. Do not retry; contact Court staff using your study approval information."
          : ["zoom_creation", "invitation_delivery"].includes(
              callbackStage
            )
            ? "The study setup outcome could not be confirmed. Do not restart authorization or create another meeting; Court staff must review the existing setup."
            : "Zoom authorization could not be completed. If the study is still eligible, restart from the secure study approval link. If a meeting may already have been scheduled, contact Court staff before retrying."
      );
    }
  })
);

// ============================================================
// COURT STUDY AND BOOK STUDY — ZOOM BASIC 40-MINUTE LIMIT
// ============================================================
app.post(
  "/api/book-study/use-basic-duration",
  express.urlencoded({ extended: false }),
  withCourtStudyWorkflowGate(async (req, res) => {
    let continuationRequestId = null;
    let continuationStudyName = "study";
    let continuationStage = "authorization";

    try {
      const requestId = String(
        req.body?.requestId || ""
      ).trim();
      continuationRequestId = requestId || null;

      const continuationToken = String(
        req.body?.token || ""
      ).trim();

      if (!requestId || !continuationToken) {
        return res.status(400).send(
          "Study request ID and continuation token are required."
        );
      }

      const signedDurationContext =
        verifyBasicDurationAuthorizationToken(
          continuationToken,
          {
            requestId,
            secret: process.env.ADMIN_SESSION_SECRET,
          }
        );

      if (!signedDurationContext) {
        res.set("Cache-Control", "no-store");
        return res.status(403).type("html").send(`
          <p>This Zoom Basic duration authorization is invalid or expired.</p>
          <p>
            If this study is still waiting for a duration decision, you can
            <a href="/court-study/zoom/authorize-organizer/${encodeURIComponent(
              requestId
            )}?studyRecheck=1">reauthorize the organizer account and receive a fresh decision</a>.
          </p>
        `);
      }

      const courtStudyRequest =
        await prisma.courtStudyRequest.findUnique({
          where: {
            id: requestId,
          },
          include: {
            courtStudyMeeting: {
              select: {
                id: true,
              },
            },
          },
        });

      if (!courtStudyRequest) {
        return res.status(404).send(
          "Study request not found."
        );
      }

      continuationStudyName =
        courtStudyRequest.studyFocusType === "BOOK_STUDY"
          ? "Book Study"
          : "Court Study";

      const organizerEmail = String(
        courtStudyRequest.organizerEmail || ""
      )
        .trim()
        .toLowerCase();
      const oauthEnvironment = String(
        courtStudyRequest.zoomOAuthEnvironment || "PRODUCTION"
      )
        .trim()
        .toUpperCase();

      if (
        !organizerEmail ||
        (oauthEnvironment !== "PRODUCTION" &&
          oauthEnvironment !== "DEVELOPMENT") ||
        signedDurationContext.organizerEmail !== organizerEmail ||
        signedDurationContext.oauthEnvironment !== oauthEnvironment
      ) {
        return res.status(403).send(
          "This duration authorization does not match the organizer's Zoom connection. Restart from the study approval information using the correct organizer account."
        );
      }

      try {
        resolveBasicDurationContinuationRequest(
          courtStudyRequest
        );
      } catch (eligibilityError) {
        const alreadyProcessed =
          Boolean(courtStudyRequest.courtStudyMeeting) ||
          courtStudyRequest.status !== "ZOOM_CONNECTED";
        const statusCode =
          eligibilityError.message === "Study request not found."
            ? 404
            : eligibilityError.message.includes(
                "community-hosted"
              ) || eligibilityError.message.includes("Unsupported")
            ? 400
            : 409;

        return res.status(statusCode).send(
          alreadyProcessed
            ? `This ${continuationStudyName} is no longer waiting for a duration choice or has already been scheduled. Do not submit the choice again; check the Session Ready email or contact Court staff if you need help.`
            : `This ${continuationStudyName} is not eligible for the Zoom Basic duration continuation. Return to the study approval information or contact Court staff for help.`
        );
      }

      continuationStage = "zoom_account_recheck";
      const accessToken =
        await getCourtStudyHostZoomAccessToken({
          organizerEmail,
          oauthEnvironment,
        });
      const userResponse = await fetch(
        "https://api.zoom.us/v2/users/me",
        {
          headers: {
            Authorization: `Bearer ${accessToken}`,
          },
        }
      );
      const zoomUser = await userResponse
        .json()
        .catch(() => ({}));

      if (!userResponse.ok || !zoomUser.id) {
        return res.status(503).send(
          "We could not verify the connected Zoom account, and meeting creation was not attempted. Restart secure authorization from the study approval information; if the request may already have been scheduled, contact Court staff before retrying."
        );
      }

      if (
        String(zoomUser.id) !==
          signedDurationContext.zoomUserId ||
        normalizeZoomIdentityEmail(zoomUser.email) !==
          normalizeZoomIdentityEmail(organizerEmail)
      ) {
        return res.status(409).send(
          "The connected Zoom account no longer matches this study authorization. Use the organizer's correct Zoom account and restart secure authorization from the study approval information."
        );
      }

      const currentZoomAccountType =
        classifyZoomAccountType(zoomUser.type);

      if (currentZoomAccountType !== "BASIC") {
        return res.status(409).send(
          currentZoomAccountType === "PAID"
            ? `This Zoom account is now verified as paid. Restart secure authorization for the ${continuationStudyName} to continue with its requested duration.`
            : `Zoom could not verify this account as Basic. Check the organizer's active Zoom account, then restart secure authorization for the ${continuationStudyName}. No meeting was created by this attempt.`
        );
      }

      const isBookStudyRequest =
        courtStudyRequest.studyFocusType === "BOOK_STUDY";
      const studyDisplayName =
        isBookStudyRequest ? "Book Study" : "Court Study";
      const preferredStart =
        new Date(courtStudyRequest.preferredStart);

      if (
        !courtStudyRequest.preferredStart ||
        Number.isNaN(preferredStart.getTime())
      ) {
        return res.status(400).send(
          "This study does not have a valid preferred start time."
        );
      }

const requestTimeZone =
  courtStudyRequest.timezone ||
  "America/Los_Angeles";

const scheduleWindow = createUtcScheduleWindow(
  preferredStart,
  40
);
continuationStage = "scheduling";
const setupResult =
  await runCourtStudySetupStages({
    schedule: () =>
      scheduleCourtStudyInternal({
        requestId,
        ...scheduleWindow,
        timezone: requestTimeZone,
        durationOverride: 40,
      }),
    createZoom: () => {
      continuationStage = "zoom_creation";
      return createCourtStudyZoomInternal({ requestId });
    },
    sendInvitation: () => {
      continuationStage = "invitation_delivery";
      return sendCourtStudyInvitationInternal({ requestId });
    },
  });

if (!setupResult.success) {
  if (setupResult.failedStage === "INVITATION") {
    logCourtStudySchedulingDiagnostic({
      requestId,
      stage: "invitation_delivery",
      classification: setupResult.failureType,
      expectedStart: scheduleWindow.scheduledStart,
      expectedDuration: 40,
    });
  }
  continuationStage = String(
    setupResult.failedStage || continuationStage
  ).toLowerCase();
  console.error("Community study duration continuation incomplete", {
    requestId,
    stage: continuationStage,
    outcome: setupResult.failureType || "SETUP_INCOMPLETE",
  });
  return res
    .status(
      setupResult.failedStage === "SCHEDULING"
        ? 409
        : 502
    )
    .type("text/plain")
    .send(
      formatCourtStudySetupFailure({
        studyName: studyDisplayName,
        failureType: setupResult.failureType,
        durationMinutes: 40,
      })
    );
}

continuationStage = "setup_complete";
console.log("Community study duration continuation complete", {
  requestId,
  studyType: isBookStudyRequest ? "BOOK_STUDY" : "COURT_STUDY",
  stage: continuationStage,
  durationMinutes: 40,
  meetingCreated: true,
  invitationSent: true,
});

const continuationMeeting =
  setupResult.zoomResult?.responseBody?.meeting ||
  setupResult.scheduleResult?.meeting ||
  null;

return res.status(200).type("html").send(
  renderProfessionalStudyConfirmation({
    studyName: studyDisplayName,
    meeting: continuationMeeting,
    request: courtStudyRequest,
    organizerEmail,
    invitationDelivered: true,
    setupCompleted: true,
  })
);
      
    } catch (error) {
      console.error(
        "Community study duration continuation failed",
        {
          requestId: continuationRequestId,
          stage: continuationStage,
          code: error?.code || "CONTINUATION_FAILED",
        }
      );

      return res.status(500).send(
        ["zoom_creation", "invitation_delivery"].includes(
          continuationStage
        )
          ? `The ${continuationStudyName} setup outcome could not be confirmed. Do not retry or create another meeting; Court staff must review the existing setup.`
          : `We could not complete the ${continuationStudyName} duration decision. If it is still waiting for a choice, restart secure authorization from the study approval information. If a meeting may already exist, contact Court staff before retrying.`
      );
   }
 })
);

// ============================================================
// COURT STUDY ZOOM CONNECT — TEST CREATE MEETING
// ============================================================
app.post(
  "/court-study/zoom/test-create-meeting/:churchContactId",
  requireAdminToken,
  async (req, res) => {
    try {
      const churchContactId = String(
        req.params.churchContactId || ""
      ).trim();

      if (!churchContactId) {
        return res.status(400).json({
          success: false,
          error: "A church contact ID is required.",
        });
      }

      // Gets the pastor's stored Zoom token and refreshes it
      // automatically if necessary.
      const accessToken =
        await getChurchContactZoomAccessToken(churchContactId);

      // Schedule this harmless test meeting 30 minutes from now.
      const testTimeZone = "America/Los_Angeles";
const testStartDate = new Date(Date.now() + 30 * 60 * 1000);

const testTimeParts = Object.fromEntries(
  new Intl.DateTimeFormat("en-US", {
    timeZone: testTimeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hourCycle: "h23",
  })
    .formatToParts(testStartDate)
    .filter((part) => part.type !== "literal")
    .map((part) => [part.type, part.value])
);

const startTime =
  `${testTimeParts.year}-${testTimeParts.month}-${testTimeParts.day}` +
  `T${testTimeParts.hour}:${testTimeParts.minute}:${testTimeParts.second}`;

      const zoomResponse = await fetch(
        "https://api.zoom.us/v2/users/me/meetings",
        {
          method: "POST",
          headers: {
            Authorization: `Bearer ${accessToken}`,
            "Content-Type": "application/json",
          },
          body: JSON.stringify({
            topic: "Court of Compassion — Zoom Connect Test",
            type: 2,
            start_time: startTime,
            duration: 30,
            timezone: testTimeZone,
            agenda:
              "Temporary test meeting created through Court of Compassion Connect.",
            settings: {
              join_before_host: false,
              waiting_room: true,
            },
          }),
        }
      );

      const zoomMeeting = await zoomResponse
        .json()
        .catch(() => ({}));

      if (!zoomResponse.ok) {
        throw new Error(
          `Zoom create meeting failed: ${
            zoomMeeting.reason ||
            zoomMeeting.message ||
            JSON.stringify(zoomMeeting)
          }`
        );
      }

      console.log(
        "✅ COURT STUDY CONNECT TEST MEETING CREATED:",
        churchContactId,
        zoomMeeting.id,
        zoomMeeting.host_email
      );

      return res.status(201).json({
        success: true,
        message: "Test Zoom meeting created successfully.",
        meeting: {
          id: zoomMeeting.id,
          topic: zoomMeeting.topic,
          startTime: zoomMeeting.start_time,
          timezone: zoomMeeting.timezone,
          duration: zoomMeeting.duration,
          hostEmail: zoomMeeting.host_email,
          joinUrl: zoomMeeting.join_url,
        },
      });
    } catch (error) {
      console.error(
        "❌ COURT STUDY CONNECT TEST MEETING ERROR:",
        error
      );

      return res.status(500).json({
        success: false,
        error: String(error?.message || error),
      });
    }
  }
);

// ============================================================
// COURT STUDY ZOOM CONNECT — COMMUNITY ORGANIZER TEST MEETING
// ============================================================

app.post(
  "/court-study/zoom/test-create-organizer-meeting/:requestId",
  requireAdminToken,
  withCourtStudyWorkflowGate(async (req, res) => {
    // This diagnostic creates a real temporary Zoom meeting. It is
    // disabled by default; set COURT_STUDY_ENABLE_DIAGNOSTIC_ZOOM_MEETING
    // to "true" only for an authorized diagnostic session.
    if (
      !isCourtStudyDiagnosticZoomMeetingEnabled(
        process.env.COURT_STUDY_ENABLE_DIAGNOSTIC_ZOOM_MEETING
      )
    ) {
      return res.status(404).json({
        success: false,
        error:
          "The diagnostic Zoom meeting route is disabled. Enable it only for an authorized diagnostic session.",
      });
    }

    try {
      const requestId = String(
        req.params.requestId || ""
      ).trim();

      if (!requestId) {
        return res.status(400).json({
          success: false,
          error: "A Court Study request ID is required.",
        });
      }

      const courtStudyRequest =
        await prisma.courtStudyRequest.findUnique({
          where: {
            id: requestId,
          },
        });

      if (!courtStudyRequest) {
        return res.status(404).json({
          success: false,
          error: "Court Study request not found.",
        });
      }

      if (
        courtStudyRequest.meetingFormat !==
        "COMMUNITY_HOSTED"
      ) {
        return res.status(400).json({
          success: false,
          error:
            "This test route is only for a community-hosted Court Study.",
        });
      }

      if (
        courtStudyRequest.status !==
        "ZOOM_CONNECTED"
      ) {
        return res.status(409).json({
          success: false,
          error:
            "This Court Study request has not reached ZOOM_CONNECTED status.",
        });
      }

      const organizerEmail = String(
        courtStudyRequest.organizerEmail || ""
      )
        .trim()
        .toLowerCase();

      if (!organizerEmail) {
        return res.status(400).json({
          success: false,
          error:
            "This Court Study request does not have an organizer email.",
        });
      }

      const accessToken =
  await getCourtStudyHostZoomAccessToken({
    organizerEmail,
    oauthEnvironment:
      courtStudyRequest.zoomOAuthEnvironment ||
      "PRODUCTION",
  });

      const testTimeZone =
        courtStudyRequest.timezone ||
        "America/Los_Angeles";

      const testStartDate =
        new Date(Date.now() + 30 * 60 * 1000);

      const testTimeParts = Object.fromEntries(
        new Intl.DateTimeFormat("en-US", {
          timeZone: testTimeZone,
          year: "numeric",
          month: "2-digit",
          day: "2-digit",
          hour: "2-digit",
          minute: "2-digit",
          second: "2-digit",
          hourCycle: "h23",
        })
          .formatToParts(testStartDate)
          .filter((part) => part.type !== "literal")
          .map((part) => [part.type, part.value])
      );

      const startTime =
        `${testTimeParts.year}-${testTimeParts.month}-${testTimeParts.day}` +
        `T${testTimeParts.hour}:${testTimeParts.minute}:${testTimeParts.second}`;

      const zoomResponse = await fetch(
        "https://api.zoom.us/v2/users/me/meetings",
        {
          method: "POST",
          headers: {
            Authorization: `Bearer ${accessToken}`,
            "Content-Type": "application/json",
          },
          body: JSON.stringify({
            topic:
              "Court of Compassion — Community Zoom Connect Test",
            type: 2,
            start_time: startTime,
            duration: 30,
            timezone: testTimeZone,
            agenda:
              "Temporary test meeting created through Court of Compassion Connect Zoom.",
            settings: {
              join_before_host: false,
              waiting_room: true,
            },
          }),
        }
      );

      const zoomMeeting =
        await zoomResponse
          .json()
          .catch(() => ({}));

      if (!zoomResponse.ok) {
        throw new Error(
          `Zoom create meeting failed: ${
            zoomMeeting.reason ||
            zoomMeeting.message ||
            JSON.stringify(zoomMeeting)
          }`
        );
      }

      console.log(
        "✅ COMMUNITY ORGANIZER ZOOM TEST MEETING CREATED:",
        requestId,
        organizerEmail,
        zoomMeeting.id,
        zoomMeeting.host_email
      );

      return res.status(201).json({
        success: true,
        message:
          "Community organizer Zoom test meeting created successfully.",
        requestId,
        organizerEmail,
        meeting: {
          id: zoomMeeting.id,
          topic: zoomMeeting.topic,
          startTime: zoomMeeting.start_time,
          timezone: zoomMeeting.timezone,
          duration: zoomMeeting.duration,
          hostEmail: zoomMeeting.host_email,
          joinUrl: zoomMeeting.join_url,
        },
      });
    } catch (error) {
      console.error(
        "❌ COMMUNITY ORGANIZER ZOOM TEST MEETING ERROR:",
        error
      );

      return res.status(500).json({
        success: false,
        error: String(error?.message || error),
      });
    }
  }
  )
);

async function sendEmail(to, subject, body, htmlBody = null) {
  const transporter = nodemailer.createTransport({
    host: "smtp.gmail.com",
    port: 465,
    secure: true,
    auth: {
      user: process.env.GMAIL_USER,
      pass: process.env.GMAIL_APP_PASSWORD,
    },
  });

  await transporter.sendMail({
    from: `"Court of Compassion" <${process.env.GMAIL_USER}>`,
    to,
    subject,
    text: body,
   html: htmlBody || escapeHtml(String(body)).replace(/\n/g, "<br>"), 
  });

  console.log("✅ DISTRIBUTION EMAIL SENT TO:", to);
}
const safeEmailHtml = (value) =>
  String(value ?? "")
    .replaceAll("&", "&amp;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#039;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;");
const safeEmailWebUrl = (value) => {
  try {
    const parsedUrl = new URL(String(value));

    if (
      parsedUrl.protocol !== "https:" &&
      parsedUrl.protocol !== "http:"
    ) {
      return "#";
    }

    return parsedUrl
  .toString()
  .replaceAll("&", "&amp;")
  .replaceAll('"', "&quot;")
  .replaceAll("'", "&#039;")
  .replaceAll("<", "&lt;")
  .replaceAll(">", "&gt;");
  } catch {
    return "#";
  }
};

function buildJournalistApprovalEmailHtml(bodyText) {
  // Validate input
  if (!bodyText || typeof bodyText !== 'string') {
    throw new Error('Email body must be a non-empty string');
  }

  const trimmedBody = String(bodyText).trim();

  if (trimmedBody.length === 0) {
    throw new Error('Email body cannot be empty');
  }

  // Escape first, then preserve line breaks
  const safeBody = escapeHtml(trimmedBody);

  // Convert lines to paragraphs, preserving blank lines for spacing
  const bodyHtml = safeBody
    .split('\n')
    .map(line => {
      const trimmedLine = line.trim();

      if (trimmedLine === '') {
        return '<div style="height:8px;line-height:8px;">&nbsp;</div>';
      }

      return `<p style="margin:0 0 12px 0;">${trimmedLine}</p>`;
    })
    .join('');

  return `
<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
</head>
<body style="margin:0;padding:0;background:#f7f2e9;font-family:Arial,Helvetica,sans-serif;color:#172554;">
  <table role="presentation" width="100%" cellspacing="0" cellpadding="0" border="0" style="background:#f7f2e9;padding:32px 12px;">
    <tr>
      <td align="center">
        <table role="presentation" width="100%" cellspacing="0" cellpadding="0" border="0" style="max-width:640px;background:#ffffff;border:1px solid #e5e7eb;border-radius:14px;overflow:hidden;">

          <!-- BRANDED HEADER -->
          <tr>
            <td align="center" style="background:#0b2a68;padding:24px 32px 22px 32px;text-align:center;">
              <img
                src="https://static.wixstatic.com/media/2ccb97_745227d9536b452b83a82556e6c5a430~mv2.png"
                alt="Court of Compassion Seal"
                width="96"
                height="96"
                style="display:block;width:96px;height:96px;margin:0 auto 14px auto;border-radius:50%;border:2px solid #d8b24c;background:#ffffff;"
              >
              <div style="font-size:12px;letter-spacing:2px;color:#d8b24c;font-weight:700;margin-bottom:8px;">
                COURT OF COMPASSION
              </div>
              <div style="font-size:26px;line-height:34px;color:#ffffff;font-weight:700;">
                Court Correspondent Application Approved
              </div>
            </td>
          </tr>

          <!-- GOLD DIVIDER -->
          <tr>
            <td style="padding:0 32px;">
              <div style="height:4px;background:#d8b24c;"></div>
            </td>
          </tr>

          <!-- EMAIL BODY CONTENT -->
          <tr>
            <td style="padding:28px 32px 12px 32px;font-size:14px;line-height:21px;color:#172554;">
              ${bodyHtml}
            </td>
          </tr>

          <!-- FOOTER DIVIDER -->
          <tr>
            <td style="padding:0 32px;">
              <div style="height:1px;background:#e5e7eb;"></div>
            </td>
          </tr>

          <!-- BRANDED FOOTER -->
          <tr>
            <td style="padding:22px 32px 28px 32px;text-align:center;">
              <div style="border-top:2px solid #d8b24c;padding-top:18px;font-size:13px;font-weight:700;color:#0b2a68;">
                Court of Compassion
              </div>
              <div style="padding-top:5px;font-size:12px;color:#6b7280;">
                Justice • Truth • Social Relevance
              </div>
            </td>
          </tr>

        </table>
      </td>
    </tr>
  </table>
</body>
</html>
  `;
}

function buildJournalistRejectionEmailHtml(bodyText) {
  // Validate input
  if (!bodyText || typeof bodyText !== 'string') {
    throw new Error('Email body must be a non-empty string');
  }

  const trimmedBody = String(bodyText).trim();

  if (trimmedBody.length === 0) {
    throw new Error('Email body cannot be empty');
  }

  // Escape first, then preserve line breaks
  const safeBody = escapeHtml(trimmedBody);

  // Convert lines to paragraphs, preserving blank lines for spacing
  const bodyHtml = safeBody
    .split('\n')
    .map(line => {
      const trimmedLine = line.trim();

      if (trimmedLine === '') {
        return '<div style="height:8px;line-height:8px;">&nbsp;</div>';
      }

      return `<p style="margin:0 0 12px 0;">${trimmedLine}</p>`;
    })
    .join('');

  return `
<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
</head>
<body style="margin:0;padding:0;background:#f7f2e9;font-family:Arial,Helvetica,sans-serif;color:#172554;">
  <table role="presentation" width="100%" cellspacing="0" cellpadding="0" border="0" style="background:#f7f2e9;padding:32px 12px;">
    <tr>
      <td align="center">
        <table role="presentation" width="100%" cellspacing="0" cellpadding="0" border="0" style="max-width:640px;background:#ffffff;border:1px solid #e5e7eb;border-radius:14px;overflow:hidden;">

          <!-- BRANDED HEADER -->
          <tr>
            <td align="center" style="background:#0b2a68;padding:24px 32px 22px 32px;text-align:center;">
              <img
                src="https://static.wixstatic.com/media/2ccb97_745227d9536b452b83a82556e6c5a430~mv2.png"
                alt="Court of Compassion Seal"
                width="96"
                height="96"
                style="display:block;width:96px;height:96px;margin:0 auto 14px auto;border-radius:50%;border:2px solid #d8b24c;background:#ffffff;"
              >
              <div style="font-size:12px;letter-spacing:2px;color:#d8b24c;font-weight:700;margin-bottom:8px;">
                COURT OF COMPASSION
              </div>
              <div style="font-size:26px;line-height:34px;color:#ffffff;font-weight:700;">
                Court Correspondent Application Update
              </div>
            </td>
          </tr>

          <!-- GOLD DIVIDER -->
          <tr>
            <td style="padding:0 32px;">
              <div style="height:4px;background:#d8b24c;"></div>
            </td>
          </tr>

          <!-- EMAIL BODY CONTENT -->
          <tr>
            <td style="padding:28px 32px 12px 32px;font-size:14px;line-height:21px;color:#172554;">
              ${bodyHtml}
            </td>
          </tr>

          <!-- FOOTER DIVIDER -->
          <tr>
            <td style="padding:0 32px;">
              <div style="height:1px;background:#e5e7eb;"></div>
            </td>
          </tr>

          <!-- BRANDED FOOTER -->
          <tr>
            <td style="padding:22px 32px 28px 32px;text-align:center;">
              <div style="border-top:2px solid #d8b24c;padding-top:18px;font-size:13px;font-weight:700;color:#0b2a68;">
                Court of Compassion
              </div>
              <div style="padding-top:5px;font-size:12px;color:#6b7280;">
                Justice • Truth • Social Relevance
              </div>
            </td>
          </tr>

        </table>
      </td>
    </tr>
  </table>
</body>
</html>
  `;
}

// ============================================================
// STRIPE WEBHOOK
// IMPORTANT: Must remain above app.use(express.json()) so Stripe
// signature verification receives the original raw request body.
// ============================================================

app.post(
  "/api/stripe/webhook",
  express.raw({ type: "application/json" }),
  async (req, res) => {
    if (!stripe) {
      console.error("❌ Stripe is not configured");
      return res.status(503).json({
        success: false,
        error: "Stripe is not configured",
      });
    }

    const webhookSecret = String(
      process.env.STRIPE_WEBHOOK_SECRET || ""
    ).trim();

    if (!webhookSecret) {
      console.error("❌ STRIPE_WEBHOOK_SECRET is not configured");
      return res.status(503).json({
        success: false,
        error: "Stripe webhook is not configured",
      });
    }

    const signature = req.get("stripe-signature");

    if (!signature) {
      console.warn("⚠️ Stripe webhook missing signature");
      return res.status(400).json({
        success: false,
        error: "Missing Stripe signature",
      });
    }

    let event;

    try {
      event = stripe.webhooks.constructEvent(
        req.body,
        signature,
        webhookSecret
      );
    } catch (error) {
      console.warn(
        "⚠️ Stripe webhook signature verification failed:",
        error?.message || error
      );

      return res.status(400).json({
        success: false,
        error: "Invalid Stripe webhook signature",
      });
    }

    console.log("📩 STRIPE WEBHOOK HIT:", event.type);

    // Only after Stripe signature verification, reject membership events
    // not created for this deployment. Legacy Court Study events pass through.
    const membershipRoute = membershipWebhookRouting(event);
    if (membershipRoute.membership && !membershipRoute.accept) {
      console.warn("Membership webhook skipped:", membershipRoute.reason, event.type);
      return res.status(200).json({ received: true });
    }

    // Preserve the already-released legacy quarantine for partially tagged
    // events. Fully tagged membership events are routed above; valid events
    // MUST reach the new membership reconciliation handler below.
    if (!membershipRoute.membership && shouldIgnoreGeneralMembershipEvent(event)) {
      console.log("Partially tagged membership event acknowledged without legacy processing:", event.type);
      return res.status(200).json({ received: true });
    }

        const normalizeStripeEmail = (value) =>
      String(value || "")
        .trim()
        .toLowerCase();

    const getStripePlanFromPriceId = (priceId) => {
      const normalizedPriceId = String(priceId || "").trim();

      if (!normalizedPriceId) {
        return null;
      }

      if (normalizedPriceId === process.env.STRIPE_PRICE_BASIC) {
        return "BASIC";
      }

      if (
        normalizedPriceId ===
        process.env.STRIPE_PRICE_CHURCH_INDIVIDUAL
      ) {
        return "CHURCH_INDIVIDUAL";
      }

      if (normalizedPriceId === process.env.STRIPE_PRICE_CHURCH_GROUP) {
        return "CHURCH_GROUP";
      }

     
    // Organizer Membership
    const organizerPriceId = String(
      process.env.STRIPE_PRICE_ORGANIZER || ""
    ).trim();

    if (
      organizerPriceId &&
      normalizedPriceId === organizerPriceId
    ) {
      return "ORGANIZER";
    }


      
      return null;
    };

    const getStripeCustomerEmail = async (
      customerId,
      fallbackEmail = ""
    ) => {
      const normalizedFallbackEmail =
        normalizeStripeEmail(fallbackEmail);

      if (normalizedFallbackEmail) {
        return normalizedFallbackEmail;
      }

      if (!customerId) {
        return "";
      }

      const customer = await stripe.customers.retrieve(customerId);

      if (!customer || customer.deleted) {
        return "";
      }

      return normalizeStripeEmail(customer.email);
    };

    
const syncStripeSubscription = async (
  subscription,
  fallbackEmail = ""
) => {
  const stripeSubscriptionId = String(
    subscription?.id || ""
  ).trim();

  if (!stripeSubscriptionId) {
    throw new Error("Stripe subscription ID is missing");
  }

  // Retrieve the current state rather than relying on
  // webhook events arriving in chronological order.
  const currentSubscription =
    await stripe.subscriptions.retrieve(
      stripeSubscriptionId
    );

  const paymentPurpose = String(
    currentSubscription?.metadata?.paymentPurpose || ""
  ).trim();

  // New general memberships must be reconciled against
  // their verified MembershipEnrollment records.
  // Never allow this legacy synchronization function
  // to activate them or overwrite Court Study records.
  if (
    paymentPurpose ===
    "GENERAL_MEMBERSHIP_SUBSCRIPTION"
  ) {
    console.log(
      "General membership awaiting dedicated reconciliation:",
      stripeSubscriptionId
    );

    return {
      handled: false,
      reason: "MEMBERSHIP_RECONCILIATION_REQUIRED",
    };
  }

  const stripeCustomerId =
    typeof currentSubscription?.customer === "string"
      ? currentSubscription.customer
      : String(
          currentSubscription?.customer?.id || ""
        ).trim();

  const firstItem =
    currentSubscription?.items?.data?.[0] || null;

  const stripePriceId = String(
    firstItem?.price?.id || ""
  ).trim();

  const plan = getStripePlanFromPriceId(
    stripePriceId
  );

  const email = await getStripeCustomerEmail(
    stripeCustomerId,
    fallbackEmail
  );

  if (!stripeCustomerId || !email) {
    throw new Error(
      "Stripe subscription is missing customer ID or email"
    );
  }

  const normalizedStatus = String(
    currentSubscription?.status || ""
  )
    .trim()
    .toUpperCase();

  const status =
    normalizedStatus === "ACTIVE"
      ? "ACTIVE"
      : normalizedStatus || "UNKNOWN";

  const periodEndSeconds =
    currentSubscription?.current_period_end ??
    firstItem?.current_period_end ??
    null;

  const currentPeriodEnd =
    Number.isFinite(Number(periodEndSeconds)) &&
    Number(periodEndSeconds) > 0
      ? new Date(Number(periodEndSeconds) * 1000)
      : null;

  const subscriptionData = {
    email,
    stripeCustomerId,
    stripeSubscriptionId,
    stripePriceId: stripePriceId || null,
    plan,
    status,
    currentPeriodEnd,
    cancelAtPeriodEnd:
      currentSubscription?.cancel_at_period_end === true,
  };

  // First identify an existing record by the exact
  // Stripe subscription ID, not merely by email.
  const existingBySubscriptionId =
    await prisma.subscription.findUnique({
      where: {
        stripeSubscriptionId,
      },
      select: {
        id: true,
      },
    });

  if (existingBySubscriptionId) {
    await prisma.subscription.update({
      where: {
        id: existingBySubscriptionId.id,
      },
      data: subscriptionData,
    });

    return {
      handled: true,
      action: "UPDATED",
    };
  }

  // Do not overwrite another subscription's identity.
  // A different Stripe ID requires explicit
  // reconciliation or a deliberate plan-change flow.
  const [existingByEmail, existingByCustomer] =
    await Promise.all([
      prisma.subscription.findUnique({
        where: {
          email,
        },
        select: {
          id: true,
          stripeSubscriptionId: true,
        },
      }),
      prisma.subscription.findUnique({
        where: {
          stripeCustomerId,
        },
        select: {
          id: true,
          stripeSubscriptionId: true,
        },
      }),
    ]);

  if (existingByEmail || existingByCustomer) {
    console.warn(
      "Stripe subscription identity conflict; record preserved:",
      {
        incomingSubscriptionId: stripeSubscriptionId,
        existingSubscriptionId:
          existingByEmail?.stripeSubscriptionId ||
          existingByCustomer?.stripeSubscriptionId ||
          null,
      }
    );

    return {
      handled: false,
      reason: "SUBSCRIPTION_ID_CONFLICT",
    };
  }

  try {
    await prisma.subscription.create({
      data: subscriptionData,
    });
  } catch (error) {
    // A competing webhook may have created a record.
    // Preserve it rather than overwriting its identity.
    if (error?.code === "P2002") {
      console.warn(
        "Stripe subscription uniqueness conflict; reconciliation required:",
        stripeSubscriptionId
      );

      return {
        handled: false,
        reason: "UNIQUE_CONSTRAINT_CONFLICT",
      };
    }

    throw error;
  }

  return {
    handled: true,
    action: "CREATED",
  };
};


    // =====================================================
    // MEMBERSHIP - STRIPE PAYMENT RECONCILIATION
    // =====================================================
    // Called only from verified Stripe webhook processing.
    // Does not rely on the applicant visiting a success page.

    const reconcileMembershipCheckoutSession = async (
      checkoutSessionId
    ) => {
      if (!stripe) {
        throw new Error("Stripe is not configured");
      }

      const sessionId = String(
        checkoutSessionId || ""
      ).trim();

      if (!sessionId) {
        throw new Error("Checkout Session ID is missing");
      }

      const session =
        await stripe.checkout.sessions.retrieve(sessionId);

      const metadata = session.metadata || {};

      if (metadata.paymentPurpose === "GENERAL_MEMBERSHIP_SUBSCRIPTION") {
        requireMembershipEnvironment(metadata);
      }

      if (metadata.paymentPurpose !== "GENERAL_MEMBERSHIP_SUBSCRIPTION") {
        return {
          handled: false,
          reason: "NOT_GENERAL_MEMBERSHIP",
        };
      }

      if (!isMembershipPlan(metadata.subscriptionPlan)) {
        throw new Error("Invalid membership plan in Checkout metadata");
      }

      if (
        session.mode !== "subscription" ||
        session.status !== "complete" ||
        session.payment_status !== "paid"
      ) {
        return {
          handled: false,
          reason: "PAYMENT_NOT_CONFIRMED",
        };
      }

      const enrollmentId = String(
        metadata.membershipEnrollmentId || ""
      ).trim();

      if (
        !enrollmentId ||
        session.client_reference_id !== enrollmentId
      ) {
        throw new Error(
          "Checkout Session enrollment identity mismatch"
        );
      }

      const stripeSubscriptionId =
        typeof session.subscription === "string"
          ? session.subscription
          : String(
              session.subscription?.id || ""
            ).trim();

      if (!stripeSubscriptionId) {
        throw new Error(
          "Completed checkout has no subscription ID"
        );
      }

      const subscription =
        await stripe.subscriptions.retrieve(
          stripeSubscriptionId
        );

      const subscriptionMetadata =
        subscription.metadata || {};

      const stripeCustomerId =
        typeof subscription.customer === "string"
          ? subscription.customer
          : String(
              subscription.customer?.id || ""
            ).trim();

      const sessionCustomerId =
        typeof session.customer === "string"
          ? session.customer
          : String(session.customer?.id || "").trim();

      if (
        !stripeCustomerId ||
        !sessionCustomerId ||
        stripeCustomerId !== sessionCustomerId
      ) {
        throw new Error(
          "Stripe customer identity mismatch"
        );
      }

      const item =
        subscription.items?.data?.[0] || null;

      const stripePriceId = String(
        item?.price?.id || ""
      ).trim();

      const membershipPlan = validateMembershipSubscriptionMetadata(
        metadata,
        subscriptionMetadata,
        stripePriceId
      );

      if (subscription.status !== "active") {
        return {
          handled: false,
          reason: "SUBSCRIPTION_NOT_ACTIVE",
        };
      }

      const periodEndSeconds = Number(
        item?.current_period_end ??
          subscription.current_period_end
      );

      if (
        !Number.isFinite(periodEndSeconds) ||
        periodEndSeconds * 1000 <= Date.now()
      ) {
        throw new Error(
          "Active subscription has no valid future period end"
        );
      }

      const currentPeriodEnd = new Date(
        periodEndSeconds * 1000
      );

      return prisma.$transaction(async (tx) => {
        const enrollment =
          await tx.membershipEnrollment.findUnique({
            where: {
              id: enrollmentId,
            },
          });

        if (!enrollment || enrollment.plan !== membershipPlan) {
          throw new Error(
            "Membership enrollment plan mismatch"
          );
        }

        // An already reconciled Stripe webhook is harmless.
        if (enrollment.status === "COMPLETED") {
          if (
            enrollment.stripeSubscriptionId ===
            stripeSubscriptionId
          ) {
            return {
              handled: true,
              alreadyCompleted: true,
            };
          }

          throw new Error(
            "Enrollment belongs to another subscription"
          );
        }

        if (
          ![
            "CHECKOUT_PENDING",
            "CHECKOUT_RECONCILIATION_PENDING",
          ].includes(enrollment.status)
        ) {
          throw new Error(
            "Enrollment is not awaiting payment"
          );
        }

        if (
          enrollment.checkoutSessionId &&
          enrollment.checkoutSessionId !== sessionId
        ) {
          throw new Error(
            "Checkout Session does not match enrollment"
          );
        }

        const checkoutEmail = String(
          session.customer_details?.email ||
            session.customer_email ||
            ""
        )
          .trim()
          .toLowerCase();

        if (
          checkoutEmail &&
          checkoutEmail !== enrollment.email
        ) {
          throw new Error(
            "Checkout email does not match enrollment"
          );
        }

        const existing =
          await tx.subscription.findUnique({
            where: {
              email: enrollment.email,
            },
          });

        // A different active subscription must never be
        // silently replaced by a new Checkout payment.
        if (
          existing &&
          existing.stripeSubscriptionId !==
            stripeSubscriptionId &&
          existing.status === "ACTIVE" &&
          (
            !existing.currentPeriodEnd ||
            existing.currentPeriodEnd.getTime() >
              Date.now()
          )
        ) {
          throw new Error(
            "Another active membership already exists"
          );
        }

        const subscriptionData = {
          email: enrollment.email,
          stripeCustomerId,
          stripeSubscriptionId,
          stripePriceId,
          plan: membershipPlan,
          status: "ACTIVE",
          currentPeriodEnd,
          cancelAtPeriodEnd:
            subscription.cancel_at_period_end === true,
        };

        // Claim completion before updating the subscription.
        // The surrounding transaction rolls back both changes
        // if any operation fails.
        const completed =
          await tx.membershipEnrollment.updateMany({
            where: {
              id: enrollmentId,
              status: {
                in: [
                  "CHECKOUT_PENDING",
                  "CHECKOUT_RECONCILIATION_PENDING",
                ],
              },
              checkoutSessionId: sessionId,
            },
            data: {
              status: "COMPLETED",
              stripeCustomerId,
              stripeSubscriptionId,
              completedAt: new Date(),
              checkoutAccessTokenHash: null,
              checkoutExpiresAt: null,
              checkoutAttemptKey: null,
            },
          });

        if (completed.count !== 1) {
          throw new Error(
            "Enrollment completion conflict"
          );
        }

        if (existing) {
          await tx.subscription.update({
            where: {
              id: existing.id,
            },
            data: subscriptionData,
          });
        } else {
          await tx.subscription.create({
            data: subscriptionData,
          });
        }

        return {
          handled: true,
          alreadyCompleted: false,
          enrollmentId: enrollment.id,
          email: enrollment.email,
          plan: enrollment.plan,
        };
      });
    };

    
    // =====================================================
    // BASIC MEMBERSHIP - SUBSCRIPTION LIFECYCLE
    // =====================================================
    // Synchronizes renewals, plan changes, and cancellations.
    // Never activates an enrollment before checkout reconciliation.
    // Never updates a different Stripe subscription record.

    const syncGeneralMembershipSubscription = async (
      eventSubscription
    ) => {
      const subscriptionId = String(
        eventSubscription?.id || ""
      ).trim();

      if (!stripe || !subscriptionId) {
        throw new Error(
          "General membership subscription is unavailable"
        );
      }

      // Fetch current Stripe state so an older webhook
      // cannot restore an outdated subscription status.
      const current =
        await stripe.subscriptions.retrieve(subscriptionId);

      const metadata = current.metadata || {};

      if (metadata.paymentPurpose === "GENERAL_MEMBERSHIP_SUBSCRIPTION") {
        requireMembershipEnvironment(metadata);
      }

      if (
        metadata.paymentPurpose !==
        "GENERAL_MEMBERSHIP_SUBSCRIPTION"
      ) {
        return {
          handled: false,
          reason: "NOT_GENERAL_MEMBERSHIP",
        };
      }

      const enrollmentId = String(
        metadata.membershipEnrollmentId || ""
      ).trim();

      if (!enrollmentId) {
        throw new Error(
          "General membership enrollment ID is missing"
        );
      }

      const stripeCustomerId =
        typeof current.customer === "string"
          ? current.customer
          : String(current.customer?.id || "").trim();

      if (!stripeCustomerId) {
        throw new Error(
          "General membership customer ID is missing"
        );
      }

      const item = current.items?.data?.[0] || null;

      const stripePriceId = String(
        item?.price?.id || ""
      ).trim();

      const recognizedPlan =
        getMembershipPlanFromPriceId(stripePriceId);

      const periodEndSeconds = Number(
        item?.current_period_end ??
          current.current_period_end ??
          0
      );

      const hasValidPeriod =
        Number.isFinite(periodEndSeconds) &&
        periodEndSeconds * 1000 > Date.now();

      const currentPeriodEnd =
        Number.isFinite(periodEndSeconds) &&
        periodEndSeconds > 0
          ? new Date(periodEndSeconds * 1000)
          : null;

      const stripeStatus = String(
        current.status || ""
      )
        .trim()
        .toUpperCase();

      // Fail closed if Stripe says ACTIVE but we cannot
      // recognize the plan or establish its billing period.
      const status =
        stripeStatus === "ACTIVE" &&
        (!recognizedPlan || !hasValidPeriod)
          ? "RECONCILIATION_REQUIRED"
          : stripeStatus || "UNKNOWN";

      return prisma.$transaction(async (tx) => {
        const enrollment =
          await tx.membershipEnrollment.findUnique({
            where: {
              id: enrollmentId,
            },
          });

        if (!enrollment) {
          throw new Error(
            "General membership enrollment not found"
          );
        }

        // Initial checkout completion establishes the
        // membership first. Earlier subscription events
        // must not grant access prematurely.
        if (
          enrollment.status !== "COMPLETED" &&
          [
            "CHECKOUT_PENDING",
            "CHECKOUT_RECONCILIATION_PENDING",
          ].includes(enrollment.status) &&
          !enrollment.stripeSubscriptionId
        ) {
          return {
            handled: true,
            deferred: true,
          };
        }

        if (
          enrollment.status !== "COMPLETED" ||
          enrollment.stripeSubscriptionId !==
            subscriptionId ||
          enrollment.stripeCustomerId !==
            stripeCustomerId
        ) {
          throw new Error(
            "General membership subscription identity mismatch"
          );
        }

        const existing =
          await tx.subscription.findUnique({
            where: {
              stripeSubscriptionId: subscriptionId,
            },
          });

        if (
          !existing ||
          existing.email !== enrollment.email ||
          existing.stripeCustomerId !== stripeCustomerId
        ) {
          throw new Error(
            "General membership subscription record mismatch"
          );
        }

        const updated =
          await tx.subscription.updateMany({
            where: {
              id: existing.id,
              stripeSubscriptionId: subscriptionId,
              email: enrollment.email,
            },
            data: {
              stripePriceId: stripePriceId || null,
              plan: recognizedPlan || existing.plan,
              status,
              currentPeriodEnd,
              cancelAtPeriodEnd:
                current.cancel_at_period_end === true,
            },
          });

        if (updated.count !== 1) {
          throw new Error(
            "General membership subscription update conflict"
          );
        }

        return {
          handled: true,
          deferred: false,
          status,
          plan: recognizedPlan || existing.plan,
        };
      });
    };

    const releaseCourtStudyForActiveSubscriber = (
      courtStudyRequestId
    ) =>
      releaseCourtStudyRequestForActiveSubscriber({
        courtStudyRequestId,
        prisma,
        isActiveSubscriberEmail,
        sendApprovalEmail:
          sendCommunityHostedZoomApprovalEmail,
      });
    
    try {
      switch (event.type) {
        case "checkout.session.completed": {
          const session = event.data.object;

          const checkoutPaymentPurpose = String(
            session?.metadata?.paymentPurpose || ""
          ).trim();

          if (
            checkoutPaymentPurpose === "COURT_STUDY_NON_SUBSCRIBER"
          ) {
            if (
              String(session?.payment_status || "")
                .trim()
                .toLowerCase() !== "paid"
            ) {
              console.log(
                "ℹ️ Court Study checkout completed but payment is not yet paid:",
                session?.id,
                session?.payment_status
              );
              break;
            }

            const requestId = String(
              session?.metadata?.courtStudyRequestId ||
                session?.client_reference_id ||
                ""
            ).trim();

            if (!requestId) {
              throw new Error(
                "Paid Court Study checkout is missing courtStudyRequestId."
              );
            }

            const existingRequest =
              await prisma.courtStudyRequest.findUnique({
                where: {
                  id: requestId,
                },
              });

            if (!existingRequest) {
              throw new Error(
                `Court Study request not found for paid checkout: ${requestId}`
              );
            }

            const existingStatus = String(
              existingRequest.status || ""
            )
              .trim()
              .toUpperCase();

            if (existingStatus !== "PENDING") {
              console.log(
                "ℹ️ Paid Court Study request already processed or no longer pending:",
                requestId,
                existingStatus
              );
              break;
            }

            const meetingFormat = String(
              existingRequest.meetingFormat || ""
            )
              .trim()
              .toUpperCase();

            if (meetingFormat !== "COMMUNITY_HOSTED") {
              throw new Error(
                `Paid non-subscriber Court Study request ${requestId} is not COMMUNITY_HOSTED.`
              );
            }

            const updatedRequest =
              await prisma.courtStudyRequest.update({
                where: {
                  id: requestId,
                },
                data: {
                  status: "APPROVED",
                },
              });

            let zoomConnectionEmailSent = false;
            let zoomConnectionEmailError = null;

            try {
              await sendCommunityHostedZoomApprovalEmail({
                requestId,
                organizerName:
                  existingRequest.organizerName ||
                  existingRequest.pastorName ||
                  "",
                organizerEmail:
                  existingRequest.organizerEmail ||
                  existingRequest.pastorEmail ||
                  "",
                hostGroupName:
                  existingRequest.hostGroupName ||
                  existingRequest.churchName ||
                  "",
                preferredStart:
                  existingRequest.preferredStart,
                timezone:
                  existingRequest.timezone,
              });

              zoomConnectionEmailSent = true;
            } catch (emailError) {
              zoomConnectionEmailError = String(
                emailError?.message || emailError
              );

              console.error(
                "❌ PAID COURT STUDY ZOOM APPROVAL EMAIL FAILED:",
                requestId,
                emailError
              );
            }

            console.log(
              "✅ COURT STRIPE COURT STUDY PAYMENT CONFIRMED:",
              requestId,
              session.id,
              updatedRequest.status,
              {
                zoomConnectionEmailSent,
                zoomConnectionEmailError,
              }
            );

            break;
          }

          
          // Reconcile general membership separately from
          // the existing Court Study subscription workflow.
          const membershipPaymentPurpose = String(
            session?.metadata?.paymentPurpose || ""
          ).trim();

          if (
            membershipPaymentPurpose ===
            "GENERAL_MEMBERSHIP_SUBSCRIPTION"
          ) {
            const membershipResult =
              await reconcileMembershipCheckoutSession(
                session.id
              );

            if (!membershipResult.handled) {
  console.error(
    "Membership reconciliation remains pending:",
    session.id,
    membershipResult.reason
  );

  throw new Error(
    "Membership payment reconciliation incomplete: " +
    membershipResult.reason
  );
}

            await sendMembershipActivationConfirmation(
              membershipResult,
              sendEmail
            );

            break;
          }

          
          const stripeSubscriptionId =
            typeof session?.subscription === "string"
              ? session.subscription
              : String(session?.subscription?.id || "").trim();

          if (!stripeSubscriptionId) {
            console.warn(
              "⚠️ Stripe checkout session completed without a subscription ID"
            );
            break;
          }

          const subscription =
            await stripe.subscriptions.retrieve(
              stripeSubscriptionId
            );

          await syncStripeSubscription(
            subscription,
            session?.customer_details?.email ||
              session?.customer_email ||
              ""
          );

                    const paymentPurpose = String(
            session?.metadata?.paymentPurpose || ""
          ).trim();

          if (
            paymentPurpose === "COURT_STUDY_SUBSCRIPTION"
          ) {
            const courtStudyRequestId = String(
              session?.metadata?.courtStudyRequestId ||
                session?.client_reference_id ||
                ""
            ).trim();

            if (!courtStudyRequestId) {
              throw new Error(
                "Court Study subscription checkout is missing courtStudyRequestId."
              );
            }

       const releaseResult =
  await releaseCourtStudyForActiveSubscriber(
    courtStudyRequestId
  );

console.log(
  "ℹ️ COURT STUDY SUBSCRIPTION CHECKOUT RELEASE RESULT:",
  courtStudyRequestId,
  releaseResult
);
            
          }

          break;
          
        }

     case "customer.subscription.created":
case "customer.subscription.updated": {
  const subscription = event.data.object;

// Route general membership subscription events separately.
const generalMembershipPurpose = String(
  subscription?.metadata?.paymentPurpose || ""
).trim();

if (
  generalMembershipPurpose ===
  "GENERAL_MEMBERSHIP_SUBSCRIPTION"
) {
  const membershipLifecycleResult =
    await syncGeneralMembershipSubscription(
      subscription
    );

  if (!membershipLifecycleResult.handled) {
    throw new Error(
      "General membership lifecycle reconciliation failed: " +
      membershipLifecycleResult.reason
    );
  }

  break;
}
  
  await syncStripeSubscription(subscription);

  const paymentPurpose = String(
    subscription?.metadata?.paymentPurpose || ""
  ).trim();

  const courtStudyRequestId = String(
    subscription?.metadata?.courtStudyRequestId || ""
  ).trim();

  if (
    paymentPurpose === "COURT_STUDY_SUBSCRIPTION" &&
    courtStudyRequestId
  ) {
    const releaseResult =
      await releaseCourtStudyForActiveSubscriber(
        courtStudyRequestId
      );

    console.log(
      "ℹ️ COURT STUDY SUBSCRIPTION EVENT RELEASE RESULT:",
      courtStudyRequestId,
      event.type,
      releaseResult
    );
  }

  break;
}

case "customer.subscription.deleted": {
  const subscription = event.data.object;

  const generalMembershipPurpose = String(
    subscription?.metadata?.paymentPurpose || ""
  ).trim();

  if (
    generalMembershipPurpose ===
    "GENERAL_MEMBERSHIP_SUBSCRIPTION"
  ) {
    const membershipLifecycleResult =
      await syncGeneralMembershipSubscription(
        subscription
      );

    if (!membershipLifecycleResult.handled) {
      throw new Error(
        "General membership cancellation reconciliation failed: " +
        membershipLifecycleResult.reason
      );
    }

    break;
  }

  // Preserve the existing Court Study subscription flow.
  await syncStripeSubscription(subscription);
  break;
}
          
        default:
          console.log(
            "ℹ️ Stripe webhook event ignored:",
            event.type
          );
      }
    } catch (error) {
      console.error(
        "❌ Stripe webhook processing failed:",
        error?.message || error
      );

      return res.status(500).json({
        success: false,
        error: "Stripe webhook processing failed",
      });
    }

    return res.status(200).json({
      received: true,
    });
  }
);

// ============================================================
// EMETSAYS STRIPE WEBHOOK
// One-time non-subscriber Court Study payments.
//
// IMPORTANT: Must remain above app.use(express.json()) so Stripe
// signature verification receives the original raw request body.
// ============================================================

app.post(
  "/api/emetsays/stripe/webhook",
  express.raw({ type: "application/json" }),
  async (req, res) => {
    if (!emetsaysStripe) {
      console.error("❌ EmetSays Stripe is not configured");

      return res.status(503).json({
        success: false,
        error: "EmetSays Stripe is not configured",
      });
    }

    const webhookSecret = String(
      process.env.EMETSAYS_STRIPE_WEBHOOK_SECRET || ""
    ).trim();

    if (!webhookSecret) {
      console.error(
        "❌ EMETSAYS_STRIPE_WEBHOOK_SECRET is not configured"
      );

      return res.status(503).json({
        success: false,
        error: "EmetSays Stripe webhook is not configured",
      });
    }

    const signature = req.get("stripe-signature");

    if (!signature) {
      console.warn(
        "⚠️ EmetSays Stripe webhook missing signature"
      );

      return res.status(400).json({
        success: false,
        error: "Missing Stripe signature",
      });
    }

    let event;

    try {
      event = emetsaysStripe.webhooks.constructEvent(
        req.body,
        signature,
        webhookSecret
      );
    } catch (error) {
      console.warn(
        "⚠️ EmetSays Stripe webhook signature verification failed:",
        error?.message || error
      );

      return res.status(400).json({
        success: false,
        error: "Invalid Stripe webhook signature",
      });
    }

    console.log(
      "📩 EMETSAYS STRIPE WEBHOOK HIT:",
      event.type
    );

    try {
      if (event.type === "checkout.session.completed") {
        const session = event.data.object;

        const paymentPurpose = String(
          session?.metadata?.paymentPurpose || ""
        ).trim();

        if (
          paymentPurpose !== "COURT_STUDY_NON_SUBSCRIBER"
        ) {
          console.log(
            "ℹ️ EmetSays checkout ignored because paymentPurpose does not match:",
            paymentPurpose || "(missing)"
          );

          return res.status(200).json({
            received: true,
            ignored: true,
          });
        }

        if (
          String(session?.payment_status || "")
            .trim()
            .toLowerCase() !== "paid"
        ) {
          console.log(
            "ℹ️ EmetSays Court Study checkout completed but payment is not yet paid:",
            session?.id,
            session?.payment_status
          );

          return res.status(200).json({
            received: true,
            paymentConfirmed: false,
          });
        }

        const requestId = String(
          session?.metadata?.courtStudyRequestId ||
          session?.client_reference_id ||
          ""
        ).trim();

        if (!requestId) {
          throw new Error(
            "Paid EmetSays Court Study checkout is missing courtStudyRequestId."
          );
        }

        const existingRequest =
          await prisma.courtStudyRequest.findUnique({
            where: {
              id: requestId,
            },
          });

        if (!existingRequest) {
          throw new Error(
            `Court Study request not found for paid checkout: ${requestId}`
          );
        }

        const existingStatus = String(
          existingRequest.status || ""
        )
          .trim()
          .toUpperCase();

        if (existingStatus !== "PENDING") {
          console.log(
            "ℹ️ Paid Court Study request already processed or no longer pending:",
            requestId,
            existingStatus
          );

          return res.status(200).json({
            received: true,
            paymentConfirmed: true,
            requestId,
            status: existingStatus,
            alreadyProcessed: true,
          });
        }

        const meetingFormat = String(
          existingRequest.meetingFormat || ""
        )
          .trim()
          .toUpperCase();

        if (meetingFormat !== "COMMUNITY_HOSTED") {
          throw new Error(
            `Paid non-subscriber Court Study request ${requestId} is not COMMUNITY_HOSTED.`
          );
        }

        const updatedRequest =
          await prisma.courtStudyRequest.update({
            where: {
              id: requestId,
            },
            data: {
              status: "APPROVED",
            },
          });

        let zoomConnectionEmailSent = false;
        let zoomConnectionEmailError = null;

        try {
          await sendCommunityHostedZoomApprovalEmail({
            requestId,
            organizerName:
              existingRequest.organizerName ||
              existingRequest.pastorName ||
              "",
            organizerEmail:
              existingRequest.organizerEmail ||
              existingRequest.pastorEmail ||
              "",
            hostGroupName:
              existingRequest.hostGroupName ||
              existingRequest.churchName ||
              "",
            preferredStart:
              existingRequest.preferredStart,
            timezone:
              existingRequest.timezone,
          });

          zoomConnectionEmailSent = true;
        } catch (emailError) {
          zoomConnectionEmailError = String(
            emailError?.message || emailError
          );

          console.error(
            "❌ PAID COURT STUDY ZOOM APPROVAL EMAIL FAILED:",
            requestId,
            emailError
          );
        }

        console.log(
          "✅ EMETSAYS COURT STUDY PAYMENT CONFIRMED:",
          requestId,
          session.id
        );

        return res.status(200).json({
          received: true,
          paymentConfirmed: true,
          requestId,
          status: updatedRequest.status,
          zoomConnectionEmailSent,
          zoomConnectionEmailError,
        });
      }

      return res.status(200).json({
        received: true,
        ignored: true,
      });
    } catch (error) {
      console.error(
        "❌ EMETSAYS STRIPE WEBHOOK PROCESSING FAILED:",
        error?.message || error
      );

      return res.status(500).json({
        success: false,
        error: "EmetSays Stripe webhook processing failed",
      });
    }
  }
);

// Preserve original Zoom webhook request bodies
// for HMAC signature verification.
app.use(
  [
    "/zoom/webhook",
    "/zoom/s2s-webhook",
    "/zoom/connect-webhook",
    "/zoom/connect-webhook/dev",
  ],
  express.raw({ type: "application/json" })
);

app.use(express.json());

// ============================================================
// EMETSAYS COURT STUDY PAYMENT STATUS
// Read-only confirmation used by the payment-success page.
// Validates the Stripe Checkout Session against the request ID
// before returning any Court Study status information.
// ============================================================

app.get(
  "/api/emetsays/stripe/court-study-payment-status",
  async (req, res) => {
    if (!stripe) {
      return res.status(503).json({
        success: false,
      error: "Court Stripe is not configured",  
      });
    }

    const requestId = String(
      req.query.requestId || ""
    ).trim();

    const sessionId = String(
      req.query.session_id || ""
    ).trim();

    if (!requestId || !sessionId) {
      return res.status(400).json({
        success: false,
        error: "requestId and session_id are required",
      });
    }

    try {
      const session =
        await stripe.checkout.sessions.retrieve(
          sessionId
        );

      const paymentPurpose = String(
        session?.metadata?.paymentPurpose || ""
      ).trim();

      const sessionRequestId = String(
        session?.metadata?.courtStudyRequestId ||
        session?.client_reference_id ||
        ""
      ).trim();

      if (
        paymentPurpose !== "COURT_STUDY_NON_SUBSCRIBER" ||
        sessionRequestId !== requestId
      ) {
        return res.status(403).json({
          success: false,
          error:
            "This Stripe Checkout Session does not match this Court Study request.",
        });
      }

      const paymentConfirmed =
        String(session?.payment_status || "")
          .trim()
          .toLowerCase() === "paid";

      if (!paymentConfirmed) {
        return res.status(200).json({
          success: true,
          paymentConfirmed: false,
          requestId,
          status: "PENDING",
          zoomReady: false,
          zoomAuthorizationPath: null,
        });
      }

      const courtStudyRequest =
        await prisma.courtStudyRequest.findUnique({
          where: {
            id: requestId,
          },
          select: {
            id: true,
            status: true,
            meetingFormat: true,
          },
        });

      if (!courtStudyRequest) {
        return res.status(404).json({
          success: false,
          error: "Court Study request not found",
        });
      }

      const requestStatus = String(
        courtStudyRequest.status || ""
      )
        .trim()
        .toUpperCase();

      const meetingFormat = String(
        courtStudyRequest.meetingFormat || ""
      )
        .trim()
        .toUpperCase();

      const zoomReady =
        requestStatus === "APPROVED" &&
        meetingFormat === "COMMUNITY_HOSTED";

      return res.status(200).json({
        success: true,
        paymentConfirmed: true,
        requestId,
        status: requestStatus,
        zoomReady,
        zoomAuthorizationPath: zoomReady
          ? `/court-study/zoom/authorize-organizer/${encodeURIComponent(
              requestId
            )}`
          : null,
      });
    } catch (error) {
      console.error(
        "❌ EMETSAYS COURT STUDY PAYMENT STATUS CHECK FAILED:",
        error?.message || error
      );

      return res.status(500).json({
        success: false,
        error:
          "Unable to confirm the Court Study payment status",
      });
    }
  }
);

// ============================================================
// COURT STUDY PAYMENT CONTINUATION STATUS
// Public minimal status used by the durable email return page.
// Requires the request-specific signed continuation token.
// ============================================================

app.get(
  "/api/court-study/continuation-status",
  async (req, res) => {
    try {
      const requestId = String(
        req.query.requestId || ""
      ).trim();

      const continuationToken = String(
        req.query.token || ""
      ).trim();

      if (!requestId || !continuationToken) {
        return res.status(400).json({
          success: false,
          error:
            "requestId and continuation token are required",
        });
      }

      if (
        !verifyCourtStudyContinuationToken(
          requestId,
          continuationToken
        )
      ) {
        return res.status(403).json({
          success: false,
          error: "Invalid Court Study continuation link",
        });
      }

      const courtStudyRequest =
        await prisma.courtStudyRequest.findUnique({
          where: {
            id: requestId,
          },
          select: {
            id: true,
            status: true,
            meetingFormat: true,
            organizerEmail: true,
            pastorEmail: true,
          },
        });

      if (!courtStudyRequest) {
        return res.status(404).json({
          success: false,
          error: "Court Study request not found",
        });
      }

      const status = String(
        courtStudyRequest.status || ""
      )
        .trim()
        .toUpperCase();

      const meetingFormat = String(
        courtStudyRequest.meetingFormat || ""
      )
        .trim()
        .toUpperCase();

      const organizerEmail = String(
        courtStudyRequest.organizerEmail ||
          courtStudyRequest.pastorEmail ||
          ""
      )
        .trim()
        .toLowerCase();

      const activeSubscriber = organizerEmail
        ? await isActiveSubscriberEmail(
            organizerEmail
          )
        : false;

      const paymentChoiceAvailable =
        status === "PENDING" &&
        meetingFormat === "COMMUNITY_HOSTED" &&
        !activeSubscriber;

      const zoomReady =
        status === "APPROVED" &&
        meetingFormat === "COMMUNITY_HOSTED";

      return res.status(200).json({
        success: true,
        requestId,
        status,
        paymentChoiceAvailable,
        activeSubscriber,
        zoomReady,
        zoomAuthorizationPath: zoomReady
          ? `/court-study/zoom/authorize-organizer/${encodeURIComponent(
              requestId
            )}`
          : null,
      });
    } catch (error) {
      console.error(
        "❌ COURT STUDY CONTINUATION STATUS FAILED:",
        error?.message || error
      );

      return res.status(500).json({
        success: false,
        error:
          "Unable to retrieve Court Study continuation status",
      });
    }
  }
);

// ============================================================
// COURT STUDY ONE-TIME PAYMENT CHECKOUT
// Creates a fresh Stripe Checkout Session when an organizer
// returns from the payment-required email.
// ============================================================

app.post(
  "/api/court-study/one-time-checkout",
  async (req, res) => {
    try {
      if (!stripe || !courtStudyOneTimePriceId) {
        return res.status(503).json({
          success: false,
          error: "Court Study payment checkout is temporarily unavailable.",
        });
      }

      const requestId = String(
        req.body?.requestId || ""
      ).trim();

      const continuationToken = String(
        req.body?.token || ""
      ).trim();

      if (!requestId || !continuationToken) {
        return res.status(400).json({
          success: false,
          error:
            "requestId and continuation token are required",
        });
      }

      if (
        !verifyCourtStudyContinuationToken(
          requestId,
          continuationToken
        )
      ) {
        return res.status(403).json({
          success: false,
          error: "Invalid Court Study continuation link",
        });
      }

      const courtStudyRequest =
        await prisma.courtStudyRequest.findUnique({
          where: {
            id: requestId,
          },
        });

      if (!courtStudyRequest) {
        return res.status(404).json({
          success: false,
          error: "Court Study request not found",
        });
      }

      const status = String(
        courtStudyRequest.status || ""
      )
        .trim()
        .toUpperCase();

      if (status !== "PENDING") {
        return res.status(409).json({
          success: false,
          error:
            "This Court Study request is no longer awaiting payment.",
        });
      }

      const meetingFormat = String(
        courtStudyRequest.meetingFormat || ""
      )
        .trim()
        .toUpperCase();

      if (meetingFormat !== "COMMUNITY_HOSTED") {
        return res.status(400).json({
          success: false,
          error:
            "This payment path is only available for community-hosted Court Study requests.",
        });
      }

      const organizerEmail = String(
        courtStudyRequest.organizerEmail ||
          courtStudyRequest.pastorEmail ||
          ""
      )
        .trim()
        .toLowerCase();

      if (!organizerEmail) {
        return res.status(400).json({
          success: false,
          error:
            "This Court Study request does not have an organizer email.",
        });
      }

      const activeSubscriber =
        await isActiveSubscriberEmail(
          organizerEmail
        );

      if (activeSubscriber) {
        return res.status(409).json({
          success: false,
          error:
            "This organizer already has an active subscription.",
        });
      }

      const checkoutSession =
        await stripe.checkout.sessions.create({
          mode: "payment",
          line_items: [
            {
             price: courtStudyOneTimePriceId,
              quantity: 1,
            },
          ],
          customer_email: organizerEmail,
          client_reference_id: requestId,
          metadata: {
            courtStudyRequestId: requestId,
            paymentPurpose:
              "COURT_STUDY_NON_SUBSCRIBER",
          },
          success_url:
            "https://www.courtofcompassion.com/court-study/payment-success" +
            `?requestId=${encodeURIComponent(
              requestId
            )}` +
            "&session_id={CHECKOUT_SESSION_ID}",
          cancel_url:
            "https://www.courtofcompassion.com/court-study/continue" +
            `?requestId=${encodeURIComponent(
              requestId
            )}`,
        });

      return res.status(201).json({
        success: true,
        requestId,
        checkoutUrl: checkoutSession.url,
      });
    } catch (error) {
      console.error(
        "❌ COURT STUDY ONE-TIME CHECKOUT FAILED:",
        error?.message || error
      );

      return res.status(500).json({
        success: false,
        error:
          "Unable to start the Court Study payment checkout",
      });
    }
  }
);

// ============================================================
// COURT STUDY SUBSCRIPTION CHECKOUT
// Allows a pending non-subscriber Court Study organizer to
// choose an existing membership plan and subscribe through Stripe.
// ============================================================

app.post(
  "/api/court-study/subscription-checkout",
  async (req, res) => {
    try {
      if (!stripe) {
        return res.status(503).json({
          success: false,
          error: "Subscription checkout is temporarily unavailable.",
        });
      }

      const requestId = String(
        req.body?.requestId || ""
      ).trim();

      const rawRequestedPlan = String(
  req.body?.plan || ""
)
  .trim()
  .toUpperCase();

const requestedPlan =
  rawRequestedPlan === "CHURCH"
    ? "CHURCH_INDIVIDUAL"
    : rawRequestedPlan === "CHURCH GROUP"
    ? "CHURCH_GROUP"
    : rawRequestedPlan;

      if (!requestId) {
        return res.status(400).json({
          success: false,
          error: "Court Study request ID is required.",
        });
      }

            const token = String(
        req.body?.token || ""
      ).trim();

      if (
        !token ||
        !verifyCourtStudyContinuationToken(requestId, token)
      ) {
        return res.status(403).json({
          success: false,
          error:
            "This Court Study continuation link is invalid or incomplete.",
        });
      }
      
      const priceByPlan = {
        BASIC: String(
          process.env.STRIPE_PRICE_BASIC || ""
        ).trim(),

        CHURCH_INDIVIDUAL: String(
          process.env.STRIPE_PRICE_CHURCH_INDIVIDUAL || ""
        ).trim(),

        CHURCH_GROUP: String(
          process.env.STRIPE_PRICE_CHURCH_GROUP || ""
        ).trim(),
      };

      const stripePriceId = priceByPlan[requestedPlan];

      if (!stripePriceId) {
        return res.status(400).json({
          success: false,
          error: "A valid subscription plan is required.",
        });
      }

      const courtStudyRequest =
        await prisma.courtStudyRequest.findUnique({
          where: {
            id: requestId,
          },
        });

      if (!courtStudyRequest) {
        return res.status(404).json({
          success: false,
          error: "Court Study request not found.",
        });
      }

      const requestStatus = String(
        courtStudyRequest.status || ""
      )
        .trim()
        .toUpperCase();

      if (requestStatus !== "PENDING") {
        return res.status(409).json({
          success: false,
          error:
            "This Court Study request is no longer awaiting subscriber qualification.",
        });
      }

      const meetingFormat = String(
        courtStudyRequest.meetingFormat || ""
      )
        .trim()
        .toUpperCase();

      if (meetingFormat !== "COMMUNITY_HOSTED") {
        return res.status(400).json({
          success: false,
          error:
            "Subscription checkout is only available for community-hosted Court Study requests.",
        });
      }

      const organizerEmail = String(
        courtStudyRequest.organizerEmail ||
        courtStudyRequest.pastorEmail ||
        ""
      )
        .trim()
        .toLowerCase();

      if (!organizerEmail) {
        return res.status(400).json({
          success: false,
          error:
            "This Court Study request does not have an organizer email.",
        });
      }

      const checkoutSession =
        await stripe.checkout.sessions.create({
          mode: "subscription",

          line_items: [
            {
              price: stripePriceId,
              quantity: 1,
            },
          ],

          customer_email: organizerEmail,
          client_reference_id: requestId,

          metadata: {
            courtStudyRequestId: requestId,
            paymentPurpose: "COURT_STUDY_SUBSCRIPTION",
            subscriptionPlan: requestedPlan,
          },

          subscription_data: {
            metadata: {
              courtStudyRequestId: requestId,
              paymentPurpose: "COURT_STUDY_SUBSCRIPTION",
              subscriptionPlan: requestedPlan,
            },
          },

          success_url:
            `https://www.courtofcompassion.com/court-study/subscription-success` +
            `?requestId=${encodeURIComponent(requestId)}` +
            `&session_id={CHECKOUT_SESSION_ID}`,

          cancel_url:
            `https://www.courtofcompassion.com/court-study/subscription-cancelled` +
            `?requestId=${encodeURIComponent(requestId)}`,
        });

      return res.status(201).json({
        success: true,
        requestId,
        plan: requestedPlan,
        checkoutUrl: checkoutSession.url,
      });
    } catch (error) {
      console.error(
        "❌ COURT STUDY SUBSCRIPTION CHECKOUT FAILED:",
        error?.message || error
      );

      return res.status(500).json({
        success: false,
        error:
          "Unable to start Court Study subscription checkout.",
      });
    }
  }
);

// ============================================================
// MEMBERSHIP — EMAIL VERIFICATION AND ENROLLMENT
// ============================================================

const memberPortalRateLimiter = rateLimit({
  windowMs: 60 * 1000,
  limit: 30,
  standardHeaders: "draft-8",
  legacyHeaders: false,
  message: {
    success: false,
    error: "Too many requests. Please try again later.",
  },
});

app.get(
  MEMBER_PORTAL_PATH,
  memberPortalRateLimiter,
  createMemberPortalAuthenticationMiddleware(),
  createMemberPortalSubscriptionHandler(prisma)
);

// ID43.1 - Permanent Court Personal Identity

const memberProfileRateLimiter = rateLimit({
  windowMs: 60 * 1000,
  limit: 30,
  standardHeaders: "draft-8",
  legacyHeaders: false,
  message: {
    success: false,
    code: "PROFILE_RATE_LIMITED",
  },
});

function setMemberProfileNoStore(req, res, next) {
  res.set("Cache-Control", "no-store");
  return next();
}

app.post(
  "/api/member/profile/initialize",
  setMemberProfileNoStore,
  memberProfileRateLimiter,
  createMemberProfileAuthenticationMiddleware({
    endpoint: MEMBER_PROFILE_ENDPOINTS.INITIALIZE,
  }),
  createMemberProfileInitializeHandler(prisma)
);

app.get(
  "/api/member/profile/me",
  setMemberProfileNoStore,
  memberProfileRateLimiter,
  createMemberProfileAuthenticationMiddleware({
    endpoint: MEMBER_PROFILE_ENDPOINTS.ME,
  }),
  createMemberProfileMeHandler(prisma)
);


const MEMBERSHIP_VERIFICATION_TTL_MS = 30 * 60 * 1000;

const membershipEnrollmentRateLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: 5,
  standardHeaders: "draft-8",
  legacyHeaders: false,
  message: {
    success: false,
    error: "Too many enrollment requests. Please try again later.",
  },
});

const membershipCheckoutStatusRateLimiter = rateLimit({
  windowMs: 60 * 1000,
  limit: 60,
  standardHeaders: "draft-8",
  legacyHeaders: false,
});

app.get(
  "/api/membership/checkout-status",
  membershipCheckoutStatusRateLimiter,
  createMembershipCheckoutStatusHandler(prisma)
);

function createMembershipVerificationToken() {
  const token = crypto.randomBytes(32).toString("hex");

  const tokenHash = crypto
    .createHash("sha256")
    .update(token)
    .digest("hex");

  return {
    token,
    tokenHash,
    expiresAt: new Date(
      Date.now() + MEMBERSHIP_VERIFICATION_TTL_MS
    ),
  };
}


const MEMBERSHIP_PENDING_STATUSES = [
  "PENDING_VERIFICATION",
  "EMAIL_VERIFIED",
  "CHECKOUT_PENDING",
  "CHECKOUT_RECONCILIATION_PENDING",
];

const MEMBERSHIP_EMAIL_COOLDOWN_MS = 60 * 1000;

const membershipVerificationResponse = {
  success: true,
  message:
    "If this email is eligible, a verification message will be sent. " +
    "The link is valid for 30 minutes. If it expires, request a new one.",
};


function hashMembershipToken(token) {
  return crypto
    .createHash("sha256")
    .update(token)
    .digest("hex");
}

const membershipSiteUrl = new URL(
  process.env.MEMBERSHIP_SITE_ORIGIN ||
    "https://www.courtofcompassion.com"
);

if (
  !["http:", "https:"].includes(membershipSiteUrl.protocol) ||
  membershipSiteUrl.username ||
  membershipSiteUrl.password ||
  membershipSiteUrl.pathname !== "/" ||
  membershipSiteUrl.search ||
  membershipSiteUrl.hash
) {
  throw new Error(
    "MEMBERSHIP_SITE_ORIGIN must be a valid HTTP(S) origin"
  );
}

const MEMBERSHIP_SITE_ORIGIN = membershipSiteUrl.origin;

async function sendMembershipVerificationEmail(
  email,
  token,
  plan,
  continuation = null
) {
  const planName = getMembershipPlanName(plan);
  if (!planName) {
    throw new Error("Invalid membership enrollment plan");
  }

  const verificationUrl = buildMembershipVerificationUrl(
    MEMBERSHIP_SITE_ORIGIN,
    token,
    continuation
  );

  const body = [
    `Court of Compassion — ${planName}`,
    "",
    "Please verify your email address to continue your enrollment.",
    "",
    verificationUrl,
    "",
    "This verification link expires in 30 minutes.",
    "",
    "If it expires, return to the Membership page and request",
    "a new verification email. You do not need to pay or start over.",
    "",
    "If you did not request membership, you may ignore this email.",
  ].join("\n");

  await sendEmail(
    email,
    `Verify your Court of Compassion ${planName} email`,
    body
  );
}


async function requestMembershipVerification(
  email,
  plan = null,
  continuation = null
) {
  const activeSubscriber =
    await isActiveSubscriberEmail(email);

  if (activeSubscriber) {
    return false;
  }

  const existing =
    await prisma.membershipEnrollment.findFirst({
      where: {
        email,
        ...(plan ? { plan } : {}),
        status: {
          in: MEMBERSHIP_PENDING_STATUSES,
        },
      },
      orderBy: {
        createdAt: "desc",
      },
    });

  // Retain the existing protection against repeated emails.
  if (
    existing?.updatedAt &&
    Date.now() - existing.updatedAt.getTime() <
      MEMBERSHIP_EMAIL_COOLDOWN_MS &&
    !continuation
  ) {
    return false;
  }

  let recoveryAllowed = false;

  if (existing) {
    if (existing.status === "PENDING_VERIFICATION") {
      // Ordinary resend: replace the previous verification link.
    } else if (existing.status === "EMAIL_VERIFIED") {
      // No Stripe Checkout Session was started.
      // Reauthorize without creating another enrollment.
      if (
        existing.checkoutSessionId ||
        existing.checkoutAttemptKey ||
        existing.stripeSubscriptionId ||
        existing.stripeCustomerId
      ) {
        return false;
      }

      recoveryAllowed = true;
    } else if (existing.status === "CHECKOUT_PENDING") {
      // Never reset an in-progress or completed checkout.
      if (
        !stripe ||
        !existing.checkoutSessionId ||
        existing.stripeSubscriptionId ||
        existing.stripeCustomerId
      ) {
        return false;
      }

      const session =
        await stripe.checkout.sessions.retrieve(
          existing.checkoutSessionId
        );

      // Recovery requires a positively identified membership session.
      
      // Confirm that this session belongs to the
      // same verified membership enrollment.
      const belongsToEnrollment =
        session.id === existing.checkoutSessionId &&
        session.mode === "subscription" &&
        !session.subscription &&
        session.client_reference_id === existing.id &&
        session.metadata?.paymentPurpose ===
          "GENERAL_MEMBERSHIP_SUBSCRIPTION" &&
        session.metadata?.subscriptionPlan === existing.plan &&
        session.metadata?.membershipEnrollmentId ===
          existing.id;

      if (!belongsToEnrollment) {
        return false;
      }

      if (
        session.status === "expired" &&
        session.payment_status === "unpaid"
      ) {
        // Expired and unpaid: reset the enrollment to
        // PENDING_VERIFICATION using the existing
        // recoveryAllowed logic below.
        recoveryAllowed = true;
      } else if (
        session.status === "open" &&
        session.payment_status === "unpaid"
      ) {
        // Still open: issue a fresh verification email
        // without changing CHECKOUT_PENDING or clearing
        // checkoutSessionId or checkoutAttemptKey.
        recoveryAllowed = false;
      } else {
        // Completed, paid, or uncertain sessions must
        // not be reauthorized through this function.
        return false;
      }

    } else {
      // Reconciliation-pending or unknown states require
      // review, not automatic reauthorization.
      return false;
    }
  }

  const verification =
    createMembershipVerificationToken();

  if (existing) {
    const updated =
      await prisma.membershipEnrollment.updateMany({
        where: {
          id: existing.id,
          status: existing.status,
          updatedAt: existing.updatedAt,
          checkoutSessionId: existing.checkoutSessionId,
        },
        data: {
          verificationTokenHash:
            verification.tokenHash,
          verificationExpiresAt:
            verification.expiresAt,

          ...(recoveryAllowed
            ? {
                status: "PENDING_VERIFICATION",
                checkoutAccessTokenHash: null,
                checkoutExpiresAt: null,
                checkoutAttemptKey: null,
                checkoutSessionId: null,
              }
            : {}),
        },
      });

    // Another request may have changed this enrollment.
    // Do not send a token that was not successfully saved.
    if (updated.count !== 1) {
      return false;
    }
  } else {
    try {
      await prisma.membershipEnrollment.create({
        data: {
          email,
          plan: plan || "BASIC",
          status: "PENDING_VERIFICATION",
          verificationTokenHash:
            verification.tokenHash,
          verificationExpiresAt:
            verification.expiresAt,
        },
      });
    } catch (error) {
      if (error?.code === "P2002") {
        return false;
      }

      throw error;
    }
  }

  await sendMembershipVerificationEmail(
    email,
    verification.token,
    existing?.plan || plan || "BASIC",
    continuation
  );
  return true;
}

const courtStudyMembershipEnrollmentHandler =
  createCourtStudyMembershipEnrollmentHandler({
    prisma,
    verifyContinuationToken: verifyCourtStudyContinuationToken,
    isActiveSubscriberEmail,
    requestMembershipVerification,
  });

const courtStudyMembershipContinuationHandler =
  createCourtStudyMembershipContinuationHandler({
    prisma,
    verifyContinuationToken: verifyCourtStudyContinuationToken,
    isActiveSubscriberEmail,
    sendApprovalEmail: sendCommunityHostedZoomApprovalEmail,
  });

app.post(
  "/api/court-study/membership-enroll",
  membershipEnrollmentRateLimiter,
  courtStudyMembershipEnrollmentHandler
);

app.post(
  "/api/court-study/membership-continuation",
  membershipEnrollmentRateLimiter,
  courtStudyMembershipContinuationHandler
);

// Start membership enrollment.
// No Stripe payment is initiated by this endpoint.
app.post(
  "/api/membership/enroll",
  membershipEnrollmentRateLimiter,
  async (req, res) => {
    const email = normalizeMembershipEmail(req.body?.email);

    const plan = normalizeMembershipPlan(req.body?.plan);

    if (!email || !plan) {
      return res.status(400).json({
        success: false,
        error: "A valid email and membership plan are required.",
      });
    }

    try {
      await requestMembershipVerification(email, plan);

      return res.status(200).json(
        membershipVerificationResponse
      );
    } catch (error) {
      console.error(
        "Membership enrollment failed:",
        error?.code || error?.message || "Unknown error"
      );

      return res.status(503).json({
        success: false,
        error:
          "Membership enrollment is temporarily unavailable. Please try again.",
      });
    }
  }
);

// Request another verification email.
// Previous verification links become invalid when a new token is stored.
app.post(
  "/api/membership/resend-verification",
  membershipEnrollmentRateLimiter,
  async (req, res) => {
    const email = normalizeMembershipEmail(req.body?.email);
    const plan = req.body?.plan === undefined
      ? null
      : normalizeMembershipPlan(req.body.plan);

    if (!email || (req.body?.plan !== undefined && !plan)) {
      return res.status(400).json({
        success: false,
        error: "A valid email address and membership plan are required.",
      });
    }

    try {
      await requestMembershipVerification(email, plan);

      return res.status(200).json(
        membershipVerificationResponse
      );
    } catch (error) {
      console.error(
        "Membership verification resend failed:",
        error?.code || error?.message || "Unknown error"
      );

      return res.status(503).json({
        success: false,
        error:
          "Unable to process this request right now. Please try again.",
      });
    }
  }
);

// Verify the email address.
// A valid token changes enrollment status to EMAIL_VERIFIED.

app.post(
  "/api/membership/verify",
  membershipEnrollmentRateLimiter,
  async (req, res) => {
    const token = String(req.body?.token || "").trim();

    if (!/^[a-f0-9]{64}$/i.test(token)) {
      return res.status(400).json({
        success: false,
        status: "INVALID_LINK",
        error: "This verification link is invalid.",
      });
    }

    try {
      const tokenHash = hashMembershipToken(token);

      const enrollment =
        await prisma.membershipEnrollment.findUnique({
          where: {
            verificationTokenHash: tokenHash,
          },
        });

      if (!enrollment) {
        return res.status(400).json({
          success: false,
          status: "INVALID_LINK",
          error:
            "This verification link is invalid or has already been used.",
        });
      }

      if (!isMembershipPlan(enrollment.plan)) {
        throw new Error("Invalid membership enrollment plan");
      }

      const isCheckoutResumption =
        enrollment.status === "CHECKOUT_PENDING";

      if (
        ![
          "PENDING_VERIFICATION",
          "CHECKOUT_PENDING",
        ].includes(enrollment.status)
      ) {
        return res.status(400).json({
          success: false,
          status: "INVALID_LINK",
          error:
            "This verification link is no longer available.",
        });
      }

      if (
        !enrollment.verificationExpiresAt ||
        enrollment.verificationExpiresAt.getTime() <= Date.now()
      ) {
        return res.status(410).json({
          success: false,
          status: "EXPIRED_LINK",
          error:
            "This verification link has expired. " +
            "Your enrollment is preserved. " +
            "Request another verification email.",
        });
      }

      // A pending checkout can be reauthorized only
      // while its original Stripe session is still open.
      if (isCheckoutResumption) {
        if (
          !stripe ||
          !enrollment.checkoutSessionId ||
          enrollment.stripeSubscriptionId ||
          enrollment.stripeCustomerId
        ) {
          return res.status(409).json({
            success: false,
            status: "CHECKOUT_REVIEW_REQUIRED",
            error:
              "Your checkout status requires review.",
          });
        }

        const session =
          await stripe.checkout.sessions.retrieve(
            enrollment.checkoutSessionId
          );

        if (
          session.id !== enrollment.checkoutSessionId ||
          session.status !== "open" ||
          session.payment_status !== "unpaid" ||
          session.mode !== "subscription" ||
          session.subscription ||
          session.client_reference_id !== enrollment.id ||
          session.metadata?.paymentPurpose !==
            "GENERAL_MEMBERSHIP_SUBSCRIPTION" ||
          session.metadata?.subscriptionPlan !== enrollment.plan ||
          session.metadata?.membershipEnrollmentId !==
            enrollment.id
        ) {
          return res.status(409).json({
            success: false,
            status: "CHECKOUT_REVIEW_REQUIRED",
            error:
              "The previous checkout is no longer " +
              "eligible for resumption.",
          });
        }
      }

      const checkoutAccessToken =
        crypto.randomBytes(32).toString("hex");

      const checkoutAccessTokenHash =
        hashMembershipToken(checkoutAccessToken);

      const checkoutAccessExpiresAt = new Date(
        Date.now() + 15 * 60 * 1000
      );

      // Preserve CHECKOUT_PENDING and the Stripe
      // Session ID when resuming an open checkout.
      // For first-time verification, advance to
      // EMAIL_VERIFIED as before.
      const verified =
        await prisma.membershipEnrollment.updateMany({
          where: {
            id: enrollment.id,
            status: enrollment.status,
            verificationTokenHash: tokenHash,
            verificationExpiresAt: {
              gt: new Date(),
            },
            checkoutSessionId:
              isCheckoutResumption
                ? enrollment.checkoutSessionId
                : null,
          },
          data: {
            status: isCheckoutResumption
              ? "CHECKOUT_PENDING"
              : "EMAIL_VERIFIED",
            ...(!isCheckoutResumption
              ? {
                  verifiedAt: new Date(),
                }
              : {}),

            verificationTokenHash: null,
            verificationExpiresAt: null,
            checkoutAccessTokenHash,
            checkoutExpiresAt:
              checkoutAccessExpiresAt,
          },
        });

      if (verified.count !== 1) {
        return res.status(409).json({
          success: false,
          status: "INVALID_LINK",
          error:
            "This verification link is no longer available.",
        });
      }

      return res.status(200).json({
        success: true,
        status: isCheckoutResumption
          ? "CHECKOUT_PENDING"
          : "EMAIL_VERIFIED",
        plan: enrollment.plan,
        message: isCheckoutResumption
          ? "Your email has been reauthorized. " +
            "Select Continue to Payment to resume " +
            "your existing checkout."
          : "Your email address has been verified. " +
            "Select Continue to Payment to begin " +
            `${getMembershipPlanName(enrollment.plan)} checkout.`,
        checkoutAccessToken,
        checkoutAccessExpiresAt:
          checkoutAccessExpiresAt.toISOString(),
      });
    } catch (error) {
      console.error(
        "Membership verification failed:",
        error?.code ||
          error?.message ||
          "Unknown error"
      );

      return res.status(503).json({
        success: false,
        error:
          "Email verification is temporarily unavailable. " +
          "Please try again.",
      });
    }
  }
);

// =====================================================
// MEMBERSHIP - STRIPE SUBSCRIPTION CHECKOUT
// =====================================================
// Requires a valid checkout credential issued after email
// verification. Does not activate membership or collect
// payment directly. Stripe handles the hosted checkout.

app.post(
  "/api/membership/checkout",
  membershipEnrollmentRateLimiter,
  async (req, res) => {
    const accessToken = String(
      req.body?.checkoutAccessToken || ""
    ).trim();

    if (!/^[a-f0-9]{64}$/i.test(accessToken)) {
      return res.status(403).json({
        success: false,
        error: "Invalid or expired checkout authorization.",
      });
    }

    if (!stripe) {
      return res.status(503).json({
        success: false,
        error: "Membership checkout is unavailable.",
      });
    }

    try {
      const accessTokenHash = hashMembershipToken(
        accessToken
      );

      const enrollment =
        await prisma.membershipEnrollment.findUnique({
          where: {
            checkoutAccessTokenHash: accessTokenHash,
          },
        });

      if (
  !enrollment ||
  !isMembershipPlan(enrollment.plan) ||
  !enrollment.verifiedAt ||
  !enrollment.checkoutExpiresAt ||
  enrollment.checkoutExpiresAt.getTime() <= Date.now()
) {
        return res.status(403).json({
          success: false,
          error: "Invalid or expired checkout authorization.",
        });
      }

     
if (!isMembershipCheckoutEligible(enrollment)) {
  return res.status(409).json({
    success: false,
    error: "This enrollment cannot begin checkout.",
  });
}
 
      // Fail closed before claiming checkout or requesting a Stripe session.
      const membershipEnvironment = getMembershipDeploymentEnvironment();
      if (!membershipEnvironment) {
        return res.status(503).json({
          success: false,
          error: "Membership checkout is unavailable.",
        });
      }

      const membershipPriceId = getMembershipPriceId(enrollment.plan);
      if (!membershipPriceId) {
        console.error("Membership Stripe price is not configured:", enrollment.plan);
        return res.status(503).json({
          success: false,
          error: "Membership checkout is unavailable.",
        });
      }

      
      // A new membership checkout must not replace or
      // duplicate an existing subscription record.
      // Plan changes and reactivation are separate workflows.
      const existingBillingRecord =
        await prisma.subscription.findUnique({
          where: {
            email: enrollment.email,
          },
          select: {
            id: true,
            status: true,
            stripeSubscriptionId: true,
          },
        });

      if (existingBillingRecord) {
        return res.status(409).json({
          success: false,
          status: "EXISTING_MEMBERSHIP_REVIEW_REQUIRED",
          error:
            "A subscription record already exists for " +
            "this email address. Please manage or " +
            "restore your existing membership instead " +
            "of starting another subscription.",
        });
      }


      // Repeated requests reuse an existing open session.
      if (enrollment.checkoutSessionId) {
        const existingSession =
          await stripe.checkout.sessions.retrieve(
            enrollment.checkoutSessionId
          );

        if (
          existingSession.status === "open" &&
          existingSession.url
        ) {
          return res.status(200).json({
            success: true,
            status: "CHECKOUT_PENDING",
            checkoutUrl: existingSession.url,
          });
        }

        
        // A completed checkout must be reconciled before
        // another payment attempt is permitted.
        if (
          existingSession.status === "complete" ||
          existingSession.payment_status === "paid"
        ) {
          return res.status(409).json({
            success: false,
            status: "PAYMENT_REVIEW_REQUIRED",
            error:
              "Your previous checkout has completed. " +
              "Your payment and membership status must be " +
              "confirmed before another payment can begin.",
          });
        }

        // An expired unpaid session requires a new,
        // securely verified checkout authorization.
        if (
          existingSession.status === "expired" &&
          existingSession.payment_status === "unpaid"
        ) {
          return res.status(409).json({
            success: false,
            status: "CHECKOUT_REAUTH_REQUIRED",
            error:
              "Your previous checkout has expired. " +
              "A new email verification is required " +
              "before restarting payment.",
          });
        }

        // Unknown combinations must not create a new charge.
        return res.status(409).json({
          success: false,
          status: "CHECKOUT_REVIEW_REQUIRED",
          error:
            "Your previous checkout status needs review. " +
            "Please do not start another payment.",
        });

      }

      let attemptKey = enrollment.checkoutAttemptKey;

      // Atomically claim the right to start checkout.
      if (enrollment.status === "EMAIL_VERIFIED") {
        attemptKey = crypto.randomUUID();

        const claim = await claimMembershipCheckout(
          prisma, enrollment, accessTokenHash, attemptKey
        );

        if (claim === "OTHER_CHECKOUT") {
          return res.status(409).json({
            success: false,
            status: "CHECKOUT_REVIEW_REQUIRED",
            error: "Another membership checkout is already in progress for this email.",
          });
        }

        if (claim === "EXISTING_SUBSCRIPTION") {
          return res.status(409).json({
            success: false,
            status: "EXISTING_MEMBERSHIP_REVIEW_REQUIRED",
            error: "A subscription record already exists for this email address.",
          });
        }

        if (claim !== "CLAIMED") {
          return res.status(409).json({
            success: false,
            error:
              "Checkout is already being prepared. Please retry.",
          });
        }
      }

      if (!attemptKey) {
        return res.status(409).json({
          success: false,
          error: "Checkout authorization is not available.",
        });
      }

      const membershipMetadata = {
        membershipEnrollmentId: enrollment.id,
        paymentPurpose: "GENERAL_MEMBERSHIP_SUBSCRIPTION",
        subscriptionPlan: enrollment.plan,
        membershipEnvironment,
      };

      // A stable idempotency key prevents retries from
      // creating different Stripe Checkout Sessions.
      const checkoutSession =
        await stripe.checkout.sessions.create(
          {
            mode: "subscription",
            customer_email: enrollment.email,
            client_reference_id: enrollment.id,
            line_items: [
              {
                price: membershipPriceId,
                quantity: 1,
              },
            ],
            metadata: membershipMetadata,
            subscription_data: {
              metadata: membershipMetadata,
            },

          success_url:
  new URL("/membership/success", MEMBERSHIP_SITE_ORIGIN).toString() +
  "?session_id={CHECKOUT_SESSION_ID}",
cancel_url:
  new URL("/membership/cancelled", MEMBERSHIP_SITE_ORIGIN).toString(),

          },
          {
            idempotencyKey:
              `${enrollment.plan === "BASIC" ? "basic-membership" : "membership"}-${enrollment.id}-${attemptKey}`,
          }
        );

      if (!checkoutSession.id || !checkoutSession.url) {
        throw new Error(
          "Stripe did not return a usable Checkout Session"
        );
      }

      // Save the session before exposing its payment URL.
      const saved =
        await prisma.membershipEnrollment.updateMany({
          where: {
            id: enrollment.id,
            status: "CHECKOUT_PENDING",
            checkoutAttemptKey: attemptKey,
            checkoutSessionId: null,
          },
          data: {
            checkoutSessionId: checkoutSession.id,
          },
        });

      if (saved.count !== 1) {
        const latest =
          await prisma.membershipEnrollment.findUnique({
            where: {
              id: enrollment.id,
            },
          });

        if (
          latest?.checkoutSessionId !== checkoutSession.id
        ) {
          throw new Error(
            "Checkout Session could not be reconciled"
          );
        }
      }

      return res.status(201).json({
        success: true,
        status: "CHECKOUT_PENDING",
        checkoutUrl: checkoutSession.url,
      });
    } catch (error) {
      console.error(
        "Membership checkout failed:",
        error?.code || error?.message || "Unknown error"
      );

      return res.status(503).json({
        success: false,
        error:
          "Checkout could not be started. Please retry.",
      });
    }
  }
);

// ============================================================
// MYZOOM AUTHENTICATION API
// ============================================================

const myZoomLoginRateLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: 10,
  standardHeaders: "draft-8",
  legacyHeaders: false,
  message: {
    success: false,
    error: "Too many MyZoom login attempts. Please try again later.",
  },
});

app.post(
  "/api/myzoom/auth/login",
  myZoomLoginRateLimiter,
  (req, res) => {
    try {
      const pin = String(req.body?.pin ?? "").trim();

      if (!pin) {
        return res.status(400).json({
          success: false,
          error: "PIN is required.",
        });
      }

      const role = getMyZoomRoleForPin(pin);

      if (!role) {
        return res.status(401).json({
          success: false,
          error: "Invalid PIN.",
        });
      }

      const permissions = getMyZoomPermissions(role);
      const session = createMyZoomSessionToken(role);

      return res.status(200).json({
        success: true,
        sessionToken: session.token,
        expiresAt: session.expiresAt,
        role,
        permissions,
      });
    } catch (error) {
      console.error("MYZOOM LOGIN ERROR:", error);

      return res.status(500).json({
        success: false,
        error: "Unable to sign in to MyZoom. Please try again.",
      });
    }
  }
);

app.get(
  "/api/myzoom/auth/session",
  requireMyZoomSession(),
  (req, res) => {
    return res.status(200).json({
      success: true,
      role: req.myZoomSession.role,
      permissions: req.myZoomSession.permissions,
      expiresAt: req.myZoomSession.expiresAt,
    });
  }
);

app.post(
  "/api/myzoom/auth/logout",
  requireMyZoomSession(),
  (req, res) => {
    return res.status(200).json({
      success: true,
      message: "MyZoom session ended.",
    });
  }
);

// POST /api/admin/journalist-applications/:id/send-approval-email
// Protected: requireAdminToken
app.post(
  "/api/admin/journalist-applications/:id/send-approval-email",
  requireAdminToken,
  async (req, res) => {
    try {
      const applicationId = String(req.params.id || "").trim();

      if (!applicationId) {
        return res.status(400).json({
          success: false,
          error: "Application ID is required",
        });
      }

      // Only accept subject and body from the frontend — reject any other keys
      const allowedKeys = new Set(["subject", "body"]);
      const extraKeys = Object.keys(req.body || {}).filter(
        (k) => !allowedKeys.has(k)
      );

      if (extraKeys.length > 0) {
        return res.status(400).json({
          success: false,
          error: "Only subject and body are allowed in the request body",
        });
      }

      const subject = String(req.body?.subject || "").trim();
      const body = String(req.body?.body || "").trim();

      if (!subject || !body) {
        return res.status(400).json({
          success: false,
          error: "Subject and body are required",
        });
      }

      // Query Wix journalistapplications
      let applications = [];
      try {
        applications = await queryWixCollection("journalistapplications");
      } catch (err) {
        console.error("❌ Failed to query journalistapplications:", err);
        return res.status(502).json({
          success: false,
          error: "Unable to retrieve applications from Wix",
        });
      }

      const application = applications.find(
        (app) => app._id === applicationId
      );

      if (!application) {
        return res.status(404).json({
          success: false,
          error: "Application not found",
        });
      }

      // Application must already be Approved
      if (String(application.applicationStatus || "").trim() !== "Approved") {
        return res.status(409).json({
          success: false,
          error:
            "Application must be approved before sending the approval email",
        });
      }

      // Recipient comes only from the stored application record
      const recipientEmail = String(application.email || "")
        .trim()
        .toLowerCase();

      if (!recipientEmail) {
        return res.status(400).json({
          success: false,
          error: "Application does not contain an email address",
        });
      }

     const apiKey = process.env.WIX_API_KEY;
const siteId = process.env.WIX_SITE_ID;

if (!apiKey || !siteId) {
  console.error("❌ WIX_API_KEY or WIX_SITE_ID is not configured");

  return res.status(500).json({
    success: false,
    error: "Wix configuration is missing",
  });
}
      
      try {
        // Reuse the existing Court of Compassion email helper
        await sendEmail(
  recipientEmail,
  subject,
  body,
  buildJournalistApprovalEmailHtml(body)
);

       console.log(
  "✅ Approval email sent for journalist application:",
  applicationId,
  "to:",
  recipientEmail
);

const approvalEmailSentAt = new Date().toISOString();

try {
  const patchUrl = `https://www.wixapis.com/wix-data/v2/items/${encodeURIComponent(
    applicationId
  )}`;

  const patchBody = {
    dataCollectionId: "journalistapplications",
    patch: {
      dataItemId: applicationId,
      fieldModifications: [
        {
          fieldPath: "approvalEmailSentAt",
          action: "SET_FIELD",
          setFieldOptions: {
            value: approvalEmailSentAt,
          },
        },
      ],
    },
  };

  const patchRes = await fetch(patchUrl, {
    method: "PATCH",
    headers: {
      Authorization: apiKey,
      "wix-site-id": siteId,
      "Content-Type": "application/json",
    },
    body: JSON.stringify(patchBody),
  });

  if (!patchRes.ok) {
    const text = await patchRes.text().catch(() => "");

    console.error(
      "❌ WIX PATCH approvalEmailSentAt failed:",
      patchRes.status,
      text
    );

    return res.status(200).json({
      success: true,
      message: "Approval email sent",
      applicationId,
      sentTo: recipientEmail,
      approvalEmailSentAt,
      auditLogged: false,
      warning: "Email was sent, but the sent timestamp could not be saved",
    });
  }

  console.log(
    "✅ approvalEmailSentAt saved to Wix for application:",
    applicationId,
    approvalEmailSentAt
  );

  return res.status(200).json({
    success: true,
    message: "Approval email sent",
    applicationId,
    sentTo: recipientEmail,
    approvalEmailSentAt,
    auditLogged: true,
  });
} catch (patchErr) {
  console.error(
    "❌ WIX PATCH approvalEmailSentAt exception:",
    patchErr
  );

  return res.status(200).json({
    success: true,
    message: "Approval email sent",
    applicationId,
    sentTo: recipientEmail,
    approvalEmailSentAt,
    auditLogged: false,
    warning: "Email was sent, but the sent timestamp could not be saved",
  });
}
        
      } catch (sendErr) {
        // Log full SMTP error server-side only
        console.error(
          "❌ Failed to send approval email for application:",
          applicationId,
          sendErr
        );

        return res.status(500).json({
          success: false,
          error: "Failed to send approval email",
        });
      }
    } catch (err) {
      // Log full error server-side, return sanitized message
      console.error(
        "❌ POST /api/admin/journalist-applications/:id/send-approval-email error:",
        err
      );

      return res.status(500).json({
        success: false,
        error: "Unable to send approval email",
      });
    }
  }
);

// POST /api/admin/journalist-applications/:id/send-rejection-email
// Protected: requireAdminToken
app.post(
  "/api/admin/journalist-applications/:id/send-rejection-email",
  requireAdminToken,
  async (req, res) => {
    try {
      const applicationId = String(req.params.id || "").trim();

      if (!applicationId) {
        return res.status(400).json({
          success: false,
          error: "Application ID is required",
        });
      }

      // Only accept subject and body from the frontend — reject any other keys
      const allowedKeys = new Set(["subject", "body"]);
      const extraKeys = Object.keys(req.body || {}).filter(
        (k) => !allowedKeys.has(k)
      );

      if (extraKeys.length > 0) {
        return res.status(400).json({
          success: false,
          error: "Only subject and body are allowed in the request body",
        });
      }

      const subject = String(req.body?.subject || "").trim();
      const body = String(req.body?.body || "").trim();

      if (!subject || !body) {
        return res.status(400).json({
          success: false,
          error: "Subject and body are required",
        });
      }

      // Query Wix journalistapplications
      let applications = [];

      try {
        applications = await queryWixCollection(
          "journalistapplications"
        );
      } catch (err) {
        console.error(
          "❌ Failed to query journalistapplications:",
          err
        );

        return res.status(502).json({
          success: false,
          error: "Unable to retrieve applications from Wix",
        });
      }

      const application = applications.find(
        (app) => app._id === applicationId
      );

      if (!application) {
        return res.status(404).json({
          success: false,
          error: "Application not found",
        });
      }

      // Application must already be Rejected
      if (
        String(application.applicationStatus || "").trim() !==
        "Rejected"
      ) {
        return res.status(409).json({
          success: false,
          error:
            "Application must be rejected before sending the rejection email",
        });
      }

      // Recipient comes only from the stored application record
      const recipientEmail = String(application.email || "")
        .trim()
        .toLowerCase();

      if (!recipientEmail) {
        return res.status(400).json({
          success: false,
          error: "Application does not contain an email address",
        });
      }

      const apiKey = process.env.WIX_API_KEY;
      const siteId = process.env.WIX_SITE_ID;

      if (!apiKey || !siteId) {
        console.error(
          "❌ WIX_API_KEY or WIX_SITE_ID is not configured"
        );

        return res.status(500).json({
          success: false,
          error: "Wix configuration is missing",
        });
      }

      try {
        await sendEmail(
          recipientEmail,
          subject,
          body,
          buildJournalistRejectionEmailHtml(body)
        );

        console.log(
          "✅ Rejection email sent for journalist application:",
          applicationId,
          "to:",
          recipientEmail
        );

        const rejectionEmailSentAt = new Date().toISOString();

        try {
          const patchUrl =
            `https://www.wixapis.com/wix-data/v2/items/${encodeURIComponent(
              applicationId
            )}`;

          const patchBody = {
            dataCollectionId: "journalistapplications",
            patch: {
              dataItemId: applicationId,
              fieldModifications: [
                {
                  fieldPath: "rejectionEmailSentAt",
                  action: "SET_FIELD",
                  setFieldOptions: {
                    value: rejectionEmailSentAt,
                  },
                },
              ],
            },
          };

          const patchRes = await fetch(patchUrl, {
            method: "PATCH",
            headers: {
              Authorization: apiKey,
              "wix-site-id": siteId,
              "Content-Type": "application/json",
            },
            body: JSON.stringify(patchBody),
          });

          if (!patchRes.ok) {
            const text = await patchRes.text().catch(() => "");

            console.error(
              "❌ WIX PATCH rejectionEmailSentAt failed:",
              patchRes.status,
              text
            );

            return res.status(200).json({
              success: true,
              message: "Rejection email sent",
              applicationId,
              sentTo: recipientEmail,
              rejectionEmailSentAt,
              auditLogged: false,
              warning:
                "Email was sent, but the sent timestamp could not be saved",
            });
          }

          console.log(
            "✅ rejectionEmailSentAt saved to Wix for application:",
            applicationId,
            rejectionEmailSentAt
          );

          return res.status(200).json({
            success: true,
            message: "Rejection email sent",
            applicationId,
            sentTo: recipientEmail,
            rejectionEmailSentAt,
            auditLogged: true,
          });
        } catch (patchErr) {
          console.error(
            "❌ WIX PATCH rejectionEmailSentAt exception:",
            patchErr
          );

          return res.status(200).json({
            success: true,
            message: "Rejection email sent",
            applicationId,
            sentTo: recipientEmail,
            rejectionEmailSentAt,
            auditLogged: false,
            warning:
              "Email was sent, but the sent timestamp could not be saved",
          });
        }
      } catch (sendErr) {
        console.error(
          "❌ Failed to send rejection email for application:",
          applicationId,
          sendErr
        );

        return res.status(500).json({
          success: false,
          error: "Failed to send rejection email",
        });
      }
    } catch (err) {
      console.error(
        "❌ POST /api/admin/journalist-applications/:id/send-rejection-email error:",
        err
      );

      return res.status(500).json({
        success: false,
        error: "Unable to send rejection email",
      });
    }
  }
);

app.use((req, res, next) => {
  console.log(
    "➡️",
    req.method,
    isStructuredBookExcerptPath(req.path)
      ? "/api/book-study/[excerpt]"
      : req.originalUrl
  );
  next();
});

app.get(
  "/api/zoom-reviewer/check",
  requireZoomReviewerToken,
  (req, res) => {
    res.set("Cache-Control", "no-store");

    return res.status(200).json({
      success: true,
      role: "ZOOM_REVIEWER",
    });
  }
);

app.post(
  "/api/zoom-reviewer/connect-account",
  requireZoomReviewerToken,
  async (req, res) => {
    res.set("Cache-Control", "no-store");

    try {
      const organizerEmail = String(
        req.body?.organizerEmail || ""
      )
        .trim()
        .toLowerCase();

      if (!organizerEmail) {
        return res.status(400).json({
          success: false,
          error: "A Zoom test account email is required.",
        });
      }

      const emailPattern =
        /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

      if (!emailPattern.test(organizerEmail)) {
        return res.status(400).json({
          success: false,
          error: "Enter a valid Zoom test account email.",
        });
      }

      const clientId =
        process.env.ZOOM_CONNECT_CLIENT_ID;

      const redirectUri =
        process.env.ZOOM_CONNECT_REDIRECT_URL;

      if (!clientId || !redirectUri) {
        return res.status(500).json({
          success: false,
          error:
            "Production Zoom OAuth is not fully configured.",
        });
      }

      const invitationToken =
        crypto.randomBytes(32).toString("hex");

      const tokenHash =
        hashZoomOAuthToken(invitationToken);

      await prisma.zoomOAuthInvitation.create({
        data: {
          organizerEmail,
          oauthEnvironment: "PRODUCTION",
          tokenHash,
          expiresAt: new Date(
            Date.now() + 15 * 60 * 1000
          ),
        },
      });

      const state = Buffer.from(
        JSON.stringify({
          organizerEmail,
          invitationToken,
          reauthOnly: true,
          reviewerFlow: true,
        }),
        "utf8"
      ).toString("base64url");

      const authorizationUrl = new URL(
        "https://zoom.us/oauth/authorize"
      );

      authorizationUrl.searchParams.set(
        "response_type",
        "code"
      );

      authorizationUrl.searchParams.set(
        "client_id",
        clientId
      );

      authorizationUrl.searchParams.set(
        "redirect_uri",
        redirectUri
      );

      authorizationUrl.searchParams.set(
        "state",
        state
      );

      return res.status(200).json({
        success: true,
        authorizationUrl:
          authorizationUrl.toString(),
      });
    } catch (err) {
      console.error(
        "❌ POST /api/zoom-reviewer/connect-account error:",
        err
      );

      return res.status(500).json({
        success: false,
        error:
          "Unable to prepare Zoom reviewer account authorization.",
      });
    }
  }
);

app.get(
  "/api/zoom-reviewer/seed",
  requireZoomReviewerToken,
  async (req, res) => {
    res.set("Cache-Control", "no-store");

    try {
      const requestId =
        "cmtqr6xmi0000ob2asyrjbqhz"

      const courtStudyRequest =
        await prisma.courtStudyRequest.findUnique({
          where: {
            id: requestId,
          },
          include: {
            courtStudyMeeting: {
              include: {
                zoomRegistrants: {
                  orderBy: {
                    registeredAt: "asc",
                  },
                },
              },
            },
          },
        });

      if (
        !courtStudyRequest ||
        !courtStudyRequest.courtStudyMeeting
      ) {
        return res.status(404).json({
          success: false,
          error:
            "Zoom reviewer seed Court Study was not found",
        });
      }

      const meeting =
        courtStudyRequest.courtStudyMeeting;

      return res.status(200).json({
        success: true,

        courtStudy: {
          requestId:
            courtStudyRequest.id,
          meetingFormat:
            courtStudyRequest.meetingFormat,
          status:
            courtStudyRequest.status,
          zoomOAuthEnvironment:
            courtStudyRequest.zoomOAuthEnvironment,
        },

        meeting: {
          databaseId: meeting.id,
          title: meeting.title,
          zoomMeetingId:
            meeting.zoomMeetingId,
          zoomMeetingUuid:
            meeting.zoomMeetingUuid,
          scheduledStart:
            meeting.scheduledStart,
          scheduledEnd:
            meeting.scheduledEnd,
          timezone:
            meeting.timezone,
        },

        registrants:
          meeting.zoomRegistrants.map(
            (registrant) => ({
              zoomRegistrantId:
                registrant.zoomRegistrantId,
              firstName:
                registrant.firstName,
              lastName:
                registrant.lastName,
              email:
                registrant.email,
              registrationStatus:
                registrant.registrationStatus,
              registeredAt:
                registrant.registeredAt,
            })
          ),
      });
    } catch (err) {
      console.error(
        "❌ GET /api/zoom-reviewer/seed error:",
        err
      );

      return res.status(500).json({
        success: false,
        error:
          "Unable to load Zoom reviewer seed data",
      });
    }
  }
);

app.get(
  "/api/zoom-reviewer/zoom-data",
  requireZoomReviewerToken,
  async (req, res) => {
    res.set("Cache-Control", "no-store");

    try {
      const requestId =
  "cmtqr6xmi0000ob2asyrjbqhz"

      const courtStudyRequest =
        await prisma.courtStudyRequest.findUnique({
          where: {
            id: requestId,
          },
          include: {
            courtStudyMeeting: true,
          },
        });

      if (
        !courtStudyRequest ||
        !courtStudyRequest.courtStudyMeeting
      ) {
        return res.status(404).json({
          success: false,
          error:
            "Zoom reviewer seed Court Study was not found",
        });
      }

      const meeting =
        courtStudyRequest.courtStudyMeeting;

      const zoomMeetingId = String(
  meeting.zoomMeetingId || ""
).trim();

      const zoomMeetingUuid = String(
        meeting.zoomMeetingUuid || ""
      ).trim();

      if (!zoomMeetingId) {
        return res.status(404).json({
          success: false,
          error:
            "The reviewer seed Court Study does not have a Zoom meeting ID",
        });
      }

      const reviewerZoomEmail = String(
  req.query?.reviewerZoomEmail || ""
)
  .trim()
  .toLowerCase();

if (!reviewerZoomEmail) {
  return res.status(400).json({
    success: false,
    error:
      "The Zoom reviewer test account email is required.",
  });
}

const accessToken =
  await getCourtStudyHostZoomAccessToken({
    organizerEmail: reviewerZoomEmail,
    oauthEnvironment: "PRODUCTION",
  });

      // ======================================================
      // Zoom registrants
      // Exercises meeting:read:list_registrants
      // ======================================================

      const registrants = [];
      let registrantNextPageToken = "";

      do {
        const zoomUrl = new URL(
          `https://api.zoom.us/v2/meetings/${encodeURIComponent(
            zoomMeetingId
          )}/registrants`
        );

        zoomUrl.searchParams.set(
          "page_size",
          "300"
        );

        if (registrantNextPageToken) {
          zoomUrl.searchParams.set(
            "next_page_token",
            registrantNextPageToken
          );
        }

        const zoomResponse = await fetch(
          zoomUrl.toString(),
          {
            headers: {
              Authorization:
                `Bearer ${accessToken}`,
            },
          }
        );

        const zoomData = await zoomResponse
          .json()
          .catch(() => ({}));

        if (!zoomResponse.ok) {
          return res
            .status(zoomResponse.status)
            .json({
              success: false,
              stage: "registrants",
              error:
                zoomData?.message ||
                "Unable to retrieve Zoom registrants",
            });
        }

        if (
          Array.isArray(zoomData.registrants)
        ) {
          registrants.push(
            ...zoomData.registrants
          );
        }

        registrantNextPageToken =
          String(
            zoomData.next_page_token || ""
          ).trim();
      } while (registrantNextPageToken);

      // ======================================================
      // Zoom past participants
      // Exercises meeting:read:list_past_participants
      // ======================================================

      const meetingIdentifier =
        zoomMeetingUuid
          ? encodeURIComponent(
              encodeURIComponent(
                zoomMeetingUuid
              )
            )
          : encodeURIComponent(
              zoomMeetingId
            );

      const participants = [];
      let participantNextPageToken = "";

      do {
        const zoomUrl = new URL(
          `https://api.zoom.us/v2/past_meetings/${meetingIdentifier}/participants`
        );

        zoomUrl.searchParams.set(
          "page_size",
          "300"
        );

        if (participantNextPageToken) {
          zoomUrl.searchParams.set(
            "next_page_token",
            participantNextPageToken
          );
        }

        const zoomResponse = await fetch(
          zoomUrl.toString(),
          {
            headers: {
              Authorization:
                `Bearer ${accessToken}`,
            },
          }
        );

        const zoomData = await zoomResponse
          .json()
          .catch(() => ({}));

        if (!zoomResponse.ok) {
          return res
            .status(zoomResponse.status)
            .json({
              success: false,
              stage: "past-participants",
              error:
                zoomData?.message ||
                "Unable to retrieve Zoom past participants",
            });
        }

        if (
          Array.isArray(zoomData.participants)
        ) {
          participants.push(
            ...zoomData.participants
          );
        }

        participantNextPageToken =
          String(
            zoomData.next_page_token || ""
          ).trim();
      } while (participantNextPageToken);

      return res.status(200).json({
        success: true,

        meeting: {
          requestId:
            courtStudyRequest.id,
          zoomMeetingId,
          zoomMeetingUuid:
            zoomMeetingUuid || null,
          oauthEnvironment:
            courtStudyRequest.zoomOAuthEnvironment ||
            "PRODUCTION",
        },

        registrants: {
          total: registrants.length,
          items: registrants.map(
            (registrant) => ({
              id:
                registrant.id || null,
              firstName:
                registrant.first_name ||
                null,
              lastName:
                registrant.last_name ||
                null,
              email:
                registrant.email || null,
              status:
                registrant.status || null,
              createTime:
                registrant.create_time ||
                null,
            })
          ),
        },

        pastParticipants: {
          total: participants.length,
          items: participants.map(
            (participant) => ({
              id:
                participant.id || null,
              userId:
                participant.user_id ||
                null,
              name:
                participant.name || null,
              email:
                participant.user_email ||
                null,
              joinTime:
                participant.join_time ||
                null,
              leaveTime:
                participant.leave_time ||
                null,
              durationSeconds:
                participant.duration !==
                undefined
                  ? Number(
                      participant.duration
                    )
                  : null,
            })
          ),
        },
      });
    } catch (err) {
      console.error(
        "❌ GET /api/zoom-reviewer/zoom-data error:",
        err
      );

      return res.status(500).json({
        success: false,
        error:
          "Unable to retrieve Zoom reviewer data",
      });
    }
  }
);

// ============================================================
// ZOOM MARKETPLACE REVIEWER — REMAINING OAUTH SCOPE TESTS
// ============================================================
app.post(
  "/api/zoom-reviewer/scope-test",
  requireZoomReviewerToken,
  async (req, res) => {
    res.set("Cache-Control", "no-store");

    try {
      const requestId =
        "cmtqr6xmi0000ob2asyrjbqhz"

      const courtStudyRequest =
        await prisma.courtStudyRequest.findUnique({
          where: {
            id: requestId,
          },
        });

      if (!courtStudyRequest) {
        return res.status(404).json({
          success: false,
          error:
            "Zoom reviewer seed Court Study was not found",
        });
      }

      const reviewerZoomEmail = String(
  req.body?.reviewerZoomEmail || ""
)
  .trim()
  .toLowerCase();

if (!reviewerZoomEmail) {
  return res.status(400).json({
    success: false,
    error:
      "The Zoom reviewer test account email is required.",
  });
}

const accessToken =
  await getCourtStudyHostZoomAccessToken({
    organizerEmail: reviewerZoomEmail,
    oauthEnvironment: "PRODUCTION",
  });

      // ======================================================
      // 1. Read connected Zoom user
      // Exercises user:read:user
      // ======================================================

      const userResponse = await fetch(
        "https://api.zoom.us/v2/users/me",
        {
          headers: {
            Authorization:
              `Bearer ${accessToken}`,
          },
        }
      );

      const zoomUser = await userResponse
        .json()
        .catch(() => ({}));

      if (!userResponse.ok) {
        return res
          .status(userResponse.status)
          .json({
            success: false,
            stage: "user:read:user",
            error:
              zoomUser?.message ||
              "Unable to retrieve connected Zoom user",
          });
      }

      // ======================================================
      // 2. Create temporary reviewer meeting
      // Exercises meeting:write:meeting
      // ======================================================

      const startTime = new Date(
        Date.now() + 60 * 60 * 1000
      )
        .toISOString()
        .replace(/\.\d{3}Z$/, "Z");

      const originalTopic =
        "Court of Compassion — Zoom Marketplace Functional Review";

      const createResponse = await fetch(
        "https://api.zoom.us/v2/users/me/meetings",
        {
          method: "POST",
          headers: {
            Authorization:
              `Bearer ${accessToken}`,
            "Content-Type":
              "application/json",
          },
          body: JSON.stringify({
            topic: originalTopic,
            type: 2,
            start_time: startTime,
            duration: 15,
            agenda:
              "Temporary meeting created for Zoom Marketplace functional review.",
        settings: {
  join_before_host: false,
  waiting_room: true,
  approval_type: 0,
},    
          }),
        }
      );

      const createdMeeting =
        await createResponse
          .json()
          .catch(() => ({}));

      if (!createResponse.ok) {
        return res
          .status(createResponse.status)
          .json({
            success: false,
            stage: "meeting:write:meeting",
            error:
              createdMeeting?.message ||
              "Unable to create reviewer Zoom meeting",
          });
      }

      const createdMeetingId = String(
        createdMeeting.id || ""
      ).trim();

      if (!createdMeetingId) {
        return res.status(502).json({
          success: false,
          stage: "meeting:write:meeting",
          error:
            "Zoom created the reviewer meeting without returning a meeting ID",
        });
      }

      const encodedMeetingId =
        encodeURIComponent(createdMeetingId);

      // ======================================================
      // 3. Read temporary reviewer meeting
      // Exercises meeting:read:meeting
      // ======================================================

      const readResponse = await fetch(
        `https://api.zoom.us/v2/meetings/${encodedMeetingId}`,
        {
          headers: {
            Authorization:
              `Bearer ${accessToken}`,
          },
        }
      );

      const readMeeting =
        await readResponse
          .json()
          .catch(() => ({}));

      if (!readResponse.ok) {
        return res
          .status(readResponse.status)
          .json({
            success: false,
            stage: "meeting:read:meeting",
            error:
              readMeeting?.message ||
              "Unable to read reviewer Zoom meeting",
          });
      }

      // ======================================================
      // 4. Update temporary reviewer meeting
      // Exercises meeting:update:meeting
      // ======================================================

      const updatedTopic =
        `${originalTopic} — Updated`;

      const updateResponse = await fetch(
        `https://api.zoom.us/v2/meetings/${encodedMeetingId}`,
        {
          method: "PATCH",
          headers: {
            Authorization:
              `Bearer ${accessToken}`,
            "Content-Type":
              "application/json",
          },
          body: JSON.stringify({
            topic: updatedTopic,
            agenda:
              "Temporary meeting updated during Zoom Marketplace functional review.",
          }),
        }
      );

      if (!updateResponse.ok) {
        const updateError =
          await updateResponse
            .json()
            .catch(() => ({}));

        return res
          .status(updateResponse.status)
          .json({
            success: false,
            stage: "meeting:update:meeting",
            error:
              updateError?.message ||
              "Unable to update reviewer Zoom meeting",
          });
      }

      // Read once more so the reviewer can see
      // that the update actually took effect.
      const verifyResponse = await fetch(
        `https://api.zoom.us/v2/meetings/${encodedMeetingId}`,
        {
          headers: {
            Authorization:
              `Bearer ${accessToken}`,
          },
        }
      );

      const verifiedMeeting =
        await verifyResponse
          .json()
          .catch(() => ({}));

      if (!verifyResponse.ok) {
        return res
          .status(verifyResponse.status)
          .json({
            success: false,
            stage:
              "meeting:read:meeting-after-update",
            error:
              verifiedMeeting?.message ||
              "Unable to verify updated reviewer Zoom meeting",
          });
      }

      return res.status(200).json({
        success: true,
        requestId,

        scopeTests: {
          "user:read:user": {
            success: true,
            method: "GET",
            endpoint: "/v2/users/me",
            user: {
              id: zoomUser.id || null,
              email: zoomUser.email || null,
              firstName:
                zoomUser.first_name || null,
              lastName:
                zoomUser.last_name || null,
            },
          },

          "meeting:write:meeting": {
            success: true,
            method: "POST",
            endpoint:
              "/v2/users/me/meetings",
            meetingId: createdMeetingId,
            topic:
              createdMeeting.topic || null,
          },

          "meeting:read:meeting": {
            success: true,
            method: "GET",
            endpoint:
              `/v2/meetings/${createdMeetingId}`,
            meetingId: createdMeetingId,
            topic:
              readMeeting.topic || null,
          },

          "meeting:update:meeting": {
            success: true,
            method: "PATCH",
            endpoint:
              `/v2/meetings/${createdMeetingId}`,
            meetingId: createdMeetingId,
            updatedTopic:
              verifiedMeeting.topic || null,
          },
        },

        note:
          "A temporary Zoom meeting was created and updated solely for Marketplace functional review.",
      });
    } catch (err) {
      console.error(
        "❌ POST /api/zoom-reviewer/scope-test error:",
        err
      );

      return res.status(500).json({
        success: false,
        error:
          "Unable to complete Zoom reviewer scope tests",
      });
    }
  }
);

// ============================================================
// Zoom Marketplace reviewer browser page
// ============================================================
app.get("/zoom-reviewer", (req, res) => {
  res.set("Cache-Control", "no-store");
  res.set("X-Robots-Tag", "noindex, nofollow");

  return res.status(200).send(`
<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <meta
    name="viewport"
    content="width=device-width, initial-scale=1.0"
  />
  <meta name="robots" content="noindex,nofollow" />

  <title>Zoom Marketplace Reviewer | Court of Compassion</title>

  <style>
    * {
      box-sizing: border-box;
    }

    body {
      margin: 0;
      padding: 32px 16px;
      background: #061b33;
      color: #ffffff;
      font-family: Arial, Helvetica, sans-serif;
    }

    main {
      width: 100%;
      max-width: 900px;
      margin: 0 auto;
    }

    .card {
      background: #15345a;
      border: 1px solid #d9b84f;
      border-radius: 14px;
      padding: 28px;
      margin-bottom: 22px;
    }

    h1,
    h2 {
      color: #e5c35b;
      margin-top: 0;
    }

    p {
      line-height: 1.55;
    }

    label {
      display: block;
      margin: 18px 0 8px;
      font-weight: 700;
    }

    input {
      width: 100%;
      padding: 12px;
      border: 1px solid #c9d2df;
      border-radius: 7px;
      font: inherit;
    }

    button {
      margin-top: 16px;
      border: 0;
      border-radius: 7px;
      padding: 12px 18px;
      background: #e5c35b;
      color: #071a31;
      font-weight: 700;
      cursor: pointer;
    }

    button.secondary {
      background: transparent;
      border: 1px solid #e5c35b;
      color: #ffffff;
      margin-right: 10px;
    }

    button:disabled {
      opacity: 0.6;
      cursor: not-allowed;
    }

    .status {
      margin-top: 16px;
      padding: 12px;
      border-radius: 7px;
      background: #0d2747;
    }

    .error {
      color: #ffd1d1;
    }

    .success {
      color: #d8ffd8;
    }

    .hidden {
      display: none;
    }

    pre {
      white-space: pre-wrap;
      overflow-wrap: anywhere;
      background: #071a31;
      border: 1px solid #46617f;
      border-radius: 8px;
      padding: 16px;
      color: #f5f7fa;
      overflow-x: auto;
    }

    .note {
      color: #dce4ee;
      font-size: 14px;
    }
  </style>
</head>

<body>
  <main>
    <section class="card">
      <h1>Zoom Marketplace Reviewer</h1>

      <p>
        This restricted review environment provides access only
        to the Court of Compassion test data prepared for
        Zoom Marketplace functional review.
      </p>

      <div id="loginSection">
        <label for="reviewerToken">
          Reviewer Access Credential
        </label>

        <input
          id="reviewerToken"
          type="password"
          autocomplete="off"
          spellcheck="false"
        />

        <button id="loginButton" type="button">
          Sign In
        </button>

        <div
          id="loginStatus"
          class="status hidden"
          aria-live="polite"
        ></div>
      </div>
    </section>

    <section
      id="reviewSection"
      class="card hidden"
    >
      <h2>Reviewer Test Environment</h2>

      <p>
        The designated test Court Study contains a real Zoom
        meeting, an approved registrant, and past-participant
        history.
      </p>

      <button
        id="seedButton"
        class="secondary"
        type="button"
      >
        View Test Court Study
      </button>

      <button
        id="zoomDataButton"
        type="button"
      >
        Retrieve Live Zoom Data
      </button>

       <button
  id="scopeTestButton"
  class="secondary"
  type="button"
>
  Test Meeting & User Scopes
</button>     

<div style="margin-top: 18px; margin-bottom: 18px;">
  <label
    for="reviewerZoomEmail"
    style="display:block; font-weight:700; margin-bottom:8px;"
  >
    Zoom Test Account Email
  </label>

  <input
    id="reviewerZoomEmail"
    type="email"
    autocomplete="email"
    placeholder="Enter the Zoom review test account email"
    style="
      width:100%;
      max-width:520px;
      box-sizing:border-box;
      padding:10px 12px;
      margin-bottom:10px;
      border-radius:6px;
      border:1px solid #8aa0b8;
    "
  />

  <button
    id="connectReviewerZoomButton"
    class="secondary"
    type="button"
  >
    Connect Zoom Test Account
  </button>

  <div
    id="reviewerZoomConnectStatus"
    class="note"
    style="margin-top:10px;"
  ></div>
</div>

      <p class="note">
  “Retrieve Live Zoom Data” tests meeting registrants and
  past meeting participants. “Test Meeting & User Scopes”
  retrieves the connected Zoom user, creates a temporary
  meeting, reads it, updates it, and verifies the update.
</p>
    </section>

    <section
      id="resultSection"
      class="card hidden"
    >
      <h2 id="resultTitle">
        Reviewer Data
      </h2>

      <pre id="resultOutput"></pre>
    </section>
  </main>

  <script>
    const loginSection =
      document.getElementById("loginSection");

    const reviewSection =
      document.getElementById("reviewSection");

    const resultSection =
      document.getElementById("resultSection");

    const reviewerToken =
      document.getElementById("reviewerToken");

    const loginButton =
      document.getElementById("loginButton");

    const loginStatus =
      document.getElementById("loginStatus");

    const seedButton =
      document.getElementById("seedButton");

    const zoomDataButton =
      document.getElementById("zoomDataButton");

    const scopeTestButton =
  document.getElementById("scopeTestButton");

    const reviewerZoomEmail =
  document.getElementById("reviewerZoomEmail");

const connectReviewerZoomButton =
  document.getElementById("connectReviewerZoomButton");

const reviewerZoomConnectStatus =
  document.getElementById("reviewerZoomConnectStatus");

const storedReviewerZoomEmail =
  sessionStorage.getItem("reviewerZoomEmail");

if (storedReviewerZoomEmail) {
  reviewerZoomEmail.value =
    storedReviewerZoomEmail;
}

const reviewerQueryParams =
  new URLSearchParams(window.location.search);

if (reviewerQueryParams.get("zoomConnected") === "1") {
  reviewerZoomConnectStatus.textContent =
    "Zoom test account connected successfully. You may now run the reviewer scope tests.";
}

    const resultTitle =
      document.getElementById("resultTitle");

    const resultOutput =
      document.getElementById("resultOutput");

    function showLoginStatus(message, isError) {
      loginStatus.textContent = message;

      loginStatus.classList.remove(
        "hidden",
        "error",
        "success"
      );

      loginStatus.classList.add(
        isError ? "error" : "success"
      );
    }

    function showResult(title, data) {
      resultTitle.textContent = title;

      resultOutput.textContent =
        JSON.stringify(data, null, 2);

      resultSection.classList.remove("hidden");
    }

    async function reviewerFetch(url, options = {}) {
      const response = await fetch(url, {
        ...options,
        credentials: "include",
        headers: {
          ...(options.headers || {}),
        },
      });

      const data = await response
        .json()
        .catch(() => ({}));

      if (!response.ok) {
        throw new Error(
          data.error ||
          "The reviewer request could not be completed."
        );
      }

      return data;
    }

    loginButton.addEventListener(
      "click",
      async () => {
        const token = reviewerToken.value.trim();

        if (!token) {
          showLoginStatus(
            "Enter the reviewer access credential.",
            true
          );

          return;
        }

        loginButton.disabled = true;

        try {
          await reviewerFetch(
            "/api/zoom-reviewer/session",
            {
              method: "POST",
              headers: {
                "Content-Type": "application/json",
              },
              body: JSON.stringify({
                token,
              }),
            }
          );

          reviewerToken.value = "";

          showLoginStatus(
            "Reviewer authentication successful.",
            false
          );

          reviewSection.classList.remove(
            "hidden"
          );
        } catch (err) {
          showLoginStatus(
            err.message,
            true
          );
        } finally {
          loginButton.disabled = false;
        }
      }
    );

    seedButton.addEventListener(
      "click",
      async () => {
        seedButton.disabled = true;

        try {
          const data = await reviewerFetch(
            "/api/zoom-reviewer/seed"
          );

          showResult(
            "Designated Test Court Study",
            data
          );
        } catch (err) {
          showResult(
            "Unable to Load Test Court Study",
            {
              success: false,
              error: err.message,
            }
          );
        } finally {
          seedButton.disabled = false;
        }
      }
    );

    zoomDataButton.addEventListener(
      "click",
      async () => {
        zoomDataButton.disabled = true;

        try {
          const reviewerZoomEmailValue =
  String(
    reviewerZoomEmail.value || ""
  )
    .trim()
    .toLowerCase();

const data = await reviewerFetch(
  "/api/zoom-reviewer/zoom-data" +
  "?reviewerZoomEmail=" +
  encodeURIComponent(reviewerZoomEmailValue)
); 
          showResult(
            "Live Zoom API Results",
            data
          );
        } catch (err) {
          showResult(
            "Unable to Retrieve Zoom Data",
            {
              success: false,
              error: err.message,
            }
          );
        } finally {
          zoomDataButton.disabled = false;
        }
      }
    );

connectReviewerZoomButton.addEventListener(
  "click",
  async () => {
    const organizerEmail = String(
      reviewerZoomEmail.value || ""
    )
      .trim()
      .toLowerCase();

    reviewerZoomConnectStatus.textContent = "";

    if (!organizerEmail) {
      reviewerZoomConnectStatus.textContent =
        "Enter the Zoom test account email first.";
      return;
    }

    sessionStorage.setItem(
  "reviewerZoomEmail",
  organizerEmail
);

    connectReviewerZoomButton.disabled = true;
    reviewerZoomConnectStatus.textContent =
      "Preparing Zoom authorization...";

    try {
      const data = await reviewerFetch(
        "/api/zoom-reviewer/connect-account",
        {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
          },
          body: JSON.stringify({
            organizerEmail,
          }),
        }
      );

      if (!data?.authorizationUrl) {
        throw new Error(
          "Zoom authorization URL was not returned."
        );
      }

      reviewerZoomConnectStatus.textContent =
        "Opening Zoom authorization...";

      window.location.assign(
        data.authorizationUrl
      );
    } catch (err) {
      reviewerZoomConnectStatus.textContent =
        err?.message ||
        "Unable to start Zoom authorization.";

      connectReviewerZoomButton.disabled = false;
    }
  }
);

scopeTestButton.addEventListener(
  "click",
  async () => {
    scopeTestButton.disabled = true;

    try {
      const data = await reviewerFetch(
        "/api/zoom-reviewer/scope-test",
      {
  method: "POST",
  headers: {
    "Content-Type": "application/json",
  },
  body: JSON.stringify({
    reviewerZoomEmail: String(
      reviewerZoomEmail.value || ""
    )
      .trim()
      .toLowerCase(),
  }),
}  
      );

      
      showResult(
        "Meeting & User Scope Results",
        data
      );
    } catch (err) {
      showResult(
        "Unable to Test Meeting & User Scopes",
        {
          success: false,
          error: err.message,
        }
      );
    } finally {
      scopeTestButton.disabled = false;
    }
  }
);
    
  </script>
</body>
</html>
  `);
});

// Exchange the permanent admin credential for a short-lived admin session token
app.post("/api/admin/session", (req, res) => {
  res.set("Cache-Control", "no-store");

  const providedToken = String(req.body?.token || "");
  const expectedToken = process.env.ADMIN_API_TOKEN;

  if (!expectedToken) {
    console.error("❌ ADMIN_API_TOKEN is not configured");
    return res.status(500).json({
      success: false,
      error: "Admin security token is not configured",
    });
  }

  const providedBuffer = Buffer.from(providedToken);
  const expectedBuffer = Buffer.from(expectedToken);

  const tokenMatches =
    providedBuffer.length === expectedBuffer.length &&
    crypto.timingSafeEqual(providedBuffer, expectedBuffer);

  if (!tokenMatches) {
    return res.status(401).json({
      success: false,
      error: "Unauthorized",
    });
  }

  try {
    const sessionToken = createAdminSessionToken();

   res.cookie("court_admin_session", sessionToken, {
  httpOnly: true,
  secure: true,
  sameSite: "lax",
  maxAge: ADMIN_SESSION_TTL_MS,
  path: "/",
});

return res.json({
  success: true,
  expiresInSeconds: ADMIN_SESSION_TTL_MS / 1000,
}); 
  } catch (err) {
    console.error("❌ Failed to create admin session:", err);
    return res.status(500).json({
      success: false,
      error: "Unable to create admin session",
    });
  }
});

// ============================================================
// ZOOM MARKETPLACE REVIEWER SESSION
// ============================================================

app.post("/api/zoom-reviewer/session", (req, res) => {
  res.set("Cache-Control", "no-store");

  const providedToken = String(
    req.body?.token || ""
  );

  const expectedToken =
    process.env.ZOOM_REVIEWER_ACCESS_TOKEN;

  if (!expectedToken) {
    console.error(
      "❌ ZOOM_REVIEWER_ACCESS_TOKEN is not configured"
    );

    return res.status(500).json({
      success: false,
      error:
        "Zoom reviewer access is not configured",
    });
  }

  const providedBuffer =
    Buffer.from(providedToken);

  const expectedBuffer =
    Buffer.from(expectedToken);

  const tokenMatches =
    providedBuffer.length ===
      expectedBuffer.length &&
    crypto.timingSafeEqual(
      providedBuffer,
      expectedBuffer
    );

  if (!tokenMatches) {
    return res.status(401).json({
      success: false,
      error: "Unauthorized",
    });
  }

  try {
    const sessionToken =
      createZoomReviewerSessionToken();

    res.cookie(
      "zoom_reviewer_session",
      sessionToken,
      {
        httpOnly: true,
        secure: true,
        sameSite: "lax",
        maxAge:
          ZOOM_REVIEWER_SESSION_TTL_MS,
        path: "/",
      }
    );

    return res.json({
      success: true,
      expiresInSeconds:
        ZOOM_REVIEWER_SESSION_TTL_MS /
        1000,
    });
  } catch (err) {
    console.error(
      "❌ Failed to create Zoom reviewer session:",
      err
    );

    return res.status(500).json({
      success: false,
      error:
        "Unable to create reviewer session",
    });
  }
});

app.use((req, res, next) => {
  if (req.originalUrl === "/zoom/webhook") {
    next(); // skip JSON parser for Zoom
  } else {
    express.json()(req, res, next);
  }
});

app.get("/", (req, res) => {
  res.send("Zoom backend is running");
});
// SAVE interview request to PostgreSQL
app.post("/request", async (req, res) => {
  try {
    const data = req.body || {};

    const name = data.name || data.applicantName;
    const email = data.email || data.applicantEmail;
    const topic = data.topic || data.proposedTopic;
    const applicantBio = data.applicantBio || null;
    const selectedJournalistId = data.selectedJournalistId || null;
    const requestedDateTimeRaw =
  data.requestedDateTime ||
  data.preferredDateTime ||
  data.selectedAvailabilitySlot ||
  data.requestedDate ||
  null;

const requestedDateTime = requestedDateTimeRaw
  ? new Date(requestedDateTimeRaw)
  : null; 

    if (!name || !email || !topic) {
      return res.status(400).json({
        success: false,
        error: "Missing required fields: name/email/topic",
      });
    }

    const newRequest = await prisma.interviewRequest.create({
      data: {
        name: String(name),
        email: String(email),
        topic: String(topic),
        applicantBio: applicantBio ? String(applicantBio) : null,
        selectedJournalistId: selectedJournalistId ? String(selectedJournalistId) : null,
        requestedDateTime:
  requestedDateTime && !isNaN(requestedDateTime.getTime())
    ? requestedDateTime
    : null, 
      },
    });

    console.log("✅ New request saved to PostgreSQL:", newRequest.id);

    return res.json({
      success: true,
      request: newRequest,
    });
  } catch (err) {
    console.error("❌ Request save failed:", err);
    return res.status(500).json({
      success: false,
      error: String(err),
    });
  }
});

// GET all requests from PostgreSQL
app.get("/requests", requireAdminToken, async (req, res) => {
  try {
    const requests = await prisma.interviewRequest.findMany({
      orderBy: {
        createdAt: "desc",
      },
    });

    return res.json(requests);
  } catch (err) {
    console.error("❌ Requests fetch failed:", err);
    return res.status(500).json({
      success: false,
      error: String(err),
    });
  }
});
// GET recent email logs from PostgreSQL
app.get("/email-logs", requireAdminToken, async (req, res) => {
  try {
    const logs = await prisma.emailLog.findMany({
      orderBy: {
        createdAt: "desc",
      },
      take: 50,
    });

    return res.json(logs);
  } catch (err) {
    console.error("❌ Email logs fetch failed:", err);
    return res.status(500).json({
      success: false,
      error: String(err),
    });
  }
});
// GET all active journalists from PostgreSQL
app.get("/journalists", requireAdminToken, async (req, res) => {
  try {
    const journalists = await prisma.journalist.findMany({
      where: {
        isActive: true,
      },
      orderBy: {
        name: "asc",
      },
    });

    return res.json(journalists);
  } catch (err) {
    console.error("❌ Journalists fetch failed:", err);
    return res.status(500).json({
      success: false,
      error: String(err),
    });
  }
});
// CREATE journalist availability slot in PostgreSQL
app.post("/journalist-availability", requireAdminToken, async (req, res) => {
  try {
    const { journalistId, startTime, endTime, notes } = req.body || {};

    if (!journalistId || !startTime || !endTime) {
      return res.status(400).json({
        success: false,
        error: "Missing journalistId/startTime/endTime",
      });
    }

    const slot = await prisma.journalistAvailability.create({
      data: {
        journalistId,
        startTime: new Date(startTime),
        endTime: new Date(endTime),
        notes: notes || null,
        status: "AVAILABLE",
      },
    });

    return res.json({
      success: true,
      slot,
    });
  } catch (err) {
    console.error("❌ Journalist availability create failed:", err);
    return res.status(500).json({
      success: false,
      error: String(err),
    });
  }
});

// CREATE recording record after an interview has been completed
app.post("/recordings", requireAdminToken, async (req, res) => {
  try {
    const data = req.body || {};

   const {
  interviewRequestId,
  zoomMeetingId,
  title,
  description,
  speakerName,
  speakerTitle,
  organizationName,
  recordingUrl,
  recordingPasscode,
  transcriptUrl,
  thumbnailUrl,
  podcastUrl,
  status,
} = data;

    if (!title || !recordingUrl) {
      return res.status(400).json({
        success: false,
        error: "Missing required fields: title and recordingUrl",
      });
    }

    const recording = await prisma.recording.create({
      data: {
        interviewRequestId: interviewRequestId ? String(interviewRequestId) : null,
        zoomMeetingId: zoomMeetingId ? String(zoomMeetingId) : null,
        title: String(title),
        description: description ? String(description) : null,
        speakerName: speakerName ? String(speakerName) : null,
        speakerTitle: speakerTitle ? String(speakerTitle) : null,
        organizationName: organizationName ? String(organizationName) : null,
        recordingUrl: String(recordingUrl),
        recordingPasscode: recordingPasscode ? String(recordingPasscode).trim() : null,
        transcriptUrl: transcriptUrl ? String(transcriptUrl) : null,
        thumbnailUrl: thumbnailUrl ? String(thumbnailUrl) : null,
        podcastUrl: podcastUrl ? String(podcastUrl).trim() : null,
        status: status ? String(status) : "DRAFT",
      },
    });

    console.log("✅ Recording saved to PostgreSQL:", recording.id);

    return res.json({
      success: true,
      recording,
    });
  } catch (err) {
    console.error("❌ Recording save failed:", err);
    return res.status(500).json({
      success: false,
      error: String(err),
    });
  }
});

// LIST recordings
app.get("/recordings", requireAdminToken, async (req, res) => {
  try {
    const recordings = await prisma.recording.findMany({
      orderBy: {
        createdAt: "desc",
      },
      include: {
        distributionLogs: {
          orderBy: {
            createdAt: "desc",
          },
          include: {
            church: true,
            churchContact: {
              include: {
                church: true,
              },
            },
          },
        },
      },
    });

    const enrichedRecordings = recordings.map((recording) => ({
      ...recording,
      distributionLogs: (recording.distributionLogs || []).map((log) => ({
        ...log,
        contactName: log.churchContact?.fullName || "Unknown contact",
        contactEmail: log.churchContact?.email || log.toEmail || "Unknown email",
        churchName: log.church?.name || log.churchContact?.church?.name || "Unknown church",
        sentDate: log.sentAt || log.createdAt || null,
        errorMessage: log.errorMessage || null,
      })),
    }));

    return res.json(enrichedRecordings);
  } catch (err) {
    console.error("❌ Recordings fetch failed:", err);
    return res.status(500).json({
      success: false,
      error: String(err),
    });
  }
});

// GET one recording by id
app.get("/recordings/:id", requireAdminToken, async (req, res) => {
  try {
    const id = String(req.params.id);

    const recording = await prisma.recording.findUnique({
      where: {
        id,
      },
      include: {
        distributionLogs: {
          orderBy: {
            createdAt: "desc",
          },
          include: {
            church: true,
            churchContact: {
              include: {
                church: true,
              },
            },
          },
        },
      },
    });

    if (!recording) {
      return res.status(404).json({
        success: false,
        error: "Recording not found",
      });
    }

    const enrichedRecording = {
      ...recording,
      distributionLogs: (recording.distributionLogs || []).map((log) => ({
        ...log,
        contactName: log.churchContact?.fullName || "Unknown contact",
        contactEmail: log.churchContact?.email || log.toEmail || "Unknown email",
        churchName: log.church?.name || log.churchContact?.church?.name || "Unknown church",
        sentDate: log.sentAt || log.createdAt || null,
        errorMessage: log.errorMessage || null,
      })),
    };

    return res.json(enrichedRecording);
  } catch (err) {
    console.error("❌ Recording fetch failed:", err);
    return res.status(500).json({
      success: false,
      error: String(err),
    });
  }
});

   // DISTRIBUTE one recording to selected church contacts

app.put("/recordings/:id", requireAdminToken, async (req, res) => {
  try {
    const id = String(req.params.id);

    const {
      title,
      speakerName,
      organizationName,
      description,
      recordingUrl,
      recordingPasscode,
      transcriptUrl,
      thumbnailUrl,
      podcastUrl,
      status,
     
     } = req.body || {};

    const data = {};

    if (title !== undefined) {
      const trimmedTitle = String(title).trim();
      if (!trimmedTitle) {
        return res.status(400).json({
          success: false,
          error: "Title is required",
        });
      }
      data.title = trimmedTitle;
    }

    if (speakerName !== undefined) {
      data.speakerName = String(speakerName).trim();
    }

    if (organizationName !== undefined) {
      data.organizationName = String(organizationName).trim();
    }

    if (description !== undefined) {
      data.description = String(description).trim();
    }

    if (recordingUrl !== undefined) {
      data.recordingUrl = String(recordingUrl).trim();
    }

    if (recordingPasscode !== undefined) {
  data.recordingPasscode = recordingPasscode
    ? String(recordingPasscode).trim()
    : null;
    }
    
    if (transcriptUrl !== undefined) {
      data.transcriptUrl = String(transcriptUrl).trim();
    }

    if (thumbnailUrl !== undefined) {
  data.thumbnailUrl = thumbnailUrl
    ? String(thumbnailUrl).trim()
    : null;
}

if (podcastUrl !== undefined) {
  data.podcastUrl = podcastUrl
    ? String(podcastUrl).trim()
    : null;
}
    
    if (status !== undefined) {
      const normalizedStatus = String(status).trim().toUpperCase();

     if (!["DRAFT", "READY", "SENT", "ARCHIVED"].includes(normalizedStatus)) {
  return res.status(400).json({
    success: false,
    error: "Status must be DRAFT, READY, SENT, or ARCHIVED",
  });
} 

      data.status = normalizedStatus;
    }

    const updatedRecording = await prisma.recording.update({
      where: { id },
      data,
    });

    return res.status(200).json({
      success: true,
      recording: updatedRecording,
    });
  } catch (err) {
    console.error("❌ PUT /recordings/:id error:", err);

    if (err && err.code === "P2025") {
      return res.status(404).json({
        success: false,
        error: "Recording not found",
      });
    }

    return res.status(500).json({
      success: false,
      error: String(err),
    });
  }
});

// DELETE one complete recording test package
app.delete(
  "/recordings/:id",
  requireAdminToken,
  async (req, res) => {
    const recordingId = String(req.params.id || "").trim();

    if (!recordingId) {
      return res.status(400).json({
        success: false,
        error: "Recording ID is required",
      });
    }

    try {
      const recording = await prisma.recording.findUnique({
        where: {
          id: recordingId,
        },
        include: {
          courtStudyRequests: {
            select: {
              id: true,
            },
          },
        },
      });

      if (!recording) {
        return res.status(404).json({
          success: false,
          error: "Recording not found",
        });
      }

      const courtStudyRequestIds =
        recording.courtStudyRequests.map((request) => request.id);

      const result = await prisma.$transaction(async (tx) => {
        let deletedMeetingsCount = 0;

        if (courtStudyRequestIds.length > 0) {
          const deletedMeetings =
            await tx.courtStudyMeeting.deleteMany({
              where: {
                courtStudyRequestId: {
                  in: courtStudyRequestIds,
                },
              },
            });

          deletedMeetingsCount = deletedMeetings.count;
        }

        const deletedRecording = await tx.recording.delete({
          where: {
            id: recordingId,
          },
        });

        return {
          deletedRecording,
          deletedMeetingsCount,
        };
      });

      return res.status(200).json({
        success: true,
        message: "Recording test package deleted successfully",
        deleted: {
          recordingId: result.deletedRecording.id,
          title: result.deletedRecording.title,
          courtStudyMeetings: result.deletedMeetingsCount,
        },
      });
    } catch (err) {
      console.error(
        "❌ DELETE /recordings/:id error:",
        err
      );

      return res.status(500).json({
        success: false,
        error: String(err),
      });
    }
  }
);

// ARCHIVE one recording
app.post("/recordings/:id/archive", requireAdminToken, async (req, res) => {
  try {
    const id = String(req.params.id);

    const recording = await prisma.recording.update({
      where: { id },
      data: {
        status: "ARCHIVED",
      },
    });

    return res.json({
      success: true,
      recording,
    });
  } catch (err) {
    console.error("❌ Recording archive failed:", err);
    return res.status(500).json({
      success: false,
      error: String(err),
    });
  }
});

// API compatibility archive route
app.post("/api/recordings/:id/archive", requireAdminToken, async (req, res) => {
  try {
    const id = String(req.params.id);

    const recording = await prisma.recording.update({
      where: { id },
      data: {
        status: "ARCHIVED",
      },
    });

    return res.json({
      success: true,
      recording,
    });
  } catch (err) {
    console.error("❌ Recording archive failed:", err);
    return res.status(500).json({
      success: false,
      error: String(err),
    });
  }
});

app.post("/recordings/:id/distribute", requireAdminToken, async (req, res) => {
  try {
    const recordingId = String(req.params.id);
    const data = req.body || {};
    const recipients = Array.isArray(data.recipients) ? data.recipients : [];

    if (!recipients.length) {
      return res.status(400).json({
        success: false,
        error: "Missing recipients array",
      });
    }

    const recording = await prisma.recording.findUnique({
      where: {
        id: recordingId,
      },
    });

    if (!recording) {
      return res.status(404).json({
        success: false,
        error: "Recording not found",
      });
    }

    const results = [];

    for (const recipient of recipients) {
    let toEmail = "";
    let churchId = null;
    let churchContactId = null;
    let recipientName = "Friend";
    let churchName = "";

  if (typeof recipient === "string") {
    churchContactId = recipient;
  } else if (recipient && typeof recipient === "object") {
    toEmail = recipient.email ? String(recipient.email) : "";
    churchContactId = recipient.churchContactId ? String(recipient.churchContactId) : null;
    recipientName = recipient.name ? String(recipient.name) : "Friend";
  }

  if (churchContactId) {
    const contact = await prisma.churchContact.findUnique({
      where: { id: churchContactId },
      include: { church: true },
    });

    if (contact) {
    toEmail = contact.email || toEmail;
    recipientName = contact.fullName || recipientName;
    churchContactId = contact.id;
    churchId = contact.churchId;
    churchName = contact.church?.name || "";  
    }
  }

  if (!toEmail) {
    results.push({
      success: false,
      email: null,
      error: "Missing recipient email",
    });
    continue;
  }

      const subject =
        data.subject ||
        `Court of Compassion Recording: ${recording.title}`;

   function isValidTranscriptUrl(url) {
  if (!url) return false;

  const value = String(url || "").trim();

if (!value) return false;

try {
  const parsedUrl = new URL(value);

  if (
    parsedUrl.protocol !== "http:" &&
    parsedUrl.protocol !== "https:"
  ) {
    return false;
  }

  const hostname = parsedUrl.hostname
    .toLowerCase()
    .replace(/\.$/, "");

  if (
    hostname === "example.com" ||
    hostname.endsWith(".example.com")
  ) {
    return false;
  }

  return true;
} catch {
  return false;
}
}

  function parseRecordingUrlAndPasscode(value) {
  const raw = String(value || "").trim();

  if (!raw) {
    return {
      recordingUrl: "",
      passcode: "",
    };
  }

  const passcodeMatch = raw.match(/passcode:\s*([^\s]+)/i);

  const passcode = passcodeMatch ? passcodeMatch[1].trim() : "";

  const recordingUrl = raw
    .replace(/passcode:\s*[^\s]+/i, "")
    .trim();

  return {
    recordingUrl,
    passcode,
  };
}

const parsedRecording = parseRecordingUrlAndPasscode(recording.recordingUrl);
const recordingPasscode =
  recording.recordingPasscode || parsedRecording.passcode;
      
const transcriptSection = isValidTranscriptUrl(recording.transcriptUrl)
  ? `Transcript:\n${String(recording.transcriptUrl).trim()}`
  : `Transcript:\nThe transcript may be available inside the Zoom recording page.`;

const body = [
 `Dear ${recipientName || "Friend"},`,
"",
"A Court of Compassion recording is now available for your review and sharing.",
"",
"Recipient:",
recipientName || "Friend",
"",
"Email:",
toEmail,
"",
churchName ? "Church / Parish / Organization:" : "",
churchName ? churchName : "",
churchName ? "" : "",
"Recording:",
  recording.title || "Untitled Recording",
  "",
  "Speaker:",
  recording.speakerName || "Court of Compassion",
  "",
  recording.description ? "Description:" : "",
  recording.description ? recording.description : "",
  recording.description ? "" : "",
  parsedRecording.recordingUrl ? "Recording Link:" : "",
  parsedRecording.recordingUrl ? parsedRecording.recordingUrl : "",
  parsedRecording.recordingUrl ? "" : "",
  recordingPasscode ? "Recording Passcode:" : "",
  recordingPasscode ? recordingPasscode : "",
  recordingPasscode ? "" : "",
  transcriptSection,
  "",
  "Suggested Use:",
  "You may share this recording with your church community, ministry team, or study group as appropriate. It may also be used as a discussion resource for Bible study, parish reflection, or preparation for future Court of Compassion conversations.",
  "",
  "Thank you,",
  "Court of Compassion",
]
  .filter(Boolean)
  .join("\n");

      let distributionLog;

     const escapeHtml = (value) =>
  String(value || "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#039;");

const recordingButtonHtml = parsedRecording.recordingUrl
  ? `<p style="margin: 24px 0;"><a href="${escapeHtml(parsedRecording.recordingUrl)}" style="background:#0b2a6f;color:#ffffff;padding:12px 18px;text-decoration:none;border-radius:6px;display:inline-block;font-weight:bold;">Watch Recording</a></p>`
  : "";

const transcriptHtml = isValidTranscriptUrl(recording.transcriptUrl)
  ? `<p><strong>Transcript:</strong><br><a href="${escapeHtml(String(recording.transcriptUrl).trim())}">${escapeHtml(String(recording.transcriptUrl).trim())}</a></p>`
  : `<p><strong>Transcript:</strong><br>The transcript may be available inside the Zoom recording page.</p>`;

const htmlBody = `
  <div style="font-family: Arial, sans-serif; font-size: 15px; line-height: 1.5; color: #111827;">
    <p>Dear ${escapeHtml(recipientName || "Friend")},</p>

    <p>A Court of Compassion recording is now available for your review and sharing.</p>

    <p>
      <strong>Recipient:</strong><br>
      ${escapeHtml(recipientName || "Friend")}<br><br>
      <strong>Email:</strong><br>
      ${escapeHtml(toEmail)}<br><br>
      ${churchName ? `<strong>Church / Parish / Organization:</strong><br>${escapeHtml(churchName)}<br><br>` : ""}
    </p>

    <p>
      <strong>Recording:</strong><br>
      ${escapeHtml(recording.title || "Untitled Recording")}
    </p>

    <p>
      <strong>Speaker:</strong><br>
      ${escapeHtml(recording.speakerName || "Court of Compassion")}
    </p>

    ${recording.description ? `<p><strong>Description:</strong><br>${escapeHtml(recording.description)}</p>` : ""}

    ${recordingButtonHtml}

    ${parsedRecording.recordingUrl ? `<p><strong>Recording Link:</strong><br><a href="${escapeHtml(parsedRecording.recordingUrl)}">${escapeHtml(parsedRecording.recordingUrl)}</a></p>` : ""}

    ${recordingPasscode ? `<p><strong>Recording Passcode:</strong><br>${escapeHtml(recordingPasscode)}</p>` : ""}

    ${transcriptHtml}

    <p>
      <strong>Suggested Use:</strong><br>
      You may share this recording with your church community, ministry team, or study group as appropriate. It may also be used as a discussion resource for Bible study, parish reflection, or preparation for future Court of Compassion conversations.
    </p>

    <p>
      Thank you,<br>
      Court of Compassion
    </p>
  </div>
`; 

      try {
        distributionLog = await prisma.distributionLog.create({
          data: {
            recordingId,
            churchId,
            churchContactId,
            toEmail,
            subject: String(subject),
            status: "PENDING",
          },
        });

        await sendEmail(toEmail, String(subject), body, htmlBody);

        const updatedLog = await prisma.distributionLog.update({
          where: {
            id: distributionLog.id,
          },
          data: {
            status: "SENT",
            sentAt: new Date(),
          },
        });

        results.push({
          success: true,
          email: toEmail,
          distributionLog: updatedLog,
        });
      } catch (sendErr) {
        console.error("❌ Recording distribution failed:", sendErr);

        if (distributionLog) {
          await prisma.distributionLog.update({
            where: {
              id: distributionLog.id,
            },
            data: {
              status: "FAILED",
              errorMessage: String(sendErr),
            },
          });
        }

        results.push({
          success: false,
          email: toEmail,
          error: String(sendErr),
        });
      }
    }

    return res.json({
      success: true,
      recordingId,
      results,
    });
  } catch (err) {
    console.error("❌ Recording distribution route failed:", err);
    return res.status(500).json({
      success: false,
      error: String(err),
    });
  }
});
// GET availability slots for one journalist from PostgreSQL
app.get("/journalist-availability/:journalistId", requireAdminToken, async (req, res) => {
  try {
    const journalistId = String(req.params.journalistId);

    const slots = await prisma.journalistAvailability.findMany({
      where: {
        journalistId,
      },
      orderBy: {
        startTime: "asc",
      },
    });

    return res.json(slots);
  } catch (err) {
    console.error("❌ Journalist availability fetch failed:", err);
    return res.status(500).json({
      success: false,
      error: String(err),
    });
  }
});
// CREATE or UPDATE Zoom meeting details for an interview request
app.post("/zoom-meetings", requireAdminToken, async (req, res) => {
  try {
    const {
      interviewRequestId,
      journalistId,
      zoomMeetingId,
      joinUrl,
      startUrl,
      topic,
      scheduledStartTime,
      durationMinutes,
      status,
    } = req.body || {};

    if (!interviewRequestId || !topic) {
      return res.status(400).json({
        success: false,
        error: "Missing interviewRequestId/topic",
      });
    }

    const zoomMeeting = await prisma.zoomMeeting.upsert({
      where: {
        interviewRequestId,
      },
      update: {
        journalistId: journalistId || null,
        zoomMeetingId: zoomMeetingId || null,
        joinUrl: joinUrl || null,
        startUrl: startUrl || null,
        topic,
        scheduledStartTime: scheduledStartTime
          ? new Date(scheduledStartTime)
          : null,
        durationMinutes: durationMinutes ? Number(durationMinutes) : null,
        status: status || "CREATED",
      },
      create: {
        interviewRequestId,
        journalistId: journalistId || null,
        zoomMeetingId: zoomMeetingId || null,
        joinUrl: joinUrl || null,
        startUrl: startUrl || null,
        topic,
        scheduledStartTime: scheduledStartTime
          ? new Date(scheduledStartTime)
          : null,
        durationMinutes: durationMinutes ? Number(durationMinutes) : null,
        status: status || "CREATED",
      },
    });

    return res.json({
      success: true,
      zoomMeeting,
    });
  } catch (err) {
    console.error("❌ Zoom meeting save failed:", err);
    return res.status(500).json({
      success: false,
      error: String(err),
    });
  }
});

// GET Zoom meeting details for one interview request
app.get("/zoom-meetings/:interviewRequestId", requireAdminToken, async (req, res) => {
  try {
    const interviewRequestId = String(req.params.interviewRequestId);

    const zoomMeeting = await prisma.zoomMeeting.findUnique({
      where: {
        interviewRequestId,
      },
    });

    return res.json(zoomMeeting);
  } catch (err) {
    console.error("❌ Zoom meeting fetch failed:", err);
    return res.status(500).json({
      success: false,
      error: String(err),
    });
  }
});

// SCHEDULE interview by creating Zoom meeting and saving it to PostgreSQL
app.post("/schedule-interview", requireAdminToken, async (req, res) => {
  try {
    const {
      interviewRequestId,
      journalistId,
      startTime,
      duration,
      timezone,
      agenda,
      password,
      settings,
    } = req.body || {};

    if (!interviewRequestId || !startTime || !duration) {
      return res.status(400).json({
        success: false,
        error: "Missing interviewRequestId/startTime/duration",
      });
    }

    const request = await prisma.interviewRequest.findUnique({
      where: {
        id: String(interviewRequestId),
      },
    });

    if (!request) {
      return res.status(404).json({
        success: false,
        error: "Interview request not found",
      });
    }
    function toZoomLocalStartTime(dateValue, timeZone = "America/Los_Angeles") {
  if (!dateValue) return dateValue;

  const date = new Date(dateValue);

  if (Number.isNaN(date.getTime())) {
    return String(dateValue).replace(/\.\d{3}Z$/, "").replace(/Z$/, "");
  }

  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hourCycle: "h23",
  }).formatToParts(date);

  const get = (type) => parts.find((part) => part.type === type)?.value;

  return `${get("year")}-${get("month")}-${get("day")}T${get("hour")}:${get("minute")}:${get("second")}`;
}
    
    const accessToken = await getS2SAccessToken();

    const topic = `Court of Compassion Interview - ${request.name || "Guest"}`;
    const zoomTimezone = timezone ? String(timezone) : "America/Los_Angeles";
    const zoomStartTime = toZoomLocalStartTime(startTime, zoomTimezone);

    const zoomPayload = {
      topic,
      type: 2,
      start_time: zoomStartTime,
      duration: Number(duration),
     timezone: zoomTimezone,
      agenda: agenda ? String(agenda) : undefined,
      password: password ? String(password) : undefined,
      settings: {
        join_before_host: false,
        waiting_room: true,
        approval_type: 2,
        meeting_authentication: false,
        ...((settings && typeof settings === "object") ? settings : {}),
      },
    };

    const zoomRes = await fetch("https://api.zoom.us/v2/users/me/meetings", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${accessToken}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify(zoomPayload),
    });

    const zoomData = await zoomRes.json().catch(() => ({}));

    if (!zoomRes.ok) {
      return res.status(zoomRes.status).json({
        success: false,
        error: zoomData?.message || "Zoom API error creating meeting",
        details: zoomData,
      });
    }

    const zoomMeeting = await prisma.zoomMeeting.upsert({
      where: {
        interviewRequestId: String(interviewRequestId),
      },
      update: {
        journalistId: journalistId ? String(journalistId) : request.selectedJournalistId || null,
        zoomMeetingId: zoomData.id ? String(zoomData.id) : null,
        joinUrl: zoomData.join_url || null,
        startUrl: zoomData.start_url || null,
        topic: zoomData.topic || topic,
        scheduledStartTime: zoomData.start_time
          ? new Date(zoomData.start_time)
          : new Date(startTime),
        durationMinutes: zoomData.duration ? Number(zoomData.duration) : Number(duration),
        status: "SCHEDULED",
      },
      create: {
        interviewRequestId: String(interviewRequestId),
        journalistId: journalistId ? String(journalistId) : request.selectedJournalistId || null,
        zoomMeetingId: zoomData.id ? String(zoomData.id) : null,
        joinUrl: zoomData.join_url || null,
        startUrl: zoomData.start_url || null,
        topic: zoomData.topic || topic,
        scheduledStartTime: zoomData.start_time
          ? new Date(zoomData.start_time)
          : new Date(startTime),
        durationMinutes: zoomData.duration ? Number(zoomData.duration) : Number(duration),
        status: "SCHEDULED",
      },
    });

    const updatedRequest = await prisma.interviewRequest.update({
      where: {
        id: String(interviewRequestId),
      },
      data: {
        status: "scheduled",
        scheduledAt: zoomMeeting.scheduledStartTime,
      },
    });

    function formatDateTimeForEmail(dateValue) {
  if (!dateValue) return "Not provided";

  const date = new Date(dateValue);

  if (Number.isNaN(date.getTime())) {
    return String(dateValue);
  }

  return new Intl.DateTimeFormat("en-US", {
    timeZone: "America/Los_Angeles",
    year: "numeric",
    month: "long",
    day: "numeric",
    hour: "numeric",
    minute: "2-digit",
    hour12: true,
    timeZoneName: "long",
  }).format(date);
}

    // Send scheduled interview email to applicant and log it
try {
  const scheduledEmailSubject = "Court of Compassion Interview Scheduled";

  const scheduledEmailBody = [
    `Dear ${request.name || "Guest"},`,
    "",
    "Your Court of Compassion interview has been scheduled.",
    "",
    "Interview Details:",
    `Topic: ${request.topic || zoomMeeting.topic}`,
    `Date/Time: ${formatDateTimeForEmail(zoomMeeting.scheduledStartTime)}`,
    `Duration: ${zoomMeeting.durationMinutes || duration} minutes`,
    "",
    "Zoom Meeting Details:",
    `Join Link: ${zoomMeeting.joinUrl}`,
    zoomMeeting.zoomMeetingId ? `Meeting ID: ${zoomMeeting.zoomMeetingId}` : "",
    "",
    "Please use the join link above at the scheduled time.",
    "",
    "Thank you,",
    "Court of Compassion",
  ]
    .filter(Boolean)
    .join("\n");

  const transporter = nodemailer.createTransport({
    host: "smtp.gmail.com",
    port: 465,
    secure: true,
    auth: {
      user: process.env.GMAIL_USER,
      pass: process.env.GMAIL_APP_PASSWORD,
    },
  });

  await transporter.sendMail({
    from: `"Court of Compassion" <${process.env.GMAIL_USER}>`,
    to: request.email,
    subject: scheduledEmailSubject,
    text: scheduledEmailBody,
  });

  await prisma.emailLog.create({
    data: {
      interviewRequestId: String(interviewRequestId),
      toEmail: request.email,
      subject: scheduledEmailSubject,
      bodyPreview: scheduledEmailBody.slice(0, 1000),
      emailType: "ZOOM_DETAILS",
      status: "SENT",
      sentAt: new Date(),
    },
  });

  console.log("✅ SCHEDULED INTERVIEW EMAIL SENT AND LOGGED:", request.email);
} catch (emailErr) {
  console.error("⚠️ Interview scheduled but email failed:", emailErr);

  await prisma.emailLog.create({
    data: {
      interviewRequestId: String(interviewRequestId),
      toEmail: request.email || "unknown",
      subject: "Court of Compassion Interview Scheduled",
      bodyPreview: "Scheduled interview email failed before body could be sent.",
      emailType: "ZOOM_DETAILS",
      status: "FAILED",
      errorMessage: String(emailErr),
    },
  });
}

    console.log("✅ INTERVIEW SCHEDULED AND ZOOM MEETING SAVED:", zoomMeeting.id);

    return res.json({
      success: true,
      request: updatedRequest,
      zoomMeeting,
      raw: zoomData,
    });
  } catch (err) {
    console.error("❌ Schedule interview failed:", err);
    return res.status(500).json({
      success: false,
      error: String(err),
    });
  }
});
// APPROVE interview request in PostgreSQL
app.post("/approve/:id", requireAdminToken, async (req, res) => {
  try {
    const id = String(req.params.id);

    const request = await prisma.interviewRequest.update({
      where: {
        id,
      },
      data: {
        status: "approved",
      },
    });

    console.log("✅ Approved request:", request.id);

    return res.json({
      success: true,
      request,
    });
  } catch (err) {
    console.error("❌ Approve failed:", err);

    return res.status(404).json({
      success: false,
      error: "Request not found or could not be approved",
      details: String(err),
    });
  }
});
app.post("/send-test-email", async (req, res) => {
  try {
    const transporter = nodemailer.createTransport({
      service: "gmail",
      auth: {
        user: process.env.GMAIL_USER,
        pass: process.env.GMAIL_APP_PASSWORD
      }
    });

    await transporter.sendMail({
     from: `"Court of Compassion" <${process.env.GMAIL_USER}>`,
     replyTo: process.env.GMAIL_USER,

      to: process.env.GMAIL_USER,
      subject: "Zoom Backend Email Test",
      text: "Your backend email configuration is working."
    });

    res.json({ success: true });
  } catch (error) {
    console.error(error);
    res.status(500).json({ error: "Email failed", details: String(error) });
  }
});

const PORT = process.env.PORT || 3000;


   

app.get("/ping", (req, res) => {
  console.log("HIT /ping", new Date().toISOString());
  res.status(200).send("pong");
});
app.get("/health", (req, res) => {
  res.status(200).json({ message: "Backend is available" });
});
// ---- /api compatibility layer (supports Wix calling /api/*) ----
app.get("/api/health", (req, res) => {
  res.setHeader("Cache-Control", "no-store");
  res.status(200).json({ message: "Backend is available" });
});

app.get("/api/zoom/meetings", (req, res) => {
  res.json({ meetings: [] });
});

app.post("/api/zoom/meetings", async (req, res) => {
  try {
const accessToken = await getS2SAccessToken();

 const {
  topic,
  startTime,
  duration,
  agenda,
  timezone,
  password,
  settings,
  interviewRequestId,
  journalistId,
} = req.body || {};   

    if (!topic || !startTime || !duration) {
      return res.status(400).json({
        error: "Missing required fields: topic, startTime, duration",
      });
    }

    const zoomPayload = {
      topic: String(topic),
      type: 2,
      start_time: String(startTime),
      duration: Number(duration),
      timezone: timezone ? String(timezone) : undefined,
      agenda: agenda ? String(agenda) : undefined,
      password: password ? String(password) : undefined,
      settings: {
        join_before_host: false,
        waiting_room: true,
        approval_type: 2,
        meeting_authentication: false,
        ...((settings && typeof settings === "object") ? settings : {}),
      },
    };

    const zoomRes = await fetch("https://api.zoom.us/v2/users/me/meetings", {
      method: "POST",
      headers: {
      Authorization: `Bearer ${accessToken}`,
 
        "Content-Type": "application/json",
      },
      body: JSON.stringify(zoomPayload),
    });

    const zoomData = await zoomRes.json().catch(() => ({}));

    if (!zoomRes.ok) {
      return res.status(zoomRes.status).json({
        error: zoomData?.message || "Zoom API error creating meeting",
        details: zoomData,
      });
    }

    const meeting = {
      id: zoomData.id,
      topic: zoomData.topic,
      startTime: zoomData.start_time,
      duration: zoomData.duration,
      joinUrl: zoomData.join_url,
      password: zoomData.password,
      hostEmail: zoomData.host_email,
      timezone: zoomData.timezone,
    };

    // Save Zoom meeting details to PostgreSQL when linked to an interview request
if (interviewRequestId) {
  try {
    await prisma.zoomMeeting.upsert({
      where: {
        interviewRequestId: String(interviewRequestId),
      },
      update: {
        journalistId: journalistId ? String(journalistId) : null,
        zoomMeetingId: zoomData.id ? String(zoomData.id) : null,
        joinUrl: zoomData.join_url || null,
        startUrl: zoomData.start_url || null,
        topic: zoomData.topic || String(topic),
        scheduledStartTime: zoomData.start_time
          ? new Date(zoomData.start_time)
          : new Date(startTime),
        durationMinutes: zoomData.duration ? Number(zoomData.duration) : Number(duration),
        status: "CREATED",
      },
      create: {
        interviewRequestId: String(interviewRequestId),
        journalistId: journalistId ? String(journalistId) : null,
        zoomMeetingId: zoomData.id ? String(zoomData.id) : null,
        joinUrl: zoomData.join_url || null,
        startUrl: zoomData.start_url || null,
        topic: zoomData.topic || String(topic),
        scheduledStartTime: zoomData.start_time
          ? new Date(zoomData.start_time)
          : new Date(startTime),
        durationMinutes: zoomData.duration ? Number(zoomData.duration) : Number(duration),
        status: "CREATED",
      },
    });

    console.log("✅ API ZOOM MEETING SAVED TO POSTGRESQL");
  } catch (dbErr) {
    console.error("⚠️ API Zoom meeting created but DB save failed:", dbErr);
  }
}

    return res.json({ success: true, meeting, raw: zoomData });
  } catch (err) {
    console.error("❌ create meeting error:", err);
    return res.status(500).json({ error: String(err) });
  }
});

// ---- Wix frontend expected routes ----

// GET meetings (basic response so Wix always receives JSON)
app.get("/zoom/meetings", (req, res) => {
  res.json({ meetings: [] });
});
app.post("/zoom/meetings", async (req, res) => {
  try {
  const accessToken = await getS2SAccessToken();

  const {
  topic,
  startTime,
  duration,
  agenda,
  timezone,
  password,
  settings,
  interviewRequestId,
  journalistId,
} = req.body || {};  
    
    if (!topic || !startTime || !duration) {
      return res.status(400).json({
        error: "Missing required fields: topic, startTime, duration",
      });
    }

    const zoomPayload = {
      topic: String(topic),
      type: 2,
      start_time: String(startTime),
      duration: Number(duration),
      timezone: timezone ? String(timezone) : undefined,
      agenda: agenda ? String(agenda) : undefined,
      password: password ? String(password) : undefined,
      settings: {
        join_before_host: false,
        waiting_room: true,
        approval_type: 2,
        meeting_authentication: false,
        ...((settings && typeof settings === "object") ? settings : {}),
      },
    };
    start_time: "2026-05-06T09:00:00"
timezone: "America/Los_Angeles"
    const zoomRes = await fetch("https://api.zoom.us/v2/users/me/meetings", {
      method: "POST",
      headers: {
      Authorization: `Bearer ${accessToken}`,
 
        "Content-Type": "application/json",
      },
      body: JSON.stringify(zoomPayload),
    });

    const zoomData = await zoomRes.json().catch(() => ({}));

    if (!zoomRes.ok) {
      return res.status(zoomRes.status).json({
        error: zoomData?.message || "Zoom API error creating meeting",
        details: zoomData,
      });
    }

    const meeting = {
      id: zoomData.id,
      topic: zoomData.topic,
      startTime: zoomData.start_time,
      duration: zoomData.duration,
      joinUrl: zoomData.join_url,
      password: zoomData.password,
      hostEmail: zoomData.host_email,
      timezone: zoomData.timezone,
    };
// Save Zoom meeting details to PostgreSQL when linked to an interview request
if (interviewRequestId) {
  try {
    await prisma.zoomMeeting.upsert({
      where: {
        interviewRequestId: String(interviewRequestId),
      },
      update: {
        journalistId: journalistId ? String(journalistId) : null,
        zoomMeetingId: zoomData.id ? String(zoomData.id) : null,
        joinUrl: zoomData.join_url || null,
        startUrl: zoomData.start_url || null,
        topic: zoomData.topic || String(topic),
        scheduledStartTime: zoomData.start_time
          ? new Date(zoomData.start_time)
          : new Date(startTime),
        durationMinutes: zoomData.duration ? Number(zoomData.duration) : Number(duration),
        status: "CREATED",
      },
      create: {
        interviewRequestId: String(interviewRequestId),
        journalistId: journalistId ? String(journalistId) : null,
        zoomMeetingId: zoomData.id ? String(zoomData.id) : null,
        joinUrl: zoomData.join_url || null,
        startUrl: zoomData.start_url || null,
        topic: zoomData.topic || String(topic),
        scheduledStartTime: zoomData.start_time
          ? new Date(zoomData.start_time)
          : new Date(startTime),
        durationMinutes: zoomData.duration ? Number(zoomData.duration) : Number(duration),
        status: "CREATED",
      },
    });

    console.log("✅ ZOOM MEETING SAVED TO POSTGRESQL");
  } catch (dbErr) {
    console.error("⚠️ Zoom meeting created but DB save failed:", dbErr);
  }
}
    return res.json({ success: true, meeting, raw: zoomData });
  } catch (err) {
    console.error("❌ create meeting error:", err);
    return res.status(500).json({ error: String(err) });
  }
});


app.get("/test-email", (req, res) => {
  console.log("HIT /test-email", new Date().toISOString());

  // respond immediately so browser never spins
  res.status(200).send("Sending email... check Render Logs for result.");

  (async () => {
    try {
    const transporter = nodemailer.createTransport({
  host: "smtp.gmail.com",
  port: 465,
  secure: true,
  auth: {
    user: process.env.GMAIL_USER,
    pass: process.env.GMAIL_APP_PASSWORD,
  },
});
      await transporter.sendMail({
       from: `"Court of Compassion" <${process.env.GMAIL_USER}>`,
       replyTo: process.env.GMAIL_USER,

        to: req.query.to || process.env.GMAIL_USER,
        subject: "Zoom Backend Email Test",
        text: "Your backend email configuration is working.",
      });

      console.log("✅ TEST EMAIL SENT");
    } catch (err) {
      console.log("❌ TEST EMAIL ERROR:", err);
    }
  })();
});
// ✅ ADD THIS BLOCK HERE (above /send-email)

app.get("/send-test-email", async (req, res) => {
  try {
    const transporter = nodemailer.createTransport({
      service: "gmail",
      auth: {
        user: process.env.GMAIL_USER,
        pass: process.env.GMAIL_APP_PASSWORD,
      },
    });

    await transporter.sendMail({
      from: `"Court of Compassion" <${process.env.GMAIL_USER}>`,
      to: process.env.GMAIL_USER,
      subject: "Zoom Backend Test Email",
      text: "Your backend email configuration is working.",
    });

    console.log("✅ TEST EMAIL SENT");
    res.send("Test email sent");
  } catch (err) {
    console.log("❌ TEST EMAIL ERROR:", err);
    res.status(500).send("Error sending test email");
  }
});

// 🔽 EXISTING CODE (DO NOT MOVE)
// ✅ EXISTING CODE (DO NOT MOVE)
app.post("/send-email", async (req, res) => {
  let to = "";
  let subject = "";
  let cleanText = "";
  let interviewRequestId = null;
  let emailType = "GENERAL";

  try {
    const body = req.body || {};

    to = body.to || "";
    subject = body.subject || "";
    const text = body.text || "";
    const replyTo = body.replyTo || undefined;

    // Optional fields for database logging
    interviewRequestId = body.interviewRequestId || null;
    emailType = body.emailType || "GENERAL";

    // 🧹 CLEAN incoming text to remove any existing Meeting Details
    cleanText = text || "";

    if (cleanText) {
      // Remove frontend section
      if (cleanText.includes("Your Meeting Details")) {
        cleanText = cleanText.split("Your Meeting Details")[0].trim();
      }

      // Remove backend section (safety)
      if (cleanText.includes("MEETING DETAILS")) {
        cleanText = cleanText.split("MEETING DETAILS")[0].trim();
      }
    }

    if (!to || !subject || !cleanText) {
      return res.status(400).json({ error: "Missing to/subject/text" });
    }

    // 🔵 STEP 1 — Email transporter
    const transporter = nodemailer.createTransport({
      host: "smtp.gmail.com",
      port: 465,
      secure: true,
      auth: {
        user: process.env.GMAIL_USER,
        pass: process.env.GMAIL_APP_PASSWORD,
      },
    });

    // 🔵 STEP 2 — Send email
    console.log("📧 Sending email TO:", to);

    await transporter.sendMail({
      from: `"Court of Compassion" <${process.env.GMAIL_USER}>`,
      to,
      subject,
      text: cleanText,
      replyTo: replyTo || undefined,
    });

    console.log("✅ SEND-EMAIL SUCCESS");

    // 🔵 STEP 3 — Log successful email to PostgreSQL
    try {
      await prisma.emailLog.create({
        data: {
          interviewRequestId,
          toEmail: to,
          subject,
          bodyPreview: cleanText.slice(0, 500),
          emailType,
          status: "SENT",
          sentAt: new Date(),
        },
      });

      console.log("✅ EMAIL LOG SAVED");
    } catch (logErr) {
      // Do not fail the email request just because logging failed
      console.error("⚠️ EMAIL SENT BUT LOGGING FAILED:", logErr);
    }

    // 🔵 STEP 4 — Return to Wix
    res.json({
      success: true,
    });
  } catch (err) {
    console.log("❌ SEND-EMAIL ERROR:", err);

    // 🔴 Try to log failed email attempt to PostgreSQL
    try {
      if (to && subject) {
        await prisma.emailLog.create({
          data: {
            interviewRequestId,
            toEmail: to,
            subject,
            bodyPreview: cleanText ? cleanText.slice(0, 500) : null,
            emailType,
            status: "FAILED",
            errorMessage: String(err),
          },
        });

        console.log("⚠️ FAILED EMAIL LOG SAVED");
      }
    } catch (logErr) {
      console.error("⚠️ FAILED EMAIL LOGGING ALSO FAILED:", logErr);
    }

    res.status(500).json({ success: false, error: String(err) });
  }
});
   

 
/* 🚨 NOTHING after this except listen */
 

// ---- ZOOM OAUTH (OWNER = YOU) ----
let zoomTokens = null; // stored in memory for now
// =========================
// ZOOM S2S OAUTH (ACCOUNT)
// =========================
let zoomS2SToken = null;
let zoomS2STokenExpiresAt = 0; // unix ms

async function getS2SAccessToken() {
  const accountId = process.env.ZOOM_S2S_ACCOUNT_ID;
  const clientId = process.env.ZOOM_S2S_CLIENT_ID;
  const clientSecret = process.env.ZOOM_S2S_CLIENT_SECRET;

  if (!accountId || !clientId || !clientSecret) {
    throw new Error("Missing ZOOM_S2S_ACCOUNT_ID / ZOOM_S2S_CLIENT_ID / ZOOM_S2S_CLIENT_SECRET");
  }

  // If we still have a valid token, reuse it (refresh ~60 seconds early)
  if (zoomS2SToken && Date.now() < (zoomS2STokenExpiresAt - 60_000)) {
    return zoomS2SToken;
  }

  const basic = Buffer.from(`${clientId}:${clientSecret}`).toString("base64");

  // IMPORTANT: this request is form-encoded (not JSON)
  const tokenRes = await fetch("https://zoom.us/oauth/token", {
    method: "POST",
    headers: {
      Authorization: `Basic ${basic}`,
      "Content-Type": "application/x-www-form-urlencoded",
    },
    body: new URLSearchParams({
      grant_type: "account_credentials",
      account_id: String(accountId),
    }),
  });

  const tokenData = await tokenRes.json().catch(() => ({}));
  if (!tokenRes.ok) {
    throw new Error(`S2S token failed: ${tokenData?.reason || tokenData?.message || JSON.stringify(tokenData)}`);
  }

  zoomS2SToken = tokenData.access_token;
  const expiresInSec = Number(tokenData.expires_in || 0);
  zoomS2STokenExpiresAt = Date.now() + Math.max(0, expiresInSec) * 1000;

  return zoomS2SToken;
}

const zoomTokenStore = new Map();

// ✅ Refresh Zoom access token when it expires
async function refreshZoomAccessToken() {
  if (!zoomTokens?.refresh_token) {
    throw new Error("No refresh_token saved. Please re-authorize at /zoom/oauth/start");
  }

  const basic = Buffer.from(
    `${process.env.ZOOM_CLIENT_ID}:${process.env.ZOOM_CLIENT_SECRET}`
  ).toString("base64");

  const refreshRes = await fetch("https://zoom.us/oauth/token", {
    method: "POST",
    headers: {
      Authorization: `Basic ${basic}`,
      "Content-Type": "application/x-www-form-urlencoded",
    },
    body: new URLSearchParams({
      grant_type: "refresh_token",
      refresh_token: String(zoomTokens.refresh_token),
    }),
  });

  const refreshData = await refreshRes.json().catch(() => ({}));

  if (!refreshRes.ok) {
    throw new Error(
      `Refresh failed: ${refreshData?.reason || refreshData?.message || JSON.stringify(refreshData)}`
    );
  }

  // Zoom sometimes returns a new refresh_token — always save what Zoom returns
  zoomTokens = { ...refreshData, obtained_at: Date.now() };

  return zoomTokens.access_token;
}

// ✅ Get a valid token (refreshes automatically if expired)
async function getValidZoomAccessToken() {
  if (!zoomTokens?.access_token) return null;

  const expiresInSec = Number(zoomTokens.expires_in || 0);
  const obtainedAt = Number(zoomTokens.obtained_at || 0);

  // Refresh 60 seconds early to avoid timing issues
  const expiresAt = obtainedAt + Math.max(0, expiresInSec - 60) * 1000;

  if (!obtainedAt || !expiresInSec || Date.now() >= expiresAt) {
    return await refreshZoomAccessToken();
  }

  return zoomTokens.access_token;
}


app.get("/zoom/oauth/start", (req, res) => {
  const redirectUri = process.env.ZOOM_REDIRECT_URL;
  const clientId = process.env.ZOOM_CLIENT_ID;
  console.log("ZOOM_CLIENT_ID used by backend:", process.env.ZOOM_CLIENT_ID);

  if (!redirectUri || !clientId) {
    return res.status(500).send("Missing ZOOM_CLIENT_ID or ZOOM_REDIRECT_URL");
  }
const state = req.query.state ? String(req.query.state) : undefined;

  let url =
    `https://zoom.us/oauth/authorize?response_type=code` +
    `&client_id=${encodeURIComponent(clientId)}` +
    `&redirect_uri=${encodeURIComponent(redirectUri)}`;
if (state) {
  url += `&state=${encodeURIComponent(state)}`;
}
url += `&prompt=consent`;

  return res.redirect(url);
});

app.get("/zoom/oauth/callback", async (req, res) => {
  try {
    const code = req.query.code;
    if (!code) return res.status(400).send("Missing code");

    const basic = Buffer.from(
      `${process.env.ZOOM_CLIENT_ID}:${process.env.ZOOM_CLIENT_SECRET}`
    ).toString("base64");

    const tokenRes = await fetch("https://zoom.us/oauth/token", {
      method: "POST",
      headers: {
        Authorization: `Basic ${basic}`,
        "Content-Type": "application/x-www-form-urlencoded",
      },
      body: new URLSearchParams({
        grant_type: "authorization_code",
        code: String(code),
        redirect_uri: process.env.ZOOM_REDIRECT_URL,
      }),
    });

    const tokenData = await tokenRes.json();
    if (!tokenRes.ok) {
      throw new Error(`Token exchange failed: ${JSON.stringify(tokenData)}`);
    }

    zoomTokens = { ...tokenData, obtained_at: Date.now() };
    const hostKey = String(req.query.state || "default");
    zoomTokenStore.set(hostKey, { ...tokenData, obtained_at: Date.now() });
    console.log("✅ Stored Zoom tokens for hostKey:", hostKey);

    return res.send("✅ Zoom connected. You can close this tab.");
  } catch (err) {
    console.error(err);
  return res
  .status(500)
  .type("text/plain")
  .send("Unable to complete the Zoom connection. Please try again.");  
  }
});

app.get("/zoom/status", (req, res) => {
  res.json({
    connected: Boolean(zoomTokens?.access_token),
    hasRefreshToken: Boolean(zoomTokens?.refresh_token),
  });
});

// ✅ Browser test route (GET)
app.get("/zoom/webhook", (req, res) => {
  console.log("✅ GET /zoom/webhook HIT");
  res.status(200).send("ok");
});

app.post(
  [
  "/zoom/webhook",
  "/zoom/s2s-webhook",
  "/zoom/connect-webhook",
  "/zoom/connect-webhook/dev",
],
  express.raw({ type: "application/json" }),
  async (req, res) => {
  try {
   let body = {};
  function parseZoomWebhookBody() {
if (Buffer.isBuffer(req.body)) {
  const raw = req.body.toString("utf8");
  body = raw ? JSON.parse(raw) : {};
} else if (typeof req.body === "object" && req.body !== null) {
  body = req.body;
} else if (typeof req.body === "string") {
  body = req.body ? JSON.parse(req.body) : {};
}

    console.log("📩 ZOOM WEBHOOK HIT:", body?.event || "(no event)");
}
    // Zoom URL validation handshake
    function handleZoomUrlValidation() {
      const plainToken = body?.payload?.plainToken;
     const secret =
  req.path === "/zoom/s2s-webhook"
    ? process.env.ZOOM_S2S_WEBHOOK_SECRET_TOKEN || ""
    : req.path === "/zoom/connect-webhook/dev"
      ? process.env.ZOOM_CONNECT_DEV_WEBHOOK_SECRET_TOKEN || ""
      : req.path === "/zoom/connect-webhook"
        ? process.env.ZOOM_CONNECT_WEBHOOK_SECRET_TOKEN || ""
        : process.env.ZOOM_WEBHOOK_SECRET || "";

      if (!plainToken || !secret) {
       console.log("❌ Missing plainToken or Zoom webhook secret"); 
        return res.status(400).json({ error: "Missing plainToken or secret" });
      }

      const encryptedToken = crypto
        .createHmac("sha256", secret)
        .update(plainToken)
        .digest("hex");

      return res.status(200).json({ plainToken, encryptedToken });
    }
    // Select the correct secret for incoming Zoom webhooks.
    const webhookSecret =
      req.path === "/zoom/s2s-webhook"
        ? process.env.ZOOM_S2S_WEBHOOK_SECRET_TOKEN || ""
        : req.path === "/zoom/connect-webhook/dev"
          ? process.env.ZOOM_CONNECT_DEV_WEBHOOK_SECRET_TOKEN || ""
          : req.path === "/zoom/connect-webhook"
            ? process.env.ZOOM_CONNECT_WEBHOOK_SECRET_TOKEN || ""
            : process.env.ZOOM_WEBHOOK_SECRET || "";

    if (!webhookSecret) {
      console.error("Zoom webhook secret is not configured.");
      return res.status(503).json({
        error: "Webhook authentication unavailable",
      });
    }

        const timestampHeader = String(
      req.headers["x-zm-request-timestamp"] || ""
    ).trim();

    const signatureHeader = String(
      req.headers["x-zm-signature"] || ""
    ).trim();

    const timestampSeconds = Number(timestampHeader);

    const rawBody = Buffer.isBuffer(req.body)
      ? req.body
      : null;

    if (
      !rawBody ||
      !/^\d+$/.test(timestampHeader) ||
      !Number.isSafeInteger(timestampSeconds) ||
      Math.abs(Date.now() / 1000 - timestampSeconds) > 300
    ) {
      console.warn("Zoom webhook body or timestamp invalid.");
      return res.status(401).json({
        error: "Invalid webhook authentication",
      });
    }

        const expectedSignature =
      "v0=" +
      crypto
        .createHmac("sha256", webhookSecret)
        .update(`v0:${timestampHeader}:`)
        .update(rawBody)
        .digest("hex");

    const receivedBuffer = Buffer.from(signatureHeader);
    const expectedBuffer = Buffer.from(expectedSignature);

    if (
      receivedBuffer.length !== expectedBuffer.length ||
      !crypto.timingSafeEqual(receivedBuffer, expectedBuffer)
    ) {
      console.warn("Zoom webhook signature verification failed.");
      return res.status(401).json({
        error: "Invalid webhook signature",
      });
    }

        try {
      parseZoomWebhookBody();
    } catch (err) {
      console.warn("Zoom webhook JSON payload invalid.");
      return res.status(400).json({
        error: "Invalid webhook JSON",
      });
    }

    if (body?.event === "endpoint.url_validation") {
  return handleZoomUrlValidation();
}

    // Normalize Zoom event timestamps to milliseconds.
    const rawZoomEventTs = Number(body?.event_ts);

    const zoomEventTimestamp =
      Number.isSafeInteger(rawZoomEventTs) &&
      rawZoomEventTs > 0
        ? BigInt(
            rawZoomEventTs < 1000000000000
              ? rawZoomEventTs * 1000
              : rawZoomEventTs
          )
        : null;
    
    // Normal events

  if (body?.event === "meeting.ended") {
  const payload = body.payload || {};
  const meeting = payload.object || {};

  const zoomMeetingId = meeting.id ? String(meeting.id) : "";
  const zoomMeetingUuid = meeting.uuid ? String(meeting.uuid) : null;

  const actualSessionStart = meeting.start_time
    ? new Date(meeting.start_time)
    : null;

  const actualSessionEnd = meeting.end_time
    ? new Date(meeting.end_time)
    : null;

  console.log("🛑 ZOOM MEETING ENDED:", {
    meetingId: zoomMeetingId || null,
    meetingUuid: zoomMeetingUuid,
    startTime: meeting.start_time || null,
    endTime: meeting.end_time || null,
  });

  if (!zoomMeetingId) {
    console.warn("⚠️ meeting.ended webhook is missing the meeting ID.");
  } else {
    const courtStudyMeeting =
      await prisma.courtStudyMeeting.findFirst({
        where: {
          zoomMeetingId,
        },
        select: {
          id: true,
          courtStudyRequestId: true,
        },
      });

    if (!courtStudyMeeting) {
      console.log(
        `ℹ️ No CourtStudyMeeting record found for ended Zoom meeting ${zoomMeetingId}.`
      );
    } else {
      await prisma.$transaction(async (tx) => {
        await tx.courtStudyMeeting.update({
          where: {
            id: courtStudyMeeting.id,
          },
          data: {
            zoomMeetingUuid,
            actualSessionStart,
            actualSessionEnd,
          },
        });

        await tx.courtStudyRequest.updateMany({
          where: {
            id: courtStudyMeeting.courtStudyRequestId,
            status: "SESSION_READY",
          },
          data: {
            status: "SESSION_REVIEW_PENDING",
          },
        });
      });

      console.log("✅ COURT STUDY SESSION READY FOR REVIEW:", {
        courtStudyMeetingId: courtStudyMeeting.id,
        courtStudyRequestId: courtStudyMeeting.courtStudyRequestId,
        zoomMeetingId,
        zoomMeetingUuid,
      });
    }
  }
}
    
 if (body?.event === "meeting.registration_created") {
  const payload = body.payload || {};
  const meeting = payload.object || {};
  const registrant = meeting.registrant || {};

  const zoomMeetingId = meeting.id ? String(meeting.id) : "";
  const zoomRegistrantId = registrant.id
    ? String(registrant.id)
    : "";
  const email = String(registrant.email || "")
    .trim()
    .toLowerCase();

  console.log("✅ ZOOM REGISTRATION CREATED:", {
    accountId: payload.account_id || null,
    meetingId: zoomMeetingId || null,
    meetingUuid: meeting.uuid || null,
    registrantId: zoomRegistrantId || null,
    firstName: registrant.first_name || null,
    lastName: registrant.last_name || null,
    email: email || null,
    registrationStatus: registrant.status || null,
    eventTimestamp: body.event_ts || null,
  });

  if (!zoomMeetingId || !zoomRegistrantId || !email) {
    console.warn(
      "⚠️ Registration webhook is missing the meeting ID, registrant ID, or email."
    );
  } else {
    const courtStudyMeeting =
      await prisma.courtStudyMeeting.findFirst({
        where: {
          zoomMeetingId,
        },
        select: {
          id: true,
          title: true,
          courtStudyRequestId: true,
        },
      });

    if (!courtStudyMeeting) {
      console.warn(
        `⚠️ No CourtStudyMeeting record found for Zoom meeting ${zoomMeetingId}.`
      );
    } else {
      const rawTimestamp = Number(body.event_ts);

      const registeredAt = Number.isFinite(rawTimestamp)
        ? new Date(
            rawTimestamp < 1000000000000
              ? rawTimestamp * 1000
              : rawTimestamp
          )
        : new Date();

// TODO: Replace unconditional upsert with timestamp-guarded
// registration processing to prevent older Zoom events
// from reversing newer cancellations or denials.

      const registrationUpdateData = {
  zoomMeetingUuid: meeting.uuid
    ? String(meeting.uuid)
    : null,
  accountId: payload.account_id
    ? String(payload.account_id)
    : null,
  firstName: registrant.first_name || null,
  lastName: registrant.last_name || null,
  email,
  registrationStatus: registrant.status || "approved",
  joinUrl: registrant.join_url
    ? String(registrant.join_url)
    : null,
  lastEventType: body.event,
  registeredAt,
  lastZoomEventTs: zoomEventTimestamp,
  canceledAt: null,
};
      
      const savedRegistrant =
        await prisma.zoomRegistrant.upsert({
          where: {
            zoomMeetingId_zoomRegistrantId: {
              zoomMeetingId,
              zoomRegistrantId,
            },
          },

          update: {},

          create: {
            courtStudyMeetingId: courtStudyMeeting.id,
            zoomMeetingId,
            zoomMeetingUuid: meeting.uuid
              ? String(meeting.uuid)
              : null,
            zoomRegistrantId,
            accountId: payload.account_id
              ? String(payload.account_id)
              : null,
            firstName: registrant.first_name || null,
            lastName: registrant.last_name || null,
            email,
            registrationStatus:
              registrant.status || "approved",
            joinUrl: registrant.join_url
  ? String(registrant.join_url)
  : null,
            lastEventType: body.event,
            registeredAt,
            lastZoomEventTs: zoomEventTimestamp,
          },
        });

       if (zoomEventTimestamp === null) {
  console.warn(
    "Zoom registration-created event has no valid timestamp; " +
    "existing registrant will not be overwritten."
  );
}
      
      if (zoomEventTimestamp !== null) {
  await prisma.zoomRegistrant.updateMany({
    where: {
      id: savedRegistrant.id,
      OR: [
        { lastZoomEventTs: null },
        { lastZoomEventTs: { lt: zoomEventTimestamp } },
      ],
    },
    data: registrationUpdateData,
  });
}
      
      console.log("💾 ZOOM REGISTRANT SAVED:", {
        id: savedRegistrant.id,
        courtStudyMeetingId:
          savedRegistrant.courtStudyMeetingId,
        zoomMeetingId: savedRegistrant.zoomMeetingId,
        zoomRegistrantId:
          savedRegistrant.zoomRegistrantId,
        email: savedRegistrant.email,
      });
    }
  }
}

  if (body?.event === "meeting.registration_cancelled") {
  const meeting = body.payload?.object || {};
  const registrant = meeting.registrant || {};

  const zoomMeetingId = String(meeting.id || "");
  const zoomRegistrantId = String(registrant.id || "");

  if (!zoomMeetingId || !zoomRegistrantId) {
    console.warn(
      "Zoom cancellation missing meeting or registrant ID."
    );
  } else {
    const result = await prisma.zoomRegistrant.updateMany({
      where: {
        zoomMeetingId,
        zoomRegistrantId,
       ...(zoomEventTimestamp !== null
  ? {
      OR: [
        { lastZoomEventTs: null },
        { lastZoomEventTs: { lt: zoomEventTimestamp } },
      ],
    }
  : { id: "__invalid_missing_timestamp__" }),
      },
      data: {
        registrationStatus: "cancelled",
        canceledAt: new Date(),
        joinUrl: null,
        lastEventType: body.event,
        lastZoomEventTs: zoomEventTimestamp,
      },
    });

    console.log(
      "Zoom registration cancellation processed:",
      result.count
    );
  }
}

   if (body?.event === "meeting.registration_denied") {
  const meeting = body.payload?.object || {};
  const registrant = meeting.registrant || {};

  const zoomMeetingId = String(meeting.id || "");
  const zoomRegistrantId = String(registrant.id || "");

  if (!zoomMeetingId || !zoomRegistrantId) {
    console.warn(
      "Zoom denial missing meeting or registrant ID."
    );
  } else {
    const result = await prisma.zoomRegistrant.updateMany({
      
       where: {
         zoomMeetingId,
         zoomRegistrantId,
         ...(zoomEventTimestamp !== null
  ? {
      OR: [
        { lastZoomEventTs: null },
        { lastZoomEventTs: { lt: zoomEventTimestamp } },
      ],
    }
  : { id: "__invalid_missing_timestamp__" }),
},
        
     
      data: {
        registrationStatus: "denied",
        joinUrl: null,
        lastEventType: body.event,
        lastZoomEventTs: zoomEventTimestamp,
      },
    });

    console.log(
      "Zoom registration denial processed:",
      result.count
    );
  }
} 
    
    return res.status(200).send("ok");
  } catch (err) {
    console.log("❌ ZOOM WEBHOOK ERROR:", err);
    return res.status(200).send("ok");
  }
});
app.get("/zoom/token-scope", (req, res) => {
  res.json({
    connected: Boolean(zoomTokens),
    scope: zoomTokens?.scope || null,
  });
});


// ✅ Optional: GET handler so you can test in browser

// ✅ Webhook handler (Zoom will POST here)
app.get("/zoom/disconnect", (req, res) => {
  zoomTokens = null;
  zoomTokenStore.clear();
  return res.json({ ok: true, connected: false });
});



// Create request

// ===============================
// Church + Contact Admin Routes
// Needed by /admin/recordings distribution modal
// ===============================

app.get("/churches", requireAdminToken, async (req, res) => {
  try {
    const churches = await prisma.church.findMany({
      orderBy: {
        name: "asc",
      },
      include: {
        contacts: {
          orderBy: {
            fullName: "asc",
          },
        },
      },
    });

    return res.status(200).json(churches);
  } catch (err) {
    console.error("❌ GET /churches error:", err);
    return res.status(500).json({
      success: false,
      error: "Failed to fetch churches",
    });
  }
});

app.get("/church-contacts", requireAdminToken, async (req, res) => {
  try {
    const contacts = await prisma.churchContact.findMany({
      where: {
        canReceiveRecordings: true,
      },
      orderBy: {
        fullName: "asc",
      },
      include: {
        church: {
          select: {
            id: true,
            name: true,
            denomination: true,
            diocese: true,
            country: true,
          },
        },
      },
    });

    return res.status(200).json(contacts);
  } catch (err) {
    console.error("❌ GET /church-contacts error:", err);
    return res.status(500).json({
      success: false,
      error: "Failed to fetch church contacts",
    });
  }
});

// Admin route: list all church contacts, including archived/inactive contacts
app.get("/church-contacts/all", requireAdminToken, async (req, res) => {
  try {
    const contacts = await prisma.churchContact.findMany({
      orderBy: {
        fullName: "asc",
      },
      include: {
        church: {
          select: {
            id: true,
            name: true,
            denomination: true,
            diocese: true,
            country: true,
          },
        },
      },
    });

    return res.status(200).json(contacts);
  } catch (err) {
    console.error("❌ GET /church-contacts/all error:", err);
    return res.status(500).json({
      success: false,
      error: "Failed to fetch all church contacts",
    });
  }
});

// API compatibility route: list all church contacts, including archived/inactive contacts
app.get("/api/church-contacts/all", requireAdminToken, async (req, res) => {
  try {
    const contacts = await prisma.churchContact.findMany({
      orderBy: {
        fullName: "asc",
      },
      include: {
        church: {
          select: {
            id: true,
            name: true,
            denomination: true,
            diocese: true,
            country: true,
          },
        },
      },
    });

    return res.status(200).json(contacts);
  } catch (err) {
    console.error("❌ GET /api/church-contacts/all error:", err);
    return res.status(500).json({
      success: false,
      error: "Failed to fetch all church contacts",
    });
  }
});

app.get("/churches/:id/contacts", requireAdminToken, async (req, res) => {
  try {
    const { id } = req.params;

    const contacts = await prisma.churchContact.findMany({
      where: {
        churchId: id,
        canReceiveRecordings: true,
      },
      orderBy: {
        fullName: "asc",
      },
      include: {
        church: {
          select: {
            id: true,
            name: true,
            denomination: true,
            diocese: true,
            country: true,
          },
        },
      },
    });

    return res.status(200).json(contacts);
  } catch (err) {
    console.error("❌ GET /churches/:id/contacts error:", err);
    return res.status(500).json({
      success: false,
      error: "Failed to fetch church contacts for this church",
    });
  }
});

// Admin route: create a church
app.post("/churches", requireAdminToken, async (req, res) => {
  try {
    const {
      name,
      denomination,
      diocese,
      country,
      websiteUrl,
      notes,
    } = req.body || {};

    if (!name || !String(name).trim()) {
      return res.status(400).json({
        success: false,
        error: "Church name is required",
      });
    }

    const church = await prisma.church.create({
      data: {
        name: String(name).trim(),
        denomination: denomination ? String(denomination).trim() : null,
        diocese: diocese ? String(diocese).trim() : null,
        country: country ? String(country).trim() : "USA",
        websiteUrl: websiteUrl ? String(websiteUrl).trim() : null,
        notes: notes ? String(notes).trim() : null,
      },
    });

    return res.status(201).json(church);
  } catch (err) {
    console.error("❌ POST /churches error:", err);
    return res.status(500).json({
      success: false,
      error: String(err),
    });
  }
});

// Admin route: update a church
app.put("/churches/:id", requireAdminToken, async (req, res) => {
  try {
    const { id } = req.params;
    const {
      name,
      denomination,
      diocese,
      country,
      websiteUrl,
      notes,
    } = req.body || {};

    const existingChurch = await prisma.church.findUnique({
      where: { id: String(id) },
    });

    if (!existingChurch) {
      return res.status(404).json({
        success: false,
        error: "Church not found",
      });
    }

    if (name !== undefined && !String(name).trim()) {
      return res.status(400).json({
        success: false,
        error: "Church name is required",
      });
    }

    const updateData = {};

    if (name !== undefined) updateData.name = String(name).trim();
    if (denomination !== undefined) updateData.denomination = denomination ? String(denomination).trim() : null;
    if (diocese !== undefined) updateData.diocese = diocese ? String(diocese).trim() : null;
    if (country !== undefined) updateData.country = country ? String(country).trim() : "USA";
    if (websiteUrl !== undefined) updateData.websiteUrl = websiteUrl ? String(websiteUrl).trim() : null;
    if (notes !== undefined) updateData.notes = notes ? String(notes).trim() : null;

    const updatedChurch = await prisma.church.update({
      where: { id: String(id) },
      data: updateData,
    });

    return res.status(200).json(updatedChurch);
  } catch (err) {
    console.error("❌ PUT /churches/:id error:", err);
    return res.status(500).json({
      success: false,
      error: String(err),
    });
  }
});

// Admin route: create a church contact
app.post("/church-contacts", requireAdminToken, async (req, res) => {
  try {
    const {
      churchId,
      fullName,
      email,
      phone,
      roleTitle,
      isPrimary,
      canReceiveRecordings,
    } = req.body || {};

    if (!churchId || !String(churchId).trim()) {
      return res.status(400).json({
        success: false,
        error: "Church ID is required",
      });
    }

    if (!fullName || !String(fullName).trim()) {
      return res.status(400).json({
        success: false,
        error: "Full name is required",
      });
    }

    const church = await prisma.church.findUnique({
      where: { id: String(churchId).trim() },
    });

    if (!church) {
      return res.status(404).json({
        success: false,
        error: "Church not found",
      });
    }

    const contact = await prisma.churchContact.create({
      data: {
        churchId: String(churchId).trim(),
        fullName: String(fullName).trim(),
        email: email ? String(email).trim() : null,
        phone: phone ? String(phone).trim() : null,
        roleTitle: roleTitle ? String(roleTitle).trim() : null,
        isPrimary: Boolean(isPrimary),
        canReceiveRecordings: canReceiveRecordings !== false,
      },
      include: {
        church: true,
      },
    });

    return res.status(201).json(contact);
  } catch (err) {
    console.error("❌ POST /church-contacts error:", err);
    return res.status(500).json({
      success: false,
      error: String(err),
    });
  }
});

// Admin route: update a church contact
app.put("/church-contacts/:id", requireAdminToken, async (req, res) => {
  try {
    const { id } = req.params;
    const {
      churchId,
      fullName,
      email,
      phone,
      roleTitle,
      isPrimary,
      canReceiveRecordings,
    } = req.body || {};

    const existingContact = await prisma.churchContact.findUnique({
      where: { id: String(id) },
    });

    if (!existingContact) {
      return res.status(404).json({
        success: false,
        error: "Contact not found",
      });
    }

    if (fullName !== undefined && !String(fullName).trim()) {
      return res.status(400).json({
        success: false,
        error: "Full name is required",
      });
    }

    if (churchId !== undefined) {
      if (!String(churchId).trim()) {
        return res.status(400).json({
          success: false,
          error: "Church ID is required",
        });
      }

      const church = await prisma.church.findUnique({
        where: { id: String(churchId).trim() },
      });

      if (!church) {
        return res.status(404).json({
          success: false,
          error: "Church not found",
        });
      }
    }

    const updateData = {};

    if (churchId !== undefined) updateData.churchId = String(churchId).trim();
    if (fullName !== undefined) updateData.fullName = String(fullName).trim();
    if (email !== undefined) updateData.email = email ? String(email).trim() : null;
    if (phone !== undefined) updateData.phone = phone ? String(phone).trim() : null;
    if (roleTitle !== undefined) updateData.roleTitle = roleTitle ? String(roleTitle).trim() : null;
    if (isPrimary !== undefined) updateData.isPrimary = Boolean(isPrimary);
    if (canReceiveRecordings !== undefined) updateData.canReceiveRecordings = canReceiveRecordings !== false;

    const updatedContact = await prisma.churchContact.update({
      where: { id: String(id) },
      data: updateData,
      include: {
        church: true,
      },
    });

    return res.status(200).json(updatedContact);
  } catch (err) {
    console.error("❌ PUT /church-contacts/:id error:", err);
    return res.status(500).json({
      success: false,
      error: String(err),
    });
  }
});

   // Admin route: archive a church contact without deleting it
app.post("/church-contacts/:id/archive", requireAdminToken, async (req, res) => {
  try {
    const { id } = req.params;

    const contact = await prisma.churchContact.update({
      where: { id: String(id) },
      data: {
        canReceiveRecordings: false,
      },
      include: {
        church: true,
      },
    });

    return res.status(200).json({
      success: true,
      contact,
    });
  } catch (err) {
    console.error("❌ POST /church-contacts/:id/archive error:", err);
    return res.status(500).json({
      success: false,
      error: String(err),
    });
  }
});

// API compatibility route: archive a church contact without deleting it
app.post("/api/church-contacts/:id/archive", requireAdminToken, async (req, res) => {
  try {
    const { id } = req.params;

    const contact = await prisma.churchContact.update({
      where: { id: String(id) },
      data: {
        canReceiveRecordings: false,
      },
      include: {
        church: true,
      },
    });

    return res.status(200).json({
      success: true,
      contact,
    });
  } catch (err) {
    console.error("❌ POST /api/church-contacts/:id/archive error:", err);
    return res.status(500).json({
      success: false,
      error: String(err),
    });
  }
});

// Admin route: restore an archived church contact
app.post("/church-contacts/:id/restore", requireAdminToken, async (req, res) => {
  try {
    const { id } = req.params;

    const contact = await prisma.churchContact.update({
      where: { id: String(id) },
      data: {
        canReceiveRecordings: true,
      },
      include: {
        church: true,
      },
    });

    return res.status(200).json({
      success: true,
      contact,
    });
  } catch (err) {
    console.error("❌ POST /church-contacts/:id/restore error:", err);
    return res.status(500).json({
      success: false,
      error: String(err),
    });
  }
});

// API compatibility route: restore an archived church contact
app.post("/api/church-contacts/:id/restore", requireAdminToken, async (req, res) => {
  try {
    const { id } = req.params;

    const contact = await prisma.churchContact.update({
      where: { id: String(id) },
      data: {
        canReceiveRecordings: true,
      },
      include: {
        church: true,
      },
    });

    return res.status(200).json({
      success: true,
      contact,
    });
  } catch (err) {
    console.error("❌ POST /api/church-contacts/:id/restore error:", err);
    return res.status(500).json({
      success: false,
      error: String(err),
    });
  }
});

// ============================================================
// Pastor / Church Contact Zoom connection invitation
// This does not alter the existing interview-scheduling routes.
// ============================================================

app.post(
  "/api/church-contacts/:id/zoom-invitation",
  requireAdminToken,
  async (req, res) => {
    try {
      const churchContactId = String(req.params.id || "").trim();

      if (!churchContactId) {
        return res.status(400).json({
          success: false,
          error: "A church contact ID is required",
        });
      }

      const churchContact = await prisma.churchContact.findUnique({
        where: {
          id: churchContactId,
        },
        include: {
          church: true,
        },
      });

      if (!churchContact) {
        return res.status(404).json({
          success: false,
          error: "Church contact not found",
        });
      }

      /*
       * Remove unused invitations previously created for this contact.
       * A new invitation will replace them.
       */
      await prisma.zoomOAuthInvitation.deleteMany({
        where: {
          churchContactId,
          usedAt: null,
        },
      });

      const invitationToken = crypto.randomBytes(32).toString("hex");
      const tokenHash = hashZoomOAuthToken(invitationToken);

      // Invitation remains valid for seven days.
      const expiresAt = new Date(
        Date.now() + 7 * 24 * 60 * 60 * 1000
      );

      await prisma.zoomOAuthInvitation.create({
        data: {
          churchContactId,
          tokenHash,
          expiresAt,
        },
      });

      const publicBaseUrl = String(
        process.env.PUBLIC_BASE_URL || ""
      ).replace(/\/+$/, "");

      if (!publicBaseUrl) {
        throw new Error("PUBLIC_BASE_URL is not configured");
      }

      const connectionUrl =
        `${publicBaseUrl}/zoom/church-contact/connect` +
        `?token=${encodeURIComponent(invitationToken)}`;

      return res.status(201).json({
        success: true,
        message: "Zoom connection invitation created",
        churchContact: {
          id: churchContact.id,
          fullName: churchContact.fullName,
          email: churchContact.email,
          churchName: churchContact.church?.name || null,
        },
        connectionUrl,
        expiresAt,
      });
    } catch (err) {
      console.error(
        "❌ POST /api/church-contacts/:id/zoom-invitation error:",
        err
      );

      return res.status(500).json({
        success: false,
        error: String(err?.message || err),
      });
    }
  }
);

// =====================================================
// Guest Distribution Campaigns
// Court assigns a finalized recording to the guest leader
// =====================================================
app.post(
  "/api/guest-distribution-campaigns",
  requireAdminToken,
  async (req, res) => {
    try {
      const {
        recordingId,
        guestName,
        guestEmail,
        organizationName,
        expiresInDays = 30,
      } = req.body || {};

      if (!recordingId || !guestName || !guestEmail) {
        return res.status(400).json({
          success: false,
          error:
            "recordingId, guestName, and guestEmail are required",
        });
      }

      const recording = await prisma.recording.findUnique({
        where: {
          id: String(recordingId),
        },
      });

      if (!recording) {
        return res.status(404).json({
          success: false,
          error: "Recording not found",
        });
      }

      if (recording.status !== "READY") {
        return res.status(400).json({
          success: false,
          error:
            "The recording must have READY status before it can be assigned to a guest",
        });
      }

      if (!recording.recordingUrl) {
        return res.status(400).json({
          success: false,
          error:
            "The recording does not yet have a playback URL",
        });
      }

      const requestedDays = Number(expiresInDays);
      const validDays =
        Number.isFinite(requestedDays) && requestedDays > 0
          ? Math.min(Math.floor(requestedDays), 365)
          : 30;

      const expiresAt = new Date(
        Date.now() + validDays * 24 * 60 * 60 * 1000
      );

      const distributionToken = crypto
        .randomBytes(32)
        .toString("hex");

      const campaign =
        await prisma.guestDistributionCampaign.create({
          data: {
            recordingId: String(recordingId),
            guestName: String(guestName).trim(),
            guestEmail: String(guestEmail).trim().toLowerCase(),
            organizationName: organizationName
              ? String(organizationName).trim()
              : null,
            distributionToken,
            status: "DRAFT",
            expiresAt,
          },
          include: {
            recording: true,
          },
        });

      return res.status(201).json({
        success: true,
        campaign,
      });
    } catch (err) {
      console.error(
        "❌ POST /api/guest-distribution-campaigns error:",
        err
      );

      return res.status(500).json({
        success: false,
        error: String(err),
      });
    }
  }
);

// List guest distribution campaigns
app.get(
  "/api/guest-distribution-campaigns",
  requireAdminToken,
  async (req, res) => {
    try {
      const recordingId = req.query.recordingId
        ? String(req.query.recordingId)
        : null;

      const campaigns = await prisma.guestDistributionCampaign.findMany({
        where: recordingId ? { recordingId } : undefined,
        include: {
          recording: true,
        },
        orderBy: {
          createdAt: "desc",
        },
      });

      return res.json({
        success: true,
        count: campaigns.length,
        campaigns,
      });
    } catch (err) {
      console.error(
        "❌ GET /api/guest-distribution-campaigns error:",
        err
      );

      return res.status(500).json({
        success: false,
        error: String(err?.message || err),
      });
    }
  }
);

// =====================================================
// Send finalized recording invitation to the guest leader
// =====================================================
app.post(
  "/api/guest-distribution-campaigns/:id/send-to-guest",
  requireAdminToken,
  async (req, res) => {
    try {
      const campaignId = String(req.params.id);

      const campaign =
        await prisma.guestDistributionCampaign.findUnique({
          where: {
            id: campaignId,
          },
          include: {
            recording: true,
          },
        });

      if (!campaign) {
        return res.status(404).json({
          success: false,
          error: "Guest distribution campaign not found",
        });
      }

      if (campaign.status === "CLOSED") {
        return res.status(400).json({
          success: false,
          error: "This guest distribution campaign is closed",
        });
      }

      if (
        campaign.expiresAt &&
        campaign.expiresAt.getTime() <= Date.now()
      ) {
        return res.status(400).json({
          success: false,
          error: "This guest distribution campaign has expired",
        });
      }

      if (!campaign.recording) {
        return res.status(404).json({
          success: false,
          error: "The recording connected to this campaign was not found",
        });
      }

      if (campaign.recording.status !== "READY") {
        return res.status(400).json({
          success: false,
          error:
            "The recording must have READY status before it can be sent",
        });
      }

      if (!campaign.recording.recordingUrl) {
        return res.status(400).json({
          success: false,
          error: "The recording does not have a playback URL",
        });
      }

      const backendBaseUrl = String(
  process.env.PUBLIC_BASE_URL || ""
).replace(/\/+$/, "");

if (!backendBaseUrl) {
  throw new Error("PUBLIC_BASE_URL is not configured");
}
      const pastorInvitationUrl =
        `${backendBaseUrl}/guest-distribution/` +
        encodeURIComponent(campaign.distributionToken);

      const recordingTitle =
        campaign.recording.title ||
        "Court of Compassion Interview Recording";

      const organizationLine = campaign.organizationName
        ? `\nOrganization: ${campaign.organizationName}`
        : "";

      const subject =
        `Court of Compassion — Finalized Interview Recording: ` +
        recordingTitle;

      const plainTextBody = `Dear ${campaign.guestName},

The Court of Compassion has finalized your interview recording.

Recording:
${recordingTitle}

Watch the recording:
${campaign.recording.recordingUrl}
${organizationLine}

You may invite pastors, priests, or other church leaders within your diocese or church group to view the recording and request a Court Study session based on the interview.

Pastor invitation and Court Study request link:
${pastorInvitationUrl}

Please forward this invitation link to the appropriate pastor, priest, or church leader. The church leader should complete and submit the Court Study request directly.

The invitation link is unique to this recording and guest distribution campaign.

Respectfully,

Court of Compassion`;

      const htmlBody = `
        <p>Dear ${campaign.guestName},</p>

        <p>
          The Court of Compassion has finalized your interview recording.
        </p>

        <p>
          <strong>Recording:</strong><br>
          ${recordingTitle}
        </p>

        <p>
          <a href="${campaign.recording.recordingUrl}">
            Watch the finalized interview recording
          </a>
        </p>

          ${
  campaign.recording.podcastUrl
    ? `
      <p>
       <a
  href="${campaign.recording.podcastUrl}"
  target="_blank"
  rel="noopener noreferrer"
> 
          Listen to the podcast
        </a>
      </p>
    `
    : ""
}

        ${
          campaign.organizationName
            ? `<p><strong>Organization:</strong> ${campaign.organizationName}</p>`
            : ""
        }

        <p>
          You may invite pastors, priests, or other church leaders within
          your diocese or church group to view the recording and request a
          Court Study session based on the interview.
        </p>

        <p>
          <a href="${pastorInvitationUrl}">
            Open the pastor invitation and Court Study request page
          </a>
        </p>

        <p>
          You may forward that invitation link to the appropriate church
          leaders. The Court does not require your private pastor email list.
        </p>

        <p>
          The invitation link is unique to this recording and guest
          distribution campaign.
        </p>

        <p>
          Respectfully,<br>
          <strong>Court of Compassion</strong>
        </p>
      `;

      await sendEmail(
        campaign.guestEmail,
        subject,
        plainTextBody,
        htmlBody
      );

      const updatedCampaign =
        await prisma.guestDistributionCampaign.update({
          where: {
            id: campaignId,
          },
          data: {
            status: "SENT_TO_GUEST",
            sentAt: new Date(),
          },
          include: {
            recording: true,
          },
        });

      return res.status(200).json({
        success: true,
        message: "Guest recording invitation sent successfully",
        campaign: updatedCampaign,
      });
    } catch (err) {
      console.error(
        "❌ POST /api/guest-distribution-campaigns/:id/send-to-guest error:",
        err
      );

      return res.status(500).json({
        success: false,
        error: String(err),
      });
    }
  }
);

// ============================================================
// Bishop-facing pastor invitation page
// ============================================================
app.get("/guest-distribution/:token/invite", async (req, res) => {
  try {
    const distributionToken = String(req.params.token || "").trim();

    if (!distributionToken) {
      return res.status(400).send("Missing distribution token");
    }

    const campaign = await prisma.guestDistributionCampaign.findUnique({
      where: { distributionToken },
      include: {
        recording: true,
      },
    });

    if (!campaign) {
      return res
        .status(404)
        .send("This Court of Compassion invitation could not be found.");
    }

    if (campaign.status === "CLOSED") {
      return res
        .status(410)
        .send("This Court of Compassion invitation is closed.");
    }

    if (campaign.expiresAt && campaign.expiresAt.getTime() <= Date.now()) {
      return res
        .status(410)
        .send("This Court of Compassion invitation has expired.");
    }

    const escapeHtml = (value) =>
      String(value ?? "")
        .replaceAll("&", "&amp;")
        .replaceAll("<", "&lt;")
        .replaceAll(">", "&gt;")
        .replaceAll('"', "&quot;")
        .replaceAll("'", "&#039;");

    const guestName = escapeHtml(campaign.guestName);
    const organizationName = escapeHtml(campaign.organizationName || "");
    const recordingTitle = escapeHtml(
      campaign.recording?.title || "Court of Compassion Interview"
    );

    const formAction = `/guest-distribution/${encodeURIComponent(
      distributionToken
    )}/invite`;

    return res.status(200).send(`
<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>Invite Pastors and Church Leaders</title>
  <style>
    * { box-sizing: border-box; }

    body {
      margin: 0;
      padding: 32px 16px;
      background: #061b33;
      color: #ffffff;
      font-family: Arial, Helvetica, sans-serif;
    }

    main {
      width: 100%;
      max-width: 780px;
      margin: 0 auto;
    }

    .card {
      background: #15345a;
      border: 1px solid #d9b84f;
      border-radius: 14px;
      padding: 28px;
    }

    h1, h2 {
      color: #e5c35b;
      margin-top: 0;
    }

    p {
      line-height: 1.55;
    }

    label {
      display: block;
      margin: 18px 0 8px;
      font-weight: 700;
    }

    textarea {
      width: 100%;
      min-height: 150px;
      padding: 12px;
      border: 1px solid #c9d2df;
      border-radius: 7px;
      font: inherit;
      resize: vertical;
    }

    .note {
      font-size: 14px;
      color: #e4e9ef;
    }

    .actions {
      display: flex;
      flex-wrap: wrap;
      gap: 12px;
      margin-top: 22px;
    }

    button, .button-link {
      display: inline-block;
      border: 0;
      border-radius: 7px;
      padding: 12px 18px;
      background: #e5c35b;
      color: #071a31;
      font-weight: 700;
      text-decoration: none;
      cursor: pointer;
    }

    .secondary {
      background: transparent;
      border: 1px solid #e5c35b;
      color: #ffffff;
    }
  </style>
</head>
<body>
  <main>
    <section class="card">
      <h1>Invite Pastors and Church Leaders</h1>

      <p>
        <strong>${guestName}</strong>
        ${
          organizationName
            ? ` of <strong>${organizationName}</strong>`
            : ""
        }
        may invite pastors, priests, or other church leaders to review:
      </p>

      <h2>${recordingTitle}</h2>

      <p>
        Each recipient will receive a separate Court of Compassion email.
        Recipient addresses will not be disclosed to one another.
      </p>

      <form method="post" action="${formAction}">
        <label for="pastorEmails">
          Pastor or church-leader email addresses
        </label>

        <textarea
          id="pastorEmails"
          name="pastorEmails"
          required
          placeholder="pastor1@example.org&#10;pastor2@example.org"
        ></textarea>

        <p class="note">
          Enter one email address per line. Commas and semicolons are also accepted.
        </p>

        <label for="pastorNames">
          Names, in the same order — optional
        </label>

        <textarea
          id="pastorNames"
          name="pastorNames"
          placeholder="Rev. Jane Smith&#10;Father John Doe"
        ></textarea>

        <p class="note">
          When names are supplied, place one name per line in the same order as the email addresses.
        </p>

        <div class="actions">
          <a
            class="button-link secondary"
            href="/guest-distribution/${encodeURIComponent(distributionToken)}"
          >
            Review Interview Media Page
          </a>

          <button type="submit">
            Send Invitations
          </button>
        </div>
      </form>
    </section>
  </main>
</body>
</html>
    `);
  } catch (err) {
    console.error("❌ GET pastor invitation page error:", err);

    return res
      .status(500)
      .send("The pastor invitation page could not be loaded.");
  }
});


// ============================================================
// Send separate invitations to pastors and church leaders
// ============================================================
app.post(
  "/guest-distribution/:token/invite",
  express.urlencoded({ extended: false }),
  async (req, res) => {
    try {
      const distributionToken = String(req.params.token || "").trim();

      const campaign = await prisma.guestDistributionCampaign.findUnique({
        where: { distributionToken },
        include: {
          recording: true,
        },
      });

      if (!campaign) {
        return res
          .status(404)
          .send("This Court of Compassion invitation could not be found.");
      }

      if (campaign.status === "CLOSED") {
        return res
          .status(410)
          .send("This Court of Compassion invitation is closed.");
      }

      if (campaign.expiresAt && campaign.expiresAt.getTime() <= Date.now()) {
        return res
          .status(410)
          .send("This Court of Compassion invitation has expired.");
      }

      const rawEmails = String(req.body.pastorEmails || "");
      const rawNames = String(req.body.pastorNames || "");

      const pastorEmails = [
        ...new Set(
          rawEmails
            .split(/[\n,;]+/)
            .map((email) => email.trim().toLowerCase())
            .filter(Boolean)
        ),
      ];

      const pastorNames = rawNames
        .split(/\r?\n/)
        .map((name) => name.trim());

      const emailPattern = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

      const invalidEmails = pastorEmails.filter(
        (email) => !emailPattern.test(email)
      );

      if (pastorEmails.length === 0) {
        return res
          .status(400)
          .send("Please provide at least one pastor email address.");
      }

      if (invalidEmails.length > 0) {
        return res.status(400).send(
          `Please correct these invalid email addresses: ${invalidEmails.join(
            ", "
          )}`
        );
      }

      if (pastorEmails.length > 100) {
        return res
          .status(400)
          .send("A maximum of 100 recipients may be invited at one time.");
      }

      const baseUrl = String(
  process.env.PUBLIC_BASE_URL || ""
).replace(/\/+$/, "");

if (!baseUrl) {
  throw new Error("PUBLIC_BASE_URL is not configured");
}
      const mediaPageUrl =
        `${baseUrl}/guest-distribution/` +
        encodeURIComponent(distributionToken);

      const recordingTitle =
        campaign.recording?.title || "Court of Compassion Interview";

      const organizationText = campaign.organizationName
        ? ` of ${campaign.organizationName}`
        : "";

      const results = [];

      for (let index = 0; index < pastorEmails.length; index += 1) {
        const pastorEmail = pastorEmails[index];
        const pastorName = pastorNames[index] || null;

        const invitation = await prisma.pastorInvitation.create({
          data: {
            campaignId: campaign.id,
            pastorName,
            pastorEmail,
            status: "PENDING",
          },
        });

        const greeting = pastorName
          ? `Dear ${pastorName},`
          : "Dear Pastor or Church Leader,";

        const htmlGreeting = pastorName
  ? `Dear ${escapeHtml(pastorName)},`
  : "Dear Pastor or Church Leader,";
        
        const subject =
          `Court of Compassion Invitation — ${recordingTitle}`;

        const plainTextBody = `${greeting}

${campaign.guestName}${organizationText} has invited you to review a finalized Court of Compassion interview.

Interview:
${recordingTitle}

Open the Interview Media Page:
${mediaPageUrl}

The page includes:
- The finalized interview recording
- The accompanying podcast
- The Court Study request form

After reviewing the interview, you may request a Court Study session for your congregation or church group.

Respectfully,
Court of Compassion`;

        const htmlBody = `
          <p>${htmlGreeting}</p>

          <p>
            <strong>${campaign.guestName}</strong>${organizationText}
            has invited you to review a finalized Court of Compassion interview.
          </p>

          <p>
            <strong>Interview:</strong><br>
            ${recordingTitle}
          </p>

          <p>
            <a href="${mediaPageUrl}">
              Open the Interview Media Page
            </a>
          </p>

          <p>The page includes:</p>

          <ul>
            <li>The finalized interview recording</li>
            <li>The accompanying podcast</li>
            <li>The Court Study request form</li>
          </ul>

          <p>
            After reviewing the interview, you may request a Court Study
            session for your congregation or church group.
          </p>

          <p>
            Respectfully,<br>
            <strong>Court of Compassion</strong>
          </p>
        `;

        try {
          await sendEmail(
            pastorEmail,
            subject,
            plainTextBody,
            htmlBody
          );

          const sentInvitation =
            await prisma.pastorInvitation.update({
              where: { id: invitation.id },
              data: {
                status: "SENT",
                sentAt: new Date(),
                errorMessage: null,
              },
            });

          results.push(sentInvitation);
        } catch (emailErr) {
          console.error(
            `❌ Pastor invitation email failed for ${pastorEmail}:`,
            emailErr
          );

          const failedInvitation =
            await prisma.pastorInvitation.update({
              where: { id: invitation.id },
              data: {
                status: "FAILED",
                errorMessage: String(emailErr),
              },
            });

          results.push(failedInvitation);
        }
      }

      const sentCount = results.filter(
        (item) => item.status === "SENT"
      ).length;

      const failedCount = results.filter(
        (item) => item.status === "FAILED"
      ).length;

      return res.status(200).send(`
<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>Invitations Processed</title>
  <style>
    body {
      margin: 0;
      padding: 32px 16px;
      background: #061b33;
      color: #ffffff;
      font-family: Arial, Helvetica, sans-serif;
    }

    .card {
      width: 100%;
      max-width: 680px;
      margin: 0 auto;
      padding: 28px;
      background: #15345a;
      border: 1px solid #d9b84f;
      border-radius: 14px;
    }

    h1 { color: #e5c35b; }

    a {
      display: inline-block;
      margin-top: 18px;
      padding: 12px 18px;
      border-radius: 7px;
      background: #e5c35b;
      color: #071a31;
      font-weight: 700;
      text-decoration: none;
    }
  </style>
</head>
<body>
  <section class="card">
    <h1>Pastor Invitations Processed</h1>

    <p><strong>Successfully sent:</strong> ${sentCount}</p>
    <p><strong>Failed:</strong> ${failedCount}</p>

    <a href="/guest-distribution/${encodeURIComponent(
      distributionToken
    )}/invite">
      Invite Additional Pastors
    </a>
  </section>
</body>
</html>
      `);
    } catch (err) {
      console.error("❌ POST pastor invitations error:", err);

      return res
        .status(500)
        .send("The pastor invitations could not be processed.");
    }
  }
);

// =====================================================
// Public guest distribution page
// Guest leader forwards this page to pastors or priests
// =====================================================
app.get("/guest-distribution/:token", async (req, res) => {
  try {
    const distributionToken = String(req.params.token || "").trim();

    if (!distributionToken) {
      return res.status(400).send("Missing distribution token");
    }

    const campaign =
      await prisma.guestDistributionCampaign.findUnique({
        where: {
          distributionToken,
        },
        include: {
          recording: true,
        },
      });

    if (!campaign) {
      return res.status(404).send(
        "This Court of Compassion invitation could not be found."
      );
    }

    if (campaign.status === "CLOSED") {
      return res.status(410).send(
        "This Court of Compassion invitation is closed."
      );
    }

    if (
      campaign.expiresAt &&
      campaign.expiresAt.getTime() <= Date.now()
    ) {
      return res.status(410).send(
        "This Court of Compassion invitation has expired."
      );
    }

    if (!campaign.recording) {
      return res.status(404).send(
        "The interview recording connected to this invitation could not be found."
      );
    }

    if (!campaign.recording.recordingUrl) {
      return res.status(404).send(
        "The interview recording is not yet available."
      );
    }

    if (campaign.status === "SENT_TO_GUEST") {
      await prisma.guestDistributionCampaign.update({
        where: {
          id: campaign.id,
        },
        data: {
          status: "ACTIVE",
        },
      });
    }

    const escapeHtml = (value) =>
      String(value ?? "")
        .replaceAll("&", "&amp;")
        .replaceAll("<", "&lt;")
        .replaceAll(">", "&gt;")
        .replaceAll('"', "&quot;")
        .replaceAll("'", "&#039;");

    const safeWebUrl = (value) => {
      try {
        const parsedUrl = new URL(String(value));

        if (
          parsedUrl.protocol !== "https:" &&
          parsedUrl.protocol !== "http:"
        ) {
          return "#";
        }

        return escapeHtml(parsedUrl.toString());
      } catch {
        return "#";
      }
    };

    const recordingTitle = escapeHtml(
      campaign.recording.title ||
        "Court of Compassion Interview Recording"
    );

    const guestName = escapeHtml(campaign.guestName);

    const organizationName = campaign.organizationName
      ? escapeHtml(campaign.organizationName)
      : "";

    const speakerName = campaign.recording.speakerName
      ? escapeHtml(campaign.recording.speakerName)
      : guestName;

    const recordingUrl = safeWebUrl(
      campaign.recording.recordingUrl
    );

    const podcastUrl = safeWebUrl(
      campaign.recording.podcastUrl
    ); 
    
    const recordingPasscode =
      campaign.recording.recordingPasscode
        ? escapeHtml(campaign.recording.recordingPasscode)
        : "";

    const formAction =
      `/guest-distribution/` +
      encodeURIComponent(distributionToken) +
      `/court-study-requests`;

    return res.status(200).type("html").send(`
<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta
    name="viewport"
    content="width=device-width, initial-scale=1"
  >
  <title>${recordingTitle} — Court of Compassion</title>

  <style>
    body {
      margin: 0;
      background: #071b33;
      color: #f7f2e8;
      font-family: Arial, Helvetica, sans-serif;
      line-height: 1.6;
    }

    main {
      width: min(900px, calc(100% - 32px));
      margin: 32px auto;
    }

    .card {
      background: #102b4c;
      border: 1px solid #c8a85a;
      border-radius: 14px;
      padding: 24px;
      margin-bottom: 24px;
    }

    h1, h2 {
      color: #e4c778;
      margin-top: 0;
    }

    a.button,
    button {
      display: inline-block;
      background: #d6b65f;
      color: #071b33;
      border: 0;
      border-radius: 8px;
      padding: 12px 18px;
      font-weight: bold;
      text-decoration: none;
      cursor: pointer;
    }

    label {
      display: block;
      margin-top: 14px;
      font-weight: bold;
    }

    input,
    select,
    textarea {
      box-sizing: border-box;
      width: 100%;
      margin-top: 5px;
      padding: 11px;
      border: 1px solid #b7c3d0;
      border-radius: 7px;
      font: inherit;
    }

    textarea {
      min-height: 110px;
      resize: vertical;
    }

    .note {
      color: #d9e2eb;
      font-size: 0.95rem;
    }
  </style>
</head>

<body>
  <main>
    <section class="card">
      <h1>Court of Compassion Interview</h1>

      <p>
        You have been invited by
        <strong>${guestName}</strong>
        ${
          organizationName
            ? `of <strong>${organizationName}</strong>`
            : ""
        }
        to view this finalized interview recording.
      </p>

      <h2>${recordingTitle}</h2>

      <p>
        <strong>Guest:</strong> ${speakerName}
      </p>

      <p>
        <a
          class="button"
          href="${recordingUrl}"
          target="_blank"
          rel="noopener noreferrer"
        >
          Watch the Interview Recording
        </a>
      </p>

    ${
  podcastUrl
    ? `
      <p>
        <a
          class="button"
          href="${podcastUrl}"
          target="_blank"
          rel="noopener noreferrer"
        >
          Listen to the Podcast
        </a>
      </p>
    `
    : ""
}

      ${
        recordingPasscode
          ? `
            <p>
              <strong>Recording passcode:</strong>
              ${recordingPasscode}
            </p>
          `
          : ""
      }
    </section>

    <section class="card">
     <h2>Request a Court Study Session</h2>

<button
  type="button"
  id="courtStudyToggle"
  aria-expanded="false"
  aria-controls="courtStudyFormContainer"
>
  Request a Court Study Session
</button>

<div id="courtStudyFormContainer" style="display: none;"> 

      <p>
        A pastor, priest, or church leader may request a
        Court Study session centered on this recorded interview.
      </p>

      <p>
        The session may be hosted by the Court, hosted by the
        church leader, conducted in person, or arranged as a
        hybrid meeting.
      </p>

      <p>
  <strong>
    This form should be completed by the pastor, priest, or church leader requesting the Court Study session.
  </strong>
</p>

      <form method="post" action="${formAction}">
        <label for="pastorName">Pastor or church leader name</label>
        <input
          id="pastorName"
          name="pastorName"
          type="text"
          required
        >

        <label for="pastorEmail">Email address</label>
        <input
          id="pastorEmail"
          name="pastorEmail"
          type="email"
          required
        >

        <label for="roleTitle">Role or title</label>
        <input
          id="roleTitle"
          name="roleTitle"
          type="text"
          placeholder="Pastor, priest, bishop, ministry leader"
        >

        <label for="churchName">Church name</label>
        <input
          id="churchName"
          name="churchName"
          type="text"
          required
        >

        <label for="dioceseOrGroup">Diocese or church group</label>
        <input
          id="dioceseOrGroup"
          name="dioceseOrGroup"
          type="text"
        >

        <label for="phone">Telephone number</label>
        <input
          id="phone"
          name="phone"
          type="tel"
        >

        <label for="preferredStart">
          Preferred date and time
        </label>
        <input
          id="preferredStart"
          name="preferredStart"
          type="datetime-local"
        >

        <label for="timezone">Time zone</label>
        <input
          id="timezone"
          name="timezone"
          type="text"
          placeholder="America/Los_Angeles"
        >

        <label for="meetingFormat">Preferred meeting format</label>
        <select id="meetingFormat" name="meetingFormat">
          <option value="">Select one</option>
          <option value="COURT_HOSTED">
            Court-hosted online session
          </option>
          <option value="PASTOR_HOSTED">
            Pastor-hosted online session
          </option>
          <option value="IN_PERSON">
            In-person church session
          </option>
          <option value="HYBRID">
            Hybrid session
          </option>
        </select>

        <label for="estimatedAttendance">
          Estimated attendance
        </label>
        <input
          id="estimatedAttendance"
          name="estimatedAttendance"
          type="number"
          min="1"
        >

        <label for="notes">
          Additional information or requested discussion focus
        </label>
        <textarea id="notes" name="notes"></textarea>

        <p class="note">
          Submitting this form is a request. The Court of Compassion
          will review the request before confirming or scheduling a
          Court Study session.
        </p>

        <button type="submit">
          Submit Court Study Request
        </button>
      </form>
     </div>
    </section>
 <p style="margin-top: 24px;">
  <a
    href="/guest-distribution/${encodeURIComponent(distributionToken)}/invite"
    style="
      display: inline-block;
      padding: 12px 18px;
      border: 1px solid #e5c35b;
      border-radius: 7px;
      color: #ffffff;
      text-decoration: none;
      font-weight: 700;
    "
  >
    Invite Additional Pastors or Church Leaders
  </a>
</p>
  
  </main>

<script>
  const courtStudyToggle = document.getElementById("courtStudyToggle");
  const courtStudyFormContainer = document.getElementById(
    "courtStudyFormContainer"
  );

  if (courtStudyToggle && courtStudyFormContainer) {
    courtStudyToggle.addEventListener("click", () => {
      const isOpen =
        courtStudyFormContainer.style.display !== "none";

      courtStudyFormContainer.style.display = isOpen
        ? "none"
        : "block";

      courtStudyToggle.setAttribute(
        "aria-expanded",
        String(!isOpen)
      );

      courtStudyToggle.textContent = isOpen
        ? "Request a Court Study Session"
        : "Hide Court Study Request Form";
    });
  }
</script>

</body>
</html>
    `);
  } catch (err) {
    console.error(
      "❌ GET /guest-distribution/:token error:",
      err
    );

    return res.status(500).send(
      "The Court of Compassion invitation page could not be loaded."
    );
  }
});

// =====================================================
// Submit a Court Study request from the public invitation
// =====================================================
app.post(
  "/guest-distribution/:token/court-study-requests",
  express.urlencoded({ extended: false }),
  async (req, res) => {
    try {
      const distributionToken = String(req.params.token || "").trim();

      if (!distributionToken) {
        return res.status(400).send("Missing distribution token");
      }

      const campaign =
        await prisma.guestDistributionCampaign.findUnique({
          where: {
            distributionToken,
          },
          include: {
            recording: true,
          },
        });

      if (!campaign) {
        return res.status(404).send(
          "This Court of Compassion invitation could not be found."
        );
      }

      if (campaign.status === "CLOSED") {
        return res.status(410).send(
          "This Court of Compassion invitation is closed."
        );
      }

      if (
        campaign.expiresAt &&
        campaign.expiresAt.getTime() <= Date.now()
      ) {
        return res.status(410).send(
          "This Court of Compassion invitation has expired."
        );
      }

      if (!campaign.recording) {
        return res.status(404).send(
          "The recording connected to this invitation could not be found."
        );
      }

      const {
        pastorName,
        pastorEmail,
        roleTitle,
        churchName,
        dioceseOrGroup,
        phone,
        preferredStart,
        timezone,
        meetingFormat,
        estimatedAttendance,
        notes,
      } = req.body || {};

      if (!pastorName || !pastorEmail || !churchName) {
        return res.status(400).send(
          "Pastor name, email address, and church name are required."
        );
      }

      const normalizedEmail = String(pastorEmail)
        .trim()
        .toLowerCase();

      const firstAt = normalizedEmail.indexOf("@");
const lastAt = normalizedEmail.lastIndexOf("@");

const localPart =
  firstAt > 0 ? normalizedEmail.slice(0, firstAt) : "";

const domainPart =
  firstAt > 0 ? normalizedEmail.slice(firstAt + 1) : "";

const hasWhitespace = Array.from(normalizedEmail).some(
  (character) => character.trim() === ""
);

if (
  normalizedEmail.length > 254 ||
  firstAt <= 0 ||
  firstAt !== lastAt ||
  localPart.length > 64 ||
  domainPart.length > 253 ||
  !domainPart.includes(".") ||
  localPart.startsWith(".") ||
  localPart.endsWith(".") ||
  localPart.includes("..") ||
  domainPart.startsWith(".") ||
  domainPart.endsWith(".") ||
  domainPart.includes("..") ||
  hasWhitespace
) {
        return res.status(400).send(
          "Please enter a valid email address."
        );
      }

      const allowedMeetingFormats = new Set([
        "COURT_HOSTED",
        "PASTOR_HOSTED",
        "IN_PERSON",
        "HYBRID",
      ]);

      const normalizedMeetingFormat =
        meetingFormat &&
        allowedMeetingFormats.has(String(meetingFormat))
          ? String(meetingFormat)
          : null;

     let parsedPreferredStart = null;

   const timezoneText = timezone
  ? String(timezone).trim()
  : "America/Los_Angeles";
      
if (preferredStart) {
  const preferredStartText = String(preferredStart).trim();
 
  const match = preferredStartText.match(
    /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})$/
  );

  if (!match) {
    return res.status(400).send(
      "The preferred date and time are invalid."
    );
  }

  const [, year, month, day, hour, minute] = match;

  try {
    const formatter = new Intl.DateTimeFormat("en-US", {
      timeZone: timezoneText,
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
      hourCycle: "h23",
    });

    const desiredUtc = Date.UTC(
      Number(year),
      Number(month) - 1,
      Number(day),
      Number(hour),
      Number(minute),
      0
    );

    let utcGuess = desiredUtc;

    for (let attempt = 0; attempt < 3; attempt += 1) {
      const parts = formatter.formatToParts(new Date(utcGuess));
      const values = Object.fromEntries(
        parts
          .filter((part) => part.type !== "literal")
          .map((part) => [part.type, part.value])
      );

      const displayedAsUtc = Date.UTC(
        Number(values.year),
        Number(values.month) - 1,
        Number(values.day),
        Number(values.hour),
        Number(values.minute),
        Number(values.second)
      );

      utcGuess += desiredUtc - displayedAsUtc;
    }

    parsedPreferredStart = new Date(utcGuess);

    if (Number.isNaN(parsedPreferredStart.getTime())) {
      throw new Error("Invalid converted date");
    }
  } catch {
    return res.status(400).send(
      "The time zone or preferred date and time are invalid."
    );
  }
}

      let parsedEstimatedAttendance = null;

      if (
        estimatedAttendance !== undefined &&
        estimatedAttendance !== null &&
        String(estimatedAttendance).trim() !== ""
      ) {
        const attendanceValue = Number(estimatedAttendance);

        if (
          !Number.isInteger(attendanceValue) ||
          attendanceValue < 1
        ) {
          return res.status(400).send(
            "Estimated attendance must be a whole number greater than zero."
          );
        }

        parsedEstimatedAttendance = attendanceValue;
      }

      const request =
        await prisma.courtStudyRequest.create({
          data: {
            campaignId: campaign.id,
            recordingId: campaign.recordingId,
            pastorName: String(pastorName).trim(),
            pastorEmail: normalizedEmail,
            roleTitle: roleTitle
              ? String(roleTitle).trim()
              : null,
            churchName: String(churchName).trim(),
            dioceseOrGroup: dioceseOrGroup
              ? String(dioceseOrGroup).trim()
              : null,
            phone: phone
              ? String(phone).trim()
              : null,
            preferredStart: parsedPreferredStart,
            timezone: timezoneText,
            meetingFormat: normalizedMeetingFormat,
            estimatedAttendance:
              parsedEstimatedAttendance,
            notes: notes
              ? String(notes).trim()
              : null,
            status: "PENDING",
          },
        });

      const escapeHtml = (value) =>
        String(value ?? "")
          .replaceAll("&", "&amp;")
          .replaceAll("<", "&lt;")
          .replaceAll(">", "&gt;")
          .replaceAll('"', "&quot;")
          .replaceAll("'", "&#039;");

      const safePastorName = escapeHtml(request.pastorName);
      const safeChurchName = escapeHtml(request.churchName);
      const safeRecordingTitle = escapeHtml(
        campaign.recording.title ||
          "Court of Compassion Interview Recording"
      );

           // Send a confirmation receipt to the person who submitted the request.
      // Email failure must not erase or duplicate the successfully created request.
      try {
        const readablePreferredStart = request.preferredStart
          ? new Intl.DateTimeFormat("en-US", {
              timeZone:
                request.timezone || "America/Los_Angeles",
              weekday: "long",
              year: "numeric",
              month: "long",
              day: "numeric",
              hour: "numeric",
              minute: "2-digit",
              timeZoneName: "short",
            }).format(new Date(request.preferredStart))
          : "Not provided";

        const meetingFormatLabels = {
          COURT_HOSTED: "Court-hosted online session",
          PASTOR_HOSTED: "Pastor-hosted online session",
          COMMUNITY_HOSTED: "Community-hosted online session",
          IN_PERSON: "In-person session",
          HYBRID: "Hybrid session",
        };

        const readableMeetingFormat =
          meetingFormatLabels[request.meetingFormat] ||
          request.meetingFormat ||
          "Not provided";

        const confirmationSubject =
          `Court Study Request Received — ${
            campaign.recording.title ||
            "Court of Compassion Interview Recording"
          }`;

        const confirmationBody = [
          `Dear ${request.pastorName},`,
          "",
          `The Court of Compassion has received the Court Study request you submitted on behalf of ${request.churchName}.`,
          "",
          "Interview recording:",
          campaign.recording.title ||
            "Court of Compassion Interview Recording",
          "",
          "Preferred date and time:",
          readablePreferredStart,
          "",
          "Time zone:",
          request.timezone || "Not provided",
          "",
          "Requested meeting format:",
          readableMeetingFormat,
          "",
          "Estimated attendance:",
          request.estimatedAttendance != null
            ? String(request.estimatedAttendance)
            : "Not provided",
          "",
          "Current status:",
          "PENDING",
          "",
          "Request reference:",
          request.id,
          "",
          "The Court will review your request before approving, declining, or scheduling the session.",
          "",
          "Please retain this request reference for future communication.",
          "",
          "Respectfully,",
          "Court of Compassion",
        ].join("\n");

        await sendEmail(
          request.pastorEmail,
          confirmationSubject,
          confirmationBody
        );

        console.log(
          "✅ COURT STUDY REQUEST CONFIRMATION SENT:",
          request.id,
          request.pastorEmail
        );
      } catch (emailError) {
        console.error(
          "❌ COURT STUDY REQUEST CONFIRMATION EMAIL FAILED:",
          request.id,
          emailError
        );
      } 

      return res.status(201).type("html").send(`
<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta
    name="viewport"
    content="width=device-width, initial-scale=1"
  >
  <title>Court Study Request Received</title>

  <style>
    body {
      margin: 0;
      background: #071b33;
      color: #f7f2e8;
      font-family: Arial, Helvetica, sans-serif;
      line-height: 1.6;
    }

    main {
      width: min(720px, calc(100% - 32px));
      margin: 48px auto;
    }

    .card {
      background: #102b4c;
      border: 1px solid #c8a85a;
      border-radius: 14px;
      padding: 28px;
    }

    h1 {
      color: #e4c778;
      margin-top: 0;
    }

    .reference {
      background: #071b33;
      border-radius: 8px;
      padding: 12px;
      word-break: break-word;
    }
  </style>
</head>

<body>
  <main>
    <section class="card">
      <h1>Court Study Request Received</h1>

      <p>Dear ${safePastorName},</p>

      <p>
  The Court of Compassion has received the Court Study
  request you submitted on behalf of
  <strong>${safeChurchName}</strong>.
</p>

      <p>
        The request concerns the following interview recording:
      </p>

      <p>
        <strong>${safeRecordingTitle}</strong>
      </p>

      <p>
        The request is currently marked
        <strong>PENDING</strong>. The Court will review it before
        approving, declining, or scheduling the session.
      </p>

      <p class="reference">
        Request reference: ${escapeHtml(request.id)}
      </p>

      <p>
        Please retain this reference for future communication.
      </p>

      <p>
        Respectfully,<br>
        <strong>Court of Compassion</strong>
      </p>
    </section>
  </main>
</body>
</html>
      `);
    } catch (err) {
      console.error(
        "❌ POST /guest-distribution/:token/court-study-requests error:",
        err
      );

      return res.status(500).send(
        "The Court Study request could not be submitted."
      );
    }
  }
);

// ======================================================
// Public: submit an inclusive Court Study request
// ======================================================

function createCourtStudyContinuationToken(requestId) {
  const normalizedRequestId = String(requestId || "").trim();
  const secret = String(
    process.env.ADMIN_SESSION_SECRET || ""
  ).trim();

  if (!normalizedRequestId) {
    throw new Error(
      "Court Study request ID is required for continuation token."
    );
  }

  if (!secret) {
    throw new Error(
      "ADMIN_SESSION_SECRET is not configured."
    );
  }

  return crypto
    .createHmac("sha256", secret)
    .update(
      `court-study-payment-continuation:${normalizedRequestId}`
    )
    .digest("hex");
}

function verifyCourtStudyContinuationToken(
  requestId,
  suppliedToken
) {
  try {
    const normalizedRequestId = String(
      requestId || ""
    ).trim();

    const normalizedToken = String(
      suppliedToken || ""
    ).trim();

    if (!normalizedRequestId || !normalizedToken) {
      return false;
    }

    const expectedToken =
      createCourtStudyContinuationToken(
        normalizedRequestId
      );

    return secureStringEquals(
      normalizedToken,
      expectedToken
    );
  } catch {
    return false;
  }
}

async function sendCourtStudyRequestReceivedEmail({
  organizerName,
  organizerEmail,
  hostGroupName,
  hostGroupType,
  studyFocusType,
  preferredStart,
  timezone,
  sessionFormat,
  meetingFormat,
  estimatedAttendance,
  selectedRulesSections,
requestId,
paymentRequired = false,
}) {
  let confirmationEmailSent = false;

  try {
    const transporter = nodemailer.createTransport({
      host: "smtp.gmail.com",
      port: 465,
      secure: true,
      auth: {
        user: process.env.GMAIL_USER,
        pass: process.env.GMAIL_APP_PASSWORD,
      },
    });

    let readablePreferredStart = "Not specified";

    try {
      if (
        preferredStart instanceof Date &&
        !Number.isNaN(preferredStart.getTime())
      ) {
        readablePreferredStart = preferredStart.toLocaleString("en-US", {
          timeZone: timezone,
          weekday: "long",
          month: "long",
          day: "numeric",
          year: "numeric",
          hour: "numeric",
          minute: "2-digit",
          timeZoneName: "short",
        });
      }
    } catch (dateFormatError) {
      readablePreferredStart =
        preferredStart instanceof Date
          ? preferredStart.toISOString()
          : String(preferredStart || "Not specified");
    }

    const selectedMaterialText =
      Array.isArray(selectedRulesSections) &&
      selectedRulesSections.length > 0
        ? selectedRulesSections
            .map((section, index) => {
              const chapter =
                section?.chapterTitle || section?.chapterId || "";

              const title =
                section?.sectionTitle ||
                section?.videoTitle ||
                section?.sectionId ||
                section?.id ||
                "Selected section";

              return `${index + 1}. ${
                chapter ? `${chapter} — ` : ""
              }${title}`;
            })
            .join("\n")
        : "No specific Rules sections were listed.";

    const readableStudyFocus =
      typeof studyFocusType === "string"
        ? studyFocusType.replaceAll("_", " ")
        : "Court Study";

    const readableFormat =
      sessionFormat || meetingFormat || "Not specified";

    const confirmationStatusLabel = paymentRequired
  ? "PENDING PAYMENT"
  : "PENDING ADMINISTRATIVE REVIEW";

const confirmationNextStepText = paymentRequired
  ? "Your Court Study request has been received successfully. To continue, please choose either the one-time Court Study payment or one of the available Court of Compassion subscription plans. Once payment or an active subscription is confirmed, your request can continue through the appropriate approval and Zoom setup process."
  : "Your request is now pending administrative review. This confirmation acknowledges receipt of the request; it does not yet mean that the request has been approved or scheduled.";

    const continuationUrl = paymentRequired
  ? `https://www.courtofcompassion.com/court-study/continue?requestId=${encodeURIComponent(
      requestId
    )}&token=${encodeURIComponent(
      createCourtStudyContinuationToken(requestId)
    )}`
  : "";
    
    const confirmationText = [
      `Dear ${organizerName},`,
      "",
      "Thank you. We have received your Court Study request.",
      "",
      `Request reference: ${requestId}`,
      `Organizer: ${organizerName}`,
      `Host group or community: ${hostGroupName}`,
      `Group type: ${hostGroupType}`,
      `Study focus: ${readableStudyFocus}`,
      `Preferred session time: ${readablePreferredStart}`,
      `Format: ${readableFormat}`,
      `Estimated attendance: ${
        estimatedAttendance ?? "Not specified"
      }`,
      "",
      "Selected Court Study material:",
      selectedMaterialText,
      "",
     confirmationNextStepText,
...(paymentRequired
  ? [
      "",
      "Use the Choose How to Continue button in this email to return to your Court Study request.",
    ]
  : []), 
      "",
      "Court of Compassion",
    ].join("\n");

    const confirmationHtmlBody = confirmationText
      .split("\n")
      .map((line) => {
        const safeLine = String(line || "")
          .replace(/&/g, "&amp;")
          .replace(/</g, "&lt;")
          .replace(/>/g, "&gt;")
          .replace(/"/g, "&quot;")
          .replace(/'/g, "&#039;");

        return safeLine
          ? `<div style="margin:0 0 8px 0;">${safeLine}</div>`
          : `<div style="height:8px;line-height:8px;">&nbsp;</div>`;
      })
      .join("");

    const confirmationHtml = `
<!doctype html>
<html>
  <body style="margin:0;padding:0;background:#f7f2e9;font-family:Arial,Helvetica,sans-serif;color:#172554;">
    <table role="presentation" width="100%" cellspacing="0" cellpadding="0" border="0" style="background:#f7f2e9;padding:32px 12px;">
      <tr>
        <td align="center">
          <table role="presentation" width="100%" cellspacing="0" cellpadding="0" border="0" style="max-width:640px;background:#ffffff;border:1px solid #e5e7eb;border-radius:14px;overflow:hidden;">

            <tr>
              <td style="background:#0b2a68;padding:28px 32px;text-align:center;">
                <img
                  src="https://static.wixstatic.com/media/2ccb97_745227d9536b452b83a82556e6c5a430~mv2.png"
                  alt="Court of Compassion Seal"
                  width="96"
                  height="96"
                  style="display:block;width:96px;height:96px;margin:0 auto 14px auto;border-radius:50%;border:2px solid #d8b24c;background:#ffffff;"
                />
                <div style="font-size:12px;letter-spacing:2px;color:#d8b24c;font-weight:700;margin-bottom:8px;">
                  COURT OF COMPASSION
                </div>
                <div style="font-size:26px;line-height:34px;color:#ffffff;font-weight:700;">
                  Court Study Request Received
                </div>
              </td>
            </tr>

            <tr>
              <td style="padding:0 32px;">
                <div style="height:4px;background:#d8b24c;"></div>
              </td>
            </tr>

            <tr>
              <td style="padding:28px 32px 12px 32px;">
                <div style="display:inline-block;background:#eef8f0;border:1px solid #b7dfbf;border-radius:999px;padding:7px 12px;font-size:12px;font-weight:700;color:#176534;">
                  ${confirmationStatusLabel}
                </div>
              </td>
            </tr>

            <tr>
              <td style="padding:12px 32px 28px 32px;font-size:15px;line-height:23px;color:#24324a;">
                ${confirmationHtmlBody}
              </td>
            </tr>

            ${paymentRequired
  ? `
    <tr>
      <td style="padding:4px 32px 28px 32px;text-align:center;">
        <a
          href="${continuationUrl}"
          style="display:inline-block;background:#b38600;color:#ffffff;text-decoration:none;font-size:15px;font-weight:700;padding:14px 24px;border-radius:6px;"
        >
          Choose How to Continue
        </a>
      </td>
    </tr>
  `
  : ""}

            <tr>
              <td style="padding:0 32px;">
                <div style="border-top:1px solid #e5e7eb;"></div>
              </td>
            </tr>

            <tr>
              <td style="padding:22px 32px 28px 32px;text-align:center;">
                <div style="font-size:13px;font-weight:700;color:#0b2a68;margin-bottom:6px;">
                  Court of Compassion
                </div>
                <div style="font-size:12px;line-height:18px;color:#6b7280;">
                  Justice • Truth • Social Relevance
                </div>
                <div style="font-size:11px;line-height:17px;color:#9ca3af;margin-top:10px;">
                  This is an automated confirmation that your Court Study request was received.
                </div>
              </td>
            </tr>

          </table>
        </td>
      </tr>
    </table>
  </body>
</html>
`;

    await transporter.sendMail({
      from: `"Court of Compassion" <${process.env.GMAIL_USER}>`,
      to: organizerEmail,
      subject: "Court Study Request Received",
      text: confirmationText,
      html: confirmationHtml,
      replyTo: process.env.GMAIL_USER,
    });

    confirmationEmailSent = true;

    console.log(
      `✅ Court Study confirmation email sent for request ${requestId}`
    );
  } catch (emailError) {
    console.error(
      `⚠️ Court Study request ${requestId} was saved, but its confirmation email failed:`,
      emailError
    );
  }

  return confirmationEmailSent;
}

app.post(
  "/api/court-study-requests",
  express.json(),
  async (req, res) => {
    try {
      const body = req.body || {};

      const cleanText = (value) =>
        typeof value === "string" ? value.trim() : "";

      const organizerName = cleanText(body.organizerName);
      const organizerEmail = cleanText(body.organizerEmail);
      const organizerPhone = cleanText(body.organizerPhone);
      const organizerRole = cleanText(body.organizerRole);

      const hostGroupName = cleanText(body.hostGroupName);
      const hostGroupType = cleanText(body.hostGroupType);
      const rawHostMode = cleanText(body.hostMode);
      const hostGroupWebsite = cleanText(body.hostGroupWebsite);
      const hostGroupCity = cleanText(body.hostGroupCity);
      const hostGroupState = cleanText(body.hostGroupState);
      const hostGroupZip = cleanText(body.hostGroupZip);
      const hostGroupCountry = cleanText(body.hostGroupCountry);
      
      const preferredStartInput = cleanText(body.preferredStart);

let preferredDate = cleanText(body.preferredDate);
let preferredTime = cleanText(body.preferredTime);

if ((!preferredDate || !preferredTime) && preferredStartInput) {
  const preferredStartMatch = preferredStartInput.match(
    /^(\d{4}-\d{2}-\d{2})T(\d{2}:\d{2})/
  );

  if (preferredStartMatch) {
    preferredDate = preferredDate || preferredStartMatch[1];
    preferredTime = preferredTime || preferredStartMatch[2];
  }
}

const timezoneInput = cleanText(body.timezone);

      const rawSessionFormat = cleanText(
        body.meetingFormat ?? body.format
      );

 const normalizedHostMode = rawHostMode
  ? rawHostMode.toUpperCase().replace(/[\s-]+/g, "_")
  : "COMMUNITY_HOSTED";

const allowedHostModes = new Set([
  "PASTOR_HOSTED",
  "COMMUNITY_HOSTED",
]);

if (
  normalizedHostMode &&
  !allowedHostModes.has(normalizedHostMode)
) {
  return res.status(400).json({
    success: false,
    error:
      "Host mode must be Pastor Hosted or Community Hosted.",
  });
}
      
      if (
        !organizerName ||
        !organizerEmail ||
        !hostGroupName ||
        !hostGroupType ||
        !preferredDate ||
        !preferredTime ||
        !timezoneInput ||
        !rawSessionFormat
      ) {
        return res.status(400).json({
          success: false,
          error:
            "Organizer name, organizer email, host group, group type, preferred date, preferred time, time zone, and format are required.",
        });
      }

      const timezoneAliases = {
        "PACIFIC TIME": "America/Los_Angeles",
        "MOUNTAIN TIME": "America/Denver",
        "CENTRAL TIME": "America/Chicago",
        "EASTERN TIME": "America/New_York",
        "ALASKA TIME": "America/Anchorage",
        "HAWAII TIME": "Pacific/Honolulu",
      };

      const timezone =
        timezoneAliases[timezoneInput.toUpperCase()] ||
        timezoneInput;

      const preferredStart = parseDateTimeInTimeZone(
        `${preferredDate}T${preferredTime}`,
        timezone
      );

      if (
        !(preferredStart instanceof Date) ||
        Number.isNaN(preferredStart.getTime())
      ) {
        return res.status(400).json({
          success: false,
          error:
            "The preferred date, time, or time zone could not be interpreted.",
        });
      }

      const focusKey = cleanText(body.studyFocusType).toUpperCase();

      const focusMap = {
        RULES_OF_COURT_PROCEDURE: "RULES_OF_PROCEDURE",
        RULES_OF_PROCEDURE: "RULES_OF_PROCEDURE",
        INTERVIEW_RECORDING: "INTERVIEW_RECORDING",
        COMPLETED_INTERVIEW: "INTERVIEW_RECORDING",
      };

      const studyFocusType = focusMap[focusKey];

      if (!studyFocusType) {
        return res.status(400).json({
          success: false,
          error: "A valid Court Study focus is required.",
        });
      }

      let selectedRulesSections = [];

      if (Array.isArray(body.selectedRulesSections)) {
        selectedRulesSections = body.selectedRulesSections;
      } else if (
        typeof body.selectedRulesSections === "string" &&
        body.selectedRulesSections.trim()
      ) {
        try {
          const parsedSections = JSON.parse(
            body.selectedRulesSections
          );

          if (!Array.isArray(parsedSections)) {
            return res.status(400).json({
              success: false,
              error:
                "Selected Rules sections must be supplied as an array.",
            });
          }

          selectedRulesSections = parsedSections;
        } catch {
          return res.status(400).json({
            success: false,
            error:
              "Selected Rules sections contain invalid JSON.",
          });
        }
      }

      if (
        studyFocusType === "RULES_OF_PROCEDURE" &&
        selectedRulesSections.length === 0
      ) {
        return res.status(400).json({
          success: false,
          error:
            "At least one Rules of Court Procedure section must be selected.",
        });
      }

      const formatKey = rawSessionFormat
        .toUpperCase()
        .replace(/[\s-]+/g, "_");

      const sessionFormatMap = {
        ONLINE: "ONLINE",
        IN_PERSON: "IN_PERSON",
        HYBRID: "HYBRID",
      };

      const legacyMeetingFormatMap = {
  ONLINE: normalizedHostMode || "PASTOR_HOSTED",
  IN_PERSON: "IN_PERSON",
  HYBRID: normalizedHostMode || "PASTOR_HOSTED",
};

      const sessionFormat = sessionFormatMap[formatKey];
      const meetingFormat =
        legacyMeetingFormatMap[formatKey];

      console.log("COURT STUDY HOST MODE DEBUG:", {
  hostGroupType,
  rawHostMode,
  normalizedHostMode,
  rawSessionFormat,
  formatKey,
  sessionFormat,
  meetingFormat,
});
      
      if (!sessionFormat || !meetingFormat) {
        return res.status(400).json({
          success: false,
          error:
            "Format must be Online, In Person, or Hybrid.",
        });
      }

      let estimatedAttendance = null;

      if (
        body.estimatedAttendance !== undefined &&
        body.estimatedAttendance !== null &&
        String(body.estimatedAttendance).trim() !== ""
      ) {
        estimatedAttendance = Number.parseInt(
          String(body.estimatedAttendance),
          10
        );

        if (
          !Number.isInteger(estimatedAttendance) ||
          estimatedAttendance < 1
        ) {
          return res.status(400).json({
            success: false,
            error:
              "Expected number of participants must be a positive whole number.",
          });
        }
      }

      const request =
        await prisma.courtStudyRequest.create({
          data: {
            // Legacy fallbacks preserve the existing admin workflow.
            pastorName: organizerName,
            pastorEmail: organizerEmail,
            roleTitle: organizerRole || null,
            churchName: hostGroupName,
            dioceseOrGroup: hostGroupName,
            phone: organizerPhone || null,

            // Inclusive organizer information.
            organizerName,
            organizerEmail,
            organizerPhone: organizerPhone || null,
            organizerRole: organizerRole || null,

            // Host group or community.
            hostGroupName,
            hostGroupType,
            hostGroupWebsite: hostGroupWebsite || null,
            hostGroupCity: hostGroupCity || null,
            hostGroupState: hostGroupState || null,
            hostGroupZip: hostGroupZip || null,
            hostGroupCountry: hostGroupCountry || null,

            // Study material.
            studyFocusType,
            selectedRulesSections,

            // Requested session details.
            preferredStart,
            timezone,
            meetingFormat,
            sessionFormat,
            estimatedAttendance,
            notes: cleanText(body.notes) || null,

            status: "PENDING",
          },
        });

      // Send a receipt confirmation without allowing an email failure
// to undo the successfully saved Court Study request.

      const confirmationEmailSent =
  await sendCourtStudyRequestReceivedEmail({
    organizerName,
    organizerEmail,
    hostGroupName,
    hostGroupType,
    studyFocusType,
    preferredStart,
    timezone,
    sessionFormat,
    meetingFormat,
    estimatedAttendance,
    selectedRulesSections,
    requestId: request.id,
  });
      
      return res.status(201).json({
        success: true,
        message:
          "Court Study request submitted successfully.",
        confirmationEmailSent,
        request: {
          id: request.id,
          status: request.status,
        },
      });
    } catch (error) {
      console.error(
        "❌ Public Court Study request submission failed:",
        error
      );

      return res.status(500).json({
        success: false,
        error:
          "Court Study request could not be submitted.",
      });
    }
  }
);

// ======================================================
// Public: streamlined COMMUNITY_HOSTED Court Study request
// Creates an approved request ready for Zoom OAuth.
// The existing PENDING submission route remains unchanged.
// ======================================================
app.post(
  "/api/court-study-requests/streamlined",
  express.json(),
  async (req, res) => {
    try {
      const body = req.body || {};

      const cleanText = (value) =>
        typeof value === "string" ? value.trim() : "";

      const organizerName = cleanText(body.organizerName);
      const organizerEmail = cleanText(body.organizerEmail);
      const organizerPhone = cleanText(body.organizerPhone);
      const organizerRole = cleanText(body.organizerRole);

      const hostGroupName = cleanText(body.hostGroupName);
      const hostGroupType = cleanText(body.hostGroupType);
      const rawHostMode = cleanText(body.hostMode);

      const hostGroupWebsite = cleanText(body.hostGroupWebsite);
      const hostGroupCity = cleanText(body.hostGroupCity);
      const hostGroupState = cleanText(body.hostGroupState);
      const hostGroupZip = cleanText(body.hostGroupZip);
      const hostGroupCountry = cleanText(body.hostGroupCountry);

      const preferredStartInput =
        cleanText(body.preferredStart);

      let preferredDate = cleanText(body.preferredDate);
      let preferredTime = cleanText(body.preferredTime);

      if (
        (!preferredDate || !preferredTime) &&
        preferredStartInput
      ) {
        const preferredStartMatch =
          preferredStartInput.match(
            /^(\d{4}-\d{2}-\d{2})T(\d{2}:\d{2})/
          );

        if (preferredStartMatch) {
          preferredDate =
            preferredDate || preferredStartMatch[1];

          preferredTime =
            preferredTime || preferredStartMatch[2];
        }
      }

      const timezoneInput = cleanText(body.timezone);

      const rawSessionFormat = cleanText(
        body.meetingFormat ?? body.format
      );

      const requestedFocusKey =
  cleanText(body.studyFocusType).toUpperCase();

const isBookStudyRequest =
  requestedFocusKey === "BOOK_STUDY";
      
      const normalizedHostMode = rawHostMode
  ? rawHostMode
      .toUpperCase()
      .replace(/[\s-]+/g, "_")
  : "COMMUNITY_HOSTED";

      // This new streamlined route is intentionally
      // limited to COMMUNITY_HOSTED requests.
      if (normalizedHostMode !== "COMMUNITY_HOSTED") {
        return res.status(400).json({
          success: false,
          error:
            "Streamlined Zoom authorization is available only for Community Hosted Court Studies.",
        });
      }

      if (
  !organizerName ||
  !organizerEmail ||
  (!isBookStudyRequest &&
    (!hostGroupName || !hostGroupType)) ||
  !preferredDate ||
  !preferredTime ||
  !timezoneInput ||
  !rawSessionFormat
) {
        return res.status(400).json({
          success: false,
          error:
            "Organizer name, organizer email, host group, group type, preferred date, preferred time, time zone, and format are required.",
        });
      }

      const timezoneAliases = {
        "PACIFIC TIME": "America/Los_Angeles",
        "MOUNTAIN TIME": "America/Denver",
        "CENTRAL TIME": "America/Chicago",
        "EASTERN TIME": "America/New_York",
        "ALASKA TIME": "America/Anchorage",
        "HAWAII TIME": "Pacific/Honolulu",
      };

      const timezone =
        timezoneAliases[timezoneInput.toUpperCase()] ||
        timezoneInput;

      const preferredStart =
        parseDateTimeInTimeZone(
          `${preferredDate}T${preferredTime}`,
          timezone
        );

      if (
        !(preferredStart instanceof Date) ||
        Number.isNaN(preferredStart.getTime())
      ) {
        return res.status(400).json({
          success: false,
          error:
            "The preferred date, time, or time zone could not be interpreted.",
        });
      }

      const focusKey =
        cleanText(body.studyFocusType).toUpperCase();

      const focusMap = {
  RULES_OF_COURT_PROCEDURE:
    "RULES_OF_PROCEDURE",
  RULES_OF_PROCEDURE:
    "RULES_OF_PROCEDURE",
  INTERVIEW_RECORDING:
    "INTERVIEW_RECORDING",
  COMPLETED_INTERVIEW:
    "INTERVIEW_RECORDING",
  BOOK_STUDY:
    "BOOK_STUDY",
};

      const studyFocusType = focusMap[focusKey];

      if (!studyFocusType) {
        return res.status(400).json({
          success: false,
          error:
            "A valid Court Study focus is required.",
        });
      }

      let selectedRulesSections = [];

      if (Array.isArray(body.selectedRulesSections)) {
        selectedRulesSections =
          body.selectedRulesSections;
      } else if (
        typeof body.selectedRulesSections ===
          "string" &&
        body.selectedRulesSections.trim()
      ) {
        try {
          const parsedSections = JSON.parse(
            body.selectedRulesSections
          );

          if (!Array.isArray(parsedSections)) {
            return res.status(400).json({
              success: false,
              error:
                "Selected Rules sections must be supplied as an array.",
            });
          }

          selectedRulesSections = parsedSections;
        } catch {
          return res.status(400).json({
            success: false,
            error:
              "Selected Rules sections contain invalid JSON.",
          });
        }
      }

      if (
        studyFocusType ===
          "RULES_OF_PROCEDURE" &&
        selectedRulesSections.length === 0
      ) {
        return res.status(400).json({
          success: false,
          error:
            "At least one Rules of Court Procedure section must be selected.",
        });
      }

      let bookExcerptId = null;
let bookPartNumber = null;
let bookPartTitle = null;
let bookChapterNumber = null;
let bookExcerptHtml = null;
let durationMinutes = null;

if (isBookStudyRequest) {
  bookExcerptId = cleanText(body.bookExcerptId);
  bookPartTitle = cleanText(body.bookPartTitle);
  bookExcerptHtml = cleanText(body.bookExcerptHtml);

  bookPartNumber = Number.parseInt(
    String(body.bookPartNumber ?? ""),
    10
  );

  bookChapterNumber = Number.parseInt(
    String(body.bookChapterNumber ?? ""),
    10
  );

  durationMinutes = Number.parseInt(
    String(body.durationMinutes ?? ""),
    10
  );

  const allowedBookStudyDurations =
    new Set([30, 40, 45, 60, 90]);

  if (
    !bookExcerptId ||
    !Number.isInteger(bookPartNumber) ||
    bookPartNumber < 1 ||
    !bookPartTitle ||
    !Number.isInteger(bookChapterNumber) ||
    bookChapterNumber < 1 ||
    !bookExcerptHtml ||
    !allowedBookStudyDurations.has(durationMinutes)
  ) {
    return res.status(400).json({
      success: false,
      error:
        "Book Study requires a valid excerpt, Part, Chapter, excerpt text, and duration of 30, 40, 45, 60, or 90 minutes.",
    });
  }
} 
      
      const formatKey = rawSessionFormat
        .toUpperCase()
        .replace(/[\s-]+/g, "_");

      const sessionFormatMap = {
        ONLINE: "ONLINE",
        IN_PERSON: "IN_PERSON",
        HYBRID: "HYBRID",
      };

      const sessionFormat =
        sessionFormatMap[formatKey];

      if (!sessionFormat) {
        return res.status(400).json({
          success: false,
          error:
            "Format must be Online, In Person, or Hybrid.",
        });
      }

      // Zoom authorization makes sense only when
      // Zoom will actually be used.
      if (sessionFormat === "IN_PERSON") {
        return res.status(400).json({
          success: false,
          error:
            "Streamlined Zoom authorization is available only for Online or Hybrid Court Studies.",
        });
      }

      let estimatedAttendance = null;

      if (
        body.estimatedAttendance !== undefined &&
        body.estimatedAttendance !== null &&
        String(body.estimatedAttendance).trim() !== ""
      ) {
        estimatedAttendance = Number.parseInt(
          String(body.estimatedAttendance),
          10
        );

        if (
          !Number.isInteger(estimatedAttendance) ||
          estimatedAttendance < 1
        ) {
          return res.status(400).json({
            success: false,
            error:
              "Expected number of participants must be a positive whole number.",
          });
        }
      }

   const isZoomReviewerSession =
  hasValidZoomReviewerSession(req);

const isActiveSubscriber =
  isBookStudyRequest || isZoomReviewerSession
    ? false
    : await isActiveSubscriberEmail(
        organizerEmail
      );

const bypassCourtStudyPayment =
  isBookStudyRequest ||
  isZoomReviewerSession;   

const initialRequestStatus =
  bypassCourtStudyPayment || isActiveSubscriber
    ? "APPROVED"
    : "PENDING";
      
      const request =
        await prisma.courtStudyRequest.create({
          data: {
            // Preserve legacy admin compatibility.
            pastorName: organizerName,
            pastorEmail: organizerEmail,
            roleTitle: organizerRole || null,
            churchName: hostGroupName,
            dioceseOrGroup: hostGroupName,
            phone: organizerPhone || null,

            // Inclusive organizer information.
            organizerName,
            organizerEmail,
            organizerPhone:
              organizerPhone || null,
            organizerRole:
              organizerRole || null,

            // Host group or community.
            hostGroupName,
            hostGroupType,
            hostGroupWebsite:
              hostGroupWebsite || null,
            hostGroupCity:
              hostGroupCity || null,
            hostGroupState:
              hostGroupState || null,
            hostGroupZip:
              hostGroupZip || null,
            hostGroupCountry:
              hostGroupCountry || null,

            // Study material.
            studyFocusType,
            selectedRulesSections,

            bookExcerptId,
            bookPartNumber,
            bookPartTitle,
            bookChapterNumber,
            bookExcerptHtml,
            durationMinutes,

            // Requested session details.
            preferredStart,
            timezone,
            meetingFormat:
              "COMMUNITY_HOSTED",
            sessionFormat,
            estimatedAttendance,
            notes:
              cleanText(body.notes) || null,

            // This is the new streamlined branch.
            status: initialRequestStatus,
          },
        });

     if (!bypassCourtStudyPayment && !isActiveSubscriber) { 
  const confirmationEmailSent =
    await sendCourtStudyRequestReceivedEmail({
      organizerName,
      organizerEmail,
      hostGroupName,
      hostGroupType,
      studyFocusType,
      preferredStart,
      timezone,
      sessionFormat,
      meetingFormat: "COMMUNITY_HOSTED",
      estimatedAttendance,
      selectedRulesSections,
requestId: request.id,
paymentRequired: true,
});

  if (!stripe || !courtStudyOneTimePriceId) {
  return res.status(500).json({
    success: false,
    error: "Court Study payment checkout is temporarily unavailable.",
  });
}

    

  const checkoutSession =
    await stripe.checkout.sessions.create({
      mode: "payment",
      line_items: [
        {
          price: courtStudyOneTimePriceId,
          quantity: 1,
        },
      ],
      customer_email: organizerEmail,
      client_reference_id: request.id,
      metadata: {
        courtStudyRequestId: request.id,
        paymentPurpose: "COURT_STUDY_NON_SUBSCRIBER",
      },
      success_url:
        `https://www.courtofcompassion.com/court-study/payment-success` +
        `?requestId=${encodeURIComponent(request.id)}` +
        `&session_id={CHECKOUT_SESSION_ID}`,
      cancel_url:
        `https://www.courtofcompassion.com/court-study/payment-cancelled` +
        `?requestId=${encodeURIComponent(request.id)}`,
    });

  return res.status(201).json({
    success: true,
    streamlined: false,
    paymentRequired: true,
    checkoutUrl: checkoutSession.url,
    message:
      "Court Study request created. Payment is required to continue.",
    confirmationEmailSent,
    request: {
      id: request.id,
      status: request.status,
      meetingFormat: request.meetingFormat,
      sessionFormat: request.sessionFormat,
    },
  });
}

      if (isBookStudyRequest) {
  await sendCommunityHostedZoomApprovalEmail({
    requestId: request.id,
    organizerName,
    organizerEmail,
    hostGroupName: null,
    preferredStart: request.preferredStart,
    timezone: request.timezone,
    isBookStudy: true,
  });
}
      
      console.log(
        "✅ STREAMLINED COURT STUDY REQUEST CREATED:",
        request.id,
        organizerEmail
      );

      return res.status(201).json({
        success: true,
        streamlined: true,
        message: isBookStudyRequest
  ? "Book Study request created and ready to connect the hosting Zoom account."
  : "Court Study request created and ready for Zoom authorization.",
        request: {
          id: request.id,
          status: request.status,
          meetingFormat:
            request.meetingFormat,
          sessionFormat:
            request.sessionFormat,
        },
       zoomAuthorizationPath: isBookStudyRequest
  ? `/court-study/zoom/connect-organizer/${encodeURIComponent(
      request.id
    )}`
  : `/court-study/zoom/authorize-organizer/${encodeURIComponent(
      request.id
    )}`, 
      });
    } catch (error) {
      console.error(
        "❌ Streamlined Court Study request submission failed:",
        error
      );

      return res.status(500).json({
        success: false,
        error:
          "The streamlined Court Study request could not be submitted.",
      });
    }
  }
);

// =====================================================
// Admin: list Court Study requests
// =====================================================
app.get(
  "/api/court-study-requests",
  requireAdminToken,
  async (req, res) => {
    try {
      const requestedStatus = req.query.status
        ? String(req.query.status).trim().toUpperCase()
        : null;

      const allowedStatuses = new Set([
        "PENDING",
        "APPROVED",
        "AWAITING_MEETING_DETAILS",
        "MEETING_DETAILS_SUBMITTED",
        "MEETING_APPROVED",
        "DECLINED",
        "SCHEDULED",
        "COMPLETED",
        "CANCELLED",
      ]);

      if (
        requestedStatus &&
        !allowedStatuses.has(requestedStatus)
      ) {
        return res.status(400).json({
          success: false,
          error: "Invalid Court Study request status",
        });
      }

      const requests =
        await prisma.courtStudyRequest.findMany({
          where: requestedStatus
            ? {
                status: requestedStatus,
              }
            : undefined,

          include: {
            recording: {
              select: {
                id: true,
                title: true,
                speakerName: true,
                organizationName: true,
                recordingUrl: true,
                status: true,
              },
            },

            campaign: {
              select: {
                id: true,
                guestName: true,
                guestEmail: true,
                organizationName: true,
                status: true,
                sentAt: true,
                expiresAt: true,
              },
            },
           courtStudyMeeting: true, 
          },

          orderBy: {
            createdAt: "desc",
          },
        });

      return res.status(200).json({
        success: true,
        count: requests.length,
        requests,
      });
    } catch (err) {
      console.error(
        "❌ GET /api/court-study-requests error:",
        err
      );

      return res.status(500).json({
        success: false,
        error: String(err),
      });
    }
  }
);

async function sendCommunityHostedZoomApprovalEmail({
  requestId,
  organizerName,
  organizerEmail,
  hostGroupName,
  preferredStart,
  timezone,
  isBookStudy = false,
}) {
  
  const safeOrganizerName =
  String(organizerName || "").trim() ||
  (isBookStudy ? "Book Study Organizer" : "Court Study Organizer");
  
  const safeOrganizerEmail =
    String(organizerEmail || "").trim();

  const safeHostGroupName =
    String(hostGroupName || "").trim() || "your group or community";

  if (!safeOrganizerEmail) {
    throw new Error(
      "Cannot send Zoom connection email because organizerEmail is missing."
    );
  }

  const connectZoomUrl =
    `https://api.courtofcompassion.com/court-study/zoom/authorize-organizer/` +
    encodeURIComponent(requestId);

  let readableSessionTime = "the approved session time";

  if (preferredStart) {
    try {
      readableSessionTime =
        new Intl.DateTimeFormat("en-US", {
          timeZone:
            String(timezone || "").trim() ||
            "America/Los_Angeles",
          weekday: "long",
          year: "numeric",
          month: "long",
          day: "numeric",
          hour: "numeric",
          minute: "2-digit",
          timeZoneName: "short",
        }).format(new Date(preferredStart));
    } catch (dateError) {
      console.warn(
        "Could not format approved Court Study session time:",
        dateError
      );
    }
  }

  const text = [
    `Dear ${safeOrganizerName},`,
    "",
    isBookStudy
  ? "Your Court of Compassion Book Study request has been approved."
  : "Your Court of Compassion Court Study request has been approved.",
    "",
   isBookStudy
  ? "Study Material: Emet the Amicus"
  : `Host group or community: ${safeHostGroupName}`, 
    `Approved session: ${readableSessionTime}`,
    `Study request reference: ${requestId}`,
  "",
  "If you are already signed in to Zoom using the email address associated with this study request, keep that Zoom account open.",
  "If you are not already signed in, open Zoom and sign in using the correct email address before continuing.",
"",
isBookStudy
  ? "Court of Compassion will verify the Zoom account you authorize. After authorization, you will return to Court of Compassion, where your Book Study setup will continue. You do not need to create or schedule the Zoom meeting yourself."
  : "Leave that Zoom account signed in, return to this email, and then select Continue to Zoom below. When the Zoom connection is complete, Zoom will automatically return you to Court of Compassion, where your Court Study setup will continue.",
"",
isBookStudy
  ? "Important: If Zoom opens under a different account, switch to the correct Zoom account before continuing with authorization."
  : "Important: Keep the Zoom account you want to use signed in while you continue. Do not switch Zoom accounts until Zoom returns you to Court of Compassion. Court of Compassion will then create and configure the Court Study meeting.",
    "",
    "Court of Compassion",
  ].join("\n");

  const html = `
<!doctype html>
<html lang="en">
<body style="margin:0;padding:0;background:#f7f2e9;font-family:Arial,Helvetica,sans-serif;color:#24324a;">
  <table role="presentation" width="100%" cellspacing="0" cellpadding="0" border="0" style="background:#f7f2e9;padding:32px 12px;">
    <tr>
      <td align="center">
        <table role="presentation" width="100%" cellspacing="0" cellpadding="0" border="0" style="max-width:640px;background:#ffffff;border:1px solid #e5e7eb;border-radius:14px;overflow:hidden;">
          <tr>
            <td style="background:#0b2a68;padding:28px 32px;text-align:center;">
              <img
                src="https://static.wixstatic.com/media/2ccb97_745227d9536b452b83a82556e6c5a430~mv2.png"
                alt="Court of Compassion Seal"
                width="96"
                height="96"
                style="display:block;width:96px;height:96px;margin:0 auto 14px auto;border-radius:50%;border:2px solid #d8b24c;background:#ffffff;"
              />
              <div style="font-size:12px;letter-spacing:2px;color:#d8b24c;font-weight:700;margin-bottom:8px;">
                COURT OF COMPASSION
              </div>
              <div style="font-size:26px;line-height:34px;color:#ffffff;font-weight:700;">
                ${isBookStudy
  ? "Book Study Approved"
  : "Court Study Approved"}
              </div>
            </td>
          </tr>

          <tr>
            <td style="padding:0 32px;">
              <div style="height:4px;background:#d8b24c;"></div>
            </td>
          </tr>

          <tr>
            <td style="padding:28px 32px;font-size:15px;line-height:23px;color:#24324a;">
              <p>Dear ${safeOrganizerName},</p>

              <p>
  ${isBookStudy
    ? "Your Court of Compassion Book Study request has been"
    : "Your Court of Compassion Court Study request has been"}
  <strong>approved</strong>.
</p>

            <p>
  ${isBookStudy
    ? `<strong>Study Material:</strong> Emet the Amicus<br />`
    : `<strong>Host Group or Community:</strong> ${safeHostGroupName}<br />`}
  <strong>Approved Session:</strong> ${readableSessionTime}<br />
  <strong>Study Request Reference:</strong> ${escapeHtml(requestId)}
</p>  

              <p>
  ${isBookStudy
    ? "The next step is to connect the Zoom account that will host this Book Study."
    : "The next step is to connect the Zoom account that will host this Court Study."}
</p>

              <p>
  If you are already signed in to Zoom using the email address associated
  with this study request, continue keeping that Zoom account open.
  If you are not already signed in, open Zoom and sign in using the correct
  email address before continuing. Court of Compassion will verify the
  matching Zoom account during authorization.
</p>

              <table role="presentation" cellspacing="0" cellpadding="0" border="0" style="margin:24px 0;">
                <tr>
                  <td style="background:#0b2a68;border-radius:5px;">
                    <a
                      href="${connectZoomUrl}"
                      style="display:inline-block;padding:13px 22px;color:#ffffff;text-decoration:none;font-weight:700;font-size:15px;"
                    >
                     Continue to Zoom 
                    </a>
                  </td>
                </tr>
              </table>

              <p style="margin-top:18px;font-size:13px;color:#667085;">
  ${isBookStudy
    ? `<strong>Important:</strong> If Zoom opens under a different account,
       switch to the correct Zoom account before continuing with authorization.
       Court of Compassion will then create and configure the Book Study meeting.
       You do not need to create the meeting yourself.`
    : `<strong>Important:</strong> Keep the Zoom account you want to use
       signed in while you click Continue to Zoom. Do not switch Zoom accounts
       until Zoom returns you to Court of Compassion. Court of Compassion will
       then create and configure the Court Study meeting in the Zoom account
       you connected. You do not need to create the meeting yourself.`}
</p>

              <hr style="border:0;border-top:1px solid #e5e7eb;margin:26px 0 18px;" />

              <div style="text-align:center;color:#667085;font-size:12px;line-height:19px;">
                <strong style="color:#0b2a68;">Court of Compassion</strong><br />
                Justice • Truth • Social Relevance
              </div>
            </td>
          </tr>
        </table>
      </td>
    </tr>
  </table>
</body>
</html>
`;

  const transporter = nodemailer.createTransport({
  host: "smtp.gmail.com",
  port: 465,
  secure: true,
  auth: {
    user: process.env.GMAIL_USER,
    pass: process.env.GMAIL_APP_PASSWORD,
  },
});
  
  await transporter.sendMail({
    from: `"Court of Compassion" <${process.env.GMAIL_USER}>`,
    to: safeOrganizerEmail,
    subject: isBookStudy
  ? "Book Study Approved — Connect Your Zoom Account"
  : "Court Study Approved — Connect Your Zoom Account",
    text,
    html,
    replyTo: process.env.GMAIL_USER,
  });

  console.log(
  isBookStudy
    ? `✅ Book Study Zoom connection email sent for request ${requestId}`
    : `✅ Court Study Zoom connection email sent for request ${requestId}`
);
}

async function sendCourtStudyPostSurveyInvitations({
  requestId,
}) {
  const courtStudyRequest =
    await prisma.courtStudyRequest.findUnique({
      where: {
        id: requestId,
      },
      include: {
        recording: true,
        courtStudyMeeting: {
          include: {
            courtParticipants: {
              where: {
                status: "REGISTERED",
                postSurveyInvitedAt: null,
              },
              orderBy: {
                registeredAt: "asc",
              },
            },
          },
        },
      },
    });

  if (!courtStudyRequest) {
    throw new Error(
      "Court Study request not found for post-session invitations"
    );
  }

  const meeting = courtStudyRequest.courtStudyMeeting;

  if (!meeting) {
    return {
      sentCount: 0,
      failedCount: 0,
      failedEmails: [],
      skippedReason: "NO_COURT_STUDY_MEETING",
    };
  }

  const participants =
    meeting.courtParticipants || [];

  if (participants.length === 0) {
    return {
      sentCount: 0,
      failedCount: 0,
      failedEmails: [],
      skippedReason: "NO_PENDING_REGISTERED_PARTICIPANTS",
    };
  }

  let selectedRulesSections = [];

  try {
    const rawSelectedRulesSections =
      courtStudyRequest.selectedRulesSections;

    if (Array.isArray(rawSelectedRulesSections)) {
      selectedRulesSections =
        rawSelectedRulesSections;
    } else if (
      typeof rawSelectedRulesSections === "string" &&
      rawSelectedRulesSections.trim()
    ) {
      const parsedSelectedRulesSections =
        JSON.parse(rawSelectedRulesSections);

      selectedRulesSections =
        Array.isArray(parsedSelectedRulesSections)
          ? parsedSelectedRulesSections
          : [parsedSelectedRulesSections];
    }
  } catch (parseError) {
    console.warn(
      "Could not parse selectedRulesSections for post-session invitation:",
      parseError
    );
  }

  const selectedRulesSection =
    selectedRulesSections.find((section) =>
      String(section?.videoUrl || "").trim()
    ) ||
    selectedRulesSections[0] ||
    null;

  const isRulesStudy =
    Boolean(selectedRulesSection);

  const materialTitle = isRulesStudy
    ? [
        selectedRulesSection?.chapterTitle,
        selectedRulesSection?.sectionTitle,
      ]
        .filter(Boolean)
        .join(" — ") ||
      meeting.title ||
      "Court Study"
    : courtStudyRequest.recording?.title ||
      meeting.title ||
      "Court of Compassion Interview";

    const isBookStudy =
    String(courtStudyRequest.studyFocusType || "")
      .trim()
      .toUpperCase() === "BOOK_STUDY";

  const hostGroupName = String(
    isBookStudy
      ? courtStudyRequest.organizerName ||
          "Organizer not specified"
      : courtStudyRequest.hostGroupName ||
          courtStudyRequest.churchName ||
          "Court of Compassion"
  ).trim();

  const hostLabel = isBookStudy
    ? "Book Study Organizer"
    : "Host Group or Community";

  const subject =
    `Post-Session Reflection — ${materialTitle}`;

  let sentCount = 0;
  const failedEmails = [];

  for (const participant of participants) {
    const email = String(
      participant.email || ""
    ).trim();

    if (!email) {
      failedEmails.push("(missing email)");
      continue;
    }

    try {
      const participantName =
        [
          participant.firstName,
          participant.lastName,
        ]
          .filter(Boolean)
          .join(" ")
          .trim() ||
        "Court Study Participant";

      const postSurveyUrl =
        `https://courtofcompassion.com/court-study/post-survey` +
        `?token=${encodeURIComponent(
          participant.invitationToken
        )}`;

      const safePostSurveyUrl =
        safeEmailWebUrl(postSurveyUrl);

      const safeParticipantName =
        safeEmailHtml(participantName);

      const safeHostGroupName =
        safeEmailHtml(hostGroupName);

      const safeMaterialTitle =
        safeEmailHtml(materialTitle);

            const text = [
        `Dear ${participantName},`,
        "",
        isBookStudy
          ? "Thank you for participating in this Court of Compassion Book Study."
          : "Thank you for participating in this Court of Compassion Court Study.",
        "",
        `${hostLabel}: ${hostGroupName}`,
        `${isBookStudy ? "Book Study Material" : "Court Study Material"}: ${materialTitle}`,
        "",
        "You are invited to record your post-session reflection.",
        "",
        "Post-Session Reflection:",
        postSurveyUrl,
        "",
        isBookStudy
          ? "This Book Study includes a post-session reflection only."
          : "Your post-session response is kept separate from any pre-session response so that both can be preserved.",
        "",
        "Court of Compassion",
      ].join("\n");

      const html = `
<!doctype html>
<html lang="en">
<body style="
  margin:0;
  padding:0;
  background:#f7f2e9;
  font-family:Arial,Helvetica,sans-serif;
  color:#172554;
">
  <table
    role="presentation"
    width="100%"
    cellspacing="0"
    cellpadding="0"
    border="0"
    style="background:#f7f2e9;padding:32px 12px;"
  >
    <tr>
      <td align="center">
        <table
          role="presentation"
          width="100%"
          cellspacing="0"
          cellpadding="0"
          border="0"
          style="
            max-width:640px;
            background:#ffffff;
            border:1px solid #e5e7eb;
            border-radius:14px;
            overflow:hidden;
          "
        >
          <tr>
            <td
              align="center"
              style="
                background:#0b2a68;
                padding:24px 32px;
                text-align:center;
              "
            >
              <img
                src="https://static.wixstatic.com/media/2ccb97_745227d9536b452b83a82556e6c5a430~mv2.png"
                alt="Court of Compassion Seal"
                width="84"
                height="84"
                style="
                  display:block;
                  margin:0 auto 14px auto;
                  border-radius:50%;
                  border:2px solid #d8b24c;
                  background:#ffffff;
                "
              >

              <div style="
                font-size:12px;
                letter-spacing:2px;
                color:#d8b24c;
                font-weight:700;
                margin-bottom:8px;
              ">
                COURT OF COMPASSION
              </div>

              <div style="
                font-size:26px;
                line-height:34px;
                color:#ffffff;
                font-weight:700;
              ">
                Post-Session Reflection
              </div>
            </td>
          </tr>

          <tr>
            <td style="
              padding:28px 32px;
              font-size:14px;
              line-height:21px;
            ">
              <p style="margin:0 0 18px 0;">
                Dear ${safeParticipantName},
              </p>

              <p style="margin:0 0 20px 0;">
  ${isBookStudy
    ? "Thank you for participating in this Court of Compassion Book Study."
    : "Thank you for participating in this Court of Compassion Court Study."}
</p>

              <p style="margin:0 0 22px 0;">
                <strong>${hostLabel}:</strong>
                ${safeHostGroupName}
                <br>

                <strong>${isBookStudy ? "Book Study Material" : "Court Study Material"}:</strong>
                ${safeMaterialTitle}
              </p>

              <p style="margin:0 0 20px 0;">
                You are invited to record your
                post-session reflection.
              </p>

              <p style="margin:0 0 20px 0;">
                <a
                  href="${safePostSurveyUrl}"
                  target="_blank"
                  rel="noopener noreferrer"
                  style="
                    display:inline-block;
                    padding:12px 18px;
                    background:#8a6500;
                    color:#ffffff;
                    text-decoration:none;
                    border-radius:4px;
                    font-weight:bold;
                  "
                >
                  Complete Post-Session Reflection
                </a>
              </p>

              <div style="
                padding:13px 14px;
                background:#fff7dd;
                border-left:4px solid #8a6500;
              ">
                ${isBookStudy
  ? "This Book Study includes a post-session reflection only."
  : "Your post-session response is kept separate from any pre-session response so that both can be preserved."}
              </div>
            </td>
          </tr>

          <tr>
            <td style="
              padding:8px 32px 28px 32px;
              text-align:center;
            ">
              <div style="
                border-top:2px solid #d8b24c;
                padding-top:18px;
                font-size:13px;
                font-weight:700;
                color:#0b2a68;
              ">
                Court of Compassion
              </div>

              <div style="
                padding-top:5px;
                font-size:12px;
                color:#6b7280;
              ">
                Truth • Compassion • Social Relevance
              </div>

              <div style="
                padding-top:8px;
                font-size:12px;
              ">
                courtofcompassion.com
              </div>
            </td>
          </tr>
        </table>
      </td>
    </tr>
  </table>
</body>
</html>
      `;

      await sendEmail(
        email,
        subject,
        text,
        html
      );

      await prisma.courtStudyParticipant.update({
        where: {
          id: participant.id,
        },
        data: {
          postSurveyInvitedAt: new Date(),
        },
      });

      sentCount += 1;
    } catch (sendError) {
      console.error(
        "❌ Court Study post-session invitation failed:",
        email,
        sendError
      );

      failedEmails.push(email);
    }
  }

  return {
    sentCount,
    failedCount: failedEmails.length,
    failedEmails,
    skippedReason: null,
  };
}

// =====================================================
// Admin: update Court Study request status
// =====================================================
app.patch(
  "/api/court-study-requests/:id/status",
  requireAdminToken,
  async (req, res) => {
    try {
      const requestId = String(req.params.id || "").trim();

      const requestedStatus = req.body?.status
        ? String(req.body.status).trim().toUpperCase()
        : "";

      if (!requestId) {
        return res.status(400).json({
          success: false,
          error: "Court Study request ID is required",
        });
      }

      const allowedStatuses = new Set([
  "PENDING",
  "APPROVED",
  "AWAITING_MEETING_DETAILS",
  "MEETING_DETAILS_SUBMITTED",
  "MEETING_APPROVED",
  "DECLINED",
  "SCHEDULED",
  "COMPLETED",
  "CANCELLED",
]);

      if (!allowedStatuses.has(requestedStatus)) {
        return res.status(400).json({
          success: false,
        error:
  "Status must be PENDING, APPROVED, AWAITING_MEETING_DETAILS, MEETING_DETAILS_SUBMITTED, MEETING_APPROVED, DECLINED, SCHEDULED, COMPLETED, or CANCELLED",  
        });
      }

      const existingRequest =
        await prisma.courtStudyRequest.findUnique({
          where: {
            id: requestId,
          },
         include: {
  recording: true,
  campaign: true,
  courtStudyMeeting: {
    select: {
      scheduledEnd: true,
    },
  },
}, 
        });

      if (!existingRequest) {
        return res.status(404).json({
          success: false,
          error: "Court Study request not found",
        });
      }

      // Book Study: prevent completion before the scheduled end.
if (
  requestedStatus === "COMPLETED" &&
  String(existingRequest.studyFocusType || "")
    .trim()
    .toUpperCase() === "BOOK_STUDY"
) {
  const scheduledEnd =
    existingRequest.courtStudyMeeting?.scheduledEnd;

  const scheduledEndMs = scheduledEnd
    ? new Date(scheduledEnd).getTime()
    : NaN;

  if (!Number.isFinite(scheduledEndMs)) {
    return res.status(400).json({
      success: false,
      error:
        "Book Study cannot be completed without a valid scheduled end time.",
    });
  }

  if (Date.now() < scheduledEndMs) {
    return res.status(409).json({
      success: false,
      error:
        "Book Study cannot be marked completed before the scheduled session end time.",
    });
  }
}
      
      const updatedRequest =
        await prisma.courtStudyRequest.update({
          where: {
            id: requestId,
          },
          data: {
            status: requestedStatus,
          },
          include: {
            recording: {
              select: {
                id: true,
                title: true,
                speakerName: true,
                organizationName: true,
                recordingUrl: true,
                status: true,
              },
            },

            campaign: {
              select: {
                id: true,
                guestName: true,
                guestEmail: true,
                organizationName: true,
                status: true,
                sentAt: true,
                expiresAt: true,
              },
            },
          },
        });

let zoomConnectionEmailSent = false;
let zoomConnectionEmailError = null;

let postSurveyInvitationResult = null;
let postSurveyInvitationError = null;

if (
  requestedStatus === "APPROVED" &&
  String(existingRequest.meetingFormat || "")
    .trim()
    .toUpperCase() === "COMMUNITY_HOSTED" &&
  String(existingRequest.status || "")
    .trim()
    .toUpperCase() !== "APPROVED"
) {
  try {
    await sendCommunityHostedZoomApprovalEmail({
      requestId,
      organizerName:
        existingRequest.organizerName ||
        existingRequest.pastorName ||
        "",
      organizerEmail:
        existingRequest.organizerEmail ||
        existingRequest.pastorEmail ||
        "",
      hostGroupName:
        existingRequest.hostGroupName ||
        existingRequest.churchName ||
        "",
      preferredStart: existingRequest.preferredStart,
      timezone: existingRequest.timezone,
    });

    zoomConnectionEmailSent = true;
  } catch (emailError) {
    zoomConnectionEmailError = String(
      emailError?.message || emailError
    );

    console.error(
      "❌ COURT STUDY ZOOM APPROVAL EMAIL FAILED:",
      requestId,
      emailError
    );
  }
}

  if (requestedStatus === "COMPLETED") {
  try {
    postSurveyInvitationResult =
      await sendCourtStudyPostSurveyInvitations({
        requestId,
      });

    console.log(
      "✅ COURT STUDY POST-SESSION INVITATIONS PROCESSED:",
      requestId,
      postSurveyInvitationResult
    );
  } catch (emailError) {
    postSurveyInvitationError = String(
      emailError?.message || emailError
    );

    console.error(
      "❌ COURT STUDY POST-SESSION INVITATIONS FAILED:",
      requestId,
      emailError
    );
  }
}
      
    return res.status(200).json({
  success: true,
  message: `Court Study request status changed to ${requestedStatus}`,
  request: updatedRequest,
  zoomConnectionEmailSent,
  zoomConnectionEmailError,
  postSurveyInvitationResult,
  postSurveyInvitationError,
});
    
    } catch (err) {
      console.error(
        "❌ PATCH /api/court-study-requests/:id/status error:",
        err
      );

      return res.status(500).json({
        success: false,
        error: String(err),
      });
    }
  }
);

// =====================================================
// Admin: schedule an approved Court Study request
// =====================================================
async function scheduleCourtStudyInternal({
  requestId,
  scheduledStart,
  scheduledEnd,
  timezone,
  title,
  description,
  durationOverride,
}) {
  if (!requestId) {
    return {
      success: false,
      statusCode: 400,
      error: "Court Study request ID is required",
    };
  }

  if (!scheduledStart || !scheduledEnd || !timezone) {
    return {
      success: false,
      statusCode: 400,
      error:
        "scheduledStart, scheduledEnd, and timezone are required",
    };
  }

  const parsedStart = parseDateTimeInTimeZone(
    scheduledStart,
    timezone
  );

  const parsedEnd = parseDateTimeInTimeZone(
    scheduledEnd,
    timezone
  );

  if (Number.isNaN(parsedStart.getTime())) {
    return {
      success: false,
      statusCode: 400,
      error: "scheduledStart is not a valid date and time",
    };
  }

  if (Number.isNaN(parsedEnd.getTime())) {
    return {
      success: false,
      statusCode: 400,
      error: "scheduledEnd is not a valid date and time",
    };
  }

  if (parsedEnd.getTime() <= parsedStart.getTime()) {
    return {
      success: false,
      statusCode: 400,
      error: "scheduledEnd must be later than scheduledStart",
    };
  }

  const normalizedTimezone = String(timezone).trim();

  try {
    new Intl.DateTimeFormat("en-US", {
      timeZone: normalizedTimezone,
    }).format(parsedStart);
  } catch {
    return {
      success: false,
      statusCode: 400,
      error: "timezone must be a valid IANA timezone",
    };
  }

  const courtStudyRequest =
    await prisma.courtStudyRequest.findUnique({
      where: {
        id: requestId,
      },
      include: {
        recording: true,
        campaign: true,
        courtStudyMeeting: true,
      },
    });

  if (!courtStudyRequest) {
    return {
      success: false,
      statusCode: 404,
      error: "Court Study request not found",
    };
  }

  const isCommunityHostedRequest =
    courtStudyRequest.meetingFormat === "COMMUNITY_HOSTED";
  let scheduleDurationMinutes = null;

  if (isCommunityHostedRequest) {
    try {
      scheduleDurationMinutes =
        resolveCourtStudyScheduleDuration(
          courtStudyRequest,
          durationOverride
        );

      if (
        getScheduledDurationMinutes(
          parsedStart,
          parsedEnd
        ) !== scheduleDurationMinutes
      ) {
        return {
          success: false,
          statusCode: 400,
          error:
            `This community-hosted study must be scheduled for ${scheduleDurationMinutes} minutes.`,
        };
      }
    } catch (durationError) {
      return {
        success: false,
        statusCode: 400,
        error: durationError.message,
      };
    }
  } else if (durationOverride !== undefined) {
    return {
      success: false,
      statusCode: 400,
      error:
        "A Zoom Basic duration override is only valid for a community-hosted study.",
    };
  }

  const existingMeeting =
    courtStudyRequest.courtStudyMeeting;
  const isMatchingScheduledMeeting = (meeting, requestStatus) =>
    Boolean(
      meeting &&
      ["SCHEDULED", "SESSION_READY"].includes(
        requestStatus
      ) &&
      ["SCHEDULED", "CREATING", "FAILED"].includes(
        meeting.status
      ) &&
      new Date(meeting.scheduledStart).getTime() ===
        parsedStart.getTime() &&
      new Date(meeting.scheduledEnd).getTime() ===
        parsedEnd.getTime() &&
      String(meeting.timezone || "").trim() ===
        normalizedTimezone
    );

  if (existingMeeting) {
    if (
      isMatchingScheduledMeeting(
        existingMeeting,
        courtStudyRequest.status
      )
    ) {
      return {
        success: true,
        statusCode: 200,
        message: "Court Study session is already scheduled",
        meeting: existingMeeting,
        request: courtStudyRequest,
        idempotent: true,
      };
    }

    return {
      success: false,
      statusCode: 409,
      error:
        "A Court Study meeting has already been created for this request",
      meeting: existingMeeting,
    };
  }

  const canScheduleCourtStudy =
    courtStudyRequest.status === "APPROVED" ||
    (
      isCommunityHostedRequest &&
      courtStudyRequest.status === "ZOOM_CONNECTED"
    );

  if (!canScheduleCourtStudy) {
    return {
      success: false,
      statusCode: 409,
      error:
        "The Court Study request is not in an eligible scheduling state",
    };
  }

  const isRulesStudy =
    courtStudyRequest.studyFocusType === "RULES_OF_PROCEDURE";

  const isBookStudy =
  courtStudyRequest.studyFocusType === "BOOK_STUDY";

  const organizerDisplayName =
    courtStudyRequest.organizerName ||
    courtStudyRequest.pastorName ||
    "Court Study organizer";

  const hostDisplayName =
    courtStudyRequest.hostGroupName ||
    courtStudyRequest.churchName ||
    "host group";

  const studyMaterialTitle = isRulesStudy
  ? "Rules of Court Procedure"
  : isBookStudy
    ? [
        "Emet the Amicus",
        courtStudyRequest.bookPartNumber
          ? `Part ${courtStudyRequest.bookPartNumber}`
          : null,
        courtStudyRequest.bookPartTitle || null,
        courtStudyRequest.bookChapterNumber
          ? `Chapter ${courtStudyRequest.bookChapterNumber}`
          : null,
      ]
        .filter(Boolean)
        .join(" — ")
    : courtStudyRequest.recording?.title ||
      "Court of Compassion Interview";

  const meetingTitle =
    title && String(title).trim()
      ? String(title).trim()

   : isBookStudy
  ? `Book Study - ${studyMaterialTitle}`
  : `Court Study - ${studyMaterialTitle}`; 

  const meetingDescription =
  description && String(description).trim()
    ? String(description).trim()
    : isRulesStudy
      ? `Court Study session requested by ${organizerDisplayName} of ${hostDisplayName}, based on the Rules of Court Procedure.`
      : isBookStudy
        ? `Book Study session requested by ${organizerDisplayName}, based on the selected excerpt from Emet the Amicus.`
        : `Court Study session requested by ${organizerDisplayName} of ${hostDisplayName}, based on the recorded interview "${studyMaterialTitle}".`;

  let result;

  try {
    result = await prisma.$transaction(async (tx) => {
      const meeting =
        await createCourtStudyMeetingWithClaim({
          claim: () =>
            tx.courtStudyRequest.updateMany({
              where: {
                id: courtStudyRequest.id,
                status: courtStudyRequest.status,
                meetingFormat:
                  courtStudyRequest.meetingFormat,
                organizerEmail:
                  courtStudyRequest.organizerEmail,
                zoomOAuthEnvironment:
                  courtStudyRequest.zoomOAuthEnvironment,
                studyFocusType:
                  courtStudyRequest.studyFocusType,
                durationMinutes:
                  courtStudyRequest.durationMinutes,
                preferredStart:
                  courtStudyRequest.preferredStart,
                timezone: courtStudyRequest.timezone,
                zoomOAuthEnvironment:
                  courtStudyRequest.zoomOAuthEnvironment,
                courtStudyMeeting: {
                  is: null,
                },
              },
              data: {
                status: "SCHEDULED",
                ...(isCommunityHostedRequest
                  ? {
                      durationMinutes:
                        scheduleDurationMinutes,
                    }
                  : {}),
              },
            }),
          createMeeting: () =>
            tx.courtStudyMeeting.create({
              data: {
                courtStudyRequestId:
                  courtStudyRequest.id,
                churchContactId: null,
                timeSlotId: null,
                title: meetingTitle,
                description: meetingDescription,
                discussionType: isRulesStudy
                  ? "RULES_OF_PROCEDURE"
                  : isBookStudy
                    ? "BOOK_STUDY"
                    : "INTERVIEW_RECORDING",
                selectedChapter: null,
                selectedSection: null,
                selectedRecordingId:
                  isRulesStudy || isBookStudy
                    ? null
                    : courtStudyRequest.recordingId,
                scheduledStart: parsedStart,
                scheduledEnd: parsedEnd,
                timezone: normalizedTimezone,
                zoomMeetingId: null,
                zoomRegistrationUrl: null,
                zoomJoinUrl: null,
                status: "SCHEDULED",
              },
            }),
      });

      const updatedRequest =
        await tx.courtStudyRequest.findUnique({
          where: {
            id: courtStudyRequest.id,
          },
        });

      return {
        meeting,
        request: updatedRequest,
      };
    });
  } catch (error) {
    if (
      error?.code !== "COURT_STUDY_SCHEDULE_CLAIM_LOST" &&
      error?.code !== "P2002"
    ) {
      throw error;
    }

    const latestRequest =
      await prisma.courtStudyRequest.findUnique({
        where: {
          id: courtStudyRequest.id,
        },
        include: {
          courtStudyMeeting: true,
        },
      });

    if (
      latestRequest?.courtStudyMeeting &&
      isMatchingScheduledMeeting(
        latestRequest.courtStudyMeeting,
        latestRequest.status
      )
    ) {
      return {
        success: true,
        statusCode: 200,
        message: "Court Study session is already scheduled",
        meeting: latestRequest.courtStudyMeeting,
        request: latestRequest,
        idempotent: true,
      };
    }

    return {
      success: false,
      statusCode: 409,
      error:
        "Another scheduling operation changed this Court Study request. Review the existing schedule before retrying.",
    };
  }

  return {
    success: true,
    statusCode: 201,
    message: "Court Study session scheduled successfully",
    meeting: result.meeting,
    request: result.request,
  };
}

app.post(
  "/api/court-study-requests/:id/schedule",
  requireAdminToken,
  withCourtStudyWorkflowGate(async (req, res) => {
    try {
      const requestId = String(
        req.params.id || ""
      ).trim();

      const {
        scheduledStart,
        scheduledEnd,
        timezone,
        title,
        description,
      } = req.body || {};

      const result =
        await scheduleCourtStudyInternal({
          requestId,
          scheduledStart,
          scheduledEnd,
          timezone,
          title,
          description,
        });

      const {
        statusCode,
        ...responseBody
      } = result;

      return res
        .status(statusCode)
        .json(responseBody);
    } catch (err) {
      console.error(
        "❌ POST /api/court-study-requests/:id/schedule error:",
        err
      );

      return res.status(500).json({
        success: false,
        error: String(err),
      });
    }
  }
  )
);


// ==========================================================
// Create the Court Study Zoom meeting using the appropriate
// host Zoom account
// ==========================================================
async function createCourtStudyZoomInternal({
  requestId,
}) {
  let claimedMeetingId = null;
  let zoomRequestDispatched = false;
  let zoomApprovalType = 0;

  try {
    requestId = String(requestId || "").trim();

    if (!requestId) {
      return {
        statusCode: 400,
        responseBody: {
          success: false,
          error: "Court Study request ID is required",
        },
      };
    }

    const courtStudyRequest =
      await prisma.courtStudyRequest.findUnique({
        where: {
          id: requestId,
        },
        include: {
          recording: true,
          campaign: true,
          courtStudyMeeting: true,
        },
      });

    if (!courtStudyRequest) {
      return {
        statusCode: 404,
        responseBody: {
          success: false,
          error: "Court Study request not found",
        },
      };
    }

    const meeting = courtStudyRequest.courtStudyMeeting;

    if (!meeting) {
      return {
        statusCode: 404,
        responseBody: {
          success: false,
          error:
            "No scheduled Court Study meeting was found for this request",
        },
      };
    }

    const creationDisposition =
      resolveZoomCreationDisposition({
        requestStatus: courtStudyRequest.status,
        meetingStatus: meeting.status,
        zoomMeetingId: meeting.zoomMeetingId,
        zoomJoinUrl: meeting.zoomJoinUrl,
        zoomRegistrationUrl:
          meeting.zoomRegistrationUrl,
      });

    if (creationDisposition === "EXISTS") {
      return {
        statusCode: 200,
        responseBody: {
          success: true,
          message:
            "The existing Zoom meeting was reused",
          meeting,
          idempotent: true,
        },
      };
    }

    if (courtStudyRequest.status !== "SCHEDULED") {
      return {
        statusCode: 409,
        responseBody: {
          success: false,
          error:
            "The Court Study request must be SCHEDULED before creating its Zoom meeting",
        },
      };
    }

    if (
      creationDisposition ===
      "IN_PROGRESS_OR_RECONCILIATION_REQUIRED"
    ) {
      return {
        statusCode: 409,
        responseBody: {
          success: false,
          error:
            "Zoom creation is already in progress or its outcome requires reconciliation. Do not retry Zoom creation; reconcile the meeting before continuing.",
          reconciliationRequired: true,
        },
      };
    }

    if (creationDisposition !== "CLAIM") {
      return {
        statusCode: 409,
        responseBody: {
          success: false,
          error:
            "This Court Study meeting is not in a state that permits Zoom creation.",
        },
      };
    }

    const meetingFormat = courtStudyRequest.meetingFormat;

    if (
      meetingFormat !== "COURT_HOSTED" &&
      meetingFormat !== "PASTOR_HOSTED" &&
      meetingFormat !== "COMMUNITY_HOSTED" &&
      meetingFormat !== "HYBRID"
    ) {
      return {
        statusCode: 400,
        responseBody: {
          success: false,
          error:
            meetingFormat === "IN_PERSON"
              ? "This is an in-person Court Study request and does not require a Zoom meeting"
              : "This Court Study hosting mode is not supported for Zoom creation",
        },
      };
    }

    const scheduledStart = new Date(
      meeting.scheduledStart
    );
    if (meetingFormat !== "COMMUNITY_HOSTED") {
      getScheduledDurationMinutes(
        meeting.scheduledStart,
        meeting.scheduledEnd
      );
    }
    const scheduledEnd = new Date(
      meeting.scheduledEnd
    );

    let durationMinutes;
    let communityZoomSchedule = null;

    try {
      durationMinutes = getScheduledDurationMinutes(
        scheduledStart,
        scheduledEnd
      );
      if (meetingFormat === "COMMUNITY_HOSTED") {
        communityZoomSchedule = createCommunityStudyZoomSchedule(
          scheduledStart,
          durationMinutes,
          meeting.timezone || "America/Los_Angeles"
        );
      }
    } catch (durationError) {
      if (meetingFormat === "COMMUNITY_HOSTED") {
        logCourtStudySchedulingDiagnostic({
          requestId,
          stage: "zoom_creation",
          classification: "INVALID_OUTBOUND_SCHEDULE",
          expectedStart: Number.isFinite(scheduledStart.getTime())
            ? scheduledStart.toISOString() : null,
        });
      }
      return {
        statusCode: 409,
        responseBody: {
          success: false,
          error: durationError.message,
          noMeetingCreated: true,
        },
      };
    }

    if (courtStudyRequest.meetingFormat === "COMMUNITY_HOSTED") {
      let intendedDurationMinutes;

      try {
        intendedDurationMinutes =
          resolveCommunityHostedStudyDuration(
            courtStudyRequest
          );
      } catch (durationError) {
        logCourtStudySchedulingDiagnostic({
          requestId,
          stage: "zoom_creation",
          classification: "INVALID_OUTBOUND_SCHEDULE",
          expectedStart: scheduledStart.toISOString(),
          expectedDuration: durationMinutes,
        });
        return {
          statusCode: 409,
          responseBody: {
            success: false,
            error: durationError.message,
          },
        };
      }

      if (
        durationMinutes !== intendedDurationMinutes &&
        !(
          durationMinutes === 40 &&
          intendedDurationMinutes > 40
        )
      ) {
        logCourtStudySchedulingDiagnostic({
          requestId,
          stage: "zoom_creation",
          classification: "INVALID_OUTBOUND_SCHEDULE",
          expectedStart: scheduledStart.toISOString(),
          expectedDuration: durationMinutes,
        });
        return {
          statusCode: 409,
          responseBody: {
            success: false,
            error:
              "The scheduled meeting duration does not match the approved study duration.",
          },
        };
      }
    }

    const creationClaim =
      await prisma.courtStudyMeeting.updateMany({
        where: {
          id: meeting.id,
          courtStudyRequestId: requestId,
          status: meeting.status,
          zoomMeetingId: null,
          zoomJoinUrl: null,
          zoomRegistrationUrl: null,
          courtStudyRequest: {
            is: {
              id: requestId,
              status: "SCHEDULED",
            },
          },
        },
        data: {
          status: "CREATING",
        },
      });

    if (creationClaim.count !== 1) {
      const currentMeeting =
        await prisma.courtStudyMeeting.findUnique({
          where: {
            id: meeting.id,
          },
        });
      const currentRequestStatus =
        await prisma.courtStudyRequest.findUnique({
          where: {
            id: requestId,
          },
          select: {
            status: true,
          },
        });
      const currentDisposition =
        resolveZoomCreationDisposition({
          requestStatus: currentRequestStatus?.status,
          meetingStatus: currentMeeting?.status,
          zoomMeetingId: currentMeeting?.zoomMeetingId,
          zoomJoinUrl: currentMeeting?.zoomJoinUrl,
          zoomRegistrationUrl:
            currentMeeting?.zoomRegistrationUrl,
        });

      if (currentDisposition === "EXISTS") {
        return {
          statusCode: 200,
          responseBody: {
            success: true,
            message: "The existing Zoom meeting was reused",
            meeting: currentMeeting,
            idempotent: true,
          },
        };
      }

      return {
        statusCode: 409,
        responseBody: {
          success: false,
          error:
            currentDisposition ===
            "IN_PROGRESS_OR_RECONCILIATION_REQUIRED"
              ? "Zoom creation is already in progress or requires reconciliation. Do not retry Zoom creation."
              : "Another operation changed the scheduled meeting. Review it before retrying.",
          reconciliationRequired:
            currentDisposition ===
            "IN_PROGRESS_OR_RECONCILIATION_REQUIRED",
        },
      };
    }

    claimedMeetingId = meeting.id;

    let accessToken;

    if (
      courtStudyRequest.meetingFormat ===
      "COMMUNITY_HOSTED"
    ) {
      accessToken =
  await getCourtStudyHostZoomAccessToken({
    organizerEmail: String(
      courtStudyRequest.organizerEmail || ""
    )
      .trim()
      .toLowerCase(),
    oauthEnvironment:
      courtStudyRequest.zoomOAuthEnvironment ||
      "PRODUCTION",
  });
    } else {
      accessToken = await getS2SAccessToken();
    }

    if (
      courtStudyRequest.meetingFormat ===
      "COMMUNITY_HOSTED"
    ) {
      const zoomUserResponse = await fetch(
        "https://api.zoom.us/v2/users/me",
        {
          headers: {
            Authorization: `Bearer ${accessToken}`,
          },
        }
      );
      const zoomUser = await zoomUserResponse
        .json()
        .catch(() => ({}));

      if (
        !zoomUserResponse.ok ||
        !zoomUser.id ||
        normalizeZoomIdentityEmail(zoomUser.email) !==
          normalizeZoomIdentityEmail(
            courtStudyRequest.organizerEmail
          )
      ) {
        const error = new Error(
          "The connected Zoom account could not be verified against this study organizer."
        );
        error.statusCode = 409;
        throw error;
      }

      const zoomAccountType =
        classifyZoomAccountType(zoomUser.type);

      if (
        zoomAccountType === "UNKNOWN" ||
        (
          zoomAccountType === "BASIC" &&
          durationMinutes > 40
        )
      ) {
        const error = new Error(
          zoomAccountType === "UNKNOWN"
            ? "The Zoom account type is unknown; no meeting was created."
            : "This verified Zoom Basic account must use the 40-minute duration choice before meeting creation."
        );
        error.statusCode = 409;
        throw error;
      }

      if (zoomAccountType === "PAID") {
        zoomApprovalType = 2;
      }
    }

    const zoomTimeZone =
      meeting.timezone || "America/Los_Angeles";

    new Intl.DateTimeFormat("en-US", {
      timeZone: zoomTimeZone,
    }).format(scheduledStart);

    const zoomPayload = {
      topic: meeting.title,
      type: 2,
      ...(communityZoomSchedule || {
        start_time: scheduledStart.toISOString(),
        duration: durationMinutes,
        timezone: zoomTimeZone,
      }),
      agenda:
        meeting.description ||
        `Court Study session based on the recorded interview "${
          courtStudyRequest.recording?.title ||
          "Court of Compassion Interview"
        }".`,

      settings: {
        join_before_host: false,
        waiting_room: true,
        approval_type: zoomApprovalType,
        meeting_authentication: false,
        mute_upon_entry: true,
        participant_video: true,
        host_video: true,
        auto_recording: "cloud",
      },
    };

    const reportZoomFailure = (classification, extra = {}) => {
      if (communityZoomSchedule) {
        logCourtStudySchedulingDiagnostic({
          requestId,
          stage: "zoom_creation",
          classification,
          expectedStart: scheduledStart.toISOString(),
          expectedDuration: durationMinutes,
          ...extra,
        });
      }
    };

    let updatedMeeting = null;
    const creationOperation =
      await runZoomCreationWithClaim({
        claim: async () => true,
        create: async (markDispatched) => {
          zoomRequestDispatched = true;
          markDispatched();

          let zoomResponse;
          try {
            zoomResponse = await fetch(
              "https://api.zoom.us/v2/users/me/meetings",
              {
                method: "POST",
                headers: {
                  Authorization: `Bearer ${accessToken}`,
                  "Content-Type": "application/json",
                },
                body: JSON.stringify(zoomPayload),
              }
            );
          } catch (error) {
            reportZoomFailure("ZOOM_TRANSPORT_FAILURE");
            throw error;
          }
          let zoomData;
          try {
            zoomData = await zoomResponse.json();
          } catch {
            reportZoomFailure("ZOOM_RESPONSE_INVALID_JSON", {
              httpStatus: zoomResponse.status,
            });
            zoomData = {};
          }
          if (!zoomData || typeof zoomData !== "object" || Array.isArray(zoomData)) {
            zoomData = {};
          }

          if (!zoomResponse.ok) {
            const isDefinitiveRejection =
              zoomResponse.status >= 400 &&
              zoomResponse.status < 500 &&
              zoomResponse.status !== 408 &&
              zoomResponse.status !== 409;

            reportZoomFailure(
              isDefinitiveRejection
                ? "ZOOM_REQUEST_REJECTED"
                : "ZOOM_REQUEST_UNCERTAIN",
              { httpStatus: zoomResponse.status }
            );
            return {
              success: false,
              definitive: isDefinitiveRejection,
              statusCode: zoomResponse.status,
              error:
                zoomData.message ||
                zoomData.reason ||
                "Zoom could not create the Court Study meeting",
            };
          }

          if (!zoomData.id || !zoomData.join_url) {
            reportZoomFailure("ZOOM_RESPONSE_INCOMPLETE", {
              httpStatus: zoomResponse.status,
              returnedStart: zoomData.start_time,
              returnedDuration: zoomData.duration,
            });
            return {
              success: false,
              definitive: false,
              statusCode: 502,
              error:
                "Zoom returned an incomplete response. The meeting may exist; reconciliation is required before retrying.",
            };
          }

          return {
            success: true,
            value: { zoomData },
          };
        },
        persist: async ({ zoomData }) => {
          if (communityZoomSchedule) {
            const verification = verifyZoomCreatedSchedule({
              scheduledStart,
              durationMinutes,
              zoomStartTime: zoomData.start_time,
              zoomDuration: zoomData.duration,
            });
            if (!verification.valid) {
              reportZoomFailure(verification.classification, {
                returnedStart: verification.returnedStart,
                returnedDuration: verification.returnedDuration,
              });
              throw new Error(
                "Zoom meeting schedule could not be verified; reconciliation is required."
              );
            }
          } else if (zoomData.start_time) {
            const zoomStartText = String(
              zoomData.start_time
            ).trim();
            const hasExplicitOffset =
              /(?:Z|[+-]\d{2}:\d{2})$/i.test(
                zoomStartText
              );
            const zoomStartTime = hasExplicitOffset
              ? new Date(zoomStartText)
              : null;

            if (
              !zoomStartTime ||
              Number.isNaN(zoomStartTime.getTime()) ||
              zoomStartTime.getTime() !==
                scheduledStart.getTime()
            ) {
              throw new Error(
                "Zoom returned an ambiguous or different start time; reconcile the created meeting before retrying."
              );
            }
          }

          if (
            !communityZoomSchedule &&
            zoomData.duration !== undefined &&
            Number(zoomData.duration) !== durationMinutes
          ) {
            throw new Error(
              "Zoom returned a duration different from the scheduled duration; reconcile the created meeting before retrying."
            );
          }

          try {
            const meetingUpdate =
              await prisma.courtStudyMeeting.updateMany({
                where: {
                  id: meeting.id,
                  courtStudyRequestId: requestId,
                  status: "CREATING",
                  zoomMeetingId: null,
                  courtStudyRequest: {
                    is: {
                      id: requestId,
                      status: "SCHEDULED",
                    },
                  },
                },
                data: {
                  zoomMeetingId: String(zoomData.id),
                  zoomRegistrationUrl:
                    zoomData.registration_url || null,
                  zoomJoinUrl: zoomData.join_url,
                  zoomPasscode:
                    zoomData.password || null,
                  scheduledStart,
                  scheduledEnd,
                  status: "SCHEDULED",
                },
              });

            if (meetingUpdate.count !== 1) {
              throw new Error(
                "Zoom created a meeting, but its details could not be saved to the scheduled record."
              );
            }

            updatedMeeting =
              await prisma.courtStudyMeeting.findUnique({
                where: {
                  id: meeting.id,
                },
              });

            if (!updatedMeeting) {
              throw new Error(
                "Zoom meeting details were saved but could not be reloaded for confirmation."
              );
            }
          } catch (error) {
            reportZoomFailure("DATABASE_PERSISTENCE_FAILURE", {
              returnedStart: zoomData.start_time,
              returnedDuration: zoomData.duration,
            });
            throw error;
          }
        },
        release: async () => {
          const releaseResult =
            await prisma.courtStudyMeeting.updateMany({
              where: {
                id: meeting.id,
                status: "CREATING",
                zoomMeetingId: null,
              },
              data: {
                status: "SCHEDULED",
              },
            });

          if (releaseResult.count !== 1) {
            throw new Error(
              "Unable to release the unsubmitted Zoom creation claim."
            );
          }

          claimedMeetingId = null;
        },
        markDefinitiveFailure: async () => {
          const failedResult =
            await prisma.courtStudyMeeting.updateMany({
              where: {
                id: meeting.id,
                status: "CREATING",
                zoomMeetingId: null,
              },
              data: {
                status: "FAILED",
              },
            });

          if (failedResult.count !== 1) {
            throw new Error(
              "Zoom definitively rejected meeting creation, but the failure state could not be saved."
            );
          }

          claimedMeetingId = null;
        },
      });

    claimedMeetingId = null;

    if (creationOperation.state === "CREATED") {
      const zoomData = creationOperation.value.zoomData;

      return {
        statusCode: 201,
        responseBody: {
          success: true,
          message:
            "Court Study Zoom meeting created successfully",
          meeting: updatedMeeting,
          zoom: {
            id: String(zoomData.id),
            joinUrl: zoomData.join_url,
            registrationUrl:
              zoomData.registration_url || null,
            startTime: scheduledStart.toISOString(),
            duration: durationMinutes,
            timezone: zoomTimeZone,
          },
        },
      };
    }

    if (creationOperation.state === "DEFINITIVE_FAILURE") {
      return {
        statusCode:
          creationOperation.result.statusCode || 502,
        responseBody: {
          success: false,
          error:
            creationOperation.result.error ||
            "Zoom definitively rejected meeting creation. The scheduled record can be retried.",
          retryable: true,
          noMeetingCreated: true,
        },
      };
    }

    if (
      creationOperation.state === "PREPARATION_FAILED"
    ) {
      return {
        statusCode:
          creationOperation.result?.statusCode ||
          creationOperation.error?.statusCode ||
          502,
        responseBody: {
          success: false,
          error:
            creationOperation.result?.error ||
            creationOperation.error?.message ||
            "Zoom creation could not be prepared. No meeting request was sent.",
          retryable: true,
          noMeetingCreated: true,
        },
      };
    }

    return {
      statusCode: 502,
      responseBody: {
        success: false,
        error:
          "Zoom creation may have succeeded but its outcome could not be confirmed or saved. Do not retry creation. Reconcile the Zoom account and save the existing meeting through the administrator manual-zoom recovery route.",
        reconciliationRequired: true,
      },
    };
  } catch (err) {
    if (claimedMeetingId && !zoomRequestDispatched) {
      try {
        await prisma.courtStudyMeeting.updateMany({
          where: {
            id: claimedMeetingId,
            status: "CREATING",
            zoomMeetingId: null,
          },
          data: {
            status: "SCHEDULED",
          },
        });
      } catch (releaseError) {
        console.error(
          "Court Study Zoom creation claim release failed",
          {
            requestId,
            stage: "zoom_creation_claim_release",
            code:
              releaseError?.code ||
              "CLAIM_RELEASE_FAILED",
          }
        );
      }
    }

    console.error("Court Study Zoom creation failed", {
      requestId: requestId || null,
      stage: "zoom_creation",
      statusCode: err.statusCode || null,
      code: err.code || "ZOOM_CREATION_FAILED",
    });

    return {
      statusCode: err.statusCode || 500,
      responseBody: {
        success: false,
        error: err.message || String(err),
        noMeetingCreated: !zoomRequestDispatched,
      },
    };
  }
}


// ==========================================================
// Admin route: manually create the Zoom meeting
// ==========================================================
app.post(
  "/api/court-study-requests/:id/create-zoom",
  requireAdminToken,
  withCourtStudyWorkflowGate(async (req, res) => {
    const result =
      await createCourtStudyZoomInternal({
        requestId: req.params.id,
      });

    const {
      statusCode,
      responseBody,
    } = result;

    return res
      .status(statusCode)
      .json(responseBody);
  }
  )
);
// ==================================================
// Admin: preview the pastor Court Study invitation
// package before sending
// ==================================================
app.get(
  "/api/court-study-requests/:id/invitation-preview",
  requireAdminToken,
  async (req, res) => {
    try {
      const requestId = String(req.params.id || "").trim();

      if (!requestId) {
        return res.status(400).json({
          success: false,
          error: "Court Study request ID is required",
        });
      }

      const courtStudyRequest =
        await prisma.courtStudyRequest.findUnique({
          where: {
            id: requestId,
          },
          include: {
            recording: true,
            courtStudyMeeting: true,
          },
        });

      if (!courtStudyRequest) {
        return res.status(404).json({
          success: false,
          error: "Court Study request not found",
        });
      }

      const meeting = courtStudyRequest.courtStudyMeeting;
      const recording = courtStudyRequest.recording;

      if (!meeting) {
        return res.status(400).json({
          success: false,
          error:
            "This Court Study request does not have a scheduled meeting",
        });
      }

      let selectedRulesSections = [];

try {
  const rawSelectedRulesSections =
    courtStudyRequest.selectedRulesSections;

  if (Array.isArray(rawSelectedRulesSections)) {
    selectedRulesSections = rawSelectedRulesSections;
  } else if (
    typeof rawSelectedRulesSections === "string" &&
    rawSelectedRulesSections.trim()
  ) {
    const parsedSelectedRulesSections =
      JSON.parse(rawSelectedRulesSections);

    selectedRulesSections = Array.isArray(
      parsedSelectedRulesSections
    )
      ? parsedSelectedRulesSections
      : [parsedSelectedRulesSections];
  }
} catch (parseError) {
  console.warn(
    "Could not parse selectedRulesSections for invitation preview:",
    parseError
  );
}

const selectedRulesSection =
  selectedRulesSections.find((section) =>
    String(section?.videoUrl || "").trim()
  ) ||
  selectedRulesSections[0] ||
  null;

const rulesVideoUrl = String(
  selectedRulesSection?.videoUrl || ""
).trim();

const interviewRecordingUrl = String(
  recording?.recordingUrl || ""
).trim();

const isRulesStudy = Boolean(selectedRulesSection);

const recordingUrl = isRulesStudy
  ? rulesVideoUrl
  : interviewRecordingUrl;

const podcastUrl = isRulesStudy
  ? ""
  : String(recording?.podcastUrl || "").trim();

const registrationUrl = String(
  meeting.zoomRegistrationUrl || ""
).trim();

const missingFields = [];

if (!recordingUrl) {
  missingFields.push(
    isRulesStudy
      ? "selectedRulesSection.videoUrl"
      : "recordingUrl"
  );
}

if (!registrationUrl) {
  missingFields.push("zoomRegistrationUrl");
}

if (missingFields.length > 0) {
  return res.status(400).json({
    success: false,
    error:
      "The invitation package is not ready because required links are missing",
    missingFields,
  });
}

const timezone =
  meeting.timezone ||
  courtStudyRequest.timezone ||
  "America/Los_Angeles";

const scheduledStart = new Date(
  meeting.scheduledStart
);

const formattedDateTime =
  new Intl.DateTimeFormat("en-US", {
    timeZone: timezone,
    month: "long",
    day: "numeric",
    year: "numeric",
    hour: "numeric",
    minute: "2-digit",
    hour12: true,
  }).format(scheduledStart);

const timezoneLabel =
  timezone === "America/Los_Angeles"
    ? "Pacific Time"
    : timezone;

const readableSessionTime =
  `${formattedDateTime} (${timezoneLabel})`;

const pastorName =
  courtStudyRequest.organizerName ||
  courtStudyRequest.pastorName;

const pastorEmail =
  courtStudyRequest.organizerEmail ||
  courtStudyRequest.pastorEmail;

const churchName =
  courtStudyRequest.hostGroupName ||
  courtStudyRequest.churchName;

const interviewTitle = isRulesStudy
  ? [
      selectedRulesSection?.chapterTitle,
      selectedRulesSection?.sectionTitle,
    ]
      .filter(Boolean)
      .join(" — ") ||
    meeting.title ||
    "Court Study"
  : recording?.title ||
    meeting.title ||
    "Court of Compassion Interview";

     const memberInvitationText = isRulesStudy
  ? [
      `You are invited to participate in a Court of Compassion Court Study session hosted by ${churchName}.`,
      "",
      `Study Material: ${interviewTitle}`,
      ...(recordingUrl
        ? [
            "",
           "Watch the Selected Court Study Video:", 
            recordingUrl,
          ]
        : []),
      "",
      `Session: ${readableSessionTime}`,
      "",
      "Register for the Zoom Court Study Session:",
      registrationUrl,
      "",
      "Important: Each participant must register separately using the registration link above. Zoom will send each registered participant a personal confirmation email and unique join link.",
    ].join("\n")
  : [
      `You are invited to participate in a Court of Compassion Court Study session hosted by ${churchName}.`,
      "",
      `Interview: ${interviewTitle}`,
      `Session: ${readableSessionTime}`,
      "",
      "Watch the Interview Recording:",
      recordingUrl,
      "",
      ...(podcastUrl
        ? [
            "Listen to the Podcast:",
            podcastUrl,
            "",
          ]
        : []),
      "Register for the Zoom Court Study Session:",
      registrationUrl,
      "",
      "Important: Each participant must register separately using the registration link above. Zoom will send each registered participant a personal confirmation email and unique join link.",
    ].join("\n"); 
      
      return res.status(200).json({
        success: true,
        invitation: {
          courtStudyRequestId: courtStudyRequest.id,
          meetingId: meeting.id,
          pastorName,
          pastorEmail,
          churchName,
          interviewTitle,
          recordingUrl,
          podcastUrl: podcastUrl || null,
          registrationUrl,
          scheduledStart:
            meeting.scheduledStart.toISOString(),
          scheduledEnd:
            meeting.scheduledEnd.toISOString(),
          timezone,
          timezoneLabel,
          readableSessionTime,
          memberInvitationText,
          delivery: {
            invitationSentAt:
              meeting.invitationSentAt,
            invitationSentTo:
              meeting.invitationSentTo,
            invitationSendCount:
              meeting.invitationSendCount,
            invitationLastError:
              meeting.invitationLastError,
            publicInvitationToken:
              meeting.publicInvitationToken,
          },
          warnings: podcastUrl
            ? []
            : ["This recording does not have a podcast URL"],
        },
      });
    } catch (err) {
      console.error(
        "❌ GET /api/court-study-requests/:id/invitation-preview error:",
        err
      );

      return res.status(500).json({
        success: false,
        error: String(err),
      });
    }
  }
);

function getBookStudyExcerptContent(courtStudyRequest) {
  const excerptText = convert(
    String(courtStudyRequest.bookExcerptHtml || ""),
    {
      wordwrap: false,
      selectors: [
        {
          selector: "p",
          options: {
            leadingLineBreaks: 0,
            trailingLineBreaks: 2,
          },
        },
      ],
    }
  ).trim();

  const materialTitle = [
    "Emet the Amicus",
    courtStudyRequest.bookPartNumber
      ? `Part ${courtStudyRequest.bookPartNumber}`
      : null,
    courtStudyRequest.bookPartTitle || null,
    courtStudyRequest.bookChapterNumber
      ? `Chapter ${courtStudyRequest.bookChapterNumber}`
      : null,
  ]
    .filter(Boolean)
    .join(" — ");

  return { materialTitle, excerptText };
}

function renderBookStudyExcerptHtml(materialTitle, bookExcerptText) {
 return `<!doctype html> 
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta
    name="viewport"
    content="width=device-width, initial-scale=1"
  />
  <title>${escapeHtml(materialTitle)}</title>
</head>

<body
  style="
    margin:0;
    background:#f7f2e9;
    font-family:Arial,Helvetica,sans-serif;
    color:#172554;
  "
>
  <main
    style="
      max-width:760px;
      margin:40px auto;
      padding:32px;
      background:#ffffff;
      border:1px solid #e5e7eb;
      border-top:5px solid #d8b24c;
      border-radius:12px;
    "
  >
    <div
      style="
        color:#0b2a68;
        font-size:13px;
        font-weight:700;
        letter-spacing:2px;
        margin-bottom:12px;
      "
    >
      COURT OF COMPASSION
    </div>

    <h1
      style="
        color:#0b2a68;
        margin:0 0 8px 0;
      "
    >
      Book Study
    </h1>

    <h2
      style="
        margin:0 0 28px 0;
        font-size:20px;
        font-weight:600;
      "
    >
      ${escapeHtml(materialTitle)}
    </h2>

    <div
      style="
        white-space:pre-wrap;
        font-size:17px;
        line-height:1.75;
      "
    >${escapeHtml(bookExcerptText)}</div>

    <div
  style="
    margin-top:36px;
    padding:18px;
    background:#fff8df;
    border-left:4px solid #d8b24c;
  "
>
  <strong>Finished reading?</strong><br>
  Return to your Book Study email to continue setting up your session.

  <div style="margin-top:16px;">
  <button
    type="button"
    onclick="window.close();"
    style="
      display:inline-block;
      padding:11px 18px;
      background:#8a6500;
      color:#ffffff;
      border:0;
      border-radius:4px;
      font-weight:bold;
      cursor:pointer;
    "
  >
    Return to Book Study Email
  </button>
</div>
  <div
    style="
      margin-top:12px;
      font-size:13px;
      color:#667085;
    "
  >
   If this page does not close automatically, close this tab to return to your email. 
  </div>
</div>
  </main>
</body>
</html>`;
}

// =====================================================
// Public: display full Book Study excerpt by invitation token
// =====================================================
app.get(
  "/book-study/excerpt/:token",
  async (req, res) => {
    try {
      const token = String(
        req.params.token || ""
      ).trim();

      if (!token) {
        return res.status(400).send(
          "Book Study invitation token is required."
        );
      }

      const meeting =
        await prisma.courtStudyMeeting.findUnique({
          where: {
            publicInvitationToken: token,
          },
          include: {
            courtStudyRequest: true,
          },
        });

      if (
        !meeting ||
        !meeting.courtStudyRequest
      ) {
        return res.status(404).send(
          "Book Study excerpt not found."
        );
      }

      const courtStudyRequest =
        meeting.courtStudyRequest;
            
      if (
        String(
          courtStudyRequest.studyFocusType || ""
        )
          .trim()
          .toUpperCase() !== "BOOK_STUDY"
      ) {
        return res.status(404).send(
          "Book Study excerpt not found."
        );
      }

      const { materialTitle, excerptText: bookExcerptText } =
        getBookStudyExcerptContent(courtStudyRequest);

      if (!bookExcerptText) {
        return res.status(404).send(
          "The selected Book Study excerpt is unavailable."
        );
      }

    return res
  .status(200)
  .type("html")
  .send(
    renderBookStudyExcerptHtml(materialTitle, bookExcerptText)
  );
      
    } catch (error) {
      console.error(
        "❌ BOOK STUDY FULL EXCERPT ERROR:",
        error
      );

      return res.status(500).send(
        "Unable to load the Book Study excerpt."
      );
    }
  }
);

// =====================================================
// Book Study: full excerpt for a registered participant
// =====================================================
app.get(
  "/book-study/participant-excerpt/:participantToken",
  async (req, res) => {
    res.set("Cache-Control", "no-store");

    try {
      const participantToken = String(
        req.params.participantToken || ""
      ).trim();

      if (!/^[a-f0-9]{64}$/i.test(participantToken)) {
        return res.status(404).send(
          "Book Study excerpt not found."
        );
      }

      const participant =
        await prisma.courtStudyParticipant.findUnique({
          where: {
            invitationToken: participantToken,
          },
          include: {
            courtStudyMeeting: {
              include: {
                courtStudyRequest: true,
              },
            },
          },
        });

      if (
        !participant ||
        !participant.courtStudyMeeting ||
        !participant.courtStudyMeeting.courtStudyRequest
      ) {
        return res.status(404).send(
          "Book Study excerpt not found."
        );
      }

      if (participant.status !== "REGISTERED") {
        return res.status(403).send(
          "Participant registration is required."
        );
      }

      const courtStudyRequest =
        participant.courtStudyMeeting.courtStudyRequest;

      if (
        ["CANCELLED", "DECLINED"].includes(
          String(courtStudyRequest.status || "")
            .toUpperCase()
        )
      ) {
        return res.status(403).send(
          "This Book Study session is unavailable."
        );
      }

      if (
        String(courtStudyRequest.studyFocusType || "")
          .trim()
          .toUpperCase() !== "BOOK_STUDY"
      ) {
        return res.status(404).send(
          "Book Study excerpt not found."
        );
      }

      const { materialTitle, excerptText: bookExcerptText } =
        getBookStudyExcerptContent(courtStudyRequest);

      if (!bookExcerptText) {
        return res.status(404).send(
          "The selected Book Study excerpt is unavailable."
        );
      }

      return res
        .status(200)
        .type("html")
        .send(
          renderBookStudyExcerptHtml(
            materialTitle,
            bookExcerptText
          )
        );
    } catch (error) {
      console.error(
        "BOOK STUDY PARTICIPANT EXCERPT ERROR:",
        error
      );

      return res.status(500).send(
        "Unable to load the Book Study excerpt."
      );
    }
  }
);

function sendStructuredBookStudyExcerpt(res, courtStudyRequest) {
  if (
    !courtStudyRequest ||
    String(courtStudyRequest.studyFocusType || "").trim().toUpperCase() !==
      "BOOK_STUDY" ||
    ["CANCELLED", "DECLINED"].includes(
      String(courtStudyRequest.status || "").trim().toUpperCase()
    )
  ) {
    return res.status(404).json({ error: "Book Study excerpt not found." });
  }

  const { materialTitle, excerptText } =
    getBookStudyExcerptContent(courtStudyRequest);

  if (!excerptText) {
    return res.status(404).json({ error: "Book Study excerpt not found." });
  }

  return res.status(200).json({ materialTitle, excerptText });
}

app.get(
  "/api/book-study/excerpt/:token",
  async (req, res) => {
    try {
      const token = String(req.params.token || "").trim();
      if (!token) {
        return res.status(404).json({ error: "Book Study excerpt not found." });
      }

      const meeting = await prisma.courtStudyMeeting.findUnique({
        where: { publicInvitationToken: token },
        include: { courtStudyRequest: true },
      });

      if (meeting) {
        const participantWithSameToken = await prisma.courtStudyParticipant.findUnique({
          where: { invitationToken: token },
          select: { id: true },
        });
        if (participantWithSameToken) {
          return res.status(404).json({ error: "Book Study excerpt not found." });
        }
      }

      return sendStructuredBookStudyExcerpt(res, meeting?.courtStudyRequest);
    } catch (error) {
      console.error("Structured Book Study organizer excerpt retrieval failed");
      return res.status(500).json({ error: "Unable to load Book Study excerpt." });
    }
  }
);

app.get(
  "/api/book-study/participant-excerpt/:participantToken",
  async (req, res) => {
    try {
      const participantToken = String(req.params.participantToken || "").trim();
      if (!/^[a-f0-9]{64}$/i.test(participantToken)) {
        return res.status(404).json({ error: "Book Study excerpt not found." });
      }

      const participant = await prisma.courtStudyParticipant.findUnique({
        where: { invitationToken: participantToken },
        include: {
          courtStudyMeeting: {
            include: { courtStudyRequest: true },
          },
        },
      });

      if (!participant || !["INVITED", "REGISTERED"].includes(participant.status)) {
        return res.status(404).json({ error: "Book Study excerpt not found." });
      }

      const meetingWithSameToken = await prisma.courtStudyMeeting.findUnique({
        where: { publicInvitationToken: participantToken },
        select: { id: true },
      });
      if (meetingWithSameToken) {
        return res.status(404).json({ error: "Book Study excerpt not found." });
      }

      return sendStructuredBookStudyExcerpt(
        res,
        participant.courtStudyMeeting?.courtStudyRequest
      );
    } catch (error) {
      console.error("Structured Book Study participant excerpt retrieval failed");
      return res.status(500).json({ error: "Unable to load Book Study excerpt." });
    }
  }
);

app.use((error, req, res, next) => {
  if (
    isStructuredBookExcerptPath(req.path) &&
    error instanceof URIError &&
    error.status === 400
  ) {
    console.error("Invalid Book Study excerpt token encoding");
    res.set("Cache-Control", "no-store");
    res.set("Referrer-Policy", "no-referrer");
    return res.status(400).json({ error: "Invalid Book Study excerpt token." });
  }
  return next(error);
});

// =====================================================
// Public: get Court Study participant invitation by token
// =====================================================
app.get(
  "/api/court-study/public-invitation/:token",
  async (req, res) => {
    try {
      const token = String(req.params.token || "").trim();

      if (!token) {
        return res.status(400).json({
          success: false,
          error: "Invitation token is required",
        });
      }

      const meeting = await prisma.courtStudyMeeting.findUnique({
        where: {
          publicInvitationToken: token,
        },
        include: {
          courtStudyRequest: {
            include: {
              recording: true,
            },
          },
        },
      });

      if (!meeting || !meeting.courtStudyRequest) {
        return res.status(404).json({
          success: false,
          error: "Court Study invitation not found",
        });
      }

      const courtStudyRequest = meeting.courtStudyRequest;
      const recording = courtStudyRequest.recording;

      let selectedRulesSections = [];

      try {
        const rawSelectedRulesSections =
          courtStudyRequest.selectedRulesSections;

        if (Array.isArray(rawSelectedRulesSections)) {
          selectedRulesSections = rawSelectedRulesSections;
        } else if (
          typeof rawSelectedRulesSections === "string" &&
          rawSelectedRulesSections.trim()
        ) {
          const parsedSelectedRulesSections =
            JSON.parse(rawSelectedRulesSections);

          selectedRulesSections = Array.isArray(
            parsedSelectedRulesSections
          )
            ? parsedSelectedRulesSections
            : [parsedSelectedRulesSections];
        }
      } catch (parseError) {
        console.warn(
          "Could not parse selectedRulesSections for public invitation:",
          parseError
        );
      }

      const selectedRulesSection =
        selectedRulesSections.find((section) =>
          String(section?.videoUrl || "").trim()
        ) ||
        selectedRulesSections[0] ||
        null;

      const isRulesStudy = Boolean(selectedRulesSection);

const isBookStudy =
  String(courtStudyRequest.studyFocusType || "")
    .trim()
    .toUpperCase() === "BOOK_STUDY";

const recordingUrl = isRulesStudy
        ? String(selectedRulesSection?.videoUrl || "").trim()
        : String(recording?.recordingUrl || "").trim();

      const podcastUrl = isRulesStudy
        ? ""
        : String(recording?.podcastUrl || "").trim();

      const registrationUrl = String(
        meeting.zoomRegistrationUrl || ""
      ).trim();

       const joinUrl = String(
  meeting.zoomJoinUrl || ""
).trim();

      
      const scheduledStart = new Date(meeting.scheduledStart);
      const scheduledEnd = new Date(meeting.scheduledEnd);

      let confirmedSchedule = null;
      let readableSessionTime =
        "Confirmed local session details unavailable";

      try {
        const timezone =
          resolveConfirmedPresentationTimezone({
            meetingTimezone: meeting.timezone,
            requestTimezone: courtStudyRequest.timezone,
          });
        confirmedSchedule =
          formatConfirmedStudySchedule({
            scheduledStart,
            scheduledEnd,
            timezone,
          });
        readableSessionTime =
          `${confirmedSchedule.readable} — ${timezone}`;
      } catch (schedulePresentationError) {
        console.warn(
          "Public organizer invitation schedule presentation unavailable",
          {
            requestId: courtStudyRequest.id,
            stage: "invitation_presentation",
            code: "INVALID_PRESENTATION_SCHEDULE",
          }
        );
      }

      const joinWindowOpensAt = new Date(
  scheduledStart.getTime() - 15 * 60 * 1000
);

     const scheduledEndMs = meeting.scheduledEnd
  ? new Date(meeting.scheduledEnd).getTime()
  : NaN;

const nowMs = Date.now();

const canJoinNow =
  Boolean(joinUrl || registrationUrl) &&
  Number.isFinite(scheduledEndMs) &&
  nowMs >= joinWindowOpensAt.getTime() &&
  nowMs < scheduledEndMs;

      const hostGroupName = String(
        courtStudyRequest.hostGroupName ||
        courtStudyRequest.churchName ||
        ""
      ).trim();

      const materialTitle = isRulesStudy
        ? [
            selectedRulesSection?.chapterTitle,
            selectedRulesSection?.sectionTitle,
          ]
            .filter(Boolean)
            .join(" — ") ||
          meeting.title ||
          "Court Study"
        : recording?.title ||
          meeting.title ||
          "Court of Compassion Interview";

      const memberInvitationText = isRulesStudy
        ? [
            `You are invited to participate in a Court of Compassion Court Study session hosted by ${hostGroupName}.`,
            "",
            `Study Material: ${materialTitle}`,
            ...(recordingUrl
              ? [
                  "",
                  "Watch the Selected Court Study Video:",
                  recordingUrl,
                ]
              : []),
            "",
            `Session: ${readableSessionTime}`,
            "",
            "Register for the Zoom Court Study Session:",
            registrationUrl,
            "",
            "Important: Each participant must register separately. Zoom will send each registered participant a personal confirmation email and unique join link.",
          ].join("\n")
        : [
            `You are invited to participate in a Court of Compassion Court Study session hosted by ${hostGroupName}.`,
            "",
            `Interview: ${materialTitle}`,
            `Session: ${readableSessionTime}`,
            "",
            "Watch the Interview Recording:",
            recordingUrl,
            "",
            ...(podcastUrl
              ? [
                  "Listen to the Podcast:",
                  podcastUrl,
                  "",
                ]
              : []),
            "Register for the Zoom Court Study Session:",
            registrationUrl,
            "",
            "Important: Each participant must register separately. Zoom will send each registered participant a personal confirmation email and unique join link.",
          ].join("\n");

      return res.status(200).json({
        success: true,
        invitation: {
          hostGroupName,
          ...(isBookStudy ? { organizerName: String(courtStudyRequest.organizerName || "").trim() } : {}),
          materialTitle,
          studyType: isBookStudy
  ? "BOOK_STUDY"
  : isRulesStudy
    ? "RULES"
    : "INTERVIEW",
          readableSessionTime,
          scheduledStart: scheduledStart.toISOString(),
          sessionDate: confirmedSchedule?.startDate ?? null,
          sessionStartTime: confirmedSchedule?.startTime ?? null,
          sessionEndDate: confirmedSchedule?.endDate ?? null,
          sessionEndTime: confirmedSchedule?.endTime ?? null,
          sessionDurationMinutes:
            confirmedSchedule?.durationMinutes ?? null,
          sessionTimezone: confirmedSchedule?.timezone ?? null,
          sessionTimezoneLabel:
            confirmedSchedule?.timezoneLabel ?? null,
          joinWindowOpensAt: joinWindowOpensAt.toISOString(),
          joinUrl: joinUrl || null,
          usesZoomRegistration: Boolean(registrationUrl),
          canJoinNow,
          recordingUrl,
          podcastUrl: podcastUrl || null,
          registrationUrl,
          memberInvitationText,
        },
      });
    } catch (err) {
      console.error(
        "❌ GET /api/court-study/public-invitation/:token error:",
        err
      );

      return res.status(500).json({
        success: false,
        error: String(err),
      });
    }
  }
);

// =====================================================
// Public: send branded Court Study participant invitations
// =====================================================
app.post(
  "/api/court-study/public-invitation/:token/send",
  async (req, res) => {
    try {
      const token = String(req.params.token || "").trim();

      if (!token) {
        return res.status(400).json({
          success: false,
          error: "Invitation token is required",
        });
      }

      const rawEmails = Array.isArray(req.body?.emails)
        ? req.body.emails
        : typeof req.body?.emails === "string"
          ? req.body.emails.split(/[\s,;]+/)
          : [];

      const emails = [
        ...new Set(
          rawEmails
            .map((value) => String(value || "").trim().toLowerCase())
            .filter(Boolean)
        ),
      ];

      if (emails.length === 0) {
        return res.status(400).json({
          success: false,
          error: "At least one participant email address is required",
        });
      }

      if (emails.length > 50) {
        return res.status(400).json({
          success: false,
          error: "A maximum of 50 participant email addresses may be sent at one time",
        });
      }

      const emailPattern = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

      const invalidEmails = emails.filter(
        (email) => !emailPattern.test(email)
      );

      if (invalidEmails.length > 0) {
        return res.status(400).json({
          success: false,
          error: "One or more participant email addresses are invalid",
          invalidEmails,
        });
      }

      const meeting = await prisma.courtStudyMeeting.findUnique({
        where: {
          publicInvitationToken: token,
        },
        include: {
          courtStudyRequest: {
            include: {
              recording: true,
            },
          },
        },
      });

      if (!meeting || !meeting.courtStudyRequest) {
        return res.status(404).json({
          success: false,
          error: "Court Study invitation not found",
        });
      }

      const courtStudyRequest = meeting.courtStudyRequest;
      const recording = courtStudyRequest.recording;

      const isBookStudy =
  String(courtStudyRequest.studyFocusType || "")
    .trim()
    .toUpperCase() === "BOOK_STUDY";

// Book Study: stop sending participant invitations
// once the scheduled meeting start time is reached.
if (isBookStudy) {
  const scheduledStartMs =
    new Date(meeting.scheduledStart).getTime();

  if (!Number.isFinite(scheduledStartMs)) {
    return res.status(400).json({
      success: false,
      error: "Book Study scheduled start time is invalid.",
    });
  }

  if (Date.now() >= scheduledStartMs) {
    return res.status(409).json({
      success: false,
      error:
        "Book Study invitations are closed because the scheduled start time has been reached.",
    });
  }
}

const bookExcerptUrl = isBookStudy
  ? `https://api.courtofcompassion.com/book-study/excerpt/${encodeURIComponent(
      token
    )}`
  : "";
      
      let selectedRulesSections = [];

      try {
        const rawSelectedRulesSections =
          courtStudyRequest.selectedRulesSections;

        if (Array.isArray(rawSelectedRulesSections)) {
          selectedRulesSections = rawSelectedRulesSections;
        } else if (
          typeof rawSelectedRulesSections === "string" &&
          rawSelectedRulesSections.trim()
        ) {
          const parsedSelectedRulesSections =
            JSON.parse(rawSelectedRulesSections);

          selectedRulesSections = Array.isArray(
            parsedSelectedRulesSections
          )
            ? parsedSelectedRulesSections
            : [parsedSelectedRulesSections];
        }
      } catch (parseError) {
        console.warn(
          "Could not parse selectedRulesSections for participant send:",
          parseError
        );
      }

      const selectedRulesSection =
        selectedRulesSections.find((section) =>
          String(section?.videoUrl || "").trim()
        ) ||
        selectedRulesSections[0] ||
        null;

      const isRulesStudy = Boolean(selectedRulesSection);

      const recordingUrl = isRulesStudy
        ? String(selectedRulesSection?.videoUrl || "").trim()
        : String(recording?.recordingUrl || "").trim();

      const registrationUrl = String(
  meeting.zoomRegistrationUrl || ""
).trim();

const joinUrl = String(
  meeting.zoomJoinUrl || ""
).trim();

const usesZoomRegistration = Boolean(registrationUrl);

const participantZoomUrl = usesZoomRegistration
  ? registrationUrl
  : joinUrl;

if (!participantZoomUrl) {
  return res.status(400).json({
    success: false,
    error: "The Court Study Zoom link is unavailable",
  });
}

      const timezone =
        meeting.timezone ||
        courtStudyRequest.timezone ||
        "America/Los_Angeles";

      const formattedDateTime =
        new Intl.DateTimeFormat("en-US", {
          timeZone: timezone,
          month: "long",
          day: "numeric",
          year: "numeric",
          hour: "numeric",
          minute: "2-digit",
          hour12: true,
        }).format(new Date(meeting.scheduledStart));

      const timezoneLabel =
        timezone === "America/Los_Angeles"
          ? "Pacific Time"
          : timezone;

      const readableSessionTime =
        `${formattedDateTime} (${timezoneLabel})`;

      const hostGroupName = String(
        courtStudyRequest.hostGroupName ||
        courtStudyRequest.churchName ||
        "Court of Compassion"
      ).trim();

     const bookStudyOrganizerName =
  String(courtStudyRequest.organizerName || "").trim() ||
  "Court of Compassion";
      
     const materialTitle = isBookStudy
  ? [
      "Emet the Amicus",
      courtStudyRequest.bookPartNumber
        ? `Part ${courtStudyRequest.bookPartNumber}`
        : null,
      courtStudyRequest.bookPartTitle || null,
      courtStudyRequest.bookChapterNumber
        ? `Chapter ${courtStudyRequest.bookChapterNumber}`
        : null,
    ]
      .filter(Boolean)
      .join(" — ")
  : isRulesStudy
    ? [
        selectedRulesSection?.chapterTitle,
        selectedRulesSection?.sectionTitle,
      ]
        .filter(Boolean)
        .join(" — ") ||
      meeting.title ||
      "Court Study"
    : recording?.title ||
      meeting.title ||
      "Court of Compassion Interview";

const subject =
  `Invitation: ${isBookStudy ? "Book Study" : "Court Study"} — ${materialTitle}`; 

const participantRegistrationUrlPlaceholder =
  "__COURT_STUDY_PARTICIPANT_REGISTRATION_URL__";

const participantVideoUrlPlaceholder =
  "__COURT_STUDY_PARTICIPANT_VIDEO_URL__";

const plainTextBody = isBookStudy
  ? [
      "Dear Book Study Participant,",
      "",
      "You are invited to participate in a Court of Compassion Book Study session.",
`Book Study Organizer: ${bookStudyOrganizerName}`,
      "",
      `Book Study Material: ${materialTitle}`,
      `Session: ${readableSessionTime}`,
      "",
      ...(bookExcerptUrl
        ? [
            "Read Full Excerpt:",
            bookExcerptUrl,
            "",
          ]
        : []),
      "Register for Book Study:",
      participantRegistrationUrlPlaceholder,
      "",
      "Complete the Court of Compassion participant registration before joining your Book Study. After registration, follow the instructions to join your Zoom session.",
      "",
      "Court of Compassion",
    ].join("\n")
  : [
      "Dear Court Study Participant,",
      "",
      `You are invited to participate in a Court of Compassion Court Study session hosted by ${hostGroupName}.`,
      "",
      `Court Study Material: ${materialTitle}`,
      `Session: ${readableSessionTime}`,
      "",
      ...(recordingUrl
        ? [
            "Watch Court Study Video:",
            participantVideoUrlPlaceholder,
            "",
          ]
        : []),
      "Register for Court Study:",
      participantRegistrationUrlPlaceholder,
      "",
      "Complete the Court registration before entering the meeting. After registration, you will be directed to the appropriate Zoom step for this Court Study.",
      "",
      "Court of Compassion",
    ].join("\n");
      
      const safeHostGroupName =
        safeEmailHtml(hostGroupName);

      const safeMaterialTitle =
        safeEmailHtml(materialTitle);

      const safeSessionTime =
        safeEmailHtml(readableSessionTime);

      const safeRecordingUrl =
        safeEmailWebUrl(recordingUrl);

      const safeBookExcerptUrl =
        safeEmailWebUrl(bookExcerptUrl);
      
      const htmlBody = `
        <!doctype html>
        <html lang="en">
          <body style="
            margin:0;
            padding:0;
            background:#f7f2e9;
            font-family:Arial,Helvetica,sans-serif;
            color:#172554;
          ">
            <table
              role="presentation"
              width="100%"
              cellspacing="0"
              cellpadding="0"
              border="0"
              style="background:#f7f2e9;padding:32px 12px;"
            >
              <tr>
                <td align="center">

                  <table
                    role="presentation"
                    width="100%"
                    cellspacing="0"
                    cellpadding="0"
                    border="0"
                    style="
                      max-width:640px;
                      background:#ffffff;
                      border:1px solid #e5e7eb;
                      border-radius:14px;
                      overflow:hidden;
                    "
                  >

                    <tr>
                      <td
                        align="center"
                        style="
                          background:#0b2a68;
                          padding:24px 32px;
                          text-align:center;
                        "
                      >
                        <img
                          src="https://static.wixstatic.com/media/2ccb97_745227d9536b452b83a82556e6c5a430~mv2.png"
                          alt="Court of Compassion Seal"
                          width="84"
                          height="84"
                          style="
                            display:block;
                            margin:0 auto 14px auto;
                            border-radius:50%;
                            border:2px solid #d8b24c;
                            background:#ffffff;
                          "
                        >

                        <div style="
                          font-size:12px;
                          letter-spacing:2px;
                          color:#d8b24c;
                          font-weight:700;
                          margin-bottom:8px;
                        ">
                          COURT OF COMPASSION
                        </div>

                        <div style="
                          font-size:26px;
                          line-height:34px;
                          color:#ffffff;
                          font-weight:700;
                        ">
                          ${isBookStudy ? "You Are Invited to a Book Study" : "You Are Invited to a Court Study"}
                        </div>
                      </td>
                    </tr>

                    <tr>
                      <td style="
                        padding:28px 32px;
                        font-size:14px;
                        line-height:21px;
                      ">

                        <p style="margin:0 0 18px 0;">
                        Dear ${isBookStudy ? "Book Study" : "Court Study"} Participant,  
                        </p>

                        <p style="margin:0 0 20px 0;">
                          You are invited to participate in a Court of Compassion
${isBookStudy ? "Book Study" : "Court Study"} session.
                        </p>

                        <p style="margin:0 0 22px 0;">
                          <strong>${isBookStudy ? "Book Study Organizer:" : "Host Group or Community:"}</strong>
${isBookStudy
  ? safeEmailHtml(bookStudyOrganizerName)
  : safeHostGroupName}
                          <br>

                          <strong>${isBookStudy ? "Book Study Material:" : "Court Study Material:"}</strong>
                          ${safeMaterialTitle}
                          <br>

                          <strong>Session:</strong>
                          ${safeSessionTime}
                        </p>

                        ${
                          (isBookStudy ? safeBookExcerptUrl : safeRecordingUrl)
                            ? `
                              <p style="margin:0 0 12px 0;">
                                <a
                                 href="${isBookStudy ? safeBookExcerptUrl : participantVideoUrlPlaceholder}" 
                                  target="_blank"
                                  rel="noopener noreferrer"
                                  style="
                                    display:inline-block;
                                    padding:12px 18px;
                                    background:#0b2a68;
                                    color:#ffffff;
                                    text-decoration:none;
                                    border-radius:4px;
                                    font-weight:bold;
                                  "
                                >
                                 ${isBookStudy ? "Read Full Excerpt" : "Watch Court Study Video"} 
                                </a>
                              </p>
                            `
                            : ""
                        }

                   <p style="margin:0 0 20px 0;">
  <a
    href="${participantRegistrationUrlPlaceholder}"
    target="_blank"
    rel="noopener noreferrer"
    style="
      display:inline-block;
      padding:12px 18px;
      background:#8a6500;
      color:#ffffff;
      text-decoration:none;
      border-radius:4px;
      font-weight:bold;
    "
  >
    ${isBookStudy ? "Register for Book Study" : "Register for Court Study"}
  </a>
</p>

<div style="
  padding:13px 14px;
  background:#fff7dd;
  border-left:4px solid #8a6500;
">
  ${isBookStudy
  ? "Complete the Court of Compassion participant registration before joining your Book Study. After registration, follow the instructions to join your Zoom session."
  : "Complete the Court registration before entering the meeting. After registration, you will be directed to the appropriate Zoom step for this Court Study."}
</div>     

                      </td>
                    </tr>

                    <tr>
                      <td style="
                        padding:8px 32px 28px 32px;
                        text-align:center;
                      ">
                        <div style="
                          border-top:2px solid #d8b24c;
                          padding-top:18px;
                          font-size:13px;
                          font-weight:700;
                          color:#0b2a68;
                        ">
                          Court of Compassion
                        </div>

                        <div style="
                          padding-top:5px;
                          font-size:12px;
                          color:#6b7280;
                        ">
                          Truth • Compassion • Social Relevance
                        </div>

                        <div style="
                          padding-top:8px;
                          font-size:12px;
                        ">
                          courtofcompassion.com
                        </div>
                      </td>
                    </tr>

                  </table>

                </td>
              </tr>
            </table>
          </body>
        </html>
      `;

      let sentCount = 0;
      const failedEmails = [];

      for (const email of emails) {
  try {
    const participant =
      await prisma.courtStudyParticipant.upsert({
        where: {
          courtStudyMeetingId_email: {
            courtStudyMeetingId: meeting.id,
            email,
          },
        },
        update: {
          email,
        },
        create: {
          courtStudyMeetingId: meeting.id,
          email,
          invitationToken:
            crypto.randomBytes(32).toString("hex"),
        },
      });

    const courtRegistrationUrl =
      `https://courtofcompassion.com/court-study/participant-register` +
      `?token=${encodeURIComponent(participant.invitationToken)}`;

    const courtVideoUrl =
     `${courtRegistrationUrl}&video=1`;

    const safeCourtVideoUrl =
     safeEmailWebUrl(courtVideoUrl);

    const safeCourtRegistrationUrl =
      safeEmailWebUrl(courtRegistrationUrl);

    const participantPlainTextBody =
     plainTextBody
      .replaceAll(
       participantRegistrationUrlPlaceholder,
       courtRegistrationUrl
    )
    .replaceAll(
      participantVideoUrlPlaceholder,
      courtVideoUrl
    );

    const participantHtmlBody =
      htmlBody
       .replaceAll(
         participantRegistrationUrlPlaceholder,
         safeCourtRegistrationUrl
    )
    .replaceAll(
      participantVideoUrlPlaceholder,
      safeCourtVideoUrl
    );

    await sendEmail(
      email,
      subject,
      participantPlainTextBody,
      participantHtmlBody
    );

    sentCount += 1;
  } catch (sendErr) {
    console.error(
      "Participant invitation send failed:",
      sendErr
    );

    failedEmails.push(email);
  }
}
      
      return res.status(200).json({
        success: failedEmails.length === 0,
        sentCount,
        failedCount: failedEmails.length,
        failedEmails,
      });
    } catch (err) {
      console.error(
        "❌ POST /api/court-study/public-invitation/:token/send error:",
        err
      );

      return res.status(500).json({
        success: false,
        error: String(err),
      });
    }
  }
);

// =====================================================
// Public: load Court Study participant registration
// =====================================================
app.get(
  "/api/court-study/participant-registration/:token",
  async (req, res) => {
    try {
      const token = String(req.params.token || "").trim();

      if (!token) {
        return res.status(400).json({
          success: false,
          error: "Participant registration token is required",
        });
      }

      const participant =
        await prisma.courtStudyParticipant.findUnique({
          where: {
            invitationToken: token,
          },
          include: {
            courtStudyMeeting: {
              include: {
                courtStudyRequest: {
                  include: {
                    recording: true,
                  },
                },
              },
            },
          },
        });

      if (!participant || !participant.courtStudyMeeting) {
        return res.status(404).json({
          success: false,
          error: "Participant registration invitation not found",
        });
      }

      const meeting = participant.courtStudyMeeting;
      const courtStudyRequest = meeting.courtStudyRequest;

      if (!courtStudyRequest) {
        return res.status(404).json({
          success: false,
          error: "Court Study request not found",
        });
      }

      let selectedRulesSections = [];

      try {
        const rawSelectedRulesSections =
          courtStudyRequest.selectedRulesSections;

        if (Array.isArray(rawSelectedRulesSections)) {
          selectedRulesSections = rawSelectedRulesSections;
        } else if (
          typeof rawSelectedRulesSections === "string" &&
          rawSelectedRulesSections.trim()
        ) {
          const parsedSelectedRulesSections =
            JSON.parse(rawSelectedRulesSections);

          selectedRulesSections = Array.isArray(
            parsedSelectedRulesSections
          )
            ? parsedSelectedRulesSections
            : [parsedSelectedRulesSections];
        }
      } catch (parseError) {
        console.warn(
          "Could not parse selectedRulesSections for participant registration:",
          parseError
        );
      }

      const selectedRulesSection =
        selectedRulesSections.find((section) =>
          String(section?.videoUrl || "").trim()
        ) ||
        selectedRulesSections[0] ||
        null;

      const isRulesStudy = Boolean(selectedRulesSection);

      const isBookStudy =
        courtStudyRequest.studyFocusType === "BOOK_STUDY";

     const participantRecordingUrl = isBookStudy
       ? ""
       : isRulesStudy
       ? String(selectedRulesSection?.videoUrl || "").trim()
       : String(
          courtStudyRequest.recording?.recordingUrl || ""
        ).trim();

      const materialTitle = isRulesStudy
        ? [
            selectedRulesSection?.chapterTitle,
            selectedRulesSection?.sectionTitle,
          ]
            .filter(Boolean)
            .join(" — ") ||
          meeting.title ||
          "Court Study"
        : courtStudyRequest.recording?.title ||
          meeting.title ||
          "Court of Compassion Interview";

      const hostGroupName = String(
        courtStudyRequest.hostGroupName ||
        courtStudyRequest.churchName ||
        "Court of Compassion"
      ).trim();

      return res.status(200).json({
        success: true,
        participant: {
          email: participant.email,
          firstName: participant.firstName,
          lastName: participant.lastName,
          status: participant.status,
          registeredAt: participant.registeredAt,
          preSurveyScore: participant.preSurveyScore,
          preSurveyStatement: participant.preSurveyStatement,
        },
        courtStudy: {
          hostGroupName,
          recordingUrl: participantRecordingUrl || null,
          ...(courtStudyRequest.studyFocusType === "BOOK_STUDY" ? { organizerName: String(courtStudyRequest.organizerName || "").trim() } : {}),
          studyFocusType: courtStudyRequest.studyFocusType,
          materialTitle,
          scheduledStart: meeting.scheduledStart,
          scheduledEnd: meeting.scheduledEnd,
          timezone: meeting.timezone,
          timezone: meeting.timezone,
        },
      });
    } catch (err) {
      console.error(
        "❌ GET /api/court-study/participant-registration/:token error:",
        err
      );

      return res.status(500).json({
        success: false,
        error: String(err),
      });
    }
  }
);


//
// Public: registered participant meeting access
// Uses a participant-specific token, not the organizer token.
//
app.get(
  "/api/court-study/participant-access/:participantToken",
  async (req, res) => {
    res.set("Cache-Control", "no-store");

    try {
      const participantToken = String(
        req.params.participantToken || ""
      ).trim();

      if (!/^[a-f0-9]{64}$/i.test(participantToken)) {
        return res.status(404).json({
          success: false,
          error: "Participant access not found",
        });
      }

      const participant =
        await prisma.courtStudyParticipant.findUnique({
          where: {
            invitationToken: participantToken,
          },
          include: {
            courtStudyMeeting: {
              include: {
               courtStudyRequest: {
                include: {
                 recording: true,
                 },
               }, 
              },
            },
          },
        });

      if (!participant || !participant.courtStudyMeeting) {
        return res.status(404).json({
          success: false,
          error: "Participant access not found",
        });
      }

      if (participant.status !== "REGISTERED") {
        return res.status(403).json({
          success: false,
          error: "Participant registration is required",
        });
      }

      const meeting = participant.courtStudyMeeting;
      const request = meeting.courtStudyRequest;

      if (!request) {
        return res.status(404).json({
          success: false,
          error: "Study session not found",
        });
      }

      if (
        ["CANCELLED", "DECLINED"].includes(
          String(request.status || "").toUpperCase()
        )
      ) {
        return res.status(403).json({
          success: false,
          error: "This study session is unavailable",
        });
      }

      const scheduledStart = new Date(
        meeting.scheduledStart
      );

      if (!Number.isFinite(scheduledStart.getTime())) {
        return res.status(500).json({
          success: false,
          error: "Invalid scheduled session time",
        });
      }

      const joinWindowOpensAt = new Date(
        scheduledStart.getTime() - 15 * 60 * 1000
      );

      const joinUrl = String(
        meeting.zoomJoinUrl || ""
      ).trim();

      const registrationUrl = String(
        meeting.zoomRegistrationUrl || ""
      ).trim();

            let personalJoinUrl = null;

      if (registrationUrl) {
        const participantEmail = String(
          participant.email || ""
        ).trim().toLowerCase();

        if (participantEmail) {
          const zoomRegistrants =
            await prisma.zoomRegistrant.findMany({
              where: {
                courtStudyMeetingId: meeting.id,
                email: {
                  equals: participantEmail,
                  mode: "insensitive",
                },
                registrationStatus: {
                  equals: "approved",
                  mode: "insensitive",
                },
                canceledAt: null,
                lastEventType: {
                  notIn: [
                    "meeting.registration_cancelled",
                    "meeting.registration_denied",
                  ],
                },
              },
              select: {
                joinUrl: true,
              },
              take: 2,
            });

          if (zoomRegistrants.length === 1) {
            personalJoinUrl = String(
              zoomRegistrants[0].joinUrl || ""
            ).trim() || null;
          }
        }
      }
      
      const scheduledEndMs = meeting.scheduledEnd
  ? new Date(meeting.scheduledEnd).getTime()
  : NaN;

const nowMs = Date.now();

const canJoinNow =
  Boolean(joinUrl || registrationUrl) &&
  Number.isFinite(scheduledEndMs) &&
  nowMs >= joinWindowOpensAt.getTime() &&
  nowMs < scheduledEndMs;

      const studyType =
        request.studyFocusType === "BOOK_STUDY"
          ? "BOOK_STUDY"
          : request.studyFocusType === "RULES"
            ? "RULES"
            : request.studyFocusType || "COURT_STUDY";

      const selectedRulesSections = (() => {
  try {
    const raw = request.selectedRulesSections;
    const parsed =
      typeof raw === "string" ? JSON.parse(raw) : raw;
    return Array.isArray(parsed) ? parsed : parsed ? [parsed] : [];
  } catch {
    return [];
  }
})();

const selectedRulesSection =
  selectedRulesSections.find(
    (section) => String(section?.videoUrl || "").trim()
  ) ||
  selectedRulesSections[0] ||
  null;

const materialTitle =
  studyType === "BOOK_STUDY"
    ? [
        "Emet the Amicus",
        request.bookPartNumber
          ? `Part ${request.bookPartNumber}`
          : null,
        request.bookPartTitle || null,
        request.bookChapterNumber
          ? `Chapter ${request.bookChapterNumber}`
          : null,
      ]
        .filter(Boolean)
        .join(" — ")
    : selectedRulesSection
      ? [
          selectedRulesSection.chapterTitle,
          selectedRulesSection.sectionTitle,
        ]
          .filter(Boolean)
          .join(" — ") ||
        meeting.title ||
        "Court Study"
      : request.recording?.title ||
        meeting.title ||
        "Court of Compassion Interview";

  const timezone =
  meeting.timezone ||
  request.timezone ||
  "America/Los_Angeles";

const formattedDateTime = new Intl.DateTimeFormat("en-US", {
  timeZone: timezone,
  month: "long",
  day: "numeric",
  year: "numeric",
  hour: "numeric",
  minute: "2-digit",
  hour12: true,
}).format(scheduledStart);

const timezoneLabel =
  timezone === "America/Los_Angeles"
    ? "Pacific Time"
    : timezone;

const readableSessionTime =
  `${formattedDateTime} (${timezoneLabel})`;
      
      return res.status(200).json({
        success: true,
        participant: {
          firstName: participant.firstName,
          lastName: participant.lastName,
          status: participant.status,
        },
        session: {
          studyType,
          materialTitle,
          readableSessionTime,
          hostGroupName:
            request.hostGroupName ||
            request.churchName ||
            "Court of Compassion",
          scheduledStart: scheduledStart.toISOString(),
          timezone:
            meeting.timezone ||
            request.timezone ||
            "America/Los_Angeles",
          joinWindowOpensAt:
            joinWindowOpensAt.toISOString(),
          canJoinNow,
          usesZoomRegistration: Boolean(registrationUrl),

         // Allow advance Zoom registration for registered participants.
// Restrict direct Zoom joining to the 15-minute entry window.
joinUrl: canJoinNow && !registrationUrl ? joinUrl || null : null,
 personalJoinUrl: canJoinNow ? personalJoinUrl : null,        
registrationUrl: registrationUrl || null, 
        },
      });
    } catch (err) {
      console.error(
        "GET participant-access error:",
        err
      );

      return res.status(500).json({
        success: false,
        error: "Unable to load participant access",
      });
    }
  }
);


// =====================================================
// Public: submit Court Study participant registration
// =====================================================
app.post(
  "/api/court-study/participant-registration/:token",
  async (req, res) => {
    try {
      const token = String(req.params.token || "").trim();

      if (!token) {
        return res.status(400).json({
          success: false,
          error: "Participant registration token is required",
        });
      }

      const firstName = String(
        req.body?.firstName || ""
      ).trim();

      const lastName = String(
        req.body?.lastName || ""
      ).trim();

      const rawPreSurveyScore =
        req.body?.preSurveyScore;

      const preSurveyStatement = String(
        req.body?.preSurveyStatement || ""
      ).trim();

      if (!firstName || !lastName) {
        return res.status(400).json({
          success: false,
          error: "First name and last name are required",
        });
      }

      let preSurveyScore = null;

      if (
        rawPreSurveyScore !== undefined &&
        rawPreSurveyScore !== null &&
        String(rawPreSurveyScore).trim() !== ""
      ) {
        preSurveyScore = Number(rawPreSurveyScore);

        if (
          !Number.isInteger(preSurveyScore) ||
          preSurveyScore < 1 ||
          preSurveyScore > 10
        ) {
          return res.status(400).json({
            success: false,
            error:
              "If provided, the Court Study score must be an integer from 1 through 10",
          });
        }
      }

      const participant =
        await prisma.courtStudyParticipant.findUnique({
          where: {
            invitationToken: token,
          },
          include: {
            courtStudyMeeting: true,
          },
        });

      if (!participant || !participant.courtStudyMeeting) {
        return res.status(404).json({
          success: false,
          error: "Participant registration invitation not found",
        });
      }

      const meeting = participant.courtStudyMeeting;

      const zoomRegistrationUrl = String(
        meeting.zoomRegistrationUrl || ""
      ).trim();

      const publicInvitationToken = String(
        meeting.publicInvitationToken || ""
      ).trim();

      const usesZoomRegistration =
        Boolean(zoomRegistrationUrl);

      const nextUrl = usesZoomRegistration
        ? zoomRegistrationUrl
        : publicInvitationToken
          ? `https://courtofcompassion.com/court-study/waiting?token=${encodeURIComponent(publicInvitationToken)}`
          : "";

      if (!nextUrl) {
        return res.status(400).json({
          success: false,
          error:
            "Meeting access is not yet available for this Court Study",
        });
      }

      const now = new Date();

      const surveyResponseProvided =
        preSurveyScore !== null ||
        Boolean(preSurveyStatement);

      const updatedParticipant =
        await prisma.courtStudyParticipant.update({
          where: {
            id: participant.id,
          },
          data: {
            firstName,
            lastName,
            status: "REGISTERED",
            registeredAt:
              participant.registeredAt || now,

            preSurveyScore:
              preSurveyScore !== null
                ? preSurveyScore
                : participant.preSurveyScore,

            preSurveyStatement:
              preSurveyStatement
                ? preSurveyStatement
                : participant.preSurveyStatement,

            preSurveySubmittedAt:
              surveyResponseProvided
                ? now
                : participant.preSurveySubmittedAt,
          },
        });

      return res.status(200).json({
        success: true,
        participant: {
          email: updatedParticipant.email,
          firstName: updatedParticipant.firstName,
          lastName: updatedParticipant.lastName,
          status: updatedParticipant.status,
          registeredAt:
            updatedParticipant.registeredAt,
          preSurveyScore:
            updatedParticipant.preSurveyScore,
          preSurveyStatement:
            updatedParticipant.preSurveyStatement,
        },
        nextStep: usesZoomRegistration
          ? "ZOOM_REGISTRATION"
          : "COURT_WAITING_ROOM",
        nextUrl,
      });
    } catch (err) {
      console.error(
        "❌ POST /api/court-study/participant-registration/:token error:",
        err
      );

      return res.status(500).json({
        success: false,
        error: String(err),
      });
    }
  }
);

// =====================================================
// Public: load Court Study post-session reflection
// =====================================================
app.get(
  "/api/court-study/post-survey/:token",
  async (req, res) => {
    try {
      const token = String(req.params.token || "").trim();

      if (!token) {
        return res.status(400).json({
          success: false,
          error: "Participant post-session token is required",
        });
      }

      const participant =
        await prisma.courtStudyParticipant.findUnique({
          where: {
            invitationToken: token,
          },
          include: {
            courtStudyMeeting: {
              include: {
                courtStudyRequest: {
                  include: {
                    recording: true,
                  },
                },
              },
            },
          },
        });

      if (!participant || !participant.courtStudyMeeting) {
        return res.status(404).json({
          success: false,
          error: "Post-session reflection invitation not found",
        });
      }

      if (
        String(participant.status || "")
          .trim()
          .toUpperCase() !== "REGISTERED"
      ) {
        return res.status(403).json({
          success: false,
          error:
            "This participant has not completed Court Study registration",
        });
      }

      const meeting = participant.courtStudyMeeting;
      const courtStudyRequest = meeting.courtStudyRequest;

      if (!courtStudyRequest) {
        return res.status(404).json({
          success: false,
          error: "Court Study request not found",
        });
      }

      if (
        String(courtStudyRequest.status || "")
          .trim()
          .toUpperCase() !== "COMPLETED"
      ) {
        return res.status(403).json({
          success: false,
          error:
            "The post-session reflection is not yet available for this Court Study",
        });
      }

// Book Study: reflections are available only after
// the scheduled session has ended.
if (
  String(courtStudyRequest.studyFocusType || "")
    .trim()
    .toUpperCase() === "BOOK_STUDY"
) {
  const scheduledEndMs = meeting.scheduledEnd
    ? new Date(meeting.scheduledEnd).getTime()
    : NaN;

  if (
    !Number.isFinite(scheduledEndMs) ||
    Date.now() < scheduledEndMs
  ) {
    return res.status(403).json({
      success: false,
      error:
        "Book Study post-session reflections are not available until the scheduled session has ended.",
    });
  }
}
      
      let selectedRulesSections = [];

      try {
        const rawSelectedRulesSections =
          courtStudyRequest.selectedRulesSections;

        if (Array.isArray(rawSelectedRulesSections)) {
          selectedRulesSections = rawSelectedRulesSections;
        } else if (
          typeof rawSelectedRulesSections === "string" &&
          rawSelectedRulesSections.trim()
        ) {
          const parsedSelectedRulesSections =
            JSON.parse(rawSelectedRulesSections);

          selectedRulesSections = Array.isArray(
            parsedSelectedRulesSections
          )
            ? parsedSelectedRulesSections
            : [parsedSelectedRulesSections];
        }
      } catch (parseError) {
        console.warn(
          "Could not parse selectedRulesSections for post-session reflection:",
          parseError
        );
      }

      const selectedRulesSection =
        selectedRulesSections.find((section) =>
          String(section?.videoUrl || "").trim()
        ) ||
        selectedRulesSections[0] ||
        null;

      const isRulesStudy = Boolean(selectedRulesSection);

      const materialTitle = isRulesStudy
        ? [
            selectedRulesSection?.chapterTitle,
            selectedRulesSection?.sectionTitle,
          ]
            .filter(Boolean)
            .join(" — ") ||
          meeting.title ||
          "Court Study"
        : courtStudyRequest.recording?.title ||
          meeting.title ||
          "Court of Compassion Interview";

      const hostGroupName = String(
        courtStudyRequest.hostGroupName ||
        courtStudyRequest.churchName ||
        "Court of Compassion"
      ).trim();

// Retrieve previously saved Book Study reflection answers.
// Court Study behavior remains unchanged.
const isBookStudyReflection =
  String(courtStudyRequest.studyFocusType || "")
    .trim()
    .toUpperCase() === "BOOK_STUDY";

const bookStudyAnswers = isBookStudyReflection
  ? await prisma.bookStudyReflectionAnswer.findMany({
      where: {
        courtStudyParticipantId: participant.id,
      },
      orderBy: {
        questionSortOrder: "asc",
      },
      select: {
        cmsQuestionId: true,
        questionSortOrder: true,
        questionTextSnapshot: true,
        responseText: true,
        responseScore: true,
        scaleLabelSnapshot: true,
        submittedAt: true,
      },
    })
  : [];
      
      return res.status(200).json({
        success: true,
...(isBookStudyReflection ? { bookStudyAnswers } : {}),
        participant: {
          email: participant.email,
          firstName: participant.firstName,
          lastName: participant.lastName,
          status: participant.status,

          preSurveyScore:
            participant.preSurveyScore,
          preSurveyStatement:
            participant.preSurveyStatement,
          preSurveySubmittedAt:
            participant.preSurveySubmittedAt,

          postSurveyScore:
            participant.postSurveyScore,
          postSurveyStatement:
            participant.postSurveyStatement,
          postSurveyInvitedAt:
            participant.postSurveyInvitedAt,
          postSurveySubmittedAt:
            participant.postSurveySubmittedAt,
        },

        courtStudy: {
          hostGroupName,
          studyFocusType: courtStudyRequest.studyFocusType,
          ...(isBookStudyReflection
  ? {
      organizerName: String(
        courtStudyRequest.organizerName || ""
      ).trim(),
    }
  : {}),
          materialTitle,
          scheduledStart: meeting.scheduledStart,
          scheduledEnd: meeting.scheduledEnd,
          timezone: meeting.timezone,
        },
      });
    } catch (err) {
      console.error(
        "❌ GET /api/court-study/post-survey/:token error:",
        err
      );

      return res.status(500).json({
        success: false,
        error: String(err),
      });
    }
  }
);

// =====================================================
// Public: submit Court Study post-session reflection
// =====================================================
app.post(
  "/api/court-study/post-survey/:token",
  async (req, res) => {
    try {
      const token = String(req.params.token || "").trim();

      if (!token) {
        return res.status(400).json({
          success: false,
          error: "Participant post-session token is required",
        });
      }

      const rawPostSurveyScore =
        req.body?.postSurveyScore;

      const postSurveyStatement = String(
        req.body?.postSurveyStatement || ""
      ).trim();

      const postSurveyStatementWordCount =
  postSurveyStatement
    ? postSurveyStatement.split(/\s+/).length
    : 0;

if (postSurveyStatementWordCount > 500) {
  return res.status(400).json({
    success: false,
    error:
      "The post-session statement must not exceed 500 words",
  });
}

      let postSurveyScore = null;

      if (
        rawPostSurveyScore !== undefined &&
        rawPostSurveyScore !== null &&
        String(rawPostSurveyScore).trim() !== ""
      ) {
        postSurveyScore = Number(rawPostSurveyScore);

        if (
          !Number.isInteger(postSurveyScore) ||
          postSurveyScore < 1 ||
          postSurveyScore > 10
        ) {
          return res.status(400).json({
            success: false,
            error:
              "If provided, the post-session score must be an integer from 1 through 10",
          });
        }
      }

      if (
        postSurveyScore === null &&
        !postSurveyStatement
      ) {
        return res.status(400).json({
          success: false,
          error:
            "Enter a score or statement to submit a post-session reflection",
        });
      }

      const participant =
        await prisma.courtStudyParticipant.findUnique({
          where: {
            invitationToken: token,
          },
          include: {
            courtStudyMeeting: {
              include: {
                courtStudyRequest: true,
              },
            },
          },
        });

      if (!participant || !participant.courtStudyMeeting) {
        return res.status(404).json({
          success: false,
          error: "Post-session reflection invitation not found",
        });
      }

      if (
        String(participant.status || "")
          .trim()
          .toUpperCase() !== "REGISTERED"
      ) {
        return res.status(403).json({
          success: false,
          error:
            "This participant has not completed Court Study registration",
        });
      }

      const courtStudyRequest =
        participant.courtStudyMeeting.courtStudyRequest;

      if (!courtStudyRequest) {
        return res.status(404).json({
          success: false,
          error: "Court Study request not found",
        });
      }

      // Book Study reflections use their own response-storage endpoint.
// Preserve the existing Court Study submission workflow.
if (
  String(courtStudyRequest.studyFocusType || "")
    .trim()
    .toUpperCase() === "BOOK_STUDY"
) {
  return res.status(400).json({
    success: false,
    error:
      "Book Study reflections must be submitted through the Book Study reflection endpoint.",
  });
}
      
      if (
        String(courtStudyRequest.status || "")
          .trim()
          .toUpperCase() !== "COMPLETED"
      ) {
        return res.status(403).json({
          success: false,
          error:
            "The post-session reflection is not yet available for this Court Study",
        });
      }

      // Book Study: prevent reflection submission
// before the scheduled session has ended.
if (
  String(courtStudyRequest.studyFocusType || "")
    .trim()
    .toUpperCase() === "BOOK_STUDY"
) {
  const scheduledEnd =
    participant.courtStudyMeeting?.scheduledEnd;

  const scheduledEndMs = scheduledEnd
    ? new Date(scheduledEnd).getTime()
    : NaN;

  if (
    !Number.isFinite(scheduledEndMs) ||
    Date.now() < scheduledEndMs
  ) {
    return res.status(403).json({
      success: false,
      error:
        "Book Study reflections cannot be submitted before the scheduled session has ended.",
    });
  }
}
      
      const now = new Date();

      const updatedParticipant =
        await prisma.courtStudyParticipant.update({
          where: {
            id: participant.id,
          },
          data: {
            postSurveyScore:
              postSurveyScore !== null
                ? postSurveyScore
                : participant.postSurveyScore,

            postSurveyStatement:
              postSurveyStatement
                ? postSurveyStatement
                : participant.postSurveyStatement,

            postSurveySubmittedAt: now,
          },
        });

      return res.status(200).json({
        success: true,
        message:
          "Post-session reflection submitted successfully",

        participant: {
          email: updatedParticipant.email,
          firstName: updatedParticipant.firstName,
          lastName: updatedParticipant.lastName,

          preSurveyScore:
            updatedParticipant.preSurveyScore,
          preSurveyStatement:
            updatedParticipant.preSurveyStatement,

          postSurveyScore:
            updatedParticipant.postSurveyScore,
          postSurveyStatement:
            updatedParticipant.postSurveyStatement,
          postSurveySubmittedAt:
            updatedParticipant.postSurveySubmittedAt,
        },
      });
    } catch (err) {
      console.error(
        "❌ POST /api/court-study/post-survey/:token error:",
        err
      );

      return res.status(500).json({
        success: false,
        error: String(err),
      });
    }
  }
);

// =====================================================
// Public: submit or revise Book Study reflections
// =====================================================
app.post(
  "/api/book-study/post-survey/:token",
  async (req, res) => {
    try {
      const token = String(req.params.token || "").trim();

      if (!token) {
        return res.status(400).json({
          success: false,
          error: "Participant reflection token is required",
        });
      }

      // Verify the registered participant and session.
      const participant =
        await prisma.courtStudyParticipant.findUnique({
          where: { invitationToken: token },
          include: {
            courtStudyMeeting: {
              include: {
                courtStudyRequest: true,
              },
            },
          },
        });

      if (!participant?.courtStudyMeeting) {
        return res.status(404).json({
          success: false,
          error: "Book Study participant not found",
        });
      }

      if (
        String(participant.status || "")
          .trim()
          .toUpperCase() !== "REGISTERED"
      ) {
        return res.status(403).json({
          success: false,
          error: "Participant registration is required",
        });
      }

      const meeting = participant.courtStudyMeeting;
      const request = meeting.courtStudyRequest;

      if (
        String(request?.studyFocusType || "")
          .trim()
          .toUpperCase() !== "BOOK_STUDY"
      ) {
        return res.status(403).json({
          success: false,
          error: "This endpoint is for Book Study only",
        });
      }

      if (
        String(request.status || "")
          .trim()
          .toUpperCase() !== "COMPLETED"
      ) {
        return res.status(403).json({
          success: false,
          error: "The Book Study has not been completed",
        });
      }

      const scheduledEndMs = meeting.scheduledEnd
        ? new Date(meeting.scheduledEnd).getTime()
        : NaN;

      if (
        !Number.isFinite(scheduledEndMs) ||
        Date.now() < scheduledEndMs
      ) {
        return res.status(403).json({
          success: false,
          error:
            "Reflections are available only after the scheduled session has ended",
        });
      }

      // Require exactly five question responses.
      const incomingAnswers = req.body?.answers;

      if (
        !Array.isArray(incomingAnswers) ||
        incomingAnswers.length !== 5
      ) {
        return res.status(400).json({
          success: false,
          error: "Exactly five question entries are required",
        });
      }

      // Load the authoritative Book Study questions from Wix CMS.
      const wixQuestions = await queryWixCollection(
        "bookstudyreflectionquestions"
      );

      const activeWixQuestions = wixQuestions.filter(
        (question) => question.active === true
      );

      const wixQuestionsByOrder = new Map();
      const wixQuestionIds = new Set();

      let invalidWixQuestions =
        activeWixQuestions.length !== 5;

      for (const question of activeWixQuestions) {
        const order = Number(question.sortOrder);
        const id = String(question._id || "").trim();
        const text = String(question.questionText || "").trim();

        if (
          !Number.isInteger(order) ||
          order < 1 ||
          order > 5 ||
          !id ||
          !text ||
          wixQuestionsByOrder.has(order) ||
          wixQuestionIds.has(id)
        ) {
          invalidWixQuestions = true;
          break;
        }

        wixQuestionsByOrder.set(order, { id, text });
        wixQuestionIds.add(id);
      }

      if (
        invalidWixQuestions ||
        wixQuestionsByOrder.size !== 5
      ) {
        return res.status(503).json({
          success: false,
          error:
            "Book Study reflection questions are not correctly configured.",
        });
      }

      // Scale direction: 1 = strongest, 10 = not at all.
      const scaleLabels = [
        "Very strongly",
        "Strongly",
        "Quite strongly",
        "Noticeably",
        "Moderately",
        "Somewhat",
        "Mildly",
        "Slightly",
        "Barely",
        "Not at all",
      ];

      const validatedAnswers = [];
      const seenOrders = new Set();
      const seenIds = new Set();

      for (const answer of incomingAnswers) {
        const order = Number(answer?.questionSortOrder);
        const cmsQuestionId =
          typeof answer?.cmsQuestionId === "string"
            ? answer.cmsQuestionId.trim()
            : "";
        const questionText =
          typeof answer?.questionTextSnapshot === "string"
            ? answer.questionTextSnapshot.trim()
            : "";

        const wixQuestion = wixQuestionsByOrder.get(order);
        
        if (
          !Number.isInteger(order) ||
          order < 1 ||
          order > 5 ||
          !cmsQuestionId ||
          cmsQuestionId.length > 128 ||
          !questionText ||
          questionText.length > 4000 ||
          seenOrders.has(order) ||
seenIds.has(cmsQuestionId) ||
!wixQuestion ||
wixQuestion.id !== cmsQuestionId ||
wixQuestion.text !== questionText
        ) {
          return res.status(400).json({
            success: false,
            error: "Invalid or duplicate Book Study question",
          });
        }

        seenOrders.add(order);
        seenIds.add(cmsQuestionId);

        if (
          answer?.responseText != null &&
          typeof answer.responseText !== "string"
        ) {
          return res.status(400).json({
            success: false,
            error: `Question ${order} has invalid response text`,
          });
        }

        const responseText =
          String(answer.responseText || "").trim() || null;

        if (
          responseText &&
          responseText.split(/\s+/).length > 500
        ) {
          return res.status(400).json({
            success: false,
            error: `Question ${order} exceeds 500 words`,
          });
        }

        const hasScore =
          answer.responseScore !== undefined &&
          answer.responseScore !== null &&
          answer.responseScore !== "";

        let responseScore = null;
        let scaleLabelSnapshot = null;

        if (order === 5) {
          if (hasScore) {
            responseScore = Number(answer.responseScore);

            if (
              !Number.isInteger(responseScore) ||
              responseScore < 1 ||
              responseScore > 10
            ) {
              return res.status(400).json({
                success: false,
                error: "Question 5 requires a score from 1 to 10",
              });
            }

            scaleLabelSnapshot =
              scaleLabels[responseScore - 1];
          }

          if (responseText && responseScore === null) {
            return res.status(400).json({
              success: false,
              error:
                "Select a Question 5 rating before explaining it",
            });
          }
        } else if (hasScore) {
          return res.status(400).json({
            success: false,
            error: `Question ${order} accepts narrative text only`,
          });
        }

        validatedAnswers.push({
          cmsQuestionId,
          questionSortOrder: order,
          questionTextSnapshot: wixQuestion.text,
          responseText,
          responseScore,
          scaleLabelSnapshot,
        });
      }

      if (
        !validatedAnswers.some(
          (answer) =>
            answer.responseText ||
            answer.responseScore !== null
        )
      ) {
        return res.status(400).json({
          success: false,
          error: "Provide at least one reflection answer",
        });
      }

      // Save or revise all five answers atomically.
      const now = new Date();

      await prisma.$transaction(async (tx) => {
        const existingAnswers =
          await tx.bookStudyReflectionAnswer.findMany({
            where: {
              courtStudyParticipantId: participant.id,
            },
            select: {
              cmsQuestionId: true,
              questionSortOrder: true,
            },
          });

        // Do not silently replace answers with different
        // CMS question IDs if the questionnaire changes.
        if (existingAnswers.length > 0) {
          const incomingByOrder = new Map(
            validatedAnswers.map((answer) => [
              answer.questionSortOrder,
              answer.cmsQuestionId,
            ])
          );

          if (
            existingAnswers.length !== 5 ||
            existingAnswers.some(
              (answer) =>
                incomingByOrder.get(answer.questionSortOrder) !==
                answer.cmsQuestionId
            )
          ) {
            const error = new Error(
              "The questionnaire has changed since your earlier submission"
            );
            error.httpStatus = 409;
            throw error;
          }
        }

        for (const answer of validatedAnswers) {
          await tx.bookStudyReflectionAnswer.upsert({
            where: {
              courtStudyParticipantId_cmsQuestionId: {
                courtStudyParticipantId: participant.id,
                cmsQuestionId: answer.cmsQuestionId,
              },
            },
            create: {
              courtStudyParticipantId: participant.id,
              ...answer,
              submittedAt: now,
            },
            update: {
              questionTextSnapshot:
                answer.questionTextSnapshot,
              responseText: answer.responseText,
              responseScore: answer.responseScore,
              scaleLabelSnapshot:
                answer.scaleLabelSnapshot,
              submittedAt: now,
            },
          });
        }
      });

      return res.status(200).json({
        success: true,
        message: "Book Study reflections saved successfully",
        savedAnswerCount: 5,
        revisionsAllowed: true,
      });
    } catch (err) {
      if (err?.httpStatus === 409) {
        return res.status(409).json({
          success: false,
          error: err.message,
        });
      }

      console.error(
        "Book Study reflection submission error:",
        err
      );

      return res.status(500).json({
        success: false,
        error: "Unable to save Book Study reflections",
      });
    }
  }
);

// =====================================================
// Admin: view registered participants for a Court Study
// =====================================================
app.get(
  "/api/court-study-requests/:id/registrants",
  requireAdminToken,
  async (req, res) => {
    try {
      const requestId = String(req.params.id || "").trim();

      if (!requestId) {
        return res.status(400).json({
          success: false,
          error: "Court Study request ID is required",
        });
      }

      const courtStudyRequest =
        await prisma.courtStudyRequest.findUnique({
          where: {
            id: requestId,
          },
          include: {
            courtStudyMeeting: {
              include: {
                courtParticipants: {
                  where: {
                    status: "REGISTERED",
                  },
                  orderBy: {
                    registeredAt: "desc",
                  },
                },
                zoomRegistrants: {
                  orderBy: {
                    registeredAt: "desc",
                  },
                },
              },
            },
          },
        });

      if (!courtStudyRequest) {
        return res.status(404).json({
          success: false,
          error: "Court Study request not found",
        });
      }

      const meeting = courtStudyRequest.courtStudyMeeting;

      if (!meeting) {
        return res.status(404).json({
          success: false,
          error:
            "This Court Study request does not have a scheduled meeting",
        });
      }

      const courtParticipants =
        meeting.courtParticipants || [];

      const zoomRegistrants =
        meeting.zoomRegistrants || [];

      const participantMap = new Map();

      for (const participant of courtParticipants) {
        const emailKey = String(
          participant.email || ""
        )
          .trim()
          .toLowerCase();

        const key =
          emailKey || `court:${participant.id}`;

        participantMap.set(key, {
          id: participant.id,
          zoomRegistrantId: null,
          firstName: participant.firstName,
          lastName: participant.lastName,
          email: participant.email,
          registrationStatus: participant.status,
          lastEventType:
            "court.registration_completed",
          registeredAt: (
            participant.registeredAt ||
            participant.invitedAt
          ).toISOString(),
          canceledAt: null,
          source: "COURT",
          preSurveyScore:
            participant.preSurveyScore,
          preSurveyStatement:
            participant.preSurveyStatement,
          preSurveySubmittedAt:
            participant.preSurveySubmittedAt
              ? participant.preSurveySubmittedAt.toISOString()
              : null,
        });
      }

      for (const registrant of zoomRegistrants) {
        const emailKey = String(
          registrant.email || ""
        )
          .trim()
          .toLowerCase();

        const key =
          emailKey ||
          `zoom:${registrant.zoomRegistrantId}`;

        const existing =
          participantMap.get(key);

        const zoomData = {
          id: existing?.id || registrant.id,
          zoomRegistrantId:
            registrant.zoomRegistrantId,
          firstName:
            existing?.firstName ||
            registrant.firstName,
          lastName:
            existing?.lastName ||
            registrant.lastName,
          email:
            existing?.email ||
            registrant.email,
          registrationStatus:
            existing?.registrationStatus ||
            registrant.registrationStatus ||
            "REGISTERED",
          lastEventType:
            registrant.lastEventType,
          registeredAt:
            existing?.registeredAt ||
            registrant.registeredAt.toISOString(),
          canceledAt: registrant.canceledAt
            ? registrant.canceledAt.toISOString()
            : null,
          source: existing
            ? "COURT_AND_ZOOM"
            : "ZOOM",
          preSurveyScore:
            existing?.preSurveyScore ?? null,
          preSurveyStatement:
            existing?.preSurveyStatement ?? null,
          preSurveySubmittedAt:
            existing?.preSurveySubmittedAt ?? null,
        };

        participantMap.set(key, zoomData);
      }

      // For COMMUNITY_HOSTED sessions, also read the current
// registrant list directly from the organizer's Zoom account.
// This exercises the Zoom OAuth
// meeting:read:list_registrants scope while preserving the
// Court-side participant records above.
if (
  courtStudyRequest.meetingFormat === "COMMUNITY_HOSTED" &&
  meeting.zoomMeetingId
) {
  try {
    const accessToken =
      await getCourtStudyHostZoomAccessToken({
        organizerEmail: String(
          courtStudyRequest.organizerEmail || ""
        )
          .trim()
          .toLowerCase(),
        oauthEnvironment:
          courtStudyRequest.zoomOAuthEnvironment ||
          "PRODUCTION",
      });

    let nextPageToken = "";

    do {
      const zoomUrl = new URL(
        `https://api.zoom.us/v2/meetings/${encodeURIComponent(
          String(meeting.zoomMeetingId)
        )}/registrants`
      );

      zoomUrl.searchParams.set("page_size", "300");

      if (nextPageToken) {
        zoomUrl.searchParams.set(
          "next_page_token",
          nextPageToken
        );
      }

      const zoomResponse = await fetch(
        zoomUrl.toString(),
        {
          headers: {
            Authorization: `Bearer ${accessToken}`,
          },
        }
      );

      const zoomData = await zoomResponse
        .json()
        .catch(() => ({}));

      if (!zoomResponse.ok) {
        console.warn(
          "⚠️ ZOOM LIVE REGISTRANTS LOOKUP FAILED:",
          zoomData
        );

        break;
      }

      if (Array.isArray(zoomData.registrants)) {
        for (const registrant of zoomData.registrants) {
          const email = String(
            registrant.email || ""
          )
            .trim()
            .toLowerCase();

          const key =
            email ||
            `zoom-live:${String(
              registrant.id || ""
            ).trim()}`;

          const existing =
            participantMap.get(key);

          participantMap.set(key, {
            id: existing?.id || null,
            zoomRegistrantId:
              registrant.id ||
              existing?.zoomRegistrantId ||
              null,
            firstName:
              existing?.firstName ||
              registrant.first_name ||
              null,
            lastName:
              existing?.lastName ||
              registrant.last_name ||
              null,
            email:
              existing?.email ||
              registrant.email ||
              null,
            registrationStatus:
              existing?.registrationStatus ||
              registrant.status ||
              "REGISTERED",
            lastEventType:
              existing?.lastEventType ||
              "zoom.live_registrant",
            registeredAt:
              existing?.registeredAt ||
              registrant.create_time ||
              new Date().toISOString(),
            canceledAt:
              existing?.canceledAt || null,
            source: existing
              ? "COURT_AND_ZOOM"
              : "ZOOM",
            preSurveyScore:
              existing?.preSurveyScore ?? null,
            preSurveyStatement:
              existing?.preSurveyStatement ?? null,
            preSurveySubmittedAt:
              existing?.preSurveySubmittedAt ?? null,
          });
        }
      }

      nextPageToken = String(
        zoomData.next_page_token || ""
      ).trim();
    } while (nextPageToken);
  } catch (zoomRegistrantError) {
    console.warn(
      "⚠️ ZOOM LIVE REGISTRANTS LOOKUP ERROR:",
      zoomRegistrantError
    );
  }
}
      
      const registrants =
        Array.from(participantMap.values()).sort(
          (a, b) =>
            new Date(b.registeredAt).getTime() -
            new Date(a.registeredAt).getTime()
        );

      const cancelledCount =
        registrants.filter(
          (registrant) =>
            Boolean(registrant.canceledAt) ||
            registrant.lastEventType ===
              "meeting.registration_cancelled"
        ).length;

      return res.status(200).json({
        success: true,
        courtStudyRequestId:
          courtStudyRequest.id,

        meeting: {
          id: meeting.id,
          title: meeting.title,
          zoomMeetingId:
            meeting.zoomMeetingId,
          scheduledStart:
            meeting.scheduledStart.toISOString(),
          scheduledEnd:
            meeting.scheduledEnd.toISOString(),
          timezone: meeting.timezone,
        },

        summary: {
          total: registrants.length,
          active:
            registrants.length -
            cancelledCount,
          cancelled: cancelledCount,
        },

        registrants,
      });
    } catch (err) {
      console.error(
        "❌ GET /api/court-study-requests/:id/registrants error:",
        err
      );

      return res.status(500).json({
        success: false,
        error: String(err),
      });
    }
  }
);

// ================================================
// Admin: view actual Zoom attendance for a Court Study
// ================================================
app.get(
  "/api/court-study-requests/:id/attendance",
  requireAdminToken,
  async (req, res) => {
    try {
      const requestId = String(req.params.id || "").trim();

      if (!requestId) {
        return res.status(400).json({
          success: false,
          error: "Court Study request ID is required",
        });
      }

      const courtStudyRequest =
        await prisma.courtStudyRequest.findUnique({
          where: {
            id: requestId,
          },
          include: {
            courtStudyMeeting: true,
          },
        });

      if (!courtStudyRequest) {
        return res.status(404).json({
          success: false,
          error: "Court Study request not found",
        });
      }

      const meeting = courtStudyRequest.courtStudyMeeting;

      if (!meeting) {
        return res.status(404).json({
          success: false,
          error:
            "This Court Study request does not have a Zoom meeting",
        });
      }

      const zoomMeetingId = String(
        meeting.zoomMeetingId || ""
      ).trim();

      const zoomMeetingUuid = String(
        meeting.zoomMeetingUuid || ""
      ).trim();

      if (!zoomMeetingUuid && !zoomMeetingId) {
        return res.status(404).json({
          success: false,
          error:
            "No Zoom meeting ID or meeting UUID is available for this Court Study",
        });
      }

      let accessToken;

if (
  courtStudyRequest.meetingFormat ===
  "COMMUNITY_HOSTED"
) {
  accessToken =
    await getCourtStudyHostZoomAccessToken({
      organizerEmail: String(
        courtStudyRequest.organizerEmail || ""
      )
        .trim()
        .toLowerCase(),
      oauthEnvironment:
        courtStudyRequest.zoomOAuthEnvironment ||
        "PRODUCTION",
    });
} else {
  accessToken = await getS2SAccessToken();
}

      const meetingIdentifier = zoomMeetingUuid
        ? encodeURIComponent(
            encodeURIComponent(zoomMeetingUuid)
          )
        : encodeURIComponent(zoomMeetingId);

      const participants = [];
      let nextPageToken = "";

      do {
        const zoomUrl = new URL(
          `https://api.zoom.us/v2/past_meetings/${meetingIdentifier}/participants`
        );

        zoomUrl.searchParams.set("page_size", "300");

        if (nextPageToken) {
          zoomUrl.searchParams.set(
            "next_page_token",
            nextPageToken
          );
        }

        const zoomResponse = await fetch(
          zoomUrl.toString(),
          {
            headers: {
              Authorization: `Bearer ${accessToken}`,
            },
          }
        );

        const zoomData = await zoomResponse
          .json()
          .catch(() => ({}));

        if (!zoomResponse.ok) {
          console.error(
            "❌ ZOOM PAST MEETING PARTICIPANTS ERROR:",
            zoomData
          );

          return res.status(zoomResponse.status).json({
            success: false,
            error:
              zoomData?.message ||
              "Unable to retrieve Zoom attendance",
          });
        }

        if (Array.isArray(zoomData.participants)) {
          participants.push(...zoomData.participants);
        }

        nextPageToken = String(
          zoomData.next_page_token || ""
        ).trim();
      } while (nextPageToken);

      return res.status(200).json({
        success: true,
        requestId,
        zoomMeetingId: zoomMeetingId || null,
        zoomMeetingUuid: zoomMeetingUuid || null,
        totalAttendanceEntries: participants.length,
        participants: participants.map((participant) => ({
          participantId: participant.id || null,
          userId: participant.user_id || null,
          name: participant.name || null,
          email: participant.user_email || null,
          joinTime: participant.join_time || null,
          leaveTime: participant.leave_time || null,
          durationSeconds:
            participant.duration !== undefined
              ? Number(participant.duration)
              : null,
        })),
      });
    } catch (err) {
      console.error(
        "❌ GET /api/court-study-requests/:id/attendance error:",
        err
      );

      return res.status(500).json({
        success: false,
        error: String(err),
      });
    }
  }
);

// ==================================================
// Admin: send the Court Study invitation package
// to the pastor
// ==================================================
async function sendCourtStudyInvitationInternal({
  requestId,
}) {
  requestId = String(requestId || "").trim();

  if (!requestId) {
  return {
    success: false,
    statusCode: 400,
    responseBody: {
      success: false,
      error: "Court Study request ID is required",
    },
  };
}  

    let meetingId = null;
    let pastorEmailForAudit = null;
    let invitationSendStarted = false;
    let invitationSendSucceeded = false;

    try {
      const courtStudyRequest =
        await prisma.courtStudyRequest.findUnique({
          where: {
            id: requestId,
          },
          include: {
            recording: true,
            courtStudyMeeting: true,
          },
        });

      if (!courtStudyRequest) {
  return {
    success: false,
    statusCode: 404,
    responseBody: {
      success: false,
      error: "Court Study request not found",
    },
  };
}

      const meeting = courtStudyRequest.courtStudyMeeting;
      const recording = courtStudyRequest.recording;

      if (
        !["SCHEDULED", "SESSION_READY"].includes(
          courtStudyRequest.status
        ) ||
        !meeting ||
        meeting.status !== "SCHEDULED" ||
        !meeting.zoomMeetingId
      ) {
        return {
          success: false,
          statusCode: 409,
          responseBody: {
            success: false,
            error:
              "The Court Study must have an active scheduled Zoom meeting before its invitation can be sent.",
          },
        };
      }

      meetingId = meeting.id;

      const pastorName = String(
  courtStudyRequest.organizerName ||
  courtStudyRequest.pastorName ||
  ""
).trim();

const pastorEmail = String(
  courtStudyRequest.organizerEmail ||
  courtStudyRequest.pastorEmail ||
  ""
).trim();

const churchName = String(
  courtStudyRequest.hostGroupName ||
  courtStudyRequest.churchName ||
  ""
).trim();

      pastorEmailForAudit = pastorEmail;

      let selectedRulesSections = [];

try {
  const rawSelectedRulesSections =
    courtStudyRequest.selectedRulesSections;

  if (Array.isArray(rawSelectedRulesSections)) {
    selectedRulesSections = rawSelectedRulesSections;
  } else if (
    typeof rawSelectedRulesSections === "string" &&
    rawSelectedRulesSections.trim()
  ) {
    const parsedSelectedRulesSections =
      JSON.parse(rawSelectedRulesSections);

    selectedRulesSections = Array.isArray(
      parsedSelectedRulesSections
    )
      ? parsedSelectedRulesSections
      : [parsedSelectedRulesSections];
  }
} catch (parseError) {
  console.warn("Community study invitation content could not be parsed", {
    requestId,
    stage: "invitation_content",
    code: parseError?.code || "CONTENT_PARSE_FAILED",
  });
}

const selectedRulesSection =
  selectedRulesSections.find((section) =>
    String(section?.videoUrl || "").trim()
  ) ||
  selectedRulesSections[0] ||
  null;

const isRulesStudy =
  String(courtStudyRequest.studyFocusType || "")
    .trim()
    .toUpperCase() === "RULES_OF_PROCEDURE" ||
  Boolean(selectedRulesSection);

const isBookStudy =
  String(courtStudyRequest.studyFocusType || "")
    .trim()
    .toUpperCase() === "BOOK_STUDY";
const studyDisplayName =
  isBookStudy ? "Book Study" : "Court Study";
      
const rulesVideoUrl = String(
  selectedRulesSection?.videoUrl || ""
).trim();

const interviewRecordingUrl = String(
  recording?.recordingUrl || ""
).trim();

const recordingUrl = isRulesStudy
  ? rulesVideoUrl
  : isBookStudy
    ? ""
    : interviewRecordingUrl;

const podcastUrl =
  isRulesStudy || isBookStudy
    ? ""
    : String(recording?.podcastUrl || "").trim();

const bookExcerptText = isBookStudy
  ? convert(
      String(courtStudyRequest.bookExcerptHtml || ""),
      {
        wordwrap: false,
        selectors: [
          {
            selector: "p",
            options: {
              leadingLineBreaks: 0,
              trailingLineBreaks: 2,
            },
          },
        ],
      }
    ).trim()
  : "";

const bookExcerptPreviewText =
  isBookStudy && bookExcerptText
    ? (
        bookExcerptText.length > 1000
          ? `${bookExcerptText
              .slice(0, 1000)
              .replace(/\s+\S*$/, "")
              .trim()}…`
          : bookExcerptText
      )
    : "";
      
const registrationUrl = String(
  meeting.zoomRegistrationUrl || ""
).trim();

const joinUrl = String(
  meeting.zoomJoinUrl || ""
).trim();

const usesZoomRegistration = Boolean(registrationUrl);
const participantZoomUrl =
  courtStudyRequest.meetingFormat === "COMMUNITY_HOSTED"
    ? registrationUrl || joinUrl
    : registrationUrl;

const missingFields = [];

if (!pastorEmail) {
  missingFields.push("pastorEmail");
}

if (
  !isRulesStudy &&
  !isBookStudy &&
  !recordingUrl
) {
  missingFields.push("recordingUrl");
}

if (!participantZoomUrl) {
  missingFields.push("zoomRegistrationUrlOrJoinUrl");
}

      if (missingFields.length > 0) {
  return {
    success: false,
    statusCode: 400,
    responseBody: {
      success: false,
      error:
        "The pastor invitation cannot be sent because required information is missing",
      missingFields,
    },
  };
}

      let confirmedSchedule = null;
      let readableSessionTime =
        "Confirmed local session details unavailable";

      try {
        const timezone =
          resolveConfirmedPresentationTimezone({
            meetingTimezone: meeting.timezone,
            requestTimezone: courtStudyRequest.timezone,
          });
        confirmedSchedule =
          formatConfirmedStudySchedule({
            scheduledStart: meeting.scheduledStart,
            scheduledEnd: meeting.scheduledEnd,
            timezone,
          });
        readableSessionTime =
          `${confirmedSchedule.readable} — ${timezone}`;
      } catch (schedulePresentationError) {
        console.warn("Session Ready schedule presentation unavailable", {
          requestId,
          stage: "invitation_presentation",
          code: "INVALID_PRESENTATION_SCHEDULE",
        });
      }

      const interviewTitle = isRulesStudy
  ? [
      selectedRulesSection?.chapterTitle,
      selectedRulesSection?.sectionTitle,
    ]
      .filter(Boolean)
      .join(" — ") ||
    meeting.title ||
    "Rules of Court Procedure"
  : isBookStudy
    ? [
        "Emet the Amicus",
        courtStudyRequest.bookPartNumber
          ? `Part ${courtStudyRequest.bookPartNumber}`
          : null,
        courtStudyRequest.bookPartTitle || null,
        courtStudyRequest.bookChapterNumber
          ? `Chapter ${courtStudyRequest.bookChapterNumber}`
          : null,
      ]
        .filter(Boolean)
        .join(" — ")
    : recording?.title ||
      meeting.title ||
      "Court of Compassion Interview";

      let publicInvitationToken = String(
  meeting.publicInvitationToken || ""
).trim();

     publicInvitationToken =
       await resolveCourtStudyInvitationToken({
         currentToken: publicInvitationToken,
         createToken: () =>
           crypto.randomBytes(32).toString("hex"),
         claimToken: (candidateToken) =>
           prisma.courtStudyMeeting.updateMany({
             where: {
               id: meeting.id,
               status: "SCHEDULED",
               zoomMeetingId: meeting.zoomMeetingId,
               publicInvitationToken: null,
               courtStudyRequest: {
                 is: {
                   id: requestId,
                   status: {
                     in: ["SCHEDULED", "SESSION_READY"],
                   },
                 },
               },
             },
             data: {
               publicInvitationToken: candidateToken,
             },
           }),
         loadToken: async () => {
           const latestMeeting =
             await prisma.courtStudyMeeting.findUnique({
               where: {
                 id: meeting.id,
               },
               select: {
                 publicInvitationToken: true,
               },
             });

           return latestMeeting?.publicInvitationToken;
         },
       });

     meeting.publicInvitationToken =
       publicInvitationToken;

const participantInviteComposerUrl = publicInvitationToken
  ? `https://www.courtofcompassion.com/court-study-participant-invitation?token=${encodeURIComponent(publicInvitationToken)}`
  : "";

const safeParticipantInviteComposerUrl =
  safeEmailHtml(participantInviteComposerUrl);

const bookExcerptUrl =
  isBookStudy && publicInvitationToken
    ? `https://api.courtofcompassion.com/book-study/excerpt/${encodeURIComponent(
        publicInvitationToken
      )}`
    : "";

const safeBookExcerptUrl =
  safeEmailWebUrl(bookExcerptUrl);
      
const memberInvitationText = isRulesStudy
  ? [
      `You are invited to participate in a Court of Compassion Court Study session hosted by ${churchName}.`,
      "",
      `Study Material: ${interviewTitle}`,
      ...(recordingUrl
        ? [
            "",
            "Watch the Selected Court Study Video:",
            recordingUrl,
          ]
        : []),
      "",
      `Session: ${readableSessionTime}`,
      "",
      ...(usesZoomRegistration
  ? [
      "Register for the Zoom Court Study Session:",
      registrationUrl,
      "",
      "Important: Each participant must register separately using the registration link above. Zoom will send each registered participant a personal confirmation email with a unique personal join link.",
    ]
  : [
      "Join the Zoom Court Study Session:",
      participantZoomUrl,
      "",
      "Important: This meeting does not use Zoom participant registration. Use the Zoom join link above to enter the Court Study session.",
    ]),
     ]
    : isBookStudy
  ? [
      "You are invited to participate in a Court of Compassion Book Study session.",
      "",
      `Study Material: ${interviewTitle}`,
      "",
      "Selected Excerpt:",
      bookExcerptPreviewText,

      "",
"Read Full Excerpt:",
bookExcerptUrl,
    
      "",
      `Session: ${readableSessionTime}`,
      "",
      ...(usesZoomRegistration
        ? [
            "Register for the Zoom Book Study Session:",
            registrationUrl,
            "",
            "Important: Each participant must register separately using the registration link above. Zoom will send each registered participant a personal confirmation email with a unique personal join link.",
          ]
        : [
            "Join the Zoom Book Study Session:",
            participantZoomUrl,
            "",
            "Important: This meeting does not use Zoom participant registration. Use the Zoom join link above to enter the Book Study session.",
          ]),
    ]
  : [
      `You are invited to participate in a Court of Compassion Court Study session hosted by ${churchName}.`,
      "",
      `Interview: ${interviewTitle}`,
      `Session: ${readableSessionTime}`,
      "",
      "Watch the Interview Recording:",
      recordingUrl,
      "",
      ...(podcastUrl
        ? [
            "Listen to the Podcast:",
            podcastUrl,
            "",
          ]
        : []),
      ...(usesZoomRegistration
  ? [
      "Register for the Zoom Court Study Session:",
      registrationUrl,
      "",
      "Important: Each participant must register separately using the registration link above. Zoom will send each registered participant a personal confirmation email with a unique personal join link.",
    ]
  : [
      "Join the Zoom Court Study Session:",
      participantZoomUrl,
      "",
      "Important: This meeting does not use Zoom participant registration. Use the Zoom join link above to enter the Court Study session.",
    ]),
    ].join("\n");

      const subject = isBookStudy
  ? `Book Study Session Ready — ${interviewTitle}`
  : `Court Study Session Ready — ${interviewTitle}`;

      const isCommunityHosted =
  courtStudyRequest.meetingFormat === "COMMUNITY_HOSTED";

       const hostGroupName = String(
        courtStudyRequest.hostGroupName ||
        courtStudyRequest.churchName ||
        ""
      ).trim();
      
      const organizerName = String(
        courtStudyRequest.organizerName ||
        courtStudyRequest.pastorName ||
        ""
      ).trim();
      
      const recipientName = isCommunityHosted
  ? organizerName || "Court Study Organizer"
  : pastorName || "Pastor";

const hostLabel = "Host Group or Community";

const hostDisplayName = isCommunityHosted
  ? hostGroupName
  : churchName;

const studyTypeLabel = isBookStudy
  ? "Book Study"
  : "Court Study";

const organizerStartUrl = isCommunityHosted
  ? buildNativeOrganizerStartUrl(
      meeting.zoomMeetingId,
      joinUrl
    )
  : joinUrl;

const organizerRecoveryGuidance =
  "The organizer start link could not be verified. Sign in to the same Zoom account you connected when scheduling. If you need help starting the session, contact Court of Compassion support. Your meeting remains scheduled; do not create another meeting or repeat Zoom authorization.";

if (isCommunityHosted && !organizerStartUrl) {
  console.warn("Organizer Zoom start link could not be verified", {
    requestId,
    code: "INVALID_ORGANIZER_ZOOM_START_LINK",
  });
}

const organizerAccessPlainTextLines = isCommunityHosted
  ? organizerStartUrl
    ? [
        "PRIVATE ORGANIZER MEETING ACCESS",
        `When you are ready to begin your session, click the button below. Use the same Zoom account you connected when scheduling this ${studyTypeLabel}.`,
        `Start My ${studyTypeLabel}:`,
        organizerStartUrl,
        "This link is for the organizer only. Please use the participant invitation above to invite others.",
        "",
      ]
    : [
        "PRIVATE ORGANIZER MEETING ACCESS",
        organizerRecoveryGuidance,
        "",
      ]
  : joinUrl
    ? [
        "PRIVATE ORGANIZER ZOOM ACCESS",
        joinUrl,
        "Use this link only to join the scheduled session as the organizer, not to distribute invitations.",
        "",
      ]
    : [];
      
      const plainTextBody = isRulesStudy
  ? [
      `Dear ${recipientName},`,
      "",
      "Your Court of Compassion Court Study session is ready.",
      "",
      `${hostLabel}: ${hostDisplayName}`,
      `Study Material: ${interviewTitle}`,
      `Session: ${readableSessionTime}`,
      "",
      "INVITE COURT STUDY PARTICIPANTS",
      "---------------------------------",
      participantInviteComposerUrl,
      "Use this private organizer action to review the participant invitation and send it through Court-managed registration.",
      "",
      ...organizerAccessPlainTextLines,
      "",
      "READY-MADE PARTICIPANT INVITATION",
      "---------------------------------",
      "",
      memberInvitationText,
      "",
      "Court of Compassion",
    ].join("\n")

    : isBookStudy
  ? [
      `Dear ${String(recipientName || "")
  .trim()
  .replace(/\b\w/g, (char) => char.toUpperCase())},`,
      "",
      "Your Court of Compassion Book Study session is ready.",
      "",
      `Study Material: ${interviewTitle}`,
      `Session: ${readableSessionTime}`,
      "",
      "Selected Excerpt:",
      bookExcerptPreviewText,

      "",
"Read Full Excerpt:",
bookExcerptUrl,
    
      "",
      "INVITE BOOK STUDY PARTICIPANTS",
      "---------------------------------",
      participantInviteComposerUrl,
      "Use this private organizer action to review the participant invitation and send it through Court-managed registration.",
      "",
      ...organizerAccessPlainTextLines,
      "",
      "READY-MADE PARTICIPANT INVITATION",
      "---------------------------------",
      "",
      memberInvitationText,
      "",
      "Court of Compassion",
    ].join("\n")
  : [
        
      `Dear ${recipientName},`,
      "",
      "Your Court of Compassion Court Study session is ready.",
      "",
      `${hostLabel}: ${hostDisplayName}`,
      `Interview: ${interviewTitle}`,
      `Session: ${readableSessionTime}`,
      "",
      ...(podcastUrl
        ? [
            "Listen to Podcast:",
            podcastUrl,
            "",
          ]
        : []),
      "INVITE COURT STUDY PARTICIPANTS",
      "---------------------------------",
      participantInviteComposerUrl,
      "Use this private organizer action to review the participant invitation and send it through Court-managed registration.",
      "",
      ...organizerAccessPlainTextLines,
      "READY-MADE PARTICIPANT INVITATION",
      "-----------------------------------",
      "",
      memberInvitationText,
      "",
      "Court of Compassion",
    ].join("\n");

       const safeRecordingUrl = safeEmailWebUrl(recordingUrl);
       const safePodcastUrl = safeEmailWebUrl(podcastUrl);
        const safeParticipantZoomUrl =
  safeEmailWebUrl(participantZoomUrl);
        const safeOrganizerJoinUrl =
          safeEmailWebUrl(organizerStartUrl);

      const memberEmailSubject = isBookStudy
  ? `Invitation: Book Study — ${interviewTitle}`
  : `Invitation: Court Study — ${interviewTitle}`;

      

      const organizerEmail = String(
        courtStudyRequest.organizerEmail ||
        courtStudyRequest.pastorEmail ||
        ""
      ).trim();

      

      
      
      const memberEmailBody = isCommunityHosted
  ? [
      isBookStudy
  ? "Dear Book Study Participants,"
  : "Dear Court Study Participants,",
      "",
      memberInvitationText,
      "",
      "Regards,",
      organizerName,
      hostGroupName,
    ].join("\n")
  : [
     isBookStudy
  ? "Dear Book Study Participants,"
  : "Dear Court Study Participants,", 
      "",
      memberInvitationText,
      "",
      "Regards,",
     organizerName,
hostGroupName,
    ].join("\n");

const memberMailtoUrl =
  `mailto:?subject=${encodeURIComponent(memberEmailSubject)}` +
  `&body=${encodeURIComponent(memberEmailBody)}`;

const safeMemberMailtoUrl =
  safeEmailHtml(memberMailtoUrl);

      
         const htmlBody = `
        <!doctype html>
        <html lang="en">
          <head>
            <meta charset="utf-8">
            <meta
              name="viewport"
              content="width=device-width, initial-scale=1"
            >
          </head>

          <body
            style="
              margin:0;
              padding:0;
              background:#f7f2e9;
              font-family:Arial,Helvetica,sans-serif;
              color:#172554;
            "
          >
            <table
              role="presentation"
              width="100%"
              cellspacing="0"
              cellpadding="0"
              border="0"
              style="
                width:100%;
                background:#f7f2e9;
                padding:32px 12px;
              "
            >
              <tr>
                <td align="center">

                  <table
                    role="presentation"
                    width="100%"
                    cellspacing="0"
                    cellpadding="0"
                    border="0"
                    style="
                      max-width:640px;
                      background:#ffffff;
                      border:1px solid #e5e7eb;
                      border-radius:14px;
                      overflow:hidden;
                    "
                  >

                    <!-- BRANDED HEADER -->
                    <tr>
                      <td
                        align="center"
                        style="
                          background:#0b2a68;
                          padding:24px 32px 22px 32px;
                          text-align:center;
                        "
                      >
                        <img
                          src="https://static.wixstatic.com/media/2ccb97_745227d9536b452b83a82556e6c5a430~mv2.png"
                          alt="Court of Compassion Seal"
                          width="96"
                          height="96"
                          style="
                            display:block;
                            width:96px;
                            height:96px;
                            margin:0 auto 14px auto;
                            border-radius:50%;
                            border:2px solid #d8b24c;
                            background:#ffffff;
                          "
                        >

                        <div
                          style="
                            font-size:12px;
                            letter-spacing:2px;
                            color:#d8b24c;
                            font-weight:700;
                            margin-bottom:8px;
                          "
                        >
                          COURT OF COMPASSION
                        </div>

                        <div
                          style="
                            font-size:26px;
                            line-height:34px;
                            color:#ffffff;
                            font-weight:700;
                          "
                        >
                          ${isBookStudy
  ? "Book Study Session Ready"
  : "Court Study Session Ready"}
                        </div>
                      </td>
                    </tr>

                    <!-- GOLD DIVIDER -->
                    <tr>
                      <td style="padding:0 32px;">
                        <div
                          style="
                            height:4px;
                            background:#d8b24c;
                          "
                        ></div>
                      </td>
                    </tr>

                    <!-- EMAIL BODY -->
                    <tr>
                      <td
                        style="
                          padding:28px 32px 12px 32px;
                          font-size:14px;
                          line-height:21px;
                          color:#172554;
                        "
                      >

                        <p style="margin:0 0 16px 0;">
                        Dear ${safeEmailHtml(
  String(recipientName || "")
    .trim()
    .replace(/\b\w/g, (char) => char.toUpperCase())
)},  
                        </p>

                        <p style="margin:0 0 18px 0;">
                         ${isBookStudy
  ? "Your Court of Compassion Book Study session is ready."
  : "Your Court of Compassion Court Study session is ready."} 
                        </p>

                        <p style="margin:0 0 20px 0;">
                          ${!isBookStudy
  ? `
    <strong>${safeEmailHtml(hostLabel)}:</strong>
    ${safeEmailHtml(hostDisplayName)}
    <br>
  `
  : ""}

                          <strong>${isRulesStudy || isBookStudy ? "Study Material" : "Interview"}:</strong>
                          ${safeEmailHtml(interviewTitle)}
                          <br>

                          <strong>Session:</strong>
                          ${safeEmailHtml(readableSessionTime)}
                        </p>

                         ${isBookStudy
  ? `
    <div
      style="
        margin:0 0 22px 0;
        padding:16px;
        background:#f7f2e9;
        border-left:4px solid #d8b24c;
        color:#172554;
      "
    >
      <strong>Selected Excerpt:</strong>
      <div style="margin-top:10px;line-height:22px;">
       ${safeEmailHtml(
  bookExcerptPreviewText.length > 260
    ? `${bookExcerptPreviewText.slice(0, 260).trim()}…`
    : bookExcerptPreviewText
).replace(/\n/g, "<br>")}

<div style="margin-top:16px;">
  <a
    href="${safeBookExcerptUrl}"
    target="_blank"
    rel="noopener noreferrer"
    style="
      display:inline-block;
      padding:11px 17px;
      background:#8a6500;
      color:#ffffff;
      text-decoration:none;
      border-radius:4px;
      font-weight:bold;
    "
  >
    Read Full Excerpt
  </a>
</div> 
      </div>
    </div>
  `
  : ""}

                        <!-- PARTICIPANT INVITATION -->
                        <h3
                          style="
                            margin:0 0 10px 0;
                            color:#0b2a68;
                            font-size:18px;
                            line-height:24px;
                          "
                        >
                          ${isBookStudy
  ? "Invite Book Study Participants"
  : "Invite Court Study Participants"}
                        </h3>

                    <p style="margin:0 0 14px 0;">
  ${
  isBookStudy
    ? "Review the Book Study participant invitation, enter the participants’ email addresses, and send the invitation from the Book Study invitation page."
    : "Review the Court Study participant invitation, enter the participants’ email addresses, and send the invitation from the Court Study invitation page."
}
</p> 

                        ${participantInviteComposerUrl
  ? `
    <p style="margin:0 0 12px 0;">
      <a
        href="${safeParticipantInviteComposerUrl}"
        target="_blank"
        rel="noopener noreferrer"
        style="
          display:inline-block;
          padding:12px 18px;
          background:#8a6500;
          color:#ffffff;
          text-decoration:none;
          border-radius:4px;
          font-weight:bold;
        "
      >
       ${isBookStudy
  ? "Invite Book Study Participants"
  : "Invite Court Study Participants"} 
      </a>
    </p>
  `
  : ""}

                        ${isCommunityHosted
  ? organizerStartUrl
    ? `
    <div style="margin:18px 0 12px 0;padding:13px 14px;background:#f3f6fa;border-left:4px solid #0b2a68;">
      <strong style="color:#0b2a68;">Private organizer meeting access</strong>
      <p style="margin:8px 0 10px 0;">
        When you are ready to begin your session, click the button below. Use the same Zoom account you connected when scheduling this ${studyTypeLabel}.
      </p>
      <a
        href="${safeOrganizerJoinUrl}"
        target="_blank"
        rel="noopener noreferrer"
        style="display:inline-block;padding:10px 16px;background:#0b2a68;color:#ffffff;text-decoration:none;border:1px solid #0b2a68;border-radius:4px;font-weight:bold;"
      >
        Start My ${studyTypeLabel}
      </a>
      <p style="margin:10px 0 0 0;">
        This link is for the organizer only. Please use the participant invitation above to invite others.
      </p>
    </div>
  `
    : `
    <div style="margin:18px 0 12px 0;padding:13px 14px;background:#f3f6fa;border-left:4px solid #0b2a68;">
      <strong style="color:#0b2a68;">Private organizer meeting access</strong>
      <p style="margin:8px 0 10px 0;">${organizerRecoveryGuidance}</p>
    </div>
  `
  : joinUrl
    ? `
    <div style="margin:18px 0 12px 0;padding:13px 14px;background:#f3f6fa;border-left:4px solid #0b2a68;">
      <strong style="color:#0b2a68;">Private organizer meeting access</strong>
      <p style="margin:8px 0 10px 0;">
        Use this Zoom link only when joining the scheduled session as the organizer. It is separate from participant invitations.
      </p>
      <a
        href="${safeOrganizerJoinUrl}"
        target="_blank"
        rel="noopener noreferrer"
        style="display:inline-block;padding:10px 16px;background:#ffffff;color:#0b2a68;text-decoration:none;border:1px solid #0b2a68;border-radius:4px;font-weight:bold;"
      >
        Open Organizer Zoom Access
      </a>
    </div>
  `
    : ""}

                        

                        <p
                          style="
                            margin:0;
                            font-size:13px;
                            line-height:19px;
                            color:#555555;
                          "
                        >
                          ${
  isBookStudy
    ? "Participant email addresses are used to send invitations and maintain participant registration records for this Book Study."
    : "Participant email addresses are used to send invitations and maintain participant registration records for this Court Study."
}
                        </p>

                      </td>
                    </tr>

                    <!-- FOOTER -->
                    <tr>
                      <td style="padding:8px 32px 28px 32px;">
                        <div
                          style="
                            border-top:1px solid #e5e7eb;
                            padding-top:18px;
                            text-align:center;
                          "
                        >
                          <div
                            style="
                              font-size:13px;
                              font-weight:700;
                              color:#0b2a68;
                              margin-bottom:5px;
                            "
                          >
                            Court of Compassion
                          </div>

                          <div
                            style="
                              font-size:12px;
                              line-height:18px;
                              color:#6b7280;
                            "
                          >
                            Justice • Truth • Social Relevance
                          </div>

                          <div
                            style="
                              font-size:11px;
                              line-height:17px;
                              color:#9ca3af;
                              margin-top:10px;
                            "
                          >
                           ${
  isBookStudy
    ? "This is the finalized Book Study session package prepared for the Book Study organizer."
    : "This is the finalized Court Study session package prepared for the Court Study organizer."
} 
                          </div>
                        </div>
                      </td>
                    </tr>

                  </table>

                </td>
              </tr>
            </table>
          </body>
        </html>
      `;   

      invitationSendStarted = true;
      await sendEmail(
        organizerEmail,
        subject,
        plainTextBody,
        htmlBody
      );
      invitationSendSucceeded = true;

      const updatedMeeting =
        await prisma.$transaction(async (tx) => {
          const requestUpdate =
            await tx.courtStudyRequest.updateMany({
              where: {
                id: requestId,
                status: courtStudyRequest.status,
                courtStudyMeeting: {
                  is: {
                    id: meeting.id,
                  },
                },
              },
              data: {
                status: "SESSION_READY",
              },
            });

          if (requestUpdate.count !== 1) {
            const error = new Error(
              "The Court Study request changed while its invitation was being sent."
            );
            error.statusCode = 409;
            throw error;
          }

          const meetingUpdate =
            await tx.courtStudyMeeting.updateMany({
              where: {
                id: meeting.id,
                courtStudyRequestId: requestId,
                status: "SCHEDULED",
                zoomMeetingId: meeting.zoomMeetingId,
              },
              data: {
                invitationSentAt: new Date(),
                invitationSentTo: organizerEmail,
                invitationSendCount: {
                  increment: 1,
                },
                invitationLastError: null,
              },
            });

          if (meetingUpdate.count !== 1) {
            const error = new Error(
              "The scheduled Zoom meeting changed while its invitation was being sent."
            );
            error.statusCode = 409;
            throw error;
          }

          return tx.courtStudyMeeting.findUnique({
            where: {
              id: meeting.id,
            },
          });
        });

  return {
  success: true,
  statusCode: 200,
  responseBody: {
    success: true,
    message: isCommunityHosted
      ? `${studyDisplayName} invitation package sent to the organizer`
      : `${studyDisplayName} invitation package sent to the Court Study organizer`,
    sentTo: organizerEmail,
    invitationSentAt:
      updatedMeeting.invitationSentAt,
    invitationSendCount:
      updatedMeeting.invitationSendCount,
  },
}; 
      
    } catch (err) {
      console.error("Court Study invitation delivery failed", {
        requestId,
        stage: "invitation_delivery",
        deliveryMayHaveOccurred: invitationSendStarted,
        code: err.code || "INVITATION_DELIVERY_FAILED",
        statusCode: err.statusCode || null,
      });

      if (meetingId) {
        try {
          await prisma.courtStudyMeeting.updateMany({
            where: {
              id: meetingId,
              status: "SCHEDULED",
              zoomMeetingId: {
                not: null,
              },
              courtStudyRequest: {
                is: {
                  id: requestId,
                  status: {
                    in: ["SCHEDULED", "SESSION_READY"],
                  },
                },
              },
            },
            data: {
              invitationLastError: err.message || String(err),
              invitationSentTo:
                pastorEmailForAudit || null,
            },
          });
        } catch (auditErr) {
          console.error(
            "Court Study invitation failure audit could not be saved",
            {
              requestId,
              stage: "invitation_failure_audit",
              code: auditErr?.code || "AUDIT_SAVE_FAILED",
            }
          );
        }
      }

      const deliveryMayHaveOccurred =
        invitationSendStarted;

      return {
        success: false,
        statusCode:
          err.statusCode ||
          (deliveryMayHaveOccurred ? 502 : 500),
        responseBody: {
          success: false,
          error: invitationSendSucceeded
            ? "The invitation may have been delivered, but its confirmation could not be saved. Check the meeting record before resending."
            : deliveryMayHaveOccurred
              ? "The invitation delivery outcome is uncertain. Check the meeting record before retrying."
              : err.message || String(err),
          deliveryMayHaveOccurred,
        },
      };
    }
  }

// =====================================================
// Admin route: manually send/resend Court Study invitation
// =====================================================
app.post(
  "/api/court-study-requests/:id/send-invitation",
  requireAdminToken,
  withCourtStudyWorkflowGate(async (req, res) => {
    try {
      const result =
        await sendCourtStudyInvitationInternal({
          requestId: req.params.id,
        });

      return res
        .status(result.statusCode)
        .json(result.responseBody);
    } catch (err) {
      console.error(
        "❌ POST /api/court-study-requests/:id/send-invitation wrapper error:",
        err
      );

      return res.status(500).json({
        success: false,
        error: String(err),
      });
    }
  }
  )
);

// =====================================================
// Admin: save an externally created Zoom meeting
// for a scheduled Court Study request
// =====================================================
app.post(
  "/api/court-study-requests/:id/manual-zoom",
  requireAdminToken,
  withCourtStudyWorkflowGate(async (req, res) => {
    try {
      const requestId = String(req.params.id || "").trim();

      if (!requestId) {
        return res.status(400).json({
          success: false,
          error: "Court Study request ID is required",
        });
      }

      const {
        zoomMeetingId,
        reconciliationConfirmed,
      } = req.body || {};

      if (!zoomMeetingId) {
        return res.status(400).json({
          success: false,
          error: "zoomMeetingId is required",
        });
      }

      const normalizedMeetingId = String(zoomMeetingId)
        .trim()
        .replace(/\s+/g, "");

      if (!normalizedMeetingId) {
        return res.status(400).json({
          success: false,
          error: "Zoom meeting ID cannot be empty",
        });
      }

      const courtStudyRequest =
        await prisma.courtStudyRequest.findUnique({
          where: {
            id: requestId,
          },
          include: {
            recording: true,
            campaign: true,
            courtStudyMeeting: true,
          },
        });

      if (!courtStudyRequest) {
        return res.status(404).json({
          success: false,
          error: "Court Study request not found",
        });
      }

      if (
  courtStudyRequest.status !== "MEETING_APPROVED" &&
  courtStudyRequest.status !== "SCHEDULED"
) {
  return res.status(400).json({
    success: false,
    error:
      "The Court Study request must be MEETING_APPROVED or SCHEDULED before Zoom details can be saved",
  });
}

      if (
        courtStudyRequest.meetingFormat === "IN_PERSON"
      ) {
        return res.status(400).json({
          success: false,
          error:
            "This is an in-person Court Study request and does not require Zoom details",
        });
      }

      const meeting = courtStudyRequest.courtStudyMeeting;

      if (!meeting) {
        return res.status(404).json({
          success: false,
          error:
            "No scheduled Court Study meeting was found for this request",
        });
      }

      if (
        meeting.zoomMeetingId ||
        meeting.zoomJoinUrl ||
        meeting.zoomRegistrationUrl
      ) {
        return res.status(409).json({
          success: false,
          error:
            "Zoom details have already been saved for this Court Study session",
          meeting,
        });
      }

      if (
        ![
          "PENDING",
          "SCHEDULED",
          "CREATING",
          "FAILED",
        ].includes(meeting.status)
      ) {
        return res.status(409).json({
          success: false,
          error:
            "This meeting is not in a state that permits Zoom details to be reconciled.",
        });
      }

      if (
        meeting.status === "CREATING" &&
        reconciliationConfirmed !== true
      ) {
        return res.status(409).json({
          success: false,
          error:
            "This meeting requires Zoom reconciliation. Confirm that the existing Zoom meeting was verified and no creation request remains in progress.",
          reconciliationRequired: true,
        });
      }

      const meetingFormat =
        courtStudyRequest.meetingFormat;
      const organizerEmail = String(
        courtStudyRequest.organizerEmail || ""
      )
        .trim()
        .toLowerCase();
      const oauthEnvironment = String(
        courtStudyRequest.zoomOAuthEnvironment || "PRODUCTION"
      )
        .trim()
        .toUpperCase();

      if (
        meetingFormat === "COMMUNITY_HOSTED" &&
        !organizerEmail
      ) {
        return res.status(409).json({
          success: false,
          error:
            "The community-hosted request has no organizer identity to verify against Zoom.",
          verificationRequired: true,
        });
      }

      let accessToken;
      try {
        accessToken =
          meetingFormat === "COMMUNITY_HOSTED"
            ? await getCourtStudyHostZoomAccessToken({
                organizerEmail,
                oauthEnvironment,
              })
            : await getS2SAccessToken();
      } catch {
        return res.status(503).json({
          success: false,
          error:
            "Could not obtain the authorized Zoom hosting account. Restore its existing Zoom authorization before reconciling; no meeting details were saved.",
          verificationRequired: true,
        });
      }

      let verifiedZoomDetails;
      try {
        verifiedZoomDetails =
          await fetchVerifiedZoomMeeting({
            accessToken,
            suppliedMeetingId: normalizedMeetingId,
            expectedOrganizerEmail: organizerEmail,
            meetingFormat,
            scheduledStart: meeting.scheduledStart,
            scheduledEnd: meeting.scheduledEnd,
            fetchImpl: fetch,
          });
      } catch (verificationError) {
        console.warn("Manual Zoom meeting verification rejected", {
          requestId,
          stage: "zoom_meeting_verification",
          code:
            verificationError?.code ||
            "ZOOM_VERIFICATION_FAILED",
        });
        return res
          .status(verificationError?.statusCode || 502)
          .json({
            success: false,
            error:
              verificationError?.message ||
              "Zoom could not independently verify this existing meeting. No details were saved.",
            verificationRequired: true,
            reconciliationRequired:
              meeting.status === "CREATING",
          });
      }

      const updatedMeeting =
        await prisma.$transaction(async (tx) => {
          const requestClaim =
            await tx.courtStudyRequest.updateMany({
              where: {
                id: requestId,
                status: courtStudyRequest.status,
                meetingFormat:
                  courtStudyRequest.meetingFormat,
                courtStudyMeeting: {
                  is: {
                    id: meeting.id,
                    status: meeting.status,
                    scheduledStart:
                      meeting.scheduledStart,
                    scheduledEnd:
                      meeting.scheduledEnd,
                    timezone: meeting.timezone,
                  },
                },
              },
              data: {
                status: "SCHEDULED",
              },
            });

          if (requestClaim.count !== 1) {
            const error = new Error(
              "The Court Study request changed before Zoom details could be saved."
            );
            error.statusCode = 409;
            throw error;
          }

          const meetingUpdate =
            await tx.courtStudyMeeting.updateMany({
              where: {
                id: meeting.id,
                courtStudyRequestId: requestId,
                status: meeting.status,
                scheduledStart: meeting.scheduledStart,
                scheduledEnd: meeting.scheduledEnd,
                zoomMeetingId: null,
                zoomJoinUrl: null,
                zoomRegistrationUrl: null,
              },
              data: {
                zoomMeetingId:
                  verifiedZoomDetails.zoomMeetingId,
                zoomJoinUrl:
                  verifiedZoomDetails.zoomJoinUrl,
                zoomRegistrationUrl:
                  verifiedZoomDetails.zoomRegistrationUrl,
                status: "SCHEDULED",
              },
            });

          if (meetingUpdate.count !== 1) {
            const error = new Error(
              "The scheduled meeting changed before Zoom details could be saved."
            );
            error.statusCode = 409;
            throw error;
          }

          return tx.courtStudyMeeting.findUnique({
            where: {
              id: meeting.id,
            },
          });
        });

      return res.status(200).json({
        success: true,
        message:
          "Independently verified existing Zoom meeting details saved successfully",
        meeting: updatedMeeting,
        hostingMethod:
          courtStudyRequest.meetingFormat,
      });
    } catch (err) {
      console.error(
        "❌ POST /api/court-study-requests/:id/manual-zoom error:",
        err
      );

      return res.status(err.statusCode || 500).json({
        success: false,
        error: err.message || String(err),
      });
    }
  }
  )
);

// ======================================================
// Admin: send pastor-hosted Zoom setup link to the pastor
// ======================================================
app.post(
  "/api/court-study-requests/:id/send-pastor-setup",
  requireAdminToken,
  async (req, res) => {
    try {
      const requestId = String(req.params.id || "").trim();

      if (!requestId) {
        return res.status(400).json({
          success: false,
          error: "Court Study request ID is required",
        });
      }

      const courtStudyRequest =
        await prisma.courtStudyRequest.findUnique({
          where: {
            id: requestId,
          },
          include: {
            recording: true,
            campaign: true,
            courtStudyMeeting: true,
          },
        });

      if (!courtStudyRequest) {
        return res.status(404).json({
          success: false,
          error: "Court Study request not found",
        });
      }

      if (courtStudyRequest.status !== "APPROVED") {
        return res.status(400).json({
          success: false,
          error:
            "The Court Study request must be APPROVED before the pastor setup link can be sent",
        });
      }

      if (courtStudyRequest.meetingFormat !== "PASTOR_HOSTED") {
        return res.status(400).json({
          success: false,
          error:
            "This action is only available for pastor-hosted Court Study requests",
        });
      }

      const pastorEmail = String(
        courtStudyRequest.pastorEmail || ""
      )
        .trim()
        .toLowerCase();

      if (!pastorEmail) {
        return res.status(400).json({
          success: false,
          error: "The pastor email address is missing",
        });
      }

      const publicBaseUrl = String(
        process.env.PUBLIC_BASE_URL || ""
      ).replace(/\/+$/, "");
     const frontendBaseUrl = String(
  process.env.FRONTEND_BASE_URL || publicBaseUrl
).replace(/\/+$/, ""); 
      if (!publicBaseUrl) {
        return res.status(500).json({
          success: false,
          error: "PUBLIC_BASE_URL is not configured",
        });
      }

      const pastorSetupToken = crypto
        .randomBytes(32)
        .toString("hex");

      const pastorSetupTokenExpiresAt = new Date(
        Date.now() + 7 * 24 * 60 * 60 * 1000
      );

      const preferredStart = courtStudyRequest.preferredStart
        ? new Date(courtStudyRequest.preferredStart)
        : new Date(Date.now() + 7 * 24 * 60 * 60 * 1000);

      const provisionalEnd = new Date(
        preferredStart.getTime() + 60 * 60 * 1000
      );

      const timezone =
        String(
          courtStudyRequest.timezone ||
            "America/Los_Angeles"
        ).trim() || "America/Los_Angeles";

      const recordingTitle =
        courtStudyRequest.recording?.title ||
        "Court of Compassion Interview";

      const churchName =
        courtStudyRequest.churchName || "your church";

      const meetingTitle = `Court Study — ${recordingTitle}`;

      const meetingDescription =
        `Pastor-hosted Court Study session requested by ` +
        `${courtStudyRequest.pastorName} of ${churchName}.`;

      const updatedMeeting = await prisma.$transaction(
        async (tx) => {
          let meeting = courtStudyRequest.courtStudyMeeting;

          if (!meeting) {
            meeting = await tx.courtStudyMeeting.create({
              data: {
                courtStudyRequestId: courtStudyRequest.id,
                churchContactId: null,
                timeSlotId: null,

                title: meetingTitle,
                description: meetingDescription,
                discussionType: "INTERVIEW_RECORDING",
                selectedChapter: null,
                selectedSection: null,
                selectedRecordingId:
                  courtStudyRequest.recordingId,

                scheduledStart: preferredStart,
                scheduledEnd: provisionalEnd,
                timezone,

                zoomMeetingId: null,
                zoomRegistrationUrl: null,
                zoomJoinUrl: null,
                zoomPasscode: null,

                pastorSetupToken,
                pastorSetupTokenExpiresAt,
                meetingSetupRequestedAt: new Date(),
                meetingDetailsSubmittedAt: null,

                status: "PENDING",
              },
            });
          } else {
            meeting = await tx.courtStudyMeeting.update({
              where: {
                id: meeting.id,
              },
              data: {
                pastorSetupToken,
                pastorSetupTokenExpiresAt,
                meetingSetupRequestedAt: new Date(),
                meetingDetailsSubmittedAt: null,
                status: "PENDING",
              },
            });
          }

          await tx.courtStudyRequest.update({
            where: {
              id: courtStudyRequest.id,
            },
            data: {
              status: "AWAITING_MEETING_DETAILS",
            },
          });

          return meeting;
        }
      );

      const setupUrl =
       `${frontendBaseUrl}/pastor-court-study-setup/`  +
        encodeURIComponent(pastorSetupToken);

      const subject =
        `Court Study Meeting Setup Required — ${recordingTitle}`;

      const textBody = [
        `Dear ${courtStudyRequest.pastorName},`,
        "",
        "Your request for a pastor-hosted Court Study session has been approved.",
        "",
        `Church: ${churchName}`,
        `Interview: ${recordingTitle}`,
        "",
        "Please create the Zoom meeting in your church's Zoom account.",
        "After creating it, use the secure link below to submit the meeting details to the Court of Compassion:",
        "",
        setupUrl,
        "",
        "You will be asked to provide:",
        "- Zoom meeting ID",
        "- Zoom join URL",
        "- Zoom registration URL, when registration is enabled",
        "- Meeting passcode, when applicable",
        "- Confirmed meeting date and time",
        "- Time zone",
        "- Meeting duration or ending time",
        "",
        "This secure link expires in seven days.",
        "",
        "Respectfully,",
        "Court of Compassion",
      ].join("\n");

      const htmlBody = `
        <div style="font-family: Arial, sans-serif; line-height: 1.6; color: #14213d;">
          <h2 style="color: #0b1e5b;">
            Pastor-Hosted Court Study Meeting Setup
          </h2>

          <p>
            Dear ${safeEmailHtml(courtStudyRequest.pastorName)},
          </p>

          <p>
            Your request for a pastor-hosted Court Study session has been approved.
          </p>

          <p>
            <strong>Church:</strong>
            ${safeEmailHtml(churchName)}
            <br>
            <strong>Interview:</strong>
            ${safeEmailHtml(recordingTitle)}
          </p>

          <p>
            Please create the Zoom meeting in your church's Zoom account.
            After creating it, use the secure button below to submit the
            meeting details to the Court of Compassion.
          </p>

          <p style="margin: 24px 0;">
            <a
              href="${safeEmailWebUrl(setupUrl)}"
              style="
                display: inline-block;
                padding: 12px 20px;
                background: #d4af37;
                color: #071b33;
                text-decoration: none;
                font-weight: bold;
                border-radius: 5px;
              "
            >
              Submit Church Zoom Meeting Details
            </a>
          </p>

          <p>You will be asked to provide:</p>

          <ul>
            <li>Zoom meeting ID</li>
            <li>Zoom join URL</li>
            <li>Zoom registration URL, when enabled</li>
            <li>Meeting passcode, when applicable</li>
            <li>Confirmed meeting date and time</li>
            <li>Time zone</li>
            <li>Meeting duration or ending time</li>
          </ul>

          <p>
            This secure link expires in seven days.
          </p>

          <p>
            Respectfully,<br>
            <strong>Court of Compassion</strong>
          </p>
        </div>
      `;

      await sendEmail(
        pastorEmail,
        subject,
        textBody,
        htmlBody
      );

      return res.status(200).json({
        success: true,
        message:
          "Pastor-hosted meeting setup link sent successfully",
        requestStatus: "AWAITING_MEETING_DETAILS",
        pastorEmail,
        setupExpiresAt: pastorSetupTokenExpiresAt,
        meeting: updatedMeeting,
      });
    } catch (err) {
      console.error(
        "❌ POST /api/court-study-requests/:id/send-pastor-setup error:",
        err
      );

      return res.status(500).json({
        success: false,
        error: String(err),
      });
    }
  }
);

// ======================================================
// Public: load pastor-hosted Court Study setup information
// ======================================================
app.get(
  "/api/pastor-court-study-setup/:token",
  async (req, res) => {
    try {
      const pastorSetupToken = String(
        req.params.token || ""
      ).trim();

      if (!pastorSetupToken) {
        return res.status(400).json({
          success: false,
          error: "The pastor setup token is required",
        });
      }

      const meeting =
        await prisma.courtStudyMeeting.findFirst({
          where: {
            pastorSetupToken,
          },
          include: {
            courtStudyRequest: {
              include: {
                recording: true,
                campaign: true,
              },
            },
          },
        });

      if (!meeting || !meeting.courtStudyRequest) {
        return res.status(404).json({
          success: false,
          error:
            "This pastor meeting setup link is invalid",
        });
      }

      if (
        !meeting.pastorSetupTokenExpiresAt ||
        meeting.pastorSetupTokenExpiresAt <
          new Date()
      ) {
        return res.status(410).json({
          success: false,
          error:
            "This pastor meeting setup link has expired",
        });
      }

      const courtStudyRequest =
        meeting.courtStudyRequest;

      if (
        courtStudyRequest.meetingFormat !==
        "PASTOR_HOSTED"
      ) {
        return res.status(400).json({
          success: false,
          error:
            "This request is not a pastor-hosted Court Study session",
        });
      }

      if (
        courtStudyRequest.status ===
        "MEETING_DETAILS_SUBMITTED"
      ) {
        return res.status(409).json({
          success: false,
          error:
            "The Zoom meeting details have already been submitted",
          alreadySubmitted: true,
        });
      }

      return res.status(200).json({
        success: true,
        setup: {
          pastorName:
            courtStudyRequest.pastorName,
          pastorEmail:
            courtStudyRequest.pastorEmail,
          churchName:
            courtStudyRequest.churchName,
          recordingTitle:
            courtStudyRequest.recording?.title ||
            "Court of Compassion Interview",

          scheduledStart:
            meeting.scheduledStart,
          scheduledEnd:
            meeting.scheduledEnd,
          timezone:
            meeting.timezone ||
            courtStudyRequest.timezone ||
            "America/Los_Angeles",

          zoomMeetingId:
            meeting.zoomMeetingId || "",
          zoomJoinUrl:
            meeting.zoomJoinUrl || "",
          zoomRegistrationUrl:
            meeting.zoomRegistrationUrl || "",
          zoomPasscode:
            meeting.zoomPasscode || "",
        },
      });
    } catch (err) {
      console.error(
        "❌ GET /api/pastor-court-study-setup/:token error:",
        err
      );

      return res.status(500).json({
        success: false,
        error: String(err),
      });
    }
  }
);

// ======================================================
// Public: submit pastor-hosted Zoom meeting details
// ======================================================
app.post(
  "/api/pastor-court-study-setup/:token",
  async (req, res) => {
    try {
      const pastorSetupToken = String(
        req.params.token || ""
      ).trim();

      if (!pastorSetupToken) {
        return res.status(400).json({
          success: false,
          error: "The pastor setup token is required",
        });
      }

      const {
        zoomMeetingId,        
        zoomRegistrationUrl,
        zoomPasscode,
        scheduledStart,
        scheduledEnd,
        timezone,
      } = req.body || {};

      const normalizedMeetingId = String(
        zoomMeetingId || ""
      )
        .trim()
        .replace(/\s+/g, "");

      if (!normalizedMeetingId) {
        return res.status(400).json({
          success: false,
          error: "Zoom meeting ID is required",
        });
      }

      const validateHttpUrl = (
        value,
        fieldName
      ) => {
        try {
          const parsedUrl = new URL(
            String(value || "").trim()
          );

          if (
            parsedUrl.protocol !== "https:" &&
            parsedUrl.protocol !== "http:"
          ) {
            throw new Error();
          }

          return parsedUrl.toString();
        } catch {
          throw new Error(
            `${fieldName} must be a valid web address`
          );
        }
      };

      

      let normalizedRegistrationUrl = null;

      if (
        zoomRegistrationUrl &&
        String(zoomRegistrationUrl).trim()
      ) {
        try {
          normalizedRegistrationUrl =
            validateHttpUrl(
              zoomRegistrationUrl,
              "Zoom registration URL"
            );
        } catch (validationError) {
          return res.status(400).json({
            success: false,
            error: validationError.message,
          });
        }
      }

      if (
        !scheduledStart ||
        !scheduledEnd ||
        !timezone
      ) {
        return res.status(400).json({
          success: false,
          error:
            "Confirmed start time, ending time, and time zone are required",
        });
      }

      const parsedStart = parseDateTimeInTimeZone(
  scheduledStart,
  timezone
);

const parsedEnd = parseDateTimeInTimeZone(
  scheduledEnd,
  timezone
);

      if (Number.isNaN(parsedStart.getTime())) {
        return res.status(400).json({
          success: false,
          error:
            "Confirmed start time is not valid",
        });
      }

      if (Number.isNaN(parsedEnd.getTime())) {
        return res.status(400).json({
          success: false,
          error:
            "Confirmed ending time is not valid",
        });
      }

      if (
        parsedEnd.getTime() <=
        parsedStart.getTime()
      ) {
        return res.status(400).json({
          success: false,
          error:
            "The ending time must be later than the start time",
        });
      }

      const meeting =
        await prisma.courtStudyMeeting.findFirst({
          where: {
            pastorSetupToken,
          },
          include: {
            courtStudyRequest: {
              include: {
                recording: true,
              },
            },
          },
        });

      if (!meeting || !meeting.courtStudyRequest) {
        return res.status(404).json({
          success: false,
          error:
            "This pastor meeting setup link is invalid",
        });
      }

      if (
        !meeting.pastorSetupTokenExpiresAt ||
        meeting.pastorSetupTokenExpiresAt <
          new Date()
      ) {
        return res.status(410).json({
          success: false,
          error:
            "This pastor meeting setup link has expired",
        });
      }

      const courtStudyRequest =
        meeting.courtStudyRequest;

      if (
        courtStudyRequest.meetingFormat !==
        "PASTOR_HOSTED"
      ) {
        return res.status(400).json({
          success: false,
          error:
            "This request is not a pastor-hosted Court Study session",
        });
      }

      if (
        courtStudyRequest.status !==
        "AWAITING_MEETING_DETAILS"
      ) {
        return res.status(409).json({
          success: false,
          error:
            "This Court Study request is not currently awaiting meeting details",
        });
      }

      const result = await prisma.$transaction(
        async (tx) => {
          const updatedMeeting =
            await tx.courtStudyMeeting.update({
              where: {
                id: meeting.id,
              },
              data: {
                zoomMeetingId: normalizedMeetingId,
                zoomJoinUrl: null,
                
                zoomRegistrationUrl:
                  normalizedRegistrationUrl,
                zoomPasscode:
                  String(
                    zoomPasscode || ""
                  ).trim() || null,

                scheduledStart: parsedStart,
                scheduledEnd: parsedEnd,
                timezone:
                  String(timezone).trim(),

                meetingDetailsSubmittedAt:
                  new Date(),

                status: "PENDING",
              },
            });

          const updatedRequest =
            await tx.courtStudyRequest.update({
              where: {
                id: courtStudyRequest.id,
              },
              data: {
                status:
                  "MEETING_DETAILS_SUBMITTED",
              },
            });

          return {
            meeting: updatedMeeting,
            request: updatedRequest,
          };
        }
      );

       
    // Notify the person who submitted the meeting details
    // and notify the Court administrator.
    const submitterName = String(
      courtStudyRequest.organizerName ||
        courtStudyRequest.pastorName ||
        "Court Study Organizer"
    ).trim();

    const submitterEmail = String(
      courtStudyRequest.organizerEmail ||
        courtStudyRequest.pastorEmail ||
        ""
    ).trim();

    const submittedTimeZone = String(
      timezone || "America/Los_Angeles"
    ).trim();

    const formatSubmittedDateTime = (value) => {
      try {
        return value.toLocaleString("en-US", {
          timeZone: submittedTimeZone,
          weekday: "long",
          year: "numeric",
          month: "long",
          day: "numeric",
          hour: "numeric",
          minute: "2-digit",
          timeZoneName: "short",
        });
      } catch (formatError) {
        return value.toISOString();
      }
    };

    const readableSubmittedStart =
      formatSubmittedDateTime(parsedStart);

    const readableSubmittedEnd =
      formatSubmittedDateTime(parsedEnd);

    const requestReference = courtStudyRequest.id;

    const adminEmail = String(
      process.env.ADMIN_EMAIL ||
        process.env.GMAIL_USER ||
        ""
    ).trim();

    if (submitterEmail) {
      try {
        const submitterSubject =
          "Court Study meeting details received";

        const submitterBody = [
          `Dear ${submitterName},`,
          "",
          "Your Zoom meeting details have been received by the Court of Compassion.",
          "",
          `Confirmed start: ${readableSubmittedStart}`,
          `Confirmed end: ${readableSubmittedEnd}`,
          `Time zone: ${submittedTimeZone}`,
          `Request reference: ${requestReference}`,
          "",
          "The Court will review the submitted meeting details. You will be contacted after the review has been completed.",
          "",
          "Respectfully,",
          "Court of Compassion",
        ].join("\n");

        await sendEmail(
          submitterEmail,
          submitterSubject,
          submitterBody
        );

        console.log(
          "✅ MEETING DETAILS CONFIRMATION EMAIL SENT:",
          submitterEmail
        );
      } catch (submitterEmailError) {
        console.error(
          "❌ MEETING DETAILS CONFIRMATION EMAIL FAILED:",
          submitterEmail,
          submitterEmailError
        );
      }
    } else {
      console.warn(
        "⚠️ No organizer or pastor email was available for the meeting-details confirmation."
      );
    }

    if (adminEmail) {
      try {
        const adminReviewUrl =
          `https://www.courtofcompassion.com/admin/court-study-requests?requestId=${encodeURIComponent(
            requestReference
          )}`;

        const adminSubject =
          `Action required: Court Study meeting details submitted — ${requestReference}`;

        const adminBody = [
          "Court Study meeting details have been submitted and require administrator review.",
          "",
          `Submitted by: ${submitterName}`,
          `Submitter email: ${submitterEmail || "Not provided"}`,
          `Request reference: ${requestReference}`,
          `Confirmed start: ${readableSubmittedStart}`,
          `Confirmed end: ${readableSubmittedEnd}`,
          `Time zone: ${submittedTimeZone}`,
          "",
          "Next required action: Review the submitted Zoom details and select Approve Meeting Details if everything is correct.",
          "",
          `Open the Court Study admin page: ${adminReviewUrl}`,
          "",
          "Court of Compassion",
        ].join("\n");

        await sendEmail(
          adminEmail,
          adminSubject,
          adminBody
        );

        console.log(
          "✅ ADMIN MEETING DETAILS NOTIFICATION SENT:",
          adminEmail
        );
      } catch (adminEmailError) {
        console.error(
          "❌ ADMIN MEETING DETAILS NOTIFICATION FAILED:",
          adminEmail,
          adminEmailError
        );
      }
    } else {
      console.warn(
        "⚠️ Administrator notification was skipped because ADMIN_EMAIL and GMAIL_USER are missing."
      );
    }

   
      
      return res.status(200).json({
        success: true,
        message:
          "Your Zoom meeting details have been submitted to the Court of Compassion for review",
        requestStatus:
          "MEETING_DETAILS_SUBMITTED",
        meeting: result.meeting,
      });
    } catch (err) {
      console.error(
        "❌ POST /api/pastor-court-study-setup/:token error:",
        err
      );

      return res.status(500).json({
        success: false,
        error: String(err),
      });
    }
  }
);

// Final 404 handler — must remain after all application routes.
app.use((req, res) => {
  res.setHeader(
    "Content-Security-Policy",
    "default-src 'none'; frame-ancestors 'none'; form-action 'none'; base-uri 'none'"
  );

  return res.status(404).json({
    success: false,
    error: "Not found",
  });
});

const server = app.listen(PORT, () => {
  console.log(`Server listening on port ${PORT}`);
});

let shutdownStarted = false;

async function shutdownServer(signal) {
  if (shutdownStarted) {
    return;
  }

  shutdownStarted = true;
  console.log(
    `Received ${signal}; stopping new study setup operations and draining this process.`
  );
  courtStudyWorkflowGate.stopAccepting();

  const hardShutdownTimer = setTimeout(() => {
    console.error(
      "Graceful shutdown deadline exceeded; active requests may have uncertain outcomes. Existing CREATING claims and delivery records were not reset."
    );

    if (typeof server.closeAllConnections === "function") {
      server.closeAllConnections();
    }

    process.exit(1);
  }, 30_000);
  let shutdownCompleted = false;

  try {
    const drain = await courtStudyWorkflowGate.waitForDrain(
      20_000
    );

    if (!drain.drained) {
      console.error(
        "Study setup drain timed out in this process; active operations may have uncertain outcomes.",
        { activeOperations: drain.activeOperations }
      );
    }

    await new Promise((resolve, reject) => {
      server.close((error) => {
        if (error) {
          reject(error);
          return;
        }

        resolve();
      });
    });

    await prisma.$disconnect();
    shutdownCompleted = true;
  } catch (error) {
    console.error("Graceful server shutdown failed", {
      code: error?.code || "SHUTDOWN_FAILED",
      message: error?.message || String(error),
    });
    process.exitCode = 1;
  } finally {
    if (shutdownCompleted) {
      clearTimeout(hardShutdownTimer);
    }
  }
}

process.once("SIGTERM", () => {
  void shutdownServer("SIGTERM");
});
process.once("SIGINT", () => {
  void shutdownServer("SIGINT");
});
