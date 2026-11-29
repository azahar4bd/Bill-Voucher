import { STORAGE_KEY_PROFILES } from '../data/bankDefaults';
import {
  STORAGE_KEY_BANK_TRANSFER,
  STORAGE_KEY_BILL_PAYMENT,
  STORAGE_KEY_MONTHLY_VOUCHER,
  STORAGE_KEY_TAX_CHALLAN,
  STORAGE_KEY_VAT_CHALLAN,
  type BankTransferSheetData,
  type BillPaymentSheetData,
  type ChallanSheetData,
  type MonthlyVoucherSheetData,
} from '../data/sheetsDefaults';

export const STORAGE_KEY_DAY_CLOSE = 'billVoucherDayCloseHistory_v1';
export const DAY_CLOSE_HISTORY_EVENT = 'billvoucher:day-close-history-changed';
const PENDING_KEY = 'billVoucherDayClosePending_v1';
// Leave room under the sync API's 1,000,000-character payload limit.
const MAX_SYNC_PAYLOAD = 950_000;

export function hasPendingDayClose(storage: Storage = localStorage): boolean {
  return storage.getItem(PENDING_KEY) !== null;
}

export interface DaySnapshot {
  billPayment: BillPaymentSheetData;
  bankTransfer: BankTransferSheetData;
  monthlyVoucher: MonthlyVoucherSheetData;
  vatChallan: ChallanSheetData;
  taxChallan: ChallanSheetData;
}

export interface DayCloseRecord {
  id: string;
  date: string; // User-selected accounting date, YYYY-MM-DD.
  closedAt: string;
  kind: 'day-close' | 'restore-backup';
  snapshot: DaySnapshot;
}

const fields = [
  ['billPayment', STORAGE_KEY_BILL_PAYMENT],
  ['bankTransfer', STORAGE_KEY_BANK_TRANSFER],
  ['monthlyVoucher', STORAGE_KEY_MONTHLY_VOUCHER],
  ['vatChallan', STORAGE_KEY_VAT_CHALLAN],
  ['taxChallan', STORAGE_KEY_TAX_CHALLAN],
] as const;

export function localDateString(date = new Date()): string {
  const part = (value: number) => String(value).padStart(2, '0');
  return `${date.getFullYear()}-${part(date.getMonth() + 1)}-${part(date.getDate())}`;
}

function validateHistory(value: unknown): DayCloseRecord[] {
  if (!Array.isArray(value) || value.some((entry) =>
    !entry || typeof entry !== 'object' || typeof entry.id !== 'string' ||
    typeof entry.date !== 'string' || typeof entry.closedAt !== 'string' ||
    Number.isNaN(Date.parse(entry.closedAt)) ||
    (entry.kind !== 'day-close' && entry.kind !== 'restore-backup') ||
    !entry.snapshot || typeof entry.snapshot !== 'object' ||
    !Array.isArray(entry.snapshot.billPayment?.rows) ||
    !Array.isArray(entry.snapshot.billPayment?.ttItems) ||
    !Array.isArray(entry.snapshot.bankTransfer?.blocks) ||
    !Array.isArray(entry.snapshot.monthlyVoucher?.rows) ||
    !Array.isArray(entry.snapshot.vatChallan?.codeDigits) ||
    !Array.isArray(entry.snapshot.taxChallan?.codeDigits)
  )) {
    throw new Error('দিন ক্লোজের ইতিহাস পড়া যাচ্ছে না। JSON ব্যাকআপ ছাড়া নতুন ক্লোজ করবেন না।');
  }
  return value as DayCloseRecord[];
}

export function readDayCloseHistory(storage: Storage = localStorage): DayCloseRecord[] {
  const raw = storage.getItem(STORAGE_KEY_DAY_CLOSE);
  return raw === null ? [] : validateHistory(JSON.parse(raw));
}

/** Union immutable records rather than letting another device erase history. */
export function mergeDayCloseHistories(local: unknown, remote: unknown): DayCloseRecord[] {
  const left = validateHistory(local);
  const right = validateHistory(remote);
  const seen = new Set(left.map((entry) => entry.id));
  return [...left, ...right.filter((entry) => !seen.has(entry.id))]
    .sort((a, b) => b.closedAt.localeCompare(a.closedAt) || a.id.localeCompare(b.id));
}

export function makeRecord(snapshot: DaySnapshot, date: string, kind: DayCloseRecord['kind']): DayCloseRecord {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) throw new Error('হিসাবের সঠিক তারিখ দিন।');
  const id = typeof crypto !== 'undefined' && crypto.randomUUID
    ? crypto.randomUUID()
    : `${Date.now()}-${Math.random().toString(36).slice(2)}`;
  return { id, date, closedAt: new Date().toISOString(), kind, snapshot: JSON.parse(JSON.stringify(snapshot)) as DaySnapshot };
}

/** Clear transactions but keep titles, saved rates, challan codes, branch and district. */
export function emptyNextDay(current: DaySnapshot): DaySnapshot {
  return {
    billPayment: { ...current.billPayment, rows: [], ttItems: [], salary: '', others: '' },
    bankTransfer: { ...current.bankTransfer, blocks: [] },
    monthlyVoucher: { ...current.monthlyVoucher, rows: [] },
    vatChallan: { ...current.vatChallan, date: '', challanNo: '' },
    taxChallan: { ...current.taxChallan, date: '', challanNo: '' },
  };
}

export function hasDayActivity(data: DaySnapshot): boolean {
  return Boolean(
    data.billPayment.rows.length || data.billPayment.ttItems.length ||
    data.billPayment.salary.trim() || data.billPayment.others.trim() ||
    data.bankTransfer.blocks.length || data.monthlyVoucher.rows.length ||
    data.vatChallan.challanNo.trim() || data.vatChallan.date.trim() ||
    data.taxChallan.challanNo.trim() || data.taxChallan.date.trim()
  );
}

/**
 * Store a durable snapshot first, then replace the five working sheets. A tiny
 * journal points to that snapshot until the replacement finishes. If the tab
 * or browser stops mid-write, recoverPendingDayClose restores all five sheets.
 */
export function saveDayChange(
  backup: DayCloseRecord,
  next: DaySnapshot,
  storage: Storage = localStorage,
): DayCloseRecord[] {
  if (storage.getItem(PENDING_KEY)) throw new Error('অসম্পূর্ণ আগের কাজ আছে। পেইজ রিফ্রেশ করে আবার চেষ্টা করুন।');
  const history = readDayCloseHistory(storage);
  const updated = [backup, ...history];
  const payload: Record<string, unknown> = { [STORAGE_KEY_DAY_CLOSE]: updated };
  const profiles = storage.getItem(STORAGE_KEY_PROFILES);
  if (profiles !== null) payload[STORAGE_KEY_PROFILES] = JSON.parse(profiles);
  for (const [field, key] of fields) payload[key] = next[field];
  if (JSON.stringify(payload).length > MAX_SYNC_PAYLOAD) {
    throw new Error('ইতিহাসের আকার বেশি হওয়ায় ক্লাউড সিঙ্কের সীমা পূর্ণ। কোনো হিসাব খালি করা হয়নি। JSON Export দিয়ে ব্যাকআপ নিয়ে সহায়তা নিন।');
  }

  // This write must succeed before any working sheet is changed.
  storage.setItem(STORAGE_KEY_DAY_CLOSE, JSON.stringify(updated));
  try {
    storage.setItem(PENDING_KEY, backup.id);
    for (const [field, key] of fields) storage.setItem(key, JSON.stringify(next[field]));
    storage.removeItem(PENDING_KEY);
  } catch (error) {
    // Never remove the archived backup on failure, even if recovery also fails.
    try {
      for (const [field, key] of fields) storage.setItem(key, JSON.stringify(backup.snapshot[field]));
      storage.removeItem(PENDING_KEY);
    } catch {
      // A remaining journal triggers another recovery attempt at next startup.
    }
    throw error;
  }
  return updated;
}

export function recoverPendingDayClose(storage: Storage = localStorage): boolean {
  const id = storage.getItem(PENDING_KEY);
  if (!id) return false;
  const record = readDayCloseHistory(storage).find((entry) => entry.id === id);
  if (!record) throw new Error('অসম্পূর্ণ ক্লোজের ব্যাকআপ পাওয়া যায়নি। JSON ব্যাকআপ পরীক্ষা করুন।');
  for (const [field, key] of fields) storage.setItem(key, JSON.stringify(record.snapshot[field]));
  storage.removeItem(PENDING_KEY);
  return true;
}
