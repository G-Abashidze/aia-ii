import type { AiaBridge } from '@shared/ipc';

declare global {
  interface Window {
    /** Exposed by the preload script. May be missing if the preload failed. */
    aia?: AiaBridge;
  }
}

export {};
