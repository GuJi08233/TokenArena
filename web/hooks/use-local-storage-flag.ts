"use client";

import { useCallback, useSyncExternalStore } from "react";

const listeners = new Set<() => void>();
const memory = new Map<string, boolean>();
const failedWriteKeys = new Set<string>();

function subscribe(listener: () => void) {
  const handleStorage = (event: StorageEvent) => {
    if (event.key === null) {
      memory.clear();
      failedWriteKeys.clear();
    } else {
      memory.delete(event.key);
      failedWriteKeys.delete(event.key);
    }
    listener();
  };

  listeners.add(listener);
  window.addEventListener("storage", handleStorage);

  return () => {
    listeners.delete(listener);
    window.removeEventListener("storage", handleStorage);
  };
}

function read(key: string) {
  if (failedWriteKeys.has(key) && memory.has(key)) {
    return memory.get(key) ?? false;
  }

  try {
    const stored = window.localStorage.getItem(key);

    if (stored !== null) {
      return stored === "1";
    }
  } catch {
    // Storage can be blocked (private mode, disabled cookies); fall through.
  }

  return memory.get(key) ?? false;
}

/**
 * A boolean the browser remembers under `key` in `localStorage`.
 *
 * Read through `useSyncExternalStore`, so the server and the hydrating client
 * both see `false` and the stored value arrives in the next render without a
 * state update inside an effect. When storage is unavailable the flag lives in
 * memory for the rest of the page's life.
 */
export function useLocalStorageFlag(key: string) {
  const value = useSyncExternalStore(
    subscribe,
    () => read(key),
    () => false,
  );
  const setValue = useCallback(
    (next: boolean) => {
      memory.set(key, next);

      try {
        window.localStorage.setItem(key, next ? "1" : "0");
        failedWriteKeys.delete(key);
      } catch {
        // Prefer the in-memory value when storage rejects the write (e.g. QuotaExceededError).
        failedWriteKeys.add(key);
      }

      for (const listener of listeners) {
        listener();
      }
    },
    [key],
  );

  return [value, setValue] as const;
}
