/** The elements the dashboard markup names with x-ref. */
export interface DashboardRefs {
  wizardDialog: HTMLDialogElement;
  fieldSettingsDialog: HTMLDialogElement;
  importDialog: HTMLDialogElement;
  connectionDialog: HTMLDialogElement;
  migrationDetailsDialog: HTMLDialogElement;
  previewDialog: HTMLDialogElement;
  routingDialog: HTMLDialogElement;
  ruleHistoryDialog: HTMLDialogElement;
  metadataCheckDialog: HTMLDialogElement;
  csvLinkDialog: HTMLDialogElement;
  diagnosticDialog: HTMLDialogElement;
  diagnosticPreview: HTMLTextAreaElement;
  paletteDialog: HTMLDialogElement;
  confirmDialog: HTMLDialogElement;
  notificationName: HTMLInputElement;
  manualSyncDialog: HTMLDialogElement;
  manualSyncButton: HTMLButtonElement;
  ruleFolderDialog: HTMLDialogElement;
  ruleOrganizeDialog: HTMLDialogElement;
  topologyEdges: SVGSVGElement;
  mappingDiagramEdges: SVGSVGElement;
  mappingDiagramDetails: HTMLElement;
  rulesViewList: HTMLButtonElement;
  topologyDetails: HTMLElement;
  toastRegion: HTMLElement;
}

/** The Alpine magics the dashboard code uses on its x-data object `T`. */
export interface AlpineMagics<T> {
  $watch<K extends keyof T & string>(property: K, callback: (value: T[K], previous: T[K]) => void): void;
  $nextTick(callback?: () => void): Promise<void>;
  $refs: Partial<DashboardRefs>;
}

/** The part of the global `Alpine` object (the vendored CSP build) the dashboard entry uses. */
export interface AlpineGlobal {
  /** Registers an `x-data` component; the markup names it (`x-data="searchSelect"`) or calls it (`lineChart(chart)`). */
  data(name: string, provider: (...args: never[]) => object): void;
}
