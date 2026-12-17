// FG-A.4.4(d.5e): bounded, process-local fixed-window protection.
import { createHash } from 'node:crypto';
import { performance } from 'node:perf_hooks';

export function createIdentityTrafficGuard({ now = () => performance.now(), windowMs = 60_000, serviceLimit = 300, identityLimit = 30 } = {}) {
  if (![windowMs, serviceLimit, identityLimit].every(v => Number.isSafeInteger(v) && v > 0) || identityLimit > serviceLimit) throw new Error('Invalid identity traffic limits.');
  let resetAt = now() + windowMs;
  let total = 0;
  const identities = new Map();
  function advance() {
    const current = now();
    if (current >= resetAt) {
      resetAt = current + windowMs;
      total = 0;
      identities.clear();
    }
    return Math.max(1, Math.ceil((resetAt - current) / 1000));
  }
  function service() {
    const retryAfter = advance();
    if (total >= serviceLimit) return { allowed: false, retryAfter };
    total++;
    return { allowed: true };
  }
  function identity(value) {
    const retryAfter = advance();
    const parts = [value?.identityProvider, value?.providerNamespace, value?.providerMemberId];
    if (!parts.every(p => typeof p === 'string' && p.length > 0)) return { allowed: false, retryAfter };
    // Only verified provider identity, never an email or caller-controlled IP header.
    const key = createHash('sha256').update(JSON.stringify(parts)).digest('hex');
    const count = identities.get(key) || 0;
    // The service ceiling normally bounds this map; the explicit cap also covers
    // requests crossing a window boundary while parsing or authenticating.
    if (count >= identityLimit || (!count && identities.size >= serviceLimit)) return { allowed: false, retryAfter };
    identities.set(key, count + 1);
    return { allowed: true };
  }
  return Object.freeze({ service, identity });
}
