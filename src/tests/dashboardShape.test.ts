import assert from 'node:assert/strict';
import { test } from 'node:test';
import vm from 'node:vm';
import { loadSyncApp, loadWebModule } from './helpers/dashboardHarness.js';

// The members of the syncApp() object the dashboard markup binds to, by kind. Moving the code into modules must
// keep this set exactly: a getter turned into a plain value stops updating, and a lost setter breaks x-model.
// Sorted, so the order in which the parts are put together does not matter.
const VALUES = [
  'activeSweepPresets', 'activityMetric', 'adminAuditCursor', 'adminAuditEntries', 'adminAuditError', 'adminAuditFetchingQuery', 'adminAuditFilters', 'adminAuditForm', 'adminAuditLoading', 'adminAuditLoadingOlder', 'adminAuditQuery', 'adminAuditSeq', 'appliedTemplateId', 'autoMapSkipped', 'autoRefresh', 'backupForm', 'backupState', 'bulkFilter', 'bulkLimit', 'bulkList', 'bulkOpenRows', 'bulkQuery', 'bulkQueryError', 'bulkRows', 'bulkRun', 'bulkRunning', 'bulkSeq', 'bulkSource', 'bulkStopped', 'bulkStopping', 'canLogout', 'chartCards',
  'chartDays', 'chartRange', 'chartRanges', 'chartsError', 'chartsLoading', 'closedSweepPresets', 'confirmDialog',
  'connectionBusyId', 'connectionFieldErrors', 'connectionFieldKeys', 'connectionForm', 'connectionFormDependenciesOpen', 'connectionFormError',
  'connectionModalOpen', 'connectionNotices', 'connectionSaving', 'connectionSections', 'connections', 'connectionsError',
  'connectionsLoaded', 'csvLink', 'csvLinkOpen', 'csvLinkSeq', 'dependencyOpen', 'dependencySeq', 'dependencyStates', 'diagnosticBackdropPress', 'diagnosticCopy', 'diagnosticPanels', 'diagnosticRuns', 'diagnosticSeq', 'diagnosticText', 'dryRunResult', 'engineOnline', 'expandedLinkId', 'expandedPairs', 'expandedRuns',
  'expandedTraces', 'failedJobsBusy', 'fieldConditionError', 'fieldSettingsModalOpen', 'filterScopes', 'filterSides', 'freshAgents', 'freshClosedStatusInput', 'freshCompanies', 'freshDepartments', 'freshFields',
  'freshGroups', 'freshListsTruncated', 'freshProducts', 'freshStatuses', 'freshTicketTypes', 'freshWorkspaces', 'globalJiraIssueTypes', 'globalJiraStatuses', 'health', 'healthTick', 'holidayDateInput', 'ignoredBusy', 'ignoredError', 'ignoredIntegrationId', 'ignoredLoading', 'ignoredQuery', 'ignoredRows', 'ignoredSeq', 'ignoredSide',
  'importModalOpen', 'importParseError', 'importParsedPreview', 'importRawJson', 'importingRules', 'inbox', 'inboxError',
  'inboxGroupCategory', 'inboxGroupDirection', 'inboxGroupError', 'inboxGroupId', 'inboxGroupJobsOffset', 'inboxGroupJobsPageSize', 'inboxGroupLoading', 'inboxGroupPage', 'inboxGroupRecord', 'inboxGroupRecordApplied', 'inboxGroupRecordError', 'inboxGroupRule', 'inboxGroupSeq', 'inboxGroupsOffset', 'inboxGroupsPageSize', 'inboxJobsView', 'inboxLoading', 'inboxResolve', 'inboxSeq', 'integrationSummary', 'integrations', 'integrationsLoaded', 'invalidIntegrations', 'isAutoMapping',
  'isCreatingBackup', 'isDryRunning', 'isLoadingIssueTypes', 'isLoadingPriorities', 'isLoadingProjects', 'isLoadingSchema',
  'isLoadingStatuses', 'isManualSyncing', 'isMigrating', 'isReconciling', 'isSavingBackup', 'isSavingRetention', 'isSavingTraceRetention', 'isSavingWizard',
  'jiraAssignableUsers', 'jiraAssignableUsersTruncated', 'jiraCreateMeta', 'jiraCreateMetaTruncated', 'jiraFields', 'jiraIssueTypeStatuses', 'jiraIssueTypeStatusesKey', 'jiraIssueTypes', 'jiraPriorities', 'jiraProjects', 'jiraProjectsTruncated', 'jiraStatuses',
  'jqlTest', 'jqlTestLoading', 'jqlTestSeq', 'linkDetails', 'linkDetailsError',
  'linkDetailsLoading', 'linkDetailsSeq', 'linkForm', 'linkFormOpen',
  'linkLastPush', 'linkPushSeq', 'linkPushes', 'linksAttention', 'linksError', 'linksIntegrationId', 'linksLoading',
  'linksOffset', 'linksOpenPairId', 'linksOpenQuery', 'linksPageSize', 'linksQuery', 'linksRows', 'linksSearched', 'linksSeq', 'linksTimer',
  'linksTotal', 'linksView', 'logDirection', 'logFilter', 'logFrom', 'logIntegrationId', 'logRuns', 'logSearch', 'logSearchApplied',
  'logTo', 'logTriggerSource', 'logView', 'loggingOut', 'logsCursor', 'logsError', 'logsExhausted', 'logsExporting', 'logsFetchingQuery',
  'logsLoading', 'logsLoadingOlder', 'logsQuery', 'logsSearchTimer', 'logsSeq', 'logsShortPage', 'maintenanceBusy',
  'maintenanceWindowEnding', 'maintenanceWindowForm', 'maintenanceWindowFormSeq', 'maintenanceWindowList', 'maintenanceWindowsError', 'maintenanceWindowsLoaded', 'maintenanceWindowsSeq', 'manualSyncError', 'manualSyncIntegrationId', 'manualSyncKey', 'manualSyncSource', 'metadataCheckError', 'metadataCheckLoading', 'metadataCheckRule', 'metadataCheckRunError', 'metadataCheckRuns', 'metadataCheckSeq', 'metadataCheckView', 'migrationBusyTasks', 'migrationDetailsModalOpen', 'migrationDiagnosticSearch',
  'migrationDiagnosticTab', 'migrationErrorSearch', 'migrationExporting', 'migrationForm', 'migrationItems', 'migrationItemsError', 'migrationItemsExtended', 'migrationItemsLoading', 'migrationItemsNextAfter', 'migrationItemsRefreshing', 'migrationItemsSeq', 'migrationItemsTimer', 'migrationTasks', 'navItems', 'notificationDeleting',
  'notificationEditingId', 'notificationEditorOpen', 'notificationForm', 'notificationLoadError', 'notificationLoading',
  'notificationRecords', 'notificationSaving', 'notificationTesting', 'notifications', 'notificationsUnreadable', 'organizeBusy', 'organizeError', 'organizeFolderId', 'organizeRuleId', 'overviewRulesOpen',
  'paletteActive', 'paletteLinks', 'paletteLinksError', 'paletteLinksLoading', 'paletteQuery', 'paletteSeq', 'paletteShortcut',
  'paletteTimer', 'pollNowBusy', 'pollingIntervalPresets', 'previewDraft', 'previewInput', 'previewIntegration', 'previewLoading',
  'previewModalOpen', 'previewMode', 'previewResult', 'previewSeq', 'previewSource', 'queueChart', 'queueCounts', 'queueError', 'queueHold', 'queueHours',
  'queueHoursError', 'queueHoursLoading', 'queueInFlight', 'queueJobs', 'queueLoading', 'queueOffset', 'queueOpenRule', 'queuePageSize', 'queueRule',
  'queueSeq', 'queueStatus', 'queueStatuses', 'queueTier', 'queueTimer', 'queueTotal', 'recentRuns', 'recentRunsFailed', 'reconcileForm', 'retentionForm', 'routingConnectionId', 'routingDraft', 'routingError', 'routingInput', 'routingLoading', 'routingModalOpen', 'routingResult', 'routingSeq', 'ruleConnectionFilter', 'ruleDirectionFilter', 'ruleFolderBusy', 'ruleFolderError', 'ruleFolderFilter', 'ruleFolderId', 'ruleFolderMode', 'ruleFolderName', 'ruleFolders', 'ruleHistoryBefore', 'ruleHistoryCurrentVersion', 'ruleHistoryError', 'ruleHistoryExpanded', 'ruleHistoryLoading', 'ruleHistoryLoadingOlder', 'ruleHistoryNote', 'ruleHistoryRestoring', 'ruleHistoryRevisions', 'ruleHistoryRule', 'ruleHistorySeq', 'ruleOrganization', 'ruleSearch', 'ruleStateFilter', 'ruleTagEditors', 'ruleTagFilter', 'ruleTemplates',
  'ruleTemplatesRequested', 'rulesView', 'savedNotificationSettings', 'scheduleClock', 'scheduleTimeZones', 'scheduleWeekdays', 'schemaLoadSeq', 'selectedFieldIndex', 'selectedFieldMapping',
  'selectedMigrationTask', 'sidebarCollapsed', 'stats', 'tab', 'theme', 'timeZone', 'topologyFocusId', 'topologySelectedId', 'topologyTableOpen', 'topologyZoom', 'traceDataOpen', 'traceDetails', 'traceFilters', 'traceForm', 'traceLevel', 'traceRetentionForm', 'traceShown', 'traceStoreStatus', 'traces', 'tracesCursor', 'tracesDownloading', 'tracesError', 'tracesExporting', 'tracesFetchingQuery', 'tracesLoading', 'tracesLoadingOlder', 'tracesQuery', 'tracesSeq', 'tracesShortPage', 'unlinkSuppress', 'wizardBaseline',
  'wizardChangeNote', 'wizardDiagramEvent', 'wizardDiagramFocusId', 'wizardDiagramSelectedId', 'wizardDuplicate', 'wizardFolderId', 'wizardForm', 'wizardLoadedFreshConnectionId', 'wizardLoadedJiraConnectionId', 'wizardMappingView', 'wizardOpen',
  'wizardRequestSeq', 'wizardRequests', 'wizardTab', 'wizardTemplateSnapshot', 'wizardVisibilityLimits', 'wizardVisibilityOpen',
];
const METHODS = [
  'addFieldMappingRow', 'addFilterNode', 'addFreshClosedStatus', 'addFreshResolveFieldRow', 'addHolidayDate', 'addJiraTransitionFieldRow',
  'addJiraTransitionPathRow', 'addNotification', 'addPresetFilter',
  'addPriorityMappingRow', 'addRuleTags', 'addStatusMappingRow', 'addUserMappingRow', 'addValueMappingRow', 'adminAuditResource', 'adminAuditSummaryText', 'adminAuditValues', 'adoptDependencies', 'answerConfirm', 'applyAdminAuditFilters', 'applyBackupState', 'applyHash',
  'applyInboxGroupRecord', 'applyRuleOrganization', 'applyRuleTemplate', 'applyTraceFilters', 'applyTraceRetention', 'askConfirm', 'autoMapWizard', 'backToInboxGroups', 'bulkActionClass', 'bulkActionLabel', 'bulkChangedCount', 'bulkConflict', 'bulkIsOpen', 'bulkRowReasons', 'canPreviewLogRecord', 'cancelMigration', 'cancelNotification',
  'checkWindow', 'chooseWindowOffset', 'clearAdminAuditFilters', 'clearFieldMappings', 'clearInboxGroupFilters', 'clearInboxGroupRecord', 'clearLinksRule', 'clearLogFilters', 'clearManualSyncKey', 'clearMigrationHistory', 'clearQueueFilters', 'clearRuleFilters', 'clearTopologySelection', 'clearTraceFilters', 'clearTraceRun', 'closeDiagnostic', 'closeInboxGroup', 'closeLinkForm', 'closeMetadataCheck', 'closePalette', 'closeRuleHistory', 'closeWindowForm', 'closeWizardToConnections', 'commentHeaderMode', 'commitRuleTagInput', 'conditionDirectionLabel', 'confirmCsvLink', 'connectionById', 'connectionConfig',
  'connectionLabel', 'connectionName', 'connectionNotice', 'connectionUsedByNames', 'connectionsOf', 'continueBulkPreview', 'copyDiagnostic', 'copyFilterNodes', 'copyMigrationDiagnostics', 'copyToClipboard',
  'countFilterConditions', 'createBackup', 'csvLinkOutcomeClass', 'csvLinkOutcomeLabel', 'deleteConnection', 'deleteIntegration', 'deleteMigrationTask',
  'deleteNotification', 'deleteRuleFolder', 'dependenciesOf', 'dependenciesSummary', 'dependenciesTimeText', 'dependencyJobs', 'dependencyRuleState', 'dependencyRules', 'dependencySiblingText', 'dependencySiblings', 'dependencySiteNote', 'dependencyWorkText', 'diagnosticsDuration', 'diagnosticsError', 'diagnosticsGroups', 'diagnosticsIsOpen', 'diagnosticsMeta', 'diagnosticsPanel', 'diagnosticsPausedText', 'diagnosticsProvider', 'diagnosticsResult', 'diagnosticsRunBlocked', 'diagnosticsRunText', 'diagnosticsRunning', 'diagnosticsScope', 'diagnosticsStatusClass', 'diagnosticsStatusLabel', 'diagnosticsSummary', 'diagramDomId', 'diagramNodeClass', 'diagramRowLabel', 'directionLabel', 'discardNotifications', 'dismissFailedJobs', 'downloadBackup', 'downloadCsvLinkReport', 'downloadCsvLinkTemplate', 'downloadTrace', 'drawTopology', 'drawWizardDiagram', 'editNotification',
  'endWindow', 'errorHintFor',
  'errorHintsFor', 'exportBulkCsv', 'exportIntegrations', 'exportLogs', 'exportMigrationItems', 'exportTraces', 'fetchAdminAudit', 'fetchBackupSettings', 'fetchConnections', 'fetchDailyStats',
  'fetchGlobalJiraIssueTypes', 'fetchGlobalJiraStatuses', 'fetchHealth', 'fetchIgnoredRecords', 'fetchInbox', 'fetchInboxGroup', 'fetchIntegrations',
  'fetchJiraPriorities', 'fetchJiraProjects', 'fetchLinkDetails', 'fetchLinks', 'fetchLogs', 'fetchMaintenanceWindows', 'fetchMetadataCheck', 'fetchMigrationItems', 'fetchMigrationTasks', 'fetchNotificationSettings', 'fetchPaletteLinks',
  'fetchQueue', 'fetchQueueHours', 'fetchRecentRuns', 'fetchRetentionSettings', 'fetchRuleHistory', 'fetchSession',
  'fetchStats', 'fetchTraceRetentionSettings', 'fetchTraces', 'fieldConditionText', 'filterFieldLabel', 'filterFieldOptions', 'filterFieldUnknown', 'filterListAt', 'filterRows',
  'filterScopeList', 'filterScopesOf', 'filteredFreshFields', 'filteredJiraFields', 'filteredJiraIssueTypes', 'filteredJiraProjects',
  'filteredMigrationDiagnostics', 'filteredMigrationErrors', 'focusWindowControl', 'focusWizardControl', 'folderNameOf', 'forgetExpandedLink', 'forgetOldTraceDetails', 'formatBackupSize', 'formatDate', 'formatPollingInterval', 'formatSweepInterval', 'freshAgentCaption', 'freshAgentLabel',
  'getAvailableFreshStatuses', 'getAvailableJiraPriorities', 'getAvailableJiraStatuses', 'getFreshFieldLabel', 'getIntegrationName', 'getJiraFieldLabel',
  'getJiraProjectLabel', 'goToVisibilitySetting', 'handleImportFileUpload', 'healthAgo', 'healthAreaLabel', 'healthAreaTab', 'heldNote', 'ignoredConnectionText', 'ignoredCountText', 'ignoredCounterpartLabel', 'ignoredCounterpartRow', 'ignoredEmptyText', 'ignoredLinkOffered', 'ignoredReasonText', 'ignoredRecordLabel', 'ignoredRowBusy', 'ignoredSideLabel',
  'importExternalConfig', 'inboxCategoryLabel', 'inboxCategoryOptions', 'inboxGroupCounts', 'inboxGroupFilterQuery', 'inboxGroupHasHintAction', 'inboxGroupJobsPage', 'inboxGroupRuleLabel', 'inboxGroupRuleOptions', 'inboxGroupsPage', 'inboxJobLabel', 'inboxJobUrl', 'inboxMetadataFirst', 'inboxMetadataIncomplete', 'inboxMetadataRest', 'inboxResolveBusy', 'inboxResolveError', 'inboxResolveSending', 'inboxResolveTarget', 'init', 'isFilterGroup', 'isMigrationTaskActive', 'isTopologyDimmed', 'isTraceDataOpen', 'isUnknownValueOption', 'isWizardDirty', 'isWorkingDay', 'itemEntries', 'itemMeta', 'itemTraceLabel', 'itemTraceRuns', 'jiraProjectName', 'jiraUserCaption', 'jiraUserLabel', 'keepToastsAboveDialogs', 'leaveInboxPage',
  'leaveLinksPage', 'leaveQueuePage', 'linkDetailsMoreRuns', 'linkDetailsRuns', 'linkDetailsShown', 'linkDetailsSide', 'linkFormDirections', 'linkIgnoredPair', 'linkPendingText', 'linkPreviewRecord', 'linkPushBusy', 'linkPushDelay', 'linkPushFinished',
  'linkPushLabel', 'linkPushOptions', 'linkPushOutcome', 'linkPushText', 'linkPushToneClass', 'linkResyncOffered', 'linkRunMeta', 'linkSideText', 'linkStateClass', 'linkStateLabel', 'linkSubtaskButton', 'linkSubtaskText',
  'linkToneClass', 'linksPage', 'loadCsvLinkFile', 'loadDependencies', 'loadFreshMetadata', 'loadJiraCreateMeta', 'loadJiraProjectDetails', 'loadLogView', 'loadMigrationTaskIntoForm', 'loadOlderAdminAudit', 'loadOlderLogs', 'loadOlderRuleHistory', 'loadOlderTraces', 'loadRuleTemplates',
  'loadSchemaMetadata', 'loadTraceDetail', 'loadWizardJiraMetadata', 'loadWizardOrganization', 'logRecordKey', 'logStatusClass', 'logout', 'logsUrl', 'mergeAutoMap', 'metadataAccessRefused', 'metadataLastReadText', 'metadataNoFindingsText', 'metadataStageButton', 'metadataStateLabel', 'migrationDiagnosticCount', 'migrationItemLabel', 'migrationItemsLeft', 'migrationListing', 'migrationProgress', 'migrationSkippedItems',
  'migrationTabCount', 'migrationTaskAction', 'migrationTotal', 'migrationWaitText', 'moveFieldMappingRow', 'newFilterCondition', 'newFilterGroup', 'normalizeTriggerFilters', 'notificationChannelIcon', 'notificationChannelLabel', 'notificationRegionLabel', 'notificationRoutingSummary', 'notificationRuleExists',
  'notify', 'offersCustomField', 'offersCustomFilterField', 'offersCustomJiraIssueType', 'offersCustomJiraProject', 'onCsvLinkClosed', 'onDiagnosticClosed', 'onDiagramFocus', 'onDiagramKey', 'onInboxGroupFilterChange', 'onLabelTagFilterModeChange', 'onLinkFormRuleChange', 'onLinksSearch', 'onMetadataCheckClosed', 'onPaletteClosed', 'onPaletteHotkey', 'onPaletteInput',
  'onPaletteKeydown', 'onQueueFilterChange', 'onRuleHistoryClosed', 'onRuleTagInput', 'onTopologyFocus', 'onTopologyKey', 'onUserMappingFreshChange', 'onUserMappingJiraChange', 'onWizardDialogClosed', 'onWizardFreshConnectionChange', 'onWizardFreshWorkspaceChange',
  'onWizardJiraConnectionChange', 'openActivityLogs', 'openConnectionModal', 'openCsvLink', 'openDependencyRule', 'openDiagnostic', 'openDiagramRow', 'openDraftPreview', 'openDraftRoutingCheck', 'openErrorHint', 'openFieldSettings', 'openHealthArea', 'openIgnoredRecords', 'openImportModal',
  'openInboxConnection', 'openInboxGroup', 'openInboxJobLogs', 'openInboxMetadataCheck', 'openInboxPage', 'openInboxRule', 'openInboxTab', 'openLinkForm', 'openLinkLogs', 'openLinksForPair',
  'openLinksForRecord',
  'openLinksForRule', 'openLinksPage', 'openMetadataCheck', 'openMetadataStage', 'openMigrationDetails', 'openPalette', 'openPreview', 'openPreviewForRecord', 'openQueueForRule', 'openQueueHold', 'openQueuePage', 'openRoutingCheck', 'openRoutingRule', 'openRuleFolderDialog',
  'openRuleHistory', 'openRuleOrganize', 'openRuleVisibility', 'openRunTraces', 'openWindowForm', 'openWizardDuplicate', 'openWizardEdit', 'openWizardFieldsStage', 'openWizardNew', 'openWizardWarning', 'optionMatchesNumber', 'optionMatchesText', 'parseImportJson', 'pauseMigration', 'pollIntegrationNow', 'pollNowBlocked', 'pollTick', 'pollingCheckpointText', 'pollingCoverageLabel', 'pollingCoverageTone', 'pollingRowTitle', 'pollingScanText', 'pollingSweepText',
  'prefillManualSync', 'previewFull', 'previewLink', 'previewValue', 'pushLink', 'pushedLinkState', 'queueAttemptLimit', 'queueColspan', 'queueDate', 'queueDeferralText', 'queueFilterQuery', 'queueHoldButtonLabel', 'queueHoldDot', 'queueHoldLabel', 'queueHoldText', 'queueHoldsOf', 'queueJobAction', 'queueNotBeforeNote', 'queueNotBeforeText', 'queueNotBeforeTitle', 'queueOverlayOpen', 'queuePage', 'queueRuleName', 'queueRuleNote', 'queueRuleOptions', 'queueTick', 'queueTierLabel', 'queueWaitReady', 'recheckCsvLink', 'refreshCurrentPage', 'refreshDependencies', 'refreshPage',
  'rejectInboxIntent', 'removeFieldCondition', 'removeFieldMappingRow', 'removeFilterNode', 'removeFreshResolveFieldRow', 'removeHolidayDate', 'removeIgnoredRecord', 'removeJiraTransitionFieldRow',
  'removeJiraTransitionPathRow', 'removeNotification',
  'removePriorityMappingRow', 'removeRuleTag', 'removeStatusMappingRow', 'removeUserMappingRow', 'removeValueMappingRow', 'requestCloseCsvLink', 'requestCloseWizard', 'requestWizardMetadata', 'resetBulkPreview', 'resetDiagnostics', 'resetIgnoredRecords',
  'resetLinkDetails', 'resetRoutingCheck', 'resetRuleTagEditor', 'resetTopologyZoom', 'resetWizardMetadata', 'resolveInboxIntent', 'restoreRevision', 'resumeMigration', 'resyncIntegration', 'resyncPair', 'retireLink', 'retryFailedJobs', 'retryFailedMigration', 'retryWizardRequest', 'revisionKindLabel', 'revisionMeta', 'routingCanOpen', 'routingFilterLines', 'routingIndent', 'routingName', 'routingOpenLabel', 'routingOutcomeClass', 'routingOutcomeLabel', 'routingRuleState', 'routingStageOf', 'routingStepIcon', 'routingStepWord', 'ruleChangeCounts', 'ruleFolderLabel', 'ruleHeld', 'ruleOrganizationOf', 'rulePolling', 'ruleStateOf', 'ruleSummaryOf', 'ruleSyncs', 'ruleWindows', 'runBulkPreview',
  'runCsvLink', 'runDiagnostics', 'runMeta', 'runMetadataCheck', 'runMigrationDryRun', 'runPaletteItem', 'runPreview', 'runRoutingCheck', 'runTraceLabel', 'saveBackupSettings', 'saveConnection', 'saveFieldSettings',
  'saveNotificationSettings', 'saveRetentionSettings', 'saveRuleFolder', 'saveRuleOrganization', 'saveTraceRetentionSettings', 'saveWindow', 'saveWizardIntegration', 'scheduleHint', 'scheduleLogSearch', 'scheduleSummary', 'searchMigrationItems', 'selectCsvLinkRule', 'selectDiagramNode', 'selectIgnoredRule', 'selectJiraIssueType',
  'selectJiraProject', 'selectTopology', 'setAdminAuditFilters', 'setAutoRefresh', 'setChartRange', 'setCommentHeaderMode', 'setConnectionUsedBy', 'setCreationDefault', 'setDiagnosticsProject', 'setDiagnosticsScope', 'setIgnoredSide', 'setInboxJobsView', 'setInboxResolveTarget', 'setLinksAttention', 'setLinksView', 'setLogFilters',
  'setLogView', 'setMaintenancePaused', 'setPreviewMode', 'setQueueStatus', 'setRulesView', 'setTimeZone', 'setTraceFilters', 'setUnlinkSuppress', 'showLogRecordInLinks', 'showMigrationItems', 'showMoreCsvLinkRows', 'showMoreTraceLines', 'showRoutingCheck', 'showRulesList', 'showWindowRefusal', 'shownMigrationItems', 'stageWarnings', 'startMigration', 'startReconcile',
  'statusLabel', 'stopBulkPreview', 'stopCsvLink', 'submitLinkForm', 'sweepIntervalOptions', 'syncUrl', 'templateSectionsSnapshot', 'testConnectionById',
  'testNotification', 'testWizardJql', 'timeZoneName', 'toggleBulkFilter', 'toggleBulkRow', 'toggleCsvLinkFilter', 'toggleDependencies', 'toggleDiagnostics', 'toggleFormDependencies', 'toggleIntegration', 'toggleLink', 'toggleOverviewRules', 'togglePair', 'toggleRevision', 'toggleRun', 'toggleTheme', 'toggleTrace', 'toggleTraceData', 'toggleWorkingDay', 'topologyBoxClass', 'topologyBoxStyle', 'topologyChipLabel', 'topologyDomId', 'topologyFrameClass', 'topologyIssueText', 'topologyKindLabel', 'topologyNodeLabel', 'topologyPairsText', 'topologyRuleCount', 'topologyTabIndex', 'topologyTextClass', 'traceDataText', 'traceDetailError', 'traceDetailLoading', 'traceDirectionText', 'traceDroppedNote', 'traceDurationText', 'traceFilteredLines', 'traceHiddenLines', 'traceKindLabel', 'traceLevelClass', 'traceLineHasData', 'traceLinesSummary', 'traceMetaText', 'traceOutcomeClass', 'traceOutcomeLabel', 'traceRecordText', 'traceRecordsNote', 'traceRepeatText', 'traceRepeatTitle', 'traceRetentionProblem', 'traceRetentionSourceText', 'traceRuleName', 'traceShowsFailedMarker', 'traceSizeText', 'traceTimeText', 'tracesUrl', 'trackLinkJob',
  'triggerFiltersPayload', 'triggerManualSync', 'unlinkLink', 'unmappedValueOptions', 'userSyncPayload', 'validateFieldConditions', 'validateTriggerFilters', 'valueMappingOptions', 'viewAllLogs', 'visibleTraceLines', 'windowBlockText', 'windowDurationText', 'windowEndLabel', 'windowEndText', 'windowFieldChanged', 'windowHeldRules', 'windowMinutesLeft', 'windowRequestBody', 'windowRulesText', 'windowStateLabel', 'windowStateTone', 'windowTimeText', 'windowTitle', 'windowWaitingText', 'withCurrentIdOption', 'wizardCheckBlocker', 'wizardDraftReady', 'wizardOrganization',
  'wizardPayload', 'wizardRequestBlocker', 'wizardRequestError', 'wizardRequestKey', 'wizardSnapshot', 'zoomTopology',
];
const GETTERS = [
  'activeSweepOptions', 'adminAuditEmptyText', 'adminAuditFiltersActive', 'adminAuditRangeInvalid', 'adminAuditSummary', 'appBuild', 'attentionGroups', 'bulkCanContinue', 'bulkChanges', 'bulkCoverageText', 'bulkEstimateLines', 'bulkHasPairs', 'bulkMissing', 'bulkProgress', 'bulkTileList', 'bulkVisibleRows', 'closedSweepOptions', 'csvLinkHidden', 'csvLinkReady', 'csvLinkRetry', 'csvLinkRule', 'csvLinkStatus', 'csvLinkTileList', 'csvLinkUnchecked', 'csvLinkVisibleRows', 'currentTabTitle', 'directionShare', 'enabledRules', 'fieldConditionBlocks', 'filteredIntegrations', 'freshConnections', 'freshCustomFieldOptions', 'groupedRuns', 'hasFinishedMigrationTasks', 'hasRequiredConnections', 'healthDotClass',
  'healthLabel', 'healthMetrics', 'healthState', 'ignoredFiltered', 'inboxCount', 'inboxGroupFiltersActive', 'inboxGroupJobsAtEnd', 'inboxGroupJobsRangeLabel', 'inboxGroupRows', 'inboxGroups', 'inboxGroupsAtEnd', 'inboxGroupsRangeLabel', 'inboxGroupsState', 'inboxGroupsSummary', 'inboxJobRows', 'inboxJobsChecked', 'inboxOpenGroup', 'jiraConnections', 'jiraCustomFieldOptions', 'linkFormRules', 'linksRangeLabel',
  'logFilters', 'logFiltersActive', 'logIntegrationMissing', 'logQuery', 'logShowsRuns', 'logsEmptyText', 'logsOlderLabel', 'logsRangeInvalid', 'logsSummary', 'maintenanceActive', 'maintenanceHeldRuleCount', 'maintenancePauseStatus', 'maintenancePaused',
  'maintenanceSince', 'maintenanceWindowsInEffect', 'manualSyncIntegrations', 'manualSyncRuleUnavailable', 'metadataCheckBlockedReason', 'metadataCheckResult', 'metadataCheckRunBlocked', 'metadataCheckRunning', 'metadataCheckStatusText', 'migrationInProgress', 'migrationItemsNotice', 'migrationReadsFreshdesk', 'migrationTask', 'migrationTaskDiagnostics', 'migrationTaskErrors', 'moreNavActive', 'notificationBusy', 'notificationEditingRecord', 'notificationRoutingHint', 'notificationRuleOptions', 'notificationSettingsDirty', 'notificationWebhookHint',
  'notificationWebhookPlaceholder', 'overviewRules', 'paletteGroups', 'paletteItems', 'pollingIntervalOptions', 'previewBidirectional', 'queueFiltersActive', 'queueRangeLabel', 'reconcileBlocked', 'routingConnections', 'routingHeadline', 'routingIsJira', 'routingNotes', 'ruleFiltersActive', 'ruleFolderTabs', 'ruleTagChoices', 'runSuccess', 'schedulePreview', 'schedulePreviewShown', 'scheduleTimeZoneError', 'selectedFreshIdField', 'selectedRuleFolder', 'syncHeld', 'syncLinksFigure', 'timeZoneToggleLabel', 'topologyCanZoomIn', 'topologyCanZoomOut', 'topologyCanvasStyle', 'topologyDependentRules', 'topologyLayout', 'topologyNodeSummary', 'topologyRows', 'topologyRuleDetails', 'topologySelectedNode', 'topologySelectedNodeTitle', 'topologySelectedRule', 'topologySelectionStatus', 'topologySizerStyle', 'topologySummary', 'topologyZoomLabel', 'traceFiltersActive', 'traceIntegrationMissing', 'traceStoreText', 'tracesEmptyText', 'tracesOlderLabel', 'tracesRangeInvalid', 'tracesSummary', 'visibleChartCards',
  'windowConnectionOptions', 'windowPreview', 'wizardChecks', 'wizardConnectionZoneless', 'wizardCreateMeta', 'wizardDiagram', 'wizardDiagramNotes', 'wizardDiagramTitle', 'wizardFreshClosedStatusOptions', 'wizardFreshCompanyOptions', 'wizardFreshDepartmentOptions', 'wizardFreshGroupOptions', 'wizardFreshName', 'wizardFreshPlatform',
  'wizardFreshPrimaryWorkspaceLabel', 'wizardFreshProductOptions',
  'wizardFreshTicketTypeOptions', 'wizardFreshTicketTypeUnavailable', 'wizardFreshWorkspaceOptions', 'wizardIssueTypeUnlisted', 'wizardJiraIssueTypeStatuses', 'wizardJqlMatchText', 'wizardJqlTest', 'wizardJqlTestBlocked', 'wizardMappingStage', 'wizardRetrying', 'wizardRuleTemplates', 'wizardSkippedChecks', 'wizardSlugError', 'wizardSummaryText', 'wizardSummaryTone', 'wizardVisibilityGroups', 'wizardVisibilitySource', 'wizardWarningGroups', 'wizardWarnings',
];
const ACCESSORS = ['activeSweepChoice'];

function dashboard() {
  const context = vm.createContext({
    localStorage: { getItem: () => null, setItem: () => {} },
    document: { documentElement: { classList: { contains: () => false } } },
    window: { addEventListener: () => {} },
    console,
    setInterval: () => {},
  });
  return { app: loadSyncApp(context), context };
}

function kinds(app: object) {
  const found: Record<'value' | 'method' | 'getter' | 'accessor', string[]> = { value: [], method: [], getter: [], accessor: [] };
  for (const [key, descriptor] of Object.entries(Object.getOwnPropertyDescriptors(app))) {
    const kind = descriptor.get && descriptor.set ? 'accessor'
      : descriptor.get ? 'getter'
        : typeof descriptor.value === 'function' ? 'method' : 'value';
    found[kind].push(key);
  }
  for (const list of Object.values(found)) list.sort();
  return found;
}

test('syncApp() has exactly the expected state, methods, getters and accessors', () => {
  const { app } = dashboard();
  const found = kinds(app);
  assert.deepEqual(found.value, VALUES);
  assert.deepEqual(found.method, METHODS);
  assert.deepEqual(found.getter, GETTERS);
  assert.deepEqual(found.accessor, ACCESSORS);
  assert.equal(Reflect.ownKeys(app).length, VALUES.length + METHODS.length + GETTERS.length + ACCESSORS.length, 'no symbol or hidden keys');
  for (const key of Object.keys(app)) assert.ok(Object.getOwnPropertyDescriptor(app, key)!.enumerable, `${key} is enumerable`);
});

test('getters recompute from the current state', () => {
  const { app } = dashboard();
  app.chartsLoading = false;
  app.chartDays = [];
  assert.equal(app.runSuccess.figure, '—');
  app.chartDays = [{ runs: 4, failedRuns: 1 }];
  assert.equal(app.runSuccess.figure, '75%');

  const run = (runId: string, jiraKey: string) => ({ runId, status: 'SUCCESS', integrationId: 'r', jiraKey, freshId: 0, message: runId, entries: [] });
  app.logRuns = [run('a', 'FS-1')];
  assert.equal(app.groupedRuns.length, 1);
  app.logRuns = [run('a', 'FS-1'), run('b', 'FS-2')];
  assert.equal(app.groupedRuns.length, 2);
  assert.equal(app.logFiltersActive, false);
  app.logSearch = 'fs-2';
  assert.equal(app.logFiltersActive, true);
  assert.equal(app.groupedRuns.length, 2, 'the server filters; grouping covers the loaded runs');
});

test('the activeSweepChoice setter writes the wizard form', () => {
  const { app } = dashboard();
  app.wizardForm = { resyncChecks: false, linkedSweep: { activeIntervalMinutes: 15 } };
  assert.equal(app.activeSweepChoice, 15);
  app.activeSweepChoice = 60;
  assert.equal(app.wizardForm.linkedSweep.activeIntervalMinutes, 60);
  assert.equal(app.wizardForm.resyncChecks, false);
  app.activeSweepChoice = 0;
  assert.equal(app.wizardForm.resyncChecks, true);
  assert.equal(app.activeSweepChoice, 0);
});

test('two syncApp() objects share no mutable state', () => {
  const { context, app: first } = dashboard();
  const second = vm.runInContext('syncApp()', context);
  const shared = VALUES.filter(key => first[key] !== null && typeof first[key] === 'object' && first[key] === second[key]);
  assert.deepEqual(shared, []);
});

test('compose() keeps getters and setters live and refuses a member defined twice', () => {
  const { compose } = loadWebModule('src/web/compose.ts');
  const counter = compose(
    { count: 1, get double() { return this.count * 2; } },
    { set half(value: number) { this.count = value * 2; }, increment() { this.count++; } },
  );
  counter.increment();
  assert.equal(counter.double, 4);
  counter.half = 3;
  assert.equal(counter.double, 12);
  assert.deepEqual(Object.keys(counter), ['count', 'double', 'half', 'increment']);
  assert.throws(() => compose({ a: 1 }, { get a() { return 2; } }), /Duplicate dashboard member: a/);
});
