import { STORAGE_KEY_PROFILES } from '../data/bankDefaults';
import { DAY_CLOSE_HISTORY_EVENT, hasPendingDayClose, mergeDayCloseHistories, readDayCloseHistory, STORAGE_KEY_DAY_CLOSE } from './dayClose';
import {
  STORAGE_KEY_BANK_TRANSFER,
  STORAGE_KEY_BILL_PAYMENT,
  STORAGE_KEY_MONTHLY_VOUCHER,
  STORAGE_KEY_TAX_CHALLAN,
  STORAGE_KEY_VAT_CHALLAN,
} from '../data/sheetsDefaults';

export const API_URL =
  import.meta.env.VITE_SYNC_API_URL || 'https://bill-voucher-bkf.vercel.app';
export const SYNC_CODE_KEY = 'billVoucherSyncCode';
const SYNC_META_KEY = 'billVoucherAutoSyncMeta';
export const AUTO_SYNC_EVENT = 'billvoucher:autosync-status';

export type Payload = Record<string, unknown>;
export type SyncStatus = 'offline' | 'idle' | 'syncing' | 'saved' | 'error';
export type ReconcileResult = 'unchanged' | 'pushed' | 'pulled' | 'error';

const STORAGE_KEYS = [
  STORAGE_KEY_PROFILES,
  STORAGE_KEY_BILL_PAYMENT,
  STORAGE_KEY_BANK_TRANSFER,
  STORAGE_KEY_MONTHLY_VOUCHER,
  STORAGE_KEY_VAT_CHALLAN,
  STORAGE_KEY_TAX_CHALLAN,
  STORAGE_KEY_DAY_CLOSE,
] as const;

interface SyncMeta {
  code: string;
  signature: string;
  at: number;
}

interface RemoteState {
  payload: Payload;
  updatedAt?: string;
  signature: string;
}

let pushTimer: number | undefined;
let pendingPush = false;
let pushGeneration = 0;
// Serialize uploads so an older, slower request cannot overwrite a newer save.
let pushQueue: Promise<void> = Promise.resolve();

function stableStringify(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) {
    return `[${value.map(stableStringify).join(',')}]`;
  }
  const entries = Object.entries(value as Record<string, unknown>).sort(([a], [b]) =>
    a.localeCompare(b)
  );
  return `{${entries
    .map(([key, item]) => `${JSON.stringify(key)}:${stableStringify(item)}`)
    .join(',')}}`;
}

export function emitStatus(status: SyncStatus) {
  if (typeof window === 'undefined') return;
  window.dispatchEvent(new CustomEvent(AUTO_SYNC_EVENT, { detail: { status } }));
}

export function getSyncCode(): string | null {
  try {
    const raw = localStorage.getItem(SYNC_CODE_KEY)?.trim() || '';
    return /^[A-Za-z0-9_-]{4,64}$/.test(raw) ? raw : null;
  } catch {
    return null;
  }
}

export function setSyncCode(value: string) {
  const code = value.trim();
  try {
    if (/^[A-Za-z0-9_-]{4,64}$/.test(code)) {
      localStorage.setItem(SYNC_CODE_KEY, code);
    } else {
      localStorage.removeItem(SYNC_CODE_KEY);
    }
  } catch {
    // Ignore storage errors.
  }
}

export function collectLocalData(): Payload {
  const payload: Payload = {};
  for (const key of STORAGE_KEYS) {
    const raw = localStorage.getItem(key);
    if (raw !== null) {
      try {
        payload[key] = JSON.parse(raw);
      } catch {
        // Skip malformed entries rather than blocking all syncing.
      }
    }
  }
  return payload;
}

export function applyRemoteData(payload: Payload): boolean {
  if (hasPendingDayClose()) throw new Error('day close recovery pending');
  readDayCloseHistory(); // Never overwrite a damaged local history silently.
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return false;
  const keys = (STORAGE_KEYS as readonly string[]).filter((key) =>
    Object.prototype.hasOwnProperty.call(payload, key)
  );
  if (keys.length === 0) return false;
  const values = { ...payload };
  if (keys.includes(STORAGE_KEY_DAY_CLOSE)) {
    const raw = localStorage.getItem(STORAGE_KEY_DAY_CLOSE);
    values[STORAGE_KEY_DAY_CLOSE] = mergeDayCloseHistories(raw ? JSON.parse(raw) : [], values[STORAGE_KEY_DAY_CLOSE]);
  }
  // Write history first; if storage fails, do not silently report success.
  const ordered = [...keys].sort((a, b) => Number(b === STORAGE_KEY_DAY_CLOSE) - Number(a === STORAGE_KEY_DAY_CLOSE));
  const previous = new Map(ordered.map((key) => [key, localStorage.getItem(key)]));
  try {
    for (const key of ordered) localStorage.setItem(key, JSON.stringify(values[key]));
  } catch (error) {
    for (const key of ordered) {
      try {
        const value = previous.get(key);
        if (value == null) localStorage.removeItem(key);
        else localStorage.setItem(key, value);
      } catch { /* Keep any successfully saved history rather than losing it. */ }
    }
    throw error;
  }
  return true;
}

function mergeRemoteHistory(remote: Payload): void {
  if (!Object.prototype.hasOwnProperty.call(remote, STORAGE_KEY_DAY_CLOSE)) return;
  const raw = localStorage.getItem(STORAGE_KEY_DAY_CLOSE);
  const merged = mergeDayCloseHistories(raw ? JSON.parse(raw) : [], remote[STORAGE_KEY_DAY_CLOSE]);
  if (JSON.stringify(merged) !== raw) {
    localStorage.setItem(STORAGE_KEY_DAY_CLOSE, JSON.stringify(merged));
    if (typeof window !== 'undefined') window.dispatchEvent(new Event(DAY_CLOSE_HISTORY_EVENT));
  }
}

function getSyncMeta(code: string): SyncMeta | null {
  try {
    const raw = localStorage.getItem(SYNC_META_KEY);
    if (!raw) return null;
    const meta = JSON.parse(raw) as SyncMeta;
    return meta?.code === code && typeof meta.signature === 'string' ? meta : null;
  } catch {
    return null;
  }
}

export function getLastSyncedAt(code: string | null): number | null {
  if (!code) return null;
  return getSyncMeta(code)?.at ?? null;
}

function markSynced(code: string, signature: string) {
  const meta: SyncMeta = { code, signature, at: Date.now() };
  try {
    localStorage.setItem(SYNC_META_KEY, JSON.stringify(meta));
  } catch {
    // Ignore storage errors.
  }
}

export function pushToCloud(code: string): Promise<string> {
  const operation = pushQueue.then(async () => {
    if (hasPendingDayClose()) throw new Error('day close recovery pending');
    readDayCloseHistory();
    // Pull existing history before uploading, including on manual pushes.
    const remote = await fetchFromCloud(code);
    if (remote) mergeRemoteHistory(remote.payload);
    if (hasPendingDayClose()) throw new Error('day close recovery pending');
    readDayCloseHistory();
    // Read at execution time, not when the upload was queued.
    const payload = collectLocalData();
    const signature = stableStringify(payload);
    emitStatus('syncing');
    const res = await fetch(`${API_URL}/api/state`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ code, payload }),
    });
    if (!res.ok) {
      const data = await res.json().catch(() => ({}));
      throw new Error(data.error || 'push failed');
    }
    markSynced(code, signature);
    emitStatus('saved');
    return signature;
  });
  pushQueue = operation.then(() => undefined, () => undefined);
  return operation;
}

export async function fetchFromCloud(code: string): Promise<RemoteState | null> {
  const res = await fetch(`${API_URL}/api/state?code=${encodeURIComponent(code)}`, { cache: 'no-store' });
  if (res.status === 404) return null;
  if (!res.ok) throw new Error('fetch failed');
  const data = (await res.json()) as { payload?: Payload; updatedAt?: string };
  if (!data.payload || typeof data.payload !== 'object' || Array.isArray(data.payload)) {
    throw new Error('invalid payload');
  }
  return {
    payload: data.payload,
    updatedAt: data.updatedAt,
    signature: stableStringify(data.payload),
  };
}

export async function pullAndApply(code: string): Promise<RemoteState | null> {
  const before = stableStringify(collectLocalData());
  const remote = await fetchFromCloud(code);
  if (!remote) return null;
  if (stableStringify(collectLocalData()) !== before) throw new Error('local data changed during pull');
  if (!applyRemoteData(remote.payload)) throw new Error('invalid payload');
  const merged = stableStringify(collectLocalData());
  if (merged !== remote.signature) await pushToCloud(code);
  else markSynced(code, remote.signature);
  emitStatus('saved');
  return remote;
}

export function cancelScheduledPush() {
  if (pushTimer !== undefined) window.clearTimeout(pushTimer);
  pushTimer = undefined;
  pendingPush = false;
  pushGeneration += 1;
}

/** Called after any local save; pushes once after edits settle. */
export function scheduleAutoPush(delay = 1200) {
  if (hasPendingDayClose()) {
    emitStatus('error');
    return;
  }
  const code = getSyncCode();
  if (!code) return;
  cancelScheduledPush();
  pendingPush = true;
  const generation = pushGeneration;
  emitStatus('syncing');
  pushTimer = window.setTimeout(() => {
    pushTimer = undefined;
    void pushToCloud(code)
      .catch(() => emitStatus('error'))
      .finally(() => {
        if (pushGeneration === generation) pendingPush = false;
      });
  }, delay);
}

/**
 * Reconciles local and cloud state. A save that is still waiting to be pushed
 * always wins; otherwise a remote change is applied and the caller reloads.
 */
export async function reconcileAutoSync(code: string): Promise<ReconcileResult> {
  try {
    if (hasPendingDayClose()) throw new Error('day close recovery pending');
    readDayCloseHistory();
  } catch {
    emitStatus('error');
    return 'error';
  }
  if (pendingPush) {
    cancelScheduledPush();
    await pushToCloud(code);
    return 'pushed';
  }

  const localSignature = stableStringify(collectLocalData());
  const meta = getSyncMeta(code);

  let remote: RemoteState | null;
  try {
    remote = await fetchFromCloud(code);
  } catch {
    emitStatus('error');
    return 'error';
  }

  // The user may have saved or closed a day while the network request was in
  // flight. Never replace those newer local changes with the older response.
  if (pendingPush || stableStringify(collectLocalData()) !== localSignature) {
    cancelScheduledPush();
    await pushToCloud(code);
    return 'pushed';
  }

  if (!remote) {
    if (localSignature === '{}') {
      emitStatus('saved');
      return 'unchanged';
    }
    await pushToCloud(code);
    return 'pushed';
  }

  if (remote.signature === localSignature) {
    markSynced(code, localSignature);
    emitStatus('saved');
    return 'unchanged';
  }

  // Local edits made after the last successful sync are newer than the cloud copy.
  if (meta && meta.signature && localSignature !== meta.signature) {
    await pushToCloud(code);
    return 'pushed';
  }

  try {
    if (!applyRemoteData(remote.payload)) throw new Error('invalid payload');
    if (stableStringify(collectLocalData()) !== remote.signature) await pushToCloud(code);
    else markSynced(code, remote.signature);
    emitStatus('saved');
    return 'pulled';
  } catch {
    emitStatus('error');
    return 'error';
  }
}
