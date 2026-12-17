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
  openLink: (target) =>
    ipcRenderer.invoke(
      IPC.openLink,
      target.kind === 'pairing' ? { kind: 'pairing' } : { kind: target.kind, observationId: String(target.observationId) },
    ),
  previewLookup: () => ipcRenderer.invoke(IPC.previewLookup),
  previewItemLookup: (id) => ipcRenderer.invoke(IPC.previewItemLookup, String(id)),
  checkItemOnce: (id) => ipcRenderer.invoke(IPC.checkItemOnce, String(id), true),
  markDisclosureSeen: () => ipcRenderer.invoke(IPC.markDisclosureSeen),
  companyConnect: () => ipcRenderer.invoke(IPC.companyConnect),
  companyCancelPairing: () => ipcRenderer.invoke(IPC.companyCancelPairing),
  companyDisconnect: () => ipcRenderer.invoke(IPC.companyDisconnect),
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
