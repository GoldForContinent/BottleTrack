import { useEffect, useState, type FormEvent } from "react";
import { useServerFn } from "@tanstack/react-start";
import { CircleDollarSign, RefreshCw } from "lucide-react";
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
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { getMoneyStatement, recordMoney, setMoneyCutover } from "@/lib/kaunta.functions";
import type { MoneyStatement } from "@/lib/kaunta.money";
import { formatKes } from "@/lib/kaunta.rules";
import { type Dashboard, Field } from "./shared";
import { runOffline, offlineResultMessage } from "@/lib/kaunta.offline.execution";

type Account = "cash" | "mpesa";
type Category =
  | "Cash added"
  | "Staff lunch"
  | "Transport"
  | "Other expense"
  | "M-Pesa charges"
  | "Moved between cash and M-Pesa";

const ownerCategories: Category[] = [
  "Cash added",
  "Staff lunch",
  "Transport",
  "Other expense",
  "M-Pesa charges",
  "Moved between cash and M-Pesa",
];
const staffCategories: Category[] = ["Staff lunch", "Transport", "Other expense"];

export function MoneySheet({
  data,
  role,
  onRefresh,
}: {
  data: Dashboard;
  role: "owner" | "staff";
  onRefresh: () => Promise<void>;
}) {
  const recordFn = useServerFn(recordMoney);
  const statementFn = useServerFn(getMoneyStatement);
  const cutoverFn = useServerFn(setMoneyCutover);
  const [open, setOpen] = useState(false);
  const [category, setCategory] = useState<Category>("Staff lunch");
  const [account, setAccount] = useState<Account>("cash");
  const [counterAccount, setCounterAccount] = useState<Account>("mpesa");
  const [amount, setAmount] = useState("");
  const [note, setNote] = useState("");
  const [message, setMessage] = useState("");
  const [busy, setBusy] = useState(false);
  const [operationId, setOperationId] = useState("");
  const [statement, setStatement] = useState<MoneyStatement | null>(null);
  const [cutoverCash, setCutoverCash] = useState("");
  const [cutoverMpesa, setCutoverMpesa] = useState("");
  const [cutoverNote, setCutoverNote] = useState("");

  const categories = role === "owner" ? ownerCategories : staffCategories;
  const currentShift = data.shifts.find(
    (shift) => shift.user_id === data.user.id && shift.close_at === null,
  );

  async function loadStatement() {
    if (role !== "owner") return;
    try {
      const result = await statementFn({ data: { from: 0, until: Date.now() + 1_000 } });
      setStatement(result);
    } catch (error) {
      setMessage(error instanceof Error ? error.message : "Could not load the money statement.");
    }
  }

  function openSheet() {
    setOpen(true);
    setMessage("");
    setOperationId(crypto.randomUUID());
    if (role === "owner") void loadStatement();
  }

  function changeCategory(value: string) {
    const next = value as Category;
    setCategory(next);
    if (next === "Cash added") setAccount("cash");
    if (next === "M-Pesa charges") setAccount("mpesa");
  }

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const value = Number(amount);
    if (!Number.isInteger(value) || value <= 0) {
      setMessage("Enter a whole amount greater than zero.");
      return;
    }
    if (!note.trim()) {
      setMessage("Add a note so the movement can be reviewed.");
      return;
    }
    if (category === "Moved between cash and M-Pesa" && counterAccount === account) {
      setMessage("Choose a different destination account.");
      return;
    }
    setBusy(true);
    setMessage("");
    try {
      const execution = await runOffline(
        data,
        "money",
        {
          category,
          account:
            category === "Cash added" ? "cash" : category === "M-Pesa charges" ? "mpesa" : account,
          counterAccount: category === "Moved between cash and M-Pesa" ? counterAccount : undefined,
          amount: value,
          note: note.trim(),
          occurredAt: Date.now(),
          shiftId: currentShift?.id,
          operationId: operationId || crypto.randomUUID(),
        },
        recordFn,
      );
      setAmount("");
      setNote("");
      setOperationId(crypto.randomUUID());
      setMessage(offlineResultMessage(execution, "Money movement recorded."));
      if (execution.status === "synced") await Promise.all([onRefresh(), loadStatement()]);
    } catch (error) {
      setMessage(error instanceof Error ? error.message : "Could not record the money movement.");
    } finally {
      setBusy(false);
    }
  }

  async function saveCutover(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setBusy(true);
    setMessage("");
    try {
      const execution = await runOffline(
        data,
        "money_cutover",
        {
          cutoverAt: Date.now(),
          cashOpening: Number(cutoverCash) || 0,
          mpesaOpening: Number(cutoverMpesa) || 0,
          note: cutoverNote.trim() || "Physical opening count",
          operationId: crypto.randomUUID(),
          occurredAt: Date.now(),
        },
        cutoverFn,
      );
      setCutoverCash("");
      setCutoverMpesa("");
      setCutoverNote("");
      setMessage(
        offlineResultMessage(execution, "Opening count saved. Older records remain history."),
      );
      if (execution.status === "synced") {
        await loadStatement();
        await onRefresh();
      }
    } catch (error) {
      setMessage(error instanceof Error ? error.message : "Could not save the opening count.");
    } finally {
      setBusy(false);
    }
  }

  const hasStatement = statement !== null && "cash" in statement;
  return (
    <>
      <Button
        type="button"
        variant="outline"
        size="sm"
        className="counter-drawer-button"
        onClick={openSheet}
      >
        <CircleDollarSign size={14} />
        Money
      </Button>
      <Dialog open={open} onOpenChange={setOpen}>
        <DialogContent className="max-w-md">
          <DialogHeader>
            <DialogTitle>Money</DialogTitle>
          </DialogHeader>
          {role === "owner" && statement && "cutover_required" in statement && (
            <form className="form-fields" onSubmit={saveCutover}>
              <p className="supporting-copy">
                Enter the physical opening balances. Older sales stay as history and are not
                backfilled.
              </p>
              <Field label="Opening Cash · KES">
                <Input
                  type="number"
                  min="0"
                  required
                  value={cutoverCash}
                  onChange={(event) => setCutoverCash(event.target.value)}
                />
              </Field>
              <Field label="Opening M-Pesa · KES">
                <Input
                  type="number"
                  min="0"
                  required
                  value={cutoverMpesa}
                  onChange={(event) => setCutoverMpesa(event.target.value)}
                />
              </Field>
              <Field label="Count note">
                <Input
                  value={cutoverNote}
                  maxLength={300}
                  onChange={(event) => setCutoverNote(event.target.value)}
                  placeholder="Counted at handover"
                />
              </Field>
              <Button type="submit" disabled={busy}>
                Save opening count
              </Button>
            </form>
          )}
          {role === "owner" && hasStatement && (
            <div className="metric-grid metrics-three">
              <Field label="Cash balance">
                <strong className="price-highlight">{formatKes(statement.cash.balance)}</strong>
              </Field>
              <Field label="M-Pesa balance">
                <strong className="price-highlight">{formatKes(statement.mpesa.balance)}</strong>
              </Field>
              <Button type="button" variant="ghost" size="sm" onClick={() => void loadStatement()}>
                <RefreshCw size={14} />
                Refresh
              </Button>
            </div>
          )}
          {role === "staff" && (
            <p className="supporting-copy">
              Record an expense from your shift. Owner Cash and M-Pesa balances stay private.
            </p>
          )}
          <form className="form-fields" onSubmit={submit}>
            <Field label="Movement">
              <Select value={category} onValueChange={changeCategory}>
                <SelectTrigger>
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  {categories.map((item) => (
                    <SelectItem key={item} value={item}>
                      {item}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </Field>
            {category !== "Cash added" && category !== "M-Pesa charges" && (
              <Field label={category === "Moved between cash and M-Pesa" ? "From" : "Account"}>
                <Select value={account} onValueChange={(value) => setAccount(value as Account)}>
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
            {category === "Moved between cash and M-Pesa" && (
              <Field label="To">
                <Select
                  value={counterAccount}
                  onValueChange={(value) => setCounterAccount(value as Account)}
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
                type="number"
                min="1"
                step="1"
                inputMode="numeric"
                required
                value={amount}
                onFocus={(event) => event.currentTarget.select()}
                onChange={(event) => setAmount(event.target.value)}
              />
            </Field>
            <Field label="Note">
              <Input
                required
                maxLength={300}
                value={note}
                placeholder="What was this for?"
                onChange={(event) => setNote(event.target.value)}
              />
            </Field>
            <DialogFooter>
              <Button type="submit" disabled={busy}>
                {busy ? "Saving…" : "Record movement"}
              </Button>
              <Button type="button" variant="outline" onClick={() => setOpen(false)}>
                Close
              </Button>
            </DialogFooter>
            {message && (
              <p className="inline-message" role="status">
                {message}
              </p>
            )}
          </form>
        </DialogContent>
      </Dialog>
    </>
  );
}

export function MoneyStatementPanel({ data }: { data: Dashboard }) {
  const statementFn = useServerFn(getMoneyStatement);
  const [statement, setStatement] = useState<MoneyStatement | null>(null);
  const [message, setMessage] = useState("");

  useEffect(() => {
    let cancelled = false;
    void statementFn({ data: { from: 0, until: Date.now() + 1_000 } })
      .then((result) => {
        if (!cancelled) setStatement(result);
      })
      .catch((error) => {
        if (!cancelled)
          setMessage(error instanceof Error ? error.message : "Could not load the money ledger.");
      });
    return () => {
      cancelled = true;
    };
  }, [statementFn, data.changes]);

  const accounts = statement && "cash" in statement ? statement : null;
  const entries = accounts
    ? [...accounts.cash.entries, ...accounts.mpesa.entries].sort(
        (first, second) => second.occurred_at - first.occurred_at,
      )
    : [];

  return (
    <section className="section-block section-first">
      <div className="section-head">
        <div>
          <h2>Money ledger</h2>
          <p>Append-only Cash and M-Pesa balances since the opening count</p>
        </div>
        <CircleDollarSign size={18} />
      </div>
      {message && (
        <p className="inline-message" role="status">
          {message}
        </p>
      )}
      {statement && "cutover_required" in statement && (
        <p className="supporting-copy">
          Opening count required. Use Money on Counter to enter the physical Cash and M-Pesa
          balances; older records remain history.
        </p>
      )}
      {accounts && (
        <>
          <div className="metric-grid metrics-three">
            <div className="metric">
              <p className="metric-label">Cash balance</p>
              <p className="metric-value">{formatKes(accounts.cash.balance)}</p>
              <p className="metric-note">
                In {formatKes(accounts.cash.in)} · out {formatKes(accounts.cash.out)}
              </p>
            </div>
            <div className="metric">
              <p className="metric-label">M-Pesa balance</p>
              <p className="metric-value">{formatKes(accounts.mpesa.balance)}</p>
              <p className="metric-note">
                In {formatKes(accounts.mpesa.in)} · out {formatKes(accounts.mpesa.out)}
              </p>
            </div>
            <div className="metric">
              <p className="metric-label">Opening count</p>
              <p className="metric-value">
                {formatKes(accounts.cash.opening + accounts.mpesa.opening)}
              </p>
              <p className="metric-note">Cash + M-Pesa at cutover</p>
            </div>
          </div>
          {entries.length > 0 && (
            <div className="data-list mt-3">
              {entries.slice(0, 12).map((entry) => (
                <div className="data-row" key={`${entry.account}-${entry.id}`}>
                  <div className="data-row-main">
                    <strong>
                      {entry.category} · {entry.account === "mpesa" ? "M-Pesa" : "Cash"}
                    </strong>
                    <span>
                      {entry.note || entry.reason || "Money movement"} ·{" "}
                      {new Date(entry.occurred_at).toLocaleString("en-KE")}
                    </span>
                  </div>
                  <div className="data-row-side">
                    <strong className={entry.effect < 0 ? "neg" : ""}>
                      {entry.effect > 0 ? "+" : ""}
                      {formatKes(entry.effect)}
                    </strong>
                    {entry.owner_flagged && <span className="status-chip warn">Late sync</span>}
                  </div>
                </div>
              ))}
            </div>
          )}
        </>
      )}
    </section>
  );
}
