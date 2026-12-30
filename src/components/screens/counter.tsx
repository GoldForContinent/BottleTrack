import { useMemo, useState, type Dispatch, type FormEvent, type SetStateAction } from "react";
import { useServerFn } from "@tanstack/react-start";
import {
  Banknote,
  CircleDollarSign,
  LoaderCircle,
  Minus,
  Plus,
  Smartphone,
  UserRound,
  X,
} from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import {
  Dialog,
  DialogContent,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { recordOwnerCashTake } from "@/lib/kaunta.functions";
import {
  formatKes,
  formatStockLabel,
  isWeightAtSale,
  portionOptions,
  portionPour,
  productCategory,
  roundLinePour,
  roundLineTotal,
} from "@/lib/kaunta.rules";
import { MoneySheet } from "./money";
import {
  type Dashboard,
  type Drink,
  type PaymentType,
  type RoundLine,
  Field,
  EmptyNote,
} from "./shared";
import { runOffline, offlineResultMessage } from "@/lib/kaunta.offline.execution";

const catalogTabs = [
  { id: "popular", label: "Popular" },
  { id: "all", label: "All" },
  { id: "bottles", label: "Bottles" },
  { id: "kegs", label: "Kegs" },
  { id: "goods", label: "Pack items" },
  { id: "food", label: "Food" },
] as const;

type CatalogTab = (typeof catalogTabs)[number]["id"];

const paymentButtons: { id: PaymentType; label: string; icon: typeof Banknote }[] = [
  { id: "cash", label: "Cash", icon: Banknote },
  { id: "mpesa", label: "M-Pesa", icon: Smartphone },
  { id: "deni", label: "Debt", icon: UserRound },
  // Ungated on purpose: the bartender must be able to record the owner
  // taking stock (for themselves or a guest) — otherwise a stock count
  // reads it as theft.
  { id: "owner", label: "Owner", icon: CircleDollarSign },
];

export function CounterView({
  data,
  role,
  round,
  setRound,
  roundId,
  setRoundId,
  payment,
  setPayment,
  customer,
  setCustomer,
  debtPhone,
  setDebtPhone,
  onCharge,
  busy,
  shiftOpen,
  onRefresh,
  onOpenFood,
}: {
  data: Dashboard;
  onOpenFood?: () => void;
  role: "owner" | "staff";
  round: RoundLine[];
  setRound: Dispatch<SetStateAction<RoundLine[]>>;
  roundId: string;
  setRoundId: (id: string) => void;
  payment: PaymentType;
  setPayment: (value: PaymentType) => void;
  customer: string;
  setCustomer: (value: string) => void;
  debtPhone: string;
  setDebtPhone: (value: string) => void;
  onCharge: () => void;
  busy: boolean;
  shiftOpen: boolean;
  onRefresh: () => Promise<void>;
}) {
  const ownerCashTakeFn = useServerFn(recordOwnerCashTake);
  const currentShift = data.shifts.find(
    (shift) => shift.user_id === data.user.id && shift.close_at === null,
  );
  const [filter, setFilter] = useState("");
  const [tab, setTab] = useState<CatalogTab>("popular");
  // Multi-portion products open a big-button picker instead of adding blind.
  const [pickerDrink, setPickerDrink] = useState<Drink | null>(null);
  const [weightSale, setWeightSale] = useState<{
    drink: Drink;
    option: { value: string; label: string; price: number; customWeight?: boolean };
  } | null>(null);
  const [weightValue, setWeightValue] = useState("");
  const [weightError, setWeightError] = useState("");
  // Phone / narrow-tablet: the round lives in a bottom sheet behind a
  // sticky items+total bar. On wide desktops the panel is always inline.
  const [sheetOpen, setSheetOpen] = useState(false);
  // Per-line quantity drafts so the field can be emptied while typing.
  const [qtyDraft, setQtyDraft] = useState<Record<string, string>>({});
  // Owner cash take: money out of the drawer, recorded at the counter.
  const [cashTakeOpen, setCashTakeOpen] = useState(false);
  const [cashTakeAmount, setCashTakeAmount] = useState("");
  const [cashTakeNote, setCashTakeNote] = useState("");
  const [cashTakeBusy, setCashTakeBusy] = useState(false);
  const [cashTakeMsg, setCashTakeMsg] = useState<{
    text: string;
    kind: "success" | "error";
  } | null>(null);

  const query = filter.trim().toLowerCase();
  const counterDrinks = useMemo(
    () => data.drinks.filter((drink) => drink.product_type !== "food_batch"),
    [data.drinks],
  );
  const matches = counterDrinks.filter((drink) => drink.name.toLowerCase().includes(query));

  // Popular = today's best-sellers first, then the rest of the catalog —
  // the same order the old chip row surfaced, now as tiles.
  const favorites = useMemo(() => {
    const start = new Date();
    start.setHours(0, 0, 0, 0);
    const sold = new Map<string, number>();
    for (const sale of data.recentSales) {
      if (sale.t >= start.getTime() && sale.price > 0 && !sale.drink.startsWith("_")) {
        sold.set(sale.drink, (sold.get(sale.drink) ?? 0) + sale.qty);
      }
    }
    const bestSelling = [...sold.entries()]
      .sort((first, second) => second[1] - first[1])
      .map(([id]) => id);
    const ids = [...bestSelling, ...counterDrinks.map((drink) => drink.id)];
    // 12 keeps a full default grid at 1366×768 without scrolling.
    return [...new Set(ids)].slice(0, 12).flatMap((id) => {
      const drink = counterDrinks.find((item) => item.id === id);
      return drink ? [drink] : [];
    });
  }, [counterDrinks, data.recentSales]);

  const visibleProducts = (() => {
    if (query) return matches;
    if (tab === "popular") return favorites;
    if (tab === "all") return counterDrinks;
    if (tab === "kegs") return counterDrinks.filter((drink) => drink.keg === 1);
    if (tab === "goods") return counterDrinks.filter((drink) => productCategory(drink) === "pack");
    if (tab === "food") return counterDrinks.filter((drink) => productCategory(drink) === "food");
    return counterDrinks.filter((drink) => drink.keg !== 1 && drink.goods !== 1);
  })();

  const debtCustomers = data.debts.filter((debt) => debt.amount > 0);
  const total = round.reduce((sum, line) => sum + roundLineTotal(line), 0);
  const roundItems = round.reduce((sum, line) => sum + line.quantity, 0);

  function stockLabel(drink: Drink): string {
    return formatStockLabel(drink);
  }

  function stockTolerance(drink: Drink): number {
    return productCategory(drink) === "food" ? 0.000001 : 0.5;
  }

  function roundPour(drink: Drink, lines: RoundLine[]): number {
    return lines.reduce(
      (sum, line) => (line.drinkId === drink.id ? sum + roundLinePour(drink, line) : sum),
      0,
    );
  }

  function canSetLine(
    line: RoundLine,
    size: string,
    quantity: number,
    weightKg: number | undefined = line.weightKg,
  ): boolean {
    const drink = data.drinks.find((item) => item.id === line.drinkId);
    if (!drink) return true;
    const candidate: RoundLine = {
      ...line,
      size,
      quantity,
      weightKg: size === line.size ? weightKg : undefined,
    };
    if (roundLinePour(drink, candidate) <= 0) return false;
    const next = round.map((item) => (item.operationId === line.operationId ? candidate : item));
    return roundPour(drink, next) <= drink.stock_ml + stockTolerance(drink);
  }

  function updateLineQuantity(line: RoundLine, quantity: number) {
    const drink = data.drinks.find((item) => item.id === line.drinkId);
    if (drink && isWeightAtSale(drink, line.size)) return;
    if (quantity < 1) {
      const next = round.filter((item) => item.operationId !== line.operationId);
      setRound(next);
      if (next.length === 0) setRoundId("");
      return;
    }
    if (quantity > 100 || !canSetLine(line, line.size, quantity)) return;
    setRound(
      round.map((item) => (item.operationId === line.operationId ? { ...item, quantity } : item)),
    );
  }

  function tileState(drink: Drink): "out" | "low" | null {
    // portionPour mirrors pour_units_of: it is expressed on the stock_ml
    // scale (ml for bottles/kegs, units for goods) — compare like for like.
    if (drink.stock_ml <= 0) return "out";
    const options = portionOptions(drink);
    const standard = options[0];
    if (!standard) return null;
    if (standard.customWeight) return null;
    const anyPortionFits = options.some((option) => {
      if (option.customWeight) return drink.stock_ml > 0;
      const pour = portionPour(drink, option.value, 1);
      return pour > 0 && drink.stock_ml + stockTolerance(drink) >= pour;
    });
    if (!anyPortionFits) return "out";
    const pour = portionPour(drink, standard.value, 1);
    // Low = one sale still fits, two don't.
    if (pour > 0 && drink.stock_ml + stockTolerance(drink) < pour * 2) return "low";
    return null;
  }

  function addLine(
    drink: Drink,
    option: { value: string; label: string; price: number; customWeight?: boolean },
    amount: number,
    weightKg?: number,
  ) {
    setRoundId(roundId || crypto.randomUUID());
    setRound((current) => {
      const existing =
        weightKg === undefined
          ? current.find((line) => line.drinkId === drink.id && line.size === option.value)
          : undefined;
      if (existing) {
        return current.map((line) =>
          line.operationId === existing.operationId
            ? { ...line, quantity: Math.min(100, line.quantity + amount) }
            : line,
        );
      }
      return [
        ...current,
        {
          operationId: crypto.randomUUID(),
          drinkId: drink.id,
          size: option.value,
          quantity: amount,
          unitPrice: option.price,
          label: `${drink.name} · ${option.label}`,
          ...(weightKg === undefined ? {} : { weightKg }),
        },
      ];
    });
  }

  function openWeightSale(
    drink: Drink,
    option: { value: string; label: string; price: number; customWeight?: boolean },
  ) {
    setWeightSale({ drink, option });
    setWeightValue("");
    setWeightError("");
    setPickerDrink(null);
  }

  function addWeighedLine() {
    if (!weightSale) return;
    const weight = Number(weightValue);
    if (
      weightValue.trim() === "" ||
      !Number.isFinite(weight) ||
      weight <= 0 ||
      weight > 100000 ||
      weight !== Math.round(weight * 1000) / 1000
    ) {
      setWeightError("Enter a weight greater than zero with up to 0.001 kg precision.");
      return;
    }
    const { drink, option } = weightSale;
    const pour = Math.round(weight * 1000) / 1000;
    if (roundLineTotal({ unitPrice: option.price, quantity: 1, weightKg: pour }) <= 0) {
      setWeightError("The weighed sale total must be at least KES 1.");
      return;
    }
    if (roundPour(drink, round) + pour > drink.stock_ml + stockTolerance(drink)) {
      setWeightError(`Not enough ${drink.unit || "kg"} stock for this sale.`);
      return;
    }
    addLine(drink, option, 1, pour);
    setWeightSale(null);
    setWeightValue("");
    setWeightError("");
  }

  // Backstop guard mirroring record_sale's "Not enough stock" — the tile
  // and picker already disable what the shelf can't cover.
  function safeAdd(
    drink: Drink,
    option: { value: string; label: string; price: number; customWeight?: boolean },
    amount: number,
  ) {
    if (option.customWeight) {
      openWeightSale(drink, option);
      return;
    }
    const pour = portionPour(drink, option.value, amount);
    if (pour <= 0 || drink.stock_ml + stockTolerance(drink) < roundPour(drink, round) + pour) {
      return;
    }
    addLine(drink, option, amount);
  }

  function tapTile(drink: Drink) {
    const options = portionOptions(drink);
    const standard = options[0];
    if (!standard) return;
    if (standard.customWeight) {
      openWeightSale(drink, standard);
      return;
    }
    if (options.length === 1) {
      safeAdd(drink, standard, 1);
      return;
    }
    setPickerDrink(drink);
  }

  function changeLinePortion(line: RoundLine, value: string) {
    const drink = data.drinks.find((item) => item.id === line.drinkId);
    const option = drink ? portionOptions(drink).find((item) => item.value === value) : null;
    if (!drink || !option || !canSetLine(line, option.value, line.quantity)) return;
    setRound((current) =>
      current.map((item) =>
        item.operationId === line.operationId
          ? {
              ...item,
              size: option.value,
              unitPrice: option.price,
              label: `${drink.name} · ${option.label}`,
              weightKg: undefined,
            }
          : item,
      ),
    );
  }

  function setLineQuantity(line: RoundLine, raw: string) {
    setQtyDraft((current) => ({ ...current, [line.operationId]: raw }));
    const parsed = Number(raw);
    if (
      raw !== "" &&
      Number.isFinite(parsed) &&
      parsed >= 1 &&
      parsed <= 100 &&
      canSetLine(line, line.size, Math.floor(parsed))
    ) {
      setRound((current) =>
        current.map((item) =>
          item.operationId === line.operationId ? { ...item, quantity: Math.floor(parsed) } : item,
        ),
      );
    }
  }

  function commitLineQuantity(line: RoundLine) {
    const draft = qtyDraft[line.operationId];
    setQtyDraft((current) => {
      if (!(line.operationId in current)) return current;
      const next = { ...current };
      delete next[line.operationId];
      return next;
    });
    if (draft === undefined) return;
    const parsed = Number(draft);
    const final =
      Number.isFinite(parsed) && draft.trim() !== "" ? Math.floor(parsed) : line.quantity;
    const clamped = Math.min(100, Math.max(1, final));
    if (clamped !== line.quantity && canSetLine(line, line.size, clamped)) {
      setRound((current) =>
        current.map((item) =>
          item.operationId === line.operationId ? { ...item, quantity: clamped } : item,
        ),
      );
    }
  }

  async function submitOwnerCashTake(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const amount = Math.round(Number(cashTakeAmount) || 0);
    if (amount <= 0) {
      setCashTakeMsg({ text: "Enter an amount greater than zero.", kind: "error" });
      return;
    }
    setCashTakeBusy(true);
    setCashTakeMsg(null);
    try {
      const result = await runOffline(
        data,
        "owner_cash_take",
        {
          amount,
          note: cashTakeNote.trim(),
          operationId: crypto.randomUUID(),
          occurredAt: Date.now(),
          shiftId: currentShift?.id,
        },
        ownerCashTakeFn,
      );
      setCashTakeAmount("");
      setCashTakeNote("");
      setCashTakeMsg({
        text: offlineResultMessage(
          result,
          `Recorded ${formatKes(amount)} — the expected drawer total now accounts for it.`,
        ),
        kind: result.status === "conflict" ? "error" : "success",
      });
      if (result.status === "synced") await onRefresh();
    } catch (error) {
      setCashTakeMsg({
        text: error instanceof Error ? error.message : "Could not record the cash take.",
        kind: "error",
      });
    } finally {
      setCashTakeBusy(false);
    }
  }

  const roundPanel = (
    <>
      <div className="round-head">
        <div>
          <h2>Round</h2>
          <p>
            {roundItems} item{roundItems === 1 ? "" : "s"}
          </p>
        </div>
        <div className="round-head-actions">
          {role === "owner" && (
            <Button
              type="button"
              variant="ghost"
              size="sm"
              onClick={() => {
                setCashTakeOpen(true);
                setCashTakeMsg(null);
              }}
            >
              <CircleDollarSign size={14} />
              Drawer
            </Button>
          )}
          <Button
            type="button"
            variant="ghost"
            size="icon"
            className="round-close"
            aria-label="Close round"
            onClick={() => setSheetOpen(false)}
          >
            <X size={16} />
          </Button>
        </div>
      </div>

      <div className="round-lines">
        {round.length === 0 ? (
          <EmptyNote>Tap a product to add it to the round.</EmptyNote>
        ) : (
          round.map((line) => {
            const drink = data.drinks.find((item) => item.id === line.drinkId);
            const lineOptions = drink ? portionOptions(drink) : [];
            return (
              <div className="round-item" key={line.operationId}>
                <strong className="round-item-title">{line.label}</strong>
                <strong className="round-line-total">{formatKes(roundLineTotal(line))}</strong>
                <Select value={line.size} onValueChange={(value) => changeLinePortion(line, value)}>
                  <SelectTrigger
                    className="round-portion-trigger"
                    aria-label={`Portion for ${line.label}`}
                  >
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    {lineOptions.map((option) => (
                      <SelectItem
                        key={option.value}
                        value={option.value}
                        disabled={option.customWeight === true && line.size !== option.value}
                      >
                        {option.label} · {formatKes(option.price)}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
                <div className="round-line-tools">
                  {drink && isWeightAtSale(drink, line.size) ? (
                    <span className="metric-note" aria-label={`Weight ${line.weightKg ?? 0} kg`}>
                      {line.weightKg ?? 0} kg
                    </span>
                  ) : (
                    <div className="quantity-stepper" aria-label={`Quantity ${line.quantity}`}>
                      <Button
                        variant="ghost"
                        size="icon"
                        aria-label={`Decrease ${line.label}`}
                        onClick={() => updateLineQuantity(line, line.quantity - 1)}
                      >
                        <Minus size={14} />
                      </Button>
                      <input
                        className="qty-input"
                        type="number"
                        min={1}
                        max={100}
                        inputMode="numeric"
                        aria-label={`Quantity for ${line.label}`}
                        value={qtyDraft[line.operationId] ?? String(line.quantity)}
                        onChange={(event) => setLineQuantity(line, event.target.value)}
                        onBlur={() => commitLineQuantity(line)}
                      />
                      <Button
                        variant="ghost"
                        size="icon"
                        aria-label={`Increase ${line.label}`}
                        onClick={() => updateLineQuantity(line, line.quantity + 1)}
                      >
                        <Plus size={14} />
                      </Button>
                    </div>
                  )}
                  <Button
                    variant="ghost"
                    size="icon"
                    aria-label={`Remove ${line.label}`}
                    onClick={() => {
                      const next = round.filter((item) => item.operationId !== line.operationId);
                      setRound(next);
                      if (next.length === 0) setRoundId("");
                    }}
                  >
                    <X size={14} />
                  </Button>
                </div>
              </div>
            );
          })
        )}
      </div>

      {round.length > 0 && (
        <div className="round-pay">
          <div className="pay-grid" role="radiogroup" aria-label="Payment method">
            {paymentButtons.map((option) => {
              const Icon = option.icon;
              const active = payment === option.id;
              return (
                <button
                  key={option.id}
                  type="button"
                  role="radio"
                  aria-checked={active}
                  className={`pay-button${active ? " active" : ""}`}
                  onClick={() => setPayment(option.id)}
                >
                  <Icon size={17} />
                  <span>{option.label}</span>
                </button>
              );
            })}
          </div>
          {payment === "deni" && (
            <Field label="Customer">
              <Input
                list="kaunta-debt-customers"
                value={customer}
                onChange={(event) => setCustomer(event.target.value)}
                placeholder="Customer name"
              />
              <datalist id="kaunta-debt-customers">
                {debtCustomers.map((debt) => (
                  <option key={debt.name} value={debt.name} />
                ))}
              </datalist>
            </Field>
          )}
          {payment === "deni" && (
            <Field label="Phone · optional">
              <Input
                type="tel"
                value={debtPhone}
                onChange={(event) => setDebtPhone(event.target.value)}
                placeholder="07… — so the owner can call"
                maxLength={20}
                aria-label="Debtor phone number (optional)"
              />
            </Field>
          )}
        </div>
      )}

      <div className="round-footer">
        <div className="round-footer-sum">
          <span className="metric-label">
            {roundItems} item{roundItems === 1 ? "" : "s"}
          </span>
          <strong className="round-footer-total">{formatKes(total)}</strong>
        </div>
        <Button
          className="charge-button"
          onClick={onCharge}
          disabled={busy || !shiftOpen || round.length === 0}
          aria-busy={busy}
        >
          {busy ? (
            <>
              <LoaderCircle className="animate-spin" aria-hidden="true" />
              Recording…
            </>
          ) : shiftOpen ? (
            "Charge"
          ) : (
            "Start a shift first"
          )}
        </Button>
      </div>
    </>
  );

  return (
    <>
      <div className="counter-shell">
        <section className="counter-catalog" aria-label="Product catalog">
          <div className="counter-toolbar">
            {/* Search + owner action share one row (same shape as Stock);
                the category pills get a full row of their own below. */}
            <div className="counter-search-row">
              <div className="counter-search">
                <Input
                  value={filter}
                  onChange={(event) => setFilter(event.target.value)}
                  placeholder="Search products"
                  aria-label="Search products"
                />
                {filter !== "" && (
                  <Button
                    type="button"
                    variant="outline"
                    size="icon"
                    aria-label="Clear search"
                    onClick={() => setFilter("")}
                  >
                    <X size={14} />
                  </Button>
                )}
              </div>
              {/* Phone/tablet: the round sheet is unreachable while the
                  round is empty, so owners get the Drawer right here.
                  Hidden ≥1100px where the round head already carries it. */}
              {role === "owner" && (
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  className="counter-drawer-button"
                  onClick={() => {
                    setCashTakeOpen(true);
                    setCashTakeMsg(null);
                  }}
                >
                  <CircleDollarSign size={14} />
                  Drawer
                </Button>
              )}
              <MoneySheet data={data} role={role} onRefresh={onRefresh} />
            </div>
            <div className="counter-tabs" role="tablist" aria-label="Product categories">
              {catalogTabs.map((item) => (
                <button
                  key={item.id}
                  type="button"
                  role="tab"
                  aria-selected={tab === item.id && query === ""}
                  className={`counter-tab${tab === item.id && query === "" ? " active" : ""}`}
                  onClick={() => {
                    if (item.id === "food" && onOpenFood) {
                      onOpenFood();
                      return;
                    }
                    setTab(item.id);
                    setFilter("");
                  }}
                >
                  {item.label}
                </button>
              ))}
            </div>
          </div>

          {counterDrinks.length === 0 ? (
            <EmptyNote>Add drink products in Stock, or use Food for batch-based food.</EmptyNote>
          ) : visibleProducts.length === 0 ? (
            <p className="field-help">No product named “{filter.trim()}” — add it in Stock.</p>
          ) : (
            <div className="product-grid">
              {visibleProducts.map((drink) => {
                const state = tileState(drink);
                const standard = portionOptions(drink)[0];
                return (
                  <button
                    key={drink.id}
                    type="button"
                    className={`product-tile${state ? ` ${state}` : ""}`}
                    disabled={state === "out" || !standard}
                    aria-label={
                      state === "out"
                        ? `${drink.name}, out of stock`
                        : `Add ${drink.name}, ${standard ? formatKes(standard.price) : ""}`
                    }
                    onClick={() => tapTile(drink)}
                  >
                    <span className="tile-name">{drink.name}</span>
                    <strong className="tile-price">
                      {standard ? formatKes(standard.price) : "—"}
                    </strong>
                    <span className="tile-stock">
                      {state === "out"
                        ? "Out of stock"
                        : state === "low"
                          ? `Low · ${stockLabel(drink)} left`
                          : `${stockLabel(drink)} left`}
                    </span>
                  </button>
                );
              })}
            </div>
          )}
        </section>

        <aside className={`round-panel${sheetOpen ? " open" : ""}`} aria-label="Current round">
          {roundPanel}
        </aside>
      </div>

      {round.length > 0 && (
        <div className="round-bar" role="region" aria-label="Current round">
          <button type="button" className="round-bar-summary" onClick={() => setSheetOpen(true)}>
            <span className="metric-label">
              {roundItems} item{roundItems === 1 ? "" : "s"}
            </span>
            <strong>{formatKes(total)}</strong>
          </button>
          <Button variant="outline" size="sm" onClick={() => setSheetOpen(true)}>
            View round
          </Button>
        </div>
      )}
      {sheetOpen && (
        <div className="round-backdrop" onClick={() => setSheetOpen(false)} aria-hidden />
      )}

      <Dialog open={pickerDrink !== null} onOpenChange={(open) => !open && setPickerDrink(null)}>
        <DialogContent className="max-w-md">
          <DialogHeader>
            <DialogTitle>{pickerDrink?.name ?? "Choose a portion"}</DialogTitle>
          </DialogHeader>
          <div className="portion-picker">
            {pickerDrink &&
              portionOptions(pickerDrink).map((option) => {
                const custom = option.customWeight === true;
                const pour = custom ? 0 : portionPour(pickerDrink, option.value, 1);
                const short = custom
                  ? pickerDrink.stock_ml <= 0
                  : pour <= 0 ||
                    pickerDrink.stock_ml + stockTolerance(pickerDrink) <
                      roundPour(pickerDrink, round) + pour;
                return (
                  <button
                    key={option.value}
                    type="button"
                    className="portion-option"
                    disabled={short}
                    onClick={() => {
                      if (custom) {
                        openWeightSale(pickerDrink, option);
                      } else {
                        safeAdd(pickerDrink, option, 1);
                        setPickerDrink(null);
                      }
                    }}
                  >
                    <span>{option.label}</span>
                    <strong>{formatKes(option.price)}</strong>
                    {short && <em>Not enough stock</em>}
                  </button>
                );
              })}
          </div>
        </DialogContent>
      </Dialog>

      <Dialog
        open={weightSale !== null}
        onOpenChange={(open) => {
          if (!open) {
            setWeightSale(null);
            setWeightError("");
          }
        }}
      >
        <DialogContent className="max-w-sm">
          <DialogHeader>
            <DialogTitle>Weigh {weightSale?.drink.name ?? "food"}</DialogTitle>
          </DialogHeader>
          <form
            className="form-fields"
            onSubmit={(event) => {
              event.preventDefault();
              addWeighedLine();
            }}
          >
            <Field label="Actual weight · kg">
              <Input
                type="number"
                min="0.001"
                max="100000"
                step="0.001"
                required
                autoFocus
                aria-label="Actual food weight kg"
                value={weightValue}
                onChange={(event) => {
                  setWeightValue(event.target.value);
                  setWeightError("");
                }}
              />
            </Field>
            <p className="metric-note">
              {weightSale && Number(weightValue) > 0
                ? `${formatKes(weightSale.option.price)}/kg · ${formatKes(
                    roundLineTotal({
                      unitPrice: weightSale.option.price,
                      quantity: 1,
                      weightKg: Number(weightValue),
                    }),
                  )}`
                : `${weightSale?.option.price ?? 0} KES per kg`}
            </p>
            {weightError && (
              <p className="inline-message error" role="alert">
                {weightError}
              </p>
            )}
            <div className="button-row">
              <Button type="submit">Add to round</Button>
              <Button type="button" variant="ghost" onClick={() => setWeightSale(null)}>
                Cancel
              </Button>
            </div>
          </form>
        </DialogContent>
      </Dialog>

      <Dialog open={cashTakeOpen} onOpenChange={setCashTakeOpen}>
        <DialogContent className="max-w-sm">
          <DialogHeader>
            <DialogTitle>Drawer — owner cash take</DialogTitle>
          </DialogHeader>
          <form className="form-fields" onSubmit={submitOwnerCashTake}>
            <Field label="Cash from the drawer · KES">
              <Input
                type="number"
                min="1"
                inputMode="numeric"
                required
                autoFocus
                value={cashTakeAmount}
                onFocus={(event) => event.currentTarget.select()}
                onChange={(event) => setCashTakeAmount(event.target.value)}
              />
            </Field>
            <Field label="Note (optional)">
              <Input
                maxLength={120}
                placeholder="Why the cash left the drawer"
                value={cashTakeNote}
                onChange={(event) => setCashTakeNote(event.target.value)}
              />
            </Field>
            <div className="button-row">
              <Button type="submit" variant="outline" disabled={cashTakeBusy}>
                Record take
              </Button>
              <Button type="button" variant="ghost" onClick={() => setCashTakeOpen(false)}>
                Cancel
              </Button>
            </div>
            {cashTakeMsg && (
              <p
                className={`inline-message${cashTakeMsg.kind === "success" ? " success" : ""}`}
                role="status"
              >
                {cashTakeMsg.text}
              </p>
            )}
          </form>
        </DialogContent>
      </Dialog>
    </>
  );
}
