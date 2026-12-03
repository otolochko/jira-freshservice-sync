import type { FastifyBaseLogger, FastifyError, FastifyReply } from 'fastify';

/**
 * Pino's default `err` serializer copies every enumerable property of an AxiosError, including
 * `config.headers.Authorization` (provider Basic credentials) and the upstream response body.
 * Redact paths cannot cover that reliably (nested causes, renamed properties), so errors are
 * rebuilt from an allowlist instead.
 */
export function serializeErrorSafely(err: any) {
  if (!(err instanceof Error)) return { type: 'NonError', message: String(err).slice(0, 500), stack: '' };
  const isAxios = Boolean((err as any).isAxiosError);
  return {
    type: err.name,
    // Axios messages are generic ("Request failed with status code N"); upstream bodies are never logged.
    message: err.message.replace(/\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]+/gi, '$1 [REDACTED]').slice(0, 1000),
    code: (err as any).code,
    upstreamStatus: isAxios ? (err as any).response?.status : undefined,
    // Axios stacks only echo the message, but upstream-derived errors are not worth the risk.
    stack: isAxios ? '' : err.stack ?? ''
  };
}

/** Removes URLs, credentials and key=value secrets from a stored error before an API response shows it. */
export function redactError(error: string | null): string | null {
  return error?.replace(/https?:\/\/\S+/gi, '[URL]')
    .replace(/\b(?:Bearer|Basic)\s+[A-Za-z0-9._~+/-]+=*/gi, '[credentials]')
    .replace(/\b(api[_-]?key|token|password|authorization)\s*[:=]\s*[^\s,;]+/gi, '$1=[redacted]') ?? null;
}

/**
 * Replaces creation markers (`syncintent` + 32 hex digits) and pairing, delivery and comment markers (`[###name:…]`)
 * with `[marker]`, for log text returned next to a pair (GET /api/links/:id/details).
 */
export function redactMarkers(text: string): string {
  return text.replace(/syncintent[0-9a-f]{32}/gi, '[marker]').replace(/\[###[a-z0-9_.-]+:[^\]]*\]/gi, '[marker]');
}

/** Logger options fragment: allowlist error serializer plus header redaction as defence in depth. */
export const safeLoggerOptions = {
  serializers: { err: serializeErrorSafely },
  redact: {
    paths: ['req.headers.authorization', 'req.headers.cookie', 'req.headers["x-api-key"]', 'res.headers["set-cookie"]'],
    censor: '[REDACTED]'
  }
};

/**
 * Keeps Fastify's own 4xx replies (validation, body parsing) and returns a generic 500 for
 * everything else, so upstream details and credentials never reach API callers.
 */
export function safeErrorHandler(error: FastifyError, req: { log: FastifyBaseLogger }, reply: FastifyReply<any>) {
  const status = error.statusCode;
  if (!(error as any).isAxiosError && status && status >= 400 && status < 500) {
    return reply.send(error);
  }
  req.log.error({ err: error }, 'Unhandled request error');
  return reply.code(500).send({ error: 'Internal server error' });
}
