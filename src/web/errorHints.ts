// Actionable hints for stored sync errors. The server persists only the classifier's text
// (`classifySyncError(...).sanitizedMessage`, src/services/queue/errorClassifier.ts), the editmeta skip message of
// src/services/sync/freshToJira.ts and the transition messages of src/services/sync/jiraTransitions.ts, so the hints
// match those templates. A hint is fixed wording: it never repeats provider text, and its action only opens the
// existing rule editor or connection dialog.
import type { IntegrationRule, PublicConnection } from './dto.js';

/** A stage of the rule editor (`wizardTab`). */
export type WizardStage = 'general' | 'features' | 'filters' | 'statuses' | 'priorities' | 'fields';

/** What the hint's button opens; `focusId` names the element to scroll to and focus once it is shown. */
export type ErrorHintAction =
  | { label: string; kind: 'rule'; stage: WizardStage; focusId?: string }
  | { label: string; kind: 'connection'; side: 'jira' | 'fresh'; focusId?: string };

export interface ErrorHint {
  code: 'JIRA_FIELD_NOT_ON_SCREEN' | 'FRESH_RESOLVE_REQUIRED' | 'JIRA_TRANSITION_UNAVAILABLE' | 'AUTH_REJECTED' | 'RATE_LIMITED';
  text: string;
  action?: ErrorHintAction;
}

/** The rule of the error and its connections, as the dashboard has them loaded; `side` when the provider is known. */
export interface ErrorHintContext {
  rule?: IntegrationRule | null;
  jira?: PublicConnection | null;
  fresh?: PublicConnection | null;
  side?: 'jira' | 'fresh';
}

/** Element ids the actions focus (public/index.html). */
export const RESOLVE_FIELDS_ID = 'wizard-resolve-fields';
export const TRANSITION_PATHS_ID = 'wizard-jira-transition-paths';
export const JIRA_API_GATEWAY_ID = 'connection-jira-api-gateway';

// Jira's 400 text for a field missing from the screen (the classifier keeps Jira's own sentence).
const NOT_ON_SCREEN = /cannot be set\. It is not on the appropriate screen/i;
// The SKIPPED log entry of the editmeta pre-flight (freshToJira.ts): the fields were dropped from the update.
const EDITMETA_DROPPED = /^Editmeta validation: dropped /;
// Freshworks answers a rejected update with 400 (Freshservice resolve rules) or 422, and "Validation failed".
const FRESH_VALIDATION = /^HTTP (?:400|422) /;
const VALIDATION_FAILED = /Validation failed/i;
const REQUIRED_FIELD = /mandatory|is required|business_rules|missing_field/i;
// Freshworks' own markers alone: the classifier lists these errors first, with the code right after the field
// (`cf_x (missing_field): It should be a/an String`), so they survive the 1000-character cut of a long body, which can
// drop the trailing "Validation failed".
const FRESH_REQUIRED_CODE = /\(missing_field\)|\bbusiness_rules\b/;
// jiraTransitions.ts: the error of a status the workflow cannot reach (stored as is by the classifier, possibly followed
// by where a multi-step path stopped) and the FAILED log entry of an initial status left unchanged after a creation.
const NO_TRANSITION = /^No Jira transition to status /;
const INITIAL_TRANSITION = /^Initial status transition to ".*" is not available in the Jira workflow /;
// The same prefix isAuthErrorMessage (errorClassifier.ts) reads.
const AUTH_REJECTED = /^HTTP (?:401|403) Authentication\/Permission Denied:/;
const RATE_LIMITED = /^HTTP 429 /;

/** The Jira advice for a 401/403, by whether the connection goes through the API gateway (cloudId) when that is known. */
function jiraAuthAdvice(jira: PublicConnection | null | undefined, prefix: '' | 'Jira '): string {
  return jira?.config?.cloudId
    ? 'Check that the ' + prefix + 'scoped API token has not expired and still has the scopes the sync needs, or replace it.'
    : 'If the ' + prefix + 'token is a scoped API token or belongs to a service account, turn on Scoped API token / service account; otherwise replace the token.';
}

/** The hint for a stored error or log message, or null when none applies. */
export function errorHint(text: string | null | undefined, ctx: ErrorHintContext = {}): ErrorHint | null {
  if (typeof text !== 'string' || !text) return null;

  if (NOT_ON_SCREEN.test(text) || EDITMETA_DROPPED.test(text)) {
    return {
      code: 'JIRA_FIELD_NOT_ON_SCREEN',
      text: 'A mapped field is not on the Jira edit or create screen of this issue type, so it cannot be written. Add the field to that screen in Jira, or remove its mapping.',
      action: { label: 'Edit field mappings', kind: 'rule', stage: 'fields' }
    };
  }

  if (FRESH_VALIDATION.test(text) && (FRESH_REQUIRED_CODE.test(text) || (VALIDATION_FAILED.test(text) && REQUIRED_FIELD.test(text)))) {
    // The bypass exists only on Freshservice (freshClient.ts sends bypass_mandatory there only).
    const bypass = ctx.fresh?.config?.platform === 'freshservice' && !!ctx.rule && ctx.rule.freshBypassMandatoryOnResolve !== true;
    return {
      code: 'FRESH_RESOLVE_REQUIRED',
      text: 'If this happened when the ticket was resolved or closed, Freshworks requires these fields at that point: add them under Status matrix → Fields on resolve / close.'
        + (bypass ? ' On Freshservice, Bypass mandatory fields there skips them instead (it needs an admin API key).' : ''),
      action: { label: 'Edit resolve fields', kind: 'rule', stage: 'statuses', focusId: RESOLVE_FIELDS_ID }
    };
  }

  if (NO_TRANSITION.test(text) || INITIAL_TRANSITION.test(text)) {
    return {
      code: 'JIRA_TRANSITION_UNAVAILABLE',
      text: 'The Jira workflow has no transition from the issue\'s current status into the mapped status. If it gets there through other statuses, add them under Status matrix → Jira transition paths; otherwise change the status mapping. Transition paths and fields apply to the Jira issues of Freshworks tickets, not to sub-tasks.',
      action: { label: 'Edit transition paths', kind: 'rule', stage: 'statuses', focusId: TRANSITION_PATHS_ID }
    };
  }

  if (AUTH_REJECTED.test(text)) {
    const side = ctx.side;
    const focusId = ctx.jira?.config?.cloudId ? undefined : JIRA_API_GATEWAY_ID;
    if (side === 'fresh') {
      return {
        code: 'AUTH_REJECTED',
        text: 'Freshworks rejected the API key of the rule\'s Freshworks connection, or the key lacks permission: replace the API key.',
        action: { label: 'Edit Freshworks connection', kind: 'connection', side: 'fresh' }
      };
    }
    if (side === 'jira') {
      return {
        code: 'AUTH_REJECTED',
        text: 'Jira rejected the credentials of the rule\'s Jira connection, or they lack permission. ' + jiraAuthAdvice(ctx.jira, ''),
        action: { label: 'Edit Jira connection', kind: 'connection', side: 'jira', focusId }
      };
    }
    return {
      code: 'AUTH_REJECTED',
      text: 'Jira or Freshworks rejected the credentials of one of the rule\'s connections; the error does not say which. '
        + jiraAuthAdvice(ctx.jira, 'Jira ') + ' For Freshworks, replace the API key.',
      action: { label: 'Edit Jira connection', kind: 'connection', side: 'jira', focusId }
    };
  }

  if (RATE_LIMITED.test(text)) {
    return {
      code: 'RATE_LIMITED',
      text: 'Jira or Freshworks answered HTTP 429 (too many requests): only the integrations using that site wait until the time it asked for, at most 15 minutes, and then resume on their own without using retry attempts. If it keeps happening, check for changes less often.',
      action: { label: 'Edit polling interval', kind: 'rule', stage: 'general' }
    };
  }

  return null;
}
