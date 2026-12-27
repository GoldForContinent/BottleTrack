import { useState, type FormEvent } from "react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Switch } from "@/components/ui/switch";
import {
  formatKes,
  tryPackStockParts,
  productCategory,
  stockUnits,
  type FoodMode,
  type ProductCategory,
} from "@/lib/kaunta.rules";
import { type CupOption, type Drink, Field } from "./shared";

export type ProductValues = {
  name: string;
  category: ProductCategory;
  foodMode: FoodMode;
  /** Total paid for opening food stock; derives exact unit cost. */
  foodTotalCost: number;
  /** ml for bottles/kegs, pieces inside for pack items. */
  size: number;
  fullPrice: number;
  halfPrice: number;
  quarterPrice: number;
  /** Always 1 for an enabled pack piece sale; legacy bottle shot size otherwise. */
  shotMl: number;
  shotPrice: number;
  /** Purchase price per bottle, barrel, or full pack. */
  cost: number;
  /** Bottles, active keg ml, or full packs on hand. */
  initialStock: number;
  /** Loose pieces on hand for a pack item. */
  initialPieces: number;
  barrels: number;
  unit: string;
  subUnit: string;
  sellSingle: boolean;
  sellPack: boolean;
  cups: CupOption[];
  divisible: boolean;
  updateStock: boolean;
  /** Required for an existing product so the audit trail explains the edit. */
  reason: string;
};

const typeChoices: { id: ProductCategory; label: string; note: string; later?: boolean }[] = [
  { id: "bottle", label: "Bottle", note: "Full, half, quarter & shots" },
  { id: "keg", label: "Keg", note: "Barrels & cup sizes" },
  { id: "pack", label: "Pack item", note: "Packs & individual pieces" },
  { id: "food", label: "Food", note: "Weight or portions" },
];

function cupsFor(drink: Drink | null): CupOption[] {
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

function foodCupsFor(drink: Drink | null): CupOption[] {
  if (!drink || !Array.isArray(drink.cups)) {
    return [{ label: "Full portion", ml: 1, price: 0 }];
  }
  const values = drink.cups.flatMap((entry) => {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) return [];
    const label = entry["label"];
    const ml = entry["ml"];
    const price = entry["price"];
    if (typeof label !== "string" || typeof ml !== "number" || typeof price !== "number") return [];
    return [
      {
        label,
        ml,
        price,
        ...(entry["customWeight"] === true ? { customWeight: true } : {}),
      },
    ];
  });
  return values.length ? values : [{ label: "Full portion", ml: 1, price: 0 }];
}

function money(value: number): string {
  return formatKes(value);
}

function pieceMoney(value: number): string {
  return `KES ${value.toLocaleString("en-KE", { maximumFractionDigits: 2 })}`;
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
  const category: ProductCategory = drink ? productCategory(drink) : "bottle";
  const originalPack = drink && category === "pack" ? tryPackStockParts(drink) : null;
  const [type, setType] = useState<ProductCategory>(category);
  const [foodMode, setFoodMode] = useState<FoodMode>(
    drink && category === "food" && drink.food_mode === "weight" ? "weight" : "portion",
  );
  const [foodTotalCost, setFoodTotalCost] = useState("");
  const [name, setName] = useState(drink?.name ?? "");
  const [reason, setReason] = useState("");
  const [divisible, setDivisible] = useState(drink ? drink.divisible === 1 : true);
  const [size, setSize] = useState(drink ? String(drink.size) : "750");
  const [fullPrice, setFullPrice] = useState(drink ? String(drink.full_price) : "");
  const [halfPrice, setHalfPrice] = useState(drink ? String(drink.half_price) : "");
  const [quarterPrice, setQuarterPrice] = useState(drink ? String(drink.quarter_price) : "");
  const [shotMl, setShotMl] = useState(drink ? String(drink.shot_ml) : "");
  const [shotPrice, setShotPrice] = useState(drink ? String(drink.shot_price) : "");
  const [cost, setCost] = useState(drink ? String(drink.cost ?? 0) : "");
  const [initialStock, setInitialStock] = useState(() => {
    if (!drink) return "";
    if (category === "pack" && originalPack) return String(originalPack.packs);
    if (category === "keg") {
      return String(Math.max(0, drink.stock_ml - drink.barrels * drink.barrel_ml));
    }
    return String(stockUnits(drink));
  });
  const [initialPieces, setInitialPieces] = useState(
    originalPack ? String(originalPack.pieces) : "0",
  );
  const [stockTouched, setStockTouched] = useState(false);
  const [categoryChangeAccepted, setCategoryChangeAccepted] = useState(false);
  const [barrels, setBarrels] = useState(drink ? String(drink.barrels) : "");
  const [unit, setUnit] = useState(drink?.unit ?? "bottles");
  const [subUnit, setSubUnit] = useState(drink?.sub_unit ?? "piece");
  const [sellSingle, setSellSingle] = useState(
    drink && category === "pack" ? drink.shot_ml === 1 && drink.shot_price > 0 : true,
  );
  const [sellPack, setSellPack] = useState(
    drink && category === "pack" ? drink.full_price > 0 : true,
  );
  const [cups, setCups] = useState<CupOption[]>(
    category === "food" ? foodCupsFor(drink) : cupsFor(drink),
  );

  const numericSize = Number(size);
  const numericCost = Number(cost) || 0;
  const numericPiecePrice = Number(shotPrice) || 0;
  const numericWholePrice = Number(fullPrice) || 0;
  const pieceCost = numericSize > 0 ? numericCost / numericSize : 0;
  const singleRevenue = numericSize > 0 ? numericSize * numericPiecePrice : 0;
  const singleProfit = singleRevenue - numericCost;
  const wholeProfit = numericWholePrice - numericCost;
  const belowCost =
    type === "pack" &&
    ((sellSingle && numericPiecePrice > 0 && numericPiecePrice < pieceCost) ||
      (sellPack && numericWholePrice > 0 && numericWholePrice < numericCost));

  function chooseType(next: ProductCategory) {
    if (next === type) return;
    setType(next);
    setStockTouched(false);
    setCategoryChangeAccepted(false);
    setInitialStock("");
    setInitialPieces("0");
    setFoodTotalCost("");
    if (next === "food") {
      setFoodMode("portion");
      setSize("1");
      setUnit("portion");
      setSubUnit("");
      setFullPrice("");
      setCost("");
      setCups([{ label: "Full portion", ml: 1, price: 0 }]);
    } else if (next === "pack") {
      setSize("20");
      setUnit("pack");
      setSubUnit("piece");
      setSellSingle(true);
      setSellPack(true);
      setFullPrice("");
      setShotPrice("");
      setCost("");
      setCups([]);
    } else if (next === "bottle") {
      setSize("750");
      setUnit("bottles");
      setSubUnit("");
      setFullPrice("");
      setHalfPrice("");
      setQuarterPrice("");
      setShotMl("");
      setShotPrice("");
      setCups([]);
    } else if (next === "keg") {
      setSize("50000");
      setUnit("barrels");
      setSubUnit("");
      setBarrels("");
      setCups(cupsFor(null));
    }
  }

  function chooseFoodMode(next: FoodMode) {
    const price = cups[0]?.price ?? 0;
    setFoodMode(next);
    setUnit(next === "weight" ? "kg" : "portion");
    setCups([
      {
        label: next === "weight" ? "Per kg" : "Full portion",
        ml: 1,
        price,
      },
    ]);
  }

  function updatePackStock(setter: (value: string) => void, value: string) {
    setStockTouched(true);
    setter(value);
  }

  function updateFoodStock(setter: (value: string) => void, value: string) {
    setStockTouched(true);
    setter(value);
  }

  function validate(event: FormEvent<HTMLFormElement>): boolean {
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
      if (
        document.activeElement instanceof HTMLElement &&
        document.activeElement !== document.body
      ) {
        document.activeElement.blur();
      }
      invalid.scrollIntoView?.({ block: "center" });
      return false;
    }
    if (drink && type !== category && !categoryChangeAccepted) {
      onError(
        "Confirm that you have counted the replacement stock before changing this product's type.",
      );
      return false;
    }
    if (drink && !reason.trim()) {
      onError("Enter a reason for this product change.");
      return false;
    }
    if (type === "pack" && !sellSingle && !sellPack) {
      onError("Choose Single pieces or Whole pack — at least one selling option is required.");
      return false;
    }
    if (type === "pack" && sellSingle && (!subUnit.trim() || numericSize < 1)) {
      onError("Enter a piece name and a positive pieces-inside value for single-piece selling.");
      return false;
    }
    if (type === "food") {
      const initial = Number(initialStock);
      const total = Number(foodTotalCost || 0);
      const labels = cups.map((cup) => cup.label.trim().toLowerCase());
      if (
        cups.length < 1 ||
        cups.length > 8 ||
        cups.some((cup) => !cup.label.trim() || cup.ml <= 0 || cup.price <= 0) ||
        new Set(labels).size !== labels.length
      ) {
        onError("Enter 1–8 uniquely named food sizes with positive quantities and prices.");
        return false;
      }
      if (
        !Number.isFinite(initial) ||
        initial < 0 ||
        initial !== Math.round(initial * 1000) / 1000
      ) {
        onError("Opening food stock supports up to 0.001 kg or full-portion equivalents.");
        return false;
      }
      if (
        (drink === null || type !== category || stockTouched) &&
        (foodTotalCost.trim() === "" || !Number.isInteger(total) || total < 0)
      ) {
        onError("Enter the total paid for opening food stock as a whole KES amount.");
        return false;
      }
      if (initial === 0 && total !== 0) {
        onError("Enter zero total paid when no opening food stock is counted.");
        return false;
      }
      const customWeights = cups.filter((cup) => cup.customWeight).length;
      if (
        customWeights > 0 &&
        (foodMode !== "weight" || customWeights !== 1 || cups.length !== 1 || cups[0]?.ml !== 1)
      ) {
        onError("Weight-at-sale needs exactly one per-kg food size.");
        return false;
      }
    }
    onError("");
    return true;
  }

  async function submit(event: FormEvent<HTMLFormElement>) {
    if (!validate(event)) return;
    let packInitialStock = initialStock;
    let packInitialPieces = initialPieces;
    // A pack-size correction must not quietly add or remove physical stock.
    // Unless the owner touched the stock inputs, preserve the current pieces.
    if (
      type === "pack" &&
      drink &&
      category === "pack" &&
      numericSize > 0 &&
      numericSize !== drink.size &&
      !stockTouched
    ) {
      const totalPieces = Math.max(0, drink.stock_ml);
      packInitialStock = String(Math.floor((totalPieces + 0.000001) / numericSize));
      packInitialPieces = String(
        Math.max(0, Math.round(totalPieces - Number(packInitialStock) * numericSize)),
      );
    }
    const isPack = type === "pack";
    const isFood = type === "food";
    const originalStock = originalPack?.packs ?? 0;
    const originalPieces = originalPack?.pieces ?? 0;
    const packStockChanged = Boolean(
      isPack &&
      drink &&
      category === "pack" &&
      (stockTouched ||
        numericSize !== drink.size ||
        Number(packInitialStock) !== originalStock ||
        Number(packInitialPieces) !== originalPieces),
    );
    const updateStock =
      drink === null ||
      type !== category ||
      (isPack
        ? packStockChanged
        : isFood
          ? stockTouched || Number(initialStock) !== stockUnits(drink)
          : Number(size) !== drink.size ||
            Number(barrels) !== (drink?.barrels ?? 0) ||
            Number(initialStock) !==
              (drink.keg === 1
                ? Math.max(0, drink.stock_ml - drink.barrels * drink.barrel_ml)
                : stockUnits(drink)));

    await onSave({
      name: name.trim(),
      category: type,
      foodMode: isFood ? foodMode : "portion",
      foodTotalCost: isFood ? Number(foodTotalCost) || 0 : 0,
      size: isFood ? 1 : numericSize,
      fullPrice: isFood
        ? (cups[0]?.price ?? 0)
        : isPack
          ? sellPack
            ? numericWholePrice
            : 0
          : Number(fullPrice) || 0,
      halfPrice: type === "bottle" ? Number(halfPrice) || 0 : 0,
      quarterPrice: type === "bottle" ? Number(quarterPrice) || 0 : 0,
      shotMl: isFood
        ? 0
        : isPack
          ? sellSingle
            ? 1
            : 0
          : type === "bottle"
            ? Number(shotMl) || 0
            : 0,
      shotPrice: isFood
        ? 0
        : isPack
          ? sellSingle
            ? numericPiecePrice
            : 0
          : Number(shotPrice) || 0,
      cost: isFood ? 0 : numericCost,
      initialStock: isPack ? Number(packInitialStock) || 0 : Number(initialStock) || 0,
      initialPieces: isPack ? Number(packInitialPieces) || 0 : 0,
      barrels: type === "keg" ? Number(barrels) || 0 : 0,
      unit: isFood
        ? foodMode === "weight"
          ? "kg"
          : "portion"
        : isPack
          ? unit.trim()
          : type === "keg"
            ? "barrels"
            : "bottles",
      subUnit: isPack ? subUnit.trim() : "",
      sellSingle: isPack && sellSingle,
      sellPack: isPack && sellPack,
      cups: type === "keg" || isFood ? cups : [],
      divisible: type === "bottle" ? divisible : false,
      updateStock,
      reason: reason.trim(),
    });
  }

  return (
    <form
      className="section-block form-fields"
      noValidate
      onInput={() => onError("")}
      onSubmit={submit}
    >
      <Field label="Product name">
        <Input
          value={name}
          onChange={(event) => setName(event.target.value)}
          aria-label="Product name"
          required
          maxLength={60}
        />
      </Field>

      {drink && (
        <Field label="Reason for changes">
          <Input
            value={reason}
            onChange={(event) => setReason(event.target.value)}
            aria-label="Reason for changes"
            required
            maxLength={300}
            placeholder="For example, corrected the selling price"
          />
          <span className="field-help">Saved with the audit entry for this edit.</span>
        </Field>
      )}

      <div className="form-field product-type-field">
        <label>Product type</label>
        <div className="product-type-grid" role="group" aria-label="Product type">
          {typeChoices.map((choice) => (
            <button
              type="button"
              key={choice.id}
              className={`product-type-choice${type === choice.id ? " selected" : ""}`}
              aria-pressed={type === choice.id}
              disabled={choice.later}
              onClick={() => chooseType(choice.id)}
            >
              <strong>{choice.label}</strong>
              <span>{choice.note}</span>
            </button>
          ))}
        </div>
        {drink && type !== category && (
          <div className="category-change-warning">
            <span className="field-help">
              Changing type starts a new stock count. Past sales and their cost snapshots stay
              intact.
            </span>
            <label className="field-help category-change-confirm">
              <input
                type="checkbox"
                checked={categoryChangeAccepted}
                onChange={(event) => setCategoryChangeAccepted(event.target.checked)}
              />
              I have counted the replacement stock and accept resetting this product's stock.
            </label>
          </div>
        )}
      </div>

      <div className="form-grid">
        {type === "food" ? (
          <>
            <div className="wide form-field">
              <label>Food selling mode</label>
              <div className="row" style={{ gap: 8 }} role="group" aria-label="Food selling mode">
                <Button
                  type="button"
                  variant={foodMode === "weight" ? "default" : "outline"}
                  size="sm"
                  aria-pressed={foodMode === "weight"}
                  onClick={() => chooseFoodMode("weight")}
                >
                  By weight
                </Button>
                <Button
                  type="button"
                  variant={foodMode === "portion" ? "default" : "outline"}
                  size="sm"
                  aria-pressed={foodMode === "portion"}
                  onClick={() => chooseFoodMode("portion")}
                >
                  By portion
                </Button>
              </div>
              <span className="field-help">
                {foodMode === "weight"
                  ? "Stock is counted in kilograms. Use predefined kg sizes or enter the actual weight at sale."
                  : "Stock is counted in full-portion equivalents; fractional portions use decimal quantities."}
              </span>
            </div>
            <Field
              label={foodMode === "weight" ? "Opening stock · kg" : "Opening stock · full portions"}
            >
              <Input
                type="number"
                min="0"
                max="1000000"
                step="0.001"
                required
                aria-label={
                  foodMode === "weight" ? "Opening food stock kg" : "Opening food stock portions"
                }
                value={initialStock}
                onChange={(event) => updateFoodStock(setInitialStock, event.target.value)}
              />
            </Field>
            <Field label="Total paid for opening stock · KES">
              <Input
                type="number"
                min="0"
                max="1000000000"
                step="1"
                required={drink === null || type !== category || stockTouched}
                aria-label="Total paid for opening food stock"
                value={foodTotalCost}
                onFocus={(event) => event.currentTarget.select()}
                onChange={(event) => updateFoodStock(setFoodTotalCost, event.target.value)}
              />
              <span className="field-help">
                Used to calculate the exact cost per kg or full portion. Leave blank when only
                changing selling prices.
              </span>
            </Field>
            {foodMode === "weight" && cups.length === 1 && (
              <div className="wide pack-toggle-row">
                <div>
                  <strong>Enter weight at sale</strong>
                  <span className="field-help">
                    Price is per kg; the operator enters the actual weight.
                  </span>
                </div>
                <Switch
                  checked={cups[0]?.customWeight === true}
                  onCheckedChange={(checked) =>
                    setCups([
                      {
                        label: "Per kg",
                        ml: 1,
                        price: cups[0]?.price ?? 0,
                        ...(checked ? { customWeight: true } : {}),
                      },
                    ])
                  }
                  aria-label="Enter weight at sale"
                />
              </div>
            )}
            <div className="wide section-head">
              <div>
                <h3>Selling sizes</h3>
                <p>
                  {foodMode === "weight"
                    ? "Each size stores its kg conversion and whole-KES price."
                    : "Each size stores full-portion equivalents and a whole-KES price."}
                </p>
              </div>
              <Button
                type="button"
                variant="outline"
                size="sm"
                disabled={cups.length >= 8}
                onClick={() =>
                  setCups([
                    ...cups,
                    {
                      label: `Size ${cups.length + 1}`,
                      ml: foodMode === "weight" ? 0.5 : 0.5,
                      price: 0,
                    },
                  ])
                }
              >
                Add size
              </Button>
            </div>
            {cups.map((cup, index) => (
              <div className="form-grid wide" key={`food-${index}`}>
                <Field label={`Food size ${index + 1} name`}>
                  <Input
                    value={cup.label}
                    aria-label={`Food size ${index + 1} name`}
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
                {!cup.customWeight && (
                  <Field
                    label={
                      foodMode === "weight"
                        ? `Size ${index + 1} · kg`
                        : `Size ${index + 1} · full portions`
                    }
                  >
                    <Input
                      type="number"
                      min="0.001"
                      max="1000000"
                      step="0.001"
                      required
                      aria-label={`Food size ${index + 1} quantity`}
                      value={cup.ml}
                      onChange={(event) =>
                        setCups(
                          cups.map((item, i) =>
                            i === index ? { ...item, ml: Number(event.target.value) } : item,
                          ),
                        )
                      }
                    />
                  </Field>
                )}
                <Field label={`Size ${index + 1} price · KES`}>
                  <Input
                    type="number"
                    min="1"
                    step="1"
                    required
                    aria-label={`Food size ${index + 1} price`}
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
                  aria-label={`Remove food size ${index + 1}`}
                  disabled={cups.length === 1}
                  onClick={() => setCups(cups.filter((_, i) => i !== index))}
                >
                  ×
                </Button>
              </div>
            ))}
          </>
        ) : type === "pack" ? (
          <>
            <Field label="Packet, box or bundle name">
              <Input
                value={unit}
                onChange={(event) => setUnit(event.target.value)}
                aria-label="Packet, box or bundle name"
                required
                maxLength={24}
                placeholder="pack"
              />
            </Field>
            <Field label="Pieces inside">
              <Input
                type="number"
                min="1"
                step="1"
                value={size}
                onChange={(event) => setSize(event.target.value)}
                aria-label="Pieces inside"
                required
              />
              <span className="field-help">
                Required for every pack, even whole-pack-only items. Changing it preserves existing
                physical pieces unless you edit the stock counts.
              </span>
              {drink && category === "pack" && !originalPack && (
                <span className="field-help">
                  Current stock: {Math.max(0, drink.stock_ml)} pieces. Correct the size before
                  saving; untouched stock counts will be preserved.
                </span>
              )}
            </Field>
            <Field label="Purchase price per full pack · KES">
              <Input
                type="number"
                min="0"
                step="1"
                value={cost}
                onFocus={(event) => event.currentTarget.select()}
                onChange={(event) => setCost(event.target.value)}
                aria-label="Purchase price per full pack"
                required
              />
              <span className="field-help">
                This is the cost of the whole pack, not the cost per piece.
              </span>
            </Field>
            <Field label="Full packs on hand">
              <Input
                type="number"
                min="0"
                step="1"
                value={initialStock}
                onChange={(event) => updatePackStock(setInitialStock, event.target.value)}
                aria-label="Full packs on hand"
                required
              />
            </Field>
            <Field label="Loose pieces on hand">
              <Input
                type="number"
                min="0"
                max={numericSize > 0 ? String(numericSize - 1) : undefined}
                step="1"
                value={initialPieces}
                onChange={(event) => updatePackStock(setInitialPieces, event.target.value)}
                aria-label="Loose pieces on hand"
                required
              />
              <span className="field-help">Stock is shown as full packs plus loose pieces.</span>
            </Field>

            <div className="wide pack-selling-options">
              <div className="pack-toggle-row">
                <div>
                  <strong>Single pieces</strong>
                  <span className="field-help">Sell one piece at a time.</span>
                </div>
                <Switch
                  checked={sellSingle}
                  onCheckedChange={setSellSingle}
                  aria-label="Single pieces"
                />
              </div>
              {sellSingle && (
                <div className="form-grid pack-toggle-fields">
                  <Field label="Piece name">
                    <Input
                      value={subUnit}
                      onChange={(event) => setSubUnit(event.target.value)}
                      aria-label="Piece name"
                      required
                      maxLength={24}
                      placeholder="piece"
                    />
                  </Field>
                  <Field label="Price per piece · KES">
                    <Input
                      type="number"
                      min="1"
                      step="1"
                      value={shotPrice}
                      onChange={(event) => setShotPrice(event.target.value)}
                      aria-label="Price per piece"
                      required
                    />
                  </Field>
                </div>
              )}
              <div className="pack-toggle-row">
                <div>
                  <strong>Whole pack</strong>
                  <span className="field-help">Sell one complete pack at a time.</span>
                </div>
                <Switch checked={sellPack} onCheckedChange={setSellPack} aria-label="Whole pack" />
              </div>
              {sellPack && (
                <Field label="Whole-pack price · KES">
                  <Input
                    type="number"
                    min="1"
                    step="1"
                    value={fullPrice}
                    onChange={(event) => setFullPrice(event.target.value)}
                    aria-label="Whole-pack price"
                    required
                  />
                </Field>
              )}
            </div>

            <div className="wide pack-profit-summary" aria-live="polite">
              <h3>Live revenue & profit</h3>
              {sellSingle && numericSize > 0 && (
                <p>
                  {numericSize} singles × {money(numericPiecePrice)} ={" "}
                  <strong>{money(singleRevenue)}</strong>
                  {" · "}pack cost {money(numericCost)} · profit{" "}
                  <strong>{money(singleProfit)}</strong>
                </p>
              )}
              {sellSingle && numericSize > 0 && (
                <p className="field-help">
                  Cost per piece: {pieceMoney(pieceCost)} · profit per piece:{" "}
                  {pieceMoney(numericPiecePrice - pieceCost)}
                </p>
              )}
              {sellPack && (
                <p>
                  Whole-pack profit: <strong>{money(wholeProfit)}</strong>
                </p>
              )}
              {!sellSingle && !sellPack && <p>Choose at least one selling option.</p>}
              {belowCost && (
                <p className="inline-message error" role="alert">
                  Selling below cost is allowed, but this option will make a loss.
                </p>
              )}
            </div>
          </>
        ) : (
          <>
            <Field label={type === "keg" ? "Barrel size · ml" : "Bottle size · ml"}>
              <Input
                type="number"
                min="1"
                step="1"
                value={size}
                onChange={(event) => setSize(event.target.value)}
                aria-label={type === "keg" ? "Barrel size · ml" : "Bottle size · ml"}
                required
              />
            </Field>
            <Field label={type === "keg" ? "Active barrel remaining · ml" : "Bottles on hand"}>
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
                What you pay per {type === "keg" ? "barrel" : "bottle"} — used for profit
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
            {type === "bottle" && (
              <Field label="Divisible (sell half/quarter)">
                <div className="row" style={{ gap: 10, alignItems: "center" }}>
                  <Switch checked={divisible} onCheckedChange={setDivisible} />
                  <span className="field-help">
                    {divisible ? "On — half & quarter portions enabled" : "Off — full bottle only"}
                  </span>
                </div>
              </Field>
            )}
            {type === "bottle" && (
              <>
                <Field label="Full price · KES">
                  <Input
                    type="number"
                    min="0"
                    value={fullPrice}
                    onChange={(event) => setFullPrice(event.target.value)}
                  />
                </Field>
                {divisible && (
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
                )}
              </>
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
                  ×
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
