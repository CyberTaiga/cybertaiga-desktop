/** IPC channel names. Dependency-free so the sandboxed preload stays minimal. */
export const IPC = {
  getState: 'ct:get-state',
  startScan: 'ct:start-scan',
  cancelScan: 'ct:cancel-scan',
  refreshPending: 'ct:refresh-pending',
  openLink: 'ct:open-link',
  previewLookup: 'ct:preview-lookup',
  previewItemLookup: 'ct:preview-item-lookup',
  checkItemOnce: 'ct:check-item-once',
  markDisclosureSeen: 'ct:mark-disclosure-seen',
  createOrganization: 'ct:org-create',
  inviteToOrganization: 'ct:org-invite',
  endOrganizationSetup: 'ct:org-end-setup',
  joinOrganization: 'ct:org-join',
  leaveOrganization: 'ct:org-leave',
  shareSummary: 'ct:share-summary',
  clearData: 'ct:clear-data',
  resetStore: 'ct:reset-store',
  /** main → renderer push channel */
  stateChanged: 'ct:state-changed',
} as const;
