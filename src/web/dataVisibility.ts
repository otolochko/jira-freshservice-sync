// The data visibility report of the rule editor (JFSHD-184): which content a rule may copy in each direction and who can
// normally read the copy. Pure and computed from the form alone: it reads no record, file or comment, sends nothing and
// changes no policy. Whether something is copied is asked of the engine's own rules, never restated here:
// - comments, their images and the files of notes: src/services/sync/contentVisibility.ts, with one sample comment or
//   conversation per row;
// - the description: findPreferredFieldMapping (src/services/sync/fieldMapping.ts), as the handlers and
//   jiraDescriptionDoc use it, and the conflict policy of an update (suppressFieldSync in both handlers). With several
//   active rows into one description the first gives the text and the embedded files. A row elsewhere that reads the
//   description is counted when possibleWriters names it, also behind a row with a condition.
// The rest is what the passes always do: the file pass puts a Jira file into a private note (addAttachmentAsNote), but a file
// embedded in a copied comment, of any type, goes with the comment's own note under the inline images option
// (collectAdfMedia); a Freshworks file becomes an issue attachment, and the pairing message is written on both sides as
// internal/private (postPairingArtifacts).
// Who can read a copy is worded as what the products normally do: portal settings, project permissions and issue security
// are not read, so nothing here is a promise about access (Project Pitfalls §4).
import { commentVisibilityBlock, freshConversationFilesBlocked, isFreshConversationPrivate, jiraCommentImagesBlock, jiraCommentVisibility } from '../services/sync/contentVisibility.js';
import { findPreferredFieldMapping, freshTargetField, jiraTargetField, possibleWriters } from '../services/sync/fieldMapping.js';
import type { FieldMapping, IntegrationRule } from '../types/index.js';
import type { WizardStage } from './wizardWarnings.js';

/**
 * `OFF`: not copied; `ALLOWED`: copied; `DEPENDS`: the source item decides; `SERVICE`: a message Sync Hub writes itself, no
 * content of a record; `NONE`: the source system has no such content.
 */
export type VisibilityState = 'OFF' | 'ALLOWED' | 'DEPENDS' | 'SERVICE' | 'NONE';

/** The options of the rule a cell depends on, and where the editor sets each. */
export const VISIBILITY_SETTINGS = {
  direction: { label: 'Sync direction', stage: 'general', focusId: 'wizard-direction' },
  conflictResolution: { label: 'Conflict policy', stage: 'general', focusId: 'wizard-conflict-resolution' },
  syncComments: { label: 'Sync comments & notes', stage: 'features', focusId: 'wizard-sync-comments' },
  jiraUnflaggedCommentVisibility: { label: 'Comments without a visibility flag', stage: 'features', focusId: 'jira-unflagged-visibility' },
  syncAttachments: { label: 'Sync attachments', stage: 'features', focusId: 'wizard-sync-attachments' },
  syncInternalNotes: { label: 'Internal comments & private notes', stage: 'features', focusId: 'wizard-sync-internal-notes' },
  syncInlineImages: { label: 'Sync inline images', stage: 'features', focusId: 'wizard-sync-inline-images' },
  syncOnlyPublicAttachments: { label: 'Only public attachments', stage: 'features', focusId: 'wizard-only-public-attachments' },
  pairingCommentEnabled: { label: 'Pairing comment & note', stage: 'features', focusId: 'wizard-pairing-comment' },
  fieldMappings: { label: 'Field mappings', stage: 'fields', focusId: 'wizard-field-mappings' },
} as const satisfies Record<string, { label: string; stage: WizardStage; focusId: string }>;

export type VisibilitySetting = keyof typeof VISIBILITY_SETTINGS;

export interface VisibilityCell {
  state: VisibilityState;
  /** What is copied, held back or replaced, and why. */
  detail: string;
  /** Who can normally read the copy; '' when nothing is written. */
  audience: string;
  /** The options that decide it, for the links to their controls. */
  settings: VisibilitySetting[];
}

export type VisibilityRowId = 'description' | 'publicComment' | 'unflaggedComment' | 'restrictedComment' | 'privateNote'
  | 'recordFile' | 'publicFile' | 'privateFile' | 'descriptionImage' | 'publicImage' | 'privateImage' | 'pairing';

export interface VisibilityRow {
  id: VisibilityRowId;
  group: 'Text' | 'Files' | 'Inline images' | 'Sync Hub messages';
  label: string;
  jiraToFresh: VisibilityCell;
  freshToJira: VisibilityCell;
}

/** The options the report reads; the editor's form and a stored rule both have them. */
export type VisibilityRule = Pick<IntegrationRule, 'direction' | 'conflictResolution' | 'syncComments' | 'syncAttachments' | 'syncInternalNotes' | 'syncInlineImages'
  | 'syncOnlyPublicAttachments' | 'pairingCommentEnabled' | 'jiraUnflaggedCommentVisibility' | 'fieldMappings'>;

export interface VisibilityContext {
  /** `projectTypeKey` of the Jira project; anything unknown or not loaded shows both cases. */
  projectType?: string;
  /** Platform of the Freshworks connection; '' while none is chosen. */
  platform?: string;
}

/** Jira projects without a customer portal; `service_desk` has one, and any other type is unknown to the report. */
const PROJECTS_WITHOUT_PORTAL = ['software', 'business', 'product_discovery'];

/** One sample item per kind of comment, as the providers return it: what the engine's rules are asked about. */
const JIRA_PUBLIC = { properties: [{ key: 'sd.public.comment', value: { internal: false } }] };
const JIRA_INTERNAL = { properties: [{ key: 'sd.public.comment', value: { internal: true } }] };
/** Flagged public and restricted at once: the restriction has to win. */
const JIRA_RESTRICTED = { ...JIRA_PUBLIC, visibility: { type: 'role', value: 'Administrators' } };
const FRESH_PUBLIC = { private: false };
const FRESH_PRIVATE = { private: true };

export function buildDataVisibility(rule: VisibilityRule, context: VisibilityContext): VisibilityRow[] {
  const fresh = context.platform === 'freshdesk' ? 'Freshdesk' : context.platform === 'freshservice' ? 'Freshservice' : 'Freshworks';
  const portal: 'yes' | 'no' | 'unknown' = context.projectType === 'service_desk' ? 'yes'
    : PROJECTS_WITHOUT_PORTAL.includes(context.projectType ?? '') ? 'no' : 'unknown';

  // --- Who can read a copy ---
  const requester = context.platform === 'freshdesk' ? 'the requester (and contacts allowed to see the tickets of their company)'
    : 'the requester (and others the portal lets see the ticket)';
  const freshAgents = 'Agents who can open the ticket. Not shown to the requester.';
  const jiraViewers = 'everyone who can view the issue';
  const byPortal = (jsm: string, software: string): string => portal === 'yes' ? jsm : portal === 'no' ? software
    : `The project type is not known. Jira Service Management: ${jsm} Any other project: ${software}`;
  const jiraPublic = byPortal(`A public comment: customers with access to the request on the portal, and ${jiraViewers} in Jira.`, `An ordinary comment: ${jiraViewers}.`);
  const jsmInternal = `An internal comment: ${jiraViewers} in Jira, not customers on the portal.`;
  const jiraInternal = byPortal(jsmInternal,
    `The internal mark has no effect in such a project: ${jiraViewers} can read it, although the note was private.`);
  const jiraFile = (from: string): string => byPortal(
    `${upperFirst(jiraViewers)} in Jira. The portal normally shows a file only when it is part of a public comment; check yours if that matters.`,
    `${upperFirst(jiraViewers)}${from}.`);
  const freshImage = (container: string): string => `${container} The picture is a link that opens only for signed-in users. Agents see it; whether the requester does is not confirmed.`;

  // --- Cells ---
  const onlyPublic = Boolean(rule.syncOnlyPublicAttachments);
  const cell = (state: VisibilityState, detail: string, audience: string, ...settings: VisibilitySetting[]): VisibilityCell =>
    ({ state, detail, audience, settings: [...new Set(settings)] });
  const off = (detail: string, ...settings: VisibilitySetting[]): VisibilityCell => cell('OFF', detail, '', ...settings);
  const none = (detail: string): VisibilityCell => cell('NONE', detail, '');
  const inDirection = (direction: 'JIRA_TO_FRESH' | 'FRESH_TO_JIRA', build: () => VisibilityCell): VisibilityCell =>
    rule.direction === (direction === 'JIRA_TO_FRESH' ? 'FRESH_TO_JIRA' : 'JIRA_TO_FRESH')
      ? off(`The rule does not sync ${direction === 'JIRA_TO_FRESH' ? `Jira → ${fresh}` : `${fresh} → Jira`}.`, 'direction') : build();

  /** The switch that decides a comment of this visibility. */
  const commentSwitch = (internal: boolean): VisibilitySetting => internal ? 'syncInternalNotes' : 'syncComments';
  const commentOff = (internal: boolean, what: string): string =>
    `${what} not copied: ${internal ? 'internal comments and private notes are' : 'syncing comments is'} switched off.`;

  const jiraComment = (sample: object, what: string, extra: string, ...settings: VisibilitySetting[]): VisibilityCell => {
    const { internal } = jiraCommentVisibility(sample, rule);
    const decides = [...settings, commentSwitch(internal)];
    if (commentVisibilityBlock(internal, rule)) return off(commentOff(internal, what), ...decides);
    return cell('ALLOWED', `Copied as a ${internal ? 'private' : 'public'} note.${extra && ' ' + extra}`,
      internal ? freshAgents : `Agents, and ${requester}.`, ...decides);
  };
  const freshComment = (sample: { private: boolean }, what: string): VisibilityCell => {
    const internal = isFreshConversationPrivate(sample);
    if (commentVisibilityBlock(internal, rule)) return off(commentOff(internal, what), commentSwitch(internal));
    return cell('ALLOWED', `Copied as ${internal ? 'an internal comment' : 'a comment that is not marked internal'}.`, internal ? jiraInternal : jiraPublic, commentSwitch(internal));
  };

  /**
   * What "only public" does with a file an internal comment refers to (collectInternalCommentAttachments). The comment and
   * description passes send what a public comment or the description embeds, whoever else refers to it, and the file pass lets
   * the same file go when the internal comment's own node matches no attachment. Jira leaves a comment the account may not read
   * out of its list, while the file stays in the list of the issue.
   */
  const heldBack = (what: 'A file' | 'An image'): string =>
    `${what} is held back if the Jira account of the connection can read the comment; then only one that ${publicPlaces()} embeds too can still cross.`;
  const publicPlaces = (): string => jiraDescription.sent && jiraDescription.mediaFrom !== 'the Jira description'
    ? 'a public comment, the Jira description or a field that fills the ticket description' : 'a public comment or the description';
  const elsewherePublic = 'Agents who can open the ticket. Who sees a public comment or the description is in their own rows.';

  /**
   * An image that is not embedded in the copy. The state says whether the picture can cross at all: a Jira image is always an
   * attachment of the issue too, and Freshworks lists some images as files, so the file passes can still carry it.
   */
  const jiraImageOff = (why: string, setting: VisibilitySetting, internal = false): VisibilityCell => !rule.syncAttachments ? off(why, setting)
    : internal && onlyPublic
      ? cell('DEPENDS', `${why} ${heldBack('An image')}`, elsewherePublic, setting, 'syncAttachments', 'syncOnlyPublicAttachments')
      : cell('ALLOWED', `${why} The file itself is still copied as a private note, because syncing attachments is on.`, freshAgents, setting, 'syncAttachments');
  const freshImageOff = (why: string, setting: VisibilitySetting, filesTravel: boolean): VisibilityCell => filesTravel
    ? cell('DEPENDS', `${why} An image that ${fresh} also lists as a file is still added to the issue, because syncing attachments is on.`, jiraFile(''), setting, 'syncAttachments')
    : off(why, setting);
  const INLINE_OFF = 'Inline images are switched off: a text placeholder stands where each image was.';
  const jiraImages = (sample: object, what: string): VisibilityCell => {
    const { internal } = jiraCommentVisibility(sample, rule);
    if (commentVisibilityBlock(internal, rule)) return jiraImageOff(`${what} not copied.`, commentSwitch(internal), internal);
    if (rule.syncInlineImages === false) return jiraImageOff(INLINE_OFF, 'syncInlineImages', internal);
    if (jiraCommentImagesBlock(rule, internal)) return jiraImageOff('Images of internal comments are held back: a text placeholder stands where each image was.', 'syncOnlyPublicAttachments', internal);
    return cell('ALLOWED', `Sent with the ${internal ? 'private' : 'public'} note, also when syncing attachments is off.`,
      internal ? freshAgents : `A file of the public note: agents, and ${requester}. In the text it is a link that opens only for signed-in users.`, 'syncInlineImages', commentSwitch(internal));
  };
  const freshImages = (sample: { private: boolean }, what: string): VisibilityCell => {
    const internal = isFreshConversationPrivate(sample);
    const filesTravel = rule.syncAttachments && !freshConversationFilesBlocked(sample, rule);
    if (commentVisibilityBlock(internal, rule)) return freshImageOff(`${what} not copied.`, commentSwitch(internal), filesTravel);
    if (rule.syncInlineImages === false) return freshImageOff(INLINE_OFF, 'syncInlineImages', filesTravel);
    return cell('DEPENDS', originOfImages(fresh), internal ? jiraFile(', although the note was private')
      : byPortal('Part of a public comment: customers who can read the comment normally see it too.', `${upperFirst(jiraViewers)}.`), 'syncInlineImages', commentSwitch(internal));
  };

  const jiraDescription = describeDescription(rule.fieldMappings ?? [], 'JIRA_TO_FRESH', rule.conflictResolution === 'FRESH_WINS', 'Jira', fresh);
  const freshDescription = describeDescription(rule.fieldMappings ?? [], 'FRESH_TO_JIRA', rule.conflictResolution === 'JIRA_WINS', fresh, 'Jira');
  /** What a description embeds follows its conflict policy (allowDescriptionImageSync); the file passes do not. */
  const policyNote = (found: DescriptionFlow, asFile: string): string => !found.byPolicy ? ''
    : rule.syncAttachments ? ` After the record is created, only a manual sync embeds more; ${asFile}, because syncing attachments is on.`
      : ' After the record is created, only a manual sync sends more.';
  const policySettings = (found: DescriptionFlow): VisibilitySetting[] => !found.byPolicy ? []
    : rule.syncAttachments ? ['conflictResolution', 'syncAttachments'] : ['conflictResolution'];
  /** Which field the embedded files are those of, when it is not the source's description alone. */
  const mediaNote = (found: DescriptionFlow, source: string): string => found.mediaFrom === `the ${source} description` ? '' : ` The images are those of ${found.mediaFrom}.`;
  /** Whether the description pass links what the Jira side embeds, images and other files alike, from the ticket description. */
  const linkedFromDescription = jiraDescription.sent && rule.syncInlineImages !== false;
  const descriptionCell = (found: DescriptionFlow, audience: string): VisibilityCell => found.sent
    ? cell('ALLOWED', found.detail, audience, 'fieldMappings', ...(found.byPolicy ? ['conflictResolution' as const] : []))
    : found.elsewhere ? cell('ALLOWED', found.detail, `Whoever can see ${found.elsewhere}.`, 'fieldMappings') : off(found.detail, 'fieldMappings');

  const filesOff = (): VisibilityCell => off('Files are not copied: syncing attachments is switched off.', 'syncAttachments');
  // The file pass (collectInternalCommentAttachments) and the comment pass sort these comments alike.
  const unflaggedInternal = jiraCommentVisibility({}, rule).internal;
  const countsAs = (internal: boolean): string => internal ? ` Restricted comments${unflaggedInternal ? ' and comments without a visibility flag' : ''} count as internal here.`
    : ` Comments without a visibility flag count as ${unflaggedInternal ? 'internal, not as public' : 'public here'}.`;
  /** A file or image row of Jira comments, with the kinds of comment that have no row of their own. */
  const ofComments = (internal: boolean, found: VisibilityCell): VisibilityCell => found.state === 'OFF' ? found
    : cell(found.state, found.detail + countsAs(internal), found.audience, ...found.settings, 'jiraUnflaggedCommentVisibility');
  const jiraFileCell = (detail: string): VisibilityCell => cell('ALLOWED', detail, freshAgents, 'syncAttachments', 'syncOnlyPublicAttachments');
  /** Whether the comment pass sends what a Jira comment embeds, images and other files alike, with the comment's own note. */
  const embeddedInNote = (sample: object): boolean => {
    const { internal } = jiraCommentVisibility(sample, rule);
    return !commentVisibilityBlock(internal, rule) && !jiraCommentImagesBlock(rule, internal);
  };
  /** The file pass does not ask whether the comment itself is copied. */
  const alsoWithout = (internal: boolean): string => commentVisibilityBlock(internal, rule) ? ', although the comment itself is not copied' : '';

  const description = `Part of the ticket itself: agents, and ${requester}.`;
  return [
    { id: 'description', group: 'Text', label: 'Description',
      jiraToFresh: inDirection('JIRA_TO_FRESH', () => descriptionCell(jiraDescription, description)),
      freshToJira: inDirection('FRESH_TO_JIRA', () => descriptionCell(freshDescription, byPortal(
        `Part of the issue: ${jiraViewers} in Jira. A customer sees it on the portal only if the request type shows the field.`, `Part of the issue: ${jiraViewers}.`))) },
    { id: 'publicComment', group: 'Text', label: 'Public comments and replies',
      jiraToFresh: inDirection('JIRA_TO_FRESH', () => jiraComment(JIRA_PUBLIC, 'Public comments are',
        portal === 'no' ? 'Comments of this project normally carry no visibility flag: the next row applies to them.' : '')),
      freshToJira: inDirection('FRESH_TO_JIRA', () => freshComment(FRESH_PUBLIC, 'Public replies and notes are')) },
    { id: 'unflaggedComment', group: 'Text', label: 'Comments without a visibility flag',
      jiraToFresh: inDirection('JIRA_TO_FRESH', () => jiraComment({}, 'Comments without a flag are', 'Jira does not say whether such a comment was meant for customers; the rule decides.', 'jiraUnflaggedCommentVisibility')),
      freshToJira: inDirection('FRESH_TO_JIRA', () => none(`${fresh} marks every conversation as public or private; one without the mark is treated as a private note.`)) },
    { id: 'restrictedComment', group: 'Text', label: 'Comments restricted to a role or group',
      jiraToFresh: inDirection('JIRA_TO_FRESH', () => jiraComment(JIRA_RESTRICTED, 'Restricted comments are', 'Never public, but the restriction itself is not copied: agents outside the Jira role or group can read the note.')),
      freshToJira: inDirection('FRESH_TO_JIRA', () => none(`${fresh} has no conversations restricted to a role or group.`)) },
    { id: 'privateNote', group: 'Text', label: 'Internal comments and private notes',
      jiraToFresh: inDirection('JIRA_TO_FRESH', () => jiraComment(JIRA_INTERNAL, 'Internal comments are', '')),
      freshToJira: inDirection('FRESH_TO_JIRA', () => freshComment(FRESH_PRIVATE, 'Private notes are')) },

    { id: 'recordFile', group: 'Files', label: 'Files of the issue or ticket',
      jiraToFresh: inDirection('JIRA_TO_FRESH', () => {
        if (!rule.syncAttachments) {
          return !linkedFromDescription ? filesOff()
            : cell('DEPENDS', `Only a file embedded in ${jiraDescription.mediaFrom} is copied, in a private note.${policyNote(jiraDescription, '')} Syncing attachments is switched off.`,
              freshImage('The description links to a file of a private note.'), 'syncAttachments', 'syncInlineImages', ...policySettings(jiraDescription));
        }
        const linked = linkedFromDescription ? ` A file embedded in ${jiraDescription.mediaFrom} is also linked from the ticket description${onlyPublic ? ', even when an internal comment refers to it' : ''}.` : '';
        const audience = linkedFromDescription ? 'Agents who can open the ticket. The requester does not see the note, but sees a link in the description; whether it opens for them is not confirmed.' : freshAgents;
        const settings: VisibilitySetting[] = linkedFromDescription ? ['syncInlineImages'] : [];
        return !onlyPublic ? cell('ALLOWED', `Copied as a private note.${linked}`, audience, 'syncAttachments', 'syncOnlyPublicAttachments', ...settings)
          : cell('DEPENDS', `Copied as a private note, unless an internal comment names the file or embeds it. While an internal comment embeds a file that matches no attachment of the issue (a deleted one, for example), only files that ${publicPlaces()} embeds are copied.${linked}${countsAs(true)}`,
            audience, 'syncAttachments', 'syncOnlyPublicAttachments', 'jiraUnflaggedCommentVisibility', ...settings);
      }),
      freshToJira: inDirection('FRESH_TO_JIRA', () => !rule.syncAttachments ? filesOff()
        : cell('ALLOWED', 'Files attached to the ticket itself are added to the issue.', jiraFile(''), 'syncAttachments')) },
    { id: 'publicFile', group: 'Files', label: 'Files of public comments',
      jiraToFresh: inDirection('JIRA_TO_FRESH', () => ofComments(false, embeddedInNote(JIRA_PUBLIC)
        ? cell('ALLOWED', `A file embedded in the comment is sent with its public note, also when syncing attachments is off.${rule.syncAttachments ? ` Any other file is copied as a private note${onlyPublic ? ', unless an internal comment holds it back as in the row above' : ''}.` : ''}`,
          `In the public note: agents, and ${requester}.${rule.syncAttachments ? ' In a private note: agents only.' : ''}`, 'syncInlineImages', 'syncComments', 'syncAttachments')
        : !rule.syncAttachments ? filesOff()
          : !onlyPublic ? jiraFileCell(`Copied as a private note${alsoWithout(false)}.`)
            : cell('DEPENDS', `Copied as a private note${alsoWithout(false)}, unless an internal comment refers to the same file.`, freshAgents, 'syncAttachments', 'syncOnlyPublicAttachments'))),
      freshToJira: inDirection('FRESH_TO_JIRA', () => !rule.syncAttachments ? filesOff()
        : cell('ALLOWED', `Added to the issue${alsoWithout(false)}.`, jiraFile(''), 'syncAttachments')) },
    { id: 'privateFile', group: 'Files', label: 'Files of internal comments and private notes',
      jiraToFresh: inDirection('JIRA_TO_FRESH', () => ofComments(true, embeddedInNote(JIRA_INTERNAL)
        ? cell('ALLOWED', `A file embedded in the comment is sent with its private note, also when syncing attachments is off.${rule.syncAttachments ? ' Any other file is copied as a private note too.' : ''}`,
          freshAgents, 'syncInlineImages', 'syncInternalNotes', 'syncAttachments', 'syncOnlyPublicAttachments')
        : !rule.syncAttachments ? filesOff()
          : !onlyPublic ? jiraFileCell(`Copied as a private note${alsoWithout(true)}.`)
            : cell('DEPENDS', heldBack('A file'), elsewherePublic, 'syncOnlyPublicAttachments', 'syncAttachments'))),
      freshToJira: inDirection('FRESH_TO_JIRA', () => !rule.syncAttachments ? filesOff()
        : freshConversationFilesBlocked(FRESH_PRIVATE, rule) ? off('Files of private notes are held back while private notes are not copied.', 'syncInternalNotes')
          : cell('ALLOWED', 'Added to the issue as ordinary attachments.', jiraFile(', although the note was private'), 'syncAttachments', 'syncInternalNotes')) },

    { id: 'descriptionImage', group: 'Inline images', label: 'Images in the description',
      jiraToFresh: inDirection('JIRA_TO_FRESH', () => !jiraDescription.sent ? jiraImageOff(`The ${fresh} description is not written.`, 'fieldMappings')
        : rule.syncInlineImages === false ? jiraImageOff(INLINE_OFF, 'syncInlineImages')
          : cell('ALLOWED', `Uploaded in a private note and shown in the description, also when syncing attachments is off.${mediaNote(jiraDescription, 'Jira')}${policyNote(jiraDescription, 'new images are still copied as private notes')}`,
            freshImage('The description links to a file of a private note.'), 'syncInlineImages', ...policySettings(jiraDescription))),
      freshToJira: inDirection('FRESH_TO_JIRA', () => !freshDescription.sent ? freshImageOff('The Jira description is not written.', 'fieldMappings', rule.syncAttachments)
        : rule.syncInlineImages === false ? freshImageOff(INLINE_OFF, 'syncInlineImages', rule.syncAttachments)
          : cell('DEPENDS', `${originOfImages(fresh)}${mediaNote(freshDescription, fresh)}${policyNote(freshDescription, `new images that ${fresh} also lists as files are still added to the issue`)}`,
            jiraFile(''), 'syncInlineImages', ...policySettings(freshDescription))) },
    { id: 'publicImage', group: 'Inline images', label: 'Images in public comments',
      jiraToFresh: inDirection('JIRA_TO_FRESH', () => ofComments(false, jiraImages(JIRA_PUBLIC, 'Public comments are'))),
      freshToJira: inDirection('FRESH_TO_JIRA', () => freshImages(FRESH_PUBLIC, 'Public replies and notes are')) },
    { id: 'privateImage', group: 'Inline images', label: 'Images in internal comments and private notes',
      jiraToFresh: inDirection('JIRA_TO_FRESH', () => ofComments(true, jiraImages(JIRA_INTERNAL, 'Internal comments are'))),
      freshToJira: inDirection('FRESH_TO_JIRA', () => freshImages(FRESH_PRIVATE, 'Private notes are')) },

    // Not a transfer: both messages are written when a pair is made, in a one-way rule too.
    { id: 'pairing', group: 'Sync Hub messages', label: 'Pairing message',
      jiraToFresh: rule.pairingCommentEnabled === false ? off('No pairing message is written.', 'pairingCommentEnabled')
        : cell('SERVICE', 'A private note with the Jira key and link, written once when a pair is made, whatever the direction of the rule.', freshAgents, 'pairingCommentEnabled'),
      freshToJira: rule.pairingCommentEnabled === false ? off('No pairing message is written.', 'pairingCommentEnabled')
        : cell('SERVICE', `An internal comment with the ${fresh} ticket number and link, written once when a pair is made, whatever the direction of the rule.`,
          byPortal(jsmInternal, `The internal mark has no effect in such a project: ${jiraViewers} can read it.`), 'pairingCommentEnabled') }
  ];
}

const upperFirst = (text: string): string => text.charAt(0).toUpperCase() + text.slice(1);

/** Freshworks -> Jira images: InlineImageService omits an image the download policy rejects (Project Pitfalls §6). */
const originOfImages = (fresh: string): string =>
  `An image stored in ${fresh} is added to the issue. One hosted elsewhere is never downloaded: "[Image omitted]" stands in its place.`;

/** Whether and when the description is written to the target, and from which field. */
interface DescriptionFlow {
  /** Into the description of the target. */
  sent: boolean;
  /** Other target fields that field mappings fill from the source's description, comma separated; '' for none. */
  elsewhere: string;
  /** The conflict policy keeps automatic updates back. */
  byPolicy: boolean;
  /** The field or fields whose embedded images and files go with it; '' when it is not sent. */
  mediaFrom: string;
  detail: string;
}

/**
 * The description of the target in one direction: `findPreferredFieldMapping` says whether it is written, on create and on
 * update, and without a mapping the source's description is sent. `sourceLoses` is the conflict policy under which a poll
 * writes no field of an existing pair in this direction (a manual sync still does).
 */
function describeDescription(mappings: FieldMapping[], direction: 'JIRA_TO_FRESH' | 'FRESH_TO_JIRA', sourceLoses: boolean, source: string, target: string): DescriptionFlow {
  const toFresh = direction === 'JIRA_TO_FRESH';
  const opposite = toFresh ? 'FRESH_TO_JIRA' : 'JIRA_TO_FRESH';
  // A row the operator has not filled in yet has no field on one side.
  const complete = mappings.filter(m => m.jiraField && m.freshField);
  const intoDescription = (m: FieldMapping): boolean => toFresh ? m.freshField === 'description' : jiraTargetField(m.jiraField) === 'description';
  const sourceOf = (m: FieldMapping): string => toFresh ? m.jiraField.replace(/^fields\./, '') : m.freshField;
  // locateFieldValue also finds the plain text of a ticket's description, and any field in another letter case.
  const readsDescription = (m: FieldMapping): boolean => (toFresh ? /^description$/i : /^description(_text)?$/i).test(sourceOf(m));
  const nameOf = (m: FieldMapping | undefined): string => m && !readsDescription(m) ? `the ${source} field ${sourceOf(m)}` : `the ${source} description`;
  const isActive = (m: FieldMapping, isCreate: boolean): boolean => m.direction !== opposite && (isCreate ? m.syncOnCreate : m.syncOnUpdate) !== false;
  const [onCreate, onUpdate] = [true, false].map(isCreate => {
    const owner = findPreferredFieldMapping(complete, direction, isCreate, intoDescription);
    return { sent: !owner || isActive(owner, isCreate), from: nameOf(owner) };
  });
  const targetOf = (m: FieldMapping): string => toFresh ? freshTargetField(m.freshField) : jiraTargetField(m.jiraField);
  /** Whether a row can write its field on this event: the first active one into a field does, and behind a row with a condition the next. */
  const writes = (m: FieldMapping, isCreate: boolean): boolean =>
    possibleWriters(complete, direction, isCreate, other => targetOf(other) === targetOf(m)).includes(m);
  const elsewhere = [...new Set(complete.filter(m => (writes(m, true) || writes(m, false)) && readsDescription(m) && !intoDescription(m))
    .map(m => toFresh ? m.freshField : m.jiraField))].join(', ');
  const also = elsewhere ? ` A field mapping copies the ${source} description into ${elsewhere}.` : '';
  if (!onCreate.sent && !onUpdate.sent) return { sent: false, elsewhere, byPolicy: false, mediaFrom: '', detail: `The field mapping keeps the ${target} description out of this direction.${also}` };
  const written = [onCreate, onUpdate].filter(event => event.sent);
  const mediaFrom = [...new Set(written.map(event => event.from))].join(' and ');
  const byPolicy = onUpdate.sent && sourceLoses;
  const manualOnly = `only by a manual sync, because ${target} wins conflicts`;
  const later = onUpdate.from === onCreate.from ? '' : ` from ${onUpdate.from}`;
  const when = !onUpdate.sent ? 'when the record is created, not on later changes.'
    : !onCreate.sent ? `${byPolicy ? manualOnly : 'when an existing pair changes'}, not when the record is created.`
      : byPolicy ? `when the record is created. Later changes are sent${later} ${manualOnly}.` : `when the record is created and${later} on later changes.`;
  return { sent: true, elsewhere, byPolicy, mediaFrom, detail: `Filled from ${(onCreate.sent ? onCreate : onUpdate).from} ${when}${also}` };
}

/** What the report cannot show, listed under it. */
export const VISIBILITY_LIMITS = [
  'It shows what the rule allows, not what was sent: filters, size limits and messages of the sync accounts keep single items back. Activity logs show what happened.',
  'Portal settings, project permissions and issue security are not read. Who can read a copy is what the products normally do; check it in your own portal before you rely on it.',
  'Copies that exist keep their visibility: a stricter option does not hide or remove them.',
  'Titles, other mapped fields, labels and sub-tasks follow their own stages, and a copied comment names its author unless its header is off.'
];
