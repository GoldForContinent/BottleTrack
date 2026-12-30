import { MONEY_CATEGORIES, type MoneyAccount, type MoneyCategory } from "@/lib/kaunta.money";
import { formatAuditDay, nairobiDayBounds, nairobiDayKey, nairobiToday } from "@/lib/kaunta.audit";
import { formatKes } from "@/lib/kaunta.rules";

export const NOT_AVAILABLE = "Not available";
export const NOT_RECORDED = "Not recorded";
export const INCOMPLETE = "Incomplete";
export const DAY_MS = 86_400_000;

export type ReportStatus =
  "available" | typeof INCOMPLETE | typeof NOT_RECORDED | typeof NOT_AVAILABLE;
export type ReportValue = { value: number | null; status: ReportStatus };
export type Period = { from: number; until: number };
export type MoneyPeriodMode = "day" | "week" | "month" | "custom";

export type OwnerMoneyRequest = Period & {
  previousFrom: number;
  previousUntil: number;
};

export type ReportEntry = {
  id: string;
  label: string;
  note: string;
  occurredAt: number;
  amount: number | null;
  status: ReportStatus;
  kind: "sale" | "cogs" | "expense" | "loss" | "surplus" | "owner" | "tax" | "interest" | "money";
  account?: MoneyAccount | string;
  shiftId?: string | null;
};

export type ProfitLine = {
  id: string;
  label: string;
  amount: number | null;
  status: ReportStatus;
  sign: "add" | "subtract" | "result";
  entries: ReportEntry[];
  detail: string;
};

export type MissingPrice = {
  productId: string;
  productName: string;
  count: number;
  reason: string;
};

export type SaleBreakdown = {
  cash: number;
  mpesa: number;
  credit: number;
  returns: number;
  net: number;
};

export type ProfitCalculation = {
  real: ReportValue;
  previousReal?: ReportValue;
  comparison?: ReportValue;
  sales: SaleBreakdown;
  cogs: ReportValue;
  grossProfit: ReportValue;
  expenses: ReportValue;
  losses: ReportValue;
  surplus: ReportValue;
  tax: ReportValue;
  interest: ReportValue;
  taxRecorded: boolean;
  interestRecorded: boolean;
  beforeTax: boolean;
  netProfit: ReportValue;
  ownerTakings: ReportValue;
  leftInBusiness: ReportValue;
  equipmentBought: ReportValue;
  loanRepayments: ReportValue;
  lines: ProfitLine[];
  missingPrices: MissingPrice[];
  topProducts: ProductProfit[];
};

export type ProductProfit = {
  productId: string;
  productName: string;
  sales: number;
  cogs: number;
  profit: ReportValue;
};

export type AccountCategory = {
  category: MoneyCategory | string;
  in: number;
  out: number;
  net: number;
};

export type AccountReport = {
  id: MoneyAccount;
  label: string;
  opening: number;
  in: number;
  out: number;
  closing: number;
  categories: AccountCategory[];
  entries: ReportEntry[];
};

export type ShiftValue = {
  expected: ReportValue;
  counted: ReportValue;
  difference: ReportValue;
};

export type ShiftReport = {
  id: string;
  name: string;
  openAt: number;
  closeAt: number | null;
  cash: ShiftValue;
  mpesa: ShiftValue;
  debt: ShiftValue;
};

export type CustomerDebt = {
  customerName: string;
  balance: ReportValue;
};

export type StockItem = {
  productId: string;
  productName: string;
  quantity: number | null;
  unitCost: number | null;
  value: ReportValue;
};

export type BalanceReport<T> = {
  status: ReportStatus;
  value: number | null;
  items: T[];
};

export type OwnerMoneyReport = {
  barName: string;
  from: number;
  until: number;
  previousFrom: number;
  previousUntil: number;
  asOf: number;
  generatedAt: number;
  availability: ReportStatus;
  partial: boolean;
  profit: ProfitCalculation;
  topProducts: ProductProfit[];
  money: {
    availability: ReportStatus;
    partial: boolean;
    accounts: AccountReport[];
    shifts: ShiftReport[];
    debt: BalanceReport<CustomerDebt>;
    stock: BalanceReport<StockItem>;
  };
};

type Row = Record<string, unknown>;
type Source = Row;

function row(value: unknown): Row {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as Row) : {};
}

function rows(value: unknown): Row[] {
  return Array.isArray(value) ? value.map(row) : [];
}

function text(value: unknown, fallback = ""): string {
  return value === null || value === undefined || value === "" ? fallback : String(value);
}

function num(value: unknown): number | null {
  if (value === null || value === undefined || value === "") return null;
  const parsed = typeof value === "number" ? value : Number(value);
  return Number.isFinite(parsed) ? parsed : null;
}

function numOrZero(value: unknown): number {
  return num(value) ?? 0;
}

function bool(value: unknown): boolean {
  return value === true || value === 1 || value === "true";
}

function valueOf(amount: number | null, status: ReportStatus = "available"): ReportValue {
  return { value: amount, status };
}

function unavailableValue(): ReportValue {
  return valueOf(null, NOT_AVAILABLE);
}

function notRecordedValue(): ReportValue {
  return valueOf(null, NOT_RECORDED);
}

function incompleteValue(amount: number | null = null): ReportValue {
  return valueOf(amount, INCOMPLETE);
}

function sum(values: number[]): number {
  return values.reduce((total, value) => total + value, 0);
}

function roundKes(value: number): number {
  return Math.round(value);
}

function dayStart(day: string): number {
  const bounds = nairobiDayBounds(day);
  if (!bounds) throw new Error("Choose a valid Nairobi date");
  return bounds.from;
}

function dayKeyFromUtc(date: Date): string {
  return date.toISOString().slice(0, 10);
}

function addDays(day: string, amount: number): string {
  const date = new Date(`${day}T00:00:00Z`);
  date.setUTCDate(date.getUTCDate() + amount);
  return dayKeyFromUtc(date);
}

function addMonths(day: string, amount: number): string {
  const [year = 1970, month = 1, date = 1] = day.split("-").map(Number);
  const result = new Date(Date.UTC(year, month - 1 + amount, date, 12));
  return dayKeyFromUtc(result);
}

function monthStart(day: string): string {
  return `${day.slice(0, 7)}-01`;
}

function weekStart(day: string): string {
  const date = new Date(`${day}T00:00:00Z`);
  const weekday = date.getUTCDay();
  const mondayOffset = weekday === 0 ? -6 : 1 - weekday;
  return addDays(day, mondayOffset);
}

export type MoneyPeriodSelection = OwnerMoneyRequest & {
  mode: MoneyPeriodMode;
  anchorDay: string;
  customFrom: string;
  customTo: string;
};

/** Build Nairobi calendar periods. The previous period is the immediately
 * preceding day/week/month, or the same number of days for a custom range. */
export function makeMoneyPeriod(
  mode: MoneyPeriodMode,
  anchorDay: string,
  customFrom = anchorDay,
  customTo = anchorDay,
): MoneyPeriodSelection {
  const safeAnchor = nairobiDayBounds(anchorDay) ? anchorDay : nairobiToday();
  let fromDay = safeAnchor;
  let untilDay = addDays(safeAnchor, 1);
  let previousFromDay = addDays(safeAnchor, -1);
  let previousUntilDay = safeAnchor;

  if (mode === "week") {
    fromDay = weekStart(safeAnchor);
    untilDay = addDays(fromDay, 7);
    previousFromDay = addDays(fromDay, -7);
    previousUntilDay = fromDay;
  } else if (mode === "month") {
    fromDay = monthStart(safeAnchor);
    untilDay = addMonths(fromDay, 1);
    previousFromDay = addMonths(fromDay, -1);
    previousUntilDay = fromDay;
  } else if (mode === "custom") {
    const first = nairobiDayBounds(customFrom) ? customFrom : safeAnchor;
    const last = nairobiDayBounds(customTo) && customTo >= first ? customTo : first;
    fromDay = first;
    untilDay = addDays(last, 1);
    const days = Math.round((dayStart(untilDay) - dayStart(first)) / DAY_MS);
    previousFromDay = addDays(first, -days);
    previousUntilDay = first;
  }

  const from = dayStart(fromDay);
  const until = dayStart(untilDay);
  return {
    mode,
    anchorDay: safeAnchor,
    customFrom,
    customTo,
    from,
    until,
    previousFrom: dayStart(previousFromDay),
    previousUntil: dayStart(previousUntilDay),
  };
}

export function shiftMoneyPeriod(
  selection: MoneyPeriodSelection,
  direction: -1 | 1,
): MoneyPeriodSelection {
  if (selection.mode === "custom") {
    const days = Math.max(1, Math.round((selection.until - selection.from) / DAY_MS));
    const nextFrom = addDays(selection.customFrom, direction * days);
    const nextTo = addDays(selection.customTo, direction * days);
    return makeMoneyPeriod("custom", selection.anchorDay, nextFrom, nextTo);
  }
  if (selection.mode === "month") {
    return makeMoneyPeriod("month", addMonths(selection.anchorDay, direction));
  }
  if (selection.mode === "week") {
    return makeMoneyPeriod("week", addDays(selection.anchorDay, direction * 7));
  }
  return makeMoneyPeriod("day", addDays(selection.anchorDay, direction));
}

export function periodLabel(selection: MoneyPeriodSelection): string {
  const fromDay = nairobiDayKey(selection.from);
  const lastDay = nairobiDayKey(selection.until - 1);
  if (selection.mode === "day") return formatAuditDay(fromDay);
  if (selection.mode === "month") {
    return new Intl.DateTimeFormat("en-KE", {
      timeZone: "UTC",
      month: "long",
      year: "numeric",
    }).format(new Date(`${fromDay.slice(0, 7)}-01T00:00:00Z`));
  }
  return `${formatAuditDay(fromDay)} – ${formatAuditDay(lastDay)}`;
}

export function formatReportValue(value: ReportValue): string {
  if (value.status !== "available") return value.status;
  return value.value === null ? NOT_RECORDED : formatKes(value.value);
}

function productUnitCost(product: Row): number | null {
  const type = text(product["product_type"]);
  const cost = num(product["cost"]);
  if (type === "food") {
    const foodCost = num(product["food_unit_cost"]);
    const unitCost = foodCost ?? cost;
    return unitCost !== null && unitCost > 0 ? unitCost : null;
  }
  if (num(product["keg"]) === 1) {
    const barrel = num(product["barrel_ml"]) ?? 0;
    return cost !== null && cost > 0 && barrel > 0 ? cost / barrel : null;
  }
  const size = num(product["size"]) ?? 0;
  return cost !== null && cost > 0 && size > 0 ? cost / size : null;
}

function productName(productId: string, products: Map<string, Row>, snapshots: Row[]): string {
  const current = products.get(productId);
  if (current) return text(current["name"], productId);
  const snapshot = snapshots.find((item) => text(item["product_id"]) === productId);
  return text(snapshot?.["product_name"], productId);
}

function saleCost(sale: Row): { cost: number | null; missing: boolean } {
  const unitCost = num(sale["cost_per_unit"]);
  const rawPour = num(sale["pour_ml"]);
  // A zero/missing pour is not enough information to price a historical row.
  // Never reconstruct it from today's product structure.
  const pour = Math.abs(rawPour ?? 0);
  if (unitCost === null || unitCost <= 0 || pour <= 0) return { cost: null, missing: true };
  const price = num(sale["price"]) ?? 0;
  const sign = price < 0 || (rawPour !== null && rawPour < 0) ? -1 : 1;
  return { cost: sign * roundKes(pour * unitCost), missing: false };
}

function reportTime(entry: Row, timeKey: string, shifts: Map<string, Row>): number {
  const shiftId = text(entry["shift_id"]);
  const shift = shiftId ? shifts.get(shiftId) : undefined;
  return num(shift?.["open_at"]) ?? num(entry[timeKey]) ?? 0;
}

function inPeriod(time: number, period: Period): boolean {
  return time >= period.from && time < period.until;
}

function entryBase(
  entry: Row,
  id: string,
  label: string,
  amount: number | null,
  kind: ReportEntry["kind"],
  timeKey: string,
  shifts: Map<string, Row>,
  status: ReportStatus = "available",
): ReportEntry {
  return {
    id,
    label,
    note: text(entry["note"] ?? entry["reason"]),
    occurredAt: reportTime(entry, timeKey, shifts),
    amount,
    status,
    kind,
    ...(text(entry["pay"] || entry["method"])
      ? { account: text(entry["pay"] || entry["method"]) }
      : {}),
    ...(text(entry["shift_id"]) ? { shiftId: text(entry["shift_id"]) } : {}),
  };
}

function line(
  id: string,
  label: string,
  value: ReportValue,
  sign: ProfitLine["sign"],
  entries: ReportEntry[] = [],
  detail = "",
): ProfitLine {
  return {
    id,
    label,
    amount: value.value,
    status: value.status,
    sign,
    entries,
    detail,
  };
}

const expenseCategories = new Set<MoneyCategory | string>([
  "Staff lunch",
  "Transport",
  "Other expense",
  "M-Pesa charges",
  "Wages",
  "Rent",
  "Bills",
  "Licences",
  "Repairs",
]);

function emptyProfit(status: ReportStatus = NOT_AVAILABLE): ProfitCalculation {
  const value = valueOf(null, status);
  const names: Array<[string, string, ProfitLine["sign"]]> = [
    ["sales", "Sales", "add"],
    ["cogs", "Cost of goods sold", "subtract"],
    ["gross", "Gross profit", "result"],
    ["expenses", "Running expenses", "subtract"],
    ["losses", "Loss", "subtract"],
    ["surplus", "Surplus", "add"],
    ["real", "Real profit", "result"],
    ["net", "Net profit after tax and interest", "result"],
    ["owner", "Owner takings", "subtract"],
    ["left", "Left in business", "result"],
  ];
  return {
    real: value,
    sales: { cash: 0, mpesa: 0, credit: 0, returns: 0, net: 0 },
    cogs: value,
    grossProfit: value,
    expenses: value,
    losses: value,
    surplus: value,
    tax: value,
    interest: value,
    taxRecorded: false,
    interestRecorded: false,
    beforeTax: true,
    netProfit: value,
    ownerTakings: value,
    leftInBusiness: value,
    equipmentBought: value,
    loanRepayments: value,
    lines: names.map(([id, label, sign]) => line(id, label, value, sign)),
    missingPrices: [],
    topProducts: [],
  };
}

function monthAllocation(
  entry: Row,
  period: Period,
  asOf: number,
  shifts: Map<string, Row>,
): ReportEntry[] {
  const occurredAt = num(entry["occurred_at"]) ?? 0;
  const month = nairobiDayKey(occurredAt).slice(0, 7);
  if (!month) return [];
  const firstDay = `${month}-01`;
  const first = dayStart(firstDay);
  const [year = 1970, monthNumber = 1] = firstDay.split("-").map(Number);
  const nextMonth = new Date(Date.UTC(year, monthNumber, 1, 12));
  const next = dayStart(dayKeyFromUtc(nextMonth));
  const days = Math.max(1, Math.round((next - first) / DAY_MS));
  const amount = Math.abs(numOrZero(entry["amount"]));
  const base = Math.floor(amount / days);
  const remainder = amount - base * days;
  const result: ReportEntry[] = [];
  for (let index = 0; index < days; index += 1) {
    const occurred = first + index * DAY_MS;
    if (occurred < period.from || occurred >= period.until || occurred >= asOf) continue;
    const allocated = base + (index < remainder ? 1 : 0);
    if (allocated <= 0) continue;
    result.push({
      ...entryBase(
        entry,
        `bill:${text(entry["id"])}:${index}`,
        `Monthly bill allocation · ${nairobiDayKey(occurred)}`,
        -allocated,
        "expense",
        "occurred_at",
        shifts,
      ),
      note: `Monthly allocation for ${nairobiDayKey(occurred)}${text(entry["note"]) ? ` · ${text(entry["note"])}` : ""}`,
      occurredAt: occurred,
    });
  }
  return result;
}

function calculateProfit(
  source: Source,
  period: Period,
  cutoverAt: number,
  asOf: number,
): ProfitCalculation {
  const effectivePeriod = { from: Math.max(period.from, cutoverAt), until: period.until };
  if (effectivePeriod.from >= effectivePeriod.until) return emptyProfit();

  const shifts = new Map(rows(source["shifts"]).map((shift) => [text(shift["id"]), shift]));
  const drinks = rows(source["drinks"]);
  const products = new Map(drinks.map((drink) => [text(drink["id"]), drink]));
  const snapshots = rows(source["stockSnapshots"]);
  const sales = rows(source["sales"]).filter((sale) =>
    inPeriod(reportTime(sale, "t", shifts), effectivePeriod),
  );
  const money = rows(source["moneyEntries"]);
  const missing = new Map<string, MissingPrice>();
  let cogsMissing = false;
  let lossMissing = false;
  let ownerMissing = false;
  let expenseMissing = false;
  const addMissing = (
    productId: string,
    reason: string,
    area: "cogs" | "loss" | "owner" | "expense",
  ) => {
    if (area === "cogs") cogsMissing = true;
    if (area === "loss") lossMissing = true;
    if (area === "owner") ownerMissing = true;
    if (area === "expense") expenseMissing = true;
    const name = productName(productId, products, snapshots);
    const key = `${productId}:${reason}`;
    const existing = missing.get(key);
    if (existing) existing.count += 1;
    else missing.set(key, { productId, productName: name, count: 1, reason });
  };

  const salesEntries: ReportEntry[] = [];
  const cogsEntries: ReportEntry[] = [];
  const ownerEntries: ReportEntry[] = [];
  const productTotals = new Map<string, { sales: number; cogs: number; missing: boolean }>();
  const breakdown: SaleBreakdown = { cash: 0, mpesa: 0, credit: 0, returns: 0, net: 0 };
  let cogs = 0;
  let ownerGoods = 0;

  for (const sale of sales) {
    const productId = text(sale["drink"]);
    if (!productId || productId.startsWith("_")) continue;
    const name = productName(productId, products, snapshots);
    const payment = text(sale["pay"]);
    const price = numOrZero(sale["price"]);
    const isOwner = payment === "owner";
    const cost = saleCost(sale);
    const productTotal = productTotals.get(productId) ?? { sales: 0, cogs: 0, missing: false };

    if (!isOwner) {
      breakdown.net += price;
      if (price < 0) breakdown.returns += -price;
      else if (payment === "cash") breakdown.cash += price;
      else if (payment === "mpesa") breakdown.mpesa += price;
      else if (payment === "deni") breakdown.credit += price;
      productTotal.sales += price;
      salesEntries.push(
        entryBase(
          sale,
          `sale:${text(sale["id"])}`,
          `${price < 0 ? "Return" : "Sale"} · ${name} · ${payment === "deni" ? "Credit" : payment === "mpesa" ? "M-Pesa" : "Cash"}`,
          price,
          "sale",
          "t",
          shifts,
        ),
      );
    }

    if (cost.missing || cost.cost === null) {
      if (isOwner) {
        addMissing(productId, "Owner consumption buying price", "owner");
        ownerEntries.push(
          entryBase(
            sale,
            `owner-goods:${text(sale["id"])}`,
            `Owner goods · ${name}`,
            null,
            "owner",
            "t",
            shifts,
            NOT_RECORDED,
          ),
        );
      } else {
        addMissing(productId, "Sale buying price", "cogs");
        productTotal.missing = true;
        cogsEntries.push(
          entryBase(
            sale,
            `cogs:${text(sale["id"])}`,
            `Cost · ${name}`,
            null,
            "cogs",
            "t",
            shifts,
            NOT_RECORDED,
          ),
        );
      }
    } else if (isOwner) {
      ownerGoods += cost.cost;
      ownerEntries.push(
        entryBase(
          sale,
          `owner-goods:${text(sale["id"])}`,
          `Owner goods at cost · ${name}`,
          -cost.cost,
          "owner",
          "t",
          shifts,
        ),
      );
    } else {
      cogs += cost.cost;
      productTotal.cogs += cost.cost;
      cogsEntries.push(
        entryBase(
          sale,
          `cogs:${text(sale["id"])}`,
          `Cost · ${name}`,
          -cost.cost,
          "cogs",
          "t",
          shifts,
        ),
      );
    }
    if (!isOwner) productTotals.set(productId, productTotal);
  }

  // Owner cash takes have their own pseudo-sale rows. Ledger trigger rows are
  // deliberately not counted a second time.
  for (const sale of sales) {
    if (text(sale["drink"]) !== "_owner_cash") continue;
    const amount = Math.abs(numOrZero(sale["price"]));
    ownerGoods += amount;
    ownerEntries.push(
      entryBase(
        sale,
        `owner-cash:${text(sale["id"])}`,
        "Owner cash take",
        -amount,
        "owner",
        "t",
        shifts,
      ),
    );
  }

  const wasteRows = rows(source["waste"]).filter((waste) =>
    inPeriod(reportTime(waste, "t", shifts), effectivePeriod),
  );
  const debtRows = rows(source["debtEntries"]);
  const lossOperationId = (entry: Row) => text(entry["operation_id"]) || text(entry["operationId"]);
  const wasteLossOperations = new Set(wasteRows.map(lossOperationId).filter(Boolean));
  const debtWriteoffOperations = new Set(
    debtRows
      .filter(
        (debt) =>
          text(debt["kind"]) === "writeoff" &&
          inPeriod(reportTime(debt, "t", shifts), effectivePeriod),
      )
      .map(lossOperationId)
      .filter(Boolean),
  );
  const countedLossOperations = new Set<string>();

  const expenseEntries: ReportEntry[] = [];
  const lossEntries: ReportEntry[] = [];
  const surplusEntries: ReportEntry[] = [];
  const taxEntries: ReportEntry[] = [];
  const interestEntries: ReportEntry[] = [];
  let expenses = 0;
  let losses = 0;
  let surplus = 0;
  let tax = 0;
  let interest = 0;
  let equipmentBought = 0;
  let loanRepayments = 0;

  // Food meals have no cash/M-Pesa movement. Their immutable batch snapshots
  // still belong in profit: staff meals are expenses and owner meals are
  // owner takings at cost. Never price them from today's product row.
  const foodMeals = rows(source["foodMeals"]).filter((meal) =>
    inPeriod(reportTime(meal, "occurred_at", shifts), effectivePeriod),
  );
  for (const meal of foodMeals) {
    const productId = text(meal["product_id"]);
    const mealType = text(meal["meal_type"]);
    const quantity = num(meal["quantity"]);
    const totalCost = num(meal["total_cost"]);
    const person = text(meal["person_name"], "Meal");
    const name = productName(productId, products, snapshots);
    const label = `${mealType === "owner" ? "Owner meal" : "Staff meal"} · ${person} · ${name}`;
    const id = `food-meal:${text(meal["id"])}`;
    if (quantity === null || quantity <= 0 || totalCost === null || totalCost < 0) {
      addMissing(
        productId,
        "Food meal buying price or quantity",
        mealType === "owner" ? "owner" : "expense",
      );
      (mealType === "owner" ? ownerEntries : expenseEntries).push(
        entryBase(
          meal,
          id,
          label,
          null,
          mealType === "owner" ? "owner" : "expense",
          "occurred_at",
          shifts,
          NOT_RECORDED,
        ),
      );
      continue;
    }
    if (mealType === "owner") {
      ownerGoods += totalCost;
      ownerEntries.push(entryBase(meal, id, label, -totalCost, "owner", "occurred_at", shifts));
    } else {
      expenses += totalCost;
      expenseEntries.push(entryBase(meal, id, label, -totalCost, "expense", "occurred_at", shifts));
    }
  }

  const relevantMoney = money.filter((entry) => {
    const category = text(entry["category"]);
    if (category === "Bills" && text(entry["frequency"]) === "monthly") return true;
    return inPeriod(reportTime(entry, "occurred_at", shifts), effectivePeriod);
  });

  for (const entry of relevantMoney) {
    const category = text(entry["category"]);
    const amount = Math.abs(numOrZero(entry["amount"]));
    const timeKey = "occurred_at";
    if (expenseCategories.has(category)) {
      const allocations =
        category === "Bills" && text(entry["frequency"]) === "monthly"
          ? monthAllocation(entry, effectivePeriod, asOf, shifts)
          : [
              entryBase(
                entry,
                `money:${text(entry["id"])}`,
                category,
                -amount,
                "expense",
                timeKey,
                shifts,
              ),
            ];
      for (const allocation of allocations) {
        expenseEntries.push(allocation);
        expenses += Math.abs(allocation.amount ?? 0);
      }
    } else if (category === "Shortage" || category === "Stock loss") {
      const operationId = lossOperationId(entry);
      if (
        operationId &&
        (wasteLossOperations.has(operationId) ||
          debtWriteoffOperations.has(operationId) ||
          countedLossOperations.has(operationId))
      ) {
        continue;
      }
      lossEntries.push(
        entryBase(
          entry,
          `loss:${text(entry["id"])}`,
          `Loss · ${category === "Shortage" ? "Cash short" : "Missing stock"}`,
          -amount,
          "loss",
          timeKey,
          shifts,
        ),
      );
      losses += amount;
      if (operationId) countedLossOperations.add(operationId);
    } else if (category === "Surplus") {
      surplusEntries.push(
        entryBase(
          entry,
          `surplus:${text(entry["id"])}`,
          "Surplus",
          amount,
          "surplus",
          timeKey,
          shifts,
        ),
      );
      surplus += amount;
    } else if (category === "Tax") {
      taxEntries.push(
        entryBase(entry, `tax:${text(entry["id"])}`, "Tax", -amount, "tax", timeKey, shifts),
      );
      tax += amount;
    } else if (category === "Loan interest") {
      interestEntries.push(
        entryBase(
          entry,
          `interest:${text(entry["id"])}`,
          "Loan interest",
          -amount,
          "interest",
          timeKey,
          shifts,
        ),
      );
      interest += amount;
    } else if (category === "Equipment bought") {
      equipmentBought += amount;
    } else if (category === "Loan repayment") {
      loanRepayments += amount;
    } else if (category === "Owner took" && text(entry["source_type"]) !== "owner_cash_take") {
      ownerEntries.push(
        entryBase(
          entry,
          `owner-manual:${text(entry["id"])}`,
          "Owner cash take",
          -amount,
          "owner",
          timeKey,
          shifts,
        ),
      );
      ownerGoods += amount;
    }
  }

  // Recorded waste and debt write-offs are losses. Shift variance is kept in
  // reconciliation and is not silently converted into a profit/loss entry.
  for (const waste of wasteRows) {
    const operationId = lossOperationId(waste);
    if (operationId && countedLossOperations.has(operationId)) continue;
    const productId = text(waste["drink"]);
    const savedProduct = row(waste["cost_snapshot"]);
    const quantity = num(waste["qty"]);
    const canonicalQuantity =
      quantity === null
        ? null
        : num(savedProduct["keg"]) === 1 || text(savedProduct["product_type"]) === "food"
          ? quantity
          : quantity * (num(savedProduct["size"]) ?? 0);
    // Older waste rows have no reliable cost snapshot. Do not substitute the
    // product's current buying price or current pack structure for a loss.
    const unitCost = num(waste["unit_cost"]) ?? productUnitCost(savedProduct);
    const reason = text(waste["reason"] ?? waste["note"], "Missing stock");
    const label = /spoil|leftover|expired/i.test(reason) ? "Spoilage" : "Missing stock";
    if (
      canonicalQuantity === null ||
      canonicalQuantity <= 0 ||
      unitCost === null ||
      unitCost <= 0
    ) {
      addMissing(productId, "Stock loss buying price", "loss");
      lossEntries.push(
        entryBase(
          waste,
          `waste:${text(waste["id"])}`,
          `Loss · ${label} · ${productName(productId, products, snapshots)}`,
          null,
          "loss",
          "t",
          shifts,
          NOT_RECORDED,
        ),
      );
    } else {
      const amount = roundKes(canonicalQuantity * unitCost);
      losses += amount;
      lossEntries.push(
        entryBase(
          waste,
          `waste:${text(waste["id"])}`,
          `Loss · ${label} · ${productName(productId, products, snapshots)}`,
          -amount,
          "loss",
          "t",
          shifts,
        ),
      );
    }
    if (operationId) countedLossOperations.add(operationId);
  }
  for (const debt of debtRows) {
    if (text(debt["kind"]) !== "writeoff") continue;
    if (!inPeriod(reportTime(debt, "t", shifts), effectivePeriod)) continue;
    const operationId = lossOperationId(debt);
    if (
      operationId &&
      (wasteLossOperations.has(operationId) || countedLossOperations.has(operationId))
    ) {
      continue;
    }
    const amount = Math.abs(numOrZero(debt["amount"]));
    losses += amount;
    if (operationId) countedLossOperations.add(operationId);
    lossEntries.push(
      entryBase(
        debt,
        `debt-writeoff:${text(debt["id"])}`,
        `Loss · Written-off debt · ${text(debt["customer_name"])}`,
        -amount,
        "loss",
        "t",
        shifts,
      ),
    );
  }

  // A finished batch contributes only its explicitly recorded loss quantities.
  // Sold and meal quantities are already represented above; carried-forward
  // stock is not a loss. All quantities and unit costs come from the batch
  // snapshot, never from the product's current price or a reconstructed count.
  const foodBatches = rows(source["foodBatches"]);
  for (const batch of foodBatches) {
    const finishedAt = num(batch["finished_at"]);
    if (finishedAt === null || !inPeriod(finishedAt, effectivePeriod)) continue;
    const spoiled = num(batch["spoiled"]);
    const unexplained = num(batch["unexplained"]);
    const writtenOff = num(batch["written_off"]);
    const productId = text(batch["product_id"]);
    const name = productName(productId, products, snapshots);
    const id = `food-batch-loss:${text(batch["id"])}`;
    if (spoiled === null || unexplained === null || writtenOff === null) {
      addMissing(productId, "Food batch loss quantity", "loss");
      lossEntries.push(
        entryBase(
          batch,
          id,
          `Food batch loss · ${name}`,
          null,
          "loss",
          "finished_at",
          shifts,
          NOT_RECORDED,
        ),
      );
      continue;
    }
    const lossQuantity = spoiled + unexplained + writtenOff;
    if (lossQuantity <= 0) continue;
    const unitCost = num(batch["unit_cost"]);
    if (unitCost === null || unitCost < 0) {
      addMissing(productId, "Food batch loss buying price", "loss");
      lossEntries.push(
        entryBase(
          batch,
          id,
          `Food batch loss · ${name}`,
          null,
          "loss",
          "finished_at",
          shifts,
          NOT_RECORDED,
        ),
      );
      continue;
    }
    const amount = roundKes(lossQuantity * unitCost);
    losses += amount;
    lossEntries.push(
      entryBase(
        batch,
        id,
        `Food batch loss · ${name} · spoiled ${spoiled}, unexplained ${unexplained}, written off ${writtenOff}`,
        -amount,
        "loss",
        "finished_at",
        shifts,
      ),
    );
  }

  const profitStatus: ReportStatus =
    cogsMissing || lossMissing || expenseMissing ? INCOMPLETE : "available";
  const realValue = valueOf(
    roundKes(breakdown.net - cogs - expenses - losses + surplus),
    profitStatus,
  );
  const grossValue = valueOf(
    roundKes(breakdown.net - cogs),
    cogsMissing ? INCOMPLETE : "available",
  );
  const cogsValue = valueOf(roundKes(cogs), cogsMissing ? INCOMPLETE : "available");
  const lossesValue = valueOf(roundKes(losses), lossMissing ? INCOMPLETE : "available");
  const ownerValue = valueOf(roundKes(ownerGoods), ownerMissing ? INCOMPLETE : "available");
  const taxRecorded = taxEntries.length > 0;
  const interestRecorded = interestEntries.length > 0;
  const beforeTax = !taxRecorded && !interestRecorded;
  const netValue = valueOf(roundKes((realValue.value ?? 0) - tax - interest), profitStatus);
  const leftStatus: ReportStatus =
    profitStatus === INCOMPLETE || ownerMissing ? INCOMPLETE : "available";
  const leftValue = valueOf(
    roundKes(((beforeTax ? realValue.value : netValue.value) ?? 0) - ownerGoods),
    leftStatus,
  );
  const salesAndCogsEntries = [...salesEntries, ...cogsEntries];
  const realEntries = [
    ...salesAndCogsEntries,
    ...expenseEntries,
    ...lossEntries,
    ...surplusEntries,
  ];
  const netEntries = [...realEntries, ...taxEntries, ...interestEntries];
  const lines = [
    line(
      "sales",
      "Sales",
      valueOf(roundKes(breakdown.net)),
      "add",
      salesEntries,
      "Cash, M-Pesa and credit, less returns",
    ),
    line("cogs", "Cost of goods sold", cogsValue, "subtract", cogsEntries),
    line("gross", "Gross profit", grossValue, "result", salesAndCogsEntries),
    line(
      "expenses",
      "Running expenses",
      valueOf(roundKes(expenses), expenseMissing ? INCOMPLETE : "available"),
      "subtract",
      expenseEntries,
      "Lunch, transport, charges, other, wages, rent, bills, licences and repairs",
    ),
    line(
      "losses",
      "Loss",
      lossesValue,
      "subtract",
      lossEntries,
      "Cash short, spoilage, missing stock and written-off debt",
    ),
    line("surplus", "Surplus", valueOf(roundKes(surplus)), "add", surplusEntries),
    line(
      "real",
      beforeTax ? "Real profit (before tax)" : "Real profit",
      realValue,
      "result",
      realEntries,
    ),
  ];
  if (taxRecorded) lines.push(line("tax", "Tax", valueOf(roundKes(tax)), "subtract", taxEntries));
  if (interestRecorded)
    lines.push(
      line("interest", "Loan interest", valueOf(roundKes(interest)), "subtract", interestEntries),
    );
  lines.push(
    line("net", "Net profit after tax and interest", netValue, "result", netEntries),
    line("owner", "Owner takings", ownerValue, "subtract", ownerEntries, "Cash and goods at cost"),
    line("left", "Left in business", leftValue, "result", [...netEntries, ...ownerEntries]),
  );

  const topProducts = [...productTotals.entries()]
    .map(([productId, totals]) => ({
      productId,
      productName: productName(productId, products, snapshots),
      sales: roundKes(totals.sales),
      cogs: roundKes(totals.cogs),
      profit: valueOf(
        roundKes(totals.sales - totals.cogs),
        totals.missing ? INCOMPLETE : "available",
      ),
    }))
    .sort((first, second) => {
      const firstRank =
        first.profit.status === "available" ? (first.profit.value ?? -Infinity) : -Infinity;
      const secondRank =
        second.profit.status === "available" ? (second.profit.value ?? -Infinity) : -Infinity;
      return secondRank - firstRank || first.productName.localeCompare(second.productName);
    })
    .slice(0, 5);

  return {
    real: realValue,
    sales: breakdown,
    cogs: cogsValue,
    grossProfit: grossValue,
    expenses: valueOf(roundKes(expenses), expenseMissing ? INCOMPLETE : "available"),
    losses: lossesValue,
    surplus: valueOf(roundKes(surplus)),
    tax: valueOf(roundKes(tax)),
    interest: valueOf(roundKes(interest)),
    taxRecorded,
    interestRecorded,
    beforeTax: !taxRecorded && !interestRecorded,
    netProfit: netValue,
    ownerTakings: ownerValue,
    leftInBusiness: leftValue,
    equipmentBought: valueOf(roundKes(equipmentBought)),
    loanRepayments: valueOf(roundKes(loanRepayments)),
    lines,
    missingPrices: [...missing.values()],
    topProducts,
  };
}

function normalizeAccounts(statement: Row): {
  accounts: AccountReport[];
  availability: ReportStatus;
  partial: boolean;
} {
  if (!statement["cash"] || !statement["mpesa"]) {
    return { accounts: [], availability: NOT_AVAILABLE, partial: false };
  }
  const accounts = (["cash", "mpesa"] as const).map((id) => {
    const account = row(statement[id]);
    const rawCategories = row(account["categories"]);
    const categories: AccountCategory[] = MONEY_CATEGORIES.map((category) => {
      const total = row(rawCategories[category]);
      return {
        category,
        in: numOrZero(total["in"]),
        out: numOrZero(total["out"]),
        net: numOrZero(total["net"]),
      };
    });
    const entries = rows(account["entries"]).map((entry, index) => ({
      id: `${id}:${text(entry["id"])}:${text(entry["account"])}:${index}`,
      label: text(entry["category"], "Money movement"),
      note: text(entry["reason"] ?? entry["note"]),
      occurredAt: numOrZero(entry["occurred_at"]),
      amount: numOrZero(entry["effect"]),
      status: "available" as const,
      kind: "money" as const,
      account: text(entry["account"], id),
      ...(text(entry["shift_id"]) ? { shiftId: text(entry["shift_id"]) } : {}),
    }));
    return {
      id,
      label: id === "cash" ? "Cash" : "M-Pesa",
      opening: numOrZero(account["opening"]),
      in: numOrZero(account["in"]),
      out: numOrZero(account["out"]),
      closing: numOrZero(account["balance"]),
      categories,
      entries,
    };
  });
  return {
    accounts,
    availability: "available",
    partial: bool(statement["clamped_from"]),
  };
}

function nullableValue(value: unknown): ReportValue {
  const parsed = num(value);
  return parsed === null ? notRecordedValue() : valueOf(parsed);
}

function difference(counted: ReportValue, expected: ReportValue): ReportValue {
  if (
    counted.status !== "available" ||
    expected.status !== "available" ||
    counted.value === null ||
    expected.value === null
  ) {
    return notRecordedValue();
  }
  return valueOf(counted.value - expected.value);
}

function shiftReports(source: Source, period: Period, cutoverAt: number): ShiftReport[] {
  const revisions = rows(source["shiftCounts"]);
  return rows(source["shifts"])
    .filter((shift) => {
      const openAt = numOrZero(shift["open_at"]);
      return openAt >= Math.max(period.from, cutoverAt) && openAt < period.until;
    })
    .map((shift) => {
      const id = text(shift["id"]);
      const closeCounts = row(shift["close_counts"]);
      const shiftRevisions = revisions
        .filter((revision) => text(revision["shift_id"]) === id)
        .sort((first, second) => numOrZero(second["revision"]) - numOrZero(first["revision"]));
      const latest = shiftRevisions[0] ?? {};
      const expectedCash = nullableValue(closeCounts["expected_cash"] ?? latest["expected_cash"]);
      const expectedMpesa = nullableValue(
        closeCounts["expected_mpesa"] ?? latest["expected_mpesa"],
      );
      const expectedDebt = nullableValue(
        closeCounts["expected_debt"] ?? closeCounts["expected_deni"] ?? latest["expected_debt"],
      );
      const countedCash =
        num(shift["close_cash"]) !== null && shift["close_at"] !== null
          ? valueOf(numOrZero(shift["close_cash"]))
          : nullableValue(latest["counted_cash"]);
      const countedMpesa =
        num(shift["close_mpesa"]) !== null && shift["close_at"] !== null
          ? valueOf(numOrZero(shift["close_mpesa"]))
          : nullableValue(latest["counted_mpesa"]);
      const countedDebt =
        num(shift["close_deni"]) !== null && shift["close_at"] !== null
          ? valueOf(numOrZero(shift["close_deni"]))
          : nullableValue(latest["counted_debt"]);
      return {
        id,
        name: text(shift["user_name"], "Team member"),
        openAt: numOrZero(shift["open_at"]),
        closeAt: num(shift["close_at"]),
        cash: {
          expected: expectedCash,
          counted: countedCash,
          difference: difference(countedCash, expectedCash),
        },
        mpesa: {
          expected: expectedMpesa,
          counted: countedMpesa,
          difference: difference(countedMpesa, expectedMpesa),
        },
        debt: {
          expected: expectedDebt,
          counted: countedDebt,
          difference: difference(countedDebt, expectedDebt),
        },
      };
    })
    .sort((first, second) => second.openAt - first.openAt);
}

function customerDebtReport(
  source: Source,
  asOf: number,
  now: number,
): BalanceReport<CustomerDebt> {
  const debts = rows(source["debts"]);
  if (asOf >= now) {
    const items = debts
      .map((debt) => {
        const amount = num(debt["amount"]);
        return {
          customerName: text(debt["name"]),
          balance: amount === null ? notRecordedValue() : valueOf(Math.max(0, amount)),
        };
      })
      .filter((item) => item.balance.status !== "available" || item.balance.value !== 0)
      .sort((first, second) => (second.balance.value ?? 0) - (first.balance.value ?? 0));
    const unavailable = items.some((item) => item.balance.status !== "available");
    return {
      status: unavailable ? NOT_RECORDED : "available",
      value: unavailable ? null : sum(items.map((item) => item.balance.value ?? 0)),
      items,
    };
  }

  const entries = rows(source["debtEntries"]);
  const snapshots = rows(source["debtSnapshots"]);
  const names = new Set<string>([
    ...debts.map((debt) => text(debt["name"])),
    ...entries.map((entry) => text(entry["customer_name"])),
    ...snapshots.map((snapshot) => text(snapshot["customer_name"])),
  ]);
  if (names.size === 0) return { status: NOT_RECORDED, value: null, items: [] };
  const items: CustomerDebt[] = [];
  for (const name of [...names].sort()) {
    const eligible = snapshots
      .filter(
        (snapshot) =>
          text(snapshot["customer_name"]) === name && numOrZero(snapshot["snapshot_at"]) < asOf,
      )
      .sort(
        (first, second) =>
          numOrZero(first["snapshot_at"]) - numOrZero(second["snapshot_at"]) ||
          numOrZero(first["id"]) - numOrZero(second["id"]),
      );
    const snapshot = eligible.at(-1);
    if (!snapshot || num(snapshot["entry_id"]) === null) {
      items.push({ customerName: name, balance: notRecordedValue() });
      continue;
    }
    const snapshotAt = numOrZero(snapshot["snapshot_at"]);
    const snapshotEntry = numOrZero(snapshot["entry_id"]);
    const snapshotCreatedAt = numOrZero(snapshot["created_at"]);
    const sameTime = eligible.filter(
      (candidate) => numOrZero(candidate["snapshot_at"]) === snapshotAt,
    );
    const amounts = new Set(sameTime.map((candidate) => numOrZero(candidate["amount"])));
    const laterEntry = entries.some((entry) => {
      if (text(entry["customer_name"]) !== name) return false;
      const entryTime = numOrZero(entry["t"]);
      const entryId = numOrZero(entry["id"]);
      if (entryTime >= asOf) return false;
      return entryTime > snapshotAt || (entryTime === snapshotAt && entryId > snapshotEntry);
    });
    const backfilledBeforeSnapshot = entries.some((entry) => {
      if (text(entry["customer_name"]) !== name) return false;
      const entryTime = numOrZero(entry["t"]);
      const entryId = numOrZero(entry["id"]);
      if (entryTime > snapshotAt || entryId === snapshotEntry) return false;
      // An identity below the snapshot entry was present before that write.
      // A later identity with an older economic time is a backfill; without a
      // trustworthy sync timestamp we cannot prove it was in the snapshot.
      if (entryId < snapshotEntry) return false;
      const syncedAt = num(entry["synced_at"] ?? entry["created_at"]);
      return (
        syncedAt === null ||
        syncedAt > snapshotCreatedAt ||
        (syncedAt === snapshotCreatedAt && entryId > snapshotEntry)
      );
    });
    // A balanceAfter snapshot is exact even when it was captured later. If a
    // later economic entry has no snapshot, however, the past balance is not
    // knowable and must not be reconstructed from today's customer row.
    if (amounts.size !== 1 || laterEntry || backfilledBeforeSnapshot) {
      items.push({ customerName: name, balance: notRecordedValue() });
      continue;
    }
    items.push({
      customerName: name,
      balance: valueOf(Math.max(0, roundKes(numOrZero(snapshot["amount"])))),
    });
  }
  const unavailable = items.some((item) => item.balance.status !== "available");
  return {
    status: unavailable ? NOT_RECORDED : "available",
    value: unavailable ? null : sum(items.map((item) => item.balance.value ?? 0)),
    items,
  };
}

function stockReport(source: Source, asOf: number, now: number): BalanceReport<StockItem> {
  const drinks = rows(source["drinks"]);
  if (asOf >= now) {
    const items = drinks.map((drink) => {
      const productId = text(drink["id"]);
      const rawQuantity = num(drink["stock_ml"]);
      const quantity = rawQuantity === null ? null : Math.max(0, rawQuantity);
      const unitCost = productUnitCost(drink);
      const missing = quantity !== null && quantity > 0 && (unitCost === null || unitCost <= 0);
      return {
        productId,
        productName: text(drink["name"], productId),
        quantity,
        unitCost,
        value:
          rawQuantity === null
            ? notRecordedValue()
            : missing
              ? incompleteValue()
              : valueOf(roundKes((quantity ?? 0) * (unitCost ?? 0))),
      };
    });
    const unavailable = items.some((item) => item.value.status === NOT_RECORDED);
    const incomplete = items.some((item) => item.value.status === INCOMPLETE);
    const status = unavailable ? NOT_RECORDED : incomplete ? INCOMPLETE : "available";
    return {
      status,
      value: status === "available" ? sum(items.map((item) => item.value.value ?? 0)) : null,
      items,
    };
  }

  const snapshots = rows(source["stockSnapshots"]);
  const productIds = new Set<string>([
    ...drinks.map((drink) => text(drink["id"])),
    ...snapshots.map((snapshot) => text(snapshot["product_id"])),
  ]);
  if (productIds.size === 0) return { status: NOT_RECORDED, value: null, items: [] };
  const products = new Map(drinks.map((drink) => [text(drink["id"]), drink]));
  const items: StockItem[] = [];
  for (const productId of [...productIds].sort()) {
    const eligible = snapshots
      .filter(
        (snapshot) =>
          text(snapshot["product_id"]) === productId && numOrZero(snapshot["snapshot_at"]) < asOf,
      )
      .sort(
        (first, second) =>
          numOrZero(first["snapshot_at"]) - numOrZero(second["snapshot_at"]) ||
          numOrZero(first["id"]) - numOrZero(second["id"]),
      );
    const snapshot = eligible.at(-1);
    const name = productName(productId, products, snapshots);
    if (!snapshot) {
      items.push({
        productId,
        productName: name,
        quantity: null,
        unitCost: null,
        value: notRecordedValue(),
      });
      continue;
    }
    const snapshotAt = numOrZero(snapshot["snapshot_at"]);
    const snapshotCreatedAt = numOrZero(snapshot["created_at"]);
    const backfilledBeforeSnapshot = snapshots.some((candidate) => {
      if (text(candidate["product_id"]) !== productId || candidate === snapshot) return false;
      const candidateTime = numOrZero(candidate["snapshot_at"]);
      return candidateTime <= snapshotAt && numOrZero(candidate["created_at"]) > snapshotCreatedAt;
    });
    const sameTime = eligible.filter(
      (candidate) => numOrZero(candidate["snapshot_at"]) === snapshotAt,
    );
    const quantities = new Set(sameTime.map((candidate) => num(candidate["stock_ml"])));
    const costs = new Set(
      sameTime.map(
        (candidate) =>
          num(candidate["unit_cost"]) ?? productUnitCost(row(candidate["product_snapshot"])),
      ),
    );
    const rawQuantity = num(snapshot["stock_ml"]);
    if (
      rawQuantity === null ||
      quantities.size !== 1 ||
      costs.size !== 1 ||
      backfilledBeforeSnapshot
    ) {
      items.push({
        productId,
        productName: name,
        quantity: null,
        unitCost: null,
        value: notRecordedValue(),
      });
      continue;
    }
    const quantity = Math.max(0, rawQuantity);
    const snapshotProduct = row(snapshot["product_snapshot"]);
    const unitCost = num(snapshot["unit_cost"]) ?? productUnitCost(snapshotProduct);
    // An unknown-cost marker must remain Not recorded even when its quantity
    // is zero; otherwise a fabricated zero balance could look exact.
    const missing = unitCost === null || unitCost <= 0;
    items.push({
      productId,
      productName: name,
      quantity,
      unitCost,
      value: missing ? notRecordedValue() : valueOf(roundKes(quantity * unitCost)),
    });
  }
  const unavailable = items.some((item) => item.value.status === NOT_RECORDED);
  const incomplete = items.some((item) => item.value.status === INCOMPLETE);
  const status = unavailable ? NOT_RECORDED : incomplete ? INCOMPLETE : "available";
  return {
    status,
    value: status === "available" ? sum(items.map((item) => item.value.value ?? 0)) : null,
    items,
  };
}

function unavailableReport(source: Source): OwnerMoneyReport {
  const from = numOrZero(source["from"]);
  const until = numOrZero(source["until"]);
  const previousFrom = numOrZero(source["previousFrom"]);
  const previousUntil = numOrZero(source["previousUntil"]);
  const generatedAt = numOrZero(source["now"]) || Date.now();
  const bar = row(source["bar"]);
  const profit = emptyProfit();
  return {
    barName: text(bar["name"], "Bar"),
    from,
    until,
    previousFrom,
    previousUntil,
    asOf: numOrZero(source["asOf"]) || generatedAt,
    generatedAt,
    availability: NOT_AVAILABLE,
    partial: false,
    profit,
    topProducts: [],
    money: {
      availability: NOT_AVAILABLE,
      partial: false,
      accounts: [],
      shifts: [],
      debt: { status: NOT_AVAILABLE, value: null, items: [] },
      stock: { status: NOT_AVAILABLE, value: null, items: [] },
    },
  };
}

/** The sole business-rule calculation used by the screen, CSV and PDF. */
export function calculateOwnerMoneyReport(input: unknown): OwnerMoneyReport {
  const source = row(input);
  const statement = row(source["statement"]);
  const cutover = row(source["cutover"]);
  const cutoverAt = numOrZero(cutover["cutover_at"]);
  if (!cutover["cutover_at"] || statement["cutover_required"] || statement["before_cutover"]) {
    return unavailableReport(source);
  }

  const from = numOrZero(source["from"]);
  const until = numOrZero(source["until"]);
  const previousFrom = numOrZero(source["previousFrom"]);
  const previousUntil = numOrZero(source["previousUntil"]);
  const generatedAt = numOrZero(source["now"]) || Date.now();
  const asOf = Math.min(numOrZero(source["asOf"]) || generatedAt, generatedAt);
  const current = calculateProfit(source, { from, until }, cutoverAt, asOf);
  const previous = calculateProfit(
    source,
    { from: previousFrom, until: previousUntil },
    cutoverAt,
    asOf,
  );
  const comparison: ReportValue =
    current.real.status === "available" &&
    previous.real.status === "available" &&
    current.real.value !== null &&
    previous.real.value !== null
      ? valueOf(current.real.value - previous.real.value)
      : current.real.status === "available"
        ? valueOf(null, previous.real.status)
        : valueOf(null, current.real.status);
  current.previousReal = previous.real;
  current.comparison = comparison;
  const accounts = normalizeAccounts(statement);
  const bar = row(source["bar"]);
  return {
    barName: text(bar["name"], "Bar"),
    from,
    until,
    previousFrom,
    previousUntil,
    asOf,
    generatedAt,
    availability: "available",
    partial: accounts.partial || current.real.status === NOT_AVAILABLE,
    profit: current,
    topProducts: current.topProducts,
    money: {
      availability: accounts.availability,
      partial: accounts.partial,
      accounts: accounts.accounts,
      shifts: shiftReports(source, { from, until }, cutoverAt),
      debt: customerDebtReport(source, asOf, generatedAt),
      stock: stockReport(source, asOf, generatedAt),
    },
  };
}

function csvCell(value: unknown): string {
  return `"${String(value ?? "").replaceAll('"', '""')}"`;
}

function exportValue(value: ReportValue): string {
  return value.status === "available" && value.value !== null ? String(value.value) : value.status;
}

function exportEntryAmount(entry: ReportEntry): string {
  return entry.status === "available" && entry.amount !== null
    ? String(entry.amount)
    : entry.status;
}

/** CSV and PDF deliberately consume this same report object, never dashboard
 * rows or browser-side sales summaries. */
export function ownerMoneyReportToCsv(report: OwnerMoneyReport): string {
  const reportAvailable = report.availability === "available";
  const salesNumber = (value: number) => (reportAvailable ? String(value) : NOT_AVAILABLE);
  const output: unknown[][] = [
    ["Bar", report.barName],
    ["Period from", new Date(report.from).toISOString()],
    ["Period until (exclusive)", new Date(report.until).toISOString()],
    ["As at", new Date(report.asOf).toISOString()],
    ["Date generated", new Date(report.generatedAt).toISOString()],
    ["Availability", report.availability],
    ["Partial period", report.partial ? `${NOT_AVAILABLE} before the opening count` : "available"],
    [],
    ["DID I MAKE MONEY?"],
    ["Line", "Amount KES", "Status", "Detail"],
    ...report.profit.lines.map((item) => [
      item.label,
      item.status === "available" && item.amount !== null ? String(item.amount) : item.status,
      item.status,
      item.detail,
    ]),
    ["Sales cash", salesNumber(report.profit.sales.cash)],
    ["Sales M-Pesa", salesNumber(report.profit.sales.mpesa)],
    ["Sales credit", salesNumber(report.profit.sales.credit)],
    ["Less returns", salesNumber(report.profit.sales.returns)],
    ["Previous Real profit", exportValue(report.profit.previousReal ?? unavailableValue())],
    ["Real profit comparison", exportValue(report.profit.comparison ?? unavailableValue())],
    ["Equipment bought (excluded from profit)", exportValue(report.profit.equipmentBought)],
    ["Loan repayments (not interest)", exportValue(report.profit.loanRepayments)],
    [],
    ["Top 5 products by profit"],
    ["Product", "Sales KES", "COGS KES", "Profit KES", "Status"],
    ...report.topProducts.map((product) => [
      product.productName,
      String(product.sales),
      String(product.cogs),
      exportValue(product.profit),
      product.profit.status,
    ]),
    [],
    ["WHERE IS MY MONEY?"],
    ["Account", "Opening KES", "In KES", "Out KES", "Closing KES"],
    ...report.money.accounts.map((account) => [
      account.label,
      String(account.opening),
      String(account.in),
      String(account.out),
      String(account.closing),
    ]),
    [],
    ["Account", "Category", "In KES", "Out KES", "Net KES"],
    ...report.money.accounts.flatMap((account) =>
      account.categories.map((category) => [
        account.label,
        category.category,
        String(category.in),
        String(category.out),
        String(category.net),
      ]),
    ),
    [],
    ["Shift", "Opened", "Account", "Expected KES", "Counted KES", "Difference KES"],
    ...report.money.shifts.flatMap((shift) =>
      (["cash", "mpesa", "debt"] as const).map((account) => [
        shift.name,
        new Date(shift.openAt).toISOString(),
        account,
        exportValue(shift[account].expected),
        exportValue(shift[account].counted),
        exportValue(shift[account].difference),
      ]),
    ),
    [],
    [
      "Customer debt as at",
      new Date(report.asOf).toISOString(),
      exportValue(valueOf(report.money.debt.value, report.money.debt.status)),
    ],
    ["Customer", "Balance KES", "Status"],
    ...report.money.debt.items.map((item) => [
      item.customerName,
      exportValue(item.balance),
      item.balance.status,
    ]),
    [],
    [
      "Stock value as at",
      new Date(report.asOf).toISOString(),
      exportValue(valueOf(report.money.stock.value, report.money.stock.status)),
    ],
    ["Product", "Quantity", "Unit cost KES", "Value KES", "Status"],
    ...report.money.stock.items.map((item) => [
      item.productName,
      item.quantity === null ? NOT_RECORDED : String(item.quantity),
      item.unitCost === null || item.unitCost <= 0 ? NOT_RECORDED : String(item.unitCost),
      exportValue(item.value),
      item.value.status,
    ]),
    [],
    ["Missing buying prices"],
    ...report.profit.missingPrices.map((item) => [
      item.productName,
      item.reason,
      String(item.count),
    ]),
  ];
  return output.map((rowValue) => rowValue.map(csvCell).join(",")).join("\r\n");
}

function pdfText(value: unknown): string {
  return String(value ?? "")
    .replaceAll("−", "-")
    .replaceAll("–", "-")
    .replaceAll("—", "-")
    .replaceAll("’", "'")
    .replaceAll("“", '"')
    .replaceAll("”", '"')
    .replace(/[^\x20-\x7E]/g, "?");
}

function pdfEscape(value: string): string {
  return pdfText(value).replaceAll("\\", "\\\\").replaceAll("(", "\\(").replaceAll(")", "\\)");
}

function wrapPdf(value: unknown, width = 88): string[] {
  const words = pdfText(value).split(/\s+/).filter(Boolean);
  const lines: string[] = [];
  let current = "";
  for (const word of words) {
    if (!current) current = word;
    else if (`${current} ${word}`.length <= width) current += ` ${word}`;
    else {
      lines.push(current);
      current = word;
    }
  }
  if (current) lines.push(current);
  return lines.length ? lines : [""];
}

/** A small dependency-free, ASCII PDF writer. It uses standard Helvetica and
 * paginated wrapped lines, so the result remains readable on a phone. */
export function ownerMoneyReportToPdf(report: OwnerMoneyReport): string {
  const reportAvailable = report.availability === "available";
  type PdfLine = { text: string; size: number; bold: boolean; gap?: number };
  const lines: PdfLine[] = [];
  const add = (value: unknown, size = 10, bold = false, gap = 0) => {
    for (const part of wrapPdf(value)) lines.push({ text: part, size, bold, gap });
  };
  const heading = (value: string) => add(value, 14, true, 12);
  const label = (value: string) => add(value, 11, true, 7);

  heading(report.barName);
  add(
    `Owner Money report · ${periodLabel(makeMoneyPeriod("custom", nairobiDayKey(report.from), nairobiDayKey(report.from), nairobiDayKey(report.until - 1)))}`,
  );
  add(
    `Period: ${new Date(report.from).toISOString()} to ${new Date(report.until).toISOString()} (exclusive)`,
  );
  add(
    `As at: ${new Date(report.asOf).toISOString()} · Generated: ${new Date(report.generatedAt).toISOString()}`,
  );
  add(
    `Availability: ${report.availability}${report.partial ? " · Not available before the opening count" : ""}`,
  );
  heading("DID I MAKE MONEY?");
  add(
    `Real profit${report.profit.beforeTax ? " (before tax)" : ""}: ${formatReportValue(report.profit.real)}`,
  );
  add(
    `Previous Real profit: ${formatReportValue(report.profit.previousReal ?? unavailableValue())}`,
  );
  add(`Comparison: ${formatReportValue(report.profit.comparison ?? unavailableValue())}`);
  for (const item of report.profit.lines) {
    const amount =
      item.status === "available" && item.amount !== null
        ? `${item.sign === "subtract" ? "-" : ""}${formatKes(item.amount)}`
        : item.status;
    add(`${item.label}: ${amount}${item.detail ? ` · ${item.detail}` : ""}`);
  }
  add(
    reportAvailable
      ? `Sales: cash ${formatKes(report.profit.sales.cash)} · M-Pesa ${formatKes(report.profit.sales.mpesa)} · credit ${formatKes(report.profit.sales.credit)} · less returns ${formatKes(report.profit.sales.returns)}`
      : `Sales: ${NOT_AVAILABLE}`,
  );
  add(
    `Equipment bought: ${formatReportValue(report.profit.equipmentBought)} (excluded from daily profit; equipment wear is not included).`,
  );
  add(`Loan repayments are not interest: ${formatReportValue(report.profit.loanRepayments)}.`);
  if (report.profit.missingPrices.length) {
    label("Add prices");
    for (const item of report.profit.missingPrices)
      add(`${item.productName} · ${item.reason} · ${item.count}`);
  }
  heading("Top 5 products by profit");
  if (!report.topProducts.length) add(reportAvailable ? NOT_RECORDED : NOT_AVAILABLE);
  for (const product of report.topProducts) {
    add(
      `${product.productName}: profit ${formatReportValue(product.profit)} · sales ${formatKes(product.sales)} · COGS ${formatKes(product.cogs)}`,
    );
  }
  heading("WHERE IS MY MONEY?");
  for (const account of report.money.accounts) {
    label(account.label);
    add(
      `Opening ${formatKes(account.opening)} · In ${formatKes(account.in)} · Out ${formatKes(account.out)} · Closing ${formatKes(account.closing)}`,
    );
    for (const category of account.categories) {
      if (category.in === 0 && category.out === 0 && category.net === 0) continue;
      add(
        `  ${category.category}: in ${formatKes(category.in)} · out ${formatKes(category.out)} · net ${formatKes(category.net)}`,
      );
    }
  }
  if (!report.money.accounts.length) add(NOT_AVAILABLE);
  label("Shift reconciliation");
  if (!report.money.shifts.length) add(reportAvailable ? NOT_RECORDED : NOT_AVAILABLE);
  for (const shift of report.money.shifts) {
    add(`${shift.name} · ${new Date(shift.openAt).toISOString()}`);
    for (const [name, values] of [
      ["Cash", shift.cash],
      ["M-Pesa", shift.mpesa],
      ["Debt", shift.debt],
    ] as const) {
      add(
        `  ${name}: expected ${formatReportValue(values.expected)} · counted ${formatReportValue(values.counted)} · difference ${formatReportValue(values.difference)}`,
      );
    }
  }
  label("Customers owed to you");
  add(
    `Total: ${report.money.debt.status === "available" ? formatKes(report.money.debt.value ?? 0) : report.money.debt.status}`,
  );
  for (const item of report.money.debt.items)
    add(`${item.customerName}: ${formatReportValue(item.balance)}`);
  label("Stock value at cost");
  add(
    `Total: ${report.money.stock.status === "available" ? formatKes(report.money.stock.value ?? 0) : report.money.stock.status}`,
  );
  for (const item of report.money.stock.items) {
    if (item.value.status === "available") continue;
    add(
      `${item.productName}: ${formatReportValue(item.value)}${item.quantity === null ? "" : ` · quantity ${item.quantity}`}`,
    );
  }

  const pageLines: PdfLine[][] = [];
  let current: PdfLine[] = [];
  let y = 800;
  for (const item of lines) {
    const height = item.size + 5 + (item.gap ?? 0);
    if (y - height < 42 && current.length) {
      pageLines.push(current);
      current = [];
      y = 800;
    }
    current.push({ ...item, gap: y });
    y -= height;
  }
  if (current.length) pageLines.push(current);
  if (!pageLines.length) pageLines.push([]);

  const objects: string[] = [];
  const pageCount = pageLines.length;
  const fontObject = 3 + pageCount * 2;
  objects[1] = "<< /Type /Catalog /Pages 2 0 R >>";
  const kids = pageLines.map((_, index) => `${3 + index * 2} 0 R`).join(" ");
  objects[2] = `<< /Type /Pages /Count ${pageCount} /Kids [${kids}] >>`;
  pageLines.forEach((page, index) => {
    const pageObject = 3 + index * 2;
    const contentObject = pageObject + 1;
    objects[pageObject] =
      `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] /Resources << /Font << /F1 ${fontObject} 0 R /F2 ${fontObject + 1} 0 R >> >> /Contents ${contentObject} 0 R >>`;
    const stream = page
      .map((item) => {
        const font = item.bold ? "F2" : "F1";
        return `BT /${font} ${item.size} Tf 1 0 0 1 42 ${item.gap} Tm (${pdfEscape(item.text)}) Tj ET`;
      })
      .join("\n");
    objects[contentObject] = `<< /Length ${stream.length} >>\nstream\n${stream}\nendstream`;
  });
  objects[fontObject] = "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>";
  objects[fontObject + 1] = "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica-Bold >>";

  let pdf = "%PDF-1.4\n";
  const offsets: number[] = [0];
  for (let index = 1; index < objects.length; index += 1) {
    if (!objects[index]) continue;
    offsets[index] = pdf.length;
    pdf += `${index} 0 obj\n${objects[index]}\nendobj\n`;
  }
  const xref = pdf.length;
  const count = objects.length;
  pdf += `xref\n0 ${count}\n0000000000 65535 f \n`;
  for (let index = 1; index < count; index += 1) {
    pdf += `${String(offsets[index] ?? 0).padStart(10, "0")} 00000 n \n`;
  }
  pdf += `trailer\n<< /Size ${count} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF`;
  return pdf;
}
