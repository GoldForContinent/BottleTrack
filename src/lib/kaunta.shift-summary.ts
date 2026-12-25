export type ShiftSummarySale = {
  shift_id?: string | null;
  uid: string;
  t: number;
  drink: string;
  price: number;
  pay: string;
  owner_flagged: boolean;
};

export type ShiftSummaryShift = {
  id: string;
  user_id: string;
  open_at: number;
  close_at: number | null;
};

/**
 * Attribute a shift's activity without mixing overlapping operators' rows.
 * Phase 2 rows use their stored shift ID. Only rows without one use the
 * legacy staff/time fallback; this keeps pre-cutover history readable without
 * rewriting it or guessing an attribution for an explicitly assigned row.
 */
export function summarizeShiftActivity<T extends ShiftSummarySale>(
  sales: readonly T[],
  shift: ShiftSummaryShift,
) {
  const attributed = sales.filter((sale) => {
    if (sale.shift_id != null && sale.shift_id !== "") return sale.shift_id === shift.id;
    return (
      sale.uid === shift.user_id &&
      sale.t >= shift.open_at &&
      (shift.close_at === null || sale.t <= shift.close_at)
    );
  });
  const productSales = attributed.filter((sale) => !sale.drink.startsWith("_"));
  return {
    sales: productSales.filter((sale) => sale.price > 0 && sale.pay !== "owner").length,
    returns: productSales.filter((sale) => sale.price < 0).length,
    ownerTakes: attributed.filter(
      (sale) => sale.drink !== "_pay" && sale.price > 0 && sale.pay === "owner",
    ).length,
    debt: productSales
      .filter((sale) => sale.price > 0 && sale.pay === "deni")
      .reduce((sum, sale) => sum + sale.price, 0),
    lateSync: attributed.filter((sale) => sale.owner_flagged).length,
  };
}
