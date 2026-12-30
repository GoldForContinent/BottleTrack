import { useEffect, useMemo, useState, type FormEvent } from "react";
import { useServerFn } from "@tanstack/react-start";
import { ArrowDownToLine, CalendarDays, MessageSquareText, Search } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import {
  addShiftDisputeNote,
  exportAuditHistory,
  getAuditHistory,
} from "@/lib/kaunta.audit.functions";
import {
  auditEventDetail,
  auditEventLabel,
  formatAuditDay,
  formatAuditTime,
  nairobiDayBounds,
  nairobiDayKey,
  nairobiToday,
  type AuditEvent,
  type AuditHistoryFilters,
  type AuditHistoryResult,
} from "@/lib/kaunta.audit";
import type { Dashboard } from "./shared";
import { EmptyNote, Field } from "./shared";

const categories: Array<[string, string]> = [
  ["all", "All"],
  ["sales", "Sales"],
  ["money", "Money"],
  ["stock", "Stock"],
  ["shifts", "Shifts"],
  ["product", "Products"],
];

function downloadCsv(csv: string) {
  const blob = new Blob([csv], { type: "text/csv;charset=utf-8" });
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement("a");
  anchor.href = url;
  anchor.download = `mykaunta-audit-${nairobiToday()}.csv`;
  anchor.click();
  URL.revokeObjectURL(url);
}

/** Server-backed audit view. The legacy Sales/Activity tabs remain available
 * for pre-migration rows; this tab never fabricates events for older history. */
export function AuditHistoryPanel({ data }: { data: Dashboard }) {
  const historyFn = useServerFn(getAuditHistory);
  const exportFn = useServerFn(exportAuditHistory);
  const noteFn = useServerFn(addShiftDisputeNote);
  const [day, setDay] = useState("");
  const [category, setCategory] = useState("all");
  const [staffId, setStaffId] = useState("");
  const [productId, setProductId] = useState("");
  const [shiftId, setShiftId] = useState("");
  const [searchInput, setSearchInput] = useState("");
  const [search, setSearch] = useState("");
  const [page, setPage] = useState(1);
  const [refreshKey, setRefreshKey] = useState(0);
  const [result, setResult] = useState<AuditHistoryResult | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const [message, setMessage] = useState("");
  const [exporting, setExporting] = useState(false);
  const [note, setNote] = useState("");
  const [noteDate, setNoteDate] = useState(nairobiToday());
  const [noteBusy, setNoteBusy] = useState(false);

  const request = useMemo(() => {
    const bounds = !shiftId && day ? nairobiDayBounds(day) : null;
    if (!shiftId && day && !bounds) return null;
    const filters: AuditHistoryFilters = {
      ...(bounds ? bounds : {}),
      ...(shiftId ? { shiftId } : {}),
      category,
      ...(staffId ? { staffId } : {}),
      ...(productId ? { productId } : {}),
      ...(search ? { search } : {}),
      page,
      pageSize: 50,
    };
    return filters;
  }, [category, day, page, productId, search, shiftId, staffId]);
  const requestKey = JSON.stringify(request);

  useEffect(() => {
    if (!request) {
      setError("Choose a valid Nairobi calendar day.");
      setLoading(false);
      return;
    }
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
          setError(reason instanceof Error ? reason.message : "Could not load audit history.");
        }
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
    // requestKey captures every filter while keeping the server function stable.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [requestKey, refreshKey, historyFn]);

  function changeFilter(setter: (value: string) => void, value: string) {
    setter(value);
    setPage(1);
    setMessage("");
  }

  const staffOptions = useMemo(() => {
    if (result?.staff.length) return result.staff;
    return (data.staff ?? []).map((person) => ({
      id: person.id,
      name: person.full_name || person.id,
      role: "staff",
    }));
  }, [data.staff, result?.staff]);
  const productOptions = useMemo(() => {
    if (result?.products.length) return result.products;
    return data.drinks.map((drink) => ({ id: drink.id, name: drink.name }));
  }, [data.drinks, result?.products]);
  const shiftOptions = useMemo(() => {
    if (result?.shifts.length) return result.shifts;
    return data.shifts.map((shift) => ({
      id: shift.id,
      userName: shift.user_name || "Team member",
      openAt: shift.open_at,
    }));
  }, [data.shifts, result?.shifts]);

  const groups = useMemo(() => {
    const map = new Map<string, AuditEvent[]>();
    for (const event of result?.events ?? []) {
      const key = nairobiDayKey(event.occurred_at);
      map.set(key, [...(map.get(key) ?? []), event]);
    }
    return [...map.entries()];
  }, [result?.events]);
  const dayTotals = useMemo(
    () => new Map((result?.days ?? []).map((entry) => [entry.date, Number(entry.salesTotal)])),
    [result?.days],
  );
  const totalPages = Math.max(1, Math.ceil((result?.total ?? 0) / 50));

  function exportFilters(): AuditHistoryFilters {
    const bounds = !shiftId && day ? nairobiDayBounds(day) : null;
    return {
      ...(bounds ? bounds : {}),
      ...(shiftId ? { shiftId } : {}),
      category,
      ...(staffId ? { staffId } : {}),
      ...(productId ? { productId } : {}),
      ...(search ? { search } : {}),
    };
  }

  async function exportCsv() {
    if (!request) return;
    setExporting(true);
    setMessage("");
    setError("");
    try {
      const exported = await exportFn({ data: exportFilters() });
      downloadCsv(exported.csv);
      setMessage(
        `${exported.exported.toLocaleString()} audit event${exported.exported === 1 ? "" : "s"} exported${exported.truncated ? " (first 10,000)" : ""}.`,
      );
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : "Could not export audit history.");
    } finally {
      setExporting(false);
    }
  }

  async function submitNote(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!result?.shift || !note.trim()) return;
    setNoteBusy(true);
    setError("");
    setMessage("");
    try {
      await noteFn({ data: { shiftId: result.shift.id, noteDate, note: note.trim() } });
      setNote("");
      setMessage("Dispute note added without changing the shift figures.");
      setRefreshKey((value) => value + 1);
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : "Could not add the dispute note.");
    } finally {
      setNoteBusy(false);
    }
  }

  return (
    <section className="audit-history" aria-label="Audit history">
      <div className="history-head">
        <div>
          <h2>Audit history</h2>
          <p className="supporting-copy">
            New product, stock, money and shift events, grouped by Nairobi business day.
          </p>
        </div>
        <div className="button-row">
          <Button
            type="button"
            variant="outline"
            size="sm"
            onClick={() => changeFilter(setDay, nairobiToday())}
          >
            <CalendarDays size={14} /> Today
          </Button>
          <Button
            type="button"
            variant="outline"
            size="sm"
            onClick={() => changeFilter(setDay, "")}
          >
            All days
          </Button>
          <Button
            type="button"
            variant="outline"
            size="sm"
            disabled={exporting || !request}
            onClick={() => void exportCsv()}
          >
            <ArrowDownToLine size={14} /> {exporting ? "Exporting…" : "Export CSV"}
          </Button>
        </div>
      </div>

      <div className="audit-filters">
        <Field label="Nairobi day">
          <Input
            type="date"
            aria-label="Audit day"
            value={day}
            onChange={(event) => changeFilter(setDay, event.target.value)}
          />
        </Field>
        <Field label="Category">
          <select
            aria-label="Audit category"
            value={category}
            onChange={(event) => changeFilter(setCategory, event.target.value)}
          >
            {categories.map(([id, label]) => (
              <option key={id} value={id}>
                {label}
              </option>
            ))}
          </select>
        </Field>
        <Field label="Team member">
          <select
            aria-label="Audit team member"
            value={staffId}
            onChange={(event) => changeFilter(setStaffId, event.target.value)}
          >
            <option value="">Everyone</option>
            {staffOptions.map((person) => (
              <option key={person.id} value={person.id}>
                {person.name}
              </option>
            ))}
          </select>
        </Field>
        <Field label="Product">
          <select
            aria-label="Audit product"
            value={productId}
            onChange={(event) => changeFilter(setProductId, event.target.value)}
          >
            <option value="">All products</option>
            {productOptions.map((product) => (
              <option key={product.id} value={product.id}>
                {product.name}
              </option>
            ))}
          </select>
        </Field>
        <Field label="Shift">
          <select
            aria-label="Audit shift"
            value={shiftId}
            onChange={(event) => changeFilter(setShiftId, event.target.value)}
          >
            <option value="">All shifts</option>
            {shiftOptions.map((shift) => (
              <option key={shift.id} value={shift.id}>
                {shift.userName} · {formatAuditTime(shift.openAt)}
              </option>
            ))}
          </select>
        </Field>
        <Field label="Search">
          <form
            className="row"
            onSubmit={(event) => {
              event.preventDefault();
              changeFilter(setSearch, searchInput.trim());
            }}
          >
            <Input
              value={searchInput}
              onChange={(event) => setSearchInput(event.target.value)}
              aria-label="Audit search"
              placeholder="Product, reason or person"
              maxLength={120}
            />
            <Button type="submit" variant="outline" size="sm" aria-label="Apply audit search">
              <Search size={14} />
            </Button>
          </form>
        </Field>
      </div>

      {message && (
        <p className="inline-message mb-3" role="status">
          {message}
        </p>
      )}
      {error && (
        <p className="inline-message mb-3" role="alert">
          {error}
        </p>
      )}

      {result?.shift && (
        <div className="section-block audit-shift-detail">
          <div className="section-head">
            <div>
              <h3>Shift · {result.shift.userName}</h3>
              <p>
                {formatAuditDay(nairobiDayKey(result.shift.openAt))} ·{" "}
                {formatAuditTime(result.shift.openAt)}
                {result.shift.closeAt ? ` – ${formatAuditTime(result.shift.closeAt)}` : " · open"}
              </p>
            </div>
            <Button
              type="button"
              variant="ghost"
              size="sm"
              onClick={() => changeFilter(setShiftId, "")}
            >
              Close shift view
            </Button>
          </div>
          <div className="data-list">
            <div className="data-row">
              <span>Sales total</span>
              <strong>KES {Number(result.shift.salesTotal ?? 0).toLocaleString("en-KE")}</strong>
            </div>
            <div className="data-row">
              <span>Status</span>
              <strong>{result.shift.status ?? "counted"}</strong>
            </div>
            <div className="data-row">
              <span>Counted cash / M-Pesa / debt</span>
              <strong>
                {Number(result.shift.closeCash ?? 0).toLocaleString()} /{" "}
                {Number(result.shift.closeMpesa ?? 0).toLocaleString()} /{" "}
                {Number(result.shift.closeDeni ?? 0).toLocaleString()}
              </strong>
            </div>
          </div>
          {result.notes.length > 0 && (
            <div className="audit-notes">
              <h4>Dispute notes</h4>
              {result.notes.map((entry) => (
                <p key={entry.id}>
                  <strong>
                    {entry.noteDate} · {entry.authorName}
                  </strong>
                  <br />
                  {entry.note}
                </p>
              ))}
            </div>
          )}
          <form className="audit-note-form" onSubmit={(event) => void submitNote(event)}>
            <Field label="Dispute note date">
              <Input
                type="date"
                aria-label="Dispute note date"
                value={noteDate}
                onChange={(event) => setNoteDate(event.target.value)}
                required
              />
            </Field>
            <Field label="Dispute note">
              <Input
                value={note}
                onChange={(event) => setNote(event.target.value)}
                aria-label="Dispute note"
                required
                maxLength={1000}
                placeholder="What needs review?"
              />
            </Field>
            <Button type="submit" disabled={noteBusy || !note.trim()}>
              <MessageSquareText size={14} />
              {noteBusy ? "Adding…" : "Add note"}
            </Button>
          </form>
        </div>
      )}

      {loading ? (
        <EmptyNote>Loading audit history…</EmptyNote>
      ) : groups.length === 0 ? (
        <EmptyNote>
          No audit events match these filters.
          {result?.trackingStartedAt
            ? ` Tracking started ${formatAuditDay(nairobiDayKey(result.trackingStartedAt))}; earlier activity was not backfilled.`
            : ""}
        </EmptyNote>
      ) : (
        <div className="audit-days">
          {groups.map(([groupDay, events]) => (
            <div className="sale-group" key={groupDay}>
              <div className="sale-day">
                <span>{formatAuditDay(groupDay)}</span>
                <strong>KES {(dayTotals.get(groupDay) ?? 0).toLocaleString("en-KE")}</strong>
              </div>
              <div className="data-list">
                {events.map((event) => (
                  <div className="data-row activity-row" key={event.id}>
                    <div className="data-row-main">
                      <strong>{auditEventLabel(event)}</strong>
                      {auditEventDetail(event) && <span>{auditEventDetail(event)}</span>}
                      <span className="activity-meta">
                        {formatAuditTime(event.occurred_at)} · {event.actor_name || "System"} ·{" "}
                        {event.actor_role}
                        {event.shift_id ? ` · ${event.shift_user_name || "Shift"}` : ""}
                      </span>
                    </div>
                    {event.shift_id && event.shift_id !== shiftId && (
                      <Button
                        type="button"
                        variant="ghost"
                        size="sm"
                        onClick={() => changeFilter(setShiftId, event.shift_id!)}
                      >
                        View shift
                      </Button>
                    )}
                  </div>
                ))}
              </div>
            </div>
          ))}
        </div>
      )}

      {result && result.total > 50 && (
        <div className="button-row audit-pagination">
          <Button
            type="button"
            variant="outline"
            size="sm"
            disabled={page <= 1 || loading}
            onClick={() => setPage((value) => Math.max(1, value - 1))}
          >
            Previous
          </Button>
          <span>
            Page {page} of {totalPages} · {result.total.toLocaleString()} events
          </span>
          <Button
            type="button"
            variant="outline"
            size="sm"
            disabled={page >= totalPages || loading}
            onClick={() => setPage((value) => value + 1)}
          >
            Next
          </Button>
        </div>
      )}
    </section>
  );
}
