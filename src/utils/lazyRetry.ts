import React from 'react';

const RELOAD_COOLDOWN_KEY = 'mca_chunk_reload_at';
const RELOAD_COOLDOWN_MS = 15_000;

export function isDynamicImportError(error: unknown): boolean {
  const msg = String((error as any)?.message || error || '').toLowerCase();
  const name = String((error as any)?.name || '').toLowerCase();
  return (
    name === 'chunkloaderror' ||
    msg.includes('failed to fetch dynamically imported module') ||
    msg.includes('error loading dynamically imported module') ||
    msg.includes('importing a module script failed') ||
    msg.includes('loading chunk') ||
    msg.includes('loading css chunk') ||
    msg.includes('outdated optimize dep')
  );
}

export function triggerSafeChunkReload(): boolean {
  if (typeof window === 'undefined') return false;
  try {
    const now = Date.now();
    const lastReloadRaw = window.sessionStorage?.getItem(RELOAD_COOLDOWN_KEY);
    const lastReloadAt = lastReloadRaw ? Number(lastReloadRaw) : 0;
    if (!Number.isFinite(lastReloadAt) || now - lastReloadAt > RELOAD_COOLDOWN_MS) {
      window.sessionStorage?.setItem(RELOAD_COOLDOWN_KEY, String(now));
      window.location.reload();
      return true;
    }
  } catch {
    // Ignore storage access errors in restricted iframes
  }
  return false;
}

export async function retryDynamicImport<T>(
  loader: () => Promise<T>,
  options?: { retries?: number; delayMs?: number }
): Promise<T> {
  const retries = options?.retries ?? 2;
  const delayMs = options?.delayMs ?? 250;

  let lastError: unknown;
  for (let attempt = 0; attempt <= retries; attempt += 1) {
    try {
      return await loader();
    } catch (err) {
      lastError = err;
      if (!isDynamicImportError(err)) {
        throw err;
      }
      if (attempt < retries) {
        await new Promise((resolve) => setTimeout(resolve, delayMs * (attempt + 1)));
      }
    }
  }

  if (isDynamicImportError(lastError) && triggerSafeChunkReload()) {
    // Keep Promise pending briefly while the browser navigates on reload
    return await new Promise<T>(() => {});
  }

  throw lastError;
}

export function lazyNamed<
  T extends Record<string, any>,
  K extends keyof T
>(loader: () => Promise<T>, exportName: K) {
  return React.lazy(() =>
    retryDynamicImport(loader).then((m) => {
      const resolved = m?.[exportName];
      if (!resolved) {
        throw new Error(`Module export "${String(exportName)}" was not found.`);
      }
      return { default: resolved };
    })
  );
}

export function lazyDefault<T extends { default: React.ComponentType<any> }>(
  loader: () => Promise<T>
) {
  return React.lazy(() => retryDynamicImport(loader));
}
