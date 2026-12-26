import { useEffect, useState, type FormEvent } from "react";
import { useServerFn } from "@tanstack/react-start";
import { ChevronRight, Phone, Plus, Trash2 } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Sheet, SheetContent, SheetHeader, SheetTitle } from "@/components/ui/sheet";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { adjustDebt, setDebtPhone } from "@/lib/kaunta.functions";
import { formatKes } from "@/lib/kaunta.rules";
import { type Dashboard, Field, EmptyNote } from "./shared";
import { runOffline, offlineResultMessage } from "@/lib/kaunta.offline.execution";
import {
  blankLegacyDebtItem,
  legacyDebtTotal,
  normalizeLegacyDebtItems,
  parseLegacyDebtItems,
  type LegacyDebtItemDraft,
} from "@/lib/kaunta.debt";

type DebtSheet = { kind: "customer"; name: string } | { kind: "new" } | null;

function draftLineTotal(item: LegacyDebtItemDraft): number {
  const quantity = Number(item.quantity);
  const amount = Number(item.amount);
  return Number.isFinite(quantity) && Number.isFinite(amount) ? quantity * amount : 0;
}

export function DebtsView({
  data,
  onRefresh,
}: {
  data: Dashboard;
  onRefresh: () => Promise<void>;
}) {
  const adjustFn = useServerFn(adjustDebt);
  const setPhoneFn = useServerFn(setDebtPhone);
  const [sheet, setSheet] = useState<DebtSheet>(null);
  const [name, setName] = useState("");
  const [amount, setAmount] = useState("");
  const [items, setItems] = useState<LegacyDebtItemDraft[]>(() => [blankLegacyDebtItem()]);
  const [action, setAction] = useState<"add" | "payment">("payment");
  const [method, setMethod] = useState<"cash" | "mpesa">("cash");
  const [operationId, setOperationId] = useState("");
  const [message, setMessage] = useState("");
  const [busy, setBusy] = useState(false);
  // Optional debtor phone — saved separately from the payment form.
  const [phoneDraft, setPhoneDraft] = useState("");
  const [phoneBusy, setPhoneBusy] = useState(false);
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

  const customers = data.debts.filter((debt) => debt.amount > 0);
  const currentShift = data.shifts.find(
    (shift) => shift.user_id === data.user.id && shift.close_at === null,
  );
  const total = customers.reduce((sum, debt) => sum + debt.amount, 0);
  const activeCustomer =
    sheet?.kind === "customer"
      ? (customers.find((debt) => debt.name === sheet.name) ?? null)
      : null;

  function openCustomer(debtName: string) {
    setName(debtName);
    setAmount("");
    setItems([blankLegacyDebtItem()]);
    setAction("payment");
    setMethod("cash");
    setOperationId(crypto.randomUUID());
    setMessage("");
    setPhoneDraft(customers.find((debt) => debt.name === debtName)?.phone ?? "");
    setSheet({ kind: "customer", name: debtName });
  }

  function openNew() {
    setName("");
    setAmount("");
    setItems([blankLegacyDebtItem()]);
    setAction("add");
    setMethod("cash");
    setOperationId(crypto.randomUUID());
    setMessage("");
    setSheet({ kind: "new" });
  }

  function updateItem(index: number, field: keyof LegacyDebtItemDraft, value: string) {
    setItems((current) =>
      current.map((item, itemIndex) => (itemIndex === index ? { ...item, [field]: value } : item)),
    );
  }

  function addItem() {
    setItems((current) => (current.length >= 50 ? current : [...current, blankLegacyDebtItem()]));
  }

  function removeItem(index: number) {
    setItems((current) =>
      current.length === 1
        ? [blankLegacyDebtItem()]
        : current.filter((_, itemIndex) => itemIndex !== index),
    );
  }

  const legacyTotal = items.reduce((sum, item) => sum + draftLineTotal(item), 0);

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setBusy(true);
    setMessage("");
    try {
      if (!name.trim()) throw new Error("Enter the customer name.");
      const normalizedItems = action === "add" ? normalizeLegacyDebtItems(items) : [];
      const debtAmount = action === "add" ? legacyDebtTotal(normalizedItems) : Number(amount);
      if (!Number.isSafeInteger(debtAmount) || debtAmount <= 0 || debtAmount > 10_000_000) {
        throw new Error("Enter a valid amount up to KES 10,000,000.");
      }

      const execution = await runOffline(
        data,
        "debt",
        {
          name: name.trim(),
          amount: debtAmount,
          action,
          method: action === "add" ? "cash" : method,
          items: normalizedItems,
          operationId: operationId || crypto.randomUUID(),
          occurredAt: Date.now(),
          shiftId: currentShift?.id,
        },
        adjustFn,
      );
      setAmount("");
      setItems([blankLegacyDebtItem()]);
      setOperationId(crypto.randomUUID());
      setSheet(null);
      setMessage(
        offlineResultMessage(execution, action === "add" ? "Debt added." : "Payment recorded."),
      );
      if (execution.status === "synced") await onRefresh();
    } catch (error) {
      setMessage(error instanceof Error ? error.message : "Could not update the debt ledger.");
    } finally {
      setBusy(false);
    }
  }

  async function savePhone() {
    if (!activeCustomer) return;
    setPhoneBusy(true);
    setMessage("");
    try {
      const execution = await runOffline(
        data,
        "debt_phone",
        {
          name: activeCustomer.name,
          phone: phoneDraft.trim(),
          operationId: crypto.randomUUID(),
          occurredAt: Date.now(),
          ...(currentShift ? { shiftId: currentShift.id } : {}),
        },
        setPhoneFn,
      );
      setMessage(
        offlineResultMessage(execution, phoneDraft.trim() ? "Phone saved." : "Phone cleared."),
      );
      if (execution.status === "synced") await onRefresh();
    } catch (error) {
      setMessage(error instanceof Error ? error.message : "Could not save the phone number.");
    } finally {
      setPhoneBusy(false);
    }
  }

  // What this customer bought: every debt charge is a sales row with
  // pay='deni' and who=name (see record_sale / adjust_customer_debt).
  const purchases =
    activeCustomer === null
      ? []
      : data.debtSales.filter((sale) => sale.who === activeCustomer.name);
  function legacyItemsForSale(sale: (typeof data.debtSales)[number]) {
    const structured = parseLegacyDebtItems(sale.legacy_items);
    return structured.length > 0 ? structured : parseLegacyDebtItems(sale.note);
  }
  function purchaseLabel(sale: (typeof data.debtSales)[number]) {
    if (legacyItemsForSale(sale).length > 0) return "Legacy book debt";
    if (sale.drink.startsWith("_")) return sale.note || "Debt added";
    return data.drinks.find((drink) => drink.id === sale.drink)?.name ?? sale.drink;
  }

  const sheetSide = isNarrow ? "bottom" : "right";

  return (
    <div>
      {message && (
        <p className="inline-message success mb-3" role="status">
          {message}
        </p>
      )}
      <section className="section-block section-first">
        <div className="section-head">
          <div>
            <h2>Customer balances</h2>
            <p>Tap a customer to pay down or add debt</p>
          </div>
          <div className="debts-head-actions">
            <strong className="price-highlight">{formatKes(total)}</strong>
            <Button size="sm" onClick={openNew}>
              <Plus size={15} />
              New debt
            </Button>
          </div>
        </div>
        {customers.length === 0 ? (
          <EmptyNote>
            Nobody owes you right now — sales charged to Customer debt will appear here.
          </EmptyNote>
        ) : (
          <div className="data-list">
            {customers.map((debt) => (
              <button
                type="button"
                className="data-row debt-row"
                key={debt.name}
                onClick={() => openCustomer(debt.name)}
              >
                <div className="data-row-main">
                  <strong>{debt.name}</strong>
                  <span>Outstanding balance</span>
                </div>
                <div className="data-row-side">
                  <strong className="price-highlight">{formatKes(debt.amount)}</strong>
                  <ChevronRight size={16} className="debt-chevron" aria-hidden />
                </div>
              </button>
            ))}
          </div>
        )}
      </section>

      <Sheet open={sheet !== null} onOpenChange={(open) => !open && setSheet(null)}>
        <SheetContent side={sheetSide} className="stock-sheet">
          <SheetHeader>
            <SheetTitle>
              {sheet?.kind === "new" ? "New debt" : (sheet?.name ?? "Customer")}
            </SheetTitle>
          </SheetHeader>
          <form className="form-fields stock-sheet-body" onSubmit={submit}>
            {sheet?.kind === "new" ? (
              <Field label="Customer">
                <Input
                  list="debt-customer-list"
                  value={name}
                  onChange={(event) => setName(event.target.value)}
                  required
                  maxLength={60}
                  placeholder="Customer name"
                />
                <datalist id="debt-customer-list">
                  {customers.map((debt) => (
                    <option key={debt.name} value={debt.name} />
                  ))}
                </datalist>
              </Field>
            ) : (
              <>
                <p className="supporting-copy">
                  Balance {formatKes(activeCustomer?.amount ?? 0)} — record a payment or add more
                  debt.
                </p>
                <div className="debt-contact">
                  {activeCustomer?.phone ? (
                    <>
                      <div className="debt-phone">
                        <span className="metric-label">Phone</span>
                        <strong>{activeCustomer.phone}</strong>
                      </div>
                      <Button asChild variant="outline" size="sm">
                        <a href={`tel:${activeCustomer.phone}`}>
                          <Phone size={14} />
                          Call
                        </a>
                      </Button>
                    </>
                  ) : (
                    <div className="debt-phone">
                      <Input
                        type="tel"
                        value={phoneDraft}
                        onChange={(event) => setPhoneDraft(event.target.value)}
                        placeholder="Add phone number"
                        maxLength={20}
                        aria-label="Customer phone number"
                      />
                      <Button
                        type="button"
                        variant="outline"
                        size="sm"
                        disabled={phoneBusy}
                        onClick={() => void savePhone()}
                      >
                        {phoneBusy ? "Saving…" : "Save"}
                      </Button>
                    </div>
                  )}
                </div>
                {purchases.length > 0 && (
                  <div className="debt-purchases">
                    <span className="metric-label">What they bought</span>
                    {purchases.slice(0, 10).map((sale) => {
                      const legacyItems = legacyItemsForSale(sale);
                      return (
                        <div
                          className={`debt-purchase${legacyItems.length > 0 ? " legacy-debt-purchase" : ""}`}
                          key={sale.id}
                        >
                          <span>
                            {new Date(sale.t).toLocaleDateString("en-KE", {
                              day: "numeric",
                              month: "short",
                            })}
                            {" · "}
                            {purchaseLabel(sale)}
                          </span>
                          <span className="debt-purchase-meta">
                            {legacyItems.length > 0 ? (
                              <span>
                                {legacyItems.map((item, itemIndex) => (
                                  <span
                                    className="legacy-debt-line"
                                    key={`${itemIndex}-${item.description}-${item.quantity}-${item.amount}`}
                                  >
                                    {item.quantity} × {item.description} ·{" "}
                                    {formatKes(item.amount * item.quantity)}
                                  </span>
                                ))}
                                <strong>Total: {formatKes(legacyDebtTotal(legacyItems))}</strong>
                              </span>
                            ) : (
                              <>
                                ×{sale.qty} · {formatKes(sale.price)}
                              </>
                            )}
                          </span>
                        </div>
                      );
                    })}
                    {purchases.length > 10 && (
                      <span className="metric-note">+{purchases.length - 10} earlier charges</span>
                    )}
                  </div>
                )}
              </>
            )}
            <div className="form-switch">
              <button
                type="button"
                aria-pressed={action === "add"}
                onClick={() => setAction("add")}
              >
                Add debt
              </button>
              <button
                type="button"
                aria-pressed={action === "payment"}
                onClick={() => setAction("payment")}
              >
                Payment received
              </button>
            </div>
            {action === "payment" && (
              <Field label="Payment method">
                <Select
                  value={method}
                  onValueChange={(value) => setMethod(value as "cash" | "mpesa")}
                >
                  <SelectTrigger>
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value="cash">Cash</SelectItem>
                    <SelectItem value="mpesa">M-Pesa</SelectItem>
                  </SelectContent>
                </Select>
              </Field>
            )}
            {action === "add" ? (
              <section className="legacy-debt-builder" aria-labelledby="legacy-debt-heading">
                <div className="section-head">
                  <div>
                    <h3 id="legacy-debt-heading">Manual book entries</h3>
                    <p>
                      Describe exactly what they took. These are historical debts and do not deduct
                      current stock.
                    </p>
                  </div>
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    onClick={addItem}
                    disabled={items.length >= 50}
                  >
                    <Plus size={14} /> Add row
                  </Button>
                </div>
                <div className="data-list">
                  {items.map((item, index) => (
                    <div className="legacy-debt-item" key={index}>
                      <Field label={`Description ${index + 1}`}>
                        <Input
                          value={item.description}
                          onChange={(event) => updateItem(index, "description", event.target.value)}
                          required
                          maxLength={120}
                          placeholder="e.g. Two whisky bottles"
                        />
                      </Field>
                      <div className="legacy-debt-item-numbers">
                        <Field label="Quantity">
                          <Input
                            type="number"
                            min="1"
                            step="1"
                            inputMode="numeric"
                            value={item.quantity}
                            onChange={(event) => updateItem(index, "quantity", event.target.value)}
                            required
                          />
                        </Field>
                        <Field label="Unit amount · KES">
                          <Input
                            type="number"
                            min="1"
                            step="1"
                            inputMode="numeric"
                            value={item.amount}
                            onChange={(event) => updateItem(index, "amount", event.target.value)}
                            required
                          />
                        </Field>
                      </div>
                      <div className="data-row-side">
                        <span className="metric-note">
                          Line total {formatKes(draftLineTotal(item))}
                        </span>
                        <Button
                          type="button"
                          variant="ghost"
                          size="sm"
                          onClick={() => removeItem(index)}
                          aria-label={`Remove book entry ${index + 1}`}
                        >
                          <Trash2 size={15} />
                        </Button>
                      </div>
                    </div>
                  ))}
                </div>
                <Field label="Total debt · KES">
                  <Input value={formatKes(legacyTotal)} readOnly aria-readonly="true" />
                </Field>
              </section>
            ) : (
              <Field label="Amount · KES">
                <Input
                  value={amount}
                  onChange={(event) => setAmount(event.target.value)}
                  required
                  type="number"
                  min="1"
                  step="1"
                  inputMode="numeric"
                />
              </Field>
            )}
            {message && (
              <p className="inline-message success" role="status">
                {message}
              </p>
            )}
            <Button type="submit" disabled={busy}>
              {busy ? "Saving…" : action === "add" ? "Add to debt" : "Record payment"}
            </Button>
          </form>
        </SheetContent>
      </Sheet>
    </div>
  );
}
