import { useEffect, useState, type FormEvent } from "react";
import { useServerFn } from "@tanstack/react-start";
import { ChevronRight, Plus } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Sheet, SheetContent, SheetHeader, SheetTitle } from "@/components/ui/sheet";
import { adjustDebt } from "@/lib/kaunta.functions";
import { formatKes } from "@/lib/kaunta.rules";
import { type Dashboard, Field, EmptyNote } from "./shared";

type DebtSheet = { kind: "customer"; name: string } | { kind: "new" } | null;

export function DebtsView({
  data,
  onRefresh,
}: {
  data: Dashboard;
  onRefresh: () => Promise<void>;
}) {
  const adjustFn = useServerFn(adjustDebt);
  const [sheet, setSheet] = useState<DebtSheet>(null);
  const [name, setName] = useState("");
  const [amount, setAmount] = useState("");
  const [action, setAction] = useState<"add" | "payment">("payment");
  const [message, setMessage] = useState("");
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

  const customers = data.debts.filter((debt) => debt.amount > 0);
  const total = customers.reduce((sum, debt) => sum + debt.amount, 0);
  const activeCustomer =
    sheet?.kind === "customer"
      ? (customers.find((debt) => debt.name === sheet.name) ?? null)
      : null;

  function openCustomer(debtName: string) {
    setName(debtName);
    setAmount("");
    setAction("payment");
    setMessage("");
    setSheet({ kind: "customer", name: debtName });
  }

  function openNew() {
    setName("");
    setAmount("");
    setAction("add");
    setMessage("");
    setSheet({ kind: "new" });
  }

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setBusy(true);
    setMessage("");
    try {
      await adjustFn({ data: { name, amount: Number(amount), action } });
      setAmount("");
      setSheet(null);
      setMessage(action === "add" ? "Debt added." : "Payment recorded.");
      await onRefresh();
    } catch (error) {
      setMessage(error instanceof Error ? error.message : "Could not update the debt ledger.");
    } finally {
      setBusy(false);
    }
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
              <p className="supporting-copy">
                Balance {formatKes(activeCustomer?.amount ?? 0)} — record a payment or add more
                debt.
              </p>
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
