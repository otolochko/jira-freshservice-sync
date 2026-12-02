import type { FastifyInstance } from 'fastify';

// Pages load scripts only from files ('self'); 'unsafe-eval' is required by the standard Alpine.js build, which evaluates
// the x-* expressions of the markup. style-src keeps 'unsafe-inline' for the <style> blocks and :style bindings.
// No HSTS here: TLS is terminated by a reverse proxy, which should set it.
export const SECURITY_HEADERS: Readonly<Record<string, string>> = {
  'x-content-type-options': 'nosniff',
  'x-frame-options': 'DENY',
  'referrer-policy': 'no-referrer',
  'cross-origin-opener-policy': 'same-origin',
  'cross-origin-resource-policy': 'same-origin',
  'permissions-policy': 'camera=(), microphone=(), geolocation=()',
  'content-security-policy': "default-src 'self'; script-src 'self' 'unsafe-eval'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; font-src 'self'; connect-src 'self'; object-src 'none'; base-uri 'self'; form-action 'self'; frame-ancestors 'none'"
};

/** Adds the baseline security headers to every response (API and static files) unless already set. */
export function applySecurityHeaders(fastify: FastifyInstance): void {
  fastify.addHook('onSend', async (_req, reply, payload) => {
    for (const [name, value] of Object.entries(SECURITY_HEADERS)) {
      if (!reply.hasHeader(name)) reply.header(name, value);
    }
    return payload;
  });
}
