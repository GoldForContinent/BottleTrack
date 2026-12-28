import { useEffect, useMemo, useState, type FormEvent } from "react";
import { useServerFn } from "@tanstack/react-start";
import {
  ArrowDownToLine,
  CalendarDays,
  ChevronLeft,
  ChevronRight,
  Plus,
  RefreshCw,
} from "lucide-react";
import { Button } from "@/components/ui/button";
import { Calendar } from "@/components/ui/calendar";
import {
  Dialog,
  DialogContent,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import {
  nairobiDayBounds,
  nairobiDayKey,
  nairobiToday,
  formatAuditDay,
  formatAuditTime,
} from "@/lib/kaunta.audit";
import { runOffline, offlineResultMessage } from "@/lib/kaunta.offline.execution";
import {
  OWNER_MONEY_CATEGORIES,
  type MoneyAccount,
  type OwnerMoneyCategory,
} from "@/lib/kaunta.money";
import {
  exportOwnerMoney,
  getOwnerMoneyReport,
  recordOwnerMoney,
} from "@/lib/kaunta.owner-money.functions";
import {
  INCOMPLETE,
  NOT_AVAILABLE,
  NOT_RECORDED,
  formatReportValue,
  makeMoneyPeriod,
  periodLabel,
  shiftMoneyPeriod,
  type MoneyPeriodMode,
  type MoneyPeriodSelection,
  type OwnerMoneyReport,
  type ProfitLine,
  type ReportEntry,
  type ReportValue,
} from "@/lib/kaunta.owner-money";
import { formatKes } from "@/lib/kaunta.rules";
import { EmptyNote, Field, type Dashboard } from "./shared";

type MoneyTab = "profit" | "money";
type ExportFormat = "csv" | "pdf";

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

function downloadFile(fileName: string, contents: string, type: string) {
  const url = URL.createObjectURL(new Blob([contents], { type }));
  const anchor = document.createElement("a");
  anchor.href = url;
  anchor.download = fileName;
  anchor.click();
  URL.revokeObjectURL(url);
}

function valueText(value: ReportValue): string {
  return formatReportValue(value);
}

function signedValue(value: ReportValue, sign: "add" | "subtract" | "result"): string {
  if (value.status !== "available" || value.value === null) return value.status;
  const prefix =
    sign === "subtract" && value.value > 0 ? "−" : sign === "add" && value.value > 0 ? "+" : "";
  return `${prefix}${formatKes(value.value)}`;
}

function EntryList({ entries, line }: { entries: ReportEntry[]; line: ProfitLine }) {
  if (entries.length === 0) {
    return <EmptyNote>No individual entries were recorded for this calculated line.</EmptyNote>;
  }
  return (
    <div className="data-list owner-money-entry-list">
      {entries.map((entry) => (
        <div
          className={`data-row${entry.kind === "loss" || line.id === "losses" ? " owner-money-loss" : ""}`}
          key={entry.id}
        >
          <div className="data-row-main">
            <strong>{entry.label}</strong>
            <span>
              {formatAuditDay(nairobiDayKey(entry.occurredAt))} ·{" "}
              {formatAuditTime(entry.occurredAt)}
              {entry.note ? ` · ${entry.note}` : ""}
            </span>
          </div>
          <div className="data-row-side">
            <strong>
              {entry.status === "available" && entry.amount !== null
                ? formatKes(entry.amount)
                : entry.status}
            </strong>
            {entry.status !== "available" && (
              <span className="status-chip warn">{entry.status}</span>
            )}
          </div>
        </div>
      ))}
    </div>
  );
}

function ProfitLineList({
  lines,
  onOpen,
}: {
  lines: ProfitLine[];
  onOpen: (line: ProfitLine) => void;
}) {
  return (
    <div className="owner-money-profit-lines">
      {lines.map((line) => {
        const value: ReportValue = { value: line.amount, status: line.status };
        return (
          <button
            type="button"
            className={`owner-money-profit-line${line.id === "losses" ? " owner-money-loss" : ""}${line.sign === "result" ? " owner-money-result-line" : ""}`}
            key={line.id}
            onClick={() => onOpen(line)}
            aria-label={`Open entries for ${line.label}`}
          >
            <span>
              <strong>{line.label}</strong>
              {line.detail && <small>{line.detail}</small>}
            </span>
            <span className="owner-money-line-value">
              <strong>{signedValue(value, line.sign)}</strong>
              <ChevronRight size={15} aria-hidden="true" />
            </span>
          </button>
        );
      })}
    </div>
  );
}

function AccountCard({ report }: { report: OwnerMoneyReport["money"]["accounts"][number] }) {
  return (
    <section className="owner-money-account-card">
      <div className="owner-money-account-head">
        <h3>{report.label}</h3>
        <strong>{formatKes(report.closing)}</strong>
      </div>
      <p className="metric-note">Closing balance</p>
      <div className="owner-money-account-totals">
        <span>
          Opening <strong>{formatKes(report.opening)}</strong>
        </span>
        <span>
          In <strong>{formatKes(report.in)}</strong>
        </span>
        <span>
          Out <strong>{formatKes(report.out)}</strong>
        </span>
      </div>
      <details className="owner-money-details">
        <summary>Money categories</summary>
        <div className="owner-money-category-list">
          {report.categories.map((category) => (
            <div className="owner-money-category-row" key={category.category}>
              <span>{category.category}</span>
              <span>
                In {formatKes(category.in)} · Out {formatKes(category.out)} · Net{" "}
                {formatKes(category.net)}
              </span>
            </div>
          ))}
        </div>
      </details>
    </section>
  );
}

function ShiftCard({ shift }: { shift: OwnerMoneyReport["money"]["shifts"][number] }) {
  return (
    <section className="owner-money-shift-card">
      <div className="owner-money-account-head">
        <h3>{shift.name}</h3>
        <span className="metric-note">
          {formatAuditDay(nairobiDayKey(shift.openAt))} · {formatAuditTime(shift.openAt)}
        </span>
      </div>
      <div className="owner-money-shift-head" aria-hidden="true">
        <span>Account</span>
        <span>Expected</span>
        <span>Counted</span>
        <span>Difference</span>
      </div>
      {(["cash", "mpesa", "debt"] as const).map((account) => (
        <div className="owner-money-shift-row" key={account}>
          <strong>{account === "cash" ? "Cash" : account === "mpesa" ? "M-Pesa" : "Debt"}</strong>
          <span>{valueText(shift[account].expected)}</span>
          <span>{valueText(shift[account].counted)}</span>
          <span
            className={
              shift[account].difference.status === "available" &&
              (shift[account].difference.value ?? 0) < 0
                ? "neg"
                : ""
            }
          >
            {valueText(shift[account].difference)}
          </span>
        </div>
      ))}
      {shift.closeAt === null && (
        <p className="metric-note">Shift is still open; counted values may be Not recorded.</p>
      )}
    </section>
  );
}

function RecordMoneyDialog({
  open,
  onOpenChange,
  data,
  onRecorded,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  data: Dashboard;
  onRecorded: () => Promise<void>;
}) {
  const recordFn = useServerFn(recordOwnerMoney);
  const [category, setCategory] = useState<OwnerMoneyCategory>("Wages");
  const [account, setAccount] = useState<MoneyAccount>("cash");
  const [counterAccount, setCounterAccount] = useState<MoneyAccount>("mpesa");
  const [amount, setAmount] = useState("");
  const [note, setNote] = useState("");
  const [frequency, setFrequency] = useState<"once" | "monthly">("once");
  const [operationId, setOperationId] = useState("");
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState("");
  const currentShift = data.shifts.find(
    (shift) => shift.user_id === data.user.id && shift.close_at === null,
  );

  useEffect(() => {
    if (open) {
      setOperationId(crypto.randomUUID());
      setMessage("");
    }
  }, [open]);

  function changeCategory(value: string) {
    const next = value as OwnerMoneyCategory;
    setCategory(next);
    setFrequency("once");
    if (next === "Cash added") setAccount("cash");
    if (next === "M-Pesa charges") setAccount("mpesa");
  }

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const value = Number(amount);
    if (!Number.isInteger(value) || value <= 0) {
      setMessage("Enter a whole amount greater than zero.");
      return;
    }
    if (!note.trim()) {
      setMessage("Add a note so the movement can be reviewed.");
      return;
    }
    if (category === "Moved between cash and M-Pesa" && counterAccount === account) {
      setMessage("Choose a different destination account.");
      return;
    }
    setBusy(true);
    setMessage("");
    try {
      const execution = await runOffline(
        data,
        "money",
        {
          ownerMoney: true,
          category,
          account:
            category === "Cash added" ? "cash" : category === "M-Pesa charges" ? "mpesa" : account,
          counterAccount: category === "Moved between cash and M-Pesa" ? counterAccount : undefined,
          amount: value,
          note: note.trim(),
          occurredAt: Date.now(),
          shiftId: currentShift?.id,
          operationId: operationId || crypto.randomUUID(),
          frequency,
        },
        recordFn,
      );
      setAmount("");
      setNote("");
      setFrequency("once");
      setOperationId(crypto.randomUUID());
      setMessage(offlineResultMessage(execution, "Money movement recorded."));
      if (execution.status === "synced") await onRecorded();
    } catch (reason) {
      setMessage(errorMessage(reason, "Could not record the money movement."));
    } finally {
      setBusy(false);
    }
  }

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-w-md owner-money-record-dialog">
        <DialogHeader>
          <DialogTitle>Record money</DialogTitle>
        </DialogHeader>
        <p className="supporting-copy">
          Monthly bills are allocated across Nairobi days for profit only; no fake daily Cash or
          M-Pesa movements are created.
        </p>
        <form className="form-fields" onSubmit={submit}>
          <Field label="Category">
            <Select value={category} onValueChange={changeCategory}>
              <SelectTrigger aria-label="Money category">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                {OWNER_MONEY_CATEGORIES.map((item) => (
                  <SelectItem key={item} value={item}>
                    {item}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </Field>
          {category !== "Cash added" && category !== "M-Pesa charges" && (
            <Field label={category === "Moved between cash and M-Pesa" ? "From" : "Account"}>
              <Select value={account} onValueChange={(value) => setAccount(value as MoneyAccount)}>
                <SelectTrigger aria-label="Money account">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="cash">Cash</SelectItem>
                  <SelectItem value="mpesa">M-Pesa</SelectItem>
                </SelectContent>
              </Select>
            </Field>
          )}
          {category === "Moved between cash and M-Pesa" && (
            <Field label="To">
              <Select
                value={counterAccount}
                onValueChange={(value) => setCounterAccount(value as MoneyAccount)}
              >
                <SelectTrigger aria-label="Destination account">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="cash">Cash</SelectItem>
                  <SelectItem value="mpesa">M-Pesa</SelectItem>
                </SelectContent>
              </Select>
            </Field>
          )}
          {category === "Bills" && (
            <Field label="Frequency">
              <Select
                value={frequency}
                onValueChange={(value) => setFrequency(value as "once" | "monthly")}
              >
                <SelectTrigger aria-label="Bill frequency">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="once">Once</SelectItem>
                  <SelectItem value="monthly">Monthly</SelectItem>
                </SelectContent>
              </Select>
            </Field>
          )}
          <Field label="Amount · KES">
            <Input
              type="number"
              min="1"
              step="1"
              inputMode="numeric"
              required
              value={amount}
              onChange={(event) => setAmount(event.target.value)}
            />
          </Field>
          <Field label="Note">
            <Input
              required
              maxLength={300}
              value={note}
              placeholder="What was this for?"
              onChange={(event) => setNote(event.target.value)}
            />
          </Field>
          <DialogFooter>
            <Button type="submit" disabled={busy}>
              {busy ? "Saving…" : "Record movement"}
            </Button>
            <Button type="button" variant="outline" onClick={() => onOpenChange(false)}>
              Close
            </Button>
          </DialogFooter>
          {message && (
            <p className="inline-message" role="status">
              {message}
            </p>
          )}
        </form>
      </DialogContent>
    </Dialog>
  );
}

export function OwnerMoneyPanel({
  data,
  onRefresh,
  onAddPrices,
}: {
  data: Dashboard;
  onRefresh: () => Promise<void>;
  onAddPrices: () => void;
}) {
  const reportFn = useServerFn(getOwnerMoneyReport);
  const exportFn = useServerFn(exportOwnerMoney);
  const [selection, setSelection] = useState<MoneyPeriodSelection>(() =>
    makeMoneyPeriod("day", nairobiToday()),
  );
  const [tab, setTab] = useState<MoneyTab>("profit");
  const [report, setReport] = useState<OwnerMoneyReport | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const [message, setMessage] = useState("");
  const [refreshKey, setRefreshKey] = useState(0);
  const [calendarOpen, setCalendarOpen] = useState(false);
  const [selectedLine, setSelectedLine] = useState<ProfitLine | null>(null);
  const [recordOpen, setRecordOpen] = useState(false);
  const [exporting, setExporting] = useState<ExportFormat | null>(null);

  const request = useMemo(
    () => ({
      from: selection.from,
      until: selection.until,
      previousFrom: selection.previousFrom,
      previousUntil: selection.previousUntil,
    }),
    [selection],
  );
  const requestKey = JSON.stringify(request);

  useEffect(() => {
    let cancelled = false;
    setLoading(true);
    setError("");
    void reportFn({ data: request })
      .then((value) => {
        if (!cancelled) setReport(value);
      })
      .catch((reason: unknown) => {
        if (!cancelled) {
          setReport(null);
          setError(errorMessage(reason, "Could not load Owner Money."));
        }
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
    // The serialized request captures every period boundary.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [requestKey, refreshKey, reportFn]);

  function chooseMode(mode: MoneyPeriodMode) {
    setSelection((current) => {
      const customFrom = mode === "custom" ? nairobiDayKey(current.from) : current.customFrom;
      const customTo = mode === "custom" ? nairobiDayKey(current.until - 1) : current.customTo;
      return makeMoneyPeriod(mode, current.anchorDay, customFrom, customTo);
    });
  }

  function chooseDay(date: Date | undefined) {
    if (!date) return;
    const day = dayFromDate(date);
    setSelection((current) =>
      makeMoneyPeriod(
        current.mode,
        day,
        current.mode === "custom" ? day : current.customFrom,
        current.mode === "custom" ? day : current.customTo,
      ),
    );
    setCalendarOpen(false);
  }

  function changeCustom(which: "from" | "to", day: string) {
    if (!nairobiDayBounds(day)) return;
    setSelection((current) => {
      const from = which === "from" ? day : current.customFrom;
      const to = which === "to" ? day : current.customTo;
      return makeMoneyPeriod("custom", current.anchorDay, from, to);
    });
  }

  async function exportReport(format: ExportFormat) {
    setExporting(format);
    setError("");
    setMessage("");
    try {
      const result = await exportFn({ data: { ...request, format } });
      if (format === "csv" && "csv" in result) {
        downloadFile(result.fileName, result.csv, "text/csv;charset=utf-8");
      } else if ("pdf" in result) {
        downloadFile(result.fileName, result.pdf, "application/pdf");
      }
      setMessage(`${format === "csv" ? "CSV" : "PDF"} exported from the same report figures.`);
    } catch (reason) {
      setError(errorMessage(reason, `Could not export ${format.toUpperCase()}.`));
    } finally {
      setExporting(null);
    }
  }

  const available = report?.availability === "available";
  const profit = report?.profit;
  const realLine = profit?.lines.find((line) => line.id === "real");

  return (
    <section className="owner-money" aria-label="Owner Money">
      <div className="owner-money-head">
        <div>
          <h2>Money</h2>
          <p className="supporting-copy">
            One server-reported view of profit, cash, debt and stock. Times use Nairobi.
          </p>
        </div>
        <div className="button-row owner-money-toolbar">
          <Button type="button" variant="outline" size="sm" onClick={() => setRecordOpen(true)}>
            <Plus size={14} /> Record money
          </Button>
          <Button
            type="button"
            variant="ghost"
            size="sm"
            disabled={loading || exporting !== null}
            onClick={() => setRefreshKey((value) => value + 1)}
          >
            <RefreshCw size={14} /> Refresh
          </Button>
        </div>
      </div>

      <div className="owner-money-date-bar" aria-label="Report date controls">
        <Button
          type="button"
          variant="outline"
          size="sm"
          aria-label="Previous period"
          onClick={() => setSelection((current) => shiftMoneyPeriod(current, -1))}
        >
          <ChevronLeft size={15} /> Previous
        </Button>
        <Popover open={calendarOpen} onOpenChange={setCalendarOpen}>
          <PopoverTrigger asChild>
            <Button type="button" variant="outline" size="sm" aria-label="Choose report date">
              <CalendarDays size={14} /> {periodLabel(selection)}
            </Button>
          </PopoverTrigger>
          <PopoverContent className="history-calendar-popover" align="center">
            <Calendar
              mode="single"
              captionLayout="dropdown"
              selected={dateFromDay(selection.anchorDay)}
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
          aria-label="Next period"
          onClick={() => setSelection((current) => shiftMoneyPeriod(current, 1))}
        >
          Next <ChevronRight size={15} />
        </Button>
      </div>
      <div className="owner-money-mode-bar" role="tablist" aria-label="Report period type">
        {(["day", "week", "month", "custom"] as const).map((mode) => (
          <button
            type="button"
            role="tab"
            aria-selected={selection.mode === mode}
            className={`counter-tab${selection.mode === mode ? " active" : ""}`}
            key={mode}
            onClick={() => chooseMode(mode)}
          >
            {mode === "day"
              ? "Day"
              : mode === "week"
                ? "Week"
                : mode === "month"
                  ? "Month"
                  : "Custom"}
          </button>
        ))}
      </div>
      {selection.mode === "custom" && (
        <div className="owner-money-custom-range">
          <Field label="Custom from">
            <Input
              type="date"
              value={selection.customFrom}
              onChange={(event) => changeCustom("from", event.target.value)}
            />
          </Field>
          <Field label="Custom to">
            <Input
              type="date"
              value={selection.customTo}
              onChange={(event) => changeCustom("to", event.target.value)}
            />
          </Field>
        </div>
      )}

      <div className="owner-money-export-bar">
        <span>CSV and PDF use these exact server figures.</span>
        <div className="button-row">
          <Button
            type="button"
            variant="outline"
            size="sm"
            disabled={loading || exporting !== null}
            onClick={() => void exportReport("csv")}
          >
            <ArrowDownToLine size={14} />
            {exporting === "csv" ? "Exporting…" : "CSV"}
          </Button>
          <Button
            type="button"
            variant="outline"
            size="sm"
            disabled={loading || exporting !== null}
            onClick={() => void exportReport("pdf")}
          >
            <ArrowDownToLine size={14} />
            {exporting === "pdf" ? "Exporting…" : "PDF"}
          </Button>
        </div>
      </div>

      {message && (
        <p className="inline-message success" role="status">
          {message}
        </p>
      )}
      {error && (
        <p className="inline-message error" role="alert">
          {error}
        </p>
      )}
      {loading && !report && <EmptyNote>Loading Money…</EmptyNote>}
      {report && !available && <EmptyNote>{NOT_AVAILABLE}</EmptyNote>}

      {available && report && profit && (
        <>
          {report.partial && (
            <p className="owner-money-warning-text" role="status">
              {NOT_AVAILABLE} before the opening count; later figures are shown.
            </p>
          )}
          <div
            className="owner-money-tabs counter-tab"
            role="tablist"
            aria-label="Owner Money views"
          >
            <button
              type="button"
              role="tab"
              aria-selected={tab === "profit"}
              className={`counter-tab${tab === "profit" ? " active" : ""}`}
              onClick={() => setTab("profit")}
            >
              DID I MAKE MONEY?
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={tab === "money"}
              className={`counter-tab${tab === "money" ? " active" : ""}`}
              onClick={() => setTab("money")}
            >
              WHERE IS MY MONEY?
            </button>
          </div>
          <div aria-busy={loading}>
            {tab === "profit" ? (
              <div role="tabpanel" className="owner-money-tab-panel">
                <section className="owner-money-real-card">
                  <p className="metric-label">
                    Real profit {profit.beforeTax ? "· before tax" : ""}
                  </p>
                  <strong className="owner-money-real-value">{valueText(profit.real)}</strong>
                  <p>
                    Previous period:{" "}
                    <strong>
                      {valueText(profit.previousReal ?? { value: null, status: NOT_AVAILABLE })}
                    </strong>
                  </p>
                  <p>
                    Compared with previous period:{" "}
                    <strong>
                      {valueText(profit.comparison ?? { value: null, status: NOT_AVAILABLE })}
                    </strong>
                  </p>
                  {realLine && (
                    <button
                      type="button"
                      className="owner-money-text-button"
                      onClick={() => setSelectedLine(realLine)}
                    >
                      Open Real profit entries
                    </button>
                  )}
                </section>
                {profit.missingPrices.length > 0 && (
                  <div className="banner-line banner-danger owner-money-warning">
                    <span>
                      Profit is Incomplete because buying prices or historical costs are missing.
                    </span>
                    <Button type="button" size="sm" variant="outline" onClick={onAddPrices}>
                      Add prices
                    </Button>
                  </div>
                )}
                <ProfitLineList lines={profit.lines} onOpen={setSelectedLine} />
                <div className="owner-money-sales-breakdown">
                  <span>
                    Cash <strong>{formatKes(profit.sales.cash)}</strong>
                  </span>
                  <span>
                    M-Pesa <strong>{formatKes(profit.sales.mpesa)}</strong>
                  </span>
                  <span>
                    Credit <strong>{formatKes(profit.sales.credit)}</strong>
                  </span>
                  <span>
                    Less returns <strong>{formatKes(profit.sales.returns)}</strong>
                  </span>
                </div>
                <div className="owner-money-notes">
                  <p>
                    <strong>Equipment bought</strong> {valueText(profit.equipmentBought)} is
                    excluded from daily profit. Equipment wear is not included.
                  </p>
                  <p>
                    <strong>Loan repayments</strong> {valueText(profit.loanRepayments)} are not loan
                    interest.
                  </p>
                  {profit.beforeTax && (
                    <p>No tax or loan interest recorded; Real profit is before tax.</p>
                  )}
                </div>
                {profit.missingPrices.length > 0 && (
                  <details className="owner-money-details">
                    <summary>
                      Add prices · {profit.missingPrices.length} item
                      {profit.missingPrices.length === 1 ? "" : "s"}
                    </summary>
                    <div className="data-list">
                      {profit.missingPrices.map((item) => (
                        <div className="data-row" key={`${item.productId}-${item.reason}`}>
                          <div className="data-row-main">
                            <strong>{item.productName}</strong>
                            <span>
                              {item.reason} · {item.count}
                            </span>
                          </div>
                        </div>
                      ))}
                    </div>
                  </details>
                )}
              </div>
            ) : (
              <div role="tabpanel" className="owner-money-tab-panel">
                <div className="owner-money-as-at">
                  <strong>
                    Balances as at {formatAuditDay(nairobiDayKey(report.asOf))} ·{" "}
                    {formatAuditTime(report.asOf)}
                  </strong>
                  <p>
                    Past periods use period-end values; an unfinished period uses now. Missing
                    history is labeled Not recorded.
                  </p>
                </div>
                <div className="owner-money-account-grid">
                  {report.money.accounts.map((account) => (
                    <AccountCard key={account.id} report={account} />
                  ))}
                </div>
                {report.money.accounts.length === 0 && <EmptyNote>{NOT_AVAILABLE}</EmptyNote>}
                <section className="owner-money-section">
                  <h3>Shift reconciliation</h3>
                  {report.money.shifts.length === 0 ? (
                    <EmptyNote>{NOT_RECORDED}</EmptyNote>
                  ) : (
                    report.money.shifts.map((shift) => <ShiftCard key={shift.id} shift={shift} />)
                  )}
                </section>
                <section className="owner-money-section">
                  <h3>Customers owed to you</h3>
                  <p className="owner-money-balance-total">
                    Total:{" "}
                    <strong>
                      {report.money.debt.status === "available"
                        ? formatKes(report.money.debt.value ?? 0)
                        : report.money.debt.status}
                    </strong>
                  </p>
                  {report.money.debt.items.length > 0 && (
                    <div className="data-list">
                      {report.money.debt.items.map((item) => (
                        <div className="data-row" key={item.customerName}>
                          <div className="data-row-main">
                            <strong>{item.customerName}</strong>
                          </div>
                          <strong>{valueText(item.balance)}</strong>
                        </div>
                      ))}
                    </div>
                  )}
                </section>
                <section className="owner-money-section">
                  <h3>Stock value at cost</h3>
                  <p className="owner-money-balance-total">
                    Total:{" "}
                    <strong>
                      {report.money.stock.status === "available"
                        ? formatKes(report.money.stock.value ?? 0)
                        : report.money.stock.status}
                    </strong>
                  </p>
                  {report.money.stock.status === INCOMPLETE && (
                    <p className="owner-money-warning-text">
                      Incomplete — these items have no recorded historical cost:
                    </p>
                  )}
                  {report.money.stock.items.length > 0 && (
                    <details className="owner-money-details">
                      <summary>Stock items</summary>
                      <div className="data-list">
                        {report.money.stock.items
                          .filter(
                            (item) => (item.quantity ?? 0) > 0 || item.value.status !== "available",
                          )
                          .map((item) => (
                            <div className="data-row" key={item.productId}>
                              <div className="data-row-main">
                                <strong>{item.productName}</strong>
                                <span>
                                  Quantity {item.quantity === null ? NOT_RECORDED : item.quantity} ·
                                  unit cost{" "}
                                  {item.unitCost === null || item.unitCost <= 0
                                    ? NOT_RECORDED
                                    : formatKes(item.unitCost)}
                                </span>
                              </div>
                              <strong
                                className={
                                  item.value.status === INCOMPLETE ? "owner-money-warning-text" : ""
                                }
                              >
                                {valueText(item.value)}
                              </strong>
                            </div>
                          ))}
                      </div>
                    </details>
                  )}
                </section>
                <section className="owner-money-section">
                  <h3>Top 5 products by profit</h3>
                  <p className="metric-note">
                    Ranked by profit, not sales. Owner consumption is excluded.
                  </p>
                  {report.topProducts.length === 0 ? (
                    <EmptyNote>{NOT_RECORDED}</EmptyNote>
                  ) : (
                    <div className="data-list">
                      {report.topProducts.map((product, index) => (
                        <div className="data-row" key={product.productId}>
                          <div className="data-row-main">
                            <strong>
                              {index + 1}. {product.productName}
                            </strong>
                            <span>
                              Sales {formatKes(product.sales)} · COGS {formatKes(product.cogs)}
                            </span>
                          </div>
                          <strong
                            className={
                              product.profit.status === INCOMPLETE ? "owner-money-warning-text" : ""
                            }
                          >
                            {valueText(product.profit)}
                          </strong>
                        </div>
                      ))}
                    </div>
                  )}
                </section>
              </div>
            )}
          </div>
        </>
      )}

      <Dialog open={selectedLine !== null} onOpenChange={(open) => !open && setSelectedLine(null)}>
        <DialogContent className="max-w-lg owner-money-entry-dialog">
          <DialogHeader>
            <DialogTitle>{selectedLine?.label}</DialogTitle>
          </DialogHeader>
          {selectedLine && (
            <>
              <p className="owner-money-dialog-value">
                {signedValue(
                  { value: selectedLine.amount, status: selectedLine.status },
                  selectedLine.sign,
                )}
              </p>
              {selectedLine.detail && <p className="supporting-copy">{selectedLine.detail}</p>}
              <EntryList entries={selectedLine.entries} line={selectedLine} />
            </>
          )}
        </DialogContent>
      </Dialog>
      <RecordMoneyDialog
        open={recordOpen}
        onOpenChange={setRecordOpen}
        data={data}
        onRecorded={async () => {
          await onRefresh();
          setRefreshKey((value) => value + 1);
        }}
      />
    </section>
  );
}
