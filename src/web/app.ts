import { overviewPart } from './parts/overview.js';
import { topologyPart } from './parts/topology.js';
import type { AlpineMagics } from './alpine.js';
import { createApiClient, type ApiClient } from './apiClient.js';
import { compose } from './compose.js';
import { shellPart } from './parts/shell.js';
import { toastsPart } from './parts/toasts.js';
import { confirmPart } from './parts/confirm.js';
import { formatPart } from './parts/format.js';
import { healthPart } from './parts/health.js';
import { statsPart } from './parts/stats.js';
import { chartsPart } from './parts/charts.js';
import { logsPart } from './parts/logs.js';
import { adminAuditPart } from './parts/adminAudit.js';
import { tracesPart } from './parts/traces.js';
import { queuePart } from './parts/queue.js';
import { inboxPart } from './parts/inbox.js';
import { errorHintsPart } from './parts/errorHints.js';
import { linksPart } from './parts/links.js';
import { palettePart } from './parts/palette.js';
import { manualLinkPart } from './parts/manualLink.js';
import { ignoredRecordsPart } from './parts/ignoredRecords.js';
import { connectionsPart } from './parts/connections.js';
import { alertsPart } from './parts/alerts.js';
import { settingsPart } from './parts/settings.js';
import { integrationsPart } from './parts/integrations.js';
import { rulePreviewPart } from './parts/rulePreview.js';
import { ruleHistoryPart } from './parts/ruleHistory.js';
import { ruleOrganizationPart } from './parts/ruleOrganization.js';
import { importExportPart } from './parts/importExport.js';
import { migrationPart } from './parts/migration.js';
import { wizardStatePart } from './parts/wizard/state.js';
import { wizardOptionsPart } from './parts/wizard/options.js';
import { wizardFiltersPart } from './parts/wizard/filters.js';
import { wizardMappingsPart } from './parts/wizard/mappings.js';
import { wizardEditorPart } from './parts/wizard/editor.js';
import { wizardMetadataPart } from './parts/wizard/metadata.js';
import { wizardSavePart } from './parts/wizard/save.js';
import { wizardChecksPart } from './parts/wizard/checks.js';
import { wizardUsersPart } from './parts/wizard/users.js';
import { wizardSchedulePart } from './parts/wizard/schedule.js';

type ShellPart = ReturnType<typeof shellPart>;
type ToastsPart = ReturnType<typeof toastsPart>;
type ConfirmPart = ReturnType<typeof confirmPart>;
type FormatPart = ReturnType<typeof formatPart>;
type HealthPart = ReturnType<typeof healthPart>;
type StatsPart = ReturnType<typeof statsPart>;
type OverviewPart = ReturnType<typeof overviewPart>;
type TopologyPart = ReturnType<typeof topologyPart>;
type ChartsPart = ReturnType<typeof chartsPart>;
type LogsPart = ReturnType<typeof logsPart>;
type AdminAuditPart = ReturnType<typeof adminAuditPart>;
type TracesPart = ReturnType<typeof tracesPart>;
type QueuePart = ReturnType<typeof queuePart>;
type InboxPart = ReturnType<typeof inboxPart>;
type ErrorHintsPart = ReturnType<typeof errorHintsPart>;
type LinksPart = ReturnType<typeof linksPart>;
type PalettePart = ReturnType<typeof palettePart>;
type ManualLinkPart = ReturnType<typeof manualLinkPart>;
type IgnoredRecordsPart = ReturnType<typeof ignoredRecordsPart>;
type ConnectionsPart = ReturnType<typeof connectionsPart>;
type AlertsPart = ReturnType<typeof alertsPart>;
type SettingsPart = ReturnType<typeof settingsPart>;
type IntegrationsPart = ReturnType<typeof integrationsPart>;
type RulePreviewPart = ReturnType<typeof rulePreviewPart>;
type RuleHistoryPart = ReturnType<typeof ruleHistoryPart>;
type RuleOrganizationPart = ReturnType<typeof ruleOrganizationPart>;
type ImportExportPart = ReturnType<typeof importExportPart>;
type MigrationPart = ReturnType<typeof migrationPart>;
type WizardStatePart = ReturnType<typeof wizardStatePart>;
type WizardOptionsPart = ReturnType<typeof wizardOptionsPart>;
type WizardFiltersPart = ReturnType<typeof wizardFiltersPart>;
type WizardMappingsPart = ReturnType<typeof wizardMappingsPart>;
type WizardEditorPart = ReturnType<typeof wizardEditorPart>;
type WizardMetadataPart = ReturnType<typeof wizardMetadataPart>;
type WizardSavePart = ReturnType<typeof wizardSavePart>;
type WizardChecksPart = ReturnType<typeof wizardChecksPart>;
type WizardUsersPart = ReturnType<typeof wizardUsersPart>;
type WizardSchedulePart = ReturnType<typeof wizardSchedulePart>;

/** The dashboard object the markup binds to (`x-data="syncApp()"`): every part plus the Alpine magics. */
export interface App extends ShellPart, ToastsPart, ConfirmPart, FormatPart, HealthPart, StatsPart, ChartsPart, OverviewPart, TopologyPart, LogsPart, AdminAuditPart, TracesPart, QueuePart, InboxPart, ErrorHintsPart, LinksPart, PalettePart, ManualLinkPart, IgnoredRecordsPart, ConnectionsPart, AlertsPart, SettingsPart, IntegrationsPart, RulePreviewPart, RuleHistoryPart, RuleOrganizationPart, ImportExportPart, MigrationPart, WizardStatePart, WizardOptionsPart, WizardFiltersPart, WizardMappingsPart, WizardEditorPart, WizardMetadataPart, WizardSavePart, WizardChecksPart, WizardUsersPart, WizardSchedulePart, AlpineMagics<App> {}

/** Creates the dashboard object. Alpine calls it without arguments; the tests pass their own client. */
export function syncApp(api: ApiClient = createApiClient()): App {
  return compose<App>(shellPart(api), toastsPart(), confirmPart(), formatPart(), healthPart(api), statsPart(api), chartsPart(api), overviewPart(), topologyPart(), logsPart(api), adminAuditPart(api), tracesPart(api), queuePart(api), inboxPart(api), errorHintsPart(), linksPart(api), palettePart(api), manualLinkPart(api), ignoredRecordsPart(api), connectionsPart(api), alertsPart(api), settingsPart(api), integrationsPart(api), rulePreviewPart(api), ruleHistoryPart(api), ruleOrganizationPart(api), importExportPart(api), migrationPart(api), wizardStatePart(), wizardOptionsPart(), wizardFiltersPart(), wizardMappingsPart(), wizardEditorPart(api), wizardMetadataPart(api), wizardSavePart(api), wizardChecksPart(api), wizardUsersPart(), wizardSchedulePart());
}
