import { useState, type FormEvent } from "react";
import { useServerFn } from "@tanstack/react-start";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { adjustDebt } from "@/lib/kaunta.functions";
import { formatKes } from "@/lib/kaunta.rules";
import { type Dashboard, Field, EmptyNote } from "./shared";

export function DebtsView({
  data,
  onRefresh,
}: {
  data: Dashboard;
  onRefresh: () => Promise<void>;
}) {
  const adjustFn = useServerFn(adjustDebt);
  const [name, setName] = useState("");
  const [amount, setAmount] = useState("");
  const [action, setAction] = useState<"add" | "payment">("add");
  const [message, setMessage] = useState("");
  const [busy, setBusy] = useState(false);
  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setBusy(true);
    setMessage("");
    try {
      await adjustFn({ data: { name, amount: Number(amount), action } });
      setAmount("");
      setMessage(action === "add" ? "Debt added." : "Payment recorded.");
      await onRefresh();
    } catch (error) {
      setMessage(error instanceof Error ? error.message : "Could not update the debt ledger.");
    } finally {
      setBusy(false);
    }
  }
  return (
    <div className="content-columns">
      <section className="section-block section-first">
        <div className="section-head">
          <div>
            <h2>Customer balances</h2>
            <p>Outstanding debt by customer</p>
          </div>
          <strong>{formatKes(data.debts.reduce((sum, debt) => sum + debt.amount, 0))}</strong>
        </div>
        {data.debts.filter((debt) => debt.amount > 0).length === 0 ? (
          <EmptyNote>
            Nobody owes you right now — sales charged to Customer debt will appear here.
          </EmptyNote>
        ) : (
          <div className="data-list">
            {data.debts
              .filter((debt) => debt.amount > 0)
              .map((debt) => (
                <div className="data-row" key={debt.name}>
                  <div className="data-row-main">
                    <strong>{debt.name}</strong>
                    <span>Customer account</span>
                  </div>
                  <div className="data-row-side">
                    <strong className="price-highlight">{formatKes(debt.amount)}</strong>
                  </div>
                </div>
              ))}
          </div>
        )}
      </section>
      <section className="section-block section-first">
        <div className="section-head">
          <div>
            <h2>Update a balance</h2>
            <p>Record new debt or a customer payment</p>
          </div>
        </div>
        <form className="form-fields" onSubmit={submit}>
          <div className="form-switch">
            <button type="button" aria-pressed={action === "add"} onClick={() => setAction("add")}>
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
          <Field label="Customer">
            <Input
              value={name}
              onChange={(event) => setName(event.target.value)}
              required
              maxLength={60}
            />
          </Field>
          <Field label="Amount · KES">
            <Input
              value={amount}
              onChange={(event) => setAmount(event.target.value)}
              required
              type="number"
              min="1"
              step="1"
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
      </section>
    </div>
  );
}
