import { useEffect, useState, type FormEvent } from "react";
import { useServerFn } from "@tanstack/react-start";
import {
  ArrowDownToLine,
  Boxes,
  ClipboardCheck,
  MoreVertical,
  PackagePlus,
  Plus,
  Trash2,
  X,
} from "lucide-react";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { Sheet, SheetContent, SheetHeader, SheetTitle } from "@/components/ui/sheet";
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
import { runOffline, offlineResultMessage } from "@/lib/kaunta.offline.execution";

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
  const [stockTab, setStockTab] = useState<"products" | "barrels" | "count">("products");
  const [search, setSearch] = useState("");
  const [editing, setEditing] = useState<Drink | null>(null);
  const [productSheetOpen, setProductSheetOpen] = useState(false);
  const [receiveOpen, setReceiveOpen] = useState(false);
  const [wasteTarget, setWasteTarget] = useState<Drink | null>(null);
  const [countOpen, setCountOpen] = useState(false);
  const [removeTarget, setRemoveTarget] = useState<Drink | null>(null);
  const [selectedId, setSelectedId] = useState(data.drinks[0]?.id ?? "");
  const [barrelDrinkId, setBarrelDrinkId] = useState(
    data.drinks.find((drink) => drink.keg === 1)?.id ?? "",
  );
  // Quantity fields are strings so they start blank and can be erased —
  // number state used to snap back to a hardcoded 0 while typing.
  const [quantity, setQuantity] = useState("");
  const [wasteQuantity, setWasteQuantity] = useState("");
  // Receive panel: choose the actual funding source. Owner-funded stock does
  // not create a Cash or M-Pesa movement; drawer and M-Pesa payments do.
  const [fundingMethod, setFundingMethod] = useState<"drawer" | "mpesa" | "owner">("owner");
  const [paidCost, setPaidCost] = useState("");
  const [barrelQty, setBarrelQty] = useState("");
  const [targetBarrels, setTargetBarrels] = useState(
    String(data.drinks.find((drink) => drink.keg === 1)?.barrels ?? 0),
  );
  const [counts, setCounts] = useState<Record<string, string>>({});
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

  // Forms live in a side sheet on desktop, a bottom sheet on phones.
  const [isNarrow, setIsNarrow] = useState(
    () => typeof window !== "undefined" && window.matchMedia("(max-width: 700px)").matches,
  );
  useEffect(() => {
    const mq = window.matchMedia("(max-width: 700px)");
    const onChange = () => setIsNarrow(mq.matches);
    mq.addEventListener("change", onChange);
    return () => mq.removeEventListener("change", onChange);
  }, []);

  const selected = data.drinks.find((drink) => drink.id === selectedId) ?? data.drinks[0];
  const kegs = data.drinks.filter((drink) => drink.keg === 1);
  const barrelDrink = kegs.find((drink) => drink.id === barrelDrinkId) ?? kegs[0];

  useEffect(
    () => setTargetBarrels(String(barrelDrink?.barrels ?? 0)),
    [barrelDrink?.barrels, barrelDrink?.id],
  );

  const query = search.trim().toLowerCase();
  const visibleDrinks = query
    ? data.drinks.filter((drink) => drink.name.toLowerCase().includes(query))
    : data.drinks;

  function describeDrink(drink: Drink): string {
    return drink.keg === 1
      ? "Keg"
      : drink.goods === 1
        ? drink.unit || "Goods"
        : `${drink.size} ml bottle`;
  }

  async function submitProduct(input: ProductValues) {
    setBusy(true);
    setMessage("");
    try {
      const execution = await runOffline(
        data,
        "product_save",
        {
          ...input,
          ...(editing ? { id: editing.id } : {}),
          occurredAt: Date.now(),
          ...(currentShift ? { shiftId: currentShift.id } : {}),
        },
        saveDrinkFn,
      );
      const resultMessage = offlineResultMessage(execution, "Product saved.");
      if (execution.status === "conflict") {
        setMessage(resultMessage, "error");
        return;
      }
      setProductSheetOpen(false);
      setEditing(null);
      setMessage(resultMessage);
      if (execution.status === "synced") await onRefresh();
    } catch (error) {
      setMessage(error instanceof Error ? error.message : "Could not save product.", "error");
    } finally {
      setBusy(false);
    }
  }

  async function submitRestock(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!selected) return;
    const fundedAmount = fundingMethod === "owner" ? 0 : Math.round(Number(paidCost) || 0);
    if (fundingMethod !== "owner" && fundedAmount <= 0) {
      setMessage(
        `Enter the amount paid from ${fundingMethod === "drawer" ? "the drawer" : "M-Pesa"}.`,
        "error",
      );
      return;
    }
    setBusy(true);
    try {
      const execution = await runOffline(
        data,
        "restock",
        {
          drinkId: selected.id,
          quantity: Number(quantity),
          note: "",
          operationId: crypto.randomUUID(),
          paidFromDrawer: fundingMethod === "drawer",
          paidCost: fundedAmount,
          funding: fundingMethod,
          occurredAt: Date.now(),
          shiftId: currentShift?.id,
        },
        restockFn,
      );
      setQuantity("");
      setFundingMethod("owner");
      setPaidCost("");
      setReceiveOpen(false);
      setMessage(
        offlineResultMessage(
          execution,
          fundedAmount > 0
            ? `Stock received — ${fundingMethod === "drawer" ? "drawer" : "M-Pesa"} reduced by ${formatKes(fundedAmount)}.`
            : "Stock received; no Cash or M-Pesa movement.",
        ),
      );
      if (execution.status === "synced") await onRefresh();
    } catch (error) {
      setMessage(error instanceof Error ? error.message : "Could not record stock.");
    } finally {
      setBusy(false);
    }
  }

  async function submitWaste(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!wasteTarget) return;
    setBusy(true);
    try {
      const execution = await runOffline(
        data,
        "waste",
        {
          drinkId: wasteTarget.id,
          quantity: Number(wasteQuantity),
          note: wasteNote,
          operationId: crypto.randomUUID(),
          occurredAt: Date.now(),
          ...(currentShift ? { shiftId: currentShift.id } : {}),
        },
        wasteFn,
      );
      setWasteQuantity("");
      setWasteNote("");
      setWasteTarget(null);
      setMessage(offlineResultMessage(execution, "Stock loss recorded."));
      if (execution.status === "synced") await onRefresh();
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
      const execution = await runOffline(
        data,
        "stocktake",
        {
          counts: counted,
          note,
          operationId: crypto.randomUUID(),
          occurredAt: Date.now(),
          ...(currentShift ? { shiftId: currentShift.id } : {}),
        },
        stocktakeFn,
      );
      setNote("");
      setCountOpen(false);
      if (execution.status !== "synced") {
        setMessage(
          offlineResultMessage(execution, "Shelf count saved."),
          execution.status === "conflict" ? "error" : "success",
        );
      } else {
        const result = execution.result as {
          variance_ok?: boolean;
          expected_min?: number;
          expected_max?: number;
          ledger?: number;
        } | null;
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
      }
    } catch (error) {
      setMessage(error instanceof Error ? error.message : "Could not save the shelf count.");
    } finally {
      setBusy(false);
    }
  }

  async function submitBarrels(action: "add" | "set" | "tap") {
    if (!barrelDrink || barrelDrink.keg !== 1) return;
    setBusy(true);
    try {
      const quantity =
        action === "add" ? Number(barrelQty) : action === "set" ? Number(targetBarrels) : 0;
      const execution = await runOffline(
        data,
        "barrel",
        {
          drinkId: barrelDrink.id,
          action,
          quantity,
          operationId: crypto.randomUUID(),
          occurredAt: Date.now(),
          ...(currentShift ? { shiftId: currentShift.id } : {}),
        },
        barrelFn,
      );
      setMessage(
        offlineResultMessage(
          execution,
          action === "tap"
            ? "Next barrel tapped. Old leftover was recorded as waste."
            : "Sealed barrel count updated.",
        ),
      );
      if (execution.status === "synced") await onRefresh();
    } catch (error) {
      setMessage(error instanceof Error ? error.message : "Could not update the barrel reserve.");
    } finally {
      setBusy(false);
    }
  }

  async function submitRemove() {
    if (!removeTarget) return;
    setBusy(true);
    try {
      const execution = await runOffline(
        data,
        "product_remove",
        {
          id: removeTarget.id,
          operationId: crypto.randomUUID(),
          occurredAt: Date.now(),
          ...(currentShift ? { shiftId: currentShift.id } : {}),
        },
        removeDrinkFn,
      );
      setRemoveTarget(null);
      setMessage(
        offlineResultMessage(execution, `${removeTarget.name} removed from the stock list.`),
      );
      if (execution.status === "synced") await onRefresh();
    } catch (error) {
      setMessage(error instanceof Error ? error.message : "Could not remove the product.");
    } finally {
      setBusy(false);
    }
  }

  const sheetSide = isNarrow ? "bottom" : "right";

  return (
    <>
      <div className="stock-head">
        <div className="stock-tabs" role="tablist" aria-label="Stock sections">
          <button
            type="button"
            role="tab"
            aria-selected={stockTab === "products"}
            className={`counter-tab${stockTab === "products" ? " active" : ""}`}
            onClick={() => setStockTab("products")}
          >
            Products
          </button>
          {role === "owner" && (
            <>
              <button
                type="button"
                role="tab"
                aria-selected={stockTab === "barrels"}
                className={`counter-tab${stockTab === "barrels" ? " active" : ""}`}
                onClick={() => setStockTab("barrels")}
              >
                Barrel reserve
              </button>
              <button
                type="button"
                role="tab"
                aria-selected={stockTab === "count"}
                className={`counter-tab${stockTab === "count" ? " active" : ""}`}
                onClick={() => setStockTab("count")}
              >
                Shelf count
              </button>
            </>
          )}
        </div>
        <div className="stock-tools">
          {stockTab === "products" && data.drinks.length > 0 && (
            <div className="stock-search">
              <Input
                value={search}
                onChange={(event) => setSearch(event.target.value)}
                placeholder="Search products"
                aria-label="Search products"
              />
              {search !== "" && (
                <Button
                  type="button"
                  variant="outline"
                  size="icon"
                  aria-label="Clear search"
                  onClick={() => setSearch("")}
                >
                  <X size={14} />
                </Button>
              )}
            </div>
          )}
          {role === "owner" && (
            <Button
              size="sm"
              onClick={() => {
                setEditing(null);
                setMessage("");
                setProductSheetOpen(true);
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
              onClick={() => setReceiveOpen(true)}
            >
              <ArrowDownToLine size={15} />
              Receive stock
            </Button>
          )}
        </div>
      </div>

      {message.text && (
        <p
          className={`inline-message${message.kind === "success" ? " success" : ""} mb-3`}
          role="status"
        >
          {message.text}
        </p>
      )}

      {stockTab === "products" &&
        (data.drinks.length === 0 ? (
          <EmptyNote>No products yet. Add the first bottle, keg, or item.</EmptyNote>
        ) : visibleDrinks.length === 0 ? (
          <p className="field-help">No product named “{search.trim()}” — check the spelling.</p>
        ) : (
          <div className="stock-table">
            <div className="stock-row stock-row-head" aria-hidden>
              <span>Product</span>
              <span className="stock-price">Price</span>
              <span className="stock-qty">Stock</span>
              <span />
            </div>
            {visibleDrinks.map((drink) => (
              <div className="stock-row" key={drink.id}>
                <div className="stock-name">
                  <strong>{drink.name}</strong>
                  <span>
                    {describeDrink(drink)}
                    <span className="stock-price-inline">
                      {" "}
                      · {formatKes(drink.full_price)} {drink.goods ? "per unit" : "full"}
                    </span>
                  </span>
                </div>
                <span className="stock-price">{formatKes(drink.full_price)}</span>
                <div className="stock-side">
                  <div className="stock-qty">
                    <strong>
                      {stockUnits(drink).toLocaleString("en-KE", { maximumFractionDigits: 1 })}
                    </strong>
                    <span>{drink.keg ? "ml" : drink.unit || "units"}</span>
                  </div>
                  {role === "owner" && (
                    <div className="stock-row-actions">
                      <Button
                        variant="outline"
                        size="sm"
                        onClick={() => {
                          setEditing(drink);
                          setMessage("");
                          setProductSheetOpen(true);
                        }}
                      >
                        Edit
                      </Button>
                      <DropdownMenu>
                        <DropdownMenuTrigger asChild>
                          <Button
                            variant="ghost"
                            size="icon"
                            aria-label={`More actions for ${drink.name}`}
                          >
                            <MoreVertical size={16} />
                          </Button>
                        </DropdownMenuTrigger>
                        <DropdownMenuContent align="end">
                          <DropdownMenuItem
                            onClick={() => {
                              setSelectedId(drink.id);
                              setReceiveOpen(true);
                            }}
                          >
                            <ArrowDownToLine size={15} />
                            Receive stock
                          </DropdownMenuItem>
                          <DropdownMenuItem
                            onClick={() => {
                              setSelectedId(drink.id);
                              setWasteTarget(drink);
                            }}
                          >
                            <X size={15} />
                            Record waste
                          </DropdownMenuItem>
                          <DropdownMenuSeparator />
                          <DropdownMenuItem
                            className="text-destructive"
                            onClick={() => setRemoveTarget(drink)}
                          >
                            <Trash2 size={15} />
                            Remove product
                          </DropdownMenuItem>
                        </DropdownMenuContent>
                      </DropdownMenu>
                    </div>
                  )}
                </div>
              </div>
            ))}
          </div>
        ))}

      {stockTab === "barrels" && role === "owner" && (
        <div className="section-block section-first stock-panel">
          <div className="section-head">
            <div>
              <h2>Barrel reserve</h2>
              <p>
                {barrelDrink
                  ? `${barrelDrink.name} · ${barrelDrink.barrel_ml.toLocaleString("en-KE")} ml per barrel`
                  : "No kegs in stock"}
              </p>
            </div>
            <Boxes size={18} />
          </div>
          {kegs.length === 0 ? (
            <EmptyNote>No keg products yet — add a keg to manage its barrel reserve.</EmptyNote>
          ) : (
            <div className="form-grid">
              <Field label="Keg">
                <Select value={barrelDrink?.id ?? ""} onValueChange={setBarrelDrinkId}>
                  <SelectTrigger>
                    <SelectValue placeholder="Choose a keg" />
                  </SelectTrigger>
                  <SelectContent>
                    {kegs.map((drink) => (
                      <SelectItem key={drink.id} value={drink.id}>
                        {drink.name}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </Field>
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
                  disabled={busy || (barrelDrink?.barrels ?? 0) < 1}
                  onClick={() => void submitBarrels("tap")}
                >
                  Tap next barrel
                </Button>
              </div>
            </div>
          )}
        </div>
      )}

      {stockTab === "count" && role === "owner" && (
        <div className="section-block section-first stock-panel">
          <div className="section-head">
            <div>
              <h2>Count the shelf</h2>
              <p>Save a physical count and reset available stock</p>
            </div>
            <Button size="sm" onClick={() => setCountOpen(true)}>
              <ClipboardCheck size={15} />
              Count now
            </Button>
          </div>
          {data.stocktakes.length === 0 ? (
            <EmptyNote>No shelf counts yet — save the first one after a physical count.</EmptyNote>
          ) : (
            <div className="data-list">
              {data.stocktakes.slice(0, 6).map((take) => (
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
            </div>
          )}
        </div>
      )}

      {/* ——— Forms live in sheets: side on desktop, bottom on phones ——— */}
      <Sheet open={productSheetOpen} onOpenChange={setProductSheetOpen}>
        <SheetContent side={sheetSide} className="stock-sheet product-sheet">
          <SheetHeader>
            <SheetTitle>{editing ? `Edit ${editing.name}` : "Add product"}</SheetTitle>
          </SheetHeader>
          {productSheetOpen && message.text && (
            <p
              className={`inline-message${message.kind === "success" ? " success" : ""}`}
              role={message.kind === "error" ? "alert" : "status"}
            >
              {message.text}
            </p>
          )}
          <div className="stock-sheet-body">
            <ProductForm
              key={editing?.id ?? "new"}
              drink={editing}
              busy={busy}
              onCancel={() => {
                setProductSheetOpen(false);
                setEditing(null);
              }}
              onError={(error) => setMessage(error, "error")}
              onSave={submitProduct}
            />
          </div>
        </SheetContent>
      </Sheet>

      <Sheet
        open={receiveOpen}
        onOpenChange={(open) => {
          setReceiveOpen(open);
          if (!open) {
            setQuantity("");
            setFundingMethod("owner");
            setPaidCost("");
          }
        }}
      >
        <SheetContent side={sheetSide} className="stock-sheet">
          <SheetHeader>
            <SheetTitle>Receive stock</SheetTitle>
          </SheetHeader>
          <form className="form-fields stock-sheet-body" onSubmit={submitRestock}>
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
              <Input
                type="number"
                min="0.1"
                step="0.1"
                required
                value={quantity}
                onChange={(event) => setQuantity(event.target.value)}
              />
            </Field>
            <Field label="Paid with">
              <Select
                value={fundingMethod}
                onValueChange={(value) => setFundingMethod(value as "drawer" | "mpesa" | "owner")}
              >
                <SelectTrigger>
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="owner">Owner pays (no till movement)</SelectItem>
                  <SelectItem value="drawer">Cash from the drawer</SelectItem>
                  <SelectItem value="mpesa">M-Pesa</SelectItem>
                </SelectContent>
              </Select>
            </Field>
            {fundingMethod !== "owner" && (
              <Field
                label={
                  fundingMethod === "drawer"
                    ? "Cash paid from the drawer · KES"
                    : "M-Pesa paid · KES"
                }
              >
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
            <Button type="submit" disabled={busy}>
              <Plus size={14} />
              Receive stock
            </Button>
          </form>
        </SheetContent>
      </Sheet>

      <Sheet open={wasteTarget !== null} onOpenChange={(open) => !open && setWasteTarget(null)}>
        <SheetContent side={sheetSide} className="stock-sheet">
          <SheetHeader>
            <SheetTitle>Record waste</SheetTitle>
          </SheetHeader>
          <form className="form-fields stock-sheet-body" onSubmit={submitWaste}>
            <Field label="Product">
              <Select
                value={wasteTarget?.id ?? ""}
                onValueChange={(value) =>
                  setWasteTarget(data.drinks.find((drink) => drink.id === value) ?? null)
                }
              >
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
            <Field label={`Quantity · ${wasteTarget?.keg ? "ml" : wasteTarget?.unit || "units"}`}>
              <Input
                type="number"
                min="0.1"
                step="0.1"
                required
                value={wasteQuantity}
                onChange={(event) => setWasteQuantity(event.target.value)}
              />
            </Field>
            <Field label="Reason (required)">
              <Input
                required
                maxLength={120}
                placeholder="Spill, breakage, expiry…"
                value={wasteNote}
                onChange={(event) => setWasteNote(event.target.value)}
              />
            </Field>
            <Button type="submit" variant="outline" disabled={busy}>
              <X size={14} />
              Record stock loss
            </Button>
          </form>
        </SheetContent>
      </Sheet>

      <Sheet open={countOpen} onOpenChange={setCountOpen}>
        <SheetContent side={sheetSide} className="stock-sheet">
          <SheetHeader>
            <SheetTitle>Count the shelf</SheetTitle>
          </SheetHeader>
          <form className="form-fields stock-sheet-body" onSubmit={submitTake}>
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
        </SheetContent>
      </Sheet>

      <Dialog open={removeTarget !== null} onOpenChange={(open) => !open && setRemoveTarget(null)}>
        <DialogContent className="max-w-sm">
          <DialogHeader>
            <DialogTitle>Remove {removeTarget?.name}?</DialogTitle>
          </DialogHeader>
          <p className="supporting-copy">
            It disappears from the Counter and this stock list. Past sales stay in History.
          </p>
          <DialogFooter>
            <Button type="button" variant="outline" onClick={() => setRemoveTarget(null)}>
              Cancel
            </Button>
            <Button
              type="button"
              variant="destructive"
              disabled={busy}
              onClick={() => void submitRemove()}
            >
              <Trash2 size={14} />
              Remove product
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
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
  onError = () => undefined,
  onSave,
}: {
  drink: Drink | null;
  busy: boolean;
  onCancel: () => void;
  onError?: (message: string) => void;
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
      noValidate
      onInput={() => onError("")}
      onSubmit={(event) => {
        event.preventDefault();
        const form = event.currentTarget;
        const invalid = Array.from(form.querySelectorAll<HTMLInputElement>("input")).find(
          (field) => !field.validity.valid,
        );
        if (invalid) {
          const label =
            invalid.getAttribute("aria-label") ??
            invalid.closest(".form-field")?.querySelector("label")?.textContent?.trim() ??
            "This field";
          const reason = invalid.validity.valueMissing
            ? "is required"
            : invalid.validity.rangeUnderflow
              ? `must be at least ${invalid.min}`
              : invalid.validity.rangeOverflow
                ? `must be no more than ${invalid.max}`
                : "has an invalid value";
          onError(`${label} ${reason}.`);
          // Do not focus an off-screen invalid input: on a phone that opens the
          // keyboard and hides the actual validation message. Scroll instead.
          if (
            document.activeElement instanceof HTMLElement &&
            document.activeElement !== document.body
          ) {
            document.activeElement.blur();
          }
          invalid.scrollIntoView?.({ block: "center" });
          return;
        }
        onError("");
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
            aria-label="Product name"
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
          <span className="field-help">Bottle: toggle to allow half/quarter portions</span>
        </Field>
        {type === "bottle" && (
          <Field label="Divisible (sell half/quarter)">
            <div className="row" style={{ gap: 10, alignItems: "center" }}>
              <Switch checked={divisible} onCheckedChange={(checked) => setDivisible(checked)} />
              <span className="field-help">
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
            aria-label={
              type === "keg"
                ? "Barrel size · ml"
                : type === "goods"
                  ? "Units per pack"
                  : "Bottle size · ml"
            }
            required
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
          <span className="field-help">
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
                    aria-label={`Cup ${index + 1} name`}
                    required
                    maxLength={24}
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
                    aria-label={`Cup ${index + 1} pour · ml`}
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
                    aria-label={`Cup ${index + 1} price · KES`}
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
      <div className="button-row product-form-actions">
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
