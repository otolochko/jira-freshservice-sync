import type { App } from '../app.js';

/** Formatting helpers the markup and the other parts share. */
export function formatPart() {
  return {
    formatDate(dateStr: string | null | undefined): string {
      if (!dateStr) return '';
      const d = new Date(dateStr);
      return d.toLocaleString();
    },

    // Readable label for an integration direction.
    directionLabel(direction: string): string {
      return ({ BIDIRECTIONAL: 'Bidirectional', JIRA_TO_FRESH: 'Jira → Freshworks', FRESH_TO_JIRA: 'Freshworks → Jira' } as Record<string, string>)[direction] || direction;
    },

    // Sentence-case label for a run/log status (SUCCESS -> Success).
    statusLabel(status: string | null | undefined): string {
      return status ? status.charAt(0) + status.slice(1).toLowerCase() : '';
    },
  } satisfies ThisType<App>;
}
