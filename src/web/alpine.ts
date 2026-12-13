/** The elements the dashboard markup names with x-ref. */
export interface DashboardRefs {
  wizardDialog: HTMLDialogElement;
  fieldSettingsDialog: HTMLDialogElement;
  importDialog: HTMLDialogElement;
  connectionDialog: HTMLDialogElement;
  migrationDetailsDialog: HTMLDialogElement;
  previewDialog: HTMLDialogElement;
  ruleHistoryDialog: HTMLDialogElement;
  paletteDialog: HTMLDialogElement;
  confirmDialog: HTMLDialogElement;
  notificationName: HTMLInputElement;
  manualSyncDialog: HTMLDialogElement;
  manualSyncButton: HTMLButtonElement;
}

/** The Alpine magics the dashboard code uses on its x-data object `T`. */
export interface AlpineMagics<T> {
  $watch<K extends keyof T & string>(property: K, callback: (value: T[K], previous: T[K]) => void): void;
  $nextTick(callback?: () => void): Promise<void>;
  $refs: Partial<DashboardRefs>;
}
