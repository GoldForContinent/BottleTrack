import { useEffect, useRef, useState, type FormEvent } from "react";
import { useServerFn } from "@tanstack/react-start";
import {
  ArrowDownToLine,
  Boxes,
  ChevronDown,
  ClipboardCheck,
  FileText,
  PackagePlus,
  Plus,
  X,
} from "lucide-react";
import { Button } from "@/components/ui/button";
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "@/components/ui/collapsible";
import { Input } from "@/components/ui/input";
import { Switch } from "@/components/ui/switch";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import {
  manageBarrels,
  recordRestock,
  recordWaste,
  removeDrink,
  saveDrink,
  saveStocktake,
} from "@/lib/kaunta.functions";
import { formatKes, stockUnits } from "@/lib/kaunta.rules";
import { type Dashboard, type Drink, type CupOption, Field, EmptyNote } from "./shared";

export function StockView({
  data,
  role,
  onRefresh,
}: {
  data: Dashboard;
  role: "owner" | "staff";
  onRefresh: () => Promise<void>;
}) {
  const saveDrinkFn = useServerFn(saveDrink);
  const removeDrinkFn = useServerFn(removeDrink);
  const restockFn = useServerFn(recordRestock);
  const barrelFn = useServerFn(manageBarrels);
  const wasteFn = useServerFn(recordWaste);
  const stocktakeFn = useServerFn(saveStocktake);
  // The caller's own open shift gates receiving stock — the server
  // (record_restock) enforces this; the UI mirrors it here.
  const currentShift = data.shifts.find(
    (shift) => shift.user_id === data.user.id && shift.close_at === null,
  );
  const [showForm, setShowForm] = useState(false);
  const [editing, setEditing] = useState<Drink | null>(null);
  const [selectedId, setSelectedId] = useState(data.drinks[0]?.id ?? "");
  // Quantity fields are strings so they start blank and can be erased —
  // number state used to snap back to a hardcoded 0 while typing.
  const [quantity, setQuantity] = useState("");
  const [wasteQuantity, setWasteQuantity] = useState("");
  // Receive panel: was this stock paid for with drawer cash? The amount
  // feeds the shift's expected-cash equation (sql-migrations/009).
  const [paidFromDrawer, setPaidFromDrawer] = useState(false);
  const [paidCost, setPaidCost] = useState("");
  const [barrelQty, setBarrelQty] = useState("");
  const [targetBarrels, setTargetBarrels] = useState(String(data.drinks[0]?.barrels ?? 0));
  const [counts, setCounts] = useState<Record<string, string>>({});
  // Receive/waste live in a panel opened from the sticky section header so
  // the forms never sit below a long product list.
  const [adjustPanel, setAdjustPanel] = useState<null | "receive" | "waste">(null);
  const panelAnchorRef = useRef<HTMLDivElement>(null);

  function revealPanel() {
    const reduceMotion = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    requestAnimationFrame(() =>
      panelAnchorRef.current?.scrollIntoView({
        behavior: reduceMotion ? "auto" : "smooth",
        block: "start",
      }),
    );
  }
  const [note, setNote] = useState("");
  const [wasteNote, setWasteNote] = useState("");
  const [message, setMessageState] = useState<{ text: string; kind: "success" | "error" }>({
    text: "",
    kind: "success",
  });
  // Existing setMessage("…") calls render as success; pass "error" for warnings.
  function setMessage(text: string, kind: "success" | "error" = "success") {
    setMessageState({ text, kind });
  }
  const [busy, setBusy] = useState(false);
  const selected = data.drinks.find((drink) => drink.id === selectedId) ?? data.drinks[0];

  useEffect(
    () => setTargetBarrels(String(selected?.barrels ?? 0)),
    [selected?.barrels, selected?.id],
  );

  async function submitProduct(input: ProductValues) {
    setBusy(true);
    setMessage("");
    try {
      await saveDrinkFn({ data: { ...input, ...(editing ? { id: editing.id } : {}) } });
      setShowForm(false);
      setEditing(null);
      await onRefresh();
    } catch (error) {
      setMessage(error instanceof Error ? error.message : "Could not save product.");
    } finally {
      setBusy(false);
    }
  }

  async function submitRestock(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!selected) return;
    const tillPaid = paidFromDrawer ? Math.round(Number(paidCost) || 0) : 0;
    if (paidFromDrawer && tillPaid <= 0) {
      setMessage("Enter the cash paid from the drawer.", "error");
      return;
    }
    setBusy(true);
    try {
      await restockFn({
        data: {
          drinkId: selected.id,
          quantity: Number(quantity),
          note: "",
          operationId: crypto.randomUUID(),
          paidFromDrawer,
          paidCost: tillPaid,
        },
      });
      setQuantity("");
      setPaidFromDrawer(false);
      setPaidCost("");
      setMessage(
        tillPaid > 0
          ? `Stock received — drawer reduced by ${formatKes(tillPaid)}.`
          : "Stock received.",
      );
      await onRefresh();
    } catch (error) {
      setMessage(error instanceof Error ? error.message : "Could not record stock.");
    } finally {
      setBusy(false);
    }
  }

  async function submitWaste(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!selected) return;
    setBusy(true);
    try {
      await wasteFn({
        data: {
          drinkId: selected.id,
          quantity: Number(wasteQuantity),
          note: wasteNote,
          operationId: crypto.randomUUID(),
        },
      });
      setWasteQuantity("");
      setWasteNote("");
      setMessage("Stock loss recorded.");
      await onRefresh();
    } catch (error) {
      setMessage(error instanceof Error ? error.message : "Could not record stock loss.");
    } finally {
      setBusy(false);
    }
  }

  async function submitTake(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setBusy(true);
    try {
      const counted = Object.fromEntries(
        data.drinks.map((drink) => [drink.id, Number(counts[drink.id] ?? stockUnits(drink))]),
      );
      const result = (await stocktakeFn({ data: { counts: counted, note } })) as {
        variance_ok?: boolean;
        expected_min?: number;
        expected_max?: number;
        ledger?: number;
      } | null;
      setNote("");
      if (result && result.variance_ok === false) {
        setMessage(
          `Shelf count saved, but it does NOT reconcile — expected sales ${formatKes(
            Number(result.expected_min ?? 0),
          )} to ${formatKes(Number(result.expected_max ?? 0))} since the last count, actual ${formatKes(
            Number(result.ledger ?? 0),
          )}. Review these numbers before trusting the ledger.`,
          "error",
        );
      } else {
        setMessage("Shelf count saved — sales reconcile with the count.");
      }
      await onRefresh();
    } catch (error) {
      setMessage(error instanceof Error ? error.message : "Could not save the shelf count.");
    } finally {
      setBusy(false);
    }
  }

  async function submitBarrels(action: "add" | "set" | "tap") {
    if (!selected || selected.keg !== 1) return;
    setBusy(true);
    try {
      const quantity =
        action === "add" ? Number(barrelQty) : action === "set" ? Number(targetBarrels) : 0;
      await barrelFn({ data: { drinkId: selected.id, action, quantity } });
      setMessage(
        action === "tap"
          ? "Next barrel tapped. Old leftover was recorded as waste."
          : "Sealed barrel count updated.",
      );
      await onRefresh();
    } catch (error) {
      setMessage(error instanceof Error ? error.message : "Could not update the barrel reserve.");
    } finally {
      setBusy(false);
    }
  }

  return (
    <>
      <div className="section-block section-first">
        <div className="section-head stock-actions">
          <div>
            <h2>Products on hand</h2>
            <p>Keep prices and available stock current</p>
          </div>
          <div className="button-row">
            {role === "owner" && (
              <Button
                size="sm"
                onClick={() => {
                  const opening = !showForm;
                  setEditing(null);
                  setAdjustPanel(null);
                  setShowForm(opening);
                  if (opening) revealPanel();
                }}
              >
                <PackagePlus size={15} />
                Add product
              </Button>
            )}
            {data.drinks.length > 0 && (
              <Button
                size="sm"
                variant="outline"
                disabled={!currentShift}
                title={currentShift ? undefined : "Start a shift first"}
                onClick={() => {
                  const opening = adjustPanel === null;
                  setShowForm(false);
                  setEditing(null);
                  setAdjustPanel(opening ? "receive" : null);
                  if (opening) revealPanel();
                }}
              >
                <ArrowDownToLine size={15} />
                Receive stock
              </Button>
            )}
          </div>
        </div>
        <div className="stock-panel-anchor" ref={panelAnchorRef}>
          {showForm && role === "owner" && (
            <ProductForm
              key={editing?.id ?? "new"}
              drink={editing}
              busy={busy}
              onCancel={() => {
                setShowForm(false);
                setEditing(null);
              }}
              onSave={submitProduct}
            />
          )}
          {adjustPanel && data.drinks.length > 0 && (
            <form
              className="section-block form-fields"
              onSubmit={adjustPanel === "receive" ? submitRestock : submitWaste}
            >
              <div className="button-row">
                <Button
                  type="button"
                  size="sm"
                  variant={adjustPanel === "receive" ? "secondary" : "outline"}
                  aria-pressed={adjustPanel === "receive"}
                  onClick={() => setAdjustPanel("receive")}
                >
                  <ArrowDownToLine size={14} />
                  Receive
                </Button>
                <Button
                  type="button"
                  size="sm"
                  variant={adjustPanel === "waste" ? "secondary" : "outline"}
                  aria-pressed={adjustPanel === "waste"}
                  onClick={() => setAdjustPanel("waste")}
                >
                  <X size={14} />
                  Record waste
                </Button>
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  className="ml-auto"
                  onClick={() => setAdjustPanel(null)}
                >
                  Close
                </Button>
              </div>
              <Field label="Product">
                <Select value={selected?.id ?? ""} onValueChange={setSelectedId}>
                  <SelectTrigger>
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    {data.drinks.map((drink) => (
                      <SelectItem key={drink.id} value={drink.id}>
                        {drink.name}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </Field>
              <Field label={`Quantity · ${selected?.keg ? "ml" : selected?.unit || "units"}`}>
                {adjustPanel === "receive" ? (
                  <Input
                    type="number"
                    min="0.1"
                    step="0.1"
                    required
                    value={quantity}
                    onChange={(event) => setQuantity(event.target.value)}
                  />
                ) : (
                  <Input
                    type="number"
                    min="0.1"
                    step="0.1"
                    required
                    value={wasteQuantity}
                    onChange={(event) => setWasteQuantity(event.target.value)}
                  />
                )}
              </Field>
              {adjustPanel === "receive" && (
                <>
                  <Field label="Paid with">
                    <Select
                      value={paidFromDrawer ? "drawer" : "other"}
                      onValueChange={(value) => setPaidFromDrawer(value === "drawer")}
                    >
                      <SelectTrigger>
                        <SelectValue />
                      </SelectTrigger>
                      <SelectContent>
                        <SelectItem value="other">Owner pays (not drawer cash)</SelectItem>
                        <SelectItem value="drawer">Cash from the drawer</SelectItem>
                      </SelectContent>
                    </Select>
                  </Field>
                  {paidFromDrawer && (
                    <Field label="Cash paid from the drawer · KES">
                      <Input
                        type="number"
                        min="1"
                        inputMode="numeric"
                        required
                        value={paidCost}
                        onFocus={(event) => event.currentTarget.select()}
                        onChange={(event) => setPaidCost(event.target.value)}
                      />
                    </Field>
                  )}
                </>
              )}
              {adjustPanel === "waste" && (
                <Field label="Reason (required)">
                  <Input
                    required
                    maxLength={120}
                    placeholder="Spill, breakage, expiry…"
                    value={wasteNote}
                    onChange={(event) => setWasteNote(event.target.value)}
                  />
                </Field>
              )}
              <Button type="submit" variant="outline" disabled={busy}>
                {adjustPanel === "receive" ? (
                  <>
                    <Plus size={14} />
                    Receive stock
                  </>
                ) : (
                  <>
                    <X size={14} />
                    Record stock loss
                  </>
                )}
              </Button>
            </form>
          )}
        </div>
        {message.text && (
          <p
            className={`inline-message${message.kind === "success" ? " success" : ""} mb-3`}
            role="status"
          >
            {message.text}
          </p>
        )}
        {data.drinks.length === 0 ? (
          <EmptyNote>No products yet. Add the first bottle, keg, or item.</EmptyNote>
        ) : (
          <div className="data-list">
            {data.drinks.map((drink) => (
              <div className="data-row" key={drink.id}>
                <div className="data-row-main">
                  <strong>{drink.name}</strong>
                  <span>
                    {drink.keg
                      ? "Keg"
                      : drink.goods
                        ? drink.unit || "Goods"
                        : `${drink.size} ml bottle`}{" "}
                    · {formatKes(drink.full_price)} {drink.goods ? "per unit" : "full"}
                  </span>
                </div>
                <div className="data-row-side">
                  <strong>
                    {stockUnits(drink).toLocaleString("en-KE", { maximumFractionDigits: 1 })}
                  </strong>
                  <span className="metric-note">{drink.keg ? "ml" : drink.unit || "units"}</span>
                </div>
                {role === "owner" && (
                  <div className="button-row">
                    <Button
                      variant="ghost"
                      size="icon"
                      title="Edit product"
                      aria-label={`Edit ${drink.name}`}
                      onClick={() => {
                        setEditing(drink);
                        setShowForm(true);
                      }}
                    >
                      <FileText size={14} />
                    </Button>
                    <Button
                      variant="ghost"
                      size="icon"
                      title="Remove product"
                      aria-label={`Remove ${drink.name}`}
                      onClick={async () => {
                        if (!window.confirm(`Remove ${drink.name} from the stock list?`)) return;
                        await removeDrinkFn({ data: { id: drink.id } });
                        await onRefresh();
                      }}
                    >
                      <X size={14} />
                    </Button>
                  </div>
                )}
              </div>
            ))}
          </div>
        )}
      </div>

      {role === "owner" && selected?.keg === 1 && (
        <div className="section-block">
          <div className="section-head">
            <div>
              <h2>Barrel reserve</h2>
              <p>
                {selected.name} · {selected.barrel_ml.toLocaleString("en-KE")} ml per barrel
              </p>
            </div>
            <Boxes size={18} />
          </div>
          <div className="form-grid">
            <Field label="Sealed barrels to receive">
              <Input
                type="number"
                min="1"
                step="1"
                value={barrelQty}
                onChange={(event) => setBarrelQty(event.target.value)}
              />
            </Field>
            <Field label="Set reserve count">
              <Input
                type="number"
                min="0"
                step="1"
                value={targetBarrels}
                onChange={(event) => setTargetBarrels(event.target.value)}
              />
            </Field>
            <div className="wide button-row items-end">
              <Button
                variant="outline"
                disabled={busy || !(Number(barrelQty) >= 1)}
                onClick={() => void submitBarrels("add")}
              >
                <Plus size={14} />
                Receive sealed
              </Button>
              <Button variant="outline" disabled={busy} onClick={() => void submitBarrels("set")}>
                Set reserve to {Number(targetBarrels) || 0}
              </Button>
              <Button
                disabled={busy || selected.barrels < 1}
                onClick={() => void submitBarrels("tap")}
              >
                Tap next barrel
              </Button>
            </div>
          </div>
        </div>
      )}

      {role === "owner" && data.drinks.length > 0 && (
        <Collapsible defaultOpen={false} className="section-block">
          <div className="section-head">
            <div>
              <h2>Count the shelf</h2>
              <p>Save a physical count and reset available stock</p>
            </div>
            <CollapsibleTrigger asChild>
              <Button variant="outline" size="sm" className="count-trigger">
                Count now
                <ChevronDown size={14} />
              </Button>
            </CollapsibleTrigger>
          </div>
          <CollapsibleContent>
            <form className="form-fields" onSubmit={submitTake}>
              <div className="data-list">
                {data.drinks.map((drink) => (
                  <div className="data-row" key={drink.id}>
                    <div className="data-row-main">
                      <strong>{drink.name}</strong>
                      <span>{drink.keg ? "Count the total ml" : drink.unit || "Count units"}</span>
                    </div>
                    <Input
                      aria-label={`Count ${drink.name}`}
                      className="max-w-32"
                      type="number"
                      min="0"
                      step="0.1"
                      required
                      value={counts[drink.id] ?? String(stockUnits(drink))}
                      onChange={(event) => setCounts({ ...counts, [drink.id]: event.target.value })}
                    />
                  </div>
                ))}
              </div>
              <Field label="Note (optional)">
                <Input
                  value={note}
                  onChange={(event) => setNote(event.target.value)}
                  maxLength={120}
                />
              </Field>
              <Button type="submit" disabled={busy}>
                <ClipboardCheck size={15} />
                Save shelf count
              </Button>
            </form>
            {data.stocktakes.slice(0, 4).map((take) => (
              <div className="data-row" key={take.id}>
                <div className="data-row-main">
                  <strong>Shelf count</strong>
                  <span>
                    {new Date(take.t).toLocaleString("en-KE")} · {take.by_name || "Owner"}
                  </span>
                </div>
                <span className="metric-note">{take.note || "Saved"}</span>
                <VarianceChip totals={take.totals} />
              </div>
            ))}
          </CollapsibleContent>
        </Collapsible>
      )}
    </>
  );
}

export type ProductValues = {
  name: string;
  category: "bottle" | "goods" | "keg";
  size: number;
  fullPrice: number;
  halfPrice: number;
  quarterPrice: number;
  shotMl: number;
  shotPrice: number;
  cost: number;
  initialStock: number;
  barrels: number;
  unit: string;
  subUnit: string;
  cups: CupOption[];
  divisible: boolean;
  updateStock: boolean;
};

export function readCups(drink: Drink | null): CupOption[] {
  if (!drink || !Array.isArray(drink.cups)) return [{ label: "Glass", ml: 300, price: 0 }];
  const values = drink.cups.flatMap((entry) => {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) return [];
    const label = entry["label"];
    const ml = entry["ml"];
    const price = entry["price"];
    if (typeof label !== "string" || typeof ml !== "number" || typeof price !== "number") return [];
    return [{ label, ml, price }];
  });
  return values.length ? values : [{ label: "Glass", ml: 300, price: 0 }];
}

// Every save_stocktake row stores a variance verdict in `totals` — whether
// the counted stock reconciles with the sales ledger since the last count.
export function readVariance(totals: unknown): boolean | null {
  if (totals && typeof totals === "object" && !Array.isArray(totals)) {
    const value = (totals as Record<string, unknown>)["variance_ok"];
    if (typeof value === "boolean") return value;
  }
  return null;
}

export function VarianceChip({ totals }: { totals: unknown }) {
  const variance = readVariance(totals);
  if (variance === null) return null;
  return variance ? (
    <span className="status-chip">✓ reconciled</span>
  ) : (
    <span className="status-chip warn">⚠ does not reconcile</span>
  );
}

export function ProductForm({
  drink,
  busy,
  onCancel,
  onSave,
}: {
  drink: Drink | null;
  busy: boolean;
  onCancel: () => void;
  onSave: (values: ProductValues) => Promise<void>;
}) {
  const category: ProductValues["category"] =
    drink?.keg === 1 ? "keg" : drink?.goods === 1 ? "goods" : "bottle";
  const [name, setName] = useState(drink?.name ?? "");
  const [type, setType] = useState<ProductValues["category"]>(category);
  // New products default to divisible; existing ones read the integer flag
  // from the row (the payload schema accepts a boolean either way).
  const [divisible, setDivisible] = useState(drink ? drink.divisible === 1 : true);
  // Numeric fields are strings so an empty box stays empty: new products
  // start blank instead of with a hardcoded 0, and a value can be erased.
  const [size, setSize] = useState(drink ? String(drink.size) : "750");
  const [fullPrice, setFullPrice] = useState(drink ? String(drink.full_price) : "");
  const [halfPrice, setHalfPrice] = useState(drink ? String(drink.half_price) : "");
  const [quarterPrice, setQuarterPrice] = useState(drink ? String(drink.quarter_price) : "");
  const [shotMl, setShotMl] = useState(drink ? String(drink.shot_ml) : "");
  const [shotPrice, setShotPrice] = useState(drink ? String(drink.shot_price) : "");
  const [cost, setCost] = useState(drink ? String(drink.cost ?? 0) : "");
  const [initialStock, setInitialStock] = useState(
    drink
      ? String(
          drink.keg === 1
            ? Math.max(0, drink.stock_ml - drink.barrels * drink.barrel_ml)
            : stockUnits(drink),
        )
      : "",
  );
  const [barrels, setBarrels] = useState(drink ? String(drink.barrels) : "");
  const [unit, setUnit] = useState(drink?.unit ?? "bottles");
  const [subUnit, setSubUnit] = useState(drink?.sub_unit ?? "");
  const [cups, setCups] = useState<CupOption[]>(readCups(drink));

  // Stock is only sent when it (or size/category, which change how stock is
  // interpreted) was edited in this form — a price-only edit must not rewrite
  // stock_ml with the value captured when the form opened.
  const updateStock =
    drink === null ||
    type !== category ||
    Number(size) !== drink.size ||
    Number(barrels) !== (drink?.barrels ?? 0) ||
    Number(initialStock) !==
      (drink.keg === 1
        ? Math.max(0, drink.stock_ml - drink.barrels * drink.barrel_ml)
        : stockUnits(drink));

  return (
    <form
      className="section-block form-fields"
      onSubmit={(event) => {
        event.preventDefault();
        void onSave({
          name,
          category: type,
          size: Number(size),
          fullPrice: Number(fullPrice),
          halfPrice: Number(halfPrice),
          quarterPrice: Number(quarterPrice),
          shotMl: Number(shotMl),
          shotPrice: Number(shotPrice),
          initialStock: Number(initialStock),
          barrels: Number(barrels),
          unit,
          subUnit,
          // Cups only apply to kegs; other types must not submit the default
          // zero-price cup row (the schema validates every cup's price).
          cups: type === "keg" ? cups : [],
          divisible: type === "bottle" ? divisible : false,
          cost: Number(cost),
          updateStock,
        });
      }}
    >
      <div className="form-grid">
        <Field label="Product name">
          <Input
            value={name}
            onChange={(event) => setName(event.target.value)}
            required
            maxLength={60}
          />
        </Field>
        <Field label="Product type">
          <Select
            value={type}
            onValueChange={(value) => setType(value as ProductValues["category"])}
          >
            <SelectTrigger>
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="bottle">Bottle</SelectItem>
              <SelectItem value="goods">Pack or goods</SelectItem>
              <SelectItem value="keg">Keg with cups</SelectItem>
            </SelectContent>
          </Select>
          <span className="text-small text-muted">
            Bottle: toggle to allow half/quarter portions
          </span>
        </Field>
        {type === "bottle" && (
          <Field label="Divisible (sell half/quarter)">
            <div className="row" style={{ gap: 10, alignItems: "center" }}>
              <Switch checked={divisible} onCheckedChange={(checked) => setDivisible(checked)} />
              <span className="text-small text-muted">
                {divisible ? "On — half & quarter portions enabled" : "Off — full bottle only"}
              </span>
            </div>
          </Field>
        )}
        <Field
          label={
            type === "goods"
              ? "Units per pack"
              : type === "keg"
                ? "Barrel size · ml"
                : "Bottle size · ml"
          }
        >
          <Input
            type="number"
            min="1"
            step="1"
            value={size}
            onChange={(event) => setSize(event.target.value)}
          />
        </Field>
        <Field
          label={
            type === "goods"
              ? "Stock units"
              : type === "keg"
                ? "Active barrel remaining · ml"
                : "Bottles on hand"
          }
        >
          <Input
            type="number"
            min="0"
            step="0.1"
            value={initialStock}
            onChange={(event) => setInitialStock(event.target.value)}
          />
        </Field>
        <Field label="Buying price · KES">
          <Input
            type="number"
            min="0"
            step="1"
            value={cost}
            onFocus={(event) => event.currentTarget.select()}
            onChange={(event) => setCost(event.target.value)}
          />
          <span className="text-small text-muted">
            What you pay per {type === "keg" ? "barrel" : type === "goods" ? "unit" : "bottle"} —
            used for profit
          </span>
        </Field>
        {type === "keg" && (
          <Field label="Sealed barrels in reserve">
            <Input
              type="number"
              min="0"
              step="1"
              value={barrels}
              onChange={(event) => setBarrels(event.target.value)}
            />
          </Field>
        )}
        {type !== "keg" && (
          <>
            <Field label={type === "goods" ? "Unit label" : "Full price · KES"}>
              <Input
                type={type === "goods" ? "text" : "number"}
                min={type === "goods" ? undefined : "0"}
                value={type === "goods" ? unit : fullPrice}
                onChange={(event) =>
                  type === "goods" ? setUnit(event.target.value) : setFullPrice(event.target.value)
                }
              />
            </Field>
            {type === "goods" ? (
              <>
                <Field label="Sub-unit label (optional)">
                  <Input value={subUnit} onChange={(event) => setSubUnit(event.target.value)} />
                </Field>
                {/* Goods reuse the shot fields as sub-unit size/price. */}
                <Field label="Sub-unit size · ml (optional)">
                  <Input
                    type="number"
                    min="0"
                    value={shotMl}
                    onChange={(event) => setShotMl(event.target.value)}
                  />
                </Field>
                <Field label="Sub-unit price · KES">
                  <Input
                    type="number"
                    min="0"
                    value={shotPrice}
                    onChange={(event) => setShotPrice(event.target.value)}
                  />
                </Field>
              </>
            ) : (
              divisible && (
                <>
                  <Field label="Half · KES">
                    <Input
                      type="number"
                      min="0"
                      value={halfPrice}
                      onChange={(event) => setHalfPrice(event.target.value)}
                    />
                  </Field>
                  <Field label="Quarter · KES">
                    <Input
                      type="number"
                      min="0"
                      value={quarterPrice}
                      onChange={(event) => setQuarterPrice(event.target.value)}
                    />
                  </Field>
                  <Field label="Shot size · ml (optional)">
                    <Input
                      type="number"
                      min="0"
                      value={shotMl}
                      onChange={(event) => setShotMl(event.target.value)}
                    />
                  </Field>
                  <Field label="Shot price · KES">
                    <Input
                      type="number"
                      min="0"
                      value={shotPrice}
                      onChange={(event) => setShotPrice(event.target.value)}
                    />
                  </Field>
                </>
              )
            )}
          </>
        )}
        {type === "keg" && (
          <div className="wide form-fields">
            <div className="section-head">
              <div>
                <h3>Cup sizes</h3>
                <p>Each cup has its own pour and price.</p>
              </div>
              <Button
                type="button"
                variant="outline"
                size="sm"
                onClick={() => setCups([...cups, { label: "Cup", ml: 300, price: 0 }])}
              >
                <Plus size={14} />
                Add cup
              </Button>
            </div>
            {cups.map((cup, index) => (
              <div className="form-grid" key={`${index}-${cup.label}`}>
                <Field label="Cup name">
                  <Input
                    value={cup.label}
                    onChange={(event) =>
                      setCups(
                        cups.map((item, i) =>
                          i === index ? { ...item, label: event.target.value } : item,
                        ),
                      )
                    }
                  />
                </Field>
                <Field label="Pour · ml">
                  <Input
                    type="number"
                    min="1"
                    required
                    value={cup.ml === 0 ? "" : cup.ml}
                    onChange={(event) =>
                      setCups(
                        cups.map((item, i) =>
                          i === index ? { ...item, ml: Number(event.target.value) } : item,
                        ),
                      )
                    }
                  />
                </Field>
                <Field label="Price · KES">
                  <Input
                    type="number"
                    min="1"
                    required
                    value={cup.price === 0 ? "" : cup.price}
                    onChange={(event) =>
                      setCups(
                        cups.map((item, i) =>
                          i === index ? { ...item, price: Number(event.target.value) } : item,
                        ),
                      )
                    }
                  />
                </Field>
                <Button
                  type="button"
                  variant="ghost"
                  size="icon"
                  aria-label="Remove cup size"
                  onClick={() => setCups(cups.filter((_, i) => i !== index))}
                >
                  <X size={14} />
                </Button>
              </div>
            ))}
          </div>
        )}
      </div>
      <div className="button-row">
        <Button type="submit" disabled={busy}>
          {busy ? "Saving…" : drink ? "Save changes" : "Add product"}
        </Button>
        <Button type="button" variant="outline" onClick={onCancel}>
          Cancel
        </Button>
      </div>
    </form>
  );
}
