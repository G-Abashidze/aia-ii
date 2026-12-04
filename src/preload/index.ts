import { contextBridge, ipcRenderer, type IpcRendererEvent } from 'electron';
import { IPC_EVENT_CHANNELS, IPC_INVOKE_CHANNELS, type AiaBridge, type IpcResult } from '@shared/ipc';

const invokeChannels = new Set<string>(IPC_INVOKE_CHANNELS);
const eventChannels = new Set<string>(IPC_EVENT_CHANNELS);

const bridge = {
  invoke(channel: string, ...args: unknown[]): Promise<IpcResult<unknown>> {
    if (!invokeChannels.has(channel)) {
      return Promise.resolve({ ok: false, error: { code: 'invalid_input', message: `Unknown channel: ${channel}` } });
    }
    return ipcRenderer.invoke(channel, ...args) as Promise<IpcResult<unknown>>;
  },
  on(channel: string, listener: (payload: unknown) => void): () => void {
    if (!eventChannels.has(channel) || typeof listener !== 'function') return () => undefined;
    const wrapped = (_event: IpcRendererEvent, payload: unknown): void => listener(payload);
    ipcRenderer.on(channel, wrapped);
    return () => {
      ipcRenderer.removeListener(channel, wrapped);
    };
  },
};

contextBridge.exposeInMainWorld('aia', bridge as unknown as AiaBridge);
