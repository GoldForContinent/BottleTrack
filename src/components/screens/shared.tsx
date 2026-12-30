import { type ReactNode } from "react";
import { getDashboard } from "@/lib/kaunta.functions";
import { formatKes, salePortionLabel } from "@/lib/kaunta.rules";
import type { Tables } from "@/integrations/supabase/types";

export type Dashboard = Awaited<ReturnType<typeof getDashboard>>;
export type Drink = Tables<"drinks">;
export type Sale = Tables<"sales">;
export type Tab = "overview" | "counter" | "food" | "stock" | "debts" | "history" | "owner";
export type PaymentType = "cash" | "mpesa" | "deni" | "owner";
export type CupOption = { label: string; ml: number; price: number; customWeight?: boolean };
export type RoundLine = {
  operationId: string;
  drinkId: string;
  size: string;
  quantity: number;
  unitPrice: number;
  label: string;
  /** Actual kilograms for a weight-at-sale food line; quantity stays one. */
  weightKg?: number | undefined;
};
export function closeCounts(shift: Dashboard["shifts"][number]): Record<string, unknown> {
  const counts = shift.close_counts;
  return counts && typeof counts === "object" && !Array.isArray(counts)
    ? (counts as Record<string, unknown>)
    : {};
}

export function closeNum(shift: Dashboard["shifts"][number], key: string): number | null {
  const value = closeCounts(shift)[key];
  return typeof value === "number" ? value : null;
}

export function Metric({
  label,
  value,
  note,
  className,
}: {
  label: string;
  value: string;
  note: string;
  className?: string;
}) {
  return (
    <div className={`metric${className ? ` ${className}` : ""}`}>
      <p className="metric-label">{label}</p>
      <p className="metric-value">{value}</p>
      <p className="metric-note">{note}</p>
    </div>
  );
}

export function Field({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="form-field">
      <label>{label}</label>
      {children}
    </div>
  );
}

export function paymentLabel(pay: string) {
  return pay === "cash"
    ? "Cash"
    : pay === "mpesa"
      ? "M-Pesa"
      : pay === "deni"
        ? "Customer debt"
        : "Owner take";
}

// Profit over a set of sale rows: revenue nets returns and excludes owner
// takes; cost uses the per-sale snapshot (never rewritten by later price
// changes) — returns store a negative pour_ml, so their cost reverses with
// the stock that came back. Rows without a stamped cost are excluded and
// counted — a missing buying price must never inflate the margin.
export function summarizeSales(rows: Sale[]) {
  let revenue = 0;
  let cost = 0;
  let uncosted = 0;
  for (const sale of rows) {
    if (sale.drink.startsWith("_")) continue;
    const cpu = sale.cost_per_unit ?? 0;
    const pour = sale.pour_ml ?? 0;
    if (cpu <= 0 || pour === 0) {
      if (sale.price > 0 && sale.pay !== "owner") uncosted += 1;
      continue;
    }
    if (sale.pay !== "owner") revenue += sale.price;
    cost += Math.round(pour * cpu);
  }
  return { revenue, cost, profit: revenue - cost, uncosted };
}

export function SaleRow({ sale, drinks }: { sale: Sale; drinks: Drink[] }) {
  return (
    <div className="data-row">
      <div className="data-row-main">
        <strong>
          {drinks.find((drink) => drink.id === sale.drink)?.name ??
            (sale.drink === "_owner_cash"
              ? "Owner cash take"
              : sale.drink === "_pay"
                ? "Debt payment"
                : sale.drink === "_deni"
                  ? "Debt added"
                  : sale.drink)}
          {sale.price < 0 ? " · Return" : ""}
        </strong>
        <span>
          {new Date(sale.t).toLocaleTimeString("en-KE", { hour: "2-digit", minute: "2-digit" })} ·{" "}
          {sale.staff || "Staff"} · {salePortionLabel(sale, drinks)} × {sale.qty}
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
    </div>
  );
}

export function EmptyNote({ children }: { children: ReactNode }) {
  return <div className="empty-note">{children}</div>;
}
