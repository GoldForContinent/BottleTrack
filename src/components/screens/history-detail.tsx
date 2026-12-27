import type { ReactNode } from "react";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import {
  Sheet,
  SheetContent,
  SheetDescription,
  SheetHeader,
  SheetTitle,
} from "@/components/ui/sheet";
import { formatAuditDay, formatAuditTime, nairobiDayKey } from "@/lib/kaunta.audit";
import {
  NOT_RECORDED,
  historyActor,
  historyAmount,
  historyChangedFields,
  historyCustomer,
  historyEvents,
  historyFieldLabel,
  historyItemRows,
  historyItemLabel,
  historyLedgerDetails,
  historyLateSync,
  historyMoney,
  historyNote,
  historyNumber,
  historyNumberText,
  historyPayment,
  historyProduct,
  historyRecord,
  historyRole,
  historySentence,
  historyText,
  historyValue,
  type HistoryEvent,
  type HistoryResult,
  type HistoryShiftDetail,
  type HistorySnapshot,
} from "@/lib/kaunta.history";

// These identifiers remain on HistoryEvent for offline/replay actions, but are
// not useful in the user-facing History detail.
const internalDetailFields = new Set([
  "id",
  "oid",
  "barid",
  "shiftid",
  "operationid",
  "sourcetable",
  "sourceid",
  "productid",
  "actorid",
  "userid",
  "uid",
  "byuser",
  "dedupekey",
  "actionkey",
  "groupday",
  "historyview",
  "eventtype",
]);

function isInternalDetailField(field: string): boolean {
  return internalDetailFields.has(field.replace(/[^a-z0-9]/gi, "").toLowerCase());
}

function visibleDetailEntries(value: Record<string, unknown>) {
  return Object.entries(value).filter(([key]) => !isInternalDetailField(key));
}

function displayValue(value: unknown): string {
  if (value === null || value === undefined || value === "") return NOT_RECORDED;
  if (typeof value === "boolean") return value ? "Yes" : "No";
  if (typeof value === "number") return value.toLocaleString("en-KE");
  if (typeof value === "string") return value;
  try {
    return JSON.stringify(value);
  } catch {
    return NOT_RECORDED;
  }
}

function timeValue(value: unknown): string {
  const time = historyNumber(value);
  if (time === null || time <= 0) return NOT_RECORDED;
  return `${formatAuditDay(nairobiDayKey(time))} at ${formatAuditTime(time)}`;
}

function DetailRow({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="history-detail-row">
      <dt>{label}</dt>
      <dd>{children}</dd>
    </div>
  );
}

function ValueRow({ label, value }: { label: string; value: unknown }) {
  return <DetailRow label={label}>{displayValue(value)}</DetailRow>;
}

function RecordedValue({ value }: { value: unknown }) {
  if (Array.isArray(value)) {
    if (value.length === 0) return <>{NOT_RECORDED}</>;
    return (
      <ol className="history-recorded-list">
        {value.map((entry, index) => (
          <li key={index}>
            <RecordedValue value={entry} />
          </li>
        ))}
      </ol>
    );
  }
  if (value !== null && typeof value === "object") {
    const entries = visibleDetailEntries(value as Record<string, unknown>);
    if (entries.length === 0) return <>{NOT_RECORDED}</>;
    return (
      <dl className="history-detail-grid history-nested-grid">
        {entries.map(([key, nested]) => (
          <DetailRow key={key} label={historyFieldLabel(key)}>
            <RecordedValue value={nested} />
          </DetailRow>
        ))}
      </dl>
    );
  }
  return <>{displayValue(value)}</>;
}

function Section({ title, children }: { title: string; children: ReactNode }) {
  return (
    <section className="history-detail-section" aria-label={title}>
      <h3>{title}</h3>
      {children}
    </section>
  );
}

function LedgerDetails({ event, events }: { event: HistoryEvent; events: HistoryEvent[] }) {
  const relevant = events.some(
    (entry) =>
      entry.category === "money" ||
      entry.event_type === "sale" ||
      entry.event_type === "return_sale" ||
      entry.event_type.startsWith("debt_") ||
      entry.event_type.startsWith("money_"),
  );
  if (!relevant) return null;
  const details = historyLedgerDetails(event);
  return (
    <Section title="Recorded ledger details">
      {details.length === 0 ? (
        <ValueRow label="Ledger balances" value={NOT_RECORDED} />
      ) : (
        details.map((detail) => (
          <div className="history-ledger-record" key={JSON.stringify(detail)}>
            <RecordedValue value={detail} />
          </div>
        ))
      )}
    </Section>
  );
}

function firstValue(events: HistoryEvent[], keys: string[]): unknown {
  for (const event of events) {
    const value = historyValue(event, keys);
    if (value !== undefined && value !== null && value !== "") return value;
  }
  return undefined;
}

function changeRows(events: HistoryEvent[]): Array<{
  key: string;
  label: string;
  before: unknown;
  after: unknown;
}> {
  const changes = events.filter((event) => event.event_type === "product_updated");
  const fields = new Map<string, string>();
  for (const event of changes) {
    const oldValue = historyRecord(event.old_value);
    const newValue = historyRecord(event.new_value);
    if (
      event.field &&
      !isInternalDetailField(event.field) &&
      event.field !== "product" &&
      Object.keys(oldValue).length === 0 &&
      Object.keys(newValue).length === 0
    ) {
      fields.set(event.field, historyFieldLabel(event.field));
    }
    for (const source of [oldValue, newValue]) {
      for (const key of Object.keys(source)) {
        if (!isInternalDetailField(key)) fields.set(key, historyFieldLabel(key));
      }
    }
  }
  return [...fields.entries()]
    .filter(([key]) => !isInternalDetailField(key))
    .map(([key, label]) => {
      let before: unknown;
      let after: unknown;
      for (const event of changes) {
        const oldValue = historyRecord(event.old_value);
        const newValue = historyRecord(event.new_value);
        if (key in oldValue) before = oldValue[key];
        if (key in newValue) after = newValue[key];
        if (
          (!event.field || event.field === key) &&
          Object.keys(oldValue).length === 0 &&
          (event.old_value === null || typeof event.old_value !== "object")
        ) {
          before = event.old_value;
        }
        if (
          (!event.field || event.field === key) &&
          Object.keys(newValue).length === 0 &&
          (event.new_value === null || typeof event.new_value !== "object")
        ) {
          after = event.new_value;
        }
      }
      return { key, label, before, after };
    });
}

function ProductChanges({ events }: { events: HistoryEvent[] }) {
  const rows = changeRows(events);
  const snapshots = [
    ...new Map(
      events
        .map((event) => historyRecord(event.product_snapshot))
        .filter((snapshot) => Object.keys(snapshot).length > 0)
        .map((snapshot) => [JSON.stringify(snapshot), snapshot]),
    ).values(),
  ];
  if (rows.length === 0 && snapshots.length === 0) return null;
  return (
    <Section title="Product details">
      {rows.length > 0 && (
        <div
          className="history-change-table"
          role="table"
          aria-label="Product before and after values"
        >
          <div className="history-change-head" role="row">
            <span role="columnheader">Field</span>
            <span role="columnheader">Before</span>
            <span role="columnheader">After</span>
          </div>
          {rows.map((row) => (
            <div className="history-change-row" role="row" key={row.key}>
              <strong role="cell">{row.label}</strong>
              <span role="cell">{displayValue(row.before)}</span>
              <span role="cell">{displayValue(row.after)}</span>
            </div>
          ))}
        </div>
      )}
      {snapshots.map((snapshot, index) => (
        <dl className="history-detail-grid" key={index}>
          {visibleDetailEntries(snapshot).map(([key, value]) => (
            <ValueRow key={key} label={historyFieldLabel(key)} value={value} />
          ))}
        </dl>
      ))}
    </Section>
  );
}

function ShiftDetails({ event, result }: { event: HistoryEvent; result: HistoryResult }) {
  const shiftIds = new Set(
    historyEvents(event)
      .map((entry) => entry.shift_id)
      .filter((id): id is string => !!id),
  );
  const details = result.shiftDetails.filter((detail) => shiftIds.has(detail.shiftId));
  const snapshots = result.snapshots.filter((snapshot) => shiftIds.has(snapshot.shiftId));
  if (details.length === 0 && snapshots.length === 0) return null;
  return (
    <>
      {details.map((detail: HistoryShiftDetail) => (
        <Section
          title={`Shift ${detail.phase === "open" ? "opening" : "closing"} record`}
          key={detail.shiftId + detail.phase}
        >
          <dl className="history-detail-grid">
            {visibleDetailEntries(historyRecord(detail.details)).map(([key, value]) => (
              <ValueRow key={key} label={historyFieldLabel(key)} value={value} />
            ))}
          </dl>
        </Section>
      ))}
      {snapshots.map((snapshot: HistorySnapshot) => (
        <Section
          title={`Shift ${snapshot.phase} stock snapshot`}
          key={snapshot.shiftId + snapshot.phase}
        >
          <div className="history-snapshot-list">
            {snapshot.products.map((product) => (
              <div className="history-snapshot-product" key={product.productId}>
                <strong>{product.productName || product.productId || NOT_RECORDED}</strong>
                <dl className="history-detail-grid">
                  <ValueRow label="Current recorded stock (ml)" value={product.stockMl} />
                  <ValueRow label="Opening (ml)" value={product.opening} />
                  <ValueRow label="Added (ml)" value={product.added} />
                  <ValueRow label="Sold (ml)" value={product.sold} />
                  <ValueRow label="Other movement (ml)" value={product.other} />
                  <ValueRow label="Closing (ml)" value={product.closing} />
                </dl>
              </div>
            ))}
          </div>
        </Section>
      ))}
    </>
  );
}

export function HistoryDetailContent({
  event,
  result,
  action,
}: {
  event: HistoryEvent;
  result: HistoryResult;
  action?: ReactNode;
}) {
  const events = historyEvents(event);
  const items = historyItemRows(event).map((item) => historyItemLabel(item, event));
  const quantity = items.length
    ? items.join(", ")
    : historyText(firstValue(events, ["quantity_label"])) ||
      historyText(firstValue(events, ["qty", "quantity", "pour_ml", "quantity_delta"]));
  const stockBefore = firstValue(events, ["stock_before"]);
  const stockAfter = firstValue(events, ["stock_after"]);
  const quantityDelta = firstValue(events, ["quantity_delta"]);
  const deltaNumber = historyNumber(quantityDelta);
  const quantityLabel = historyText(firstValue(events, ["quantity_label"]));
  const quantityChange =
    deltaNumber === null
      ? NOT_RECORDED
      : `${historyNumberText(deltaNumber)}${quantityLabel ? ` ${quantityLabel}` : ""}`;
  const lateSync = historyLateSync(event);
  const fields = historyChangedFields(event).filter((field) => !isInternalDetailField(field));
  const productRows = events.filter((entry) =>
    ["product_created", "product_updated", "product_deleted"].includes(entry.event_type),
  );
  const showProductChanges = productRows.length > 0;
  return (
    <div className="history-detail-content">
      <p className="history-detail-sentence">{historySentence(event)}</p>
      <dl className="history-detail-grid">
        <ValueRow label="Product" value={historyProduct(event) || NOT_RECORDED} />
        <ValueRow label="Quantity" value={quantity || NOT_RECORDED} />
        <ValueRow label="Quantity change" value={quantityChange} />
        <ValueRow label="Stock before (ml)" value={historyNumberText(stockBefore)} />
        <ValueRow label="Stock after (ml)" value={historyNumberText(stockAfter)} />
        <ValueRow label="Amount" value={historyMoney(historyAmount(event))} />
        <ValueRow label="Payment" value={historyPayment(event)} />
        <ValueRow label="Customer" value={historyCustomer(event) || NOT_RECORDED} />
        <ValueRow label="Reason / note" value={historyNote(event) || NOT_RECORDED} />
        <ValueRow label="Changed fields" value={fields.join(", ") || NOT_RECORDED} />
        <ValueRow label="Person" value={historyActor(event)} />
        <ValueRow label="Role" value={historyRole(event)} />
        <DetailRow label="Occurred at (Nairobi)">{timeValue(event.occurred_at)}</DetailRow>
        <DetailRow label="Recorded at (Nairobi)">{timeValue(event.created_at)}</DetailRow>
        <ValueRow
          label="Late sync"
          value={lateSync === null ? NOT_RECORDED : lateSync ? "Yes" : "No"}
        />
      </dl>
      {showProductChanges && <ProductChanges events={events} />}
      <LedgerDetails event={event} events={events} />
      <ShiftDetails event={event} result={result} />
      {action && <div className="history-detail-action">{action}</div>}
    </div>
  );
}

export function HistoryDetailDialog({
  event,
  result,
  open,
  onOpenChange,
  action,
}: {
  event: HistoryEvent | null;
  result: HistoryResult;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  action?: ReactNode;
}) {
  if (!event) return null;
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="history-detail-dialog">
        <DialogHeader>
          <DialogTitle>History detail</DialogTitle>
          <DialogDescription>
            Recorded values only. Missing information is marked {NOT_RECORDED}.
          </DialogDescription>
        </DialogHeader>
        <HistoryDetailContent event={event} result={result} action={action} />
      </DialogContent>
    </Dialog>
  );
}

export function HistoryDetailSheet({
  event,
  result,
  open,
  onOpenChange,
  action,
}: {
  event: HistoryEvent | null;
  result: HistoryResult;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  action?: ReactNode;
}) {
  if (!event) return null;
  return (
    <Sheet open={open} onOpenChange={onOpenChange}>
      <SheetContent side="bottom" className="history-detail-sheet">
        <SheetHeader>
          <SheetTitle>History detail</SheetTitle>
          <SheetDescription>
            Recorded values only. Missing information is marked {NOT_RECORDED}.
          </SheetDescription>
        </SheetHeader>
        <HistoryDetailContent event={event} result={result} action={action} />
      </SheetContent>
    </Sheet>
  );
}
