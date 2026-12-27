import { useState } from "react";
import { useServerFn } from "@tanstack/react-start";
import { Activity, ArrowDownToLine, CalendarDays, RotateCcw } from "lucide-react";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { getSalesReport, returnSale } from "@/lib/kaunta.functions";
import { formatKes, salePortionLabel } from "@/lib/kaunta.rules";
import { type Dashboard, type Drink, type Sale, EmptyNote } from "./shared";
import { runOffline, offlineResultMessage } from "@/lib/kaunta.offline.execution";
import { AuditHistoryPanel } from "./audit-history";

export type ChangeRow = Dashboard["changes"][number];

export const changeCategories: Record<string, "sales" | "money" | "stock" | "shifts"> = {
  sale: "sales",
  return_sale: "sales",
  debt_add: "money",
  debt_payment: "money",
  debt_writeoff: "money",
  owner_cash_take: "money",
  money_entry: "money",
  shift_count: "shifts",
  restock: "stock",
  restock_barrels: "stock",
  set_barrels: "stock",
  set_barrel_ml: "stock",
  tap_barrel: "stock",
  waste: "stock",
  stocktake: "stock",
  set_shift: "shifts",
};

// One human sentence per logged event — the payload decides the wording.
export function describeChange(change: ChangeRow, drinks: Drink[]) {
  const p = (change.payload ?? {}) as Record<string, unknown>;
  const num = (key: string) => (typeof p[key] === "number" ? (p[key] as number) : 0);
  const str = (key: string) => (typeof p[key] === "string" ? (p[key] as string) : "");
  const drinkName = () => {
    const id = str("drink");
    return (drinks.find((drink) => drink.id === id)?.name ?? id) || "product";
  };
  switch (change.type) {
    case "sale": {
      const pay = str("pay");
      const payLabel =
        pay === "mpesa"
          ? "M-Pesa"
          : pay === "deni"
            ? "debt"
            : pay === "owner"
              ? "owner take"
              : "cash";
      const who = str("who");
      const portion = salePortionLabel(
        { drink: str("drink"), size: str("size") || "full" },
        drinks,
      );
      return {
        label: `Sale · ${drinkName()}`,
        detail: `${portion} × ${num("qty")} · KES ${num("price")} · ${payLabel}${who ? ` · ${who}` : ""}`,
      };
    }
    case "return_sale":
      return {
        label: `Return · ${drinkName()}`,
        detail: "Stock restored — original sale reversed",
      };
    case "restock": {
      const parts = [`${num("qty")} × ${drinkName()}`];
      const supplier = str("supplier");
      if (supplier) parts.push(supplier);
      if (p["paid_from_drawer"] === true) parts.push(`paid from drawer KES ${num("paid_cost")}`);
      const note = str("note");
      if (note) parts.push(note);
      return { label: "Restock", detail: parts.join(" · ") };
    }
    case "waste": {
      const parts = [`${num("qty")} × ${drinkName()}`];
      const reason = str("reason") || str("note");
      if (reason) parts.push(reason);
      return { label: "Waste", detail: parts.join(" · ") };
    }
    case "stocktake": {
      const counts = p["counts"];
      const n = counts && typeof counts === "object" ? Object.keys(counts).length : 0;
      const parts = [`${n} product${n === 1 ? "" : "s"} counted`];
      const note = str("note");
      if (note) parts.push(note);
      if (p["variance_ok"] === false) parts.push("variances found");
      return { label: "Stocktake", detail: parts.join(" · ") };
    }
    case "set_shift": {
      if (str("action") === "open") {
        const float = num("open_float");
        return { label: "Shift opened", detail: float ? `float KES ${float}` : "" };
      }
      return { label: "Shift closed", detail: "Handover saved" };
    }
    case "money_entry":
      return {
        label: str("category") || "Money movement",
        detail: `${str("note")} · ${str("account") === "mpesa" ? "M-Pesa" : "Cash"}`,
      };
    case "shift_count":
      return {
        label: `Shift count · revision ${num("revision")}`,
        detail: `Cash ${num("cash")} · M-Pesa ${num("mpesa")} · Debt ${num("debt")}`,
      };
    case "debt_add":
      return { label: `Debt added · ${str("name")}`, detail: `KES ${num("amount")}` };
    case "debt_payment":
      return {
        label: `Debt payment · ${str("name")}`,
        detail: `KES ${num("amount")} · ${str("method") === "mpesa" ? "M-Pesa" : "cash"}`,
      };
    case "debt_writeoff": {
      const parts = [`KES ${num("amount")}`];
      const note = str("note");
      if (note) parts.push(note);
      return { label: `Debt written off · ${str("name")}`, detail: parts.join(" · ") };
    }
    case "owner_cash_take": {
      const parts = [`KES ${num("amount")}`];
      const note = str("note");
      if (note && note !== "Owner cash take") parts.push(note);
      return { label: "Owner cash take", detail: parts.join(" · ") };
    }
    case "restock_barrels":
      return {
        label: `Barrels received · ${drinkName()}`,
        detail: `${num("qty")} × ${num("barrel_ml")} ml`,
      };
    case "set_barrels":
      return { label: `Barrel count · ${drinkName()}`, detail: `${num("barrels")} barrels` };
    case "set_barrel_ml":
      return { label: `Barrel size · ${drinkName()}`, detail: `${num("barrel_ml")} ml` };
    case "tap_barrel":
      return { label: `Barrel tapped · ${drinkName()}`, detail: `${num("waste_ml")} ml waste` };
    default:
      return { label: change.type.replaceAll("_", " "), detail: "" };
  }
}

function startOfDay(time: number): number {
  const d = new Date(time);
  d.setHours(0, 0, 0, 0);
  return d.getTime();
}

function payLabel(pay: string): string {
  return pay === "mpesa" ? "M-Pesa" : pay === "deni" ? "Debt" : pay === "owner" ? "Owner" : "Cash";
}

// HH:MM for today, "Yesterday HH:MM", "21 Dec HH:MM" — never seconds.
function formatWhen(time: number): string {
  const d = new Date(time);
  const hm = d.toLocaleTimeString("en-KE", { hour: "2-digit", minute: "2-digit", hour12: false });
  const today = startOfDay(Date.now());
  const day = startOfDay(time);
  if (day === today) return hm;
  if (day === today - 86_400_000) return `Yesterday ${hm}`;
  return `${d.toLocaleDateString("en-KE", { day: "numeric", month: "short" })} ${hm}`;
}

function dayLabel(time: number): string {
  const today = startOfDay(Date.now());
  const day = startOfDay(time);
  if (day === today) return "Today";
  if (day === today - 86_400_000) return "Yesterday";
  return new Date(time).toLocaleDateString("en-KE", {
    weekday: "short",
    day: "numeric",
    month: "short",
    year: "numeric",
  });
}

export function HistoryView({
  data,
  onRefresh,
}: {
  data: Dashboard;
  onRefresh: () => Promise<void>;
}) {
  const returnFn = useServerFn(returnSale);
  const reportFn = useServerFn(getSalesReport);
  const currentShift = data.shifts.find(
    (shift) => shift.user_id === data.user.id && shift.close_at === null,
  );
  const [returnOperationId, setReturnOperationId] = useState("");
  // Today is the default range; the full loaded history is one toggle away
  // (longer date ranges live in Owner desk → Money).
  const [todayActive, setTodayActive] = useState(true);
  const [serverToday, setServerToday] = useState<Sale[] | null>(null);
  const [message, setMessage] = useState("");
  const [busyId, setBusyId] = useState<number | null>(null);
  const [activityFilter, setActivityFilter] = useState("all");
  const [view, setView] = useState<"sales" | "activity" | "audit">("sales");
  const [returnTarget, setReturnTarget] = useState<Sale | null>(null);

  const base = serverToday ?? data.recentSales;
  const salesRows = base.filter(
    (sale) =>
      !sale.drink.startsWith("_") &&
      (!todayActive || startOfDay(sale.t) === startOfDay(Date.now())),
  );

  async function enableToday() {
    setTodayActive(true);
    const start = new Date();
    start.setHours(0, 0, 0, 0);
    const end = new Date();
    end.setHours(23, 59, 59, 999);
    try {
      const { sales, truncated } = await reportFn({
        data: { from: start.getTime(), until: end.getTime() },
      });
      setServerToday(sales);
      setMessage(
        truncated
          ? "Showing the most recent 4,000 sales for today — load a narrower range for the full list."
          : "",
      );
    } catch (error) {
      // The client-side filter over the loaded snapshot still works.
      setMessage(error instanceof Error ? error.message : "Could not load today’s report.");
    }
  }

  function enableAll() {
    setTodayActive(false);
    setServerToday(null);
    setMessage("");
  }

  function exportCsv() {
    const header = ["Time", "Product", "Size", "Qty", "KES", "Payment", "Customer", "Staff"];
    const lines = salesRows.map((sale) =>
      [
        new Date(sale.t).toISOString(),
        data.drinks.find((drink) => drink.id === sale.drink)?.name ?? sale.drink,
        salePortionLabel(sale, data.drinks),
        sale.qty,
        sale.price,
        sale.pay,
        sale.who,
        sale.staff,
      ]
        .map((cell) => `"${String(cell).replaceAll('"', '""')}"`)
        .join(","),
    );
    const blob = new Blob([[header.join(","), ...lines].join("\n")], {
      type: "text/csv;charset=utf-8",
    });
    const url = URL.createObjectURL(blob);
    const anchor = document.createElement("a");
    anchor.href = url;
    anchor.download = `kaunta-sales-${new Date().toISOString().slice(0, 10)}.csv`;
    anchor.click();
    URL.revokeObjectURL(url);
  }

  // Day groups, newest first, each with its net total (returns subtract).
  const dayGroups: Array<{ key: string; time: number; sales: Sale[]; total: number }> = [];
  for (const sale of salesRows) {
    const key = new Date(sale.t).toDateString();
    const last = dayGroups[dayGroups.length - 1];
    if (last && last.key === key) {
      last.sales.push(sale);
      last.total += sale.price;
    } else {
      dayGroups.push({ key, time: sale.t, sales: [sale], total: sale.price });
    }
  }

  const activityChips: Array<[string, string]> = [
    ["all", "All"],
    ["sales", "Sales"],
    ["money", "Money"],
    ["stock", "Stock"],
    ["shifts", "Shifts"],
  ];
  if (data.changes.some((change) => !changeCategories[change.type])) {
    activityChips.push(["other", "Other"]);
  }
  const activityRows = data.changes.filter(
    (change) =>
      activityFilter === "all" || (changeCategories[change.type] ?? "other") === activityFilter,
  );

  async function confirmReturn() {
    if (!returnTarget) return;
    const operationId = returnOperationId || crypto.randomUUID();
    setReturnOperationId(operationId);
    setBusyId(returnTarget.id);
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
      if (execution.status === "synced") await onRefresh();
      setMessage(offlineResultMessage(execution, "Sale returned and stock restored."));
    } catch (error) {
      setMessage(error instanceof Error ? error.message : "Could not return this sale.");
    } finally {
      setBusyId(null);
    }
  }

  return (
    <>
      <div className="history-head">
        <div className="history-tabs counter-tab" role="tablist" aria-label="History views">
          <button
            type="button"
            role="tab"
            aria-selected={view === "sales"}
            className={`counter-tab${view === "sales" ? " active" : ""}`}
            onClick={() => setView("sales")}
          >
            Sales
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={view === "activity"}
            className={`counter-tab${view === "activity" ? " active" : ""}`}
            onClick={() => setView("activity")}
          >
            Activity
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={view === "audit"}
            className={`counter-tab${view === "audit" ? " active" : ""}`}
            onClick={() => setView("audit")}
          >
            Audit
          </button>
        </div>
        {view === "sales" && (
          <div className="button-row">
            <Button
              variant={todayActive ? "secondary" : "outline"}
              size="sm"
              aria-pressed={todayActive}
              onClick={() => (todayActive ? enableAll() : enableToday())}
            >
              <CalendarDays size={14} />
              {todayActive ? "Today" : "All loaded"}
            </Button>
            <Button variant="outline" size="sm" onClick={exportCsv}>
              <ArrowDownToLine size={14} />
              CSV
            </Button>
          </div>
        )}
      </div>

      {message && (
        <p className="inline-message mb-3" role="status">
          {message}
        </p>
      )}

      {view === "sales" ? (
        dayGroups.length === 0 ? (
          <EmptyNote>
            {todayActive
              ? "No sales yet today — take a sale on the Counter, or switch to All loaded."
              : "No sales in this range — take a sale on the Counter."}
          </EmptyNote>
        ) : (
          dayGroups.map((group) => (
            <div className="sale-group" key={group.key}>
              <div className="sale-day">
                <span>{dayLabel(group.time)}</span>
                <strong>{formatKes(group.total)}</strong>
              </div>
              <div className="data-list">
                {group.sales.map((sale) => {
                  const name =
                    data.drinks.find((drink) => drink.id === sale.drink)?.name ?? sale.drink;
                  // Negative price = money out. A cash/M-Pesa negative is a returned drink;
                  // an owner take (pay owner) is money lifted from the drawer, not a return.
                  const isReturn = sale.price < 0 && sale.pay !== "owner";
                  return (
                    <div
                      className={`data-row sale-row${isReturn ? " is-return" : ""}`}
                      key={sale.id}
                    >
                      <span className="sale-time">
                        {new Date(sale.t).toLocaleTimeString("en-KE", {
                          hour: "2-digit",
                          minute: "2-digit",
                          hour12: false,
                        })}
                      </span>
                      <div className="sale-main">
                        <strong>
                          {name}
                          {isReturn && (
                            <span className="status-chip danger sale-returned">Returned</span>
                          )}
                          {sale.owner_flagged && (
                            <span className="status-chip warn">Late sync</span>
                          )}
                        </strong>
                        <span>
                          {salePortionLabel(sale, data.drinks)} × {sale.qty} ·{" "}
                          {sale.staff || "Staff"}
                        </span>
                        <span className="sale-pay-inline">
                          <span className="status-chip">{payLabel(sale.pay)}</span>
                        </span>
                      </div>
                      <strong className={`sale-amount${isReturn ? " neg" : ""}`}>
                        {isReturn ? "−" : ""}
                        {formatKes(Math.abs(sale.price))}
                      </strong>
                      <span className="sale-pay">
                        <span className="status-chip">{payLabel(sale.pay)}</span>
                      </span>
                      <div className="sale-action">
                        {!isReturn && sale.reverses_id === null && (
                          <Button
                            variant="ghost"
                            size="icon"
                            disabled={busyId === sale.id}
                            aria-label={`Return ${name}`}
                            title="Return this sale"
                            onClick={() => {
                              setReturnOperationId(crypto.randomUUID());
                              setReturnTarget(sale);
                            }}
                          >
                            <RotateCcw size={14} />
                          </Button>
                        )}
                      </div>
                    </div>
                  );
                })}
              </div>
            </div>
          ))
        )
      ) : view === "activity" ? (
        <>
          <div className="button-row mb-3">
            {activityChips.map(([id, label]) => (
              <Button
                key={id}
                type="button"
                size="sm"
                variant={activityFilter === id ? "secondary" : "outline"}
                aria-pressed={activityFilter === id}
                onClick={() => setActivityFilter(id)}
              >
                {label}
              </Button>
            ))}
          </div>
          {activityRows.length === 0 ? (
            <EmptyNote>
              No activity in this category yet — sales, restocks, shifts and money actions read
              here.
            </EmptyNote>
          ) : (
            <div className="data-list">
              {activityRows.map((change) => {
                const described = describeChange(change, data.drinks);
                return (
                  <div className="data-row activity-row" key={change.seq}>
                    <div className="data-row-main">
                      <strong>{described.label}</strong>
                      {described.detail && <span>{described.detail}</span>}
                      <span className="activity-meta">
                        {change.uname || "Team member"} · {formatWhen(change.created_at)}
                      </span>
                    </div>
                    <Activity size={15} className="activity-icon" />
                  </div>
                );
              })}
            </div>
          )}
        </>
      ) : (
        <AuditHistoryPanel data={data} />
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
                    {returnTarget.size} × {returnTarget.qty} · {formatWhen(returnTarget.t)}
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
              disabled={busyId !== null}
              onClick={() => void confirmReturn()}
            >
              <RotateCcw size={14} />
              {busyId !== null ? "Returning…" : "Return & restore stock"}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </>
  );
}
