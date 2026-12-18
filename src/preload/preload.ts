import { contextBridge, ipcRenderer, type IpcRendererEvent } from 'electron';
import { IPC } from '../shared/contracts/channels';
import type { CyberTaigaBridge, UiState } from '../shared/contracts/ipc';

/**
 * Narrow typed bridge. The renderer gets these functions only: no ipcRenderer, no
 * generic invoke/send, no Node. Main re-validates the sender and every argument.
 */
const bridge: CyberTaigaBridge = {
  getState: () => ipcRenderer.invoke(IPC.getState),
  startScan: () => ipcRenderer.invoke(IPC.startScan),
  cancelScan: () => ipcRenderer.invoke(IPC.cancelScan),
  refreshPending: () => ipcRenderer.invoke(IPC.refreshPending),
  openLink: (target) => ipcRenderer.invoke(IPC.openLink, { kind: target.kind, observationId: String(target.observationId) }),
  previewLookup: () => ipcRenderer.invoke(IPC.previewLookup),
  previewItemLookup: (id) => ipcRenderer.invoke(IPC.previewItemLookup, String(id)),
  checkItemOnce: (id) => ipcRenderer.invoke(IPC.checkItemOnce, String(id), true),
  markDisclosureSeen: () => ipcRenderer.invoke(IPC.markDisclosureSeen),
  createOrganization: (input) =>
    ipcRenderer.invoke(IPC.createOrganization, {
      name: String(input.name),
      ownerEmail: String(input.ownerEmail),
      inviteEmails: Array.from(input.inviteEmails, String),
    }),
  inviteToOrganization: (emails) => ipcRenderer.invoke(IPC.inviteToOrganization, Array.from(emails, String)),
  ownerSignOut: () => ipcRenderer.invoke(IPC.ownerSignOut),
  confirmOwner: (code) => ipcRenderer.invoke(IPC.confirmOwner, String(code)),
  resendConfirmation: () => ipcRenderer.invoke(IPC.resendConfirmation),
  startSignIn: (email) => ipcRenderer.invoke(IPC.startSignIn, String(email)),
  verifySignIn: (code) => ipcRenderer.invoke(IPC.verifySignIn, String(code)),
  refreshDashboard: () => ipcRenderer.invoke(IPC.refreshDashboard),
  resendInvite: (id) => ipcRenderer.invoke(IPC.resendInvite, String(id)),
  removeMember: (id) => ipcRenderer.invoke(IPC.removeMember, String(id), true),
  deleteOrganization: () => ipcRenderer.invoke(IPC.deleteOrganization, true),
  joinOrganization: (code) => ipcRenderer.invoke(IPC.joinOrganization, String(code)),
  leaveOrganization: () => ipcRenderer.invoke(IPC.leaveOrganization),
  shareSummary: () => ipcRenderer.invoke(IPC.shareSummary, true),
  clearData: () => ipcRenderer.invoke(IPC.clearData, true),
  resetStore: () => ipcRenderer.invoke(IPC.resetStore, true),
  onState: (listener) => {
    const wrapped = (_e: IpcRendererEvent, state: UiState) => listener(state);
    ipcRenderer.on(IPC.stateChanged, wrapped);
    return () => {
      ipcRenderer.removeListener(IPC.stateChanged, wrapped);
    };
  },
};

contextBridge.exposeInMainWorld('cybertaiga', bridge);
