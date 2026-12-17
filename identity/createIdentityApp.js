// FG-A.4.4(d.3b): isolated ID43 HTTP composition; importing does not start I/O.
import express from 'express';
import { rateLimit } from 'express-rate-limit';
import { createIdentityTrafficGuard } from './trafficGuard.js';
import {
  MEMBER_PROFILE_ENDPOINTS,
  createMemberProfileAuthenticationMiddleware,
} from '../membership/memberPortal.js';
import {
  createMemberProfileInitializeHandler,
  createMemberProfileMeHandler,
} from '../membership/memberProfile.js';

const INIT = '/api/member/profile/initialize';
const ME = '/api/member/profile/me';
const HEALTH = '/health';
const ROUTES = new Map([[INIT, 'POST'], [ME, 'GET'], [HEALTH, 'GET']]);
const send = (res, status, code) => res.status(status).json({ success: false, code });

// Treat every nonempty entity as a body, including unsupported content types.
// Only a JSON empty object is permitted on POST; GET accepts no body bytes.
const parseBody = express.raw({ type: () => true, limit: '16kb', inflate: false });
function validateBody(req, res, next) {
  // Reject the raw query marker too: parsers can silently drop special keys.
  if (req.originalUrl.includes('?') || (req.query && Object.keys(req.query).length)) return send(res, 400, 'INVALID_REQUEST');
  const bytes = req.body;
  if (Buffer.isBuffer(bytes) && bytes.length) {
    if (req.method !== 'POST' || !req.is('application/json')) return send(res, 400, 'INVALID_REQUEST');
    try {
      const value = JSON.parse(bytes.toString('utf8'));
      if (!value || typeof value !== 'object' || Array.isArray(value) || Object.keys(value).length) {
        return send(res, 400, 'INVALID_REQUEST');
      }
    } catch { return send(res, 400, 'INVALID_REQUEST'); }
  } else if (bytes !== undefined && (!Buffer.isBuffer(bytes) && (bytes === null || typeof bytes !== 'object' || Array.isArray(bytes) || Object.keys(bytes).length))) {
    return send(res, 400, 'INVALID_REQUEST');
  }
  req.body = undefined;
  return next();
}

export function createIdentityApp({ prisma, assertionEnv, checkHealth, isReady, logError = () => {} }) {
  if (!prisma || !assertionEnv || typeof checkHealth !== 'function' || typeof isReady !== 'function') {
    throw new Error('Identity application dependencies are incomplete.');
  }
  const app = express();
  app.disable('x-powered-by');
  app.set('case sensitive routing', true);
  app.set('strict routing', true);
  // Deliberately ignore forwarded IPs until Render's ingress topology is verified.
  // A shared ingress can consequently share a single rate-limit bucket.
  app.set('trust proxy', false);
  const traffic = createIdentityTrafficGuard();
  const enforce = (decision, res, next) => {
    if (decision.allowed) return next();
    res.set('Retry-After', String(decision.retryAfter));
    return send(res, 429, 'PROFILE_RATE_LIMITED');
  };
  app.use((req, res, next) => {
    res.set('Cache-Control', 'no-store');
    res.set('X-Content-Type-Options', 'nosniff');
    res.set('Content-Security-Policy', "default-src 'none'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'");
    return next();
  });
  // Exact health probes are exempt so a busy integration service remains observable.
  // All other traffic shares one ceiling, including malformed and unknown routes.
  app.use((req, res, next) => req.method === 'GET' && req.originalUrl === HEALTH
    ? next() : enforce(traffic.service(), res, next));
  app.use((req, res, next) => {
    const method = ROUTES.get(req.path);
    if (!method) return send(res, 404, 'NOT_FOUND');
    if (req.method !== method) {
      res.set('Allow', method);
      return send(res, 405, 'METHOD_NOT_ALLOWED');
    }
    return next();
  });
  const limiter = rateLimit({
    windowMs: 60_000, limit: 30, standardHeaders: 'draft-8', legacyHeaders: false,
    message: { success: false, code: 'PROFILE_RATE_LIMITED' },
    // Intentional socket-peer policy. Do not use the untrusted forwarded value.
    validate: { xForwardedForHeader: false },
  });
  const requireReady = (req, res, next) => isReady() ? next() : send(res, 503, 'PROFILE_UNAVAILABLE');
  const auth = endpoint => createMemberProfileAuthenticationMiddleware({ endpoint, env: assertionEnv });
  app.get(HEALTH, parseBody, validateBody, async (req, res) => {
    try {
      if (await checkHealth()) return res.status(200).json({ success: true, status: 'ready' });
    } catch { /* never expose infrastructure errors */ }
    return send(res, 503, 'SERVICE_UNAVAILABLE');
  });
  const limitVerifiedIdentity = (req, res, next) => enforce(traffic.identity(req.memberProfileIdentity), res, next);
  app.post(INIT, limiter, requireReady, parseBody, validateBody,
    auth(MEMBER_PROFILE_ENDPOINTS.INITIALIZE), limitVerifiedIdentity, createMemberProfileInitializeHandler(prisma, logError));
  app.get(ME, limiter, requireReady, parseBody, validateBody,
    auth(MEMBER_PROFILE_ENDPOINTS.ME), limitVerifiedIdentity, createMemberProfileMeHandler(prisma, logError));
  app.use((req, res) => send(res, 404, 'NOT_FOUND'));
  app.use((err, req, res, next) => {
    if (res.headersSent) return next(err);
    const status = err?.status === 413 ? 413 : [400, 415].includes(err?.status) ? 400 : 503;
    return send(res, status, status === 413 ? 'REQUEST_TOO_LARGE' : status === 400 ? 'INVALID_REQUEST' : 'PROFILE_UNAVAILABLE');
  });
  return app;
}
