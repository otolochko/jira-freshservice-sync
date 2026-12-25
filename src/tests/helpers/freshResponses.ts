import type { FreshConfig, FreshTicket } from '../../types/index.js';

/**
 * Freshworks response shapes for tests that keep the real `FreshClient` and replace only its HTTP client (JFSHD-191).
 * The Freshdesk ones follow its API reference (https://developers.freshdesk.com/api/) and the live checks recorded in
 * `docs/external-integrations.md`. Not a test file: the runner only picks up *.test.js.
 */

/** A record or list in the product's envelope: Freshdesk answers with the bare value, Freshservice names it. */
export function freshAnswer(platform: FreshConfig['platform'], key: 'ticket' | 'tickets' | 'conversation' | 'conversations', value: unknown): { data: any } {
  const copy = structuredClone(value);
  return { data: platform === 'freshdesk' ? copy : { [key]: copy } };
}

/**
 * A ticket as `GET /api/v2/tickets/<id>` returns it on Freshdesk: `company_id` and `product_id` on every ticket, and no
 * `department_id`, `category` or `workspace_id`, which only Freshservice has.
 */
export function freshdeskTicket(over: Record<string, unknown> = {}): FreshTicket {
  return {
    id: 42, type: 'Question', subject: 'Fresh subject', description: '<div>Fresh body</div>', description_text: 'Fresh body', status: 2, priority: 2,
    source: 2, spam: false, requester_id: 9, responder_id: null, group_id: 23, company_id: null, product_id: null, tags: [], custom_fields: {}, attachments: [],
    created_at: '2026-01-01T00:00:00Z', updated_at: '2026-01-01T00:00:00Z', ...over
  } as unknown as FreshTicket;
}

/** The row of that ticket in a Freshdesk listing or search: the description and the attachments are left out. */
export function freshdeskListed(ticket: FreshTicket): Record<string, unknown> {
  const { description: _description, description_text: _text, attachments: _attachments, conversations: _conversations, ...row } = ticket as Record<string, unknown>;
  return row;
}

/** HTML as Freshdesk stores it: paragraphs become divs and `<br>` has no slash (Project Pitfalls §3). */
export function freshdeskHtml(sent: string): string {
  return sent.replace(/<(\/?)p>/gi, '<$1div>').replace(/<br\s*\/>/gi, '<br>');
}

/**
 * A conversation as Freshdesk returns it for the HTML it was sent: the body inside a `<div>`, the text in `body_text`.
 * By default a private agent's note, whose `from_email` is the helpdesk mailbox and never its author (§36).
 */
export function freshdeskConversation(sentHtml: string, over: Record<string, unknown>): Record<string, any> {
  const stored = freshdeskHtml(sentHtml);
  return {
    body: `<div>${stored}</div>`, body_text: stored.replace(/<br>/g, '\n').replace(/<[^>]+>/g, ''),
    incoming: false, private: true, from_email: 'support <support@test.freshdesk.com>', support_email: null, source: 2, attachments: [], ...over
  };
}
