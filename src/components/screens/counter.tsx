import { useMemo, useState, type Dispatch, type FormEvent, type SetStateAction } from "react";
import { useServerFn } from "@tanstack/react-start";
import { Beer, CircleDollarSign, Minus, Plus, X } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { recordOwnerCashTake } from "@/lib/kaunta.functions";
import { formatKes, portionOptions, portionPour, stockUnits } from "@/lib/kaunta.rules";
import {
  type Dashboard,
  type Drink,
  type PaymentType,
  type RoundLine,
  Field,
  EmptyNote,
} from "./shared";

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
  onCharge,
  busy,
  onRefresh,
}: {
  data: Dashboard;
  role: "owner" | "staff";
  round: RoundLine[];
  setRound: Dispatch<SetStateAction<RoundLine[]>>;
  roundId: string;
  setRoundId: (id: string) => void;
  payment: PaymentType;
  setPayment: (value: PaymentType) => void;
  customer: string;
  setCustomer: (value: string) => void;
  onCharge: () => void;
  busy: boolean;
  onRefresh: () => Promise<void>;
}) {
  const ownerCashTakeFn = useServerFn(recordOwnerCashTake);
  const [drinkId, setDrinkId] = useState(data.drinks[0]?.id ?? "");
  const [portion, setPortion] = useState("full");
  // 0 means "the field is empty while typing" — the input clamps to 1–100
  // on change and restores 1 on blur, so the default is never stuck.
  const [quantity, setQuantity] = useState(1);
  const [filter, setFilter] = useState("");
  // Owner cash take: money out of the drawer, recorded at the counter.
  const [cashTakeOpen, setCashTakeOpen] = useState(false);
  const [cashTakeAmount, setCashTakeAmount] = useState("");
  const [cashTakeNote, setCashTakeNote] = useState("");
  const [cashTakeBusy, setCashTakeBusy] = useState(false);
  const [cashTakeMsg, setCashTakeMsg] = useState<{
    text: string;
    kind: "success" | "error";
  } | null>(null);
  const chosen = data.drinks.find((drink) => drink.id === drinkId) ?? data.drinks[0];
  const options = chosen ? portionOptions(chosen) : [];
  const selectedPortion = options.find((option) => option.value === portion) ?? options[0];
  const query = filter.trim().toLowerCase();
  const matches = data.drinks.filter((drink) => drink.name.toLowerCase().includes(query));
  // Chips cap at 8 so a large menu never clutters the page: while searching
  // they show matches; otherwise the most recently sold products come first,
  // so the default row surfaces what actually moves.
  const chipSource = (() => {
    if (query) return matches;
    const byId = new Map(data.drinks.map((drink) => [drink.id, drink]));
    const seen = new Set<string>();
    const ordered: Drink[] = [];
    for (const sale of data.recentSales) {
      if (sale.price <= 0 || sale.drink.startsWith("_")) continue;
      const drink = byId.get(sale.drink);
      if (!drink || seen.has(drink.id)) continue;
      seen.add(drink.id);
      ordered.push(drink);
    }
    for (const drink of data.drinks) {
      if (!seen.has(drink.id)) {
        seen.add(drink.id);
        ordered.push(drink);
      }
    }
    return ordered;
  })();
  const chipShown = chipSource.slice(0, 8);
  const chipHint = query
    ? matches.length > 8
      ? `Showing 8 of ${matches.length} matches — keep typing to narrow`
      : ""
    : data.drinks.length > chipShown.length
      ? `Showing ${chipShown.length} of ${data.drinks.length} products — search to narrow`
      : "";
  // Server pour_units_of mirror: refuse to add what the shelf can't cover
  // (record_sale raises "Not enough stock" — better to stop at the counter).
  const pourNeeded =
    chosen && selectedPortion
      ? portionPour(chosen, selectedPortion.value, Math.max(1, quantity))
      : 0;
  const insufficient = pourNeeded > 0 && !!chosen && chosen.stock_ml + 0.5 < pourNeeded;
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
    const ids = [...bestSelling, ...data.drinks.map((drink) => drink.id)];
    return [...new Set(ids)].slice(0, 5).flatMap((id) => {
      const drink = data.drinks.find((item) => item.id === id);
      return drink ? [drink] : [];
    });
  }, [data.drinks, data.recentSales]);

  function addLine(
    drink: Drink,
    option: { value: string; label: string; price: number },
    amount: number,
  ) {
    setRoundId(roundId || crypto.randomUUID());
    setRound((current) => {
      const existing = current.find(
        (line) => line.drinkId === drink.id && line.size === option.value,
      );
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
        },
      ];
    });
  }

  function addToRound() {
    if (!chosen || !selectedPortion || insufficient) return;
    addLine(chosen, selectedPortion, Math.max(1, quantity));
    setQuantity(1);
  }

  function changeLinePortion(line: RoundLine, value: string) {
    const drink = data.drinks.find((item) => item.id === line.drinkId);
    const option = drink ? portionOptions(drink).find((item) => item.value === value) : null;
    if (!drink || !option) return;
    setRound((current) =>
      current.map((item) =>
        item.operationId === line.operationId
          ? {
              ...item,
              size: option.value,
              unitPrice: option.price,
              label: `${drink.name} · ${option.label}`,
            }
          : item,
      ),
    );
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
      await ownerCashTakeFn({
        data: { amount, note: cashTakeNote.trim(), operationId: crypto.randomUUID() },
      });
      setCashTakeAmount("");
      setCashTakeNote("");
      setCashTakeMsg({
        text: `Recorded ${formatKes(amount)} — the expected drawer total now accounts for it.`,
        kind: "success",
      });
      await onRefresh();
    } catch (error) {
      setCashTakeMsg({
        text: error instanceof Error ? error.message : "Could not record the cash take.",
        kind: "error",
      });
    } finally {
      setCashTakeBusy(false);
    }
  }

  const total = round.reduce((sum, line) => sum + line.unitPrice * line.quantity, 0);
  return (
    <div className="content-columns">
      <section>
        <div className="section-block section-first">
          <div className="section-head">
            <div>
              <h2>Counter</h2>
              <p>Popular today</p>
            </div>
            <Beer size={18} />
          </div>
          {data.drinks.length === 0 ? (
            <EmptyNote>Add products in Stock before recording sales.</EmptyNote>
          ) : (
            <>
              {favorites.length > 0 && (
                <div className="counter-favorites" aria-label="Popular products">
                  {favorites.map((drink) => {
                    const drinkOptions = portionOptions(drink);
                    const standard =
                      drinkOptions.find((option) => option.value === "full") ?? drinkOptions[0];
                    const out = stockUnits(drink) <= 0;
                    return standard ? (
                      <Button
                        key={drink.id}
                        className="favorite-sale-button flex-col items-start justify-center h-auto min-h-16 gap-1"
                        variant="outline"
                        disabled={out}
                        title={out ? "Out of stock" : undefined}
                        onClick={() => addLine(drink, standard, 1)}
                      >
                        <span>{drink.name}</span>
                        <strong>{out ? "Out" : formatKes(standard.price)}</strong>
                      </Button>
                    ) : null;
                  })}
                </div>
              )}
              <Field label="Find product">
                <div className="flex items-center gap-2">
                  <Input
                    className="flex-1"
                    value={filter}
                    onChange={(event) => setFilter(event.target.value)}
                    placeholder="Search the menu"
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
              </Field>
              <div className="button-row my-3">
                {chipShown.map((drink) => {
                  const out = stockUnits(drink) <= 0;
                  return (
                    <Button
                      key={drink.id}
                      size="sm"
                      variant={chosen?.id === drink.id ? "secondary" : "outline"}
                      disabled={out}
                      title={out ? "Out of stock" : undefined}
                      onClick={() => {
                        setDrinkId(drink.id);
                        setPortion(portionOptions(drink)[0]?.value ?? "full");
                      }}
                    >
                      {drink.name}
                      {out ? " · out" : ""}
                    </Button>
                  );
                })}
              </div>
              {query !== "" && matches.length === 0 && (
                <p className="field-help">No product named “{filter.trim()}” — add it in Stock.</p>
              )}
              {chipHint !== "" && <p className="field-help">{chipHint}</p>}
              {chosen && (
                <div className="form-grid">
                  <Field label="Portion">
                    <Select value={selectedPortion?.value ?? ""} onValueChange={setPortion}>
                      <SelectTrigger>
                        <SelectValue placeholder="Choose portion" />
                      </SelectTrigger>
                      <SelectContent>
                        {options.map((option) => (
                          <SelectItem key={option.value} value={option.value}>
                            {option.label} · {formatKes(option.price)}
                          </SelectItem>
                        ))}
                      </SelectContent>
                    </Select>
                  </Field>
                  <Field label="Quantity">
                    <Input
                      type="number"
                      min={1}
                      max={100}
                      value={quantity === 0 ? "" : quantity}
                      onChange={(event) => {
                        const raw = event.target.value;
                        // Clamping to 1 on every keystroke re-inserted the
                        // default the instant the field was cleared — allow
                        // empty here and clamp on blur / add instead.
                        if (raw === "") {
                          setQuantity(0);
                          return;
                        }
                        setQuantity(Math.min(100, Math.max(1, Number(raw) || 1)));
                      }}
                      onBlur={() => {
                        if (quantity === 0) setQuantity(1);
                      }}
                    />
                  </Field>
                  <div className="wide button-row">
                    <Button
                      type="button"
                      onClick={addToRound}
                      disabled={!selectedPortion || insufficient}
                    >
                      <Plus size={15} />
                      Add to round
                    </Button>
                    <span className="field-help">
                      {insufficient ? (
                        <span style={{ color: "var(--destructive)" }}>
                          Not enough stock — only{" "}
                          {stockUnits(chosen).toLocaleString("en-KE", { maximumFractionDigits: 1 })}{" "}
                          {chosen.keg ? "ml" : chosen.unit || "units"} on hand
                        </span>
                      ) : (
                        <>
                          Stock on hand:{" "}
                          {stockUnits(chosen).toLocaleString("en-KE", { maximumFractionDigits: 1 })}{" "}
                          {chosen.keg ? "ml" : chosen.unit || "units"}
                        </>
                      )}
                    </span>
                  </div>
                </div>
              )}
            </>
          )}
        </div>
      </section>
      <section>
        <div className="section-block section-first">
          <div className="section-head">
            <div>
              <h2>Current round</h2>
              <p>
                {round.length} line{round.length === 1 ? "" : "s"}
              </p>
            </div>
            <strong>{formatKes(total)}</strong>
          </div>
          {role === "owner" && (
            <div className="mb-3">
              {!cashTakeOpen ? (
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
                  Owner cash take
                </Button>
              ) : (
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
                    <Button
                      type="button"
                      variant="ghost"
                      onClick={() => {
                        setCashTakeOpen(false);
                        setCashTakeMsg(null);
                      }}
                    >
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
              )}
            </div>
          )}
          {round.length === 0 ? (
            <EmptyNote>Add a drink or item to the round.</EmptyNote>
          ) : (
            <div className="round-list">
              {round.map((line) => {
                const drink = data.drinks.find((item) => item.id === line.drinkId);
                const lineOptions = drink ? portionOptions(drink) : [];
                return (
                  <div className="round-item" key={line.operationId}>
                    <div className="round-item-title">
                      <strong>{line.label}</strong>
                    </div>
                    <Select
                      value={line.size}
                      onValueChange={(value) => changeLinePortion(line, value)}
                    >
                      <SelectTrigger
                        className="round-portion-trigger"
                        aria-label={`Portion for ${line.label}`}
                      >
                        <SelectValue />
                      </SelectTrigger>
                      <SelectContent>
                        {lineOptions.map((option) => (
                          <SelectItem key={option.value} value={option.value}>
                            {option.label} · {formatKes(option.price)}
                          </SelectItem>
                        ))}
                      </SelectContent>
                    </Select>
                    <div className="quantity-stepper" aria-label={`Quantity ${line.quantity}`}>
                      <Button
                        variant="ghost"
                        size="icon"
                        aria-label={`Decrease ${line.label}`}
                        onClick={() => {
                          const next =
                            line.quantity > 1
                              ? round.map((item) =>
                                  item.operationId === line.operationId
                                    ? { ...item, quantity: item.quantity - 1 }
                                    : item,
                                )
                              : round.filter((item) => item.operationId !== line.operationId);
                          setRound(next);
                          if (next.length === 0) setRoundId("");
                        }}
                      >
                        <Minus size={14} />
                      </Button>
                      <span>{line.quantity}</span>
                      <Button
                        variant="ghost"
                        size="icon"
                        aria-label={`Increase ${line.label}`}
                        onClick={() =>
                          setRound(
                            round.map((item) =>
                              item.operationId === line.operationId
                                ? { ...item, quantity: Math.min(100, item.quantity + 1) }
                                : item,
                            ),
                          )
                        }
                      >
                        <Plus size={14} />
                      </Button>
                    </div>
                    <strong className="round-line-total">
                      {formatKes(line.unitPrice * line.quantity)}
                    </strong>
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
                );
              })}
            </div>
          )}
          {round.length > 0 && (
            <div className="form-fields">
              <Field label="Payment">
                <Select value={payment} onValueChange={(value) => setPayment(value as PaymentType)}>
                  <SelectTrigger>
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value="cash">Cash</SelectItem>
                    <SelectItem value="mpesa">M-Pesa</SelectItem>
                    <SelectItem value="deni">Customer debt</SelectItem>
                    {/* Ungated on purpose: the bartender must be able to
                        record the owner taking stock (for themselves or a
                        guest) — otherwise a stock count reads it as theft. */}
                    <SelectItem value="owner">Owner take</SelectItem>
                  </SelectContent>
                </Select>
              </Field>
              {payment === "deni" && (
                <Field label="Customer">
                  <Input
                    value={customer}
                    onChange={(event) => setCustomer(event.target.value)}
                    placeholder="Customer name"
                  />
                </Field>
              )}
            </div>
          )}
        </div>
      </section>
    </div>
  );
}
