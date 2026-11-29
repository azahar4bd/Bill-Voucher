import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'vite';

class MemoryStorage {
  data = new Map();
  failKey = null;
  getItem(key) { return this.data.get(key) ?? null; }
  setItem(key, value) {
    if (this.failKey === key) { this.failKey = null; throw new Error('quota exceeded'); }
    this.data.set(key, String(value));
  }
  removeItem(key) { this.data.delete(key); }
  clear() { this.data.clear(); }
}

const snapshot = {
  billPayment: { title: 'Bill Payment', rows: [{ id: 'r1', name: 'Azahar', vo1: '500', vo2: '', vo3: '', vo4: '', vo5: '', ok: true }], ttTitle: 'T,T', ttItems: [], salary: '20', others: '' },
  bankTransfer: { blocks: [{ id: 'b1', bankName: 'Bank', accountName: '', accountNumber: '123', routingNo: '456', branchName: 'Gobra', showTotalRow: true, items: [{ id: 'i', description: 'Bill', amount: '500' }] }] },
  monthlyVoucher: { sheetTitle: 'Monthly Voucher', rows: [{ id: 'mv-3', slNo: '1', particulars: 'Office Rent', codeNo: '6501', totalVoucher: '1000', preAmount: '', vatRate: '15', taxRate: '10', vatManual: '', taxManual: '' }], headRates: { 'mv-3': { vatRate: '15', taxRate: '10' } } },
  vatChallan: { challanNo: '123', date: '28-11-2026', district: 'নড়াইল', branch: 'গোবরা', codeDigits: ['১', '২'] },
  taxChallan: { challanNo: '456', date: '28-11-2026', district: 'নড়াইল', branch: 'গোবরা', codeDigits: ['৩', '৪'] },
};

const keys = {
  billPayment: 'sonaliStudio_billPayment_v2',
  bankTransfer: 'sonaliStudio_bankTransfer_v2',
  monthlyVoucher: 'sonaliStudio_monthlyVoucher_v3',
  vatChallan: 'sonaliStudio_vatChallan_v1',
  taxChallan: 'sonaliStudio_taxChallan_v1',
};
const persist = (storage, data) => Object.entries(keys).forEach(([field, key]) => storage.setItem(key, JSON.stringify(data[field])));
const read = (storage, key) => JSON.parse(storage.getItem(key));

test('day close, rollback, crash recovery and sync races preserve records', async () => {
  const server = await createServer({ configFile: false, base: './', server: { middlewareMode: true } });
  const original = { storage: globalThis.localStorage, window: globalThis.window, fetch: globalThis.fetch };
  const storage = new MemoryStorage();
  globalThis.localStorage = storage;
  globalThis.window = { setTimeout, clearTimeout, dispatchEvent: () => true };
  try {
    const day = await server.ssrLoadModule('/src/utils/dayClose.ts');
    const sync = await server.ssrLoadModule('/src/utils/autoSync.ts');
    persist(storage, snapshot);
    storage.setItem('bankProfiles', JSON.stringify([{ name: 'Saved Bank' }]));
    const next = day.emptyNextDay(snapshot);
    assert.deepEqual(next.billPayment.rows, []);
    assert.deepEqual(next.bankTransfer.blocks, []);
    assert.deepEqual(next.monthlyVoucher.rows, []);
    assert.deepEqual(next.monthlyVoucher.headRates, snapshot.monthlyVoucher.headRates);
    assert.equal(next.vatChallan.challanNo, '');
    assert.equal(next.vatChallan.date, '');
    assert.deepEqual(next.vatChallan.codeDigits, snapshot.vatChallan.codeDigits);
    assert.equal(next.vatChallan.branch, snapshot.vatChallan.branch);
    const record = day.makeRecord(snapshot, '2026-11-28', 'day-close');
    const history = day.saveDayChange(record, next, storage);
    assert.equal(history.length, 1);
    assert.deepEqual(read(storage, day.STORAGE_KEY_DAY_CLOSE)[0].snapshot, snapshot);
    assert.deepEqual(read(storage, keys.billPayment), next.billPayment);
    assert.deepEqual(read(storage, keys.vatChallan), next.vatChallan);
    assert.deepEqual(read(storage, 'bankProfiles'), [{ name: 'Saved Bank' }]);

    const newWork = { ...next, billPayment: { ...next.billPayment, salary: '999' } };
    persist(storage, newWork);
    const backup = day.makeRecord(newWork, '2026-11-29', 'restore-backup');
    day.saveDayChange(backup, record.snapshot, storage);
    assert.deepEqual(read(storage, keys.billPayment), snapshot.billPayment);
    assert.equal(day.readDayCloseHistory(storage)[0].snapshot.billPayment.salary, '999');

    // If a write fails, the archived snapshot remains and old sheets are restored.
    persist(storage, snapshot);
    storage.failKey = keys.bankTransfer;
    const failed = day.makeRecord(snapshot, '2026-11-30', 'day-close');
    assert.throws(() => day.saveDayChange(failed, next, storage));
    assert.deepEqual(read(storage, keys.billPayment), snapshot.billPayment);
    assert.deepEqual(read(storage, keys.bankTransfer), snapshot.bankTransfer);
    assert.ok(day.readDayCloseHistory(storage).some((item) => item.id === failed.id));
    assert.equal(day.hasPendingDayClose(storage), false);

    // Recover a simulated interrupted multi-key write at next startup.
    storage.setItem('billVoucherDayClosePending_v1', failed.id);
    storage.setItem(keys.billPayment, JSON.stringify(next.billPayment));
    assert.equal(day.recoverPendingDayClose(storage), true);
    assert.deepEqual(read(storage, keys.billPayment), snapshot.billPayment);
    assert.equal(day.hasPendingDayClose(storage), false);

    // Oversized history must not clear any working sheet.
    const huge = day.makeRecord({ ...snapshot, billPayment: { ...snapshot.billPayment, salary: '1'.repeat(960_000) } }, '2026-12-01', 'day-close');
    assert.throws(() => day.saveDayChange(huge, next, storage), /সীমা/);
    assert.deepEqual(read(storage, keys.billPayment), snapshot.billPayment);

    // A pull that started before a local close must not overwrite that close.
    storage.clear();
    persist(storage, snapshot);
    storage.setItem(sync.SYNC_CODE_KEY, 'test-code');
    const remoteRecord = day.makeRecord(snapshot, '2026-11-27', 'day-close');
    const remote = { [keys.billPayment]: snapshot.billPayment, [day.STORAGE_KEY_DAY_CLOSE]: [remoteRecord] };
    let finishFirstGet;
    let gets = 0;
    let posted;
    globalThis.fetch = async (_url, options = {}) => {
      if (options.method === 'POST') {
        posted = JSON.parse(options.body).payload;
        return new Response(JSON.stringify({ ok: true }), { status: 200 });
      }
      gets++;
      if (gets === 1) await new Promise((resolve) => { finishFirstGet = resolve; });
      return new Response(JSON.stringify({ payload: remote }), { status: 200 });
    };
    const reconcile = sync.reconcileAutoSync('test-code');
    while (!finishFirstGet) await new Promise((resolve) => setTimeout(resolve, 0));
    const localRecord = day.makeRecord(snapshot, '2026-11-28', 'day-close');
    day.saveDayChange(localRecord, next, storage);
    sync.scheduleAutoPush(60_000);
    finishFirstGet();
    assert.equal(await reconcile, 'pushed');
    assert.deepEqual(read(storage, keys.billPayment), next.billPayment);
    assert.ok(posted[day.STORAGE_KEY_DAY_CLOSE].some((item) => item.id === localRecord.id));
    assert.ok(posted[day.STORAGE_KEY_DAY_CLOSE].some((item) => item.id === remoteRecord.id));
    assert.deepEqual(posted[keys.billPayment], next.billPayment);
    sync.cancelScheduledPush();

    // Uploads cannot finish out of order and replace newer local work.
    let remoteState = posted;
    let releaseFirstPost;
    let firstPostStarted;
    const postStarted = new Promise((resolve) => { firstPostStarted = resolve; });
    let posts = 0;
    globalThis.fetch = async (_url, options = {}) => {
      if (options.method !== 'POST') return new Response(JSON.stringify({ payload: remoteState }), { status: 200 });
      const payload = JSON.parse(options.body).payload;
      posts += 1;
      if (posts === 1) {
        firstPostStarted();
        await new Promise((resolve) => { releaseFirstPost = resolve; });
      }
      remoteState = payload;
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    };
    storage.setItem(keys.billPayment, JSON.stringify({ ...next.billPayment, salary: '100' }));
    const firstPush = sync.pushToCloud('test-code');
    await postStarted;
    storage.setItem(keys.billPayment, JSON.stringify({ ...next.billPayment, salary: '200' }));
    const secondPush = sync.pushToCloud('test-code');
    releaseFirstPost();
    await Promise.all([firstPush, secondPush]);
    assert.equal(remoteState[keys.billPayment].salary, '200');

    // Import/pull unions history; a failed recovery blocks cloud replacement.
    const extra = day.makeRecord(snapshot, '2026-12-02', 'day-close');
    sync.applyRemoteData({ [day.STORAGE_KEY_DAY_CLOSE]: [extra] });
    const merged = day.readDayCloseHistory(storage);
    assert.ok(merged.some((item) => item.id === localRecord.id));
    assert.ok(merged.some((item) => item.id === remoteRecord.id));
    assert.ok(merged.some((item) => item.id === extra.id));
    storage.setItem('billVoucherDayClosePending_v1', localRecord.id);
    assert.throws(() => sync.applyRemoteData({ [keys.billPayment]: snapshot.billPayment }));
    assert.equal(await sync.reconcileAutoSync('test-code'), 'error');
  } finally {
    globalThis.localStorage = original.storage;
    globalThis.window = original.window;
    globalThis.fetch = original.fetch;
    await server.close();
  }
});
