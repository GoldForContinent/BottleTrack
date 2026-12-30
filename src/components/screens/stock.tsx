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
import {
  formatKes,
  formatStockLabel,
  tryPackStockParts,
  portionOptions,
  productCategory,
  productDescription,
  stockUnits,
} from "@/lib/kaunta.rules";
import { type Dashboard, type Drink, Field, EmptyNote } from "./shared";
import { ProductForm, type ProductValues } from "./product-form";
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
  const [removeReason, setRemoveReason] = useState("");
  const [selectedId, setSelectedId] = useState(data.drinks[0]?.id ?? "");
  const [barrelDrinkId, setBarrelDrinkId] = useState(
    data.drinks.find((drink) => drink.keg === 1)?.id ?? "",
  );
  // Quantity fields are strings so they start blank and can be erased —
  // number state used to snap back to a hardcoded 0 while typing.
  const [quantity, setQuantity] = useState("");
  const [wasteQuantity, setWasteQuantity] = useState("");
  const [wastePacks, setWastePacks] = useState("0");
  const [wastePieces, setWastePieces] = useState("0");
  // Receive panel: choose the actual funding source. Owner-funded stock does
  // not create a Cash or M-Pesa movement; drawer and M-Pesa payments do.
  const [fundingMethod, setFundingMethod] = useState<"drawer" | "mpesa" | "owner">("owner");
  const [paidCost, setPaidCost] = useState("");
  const [foodTotalCost, setFoodTotalCost] = useState("");
  const [barrelQty, setBarrelQty] = useState("");
  const [targetBarrels, setTargetBarrels] = useState(
    String(data.drinks.find((drink) => drink.keg === 1)?.barrels ?? 0),
  );
  const [counts, setCounts] = useState<Record<string, string>>({});
  const [pieceCounts, setPieceCounts] = useState<Record<string, string>>({});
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

  useEffect(() => {
    setWasteQuantity("");
    setWastePacks("0");
    setWastePieces("0");
  }, [wasteTarget?.id]);

  const query = search.trim().toLowerCase();
  const visibleDrinks = query
    ? data.drinks.filter((drink) => drink.name.toLowerCase().includes(query))
    : data.drinks;
  const needsPriceRepair = data.drinks.filter((drink) => portionOptions(drink).length === 0);

  function describeDrink(drink: Drink): string {
    return productDescription(drink);
  }

  function priceLabel(drink: Drink): string {
    const category = productCategory(drink);
    if (category !== "pack" && category !== "food") return formatKes(drink.full_price);
    const options = portionOptions(drink);
    return options.length
      ? options.map((option) => `${formatKes(option.price)} / ${option.label}`).join(" · ")
      : "No sellable price";
  }

  async function submitProduct(input: ProductValues) {
    if (editing?.product_type === "food_batch") {
      setMessage("Batch food products are managed in Food → Setup.", "error");
      return;
    }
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
    if (selected.product_type === "food_batch") {
      setMessage("Receive batch food in Food → Batches.", "error");
      return;
    }
    const category = productCategory(selected);
    const isFood = category === "food";
    const restockQuantity = Number(quantity);
    if (category === "pack" && !tryPackStockParts(selected)) {
      setMessage(`Repair the pieces-inside value for ${selected.name} before restocking.`, "error");
      return;
    }
    if (category === "pack" && (!Number.isInteger(restockQuantity) || restockQuantity < 1)) {
      setMessage("Receive whole packs only — enter a whole number of packs.", "error");
      return;
    }
    if (
      isFood &&
      (!Number.isFinite(restockQuantity) ||
        restockQuantity <= 0 ||
        restockQuantity !== Math.round(restockQuantity * 1000) / 1000)
    ) {
      setMessage("Food restock supports up to 0.001 kg or full-portion equivalents.", "error");
      return;
    }
    const totalPaid = isFood ? Number(foodTotalCost) : 0;
    if (isFood && (!Number.isInteger(totalPaid) || totalPaid < 0)) {
      setMessage("Enter the total food paid as a non-negative whole KES amount.", "error");
      return;
    }
    const fundedAmount = isFood
      ? fundingMethod === "owner"
        ? 0
        : totalPaid
      : fundingMethod === "owner"
        ? 0
        : Math.round(Number(paidCost) || 0);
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
          quantity: restockQuantity,
          note: "",
          operationId: crypto.randomUUID(),
          paidFromDrawer: fundingMethod === "drawer",
          paidCost: fundedAmount,
          funding: fundingMethod,
          ...(isFood ? { totalCost: totalPaid } : {}),
          occurredAt: Date.now(),
          shiftId: currentShift?.id,
        },
        restockFn,
      );
      setQuantity("");
      setFundingMethod("owner");
      setPaidCost("");
      setFoodTotalCost("");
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
    const wasteCategory = productCategory(wasteTarget);
    const isPack = wasteCategory === "pack";
    const isFood = wasteCategory === "food";
    const packs = isPack ? Number(wastePacks) : 0;
    const pieces = isPack ? Number(wastePieces) : 0;
    if (isPack && !tryPackStockParts(wasteTarget)) {
      setMessage(
        `Repair the pieces-inside value for ${wasteTarget.name} before recording waste.`,
        "error",
      );
      return;
    }
    if (
      isPack &&
      (!Number.isInteger(packs) ||
        !Number.isInteger(pieces) ||
        packs < 0 ||
        pieces < 0 ||
        pieces >= wasteTarget.size ||
        packs + pieces <= 0)
    ) {
      setMessage("Enter whole packs and/or loose pieces greater than zero.", "error");
      return;
    }
    const wasteQuantityValue = isPack ? packs + pieces / wasteTarget.size : Number(wasteQuantity);
    if (!Number.isFinite(wasteQuantityValue) || wasteQuantityValue <= 0) {
      setMessage("Enter a quantity greater than zero.", "error");
      return;
    }
    if (isFood && wasteQuantityValue !== Math.round(wasteQuantityValue * 1000) / 1000) {
      setMessage("Food waste supports up to 0.001 kg or full-portion equivalents.", "error");
      return;
    }
    if (!wasteNote.trim()) {
      setMessage("Add a reason for the stock loss.", "error");
      return;
    }
    setBusy(true);
    try {
      const execution = await runOffline(
        data,
        "waste",
        {
          drinkId: wasteTarget.id,
          // The existing waste RPC stores non-keg quantities as pack-equivalents
          // and multiplies by size. Loose pieces therefore remain exact.
          quantity: wasteQuantityValue,
          note: wasteNote,
          ...(isFood ? { reason: wasteNote } : {}),
          operationId: crypto.randomUUID(),
          occurredAt: Date.now(),
          // Preserve the buying-cost snapshot at the moment the loss is
          // recorded. A later sync must not reconstruct it from today's price.
          costSnapshot: wasteTarget,
          ...(currentShift ? { shiftId: currentShift.id } : {}),
        },
        wasteFn,
      );
      setWasteQuantity("");
      setWastePacks("0");
      setWastePieces("0");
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
    const countedEntries: [string, number][] = [];
    for (const drink of data.drinks) {
      if (productCategory(drink) === "pack") {
        const parts = tryPackStockParts(drink);
        if (!parts) {
          setMessage(
            `Repair the pieces-inside value for ${drink.name} before counting it.`,
            "error",
          );
          return;
        }
        const packs = Number(counts[drink.id] ?? parts.packs);
        const pieces = Number(pieceCounts[drink.id] ?? parts.pieces);
        if (
          !Number.isInteger(packs) ||
          !Number.isInteger(pieces) ||
          packs < 0 ||
          pieces < 0 ||
          pieces >= drink.size
        ) {
          setMessage(
            `Count ${drink.name} as whole packs plus fewer loose pieces than a pack.`,
            "error",
          );
          return;
        }
        // SQL stocktakes use pack-equivalent counts and multiply by size when
        // setting stock_ml, so this preserves the exact physical piece count.
        countedEntries.push([drink.id, packs + pieces / drink.size]);
      } else {
        const value = Number(counts[drink.id] ?? stockUnits(drink));
        if (
          productCategory(drink) === "food" &&
          Number.isFinite(value) &&
          value !== Math.round(value * 1000) / 1000
        ) {
          setMessage(`${drink.name} supports food counts up to 0.001 precision.`, "error");
          return;
        }
        countedEntries.push([drink.id, value]);
      }
    }
    if (countedEntries.some(([, value]) => !Number.isFinite(value) || value < 0)) {
      setMessage("Enter valid, non-negative stock counts.", "error");
      return;
    }
    const counted = Object.fromEntries(countedEntries);
    setBusy(true);
    try {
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
    if (!removeReason.trim()) {
      setMessage("Enter a reason for removing this product.", "error");
      return;
    }
    setBusy(true);
    try {
      const execution = await runOffline(
        data,
        "product_remove",
        {
          id: removeTarget.id,
          reason: removeReason.trim(),
          operationId: crypto.randomUUID(),
          occurredAt: Date.now(),
          ...(currentShift ? { shiftId: currentShift.id } : {}),
        },
        removeDrinkFn,
      );
      setRemoveTarget(null);
      setRemoveReason("");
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

      {stockTab === "products" && role === "owner" && needsPriceRepair.length > 0 && (
        <section className="section-block repair-list" aria-labelledby="repair-price-heading">
          <div className="section-head">
            <div>
              <h3 id="repair-price-heading">Needs a sellable price</h3>
              <p>Repair the price without deleting stock or changing sales history.</p>
            </div>
          </div>
          <div className="data-list">
            {needsPriceRepair.map((drink) => (
              <div className="data-row" key={drink.id}>
                <div className="data-row-main">
                  <strong>{drink.name}</strong>
                  <span>{formatStockLabel(drink)} · no sellable price</span>
                </div>
                <Button
                  variant="outline"
                  size="sm"
                  onClick={() => {
                    setEditing(drink);
                    setMessage("");
                    setProductSheetOpen(true);
                  }}
                >
                  Repair price
                </Button>
              </div>
            ))}
          </div>
        </section>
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
              <div
                className={`stock-row${productCategory(drink) === "pack" ? " stock-row-pack" : ""}`}
                key={drink.id}
              >
                <div className="stock-name">
                  <strong>{drink.name}</strong>
                  <span>
                    {describeDrink(drink)}
                    <span className="stock-price-inline"> · {priceLabel(drink)}</span>
                  </span>
                </div>
                <span className="stock-price">{priceLabel(drink)}</span>
                <div className="stock-side">
                  <div className="stock-qty">
                    <strong>{formatStockLabel(drink)}</strong>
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
                            onClick={() => {
                              setRemoveReason("");
                              setRemoveTarget(drink);
                            }}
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
            {editing?.product_type === "food_batch" ? (
              <EmptyNote>
                Batch food products are managed in Food → Setup. Legacy food products keep their
                existing editor.
              </EmptyNote>
            ) : (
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
            )}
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
            setFoodTotalCost("");
          }
        }}
      >
        <SheetContent side={sheetSide} className="stock-sheet">
          <SheetHeader>
            <SheetTitle>Receive stock</SheetTitle>
          </SheetHeader>
          <form className="form-fields stock-sheet-body" onSubmit={submitRestock}>
            <Field label="Product">
              <Select
                value={selected?.id ?? ""}
                onValueChange={(value) => {
                  setSelectedId(value);
                  setFoodTotalCost("");
                }}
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
            <Field
              label={
                selected && productCategory(selected) === "pack"
                  ? "Quantity · full packs"
                  : `Quantity · ${selected?.keg ? "ml" : selected?.unit || "units"}`
              }
            >
              <Input
                type="number"
                min={
                  selected && productCategory(selected) === "pack"
                    ? "1"
                    : selected && productCategory(selected) === "food"
                      ? "0.001"
                      : "0.1"
                }
                step={
                  selected && productCategory(selected) === "pack"
                    ? "1"
                    : selected && productCategory(selected) === "food"
                      ? "0.001"
                      : "0.1"
                }
                required
                value={quantity}
                onChange={(event) => setQuantity(event.target.value)}
              />
              {selected && productCategory(selected) === "pack" && (
                <span className="field-help">
                  Restock in whole packs; loose pieces stay in stock.
                </span>
              )}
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
            {selected && productCategory(selected) === "food" ? (
              <Field label="Total paid for this food stock · KES">
                <Input
                  type="number"
                  min="0"
                  step="1"
                  inputMode="numeric"
                  required
                  aria-label="Total paid for food restock"
                  value={foodTotalCost}
                  onFocus={(event) => event.currentTarget.select()}
                  onChange={(event) => setFoodTotalCost(event.target.value)}
                />
                <span className="field-help">
                  Used for weighted-average cost. Drawer or M-Pesa funding must equal this amount.
                </span>
              </Field>
            ) : (
              fundingMethod !== "owner" && (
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
              )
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
            {wasteTarget && productCategory(wasteTarget) === "pack" ? (
              <div className="wide form-grid pack-stock-inputs">
                <Field label="Full packs wasted">
                  <Input
                    type="number"
                    min="0"
                    step="1"
                    required
                    aria-label="Waste full packs"
                    value={wastePacks}
                    onChange={(event) => setWastePacks(event.target.value)}
                  />
                </Field>
                <Field label="Loose pieces wasted">
                  <Input
                    type="number"
                    min="0"
                    max={String(Math.max(0, wasteTarget.size - 1))}
                    step="1"
                    required
                    aria-label="Waste loose pieces"
                    value={wastePieces}
                    onChange={(event) => setWastePieces(event.target.value)}
                  />
                </Field>
              </div>
            ) : (
              <Field label={`Quantity · ${wasteTarget?.keg ? "ml" : wasteTarget?.unit || "units"}`}>
                <Input
                  type="number"
                  min={wasteTarget && productCategory(wasteTarget) === "food" ? "0.001" : "0.1"}
                  step={wasteTarget && productCategory(wasteTarget) === "food" ? "0.001" : "0.1"}
                  required
                  aria-label="Waste quantity"
                  value={wasteQuantity}
                  onChange={(event) => setWasteQuantity(event.target.value)}
                />
              </Field>
            )}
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
              {data.drinks.map((drink) => {
                const isPack = productCategory(drink) === "pack";
                const parts = isPack ? tryPackStockParts(drink) : null;
                return (
                  <div className="data-row stock-take-row" key={drink.id}>
                    <div className="data-row-main">
                      <strong>{drink.name}</strong>
                      <span>
                        {isPack
                          ? "Count full packs and loose pieces"
                          : drink.keg
                            ? "Count the total ml"
                            : drink.unit || "Count units"}
                      </span>
                    </div>
                    {isPack ? (
                      <div className="stock-take-quantities">
                        <Input
                          aria-label={`Count ${drink.name} full packs`}
                          className="max-w-28"
                          type="number"
                          min="0"
                          step="1"
                          required
                          value={counts[drink.id] ?? String(parts?.packs ?? 0)}
                          onChange={(event) =>
                            setCounts({ ...counts, [drink.id]: event.target.value })
                          }
                        />
                        <Input
                          aria-label={`Count ${drink.name} loose pieces`}
                          className="max-w-28"
                          type="number"
                          min="0"
                          max={String(Math.max(0, drink.size - 1))}
                          step="1"
                          required
                          value={pieceCounts[drink.id] ?? String(parts?.pieces ?? 0)}
                          onChange={(event) =>
                            setPieceCounts({ ...pieceCounts, [drink.id]: event.target.value })
                          }
                        />
                      </div>
                    ) : (
                      <Input
                        aria-label={`Count ${drink.name}`}
                        className="max-w-32"
                        type="number"
                        min="0"
                        step={productCategory(drink) === "food" ? "0.001" : "0.1"}
                        required
                        value={counts[drink.id] ?? String(stockUnits(drink))}
                        onChange={(event) =>
                          setCounts({ ...counts, [drink.id]: event.target.value })
                        }
                      />
                    )}
                  </div>
                );
              })}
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

      <Dialog
        open={removeTarget !== null}
        onOpenChange={(open) => {
          if (!open) {
            setRemoveTarget(null);
            setRemoveReason("");
          }
        }}
      >
        <DialogContent className="max-w-sm">
          <DialogHeader>
            <DialogTitle>Remove {removeTarget?.name}?</DialogTitle>
          </DialogHeader>
          <p className="supporting-copy">
            It disappears from the Counter and this stock list. Past sales stay in History.
          </p>
          <Field label="Reason for removal">
            <Input
              value={removeReason}
              onChange={(event) => setRemoveReason(event.target.value)}
              aria-label="Reason for removal"
              required
              maxLength={300}
              placeholder="For example, duplicate product"
            />
          </Field>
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
