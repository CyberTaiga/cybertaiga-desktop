import type { IpcMainInvokeEvent, WebContents } from 'electron';
import { ipcArgSchemas, type InvokeChannel } from '../../shared/contracts/ipc';

/**
 * Validates every IPC invocation: it must come from the main frame of our window,
 * whose URL is our packaged renderer, and its arguments must match the channel's schema.
 */
export interface SenderPolicy {
  webContents: () => WebContents | null;
  rendererUrlPrefix: string;
}

export class IpcRejected extends Error {}

export function validateInvocation(
  channel: InvokeChannel,
  event: Pick<IpcMainInvokeEvent, 'sender' | 'senderFrame'>,
  args: unknown[],
  policy: SenderPolicy,
): unknown[] {
  const expected = policy.webContents();
  if (!expected || event.sender !== expected) throw new IpcRejected('sender');
  const frame = event.senderFrame;
  if (!frame || frame !== expected.mainFrame) throw new IpcRejected('frame');
  if (!frame.url.startsWith(policy.rendererUrlPrefix)) throw new IpcRejected('origin');
  const parsed = ipcArgSchemas[channel].safeParse(args);
  if (!parsed.success) throw new IpcRejected('arguments');
  return parsed.data as unknown[];
}
