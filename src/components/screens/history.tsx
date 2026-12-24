import { useEffect, useState } from "react";
import { useServerFn } from "@tanstack/react-start";
import { Activity, ArrowDownToLine, RefreshCw, RotateCcw } from "lucide-react";
import { Button } from "@/components/ui/button";
import { getSalesReport, returnSale } from "@/lib/kaunta.functions";
import { formatKes } from "@/lib/kaunta.rules";
import { type Dashboard, type Drink, type Sale, EmptyNote } from "./shared";

export type ChangeRow = Dashboard["changes"][number];

export const changeCategories: Record<string, "sales" | "money" | "stock" | "shifts"> = {
  sale: "sales",
  return_sale: "sales",
  debt_add: "money",
  debt_payment: "money",
  debt_writeoff: "money",
  owner_cash_take: "money",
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
      return {
        label: `Sale · ${drinkName()}`,
        detail: `${str("size") || "full"} × ${num("qty")} · KES ${num("price")} · ${payLabel}${who ? ` · ${who}` : ""}`,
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

export function HistoryView({
  data,
  onRefresh,
}: {
  data: Dashboard;
  onRefresh: () => Promise<void>;
}) {
  const returnFn = useServerFn(returnSale);
  const reportFn = useServerFn(getSalesReport);
  const [rows, setRows] = useState<Sale[]>(data.recentSales);
  const [customReport, setCustomReport] = useState(false);
  const [message, setMessage] = useState("");
  const [busyId, setBusyId] = useState<number | null>(null);
  const [activityFilter, setActivityFilter] = useState("all");
  useEffect(() => {
    if (!customReport) setRows(data.recentSales);
  }, [data.recentSales, customReport]);

  async function loadToday() {
    const start = new Date();
    start.setHours(0, 0, 0, 0);
    const end = new Date();
    end.setHours(23, 59, 59, 999);
    try {
      const { sales, truncated } = await reportFn({
        data: { from: start.getTime(), until: end.getTime() },
      });
      setRows(sales);
      setCustomReport(true);
      setMessage(
        truncated
          ? "Showing the most recent 4,000 sales for today — load a narrower range for the full list."
          : "",
      );
    } catch (error) {
      setMessage(error instanceof Error ? error.message : "Could not load today’s report.");
    }
  }

  async function exportCsv() {
    const header = ["Time", "Product", "Size", "Qty", "KES", "Payment", "Customer", "Staff"];
    const lines = rows.map((sale) =>
      [
        new Date(sale.t).toISOString(),
        data.drinks.find((drink) => drink.id === sale.drink)?.name ?? sale.drink,
        sale.size,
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
  return (
    <>
      <section className="section-block section-first">
        <div className="section-head">
          <div>
            <h2>Ledger history</h2>
            <p>Recent transactions from this bar</p>
          </div>
          <div className="button-row">
            <Button variant="outline" size="sm" onClick={loadToday}>
              <RefreshCw size={14} />
              Today
            </Button>
            <Button variant="outline" size="sm" onClick={exportCsv}>
              <ArrowDownToLine size={14} />
              Download CSV
            </Button>
          </div>
        </div>
        {message && (
          <p className="inline-message" role="status">
            {message}
          </p>
        )}
        <div className="data-list">
          {rows.filter((sale) => !sale.drink.startsWith("_")).length === 0 ? (
            <EmptyNote>
              No sales in this date range — widen the dates, or take a sale on the Counter.
            </EmptyNote>
          ) : (
            rows
              .filter((sale) => !sale.drink.startsWith("_"))
              .map((sale) => (
                <div className="data-row" key={sale.id}>
                  <div className="data-row-main">
                    <strong>
                      {data.drinks.find((drink) => drink.id === sale.drink)?.name ?? sale.drink}
                      {sale.price < 0 ? " · Returned" : ""}
                    </strong>
                    <span>
                      {new Date(sale.t).toLocaleString("en-KE")} · {sale.staff || "Staff"} ·{" "}
                      {sale.size} × {sale.qty}
                    </span>
                  </div>
                  <div className="data-row-side">
                    <strong>{formatKes(Math.abs(sale.price))}</strong>
                    <span className="metric-note">
                      {sale.pay === "mpesa"
                        ? "M-Pesa"
                        : sale.pay === "deni"
                          ? "Debt"
                          : sale.pay === "owner"
                            ? "Owner"
                            : "Cash"}
                    </span>
                  </div>
                  {sale.price > 0 && sale.reverses_id === null && (
                    <Button
                      variant="ghost"
                      size="icon"
                      disabled={busyId === sale.id}
                      aria-label={`Return ${data.drinks.find((drink) => drink.id === sale.drink)?.name ?? "sale"}`}
                      onClick={async () => {
                        if (!window.confirm("Return this sale and restore its stock?")) return;
                        setBusyId(sale.id);
                        try {
                          await returnFn({ data: { saleId: sale.id } });
                          await onRefresh();
                          setMessage("Sale returned and stock restored.");
                        } catch (error) {
                          setMessage(
                            error instanceof Error ? error.message : "Could not return this sale.",
                          );
                        } finally {
                          setBusyId(null);
                        }
                      }}
                    >
                      <RotateCcw size={14} />
                    </Button>
                  )}
                </div>
              ))
          )}
        </div>
      </section>
      <section className="section-block">
        <div className="section-head">
          <div>
            <h2>Activity</h2>
            <p>
              Everything the system touched — sales, money, stock and shifts (last{" "}
              {data.changes.length} events)
            </p>
          </div>
          <Activity size={18} />
        </div>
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
            No activity in this category yet — sales, restocks, shifts and money actions read here.
          </EmptyNote>
        ) : (
          <div className="data-list">
            {activityRows.map((change) => {
              const described = describeChange(change, data.drinks);
              return (
                <div className="data-row" key={change.seq}>
                  <div className="data-row-main">
                    <strong>{described.label}</strong>
                    {described.detail && <span>{described.detail}</span>}
                    <span>
                      {change.uname || "Team member"} ·{" "}
                      {new Date(change.created_at).toLocaleString("en-KE")}
                    </span>
                  </div>
                </div>
              );
            })}
          </div>
        )}
      </section>
    </>
  );
}
