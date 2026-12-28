import { useState, type FormEvent } from "react";
import { useServerFn } from "@tanstack/react-start";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { setShift, shiftExpected } from "@/lib/kaunta.functions";
import { formatKes } from "@/lib/kaunta.rules";
import { type Dashboard, EmptyNote, Field } from "./shared";
import { runOffline, offlineResultMessage } from "@/lib/kaunta.offline.execution";

type Expected = {
  cash: number;
  mpesa: number;
  debt: number;
};

/** Owner-only bar handover review. Staff use their own count-first dialog. */
export function OwnerShiftPanel({
  data,
  onRefresh,
}: {
  data: Dashboard;
  onRefresh: () => Promise<void>;
}) {
  const expectedFn = useServerFn(shiftExpected);
  const setShiftFn = useServerFn(setShift);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [expected, setExpected] = useState<Expected | null>(null);
  const [cash, setCash] = useState("");
  const [mpesa, setMpesa] = useState("");
  const [debt, setDebt] = useState("");
  const [note, setNote] = useState("");
  const [message, setMessageState] = useState("");
  const [messageKind, setMessageKind] = useState<"success" | "error">("error");
  function setMessage(text: string, kind: "success" | "error" = "error") {
    setMessageState(text);
    setMessageKind(kind);
  }
  const [busy, setBusy] = useState(false);
  const openShifts = data.shifts.filter((shift) => shift.close_at === null);
  const selected = openShifts.find((shift) => shift.id === selectedId) ?? null;

  async function reviewShift(shiftId: string) {
    setSelectedId(shiftId);
    setExpected(null);
    setCash("");
    setMpesa("");
    setDebt("");
    setNote("");
    setMessage("");
    try {
      const result = await expectedFn({ data: { shiftId } });
      setExpected({
        cash: result.expected_cash,
        mpesa: result.expected_mpesa,
        debt: result.expected_deni,
      });
      setCash(String(result.expected_cash));
      setMpesa(String(result.expected_mpesa));
      setDebt(String(result.expected_deni));
    } catch (error) {
      setMessage(error instanceof Error ? error.message : "Could not load shift expectations.");
    }
  }

  async function closeShift(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!selected) return;
    const countedCash = Number(cash) || 0;
    const countedMpesa = Number(mpesa) || 0;
    const countedDebt = Number(debt) || 0;
    const differs =
      expected !== null &&
      (countedCash !== expected.cash ||
        countedMpesa !== expected.mpesa ||
        countedDebt !== expected.debt);
    if (differs && !note.trim()) {
      setMessage("Explain the difference before saving this handover.");
      return;
    }
    setBusy(true);
    setMessage("");
    try {
      const operationId = crypto.randomUUID();
      const execution = await runOffline(
        data,
        "shift",
        {
          action: "close",
          id: selected.id,
          cash: countedCash,
          mpesa: countedMpesa,
          debt: countedDebt,
          counts: {
            ...(note.trim() ? { variance_note: note.trim() } : {}),
            operation_id: operationId,
          },
          operationId,
          occurredAt: Date.now(),
        },
        setShiftFn,
      );
      setSelectedId(null);
      setExpected(null);
      setMessage(
        offlineResultMessage(execution, "Shift handover saved."),
        execution.status === "conflict" ? "error" : "success",
      );
      if (execution.status === "synced") await onRefresh();
    } catch (error) {
      setMessage(error instanceof Error ? error.message : "Could not close this shift.");
    } finally {
      setBusy(false);
    }
  }

  return (
    <section className="section-block section-first owner-shift-panel">
      <div className="section-head">
        <div>
          <h2>Bar shift handover</h2>
          <p>Review any operator’s open shift or save its physical closing count</p>
        </div>
      </div>
      {openShifts.length === 0 ? (
        <EmptyNote>No open shifts on this bar.</EmptyNote>
      ) : (
        <div className="data-list">
          {openShifts.map((shift) => (
            <div className="data-row" key={shift.id}>
              <div className="data-row-main">
                <strong>{shift.user_name || "Team member"}</strong>
                <span>Opened {new Date(shift.open_at).toLocaleString("en-KE")}</span>
              </div>
              <Button
                type="button"
                size="sm"
                variant="outline"
                onClick={() => void reviewShift(shift.id)}
              >
                Review / close
              </Button>
            </div>
          ))}
        </div>
      )}
      {selected && (
        <form className="form-grid mt-3" onSubmit={closeShift}>
          <p className="supporting-copy wide">
            {selected.user_name || "Team member"} ·{" "}
            {expected ? "Expected totals loaded" : "Enter physical counts"}
          </p>
          <Field label="Counted Cash · KES">
            <Input
              type="number"
              min="0"
              required
              value={cash}
              onChange={(event) => setCash(event.target.value)}
            />
            {expected && <p className="metric-note">System expects {formatKes(expected.cash)}</p>}
          </Field>
          <Field label="Counted M-Pesa · KES">
            <Input
              type="number"
              min="0"
              required
              value={mpesa}
              onChange={(event) => setMpesa(event.target.value)}
            />
            {expected && <p className="metric-note">System expects {formatKes(expected.mpesa)}</p>}
          </Field>
          <Field label="Counted debt · KES">
            <Input
              type="number"
              min="0"
              required
              value={debt}
              onChange={(event) => setDebt(event.target.value)}
            />
            {expected && <p className="metric-note">System expects {formatKes(expected.debt)}</p>}
          </Field>
          <Field label="Difference note (required when counts differ)">
            <Input value={note} maxLength={300} onChange={(event) => setNote(event.target.value)} />
          </Field>
          {message && (
            <p
              className={`inline-message wide${messageKind === "success" ? " success" : ""}`}
              role={messageKind === "error" ? "alert" : "status"}
            >
              {message}
            </p>
          )}
          <div className="wide button-row">
            <Button type="submit" disabled={busy}>
              {busy ? "Saving…" : "Save handover"}
            </Button>
            <Button type="button" variant="outline" onClick={() => setSelectedId(null)}>
              Cancel
            </Button>
          </div>
        </form>
      )}
      {!selected && message && (
        <p
          className={`inline-message${messageKind === "success" ? " success" : ""}`}
          role={messageKind === "error" ? "alert" : "status"}
        >
          {message}
        </p>
      )}
    </section>
  );
}
