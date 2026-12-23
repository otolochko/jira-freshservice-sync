import type { IntegrationRule } from '../../types/index.js';

/**
 * The visibility rules of transferred content: which side of the public/internal line a comment or conversation is on, and
 * which rule options hold it, its images or its files back (Project Pitfalls §4). Shared by the comment and attachment
 * passes and by the rule editor's data visibility report (`src/web/dataVisibility.ts`), so the report cannot drift from
 * what a sync does. Pure and without Node imports: the browser bundle includes it.
 */

/** Why a pass leaves a comment of a visibility alone. */
export type CommentVisibilityBlock = 'visibility: comments off' | 'visibility: internal notes off';

/** Whether a Jira comment counts as internal, with the basis of the answer (constant text, for trace lines). A restriction or explicit flag always wins; unflagged comments follow the rule. */
export function jiraCommentVisibility(comment: any, integration: Pick<IntegrationRule, 'jiraUnflaggedCommentVisibility'>): { internal: boolean; basis: string } {
  if (comment.visibility) return { internal: true, basis: 'visibility restriction' };
  const flag = comment.properties?.find((p: any) => p.key === 'sd.public.comment');
  if (!flag) {
    const internal = integration.jiraUnflaggedCommentVisibility !== 'PUBLIC';
    return { internal, basis: internal ? 'no sd.public.comment flag, jiraUnflaggedCommentVisibility is not PUBLIC' : 'no sd.public.comment flag, jiraUnflaggedCommentVisibility is PUBLIC' };
  }
  // A flag without an explicit internal=false must never turn an internal comment into a public note.
  return flag.value?.internal !== false ? { internal: true, basis: 'sd.public.comment flag (internal)' } : { internal: false, basis: 'sd.public.comment flag (internal=false)' };
}

/** Whether a Freshworks conversation counts as private: also one of unknown visibility. */
export function isFreshConversationPrivate(conversation: { private?: unknown }): boolean {
  return conversation.private !== false;
}

/** The switch that keeps a comment or conversation of this visibility from being copied, in either direction; null when it is copied. */
export function commentVisibilityBlock(internal: boolean, integration: Pick<IntegrationRule, 'syncComments' | 'syncInternalNotes'>): CommentVisibilityBlock | null {
  if (internal) return integration.syncInternalNotes ? null : 'visibility: internal notes off';
  return integration.syncComments ? null : 'visibility: comments off';
}

/** Why the images of a Jira comment are not embedded in its Freshworks copy, or null when they are: images off, or internal with public-only attachments. */
export function jiraCommentImagesBlock(integration: Pick<IntegrationRule, 'syncInlineImages' | 'syncOnlyPublicAttachments'>, isInternal: boolean): string | null {
  if (integration.syncInlineImages === false) return 'syncInlineImages is off';
  return isInternal && integration.syncOnlyPublicAttachments ? 'internal comment and syncOnlyPublicAttachments is on' : null;
}

/** Whether the files of a Freshworks conversation stay out of Jira for its visibility: a private or unknown-visibility note travels only with `syncInternalNotes`; the files of a public one do not depend on `syncComments`. */
export function freshConversationFilesBlocked(conversation: { private?: unknown }, integration: Pick<IntegrationRule, 'syncInternalNotes'>): boolean {
  return isFreshConversationPrivate(conversation) && !integration.syncInternalNotes;
}
