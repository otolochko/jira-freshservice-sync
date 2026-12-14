import type { FastifyInstance } from 'fastify';

// Pages load scripts and styles only from files ('self'). The dashboard uses the Alpine.js CSP build, which parses the
// x-* expressions without eval, and sets styles only through CSSOM (object-form :style), which style-src does not cover.
// No HSTS here: TLS is terminated by a reverse proxy, which should set it.
export const SECURITY_HEADERS: Readonly<Record<string, string>> = {
  'x-content-type-options': 'nosniff',
  'x-frame-options': 'DENY',
  'referrer-policy': 'no-referrer',
  'cross-origin-opener-policy': 'same-origin',
  'cross-origin-resource-policy': 'same-origin',
  'permissions-policy': 'camera=(), microphone=(), geolocation=()',
  'content-security-policy': "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; font-src 'self'; connect-src 'self'; object-src 'none'; base-uri 'self'; form-action 'self'; frame-ancestors 'none'"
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
