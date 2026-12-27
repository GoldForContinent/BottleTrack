import { useEffect, useMemo, useState } from "react";
import { useServerFn } from "@tanstack/react-start";
import { ArrowDownToLine, CalendarDays, ChevronLeft, ChevronRight, RotateCcw } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Calendar } from "@/components/ui/calendar";
import {
  Dialog,
  DialogContent,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { useIsMobile } from "@/hooks/use-mobile";
import { exportSimplifiedHistory, getSimplifiedHistory } from "@/lib/kaunta.history.functions";
import { formatAuditDay, formatAuditTime, nairobiToday } from "@/lib/kaunta.audit";
import {
  NOT_RECORDED,
  historyEventDay,
  historyGroupTitle,
  historyDayLabel,
  historyGroups,
  historyLateSync,
  historyMoney,
  historyNumber,
  historySentence,
  historyTimeLabel,
  type HistoryEvent,
  type HistoryResult,
  type HistoryView,
} from "@/lib/kaunta.history";
import { returnSale } from "@/lib/kaunta.functions";
import { runOffline, offlineResultMessage } from "@/lib/kaunta.offline.execution";
import { formatKes } from "@/lib/kaunta.rules";
import { HistoryDetailDialog, HistoryDetailSheet } from "./history-detail";
import { EmptyNote, type Dashboard, type Sale } from "./shared";

const views: Array<[HistoryView, string]> = [
  ["all", "All"],
  ["sales", "Sales"],
  ["activity", "Activity"],
];

function dateFromDay(day: string): Date {
  const [year = 1970, month = 1, date = 1] = day.split("-").map(Number);
  return new Date(year, month - 1, date, 12);
}

function dayFromDate(date: Date): string {
  const year = date.getFullYear();
  const month = String(date.getMonth() + 1).padStart(2, "0");
  const day = String(date.getDate()).padStart(2, "0");
  return `${year}-${month}-${day}`;
}

function errorMessage(reason: unknown, fallback: string): string {
  return reason instanceof Error ? reason.message : fallback;
}

function downloadCsv(csv: string, day: string) {
  const blob = new Blob([csv], { type: "text/csv;charset=utf-8" });
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement("a");
  anchor.href = url;
  anchor.download = `kaunta-history-${day}.csv`;
  anchor.click();
  URL.revokeObjectURL(url);
}

function groupSalesTotal(events: HistoryEvent[]): string | null {
  const sales = events.filter(
    (event) =>
      event.history_view === "sales" &&
      (event.event_type === "sale" || event.event_type === "return_sale"),
  );
  if (sales.length === 0) return null;
  const amounts = sales.map((event) => historyNumber(event.amount));
  const numericAmounts = amounts.filter((amount): amount is number => amount !== null);
  if (numericAmounts.length !== amounts.length) return NOT_RECORDED;
  return formatKes(numericAmounts.reduce((total, amount) => total + amount, 0));
}

export function HistoryView({
  data,
  onRefresh,
}: {
  data: Dashboard;
  onRefresh: () => Promise<void>;
}) {
  const historyFn = useServerFn(getSimplifiedHistory);
  const exportFn = useServerFn(exportSimplifiedHistory);
  const returnFn = useServerFn(returnSale);
  const isMobile = useIsMobile();
  const [view, setView] = useState<HistoryView>("all");
  const [day, setDay] = useState(() => nairobiToday());
  const [month, setMonth] = useState(() => dateFromDay(nairobiToday()));
  const [calendarOpen, setCalendarOpen] = useState(false);
  const [page, setPage] = useState(1);
  const [refreshKey, setRefreshKey] = useState(0);
  const [result, setResult] = useState<HistoryResult | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const [message, setMessage] = useState("");
  const [exporting, setExporting] = useState(false);
  const [selectedEvent, setSelectedEvent] = useState<HistoryEvent | null>(null);
  const [returnTarget, setReturnTarget] = useState<Sale | null>(null);
  const [returnOperationId, setReturnOperationId] = useState("");
  const [returnBusy, setReturnBusy] = useState(false);

  const request = useMemo(() => ({ day, view, page, pageSize: 50 }), [day, page, view]);
  const requestKey = JSON.stringify(request);

  useEffect(() => {
    let cancelled = false;
    setLoading(true);
    setError("");
    void historyFn({ data: request })
      .then((value) => {
        if (!cancelled) setResult(value);
      })
      .catch((reason: unknown) => {
        if (!cancelled) {
          setResult(null);
          setError(errorMessage(reason, "Could not load History."));
        }
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
    // requestKey captures the day, view and page while the server function stays stable.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [requestKey, refreshKey, historyFn]);

  const groups = useMemo(
    () => historyGroups(result?.events ?? [], result?.shifts ?? []),
    [result?.events, result?.shifts],
  );
  const totalPages = Math.max(1, Math.ceil((result?.total ?? 0) / 50));
  const currentShift = data.shifts.find(
    (shift) => shift.user_id === data.user.id && shift.close_at === null,
  );

  function changeView(next: HistoryView) {
    setView(next);
    setPage(1);
    setSelectedEvent(null);
    setMessage("");
  }

  function chooseDay(date: Date | undefined) {
    if (!date) return;
    const nextDay = dayFromDate(date);
    setDay(nextDay);
    setMonth(dateFromDay(nextDay));
    setPage(1);
    setSelectedEvent(null);
    setCalendarOpen(false);
  }

  function selectedSale(): Sale | null {
    if (!selectedEvent) return null;
    const saleEvent = [selectedEvent, ...(selectedEvent.related_events ?? [])].find(
      (event) =>
        event &&
        event.event_type === "sale" &&
        event.source_table === "sales" &&
        !String(event.product_id ?? "").startsWith("_"),
    );
    if (!saleEvent) return null;
    return data.recentSales.find((sale) => String(sale.id) === String(saleEvent.source_id)) ?? null;
  }

  const returnTargetForDetail = selectedSale();
  const returnAction = returnTargetForDetail ? (
    <Button
      type="button"
      variant="outline"
      onClick={() => {
        setReturnOperationId(crypto.randomUUID());
        setReturnTarget(returnTargetForDetail);
      }}
    >
      <RotateCcw size={14} /> Return this sale
    </Button>
  ) : undefined;

  async function confirmReturn() {
    if (!returnTarget) return;
    const operationId = returnOperationId || crypto.randomUUID();
    setReturnOperationId(operationId);
    setReturnBusy(true);
    setError("");
    try {
      const execution = await runOffline(
        data,
        "return",
        {
          saleId: returnTarget.id,
          operationId,
          occurredAt: Date.now(),
          ...(currentShift ? { shiftId: currentShift.id } : {}),
        },
        returnFn,
      );
      setReturnTarget(null);
      setReturnOperationId("");
      if (execution.status === "synced") {
        await onRefresh();
        setRefreshKey((value) => value + 1);
      }
      setMessage(offlineResultMessage(execution, "Sale returned and stock restored."));
    } catch (reason) {
      setError(errorMessage(reason, "Could not return this sale."));
    } finally {
      setReturnBusy(false);
    }
  }

  async function exportCsv() {
    setExporting(true);
    setMessage("");
    setError("");
    try {
      const exported = await exportFn({ data: { day, view } });
      downloadCsv(exported.csv, day);
      setMessage(
        `${exported.exported.toLocaleString()} action${exported.exported === 1 ? "" : "s"} exported${exported.truncated ? " (first 10,000)" : ""}.`,
      );
    } catch (reason) {
      setError(errorMessage(reason, "Could not export History."));
    } finally {
      setExporting(false);
    }
  }

  return (
    <section className="simplified-history" aria-label="History">
      <div className="history-head">
        <div>
          <h2>History</h2>
          <p className="supporting-copy">
            Every recorded action, with sales and returns kept together. Times use Nairobi.
          </p>
        </div>
        <div className="button-row history-toolbar">
          <Popover open={calendarOpen} onOpenChange={setCalendarOpen}>
            <PopoverTrigger asChild>
              <Button
                type="button"
                variant="outline"
                size="sm"
                aria-label="Choose Nairobi history day"
              >
                <CalendarDays size={14} />
                {formatAuditDay(day)}
              </Button>
            </PopoverTrigger>
            <PopoverContent className="history-calendar-popover" align="end">
              <Calendar
                mode="single"
                captionLayout="dropdown"
                selected={dateFromDay(day)}
                month={month}
                onMonthChange={setMonth}
                onSelect={chooseDay}
                showOutsideDays
              />
              <p className="history-calendar-note">Africa/Nairobi · select a day</p>
            </PopoverContent>
          </Popover>
          <Button
            type="button"
            variant="outline"
            size="sm"
            disabled={exporting}
            onClick={() => void exportCsv()}
          >
            <ArrowDownToLine size={14} />
            {exporting ? "Exporting…" : "Export CSV"}
          </Button>
        </div>
      </div>

      <div className="history-tabs counter-tab" role="tablist" aria-label="History views">
        {views.map(([id, label]) => (
          <button
            key={id}
            type="button"
            role="tab"
            aria-selected={view === id}
            className={`counter-tab${view === id ? " active" : ""}`}
            onClick={() => changeView(id)}
          >
            {label}
          </button>
        ))}
      </div>

      {message && (
        <p className="inline-message mb-3" role="status">
          {message}
        </p>
      )}
      {error && (
        <p className="inline-message error mb-3" role="alert">
          {error}
        </p>
      )}

      {loading && !result ? (
        <EmptyNote>Loading History…</EmptyNote>
      ) : groups.length === 0 ? (
        <EmptyNote>
          {loading
            ? "Loading History…"
            : `No ${view === "all" ? "" : `${view} `}activity recorded for ${formatAuditDay(day)}.`}
        </EmptyNote>
      ) : (
        <div className="history-groups" aria-busy={loading}>
          {groups.map((group) => {
            const total = groupSalesTotal(group.events);
            return (
              <section className="sale-group history-group" key={group.key}>
                <div className="sale-day">
                  <span>{historyGroupTitle(group)}</span>
                  {total !== null && <strong>{total}</strong>}
                </div>
                <div className="data-list history-row-list">
                  {group.events.map((event) => (
                    <button
                      type="button"
                      className="history-row"
                      key={`${event.action_key ?? event.id}`}
                      onClick={() => setSelectedEvent(event)}
                      aria-label={`Open detail: ${historySentence(event)}`}
                    >
                      <span className="sale-time">{historyTimeLabel(event.occurred_at)}</span>
                      <span className="history-row-main">
                        <strong>{historySentence(event)}</strong>
                        <span>
                          {historyDayLabel(historyEventDay(event))}
                          {event.shift_id ? ` · Shift ${event.shift_id}` : ""}
                          {historyLateSync(event) === true
                            ? " · Late sync"
                            : historyLateSync(event) === null
                              ? " · Late sync Not recorded"
                              : ""}
                        </span>
                      </span>
                      <span className="history-row-amount">
                        {event.history_view === "sales" ? historyMoney(event.amount) : ""}
                      </span>
                      <ChevronRight size={16} aria-hidden="true" />
                    </button>
                  ))}
                </div>
              </section>
            );
          })}
        </div>
      )}

      {result && result.total > 50 && (
        <div className="history-pagination button-row" aria-label="History pages">
          <Button
            type="button"
            variant="outline"
            size="sm"
            disabled={page <= 1 || loading}
            onClick={() => {
              setPage((value) => Math.max(1, value - 1));
              setSelectedEvent(null);
            }}
          >
            <ChevronLeft size={14} /> Previous
          </Button>
          <span>
            Page {page} of {totalPages} · {result.total.toLocaleString()} actions
          </span>
          <Button
            type="button"
            variant="outline"
            size="sm"
            disabled={page >= totalPages || loading}
            onClick={() => {
              setPage((value) => value + 1);
              setSelectedEvent(null);
            }}
          >
            Next <ChevronRight size={14} />
          </Button>
        </div>
      )}

      {isMobile ? (
        <HistoryDetailSheet
          event={selectedEvent}
          result={
            result ?? {
              events: [],
              total: 0,
              page: 1,
              pageSize: 50,
              shifts: [],
              shiftDetails: [],
              snapshots: [],
            }
          }
          open={selectedEvent !== null}
          onOpenChange={(open) => !open && setSelectedEvent(null)}
          action={returnAction}
        />
      ) : (
        <HistoryDetailDialog
          event={selectedEvent}
          result={
            result ?? {
              events: [],
              total: 0,
              page: 1,
              pageSize: 50,
              shifts: [],
              shiftDetails: [],
              snapshots: [],
            }
          }
          open={selectedEvent !== null}
          onOpenChange={(open) => !open && setSelectedEvent(null)}
          action={returnAction}
        />
      )}

      <Dialog
        open={returnTarget !== null}
        onOpenChange={(open) => {
          if (!open) {
            setReturnTarget(null);
            setReturnOperationId("");
          }
        }}
      >
        <DialogContent className="max-w-sm">
          <DialogHeader>
            <DialogTitle>Return this sale?</DialogTitle>
          </DialogHeader>
          {returnTarget && (
            <div className="data-list">
              <div className="data-row">
                <div className="data-row-main">
                  <strong>
                    {data.drinks.find((drink) => drink.id === returnTarget.drink)?.name ??
                      returnTarget.drink}
                  </strong>
                  <span>
                    {returnTarget.size} × {returnTarget.qty} · {formatAuditTime(returnTarget.t)}
                  </span>
                </div>
                <strong className="sale-amount">{formatKes(Math.abs(returnTarget.price))}</strong>
              </div>
            </div>
          )}
          <p className="supporting-copy">
            The sale is reversed in History and its stock goes back on the shelf. This cannot be
            undone from here.
          </p>
          <DialogFooter>
            <Button
              type="button"
              variant="outline"
              onClick={() => {
                setReturnTarget(null);
                setReturnOperationId("");
              }}
            >
              Keep sale
            </Button>
            <Button
              type="button"
              variant="destructive"
              disabled={returnBusy}
              onClick={() => void confirmReturn()}
            >
              <RotateCcw size={14} />
              {returnBusy ? "Returning…" : "Return & restore stock"}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </section>
  );
}
