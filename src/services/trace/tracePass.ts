import { currentTrace, type TraceSession } from './traceContext.js';

/**
 * The tally of one resource pass in a debug trace (Project Pitfalls §48): comments, attachments, images, sub-tasks.
 * A linked sweep walks every comment and attachment of every pair, so a pass writes ONE INFO line with its counts per
 * reason (`Comments (Jira → Freshworks): 12 already copied, 1 copied, 1 skipped (bot author)`) and a DEBUG line only
 * for an item that was acted on or skipped for a reason worth naming. Never one INFO line per unchanged item.
 *
 * Create it with {@link tracePass}, which returns undefined outside a session, and call it with `?.`: nothing here
 * runs untraced. Every method catches its own errors, so a pass never fails or changes because it is traced.
 * Node-only, like traceContext.ts.
 */
export class TracePass {
  private readonly counts = new Map<string, number>();
  private ended = false;

  constructor(private readonly session: TraceSession, private readonly label: string) {}

  /**
   * Counts one item under `reason` (a short fixed phrase: `copied`, `already copied`, `skipped (bot author)`). With
   * `detail`, also writes a line for the item: DEBUG by default; INFO only for a decision a no-op run must explain.
   */
  item(reason: string, detail?: { msg: string; data?: unknown; level?: 'DEBUG' | 'INFO' | 'WARN' }): void {
    try {
      this.counts.set(reason, (this.counts.get(reason) ?? 0) + 1);
      if (!detail) return;
      const level = detail.level ?? 'DEBUG';
      if (level === 'INFO') this.session.info(detail.msg, detail.data);
      else if (level === 'WARN') this.session.warn(detail.msg, detail.data);
      else this.session.debug(detail.msg, detail.data);
    } catch { /* tracing never fails a pass */ }
  }

  /**
   * Writes the pass's INFO line once: the counts per reason, most frequent first, or `none` when the pass saw no item.
   * `data` is added to the line (for example whether a service account id is configured); `note` is appended to the
   * text.
   */
  end(data?: Record<string, unknown>, note?: string): void {
    if (this.ended) return;
    this.ended = true;
    try {
      const entries = [...this.counts].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));
      const text = entries.length ? entries.map(([reason, n]) => `${n} ${reason}`).join(', ') : 'none';
      const total = entries.reduce((sum, [, n]) => sum + n, 0);
      this.session.info(`${this.label}: ${text}${note ? ` — ${note}` : ''}`, { total, counts: Object.fromEntries(entries), ...data });
    } catch { /* tracing never fails a pass */ }
  }
}

/** A tally for the pass named `label` in the current trace session, or undefined when there is none. */
export function tracePass(label: string): TracePass | undefined {
  const session = currentTrace();
  return session ? new TracePass(session, label) : undefined;
}
