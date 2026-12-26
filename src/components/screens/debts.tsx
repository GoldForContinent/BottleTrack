import { useEffect, useState, type FormEvent } from "react";
import { useServerFn } from "@tanstack/react-start";
import { ChevronRight, Phone, Plus } from "lucide-react";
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

type DebtSheet = { kind: "customer"; name: string } | { kind: "new" } | null;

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
    setAction("add");
    setMethod("cash");
    setOperationId(crypto.randomUUID());
    setMessage("");
    setSheet({ kind: "new" });
  }

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setBusy(true);
    setMessage("");
    try {
      const execution = await runOffline(
        data,
        "debt",
        {
          name,
          amount: Number(amount),
          action,
          method,
          operationId: operationId || crypto.randomUUID(),
          occurredAt: Date.now(),
          shiftId: currentShift?.id,
        },
        adjustFn,
      );
      setAmount("");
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
  function purchaseLabel(sale: (typeof data.debtSales)[number]) {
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
                    {purchases.slice(0, 10).map((sale) => (
                      <div className="debt-purchase" key={sale.id}>
                        <span>
                          {new Date(sale.t).toLocaleDateString("en-KE", {
                            day: "numeric",
                            month: "short",
                          })}
                          {" · "}
                          {purchaseLabel(sale)}
                        </span>
                        <span className="debt-purchase-meta">
                          ×{sale.qty} · {formatKes(sale.price)}
                        </span>
                      </div>
                    ))}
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
