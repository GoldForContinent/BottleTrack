import { useCallback, useEffect, useRef, useState, type FormEvent } from "react";
import { useServerFn } from "@tanstack/react-start";
import { Banknote, LoaderCircle, Smartphone, Utensils } from "lucide-react";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import {
  createFoodBatch,
  finishFoodBatch,
  getFoodBatches,
  getFoodReport,
  recordFoodMeal,
  saveFoodProduct,
} from "@/lib/kaunta.food.functions";
import { recordSale } from "@/lib/kaunta.functions";
import {
  FOOD_KIND_LABELS,
  FOOD_KINDS,
  foodKindOf,
  foodPriceWarning,
  foodSettingsOf,
  roastedRawWeight,
  type FoodBatch,
  type FoodDashboard,
  type FoodKind,
  type FoodPreparation,
  type FoodProduct,
  type FoodReport,
  type RoastedSize,
} from "@/lib/kaunta.food";
import type { PendingSale } from "@/lib/kaunta.offline";
import { offlineResultMessage, runOffline } from "@/lib/kaunta.offline.execution";
import { formatKes } from "@/lib/kaunta.rules";
import { nairobiDayBounds, nairobiToday } from "@/lib/kaunta.audit";
import { type Dashboard, EmptyNote, Field } from "./shared";

function errorMessage(reason: unknown, fallback: string): string {
  return reason instanceof Error ? reason.message : fallback;
}

function useFoodDashboard(data: Dashboard, enabled = true) {
  const getBatchesFn = useServerFn(getFoodBatches);
  const barId = data.bar?.id;
  const [food, setFood] = useState<FoodDashboard>({
    batches: [],
    products: [],
    legacyFood: [],
    plateSuggestions: {},
  });
  const [loading, setLoading] = useState(enabled);
  const [error, setError] = useState("");
  const reload = useCallback(async () => {
    if (!enabled || !barId) return;
    setLoading(true);
    setError("");
    try {
      const result = await getBatchesFn({ data: { barId } });
      setFood(result);
    } catch (reason) {
      setError(errorMessage(reason, "Could not load food batches."));
    } finally {
      setLoading(false);
    }
  }, [barId, enabled, getBatchesFn]);
  useEffect(() => {
    if (enabled) void reload();
  }, [enabled, reload]);
  return { food, loading, error, reload };
}

function openBatchFor(batches: FoodBatch[], productId: string): FoodBatch | undefined {
  return batches
    .filter(
      (batch) => batch.product_id === productId && batch.status === "open" && batch.remaining > 0,
    )
    .sort(
      (first, second) => first.created_at - second.created_at || first.id.localeCompare(second.id),
    )[0];
}

function pieceState(batch: FoodBatch, name: string): Record<string, unknown> | undefined {
  const pieces = batch.details["pieces"];
  if (!Array.isArray(pieces)) return undefined;
  return pieces.find(
    (piece) =>
      piece &&
      typeof piece === "object" &&
      !Array.isArray(piece) &&
      String((piece as Record<string, unknown>)["name"] ?? "").toLowerCase() === name.toLowerCase(),
  ) as Record<string, unknown> | undefined;
}

function pieceAvailable(batch: FoodBatch, name: string): number {
  const piece = pieceState(batch, name);
  if (!piece) return 0;
  return Math.max(
    0,
    Number(piece["count"] ?? 0) -
      Number(piece["sold"] ?? 0) -
      Number(piece["staff_eaten"] ?? 0) -
      Number(piece["owner_eaten"] ?? 0),
  );
}

type WeightDraft = {
  product: FoodProduct;
  batch: FoodBatch;
  kind: "raw" | "roasted";
  setRate: number;
};

export function FoodCounter({
  data,
  shiftOpen,
  onRefresh,
  externalFood,
  externalReload,
}: {
  data: Dashboard;
  shiftOpen: boolean;
  onRefresh: () => Promise<void>;
  externalFood?: FoodDashboard;
  externalReload?: () => Promise<void>;
}) {
  const internal = useFoodDashboard(data, !externalFood);
  const food = externalFood ?? internal.food;
  const reload = externalReload ?? internal.reload;
  const recordSaleFn = useServerFn(recordSale);
  const [payment, setPayment] = useState<"cash" | "mpesa">("cash");
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<{ text: string; kind: "success" | "error" } | null>(null);
  const [weightDraft, setWeightDraft] = useState<WeightDraft | null>(null);
  const [roastedProduct, setRoastedProduct] = useState<FoodProduct | null>(null);
  const [expectedWeight, setExpectedWeight] = useState("1");
  const [actualGrams, setActualGrams] = useState("1000");
  const [rate, setRate] = useState("");
  const currentShift = data.shifts.find(
    (shift) => shift.user_id === data.user.id && shift.close_at === null,
  );
  const products = food.products.length
    ? food.products
    : data.drinks.filter((drink) => foodKindOf(drink) !== null);

  async function record(
    product: FoodProduct,
    batch: FoodBatch,
    kind: "raw" | "roasted" | "cut" | "piece" | "plate",
    item: string,
    weight?: number,
    pricePerKg?: number,
    expectedWeightKg?: number,
  ): Promise<boolean> {
    if (!shiftOpen || !currentShift) {
      setMessage({ text: "Start a shift first.", kind: "error" });
      return false;
    }
    setBusy(true);
    setMessage(null);
    const sale: PendingSale = {
      drinkId: product.id,
      size: kind,
      quantity: 1,
      ...(weight === undefined ? {} : { weightKg: weight }),
      foodBatchId: batch.id,
      foodSaleKind: kind,
      foodItem: item,
      ...(pricePerKg === undefined ? {} : { foodPricePerKg: pricePerKg }),
      ...(expectedWeightKg === undefined ? {} : { foodExpectedWeightKg: expectedWeightKg }),
      payment,
      customer: "",
      phone: "",
      round: "",
      operationId: crypto.randomUUID(),
      occurredAt: Date.now(),
      shiftId: currentShift.id,
    };
    try {
      const result = await runOffline(data, "sale", sale, recordSaleFn);
      const warning =
        result.status === "synced" &&
        result.result &&
        typeof result.result === "object" &&
        "food_price_warning" in result.result &&
        result.result["food_price_warning"] === true;
      setMessage({
        text: offlineResultMessage(
          result,
          warning
            ? "Sale kept with the price warning. It is recorded in History."
            : `${kind === "raw" ? "Raw" : kind === "roasted" ? "Roasted" : "Food"} sale recorded.`,
        ),
        kind: result.status === "conflict" ? "error" : "success",
      });
      if (result.status === "synced") {
        await Promise.all([onRefresh(), reload()]);
        return true;
      }
      return result.status === "queued";
    } catch (reason) {
      setMessage({ text: errorMessage(reason, "Could not record the food sale."), kind: "error" });
      return false;
    } finally {
      setBusy(false);
    }
  }

  function openWeight(product: FoodProduct, batch: FoodBatch, kind: "raw" | "roasted") {
    const settings = foodSettingsOf(product);
    const referenceRate =
      kind === "raw"
        ? Number(settings.raw_price_per_kg ?? 0)
        : Number(settings.roasted_prices?.["1"] ?? settings.roasted_prices?.["1/2"] ?? 0) /
          (settings.roasted_prices?.["1"] ? 1 : 0.5);
    setWeightDraft({ product, batch, kind, setRate: referenceRate });
    setExpectedWeight("1");
    setActualGrams(kind === "raw" ? "1000" : "250");
    setRate(String(referenceRate || ""));
  }

  async function submitWeight(event: FormEvent) {
    event.preventDefault();
    if (!weightDraft) return;
    const grams = Number(actualGrams);
    const weight = grams / 1000;
    const pricePerKg = Number(rate);
    const expectedKg = Number(expectedWeight);
    if (!Number.isFinite(grams) || grams <= 0 || weight !== Math.round(weight * 1000) / 1000) {
      setMessage({ text: "Enter a valid actual weight in grams.", kind: "error" });
      return;
    }
    if (
      !Number.isFinite(expectedKg) ||
      expectedKg <= 0 ||
      expectedKg !== Math.round(expectedKg * 1000) / 1000
    ) {
      setMessage({ text: "Enter a valid expected weight in kilograms.", kind: "error" });
      return;
    }
    if (!Number.isFinite(pricePerKg) || pricePerKg <= 0) {
      setMessage({ text: "Enter a price per kg greater than zero.", kind: "error" });
      return;
    }
    const total = Math.round(weight * pricePerKg);
    if (total < 1) {
      setMessage({ text: "The sale total must be at least KES 1.", kind: "error" });
      return;
    }
    const saved = await record(
      weightDraft.product,
      weightDraft.batch,
      weightDraft.kind,
      weightDraft.kind === "raw" ? "" : "custom",
      weight,
      pricePerKg,
      expectedKg,
    );
    if (saved) {
      setWeightDraft(null);
      setExpectedWeight("1");
      setActualGrams("1000");
      setRate("");
    }
  }

  const warning =
    weightDraft && Number(rate) > 0 && weightDraft.setRate > 0
      ? foodPriceWarning(Number(rate), weightDraft.setRate)
      : false;
  const draftWeight = Number(actualGrams) / 1000;
  const draftTotal = Math.round(draftWeight * Number(rate || 0));

  return (
    <div className="food-counter" aria-label="Food selling">
      <div className="food-payment-row" role="group" aria-label="Food payment method">
        <Button
          type="button"
          variant={payment === "cash" ? "default" : "outline"}
          onClick={() => setPayment("cash")}
        >
          <Banknote size={16} /> Cash
        </Button>
        <Button
          type="button"
          variant={payment === "mpesa" ? "default" : "outline"}
          onClick={() => setPayment("mpesa")}
        >
          <Smartphone size={16} /> M-Pesa
        </Button>
        <span className="metric-note">
          Fixed items add in one tap. Weight entry is only for Raw and Custom.
        </span>
      </div>
      {!shiftOpen && (
        <p className="inline-message error" role="alert">
          Start a shift before selling food.
        </p>
      )}
      {message && (
        <p
          className={`inline-message ${message.kind === "success" ? "success" : "error"}`}
          role="status"
        >
          {message.text}
        </p>
      )}
      {internal.error && !externalFood && <p className="inline-message error">{internal.error}</p>}
      {products.length === 0 ? (
        <EmptyNote>Add a batch-based food product in Food → Setup.</EmptyNote>
      ) : (
        <div className="product-grid food-product-grid">
          {products.map((product) => {
            const kind = foodKindOf(product);
            const batch = kind ? openBatchFor(food.batches, product.id) : undefined;
            const settings = foodSettingsOf(product);
            if (!kind) return null;
            return (
              <section className="food-product-card" key={product.id} aria-label={product.name}>
                <div className="food-product-head">
                  <div>
                    <strong>{product.name}</strong>
                    <span className="metric-note">{FOOD_KIND_LABELS[kind]}</span>
                  </div>
                  <span className="status-chip">
                    {batch ? `${batch.remaining} ${batch.stock_unit} left` : "No open batch"}
                  </span>
                </div>
                {kind === "meat" && (
                  <div className="button-row">
                    <Button
                      type="button"
                      variant="outline"
                      disabled={!batch || !shiftOpen || busy}
                      onClick={() => batch && openWeight(product, batch, "raw")}
                    >
                      Raw · {formatKes(Number(settings.raw_price_per_kg ?? 0))}/kg
                    </Button>
                    <Button
                      type="button"
                      variant="outline"
                      disabled={!batch || !shiftOpen || busy}
                      onClick={() => batch && setRoastedProduct(product)}
                    >
                      Roasted
                    </Button>
                  </div>
                )}
                {kind === "cuts" && (
                  <Button
                    type="button"
                    variant="outline"
                    disabled={!batch || !shiftOpen || busy}
                    onClick={() => batch && record(product, batch, "cut", "cut")}
                  >
                    Add cut · {formatKes(Number(settings.price_per_cut ?? 0))}
                  </Button>
                )}
                {kind === "pieces" && (
                  <div className="button-row">
                    {(settings.pieces ?? []).map((piece) => {
                      const available = batch ? pieceAvailable(batch, piece.name) : 0;
                      return (
                        <Button
                          key={piece.name}
                          type="button"
                          variant="outline"
                          disabled={!batch || available < 1 || !shiftOpen || busy}
                          onClick={() => batch && record(product, batch, "piece", piece.name)}
                        >
                          {piece.name} · {formatKes(piece.price)} {batch ? `(${available})` : ""}
                        </Button>
                      );
                    })}
                  </div>
                )}
                {kind === "plates" && (
                  <Button
                    type="button"
                    variant="outline"
                    disabled={!batch || !shiftOpen || busy}
                    onClick={() => batch && record(product, batch, "plate", "plate")}
                  >
                    Add plate · {formatKes(Number(settings.plate_price ?? 0))}
                  </Button>
                )}
              </section>
            );
          })}
        </div>
      )}
      {busy && (
        <p className="metric-note" role="status">
          <LoaderCircle className="animate-spin" size={14} /> Recording…
        </p>
      )}

      <Dialog
        open={roastedProduct !== null}
        onOpenChange={(open) => !open && setRoastedProduct(null)}
      >
        <DialogContent className="max-w-md">
          <DialogHeader>
            <DialogTitle>Roasted · raw kilograms from stock</DialogTitle>
          </DialogHeader>
          {roastedProduct &&
            (() => {
              const batch = openBatchFor(food.batches, roastedProduct.id);
              const settings = foodSettingsOf(roastedProduct);
              const sizes = Object.entries(settings.roasted_prices ?? {}) as [
                RoastedSize,
                number,
              ][];
              return (
                <div className="portion-picker">
                  {sizes.map(([size, price]) => (
                    <button
                      key={size}
                      type="button"
                      className="portion-option"
                      disabled={!batch || batch.remaining < roastedRawWeight(size)! || busy}
                      onClick={async () => {
                        if (!batch) return;
                        const saved = await record(roastedProduct, batch, "roasted", size);
                        if (saved) setRoastedProduct(null);
                      }}
                    >
                      <span>{size} kg raw stock</span>
                      <strong>{formatKes(price)}</strong>
                    </button>
                  ))}
                  <button
                    type="button"
                    className="portion-option"
                    disabled={!batch || busy}
                    onClick={() => {
                      if (!batch) return;
                      setRoastedProduct(null);
                      openWeight(roastedProduct, batch, "roasted");
                    }}
                  >
                    <span>Custom</span>
                    <strong>Enter raw weight and price</strong>
                  </button>
                </div>
              );
            })()}
        </DialogContent>
      </Dialog>

      <Dialog open={weightDraft !== null} onOpenChange={(open) => !open && setWeightDraft(null)}>
        <DialogContent className="max-w-sm">
          <DialogHeader>
            <DialogTitle>
              {weightDraft?.kind === "raw" ? "Raw meat" : "Custom roasted"} ·{" "}
              {weightDraft?.product.name}
            </DialogTitle>
          </DialogHeader>
          <form className="form-fields" onSubmit={submitWeight}>
            <Field label="Expected weight · kg">
              <Input
                type="number"
                min="0.001"
                step="0.001"
                inputMode="decimal"
                aria-label="Expected food weight kg"
                value={expectedWeight}
                onChange={(event) => setExpectedWeight(event.target.value)}
              />
            </Field>
            <Field label="Actual raw weight · grams">
              <Input
                type="number"
                min="1"
                step="1"
                inputMode="numeric"
                required
                autoFocus
                aria-label="Actual raw weight grams"
                value={actualGrams}
                onChange={(event) => setActualGrams(event.target.value)}
              />
            </Field>
            <Field label="Price per kg · KES">
              <Input
                type="number"
                min="0.01"
                step="0.01"
                inputMode="decimal"
                required
                aria-label="Custom food price per kg"
                value={rate}
                onChange={(event) => setRate(event.target.value)}
              />
            </Field>
            <p className="metric-note">
              Expected weight: {expectedWeight || "—"} kg · Actual: {actualGrams || "—"} g · Total:{" "}
              {formatKes(draftTotal)}
            </p>
            {warning && (
              <p className="inline-message error" role="status">
                Price is more than 10% from the set price. You can keep this entry; it will appear
                in History.
              </p>
            )}
            <DialogFooter>
              <Button type="submit" disabled={busy}>
                {busy ? "Recording…" : "Keep and add sale"}
              </Button>
              <Button type="button" variant="ghost" onClick={() => setWeightDraft(null)}>
                Cancel
              </Button>
            </DialogFooter>
          </form>
        </DialogContent>
      </Dialog>
    </div>
  );
}

function FoodProductForm({
  data,
  open,
  onOpenChange,
  kind,
  product,
  initialName = "",
  onSaved,
}: {
  data: Dashboard;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  kind: FoodKind;
  product: FoodProduct | undefined;
  initialName?: string;
  onSaved: () => Promise<void>;
}) {
  const saveFn = useServerFn(saveFoodProduct);
  const settings = product ? foodSettingsOf(product) : {};
  const [name, setName] = useState("");
  const [rawPrice, setRawPrice] = useState("");
  const [roasted, setRoasted] = useState<Record<string, string>>({});
  const [cutsPerLength, setCutsPerLength] = useState("");
  const [pricePerCut, setPricePerCut] = useState("");
  const [platePrice, setPlatePrice] = useState("");
  const [pieces, setPieces] = useState<{ name: string; price: string }[]>([]);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState("");
  const [queued, setQueued] = useState(false);
  const currentShift = data.shifts.find(
    (shift) => shift.user_id === data.user.id && shift.close_at === null,
  );

  useEffect(() => {
    if (!open) return;
    setQueued(false);
    setName(product?.name ?? initialName);
    setRawPrice(String(settings.raw_price_per_kg ?? ""));
    setRoasted(
      Object.fromEntries(
        Object.entries(settings.roasted_prices ?? {}).map(([key, value]) => [key, String(value)]),
      ),
    );
    setCutsPerLength(String(settings.cuts_per_length ?? ""));
    setPricePerCut(String(settings.price_per_cut ?? ""));
    setPlatePrice(String(settings.plate_price ?? ""));
    setPieces(
      (settings.pieces ?? []).map((piece) => ({ name: piece.name, price: String(piece.price) })),
    );
    setMessage("");
    // The form is deliberately reset only when its dialog/product changes.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, product?.id, kind, initialName]);

  async function submit(event: FormEvent) {
    event.preventDefault();
    setBusy(true);
    setMessage("");
    try {
      let foodSettings: Record<string, unknown>;
      if (kind === "meat") {
        const roastedPrices = Object.fromEntries(
          Object.entries(roasted)
            .filter(([, value]) => value.trim() !== "")
            .map(([key, value]) => [key, Number(value)]),
        );
        foodSettings = { raw_price_per_kg: Number(rawPrice), roasted_prices: roastedPrices };
      } else if (kind === "cuts") {
        foodSettings = {
          cuts_per_length: Number(cutsPerLength),
          price_per_cut: Number(pricePerCut),
        };
      } else if (kind === "plates") {
        foodSettings = { plate_price: Number(platePrice) };
      } else {
        foodSettings = {
          pieces: pieces.map((piece) => ({ name: piece.name.trim(), price: Number(piece.price) })),
        };
      }
      const result = await runOffline(
        data,
        "food_product_save",
        {
          name: name.trim(),
          foodKind: kind,
          settings: foodSettings,
          productId: product?.id,
          reason: product ? "Batch food product settings updated" : "New batch food product",
          operationId: crypto.randomUUID(),
          occurredAt: Date.now(),
          shiftId: currentShift?.id,
        },
        saveFn,
      );
      if (result.status === "conflict") {
        setMessage(offlineResultMessage(result, "Saved."));
        return;
      }
      if (result.status === "queued") {
        setQueued(true);
        setMessage(offlineResultMessage(result, "Saved."));
        await onSaved();
        return;
      }
      await onSaved();
      onOpenChange(false);
    } catch (reason) {
      setMessage(errorMessage(reason, "Could not save the food product."));
    } finally {
      setBusy(false);
    }
  }

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-w-lg">
        <DialogHeader>
          <DialogTitle>
            {product ? "Edit" : "New"} · {FOOD_KIND_LABELS[kind]}
          </DialogTitle>
        </DialogHeader>
        <form className="form-fields" onSubmit={submit}>
          <Field label="Product name">
            <Input required value={name} onChange={(event) => setName(event.target.value)} />
          </Field>
          {kind === "meat" && (
            <>
              <Field label="Raw price per kg · KES">
                <Input
                  required
                  type="number"
                  min="0.01"
                  step="0.01"
                  value={rawPrice}
                  onChange={(event) => setRawPrice(event.target.value)}
                />
              </Field>
              <p className="metric-note">
                Fixed roasted labels are raw kilograms taken from raw stock. There is no conversion
                factor.
              </p>
              {(["1/4", "1/2", "1", "3/4"] as const).map((size) => (
                <Field
                  key={size}
                  label={`Roasted ${size} kg raw stock · KES ${size === "3/4" ? "(optional)" : ""}`}
                >
                  <Input
                    type="number"
                    min="0.01"
                    step="0.01"
                    required={size !== "3/4"}
                    value={roasted[size] ?? ""}
                    onChange={(event) =>
                      setRoasted((current) => ({ ...current, [size]: event.target.value }))
                    }
                  />
                </Field>
              ))}
            </>
          )}
          {kind === "cuts" && (
            <div className="form-grid">
              <Field label="Cuts per length">
                <Input
                  required
                  type="number"
                  min="1"
                  step="1"
                  value={cutsPerLength}
                  onChange={(event) => setCutsPerLength(event.target.value)}
                />
              </Field>
              <Field label="Price per cut · KES">
                <Input
                  required
                  type="number"
                  min="1"
                  step="1"
                  value={pricePerCut}
                  onChange={(event) => setPricePerCut(event.target.value)}
                />
              </Field>
            </div>
          )}
          {kind === "plates" && (
            <Field label="Price per plate · KES">
              <Input
                required
                type="number"
                min="1"
                step="1"
                value={platePrice}
                onChange={(event) => setPlatePrice(event.target.value)}
              />
            </Field>
          )}
          {kind === "pieces" && (
            <div className="form-fields">
              {pieces.map((piece, index) => (
                <div className="form-grid" key={index}>
                  <Field label={`Piece ${index + 1} name`}>
                    <Input
                      required
                      value={piece.name}
                      onChange={(event) =>
                        setPieces((current) =>
                          current.map((item, i) =>
                            i === index ? { ...item, name: event.target.value } : item,
                          ),
                        )
                      }
                    />
                  </Field>
                  <Field label="Price · KES">
                    <Input
                      required
                      type="number"
                      min="1"
                      step="1"
                      value={piece.price}
                      onChange={(event) =>
                        setPieces((current) =>
                          current.map((item, i) =>
                            i === index ? { ...item, price: event.target.value } : item,
                          ),
                        )
                      }
                    />
                  </Field>
                  <Button
                    type="button"
                    variant="ghost"
                    onClick={() => setPieces((current) => current.filter((_, i) => i !== index))}
                  >
                    Remove
                  </Button>
                </div>
              ))}
              <Button
                type="button"
                variant="outline"
                onClick={() => setPieces((current) => [...current, { name: "", price: "" }])}
              >
                Add named piece
              </Button>
            </div>
          )}
          {message && (
            <p className="inline-message error" role="alert">
              {message}
            </p>
          )}
          <DialogFooter>
            <Button type="submit" disabled={busy || queued}>
              {busy ? "Saving…" : queued ? "Saved on device" : "Save product"}
            </Button>
            <Button type="button" variant="ghost" onClick={() => onOpenChange(false)}>
              {queued ? "Done" : "Cancel"}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}

function FoodBatchForm({
  data,
  product,
  productOptions,
  onProductChange,
  food,
  open,
  onOpenChange,
  onSaved,
}: {
  data: Dashboard;
  product: FoodProduct | null;
  productOptions: FoodProduct[];
  onProductChange: (product: FoodProduct | null) => void;
  food: FoodDashboard;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onSaved: () => Promise<void>;
}) {
  const createFn = useServerFn(createFoodBatch);
  const [quantity, setQuantity] = useState("");
  const [cost, setCost] = useState("");
  const [expected, setExpected] = useState("");
  const [who, setWho] = useState(data.profile.full_name ?? "");
  const [preparations, setPreparations] = useState<FoodPreparation[]>([]);
  const [counts, setCounts] = useState<Record<string, string>>({});
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState("");
  const [queued, setQueued] = useState(false);
  const currentShift = data.shifts.find(
    (shift) => shift.user_id === data.user.id && shift.close_at === null,
  );
  const kind = foodKindOf(product ?? undefined) ?? "meat";
  const settings = foodSettingsOf(product ?? undefined);

  useEffect(() => {
    if (!open || !product) return;
    setQueued(false);
    setQuantity("");
    setCost("");
    setWho(data.profile.full_name ?? "");
    setPreparations([]);
    setCounts(Object.fromEntries((settings.pieces ?? []).map((piece) => [piece.name, "0"])));
    const suggestion = food.plateSuggestions[product?.id ?? ""];
    setExpected(kind === "plates" ? (suggestion === undefined ? "" : String(suggestion)) : "");
    setMessage("");
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, product?.id]);

  async function submit(event: FormEvent) {
    event.preventDefault();
    if (!product) return;
    setBusy(true);
    setMessage("");
    try {
      const details =
        kind === "pieces"
          ? {
              pieces: (settings.pieces ?? []).map((piece) => ({
                name: piece.name,
                price: piece.price,
                count: Number(counts[piece.name] ?? 0),
              })),
            }
          : {};
      const pieceQuantity = (settings.pieces ?? []).reduce(
        (sum, piece) => sum + Number(counts[piece.name] ?? 0),
        0,
      );
      if (kind === "pieces" && (!Number.isFinite(pieceQuantity) || pieceQuantity <= 0)) {
        setMessage("Add at least one named piece before receiving the batch.");
        return;
      }
      const result = await runOffline(
        data,
        "food_batch_create",
        {
          productId: product.id,
          quantity: kind === "pieces" ? pieceQuantity : Number(quantity),
          cost: Number(cost),
          expected: kind === "plates" ? Number(expected) : undefined,
          who: who.trim(),
          details,
          preparations,
          operationId: crypto.randomUUID(),
          occurredAt: Date.now(),
          shiftId: currentShift?.id,
        },
        createFn,
      );
      if (result.status === "conflict") {
        setMessage(offlineResultMessage(result, "Saved."));
        return;
      }
      if (result.status === "queued") {
        setQueued(true);
        setMessage(offlineResultMessage(result, "Saved."));
        await onSaved();
        return;
      }
      await onSaved();
      onOpenChange(false);
    } catch (reason) {
      setMessage(errorMessage(reason, "Could not receive the batch."));
    } finally {
      setBusy(false);
    }
  }

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-w-lg">
        <DialogHeader>
          <DialogTitle>Receive · {product?.name}</DialogTitle>
        </DialogHeader>
        <form className="form-fields" onSubmit={submit}>
          <Field label="Food product">
            <select
              aria-label="Batch food product"
              required
              value={product?.id ?? ""}
              onChange={(event) =>
                onProductChange(
                  productOptions.find((item) => item.id === event.target.value) ?? null,
                )
              }
            >
              <option value="" disabled>
                Choose a product
              </option>
              {productOptions.map((item) => (
                <option key={item.id} value={item.id}>
                  {item.name}
                </option>
              ))}
            </select>
          </Field>
          {kind !== "pieces" && (
            <Field
              label={
                kind === "meat"
                  ? "Kilograms received"
                  : kind === "cuts"
                    ? "Lengths received"
                    : "Quantity cooked"
              }
            >
              <Input
                required
                type="number"
                min="0.001"
                step={kind === "meat" || kind === "plates" ? "0.001" : "1"}
                value={quantity}
                onChange={(event) => setQuantity(event.target.value)}
              />
            </Field>
          )}
          {kind === "pieces" && (
            <p className="metric-note">
              The batch quantity is the sum of the named piece counts below.
            </p>
          )}
          <Field label="Batch cost · KES (purchase only; ingredients are separate)">
            <Input
              required
              type="number"
              min="0"
              step="0.01"
              value={cost}
              onChange={(event) => setCost(event.target.value)}
            />
          </Field>
          <Field label="Who received it">
            <Input required value={who} onChange={(event) => setWho(event.target.value)} />
          </Field>
          {kind === "plates" && (
            <Field label="Expected plates">
              <Input
                required
                type="number"
                min="1"
                step="1"
                value={expected}
                onChange={(event) => setExpected(event.target.value)}
              />
              <span className="metric-note">
                {food.plateSuggestions[product?.id ?? ""] === undefined
                  ? "Owner estimate — fewer than three finished batches."
                  : "Average of the last three finished batches; you can change it."}
              </span>
            </Field>
          )}
          {kind === "pieces" &&
            (settings.pieces ?? []).map((piece) => (
              <Field
                key={piece.name}
                label={`${piece.name} count · ${formatKes(piece.price)} each`}
              >
                <Input
                  required
                  type="number"
                  min="0"
                  step="1"
                  value={counts[piece.name] ?? "0"}
                  onChange={(event) =>
                    setCounts((current) => ({ ...current, [piece.name]: event.target.value }))
                  }
                />
              </Field>
            ))}
          <Field label="Optional preparation">
            <div className="button-row">
              {(["choma", "wet_fry", "dry_fry"] as FoodPreparation[]).map((choice) => (
                <label key={choice}>
                  <input
                    type="checkbox"
                    checked={preparations.includes(choice)}
                    onChange={(event) =>
                      setPreparations((current) =>
                        event.target.checked
                          ? [...current, choice]
                          : current.filter((item) => item !== choice),
                      )
                    }
                  />{" "}
                  {choice.replace("_", " ")}
                </label>
              ))}
            </div>
          </Field>
          {message && (
            <p className="inline-message error" role="alert">
              {message}
            </p>
          )}
          <DialogFooter>
            <Button type="submit" disabled={busy || queued}>
              {busy ? "Saving…" : queued ? "Saved on device" : "Receive batch"}
            </Button>
            <Button type="button" variant="ghost" onClick={() => onOpenChange(false)}>
              {queued ? "Done" : "Cancel"}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}

function FinishBatchDialog({
  data,
  batch,
  open,
  onOpenChange,
  onSaved,
}: {
  data: Dashboard;
  batch: FoodBatch | null;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onSaved: () => Promise<void>;
}) {
  const finishFn = useServerFn(finishFoodBatch);
  const [leftOver, setLeftOver] = useState("");
  const [spoiled, setSpoiled] = useState("0");
  const [carryForward, setCarryForward] = useState("");
  const [expectedMoney, setExpectedMoney] = useState("");
  const [busy, setBusy] = useState(false);
  const submitLock = useRef(false);
  const [message, setMessage] = useState("");
  const [finishedValue, setFinishedValue] = useState<Record<string, unknown> | null>(null);
  const [queued, setQueued] = useState(false);
  const inputLocked = finishedValue !== null || queued;
  const currentShift = data.shifts.find(
    (shift) => shift.user_id === data.user.id && shift.close_at === null,
  );
  useEffect(() => {
    if (!open || !batch) return;
    setFinishedValue(null);
    setQueued(false);
    setLeftOver(String(batch.remaining));
    setSpoiled("0");
    setCarryForward(String(batch.remaining));
    setExpectedMoney("");
    setMessage("");
    // Reset only for a newly selected batch, not whenever a refresh returns a
    // new object for the same batch while the operator is editing a draft.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, batch?.id]);
  async function submit(event: FormEvent) {
    event.preventDefault();
    if (!batch || submitLock.current || busy || finishedValue !== null || queued) return;
    submitLock.current = true;
    setBusy(true);
    setMessage("");
    try {
      const result = await runOffline(
        data,
        "food_batch_finish",
        {
          batchId: batch.id,
          finishing: {
            leftOver: Number(leftOver),
            spoiled: Number(spoiled),
            carryForward: Number(carryForward),
            ...(expectedMoney.trim() ? { expectedMoney: Number(expectedMoney) } : {}),
          },
          operationId: crypto.randomUUID(),
          occurredAt: Date.now(),
          shiftId: currentShift?.id,
        },
        finishFn,
      );
      if (result.status === "conflict") {
        setMessage(offlineResultMessage(result, "Saved."));
        return;
      }
      if (result.status === "queued") {
        setQueued(true);
        setMessage(offlineResultMessage(result, "Finished."));
        await onSaved();
        return;
      }
      const value =
        result.result && typeof result.result === "object"
          ? (result.result as Record<string, unknown>)
          : {};
      setFinishedValue(value);
      setMessage(`Finished. Unexplained: ${value["unexplained"] ?? "—"} ${batch.stock_unit}.`);
      await onSaved();
    } catch (reason) {
      setMessage(errorMessage(reason, "Could not finish the batch."));
    } finally {
      submitLock.current = false;
      setBusy(false);
    }
  }
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-w-md">
        <DialogHeader>
          <DialogTitle>Finish · {batch?.id}</DialogTitle>
        </DialogHeader>
        <form className="form-fields" onSubmit={submit}>
          <p className="metric-note">
            Sold: {batch?.sold} {batch?.stock_unit} · Staff eaten: {batch?.staff_eaten} · Owner
            eaten: {batch?.owner_eaten}. Sales and meals are already recorded.
          </p>
          <Field label={`Left over · ${batch?.stock_unit ?? "quantity"}`}>
            <Input
              required
              type="number"
              min="0"
              step="0.001"
              value={leftOver}
              disabled={inputLocked}
              onChange={(event) => {
                setLeftOver(event.target.value);
                setCarryForward(event.target.value);
              }}
            />
          </Field>
          <Field label="Spoiled">
            <Input
              required
              type="number"
              min="0"
              step="0.001"
              value={spoiled}
              disabled={inputLocked}
              onChange={(event) => setSpoiled(event.target.value)}
            />
            <span className="metric-note">Left over excludes spoiled stock.</span>
          </Field>
          <Field label="Carry forward">
            <Input
              required
              type="number"
              min="0"
              step="0.001"
              value={carryForward}
              disabled={inputLocked}
              onChange={(event) => setCarryForward(event.target.value)}
            />
            <span className="metric-note">Any leftover not carried forward is written off.</span>
          </Field>
          <Field label="Expected money · KES (optional)">
            <Input
              type="number"
              min="0"
              step="0.01"
              value={expectedMoney}
              disabled={inputLocked}
              onChange={(event) => setExpectedMoney(event.target.value)}
            />
          </Field>
          {finishedValue && (
            <div className="food-finish-summary" aria-label="Finished batch reconciliation">
              <strong>Finished reconciliation</strong>
              <span>
                Sold: {String(finishedValue["sold"] ?? "—")} {batch?.stock_unit}
              </span>
              <span>
                Left over: {String(finishedValue["left_over"] ?? "—")} · Spoiled:{" "}
                {String(finishedValue["spoiled"] ?? "—")}
              </span>
              <span>
                Staff: {String(finishedValue["staff_eaten"] ?? "—")} · Owner:{" "}
                {String(finishedValue["owner_eaten"] ?? "—")}
              </span>
              <span>
                Unexplained: {String(finishedValue["unexplained"] ?? "—")} · Carry forward:{" "}
                {String(finishedValue["carry_forward"] ?? "—")}
              </span>
              <span>
                Expected: {formatKes(Number(finishedValue["expected_money"] ?? 0))} · Actual:{" "}
                {formatKes(Number(finishedValue["actual_money"] ?? 0))} · Difference:{" "}
                {formatKes(Number(finishedValue["difference"] ?? 0))}
              </span>
            </div>
          )}
          {message && (
            <p className="inline-message" role="status">
              {message}
            </p>
          )}
          <DialogFooter>
            <Button type="submit" disabled={busy || finishedValue !== null || queued}>
              {busy
                ? "Finishing…"
                : finishedValue
                  ? "Finished"
                  : queued
                    ? "Saved on device"
                    : "Finish batch"}
            </Button>
            <Button type="button" variant="ghost" onClick={() => onOpenChange(false)}>
              {finishedValue || queued ? "Done" : "Cancel"}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}

function MealDialog({
  data,
  batch,
  mealType,
  open,
  onOpenChange,
  onSaved,
}: {
  data: Dashboard;
  batch: FoodBatch | null;
  mealType: "staff" | "owner";
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onSaved: () => Promise<void>;
}) {
  const mealFn = useServerFn(recordFoodMeal);
  const [personName, setPersonName] = useState("");
  const [quantity, setQuantity] = useState("1");
  const [item, setItem] = useState("");
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState("");
  const [queued, setQueued] = useState(false);
  const currentShift = data.shifts.find(
    (shift) => shift.user_id === data.user.id && shift.close_at === null,
  );
  useEffect(() => {
    if (!open) return;
    setQueued(false);
    setPersonName("");
    setQuantity("1");
    setItem("");
    setMessage("");
  }, [open, batch?.id, mealType]);
  async function submit(event: FormEvent) {
    event.preventDefault();
    if (!batch) return;
    setBusy(true);
    setMessage("");
    try {
      const result = await runOffline(
        data,
        "food_meal",
        {
          batchId: batch.id,
          mealType,
          personName: personName.trim(),
          quantity: Number(quantity),
          item,
          operationId: crypto.randomUUID(),
          occurredAt: Date.now(),
          shiftId: currentShift?.id,
        },
        mealFn,
      );
      if (result.status === "conflict") {
        setMessage(offlineResultMessage(result, "Saved."));
        return;
      }
      if (result.status === "queued") {
        setQueued(true);
        setMessage(offlineResultMessage(result, "Saved."));
        await onSaved();
        return;
      }
      await onSaved();
      onOpenChange(false);
    } catch (reason) {
      setMessage(errorMessage(reason, "Could not record the meal."));
    } finally {
      setBusy(false);
    }
  }
  const pieces = batch?.details["pieces"];
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-w-sm">
        <DialogHeader>
          <DialogTitle>
            {mealType === "staff" ? "Staff meal" : "Owner meal"} · {batch?.id}
          </DialogTitle>
        </DialogHeader>
        <form className="form-fields" onSubmit={submit}>
          <p className="metric-note">
            {mealType === "staff"
              ? "Cost counts as a bar expense, not a cash sale."
              : "Cost counts under Owner takings at cost — not an expense and not a cash take."}
          </p>
          <Field label="Name">
            <Input
              required
              value={personName}
              onChange={(event) => setPersonName(event.target.value)}
            />
          </Field>
          <Field label={`Quantity · ${batch?.stock_unit ?? "unit"}`}>
            <Input
              required
              type="number"
              min="0.001"
              step={batch?.stock_unit === "kg" ? "0.001" : "1"}
              value={quantity}
              onChange={(event) => setQuantity(event.target.value)}
            />
          </Field>
          {batch?.food_kind === "pieces" && Array.isArray(pieces) && (
            <Field label="Named piece">
              <select required value={item} onChange={(event) => setItem(event.target.value)}>
                <option value="">Choose piece</option>
                {pieces.map((piece) => (
                  <option
                    key={String((piece as Record<string, unknown>)["name"])}
                    value={String((piece as Record<string, unknown>)["name"])}
                  >
                    {String((piece as Record<string, unknown>)["name"])}
                  </option>
                ))}
              </select>
            </Field>
          )}
          {message && (
            <p className="inline-message error" role="alert">
              {message}
            </p>
          )}
          <DialogFooter>
            <Button type="submit" disabled={busy || queued}>
              {busy ? "Recording…" : queued ? "Saved on device" : "Record meal"}
            </Button>
            <Button type="button" variant="ghost" onClick={() => onOpenChange(false)}>
              {queued ? "Done" : "Cancel"}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}

export function FoodView({
  data,
  role,
  onRefresh,
}: {
  data: Dashboard;
  role: "owner" | "staff";
  onRefresh: () => Promise<void>;
}) {
  const { food, loading, error, reload } = useFoodDashboard(data);
  const reportFn = useServerFn(getFoodReport);
  const [section, setSection] = useState<"sell" | "batches" | "setup" | "redo">("sell");
  const foodSections: readonly ("sell" | "batches" | "setup" | "redo")[] = [
    "sell",
    "batches",
    ...(role === "owner" ? (["setup", "redo"] as const) : []),
  ];
  const [setupOpen, setSetupOpen] = useState(false);
  const [setupKind, setSetupKind] = useState<FoodKind>("meat");
  const [setupProduct, setSetupProduct] = useState<FoodProduct | undefined>();
  const [setupName, setSetupName] = useState("");
  const [batchProduct, setBatchProduct] = useState<FoodProduct | null>(null);
  const [batchOpen, setBatchOpen] = useState(false);
  const [finishBatch, setFinishBatch] = useState<FoodBatch | null>(null);
  const [finishOpen, setFinishOpen] = useState(false);
  const [mealBatch, setMealBatch] = useState<FoodBatch | null>(null);
  const [mealType, setMealType] = useState<"staff" | "owner">("staff");
  const [mealOpen, setMealOpen] = useState(false);
  const [reportDay, setReportDay] = useState(() => nairobiToday());
  const reportBounds = nairobiDayBounds(reportDay);
  const reportFrom = reportBounds?.from ?? 0;
  const reportUntil = reportBounds?.until ?? 0;
  const [report, setReport] = useState<FoodReport | null>(null);
  const [reportError, setReportError] = useState("");

  const refreshAll = useCallback(async () => {
    await Promise.all([reload(), onRefresh()]);
  }, [reload, onRefresh]);
  const loadReport = useCallback(async () => {
    if (role !== "owner" || !data.bar?.id) return;
    setReportError("");
    if (!reportFrom || !reportUntil) {
      setReportError("Choose a valid report day.");
      return;
    }
    try {
      setReport(
        await reportFn({ data: { barId: data.bar.id, from: reportFrom, until: reportUntil } }),
      );
    } catch (reason) {
      setReportError(errorMessage(reason, "Could not load the food report."));
    }
  }, [data.bar?.id, reportFrom, reportUntil, reportFn, role]);
  useEffect(() => {
    if (role === "owner") void loadReport();
  }, [loadReport, role]);

  function openSetup(kind: FoodKind, product?: FoodProduct, name = "") {
    setSetupKind(kind);
    setSetupProduct(product);
    setSetupName(name);
    setSetupOpen(true);
  }
  function openMeal(batch: FoodBatch, type: "staff" | "owner") {
    setMealBatch(batch);
    setMealType(type);
    setMealOpen(true);
  }

  return (
    <div className="food-view">
      <div className="stock-head">
        <div>
          <h2>
            <Utensils size={20} /> Food
          </h2>
          <p className="metric-note">
            Phone-first batches, raw/roasted meat, cuts, named pieces and plates.
          </p>
        </div>
      </div>
      <div className="stock-tabs" role="tablist" aria-label="Food sections">
        {foodSections.map((item) => (
          <button
            key={item}
            type="button"
            role="tab"
            aria-selected={section === item}
            className={`counter-tab${section === item ? " active" : ""}`}
            onClick={() => setSection(item)}
          >
            {item === "sell"
              ? "Sell"
              : item === "batches"
                ? "Batches"
                : item === "setup"
                  ? "Setup"
                  : "Redo old food"}
          </button>
        ))}
      </div>
      {loading && (
        <p className="metric-note" role="status">
          Loading food batches…
        </p>
      )}
      {error && (
        <p className="inline-message error" role="alert">
          {error}
        </p>
      )}
      {section === "sell" && (
        <FoodCounter
          data={data}
          shiftOpen={data.shifts.some(
            (shift) => shift.user_id === data.user.id && shift.close_at === null,
          )}
          onRefresh={onRefresh}
          externalFood={food}
          externalReload={reload}
        />
      )}
      {section === "batches" && (
        <div className="food-batch-list">
          <div className="button-row">
            <Button
              type="button"
              onClick={() => {
                setBatchProduct(food.products[0] ?? null);
                setBatchOpen(true);
              }}
              disabled={!food.products.length}
            >
              Receive a batch
            </Button>
          </div>
          {food.batches.length === 0 ? (
            <EmptyNote>
              No batch-based food batches yet. Old food items are only in the owner redo list.
            </EmptyNote>
          ) : (
            food.batches.map((batch) => {
              const product =
                food.products.find((item) => item.id === batch.product_id) ??
                data.drinks.find((item) => item.id === batch.product_id);
              return (
                <section className="food-batch-card" key={batch.id}>
                  <div className="food-product-head">
                    <div>
                      <strong>{product?.name ?? batch.product_id}</strong>
                      <span className="metric-note">
                        {FOOD_KIND_LABELS[batch.food_kind]} · {batch.status} · {batch.who} ·{" "}
                        {new Date(batch.created_at).toLocaleString()}
                      </span>
                    </div>
                    <span className="status-chip">
                      {batch.remaining} {batch.stock_unit} left
                    </span>
                  </div>
                  <p>
                    Received {batch.quantity} {batch.unit} · expected {batch.expected}{" "}
                    {batch.stock_unit} · cost {formatKes(batch.cost)} · unit cost{" "}
                    {formatKes(batch.unit_cost)}
                  </p>
                  <p className="metric-note">
                    Sold {batch.sold} · left {batch.left_over} · spoiled {batch.spoiled} ·
                    unexplained {batch.unexplained}{" "}
                    {batch.status === "finished"
                      ? `· expected ${formatKes(batch.expected_money)} · actual ${formatKes(batch.actual_money)} · difference ${formatKes(batch.difference)}`
                      : ""}
                  </p>
                  {batch.preparations.length > 0 && (
                    <p className="metric-note">
                      Preparation: {batch.preparations.join(", ").replaceAll("_", " ")}
                    </p>
                  )}
                  {batch.status === "open" && (
                    <div className="button-row">
                      <Button
                        type="button"
                        variant="outline"
                        onClick={() => {
                          setFinishBatch(batch);
                          setFinishOpen(true);
                        }}
                      >
                        Finish
                      </Button>
                      <Button
                        type="button"
                        variant="ghost"
                        onClick={() => openMeal(batch, "staff")}
                      >
                        Staff meal
                      </Button>
                      {role === "owner" && (
                        <Button
                          type="button"
                          variant="ghost"
                          onClick={() => openMeal(batch, "owner")}
                        >
                          Owner meal
                        </Button>
                      )}
                    </div>
                  )}
                </section>
              );
            })
          )}
        </div>
      )}
      {section === "setup" && (
        <div className="food-setup-list">
          {role !== "owner" ? (
            <EmptyNote>Only the owner can change food prices and product settings.</EmptyNote>
          ) : (
            <>
              <div className="button-row">
                {FOOD_KINDS.map((kind) => (
                  <Button
                    key={kind}
                    type="button"
                    variant="outline"
                    onClick={() => openSetup(kind)}
                  >
                    {FOOD_KIND_LABELS[kind]}
                  </Button>
                ))}
              </div>
              {food.products.map((product) => {
                const kind = foodKindOf(product);
                return kind ? (
                  <div className="data-row" key={product.id}>
                    <div className="data-row-main">
                      <strong>{product.name}</strong>
                      <span>
                        {FOOD_KIND_LABELS[kind]} · {product.stock_ml} {product.unit} in stock
                      </span>
                    </div>
                    <Button type="button" variant="ghost" onClick={() => openSetup(kind, product)}>
                      Edit prices
                    </Button>
                  </div>
                ) : null;
              })}
            </>
          )}
        </div>
      )}
      {section === "redo" && role === "owner" && (
        <div className="food-redo-list">
          <p className="metric-note">
            Old food sales and unknown historical counts stay unchanged. Redo creates a new
            batch-based product; it does not rewrite history.
          </p>
          {food.legacyFood.length === 0 ? (
            <EmptyNote>No legacy food items to redo.</EmptyNote>
          ) : (
            food.legacyFood.map((product) => (
              <div className="data-row" key={product.id}>
                <div className="data-row-main">
                  <strong>{product.name}</strong>
                  <span>Legacy food · existing sales retained</span>
                </div>
                <Button
                  type="button"
                  variant="outline"
                  onClick={() => openSetup("meat", undefined, `${product.name} (batch)`)}
                >
                  Redo
                </Button>
              </div>
            ))
          )}
        </div>
      )}
      {role === "owner" && section === "sell" && (
        <section className="food-report">
          <div className="button-row">
            <h3>Food sales report</h3>
            <Input
              aria-label="Food report day"
              type="date"
              value={reportDay}
              onChange={(event) => setReportDay(event.target.value)}
            />
            <Button type="button" variant="outline" onClick={() => void loadReport()}>
              Update
            </Button>
          </div>
          {reportError && <p className="inline-message error">{reportError}</p>}
          {report && (
            <div className="metric-grid">
              <div>
                <span>Raw</span>
                <strong>{formatKes(report.raw)}</strong>
              </div>
              <div>
                <span>Roasted</span>
                <strong>{formatKes(report.roasted)}</strong>
              </div>
              <div>
                <span>Raw + roasted and other food</span>
                <strong>{formatKes(report.combined)}</strong>
              </div>
            </div>
          )}
        </section>
      )}
      <FoodProductForm
        data={data}
        open={setupOpen}
        onOpenChange={setSetupOpen}
        kind={setupKind}
        product={setupProduct}
        initialName={setupName}
        onSaved={refreshAll}
      />
      <FoodBatchForm
        data={data}
        product={batchProduct}
        productOptions={food.products}
        onProductChange={setBatchProduct}
        food={food}
        open={batchOpen}
        onOpenChange={setBatchOpen}
        onSaved={refreshAll}
      />
      <FinishBatchDialog
        data={data}
        batch={finishBatch}
        open={finishOpen}
        onOpenChange={setFinishOpen}
        onSaved={refreshAll}
      />
      <MealDialog
        data={data}
        batch={mealBatch}
        mealType={mealType}
        open={mealOpen}
        onOpenChange={setMealOpen}
        onSaved={refreshAll}
      />
    </div>
  );
}
