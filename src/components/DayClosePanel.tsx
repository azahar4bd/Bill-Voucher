import React, { useState } from 'react';
import { CalendarCheck, X } from 'lucide-react';
import { BillPaymentPrintView } from './BillPaymentSheet';
import { BankTransferPrintView } from './BankTransferSheet';
import { MonthlyVoucherPrintView } from './MonthlyVoucherSheet';
import { ChallanPrintView, computeChallanFromMonthlyVoucher } from './ChallanSheet';
import { computeBankTransferTotals, computeBillPaymentTotals, computeMonthlyVoucherTotals } from '../data/sheetsDefaults';
import { hasDayActivity, localDateString, type DayCloseRecord, type DaySnapshot } from '../utils/dayClose';
import type { SyncStatus } from '../utils/autoSync';

interface Props {
  current: DaySnapshot;
  history: DayCloseRecord[];
  historyError: string;
  syncStatus: SyncStatus;
  onCloseDay: (date: string) => void;
  onRestore: (record: DayCloseRecord) => void;
  onDismiss: () => void;
}

type View = 'bill' | 'bank' | 'voucher' | 'vat' | 'tax';
const views: { id: View; label: string }[] = [
  { id: 'bill', label: 'Bill Payment' },
  { id: 'bank', label: 'Bank Transfer' },
  { id: 'voucher', label: 'Monthly Voucher' },
  { id: 'vat', label: 'VAT Challan' },
  { id: 'tax', label: 'Tax Challan' },
];
const taka = (value: number) => `৳ ${value.toLocaleString('en-US', { maximumFractionDigits: 2 })}`;

function Totals({ data }: { data: DaySnapshot }) {
  const bill = computeBillPaymentTotals(data.billPayment).grandTotal;
  const bank = computeBankTransferTotals(data.bankTransfer).grandTotal;
  const voucher = computeMonthlyVoucherTotals(data.monthlyVoucher.rows).sumGrandTotal;
  const vat = computeChallanFromMonthlyVoucher('VAT', data.monthlyVoucher).totalAmount;
  const tax = computeChallanFromMonthlyVoucher('TAX', data.monthlyVoucher).totalAmount;
  return (
    <div className="grid grid-cols-2 sm:grid-cols-3 gap-2 text-xs">
      {[
        ['Bill Payment', bill], ['Bank Transfer', bank], ['Monthly Voucher', voucher],
        ['VAT Challan', vat], ['Tax Challan', tax],
      ].map(([label, amount]) => (
        <div key={label} className="rounded border border-[#DCE3DF] bg-white p-2">
          <div className="text-[#5B6962]">{label}</div>
          <div className="mt-1 font-semibold text-[#006633]">{taka(amount as number)}</div>
        </div>
      ))}
    </div>
  );
}

export function DayClosePanel({ current, history, historyError, syncStatus, onCloseDay, onRestore, onDismiss }: Props) {
  const [date, setDate] = useState(localDateString);
  const [confirmClose, setConfirmClose] = useState(false);
  const [restoreId, setRestoreId] = useState<string | null>(null);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [view, setView] = useState<View>('bill');
  const [error, setError] = useState('');
  const selected = history.find((item) => item.id === selectedId);
  const duplicate = history.some((item) => item.date === date && item.kind === 'day-close');

  const closeDay = () => {
    try {
      onCloseDay(date);
      setConfirmClose(false);
      setError('');
    } catch (err) {
      setError(err instanceof Error ? err.message : 'হিসাব সংরক্ষণ করা যায়নি। কোনো হিসাব খালি করা হয়নি।');
    }
  };
  const restore = (record: DayCloseRecord) => {
    try {
      onRestore(record);
      setRestoreId(null);
      setError('');
    } catch (err) {
      setError(err instanceof Error ? err.message : 'হিসাব ফেরত আনা যায়নি।');
    }
  };

  return (
    <div className="fixed inset-0 z-50 bg-black/50 flex items-center justify-center p-3" role="dialog" aria-modal="true" aria-labelledby="day-close-title">
      <div className="bg-[#F7F9F8] rounded-xl shadow-xl w-full max-w-5xl max-h-[92vh] overflow-y-auto">
        <div className="sticky top-0 z-10 bg-white border-b border-[#DCE3DF] px-4 sm:px-6 py-3 flex items-center justify-between gap-3">
          <h2 id="day-close-title" className="flex items-center gap-2 text-base font-bold text-[#006633]">
            <CalendarCheck className="w-5 h-5" /> দিন ক্লোজ ও ইতিহাস
          </h2>
          <button type="button" onClick={onDismiss} aria-label="বন্ধ করুন" className="rounded p-2 hover:bg-[#F0F4F2] cursor-pointer"><X className="w-5 h-5" /></button>
        </div>
        <div className="p-4 sm:p-6 space-y-5">
          <section className="rounded-lg border border-[#DCE3DF] bg-white p-4 space-y-3">
            <h3 className="font-semibold text-sm">বর্তমান হিসাব ক্লোজ করুন</h3>
            <p className="text-xs text-[#47554E] leading-relaxed">শুধু সেভ করা Bill Payment, Bank Transfer, Monthly Voucher ও VAT/Tax Challan ইতিহাসে যাবে। এরপর টাকার এন্ট্রি ও চালানের নম্বর/তারিখ খালি হবে। ব্যাংক প্রোফাইল, সংরক্ষিত রেট ও চালানের সেটিংস থাকবে। BEFTN/RTGS ফর্ম বদলাবে না। অসমাপ্ত, সেভ না করা এন্ট্রি ক্লোজের আগে সেভ করুন।</p>
            <Totals data={current} />
            <div className="flex flex-wrap gap-3 items-end">
              <label className="text-xs font-medium text-[#47554E]">হিসাবের তারিখ
                <input type="date" value={date} onChange={(e) => { setDate(e.target.value); setConfirmClose(false); }} className="block mt-1 rounded border border-[#BFCAC4] bg-white px-2 py-2 text-sm" />
              </label>
              {!confirmClose ? (
                <button type="button" disabled={Boolean(historyError) || !hasDayActivity(current) || !date} onClick={() => { setError(''); setConfirmClose(true); }} className="rounded bg-[#006633] px-4 py-2 text-sm font-semibold text-white hover:bg-[#004E27] disabled:opacity-50 cursor-pointer">দিন ক্লোজ করুন</button>
              ) : (
                <div className="flex flex-wrap gap-2 items-center">
                  <button type="button" onClick={closeDay} className="rounded bg-[#B45309] px-4 py-2 text-sm font-semibold text-white cursor-pointer">হ্যাঁ, সংরক্ষণ করে খালি করুন</button>
                  <button type="button" onClick={() => setConfirmClose(false)} className="rounded border border-[#BFCAC4] px-3 py-2 text-sm cursor-pointer">বাতিল</button>
                </div>
              )}
            </div>
            {!hasDayActivity(current) && <p className="text-xs text-[#5B6962]">ক্লোজ করার মতো সংরক্ষিত হিসাব নেই।</p>}
            {confirmClose && <p role="alert" className="text-xs text-[#A14C00]">নিশ্চিত করুন: পাঁচটি হিসাবের বর্তমান এন্ট্রি খালি হবে। ইতিহাস থেকে আবার দেখা বা ফেরত আনা যাবে।{duplicate ? ' এই তারিখে আগেও ক্লোজ হয়েছে; এটি আলাদা রেকর্ড হবে।' : ''}</p>}
          </section>

          {(error || historyError) && <p role="alert" className="rounded border border-red-200 bg-red-50 p-3 text-sm text-red-700">{error || historyError}</p>}
          {(syncStatus === 'offline' || syncStatus === 'error') && (
            <p className="rounded border border-amber-200 bg-amber-50 p-3 text-xs text-amber-900">
              {syncStatus === 'offline' ? 'ক্লাউড সিঙ্ক চালু নেই; ইতিহাস এই ব্রাউজারে থাকবে।' : 'ক্লাউড সিঙ্কে সমস্যা আছে; ইতিহাস এখনো অন্য ডিভাইসে নাও পৌঁছাতে পারে।'} নিয়মিত JSON Export ব্যাকআপ রাখুন।
            </p>
          )}

          <section className="rounded-lg border border-[#DCE3DF] bg-white p-4 space-y-3">
            <h3 className="font-semibold text-sm">সংরক্ষিত হিসাব ({history.length})</h3>
            <p className="text-xs text-[#5B6962]">ক্লাউড সিঙ্ক চালু থাকলে ইতিহাসও সিঙ্ক হবে। JSON Export-এও ইতিহাস থাকে। একসঙ্গে একাধিক ডিভাইসে পরিবর্তন না করে সিঙ্ক সম্পন্ন হওয়ার জন্য অপেক্ষা করুন। হিসাবগুলোর মোট আলাদা দেখানো হয়েছে—এগুলো একসাথে যোগ করা হয়নি।</p>
            {history.length === 0 ? <p className="text-sm text-[#5B6962]">এখনও কোনো দিন ক্লোজ করা হয়নি।</p> : (
              <div className="max-h-56 overflow-y-auto space-y-2">
                {history.map((record) => (
                  <button key={record.id} type="button" onClick={() => { setSelectedId(record.id); setView('bill'); setRestoreId(null); }} className={`w-full rounded border px-3 py-2 text-left text-sm cursor-pointer ${record.id === selectedId ? 'border-[#006633] bg-[#F0F8F3]' : 'border-[#DCE3DF] hover:bg-[#F7F9F8]'}`}>
                    <span className="font-semibold">{record.date}</span>
                    <span className="ml-2 text-xs text-[#5B6962]">{record.kind === 'restore-backup' ? 'ফেরত আনার আগের ব্যাকআপ' : 'দিন ক্লোজ'} · {new Date(record.closedAt).toLocaleString('bn-BD')}</span>
                  </button>
                ))}
              </div>
            )}
          </section>

          {selected && (
            <section className="rounded-lg border border-[#DCE3DF] bg-white p-4 space-y-3">
              <h3 className="font-semibold text-sm">{selected.date} — সংরক্ষিত হিসাব</h3>
              <Totals data={selected.snapshot} />
              <div className="flex flex-wrap gap-1.5">
                {views.map((item) => <button key={item.id} type="button" onClick={() => setView(item.id)} className={`rounded px-3 py-2 text-xs font-semibold cursor-pointer ${view === item.id ? 'bg-[#006633] text-white' : 'bg-[#EEF3F0] text-[#33453A]'}`}>{item.label}</button>)}
              </div>
              <p className="text-xs text-[#5B6962]">এটি শুধু দেখার জন্য; প্রয়োজন হলে নিচের বোতাম দিয়ে বর্তমান ঘরে ফেরত আনুন। টেবিল সম্পূর্ণ দেখতে ডানে স্ক্রল করুন।</p>
              <div className="max-h-[60vh] overflow-auto border border-[#DCE3DF] bg-[#EEF1EF]">
                {view === 'bill' && <BillPaymentPrintView data={selected.snapshot.billPayment} />}
                {view === 'bank' && <BankTransferPrintView data={selected.snapshot.bankTransfer} />}
                {view === 'voucher' && <MonthlyVoucherPrintView data={selected.snapshot.monthlyVoucher} />}
                {view === 'vat' && <ChallanPrintView mode="VAT" data={selected.snapshot.vatChallan} monthlyVoucherData={selected.snapshot.monthlyVoucher} />}
                {view === 'tax' && <ChallanPrintView mode="TAX" data={selected.snapshot.taxChallan} monthlyVoucherData={selected.snapshot.monthlyVoucher} />}
              </div>
              {restoreId === selected.id ? (
                <div className="rounded bg-amber-50 border border-amber-200 p-3 space-y-2">
                  <p className="text-xs text-amber-900">বর্তমান পাঁচটি হিসাব এই পুরোনো হিসাব দিয়ে বদলাবে। বর্তমানের সংরক্ষিত হিসাব আগে ইতিহাসে ব্যাকআপ হবে; অসমাপ্ত এন্ট্রি ব্যাকআপে থাকবে না। আগে সেগুলো সেভ করুন।</p>
                  <div className="flex gap-2"><button type="button" onClick={() => restore(selected)} className="rounded bg-[#B45309] px-3 py-2 text-sm text-white font-semibold cursor-pointer">হ্যাঁ, ফেরত আনুন</button><button type="button" onClick={() => setRestoreId(null)} className="rounded border px-3 py-2 text-sm cursor-pointer">বাতিল</button></div>
                </div>
              ) : <button type="button" onClick={() => setRestoreId(selected.id)} className="rounded border border-[#006633] px-3 py-2 text-sm text-[#006633] font-semibold cursor-pointer">এই হিসাব ফেরত আনুন</button>}
            </section>
          )}
        </div>
      </div>
    </div>
  );
}
