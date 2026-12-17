import type { CyberTaigaBridge } from '../shared/contracts/ipc';

declare global {
  interface Window {
    cybertaiga: CyberTaigaBridge;
  }
}
export {};
