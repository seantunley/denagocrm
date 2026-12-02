import Link from "next/link";
import { Ship } from "lucide-react";
import { SaveForm, SaveButton } from "@/components/SaveForm";
import ModalTrigger from "@/components/Modal";
import { formatDate } from "@/lib/format";
import { markWaitingOnStock, stockIsIn } from "@/app/actions/stockWait";
import { scheduleDelivery } from "@/app/actions/fulfilment";
import { deliveryAtRisk, earliestDelivery, etaPassed, type StockWait } from "@/lib/stockWait";

/**
 * Waiting on stock on the Deliveries board (lib/stockWait.ts). A collapsed strip above the columns, so a paid deal
 * whose stock is months out stays on the board without crowding it; chips on the cards; the form to set it.
 */

const dateInput = (d: Date | null) => (d ? d.toISOString().slice(0, 10) : "");

export type StripRow = { id: string; number: number; who: string; model: string; wait: StockWait };

export function WaitingOnStockStrip({ rows, todayStart, prepDays, suppliers, canManage }: {
  rows: StripRow[];
  todayStart: Date;
  prepDays: number;
  suppliers: { id: string; name: string }[] | null;
  canManage: boolean;
}) {
  if (!rows.length) return null;
  const sorted = [...rows].sort((a, b) => (a.wait.eta?.getTime() ?? Infinity) - (b.wait.eta?.getTime() ?? Infinity));
  const next = sorted.find((r) => r.wait.eta && !etaPassed(r.wait, todayStart))?.wait.eta ?? null;
  const late = rows.filter((r) => etaPassed(r.wait, todayStart)).length;
  return (
    <details className="group rounded-2xl border border-border bg-card/40">
      <summary className="flex cursor-pointer list-none items-center gap-2 px-3.5 py-2.5 text-sm">
        <Ship className="size-4 text-sky-400" />
        <span className="font-semibold text-foreground">{rows.length} waiting on stock</span>
        {next && <span className="text-muted-foreground">· next arrival {formatDate(next)}</span>}
        {late > 0 && <span className="text-red-400">· {late} past {late === 1 ? "its" : "their"} date</span>}
        <span className="ml-auto text-xs text-muted-foreground group-open:hidden">Show</span>
        <span className="ml-auto hidden text-xs text-muted-foreground group-open:inline">Hide</span>
      </summary>
      <ul className="divide-y divide-border/60 border-t border-border">
        {sorted.map((row) => {
          const passed = etaPassed(row.wait, todayStart);
          const earliest = earliestDelivery(row.wait.eta, prepDays);
          return (
            <li key={row.id} className="flex flex-wrap items-center gap-x-4 gap-y-1.5 px-3.5 py-2 text-xs">
              <Link href={`/quotes/${row.id}`} className="font-semibold text-primary hover:underline">Q-{row.number}</Link>
              <span className="text-foreground">{row.who}</span>
              <span className="text-muted-foreground">{row.model}</span>
              <span className={passed ? "font-medium text-red-400" : "text-foreground"}>
                {row.wait.eta ? `Due ${formatDate(row.wait.eta)}${passed ? " — date passed, chase the supplier" : ""}` : "No date from the supplier yet"}
              </span>
              {(row.wait.supplier || row.wait.reference) && (
                <span className="text-muted-foreground">{[row.wait.supplier, row.wait.reference && `order ${row.wait.reference}`].filter(Boolean).join(" · ")}</span>
              )}
              {!row.wait.byHand && <span className="text-muted-foreground/80">from the purchase order — ends when it is received</span>}
              {canManage && (
                <span className="ml-auto flex items-center gap-3">
                  <ModalTrigger label="Book delivery" title={`Book delivery — Q-${row.number}`} buttonClass="text-primary hover:underline">
                    <SaveForm success="Delivery scheduled" resetOnSuccess={false} action={scheduleDelivery.bind(null, row.id)} className="space-y-3">
                      <p className="text-xs text-muted-foreground">
                        {row.wait.eta
                          ? `Stock is due ${formatDate(row.wait.eta)}. With ${prepDays} prep day${prepDays === 1 ? "" : "s"}, the earliest sensible delivery is ${formatDate(earliest)}.`
                          : "The supplier hasn't given a date yet — the delivery will be flagged until the stock is in."}
                      </p>
                      <input type="date" name="date" required className="input" defaultValue={dateInput(earliest)} />
                      <SaveButton className="btn-primary btn-sm">Schedule delivery</SaveButton>
                    </SaveForm>
                  </ModalTrigger>
                  {row.wait.byHand && (
                    <>
                      <StockWaitForm quoteId={row.id} number={row.number} wait={row.wait} suppliers={suppliers} label="Change" />
                      <SaveForm success="Stock is in" resetOnSuccess={false} action={stockIsIn.bind(null, row.id)}>
                        <SaveButton className="btn-secondary btn-sm">Stock&apos;s in</SaveButton>
                      </SaveForm>
                    </>
                  )}
                </span>
              )}
            </li>
          );
        })}
      </ul>
    </details>
  );
}

/** On a card: when its stock is due, and a red warning when a booked delivery would beat the stock. */
export function StockChip({ wait, scheduledFor, todayStart }: { wait: StockWait | undefined; scheduledFor: Date | null; todayStart: Date }) {
  if (!wait) return null;
  const risk = deliveryAtRisk(wait, scheduledFor);
  const passed = etaPassed(wait, todayStart);
  const cls = risk || passed
    ? "border-red-500/40 bg-red-500/10 text-red-300"
    : "border-sky-500/30 bg-sky-500/10 text-sky-300";
  const text = wait.eta
    ? risk
      ? `Stock due ${formatDate(wait.eta)} — after this delivery`
      : `Stock due ${formatDate(wait.eta)}${passed ? " — date passed" : ""}`
    : risk ? "Stock not in — no date yet" : "Waiting on stock";
  return (
    <span className={`inline-flex items-center gap-1 rounded-md border px-1.5 py-0.5 text-[10px] font-medium ${cls}`}>
      <Ship className="size-2.5" /> {text}
    </span>
  );
}

/** On a card: mark it waiting on stock; or, while it waits by hand, change the date or say the stock's in. */
export function StockWaitCardActions({ quoteId, number, wait, suppliers }: {
  quoteId: string;
  number: number;
  wait: StockWait | undefined;
  suppliers: { id: string; name: string }[] | null;
}) {
  if (wait && !wait.byHand) return null; // from a purchase order: it ends when the order is received
  return (
    <div className="mt-1.5 flex items-center gap-3">
      <StockWaitForm quoteId={quoteId} number={number} wait={wait} suppliers={suppliers} label={wait ? "Change stock date" : "Waiting on stock"} />
      {wait && (
        <SaveForm success="Stock is in" resetOnSuccess={false} action={stockIsIn.bind(null, quoteId)}>
          <SaveButton className="text-[11px] text-primary hover:underline">Stock&apos;s in</SaveButton>
        </SaveForm>
      )}
    </div>
  );
}

/** Set "waiting on stock", or change its date. The supplier is a dropdown when the Suppliers module is on. */
export function StockWaitForm({ quoteId, number, wait, suppliers, label = "Waiting on stock" }: {
  quoteId: string;
  number: number;
  wait?: StockWait;
  suppliers: { id: string; name: string }[] | null;
  label?: string;
}) {
  const current = suppliers?.find((s) => s.name === wait?.supplier)?.id ?? "";
  return (
    <ModalTrigger label={label} title={`Waiting on stock — Q-${number}`} buttonClass="text-[11px] text-primary hover:underline">
      <SaveForm success="Saved" resetOnSuccess={false} action={markWaitingOnStock.bind(null, quoteId)} className="space-y-3">
        <p className="text-xs text-muted-foreground">
          The deal stays on the board, in &ldquo;Waiting on stock&rdquo; once its deposit is in, until you press Stock&apos;s in.
        </p>
        <div>
          <label className="label">Expected date</label>
          <input type="date" name="expectedAt" className="input" defaultValue={dateInput(wait?.eta ?? null)} />
          <p className="mt-1 text-xs text-muted-foreground">Leave empty if the supplier hasn&apos;t given one.</p>
        </div>
        <div>
          <label className="label">Supplier</label>
          {suppliers ? (
            <select name="vendorId" className="input" defaultValue={current}>
              <option value="">— Not set —</option>
              {suppliers.map((s) => <option key={s.id} value={s.id}>{s.name}</option>)}
            </select>
          ) : (
            <input name="supplier" className="input" maxLength={120} defaultValue={wait?.supplier ?? ""} />
          )}
        </div>
        <div>
          <label className="label">Their order number</label>
          <input name="reference" className="input" maxLength={80} defaultValue={wait?.reference ?? ""} />
        </div>
        <SaveButton className="btn-primary btn-sm">Save</SaveButton>
      </SaveForm>
    </ModalTrigger>
  );
}
