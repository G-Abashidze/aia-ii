/**
 * Typed client over `window.aia`. `call` unwraps IpcResult and throws
 * AiaClientError (carrying the serializable ErrorInfo) on failure.
 */
import type { AiaBridge, IpcEventChannel, IpcEventMap, IpcInvokeChannel, IpcInvokeMap } from '@shared/ipc';
import type { ErrorInfo } from '@shared/types';

export class AiaClientError extends Error {
  readonly info: ErrorInfo;
  constructor(info: ErrorInfo) {
    super(info.message);
    this.name = 'AiaClientError';
    this.info = info;
  }
}

export function hasBridge(): boolean {
  const b = window.aia;
  return typeof b === 'object' && b !== null && typeof b.invoke === 'function' && typeof b.on === 'function';
}

function bridge(): AiaBridge {
  if (!hasBridge()) throw new AiaClientError({ code: 'unknown', message: 'window.aia bridge is not available' });
  return window.aia as AiaBridge;
}

export async function call<K extends IpcInvokeChannel>(
  channel: K,
  ...args: IpcInvokeMap[K]['args']
): Promise<IpcInvokeMap[K]['result']> {
  let res;
  try {
    res = await bridge().invoke(channel, ...args);
  } catch (err) {
    if (err instanceof AiaClientError) throw err;
    throw new AiaClientError({ code: 'unknown', message: err instanceof Error ? err.message : String(err) });
  }
  if (!res.ok) throw new AiaClientError(res.error);
  return res.value;
}

export function subscribe<K extends IpcEventChannel>(channel: K, listener: (payload: IpcEventMap[K]) => void): () => void {
  return bridge().on(channel, listener);
}

/** Converts anything thrown into ErrorInfo. */
export function toErrorInfo(err: unknown): ErrorInfo {
  if (err instanceof AiaClientError) return err.info;
  if (err instanceof Error) return { code: 'unknown', message: err.message };
  return { code: 'unknown', message: String(err) };
}

/** Opens http(s)/mailto links in the system browser. */
export function openExternal(url: string): void {
  if (!/^(https?:|mailto:)/i.test(url)) return;
  call('app:openExternal', url).catch(() => undefined);
}
