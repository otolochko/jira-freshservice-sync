import crypto from 'node:crypto';
import { MAX_IMPORT_INTEGRATIONS } from './integrationTransfer.js';
import {
  IntegrationRule,
  SyncDirection,
  StatusMappingItem,
  PriorityMappingItem,
  UserMappingItem,
  FieldMapping,
  ValueMapping,
  TriggerFilterCondition,
  TriggerFilterOperator,
  TriggerFilterScope
} from '../../types/index.js';

function mapDirection(dir?: string): SyncDirection {
  if (!dir) return 'BIDIRECTIONAL';
  const d = String(dir).trim().toLowerCase();
  if (d === 'toleft' || d === 'left') return 'FRESH_TO_JIRA';
  if (d === 'toright' || d === 'right') return 'JIRA_TO_FRESH';
  return 'BIDIRECTIONAL';
}

function isBlankRaw(raw: unknown): boolean {
  return raw === undefined || raw === null || (typeof raw === 'string' && raw.trim() === '');
}

/** Finite numeric strings/numbers become numbers; other values are kept as strings. Callers must reject blank/boolean values first. */
function coerceMappingValue(raw: unknown): number | string {
  if (typeof raw === 'number') return Number.isFinite(raw) ? raw : String(raw);
  if (typeof raw === 'string') {
    const trimmed = raw.trim();
    if (trimmed !== '') {
      const num = Number(trimmed);
      if (Number.isFinite(num)) return num;
    }
    return raw;
  }
  return String(raw);
}

function parsePositiveInteger(raw: unknown): number | undefined {
  if (isBlankRaw(raw) || (typeof raw !== 'string' && typeof raw !== 'number')) return undefined;
  const trimmed = typeof raw === 'string' ? raw.trim() : raw;
  const n = Number(trimmed);
  return Number.isSafeInteger(n) && n > 0 ? n : undefined;
}

function parseFilterConditions(list: any[]): TriggerFilterCondition[] {
  if (!Array.isArray(list)) return [];
  const conditions: TriggerFilterCondition[] = [];
  const seen = new Set<string>();

  for (const item of list) {
    if (!item) continue;
    const fieldId = item.field?.internalFieldId || item.field?.id || item.fieldId || item.field?.name;
    if (!fieldId) continue;

    const opRaw = String(item.operator || 'CONTAINS').toUpperCase().replace(/[\s_-]/g, '');
    let op: TriggerFilterOperator;
    if (opRaw === 'EQUALS' || opRaw === '=' || opRaw === '==') op = 'EQUALS';
    else if (opRaw === 'NOTEQUALS' || opRaw === '!=' || opRaw === '<>') op = 'NOT_EQUALS';
    else if (opRaw === 'STARTSWITH') op = 'STARTS_WITH';
    else if (opRaw === 'NOTCONTAINS') op = 'NOT_CONTAINS';
    else if (opRaw === 'ISEMPTY') op = 'IS_EMPTY';
    else if (opRaw === 'ISNOTEMPTY') op = 'IS_NOT_EMPTY';
    else if (opRaw === 'IN') op = 'IN';
    else op = 'CONTAINS';

    const val = Array.isArray(item.value) ? item.value.join(',') : item.value !== undefined ? String(item.value) : '';
    const key = `${fieldId}:${op}:${val}`;
    if (!seen.has(key)) {
      seen.add(key);
      conditions.push({
        field: fieldId,
        operator: op,
        value: val
      });
    }
  }

  return conditions;
}

function parseItemsFilters(itemsFilters: any): TriggerFilterScope {
  if (!itemsFilters) return { all: [], newItems: [], synced: [] };
  const sets = itemsFilters.sets || {};
  return {
    all: [
      ...parseFilterConditions(sets.all),
      ...parseFilterConditions(itemsFilters.filters)
    ],
    newItems: parseFilterConditions(sets.newItems),
    synced: parseFilterConditions(sets.synced)
  };
}

/**
 * Reports parts of an external configuration that importExternalConfig cannot carry over and that
 * would widen the imported rule's scope if ignored silently.
 */
export function externalConfigWarnings(configJson: any): string[] {
  const query = configJson?.triggers?.right?.configuration?.query;
  if (typeof query !== 'string' || !query.trim()) return [];
  const shown = query.trim().length > 200 ? `${query.trim().slice(0, 200)}...` : query.trim();
  return [`Freshworks trigger query "${shown}" was not imported: the hub does not evaluate Freshworks query strings. Recreate it as Freshworks trigger filters on the rule before enabling it.`];
}

export function importExternalConfig(configJson: any): IntegrationRule[] {
  if (!configJson || typeof configJson !== 'object' || Array.isArray(configJson)) {
    throw new Error('Invalid configuration: expected JSON object');
  }

  // Extract project key from triggers.left.configuration.project.key
  const jiraProjectKey =
    configJson.triggers?.left?.configuration?.project?.key ||
    configJson.triggers?.left?.configuration?.projectKey ||
    '';
  if (!jiraProjectKey) {
    throw new Error('Invalid configuration: Jira project key is missing');
  }

  const filterJiraJql = configJson.triggers?.left?.configuration?.jql || undefined;

  const jiraFilters = parseItemsFilters(configJson.triggers?.left?.itemsFilters);
  const freshFilters = parseItemsFilters(configJson.triggers?.right?.itemsFilters);

  // Parse General Settings (schedule, conflict resolution)
  const settings = configJson.settings || {};
  const workingOnWeekends = settings.workingOnWeekends !== undefined ? Boolean(settings.workingOnWeekends) : true;
  const workingHoursFrom = settings.workingHours?.from || settings.workingHoursFrom || undefined;
  const workingHoursTo = settings.workingHours?.to || settings.workingHoursTo || undefined;
  const resyncChecks = settings.resyncChecks !== undefined ? Boolean(settings.resyncChecks) : false;

  let conflictResolution: 'LAST_WINS' | 'JIRA_WINS' | 'FRESH_WINS' = 'LAST_WINS';
  const rawTieBreaker = String(settings.valuePreference || settings.conflictResolution || settings.updateStrategy || '').toLowerCase();
  if (rawTieBreaker.includes('left')) {
    conflictResolution = 'JIRA_WINS';
  } else if (rawTieBreaker.includes('right')) {
    conflictResolution = 'FRESH_WINS';
  }

  if (configJson.types !== undefined && !Array.isArray(configJson.types)) {
    throw new Error('Invalid configuration: types must be an array');
  }
  const types = Array.isArray(configJson.types) ? configJson.types : [];
  if (types.length > MAX_IMPORT_INTEGRATIONS) {
    throw new Error(`Invalid configuration: at most ${MAX_IMPORT_INTEGRATIONS} types can be imported at once`);
  }
  const rules: IntegrationRule[] = [];

  for (const type of types) {
    if (!type || typeof type !== 'object' || Array.isArray(type)) {
      throw new Error('Invalid configuration: each type entry must be an object');
    }
    const jiraIssueType = type.left?.name || type.left?.id || '';
    if (!jiraIssueType) {
      throw new Error('Invalid configuration: a type has no Jira issue type');
    }
    const freshTicketType = type.right?.name || type.right?.id || '';
    const direction = mapDirection(type.direction);
    const properties: any[] = (Array.isArray(type.propertiesConfiguration?.properties) ? type.propertiesConfiguration.properties : [])
      .filter((p: any) => Boolean(p && typeof p === 'object'));

    // --- 1. Status Transition Mappings ---
    const statusMappings: StatusMappingItem[] = [];
    const stc = type.statusTransitionConfiguration;
    const statusDefaults = stc?.defaults;

    if (stc?.groups && Array.isArray(stc.groups)) {
      for (const g of stc.groups) {
        if (!g || typeof g !== 'object') continue;
        const vm = g.valueMappings?.[0];
        const jiraStatusName = vm?.left?.name || g.leftValue || '';
        const freshStatusRaw = !isBlankRaw(g.rightValue) ? g.rightValue : (vm?.right?.value ?? vm?.right?.name);
        if (!jiraStatusName || isBlankRaw(freshStatusRaw) || (typeof freshStatusRaw !== 'string' && typeof freshStatusRaw !== 'number')) continue;
        const freshStatus = coerceMappingValue(freshStatusRaw);

        // Check isCreationDefault against status defaults
        let isCreationDefault = false;
        if (statusDefaults?.left?.value && (String(g.leftValue) === String(statusDefaults.left.value) || String(vm?.left?.value) === String(statusDefaults.left.value))) {
          isCreationDefault = true;
        } else if (statusDefaults?.right?.value && (String(g.rightValue) === String(statusDefaults.right.value) || String(vm?.right?.value) === String(statusDefaults.right.value))) {
          isCreationDefault = true;
        } else if (vm?.isDefault) {
          isCreationDefault = true;
        }

        statusMappings.push({
          jiraStatus: jiraStatusName,
          freshStatus,
          direction: mapDirection(g.multipleSide || type.direction),
          ...(isCreationDefault ? { isCreationDefault: true } : {})
        });
      }
    }

    // --- 2. Priority Mappings ---
    const priorityMappings: PriorityMappingItem[] = [];
    const priorityProp = properties.find(
      (p: any) => p.left?.id === 'priority' || p.right?.id === 'priority' || p.id === 'priority'
    );

    if (priorityProp?.groups && Array.isArray(priorityProp.groups)) {
      for (const g of priorityProp.groups) {
        if (!g || typeof g !== 'object') continue;
        const vm = g.valueMappings?.[0];
        const jiraPriority = vm?.left?.name || g.leftValue || '';
        const freshPriorityRaw = !isBlankRaw(g.rightValue) ? g.rightValue : (vm?.right?.value ?? vm?.right?.name);
        if (!jiraPriority || isBlankRaw(freshPriorityRaw) || (typeof freshPriorityRaw !== 'string' && typeof freshPriorityRaw !== 'number')) continue;
        const freshPriority = coerceMappingValue(freshPriorityRaw);

        priorityMappings.push({
          jiraPriority,
          freshPriority,
          direction: mapDirection(priorityProp.direction || type.direction)
        });
      }
    }

    // --- 3. User Mappings ---
    const userProp = properties.find(
      (p: any) =>
        p.left?.id === 'reporter' ||
        p.left?.internalType === 'User' ||
        p.internalType === 'User' ||
        p.left?.options?.internalType === 'User'
    );

    const userMappings: UserMappingItem[] = [];
    let fallbackJiraAccountId: string | undefined;
    let fallbackFreshUserId: number | undefined;

    if (userProp) {
      if (userProp.groups && Array.isArray(userProp.groups)) {
        for (const g of userProp.groups) {
          if (!g || typeof g !== 'object') continue;
          const vm = g.valueMappings?.[0];
          const rawJiraAccountId = !isBlankRaw(g.leftValue) ? g.leftValue : vm?.left?.value;
          const jiraAccountId = isBlankRaw(rawJiraAccountId) ? '' : String(rawJiraAccountId).trim();
          const freshUserId = parsePositiveInteger(!isBlankRaw(g.rightValue) ? g.rightValue : vm?.right?.value);
          const jiraDisplayName = vm?.left?.name || undefined;
          const freshName = vm?.right?.name || undefined;

          if (jiraAccountId && freshUserId !== undefined) {
            userMappings.push({
              jiraAccountId,
              jiraDisplayName,
              freshUserId,
              freshName
            });
          }
        }
      }

      if (!isBlankRaw(userProp.defaults?.left?.value) && userProp.defaults.left.mode !== 'Skip') {
        fallbackJiraAccountId = String(userProp.defaults.left.value).trim();
      }
      if (userProp.defaults?.right?.value && userProp.defaults.right.mode !== 'Skip') {
        fallbackFreshUserId = parsePositiveInteger(userProp.defaults.right.value);
      }
    }

    // --- 4. Post-Create & Ticket ID Linking ---
    let jiraCustomFieldForTicketId: string | undefined;
    const postCreateLeft = type.advancedConfiguration?.postCreate?.left;
    if (postCreateLeft) {
      try {
        const parsed = JSON.parse(postCreateLeft);
        for (const [key, val] of Object.entries(parsed)) {
          if (String(val).includes('${right.id}') || /\bid\b/i.test(String(val))) {
            const matchedProp = properties.find(
              (p: any) => p.left?.name === key || p.left?.id === key
            );
            if (matchedProp) {
              jiraCustomFieldForTicketId = matchedProp.left.id;
              break;
            } else if (key.startsWith('customfield_')) {
              jiraCustomFieldForTicketId = key;
              break;
            }
          }
        }
      } catch {
        if (postCreateLeft.includes('ticket ID') || postCreateLeft.includes('Ticket ID')) {
          const matchedProp = properties.find(
            (p: any) => p.left?.name?.toLowerCase().includes('ticket id')
          );
          jiraCustomFieldForTicketId = matchedProp ? matchedProp.left.id : undefined;
        }
      }
    }

    if (!jiraCustomFieldForTicketId) {
      const predefinedProp = properties.find(
        (p: any) =>
          p.right?.id === '_predefined' &&
          (p.left?.name?.toLowerCase().includes('ticket id') || p.left?.id?.startsWith('customfield_'))
      );
      if (predefinedProp) {
        jiraCustomFieldForTicketId = predefinedProp.left.id;
      }
    }

    let freshCustomFieldForIssueKey: string | undefined;
    const keyProp = properties.find(
      (p: any) =>
        p.left?.id === 'key' &&
        (p.right?.id === 'thirdparty_ticket_id' || p.right?.internalFieldId === 'thirdparty_ticket_id')
    );
    if (keyProp) {
      freshCustomFieldForIssueKey = keyProp.right?.internalFieldId || keyProp.right?.id || 'thirdparty_ticket_id';
    } else {
      const tpProp = properties.find(
        (p: any) =>
          p.right?.id === 'thirdparty_ticket_id' || p.right?.internalFieldId === 'thirdparty_ticket_id'
      );
      if (tpProp) {
        freshCustomFieldForIssueKey = tpProp.right?.internalFieldId || tpProp.right?.id || 'thirdparty_ticket_id';
      }
    }

    // --- 5. Field Mappings ---
    const fieldMappings: FieldMapping[] = [];

    for (const p of properties) {
      // Exclude special properties handled separately
      const isStatus = p.left?.id === 'status' || p.right?.id === 'status' || p.id === 'status';
      const isPriority = p.left?.id === 'priority' || p.right?.id === 'priority' || p.id === 'priority';
      const isUser =
        p.left?.id === 'reporter' ||
        p.left?.internalType === 'User' ||
        p.internalType === 'User' ||
        p.left?.options?.internalType === 'User';
      const isPredefined = p.right?.id === '_predefined' || p.left?.id === '_predefined';

      if (isStatus || isPriority || isUser || isPredefined) {
        continue;
      }

      // Jira and Fresh field names (normalizing title -> summary/subject if needed)
      let jiraField = p.left?.id || '';
      if (jiraField === 'title') jiraField = 'summary';

      let freshField = p.right?.internalFieldId || p.right?.id || '';
      if (freshField === 'title') freshField = 'subject';

      if (!jiraField || !freshField) continue;

      const fieldDirection = mapDirection(p.direction || type.direction);

      // syncOnCreate and syncOnUpdate from options.left.onCreate / onUpdate
      const syncOnCreate =
        p.options?.left?.onCreate !== undefined ? Boolean(p.options.left.onCreate) : true;
      const syncOnUpdate =
        p.options?.left?.onUpdate !== undefined ? Boolean(p.options.left.onUpdate) : true;

      // emptyFallback from empty.left / empty.right
      let emptyFallback: string | undefined;
      if (fieldDirection === 'FRESH_TO_JIRA') {
        emptyFallback = p.empty?.left || p.empty?.right || undefined;
      } else {
        emptyFallback = p.empty?.right || p.empty?.left || undefined;
      }
      if (emptyFallback === '') emptyFallback = undefined;

      // defaultValueOnCreate from defaults
      let defaultValueOnCreate: string | undefined;
      const rightDefault =
        p.defaults?.right?.mode && p.defaults.right.mode !== 'Skip' ? p.defaults.right.value : undefined;
      const leftDefault =
        p.defaults?.left?.mode && p.defaults.left.mode !== 'Skip' ? p.defaults.left.value : undefined;

      if (fieldDirection === 'FRESH_TO_JIRA') {
        defaultValueOnCreate = leftDefault || rightDefault || undefined;
      } else {
        defaultValueOnCreate = rightDefault || leftDefault || undefined;
      }
      if (defaultValueOnCreate === '') defaultValueOnCreate = undefined;

      // valueMappings from groups
      let valueMapping: ValueMapping[] | undefined;
      if (p.groups && Array.isArray(p.groups) && p.groups.length > 0) {
        valueMapping = [];
        for (const g of p.groups) {
          const vm = g.valueMappings?.[0];
          const fromVal = g.leftValue ?? vm?.left?.value ?? vm?.left?.name;
          const toVal = g.rightValue ?? vm?.right?.value ?? vm?.right?.name;
          if (fromVal !== undefined && toVal !== undefined) {
            valueMapping.push({
              from: String(fromVal),
              to: String(toVal)
            });
          }
        }
      }

      fieldMappings.push({
        id: crypto.randomUUID(),
        jiraField,
        freshField,
        direction: fieldDirection,
        syncOnCreate,
        syncOnUpdate,
        ...(emptyFallback ? { emptyFallback } : {}),
        ...(defaultValueOnCreate ? { defaultValueOnCreate } : {}),
        ...(valueMapping && valueMapping.length > 0 ? { valueMapping } : {})
      });
    }

    // --- 6. Comments & Attachments ---
    const syncComments = Boolean(type.commentsConfiguration?.enabled);
    const syncAttachments = Boolean(type.attachmentsConfiguration?.enabled);
    const syncOnlyPublicAttachments = Boolean(
      type.attachmentsConfiguration?.onlyPublicCommentsAttachments?.left
    );

    const rule: IntegrationRule = {
      id: crypto.randomUUID(),
      name: `${jiraProjectKey} (${jiraIssueType}) ⟷ Freshworks (${freshTicketType})`,
      enabled: false, // imported rules stay off until an operator reviews and enables them
      jiraProjectKey,
      jiraIssueType,
      freshTicketType,
      direction,
      conflictResolution,
      workingOnWeekends,
      workingHoursFrom,
      workingHoursTo,
      resyncChecks,

      statusMappings,
      priorityMappings,
      userSync: {
        autoMapByEmail: false,
        userMappings,
        fallbackJiraAccountId,
        fallbackFreshUserId
      },
      fieldMappings,
      issueLinking: { syncRemoteLinks: true },
      subtaskSync: { enabled: false, jiraSubtaskTypeName: 'Sub-task' },

      syncComments,
      syncAttachments,
      syncOnlyPublicAttachments,
      syncInternalNotes: true,
      syncInlineImages: true,
      pairingCommentEnabled: true,
      technicalSignaturesEnabled: true,

      jiraCustomFieldForTicketId,
      freshCustomFieldForIssueKey,

      filterJiraJql,
      triggerFilters: {
        jiraFilters: { ...jiraFilters },
        freshFilters: { ...freshFilters }
      },

      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString()
    };

    rules.push(rule);
  }

  return rules;
}
