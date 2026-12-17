// DI-03: operational composition only. Reuse the accepted isolated identity app.
const PROFILE_PATHS = new Set([
  '/api/member/profile/initialize',
  '/api/member/profile/me',
]);
const IDENTITY_ENV_KEYS = Object.freeze([
  'MEMBER_PORTAL_ASSERTION_SECRET',
  'MEMBER_PORTAL_ASSERTION_AUDIENCE',
  'MEMBER_PORTAL_PROVIDER_NAMESPACE',
]);
const validIdentifier = value => typeof value === 'string' &&
  /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(value);

// No fallback to legacy membership configuration; fail closed on reuse.
// The production namespace/audience are to be approved at the release gate.
export function readOperationalIdentityConfig(env = process.env) {
  if (env.COURT_IDENTITY_ENABLED !== 'true') return null;
  const secret = env.COURT_IDENTITY_ASSERTION_SECRET;
  const audience = env.COURT_IDENTITY_ASSERTION_AUDIENCE;
  const namespace = env.COURT_IDENTITY_PROVIDER_NAMESPACE;
  if (typeof secret !== 'string' || Buffer.byteLength(secret, 'utf8') < 32 ||
      secret.trim() !== secret || /[\r\n]/.test(secret) ||
      !validIdentifier(audience) || !validIdentifier(namespace) ||
      secret === env.MEMBER_PORTAL_ASSERTION_SECRET ||
      audience === env.MEMBER_PORTAL_ASSERTION_AUDIENCE ||
      audience === 'court-identity-integration' ||
      namespace === 'court-wix-id43-integration') return null;
  return Object.freeze({
    MEMBER_PORTAL_ASSERTION_SECRET: secret,
    MEMBER_PORTAL_ASSERTION_AUDIENCE: audience,
    MEMBER_PORTAL_PROVIDER_NAMESPACE: namespace,
  });
}

export function createOperationalIdentityMiddleware({
  prisma, createIdentityApp, env = process.env, logError = console.error,
}) {
  if (!prisma || typeof createIdentityApp !== 'function') {
    throw new Error('Operational identity dependencies are incomplete.');
  }
  // Preserve the accepted assertion verifier without changing legacy env access.
  // Getters read only the independently validated identity configuration.
  const assertionEnv = Object.freeze(Object.defineProperties({},
    Object.fromEntries(IDENTITY_ENV_KEYS.map(key => [key, {
      enumerable: true,
      get: () => readOperationalIdentityConfig(env)?.[key],
    }]))));
  const identityApp = createIdentityApp({
    prisma,
    assertionEnv,
    // Configuration readiness only; production DB readiness is a separate gate.
    isReady: () => readOperationalIdentityConfig(env) !== null,
    // The isolated app's health route is intentionally never exposed here.
    checkHealth: async () => false,
    logError,
  });
  return (req, res, next) => {
    // Exact route dispatch, before shared parsers/CORS/legacy rate limiter.
    // All other routes continue through the original operational application.
    if (!PROFILE_PATHS.has(req.path)) return next();
    res.set('Cache-Control', 'no-store');
    res.set('X-Content-Type-Options', 'nosniff');
    res.set('Content-Security-Policy', "default-src 'none'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'");
    if (!readOperationalIdentityConfig(env)) {
      return res.status(503).json({ success: false, code: 'PROFILE_UNAVAILABLE' });
    }
    // Invoke with the original URL so exact path/method/body checks are retained.
    // The accepted app terminates every response; no fallback to legacy handlers.
    return identityApp(req, res);
  };
}
