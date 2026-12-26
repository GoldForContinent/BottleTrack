import { useEffect, useState, type FormEvent } from "react";
import { useServerFn } from "@tanstack/react-start";
import {
  Activity,
  ArrowDownToLine,
  BookOpen,
  Boxes,
  CircleDollarSign,
  ClipboardCheck,
  Copy,
  CreditCard,
  Eye,
  EyeOff,
  History,
  Pencil,
  Plus,
  RefreshCw,
  ShieldCheck,
  Users,
  X,
} from "lucide-react";
import type { LucideIcon } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { supabase } from "@/integrations/supabase/client";
import {
  createManualPaymentRequest,
  getPaymentInfo,
  getSalesReport,
  regenerateJoinCode,
  renameBar,
  requestStkPayment,
  saveStaff,
  startNewDay,
  updateAccountProfile,
} from "@/lib/kaunta.functions";
import {
  formatKes,
  formatTrialRemaining,
  getSubscriptionAccess,
  normalizeKenyanPhone,
  stockUnits,
  type SubscriptionPackage,
} from "@/lib/kaunta.rules";
import {
  type Dashboard,
  type Sale,
  closeCounts,
  closeNum,
  Metric,
  Field,
  summarizeSales,
  EmptyNote,
} from "./shared";
import { runOffline, offlineResultMessage } from "@/lib/kaunta.offline.execution";
import { VarianceChip } from "./stock";
import { MoneyStatementPanel } from "./money";
import { OwnerShiftPanel } from "./owner-shifts";
import { summarizeShiftActivity } from "@/lib/kaunta.shift-summary";

export type OwnerSection = "today" | "stock" | "staff" | "money" | "settings";

export const ownerSectionItems: { id: OwnerSection; label: string; icon: LucideIcon }[] = [
  { id: "today", label: "Today", icon: Activity },
  { id: "stock", label: "Stock", icon: Boxes },
  { id: "staff", label: "Staff", icon: Users },
  { id: "money", label: "Money", icon: CircleDollarSign },
  { id: "settings", label: "Settings", icon: ShieldCheck },
];

export function OwnerDesk({
  data,
  onRefresh,
}: {
  data: Dashboard;
  onRefresh: () => Promise<void>;
}) {
  const staffFn = useServerFn(saveStaff);
  const renameBarFn = useServerFn(renameBar);
  const paymentInfoFn = useServerFn(getPaymentInfo);
  const stkFn = useServerFn(requestStkPayment);
  const manualPaymentFn = useServerFn(createManualPaymentRequest);
  const updateProfileFn = useServerFn(updateAccountProfile);
  const regenerateCodeFn = useServerFn(regenerateJoinCode);
  const newDayFn = useServerFn(startNewDay);
  const salesReportFn = useServerFn(getSalesReport);
  const [staffName, setStaffName] = useState("");
  const [staffPhone, setStaffPhone] = useState("");
  const [editingStaffId, setEditingStaffId] = useState<string | null>(null);
  //6-digit code the owner assigns; powers the phone + passcode staff door.
  const [staffPasscode, setStaffPasscode] = useState("");
  // Roster row whose passcode the owner has toggled visible.
  const [revealedStaffId, setRevealedStaffId] = useState<string | null>(null);
  const [packageId, setPackageId] = useState("");
  const [payMode, setPayMode] = useState<"manual" | "stk">("manual");
  const [stkRecoveryRequired, setStkRecoveryRequired] = useState(false);
  const [manualRef, setManualRef] = useState("");
  const [mpesaPhone, setMpesaPhone] = useState(data.profile.phone);
  const [paymentInfo, setPaymentInfo] = useState<{
    paybill: string;
    account: string;
    packages: SubscriptionPackage[];
    stkEnabled: boolean;
  } | null>(null);
  const [profileName, setProfileName] = useState(data.profile.full_name);
  const [profilePhone, setProfilePhone] = useState(data.profile.phone);
  const [barName, setBarName] = useState(data.bar?.name ?? "");
  const [message, setMessage] = useState("");
  const [busy, setBusy] = useState(false);
  const [reportRows, setReportRows] = useState<Sale[]>([]);
  const [activeSection, setActiveSection] = useState<OwnerSection>("today");
  const today = new Date();
  const [dateFrom, setDateFrom] = useState(
    new Date(today.getTime() - 6 * 86400000).toISOString().slice(0, 10),
  );
  const [dateTo, setDateTo] = useState(today.toISOString().slice(0, 10));

  const subscriptionAccess =
    data.subscriptionAccess ??
    (data.subscription
      ? getSubscriptionAccess(
          data.subscription.trial_ends_at,
          data.subscription.current_period_end,
          Date.now(),
          data.subscription.status,
        )
      : null);
  // Missing access is not permission to use the desk. Payment renewal and
  // settings remain available, but operational sections fail closed.
  const ownerDeskLocked = subscriptionAccess?.owner_locked !== false;
  const trialEnd = subscriptionAccess?.status === "trial" ? subscriptionAccess.end : null;
  const paymentControlsDisabled = trialEnd !== null;
  const trialRemaining = trialEnd === null ? "" : formatTrialRemaining(trialEnd, Date.now());

  useEffect(() => {
    if (ownerDeskLocked && activeSection !== "money" && activeSection !== "settings") {
      setActiveSection("money");
    }
  }, [activeSection, ownerDeskLocked]);

  const activePackageId = packageId || paymentInfo?.packages[0]?.id || "";
  const selectedPackage =
    paymentInfo?.packages.find((item) => item.id === activePackageId) ?? paymentInfo?.packages[0];

  useEffect(() => {
    void paymentInfoFn()
      .then(setPaymentInfo)
      .catch(() => setPaymentInfo(null));
  }, [paymentInfoFn]);

  async function addStaff(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setBusy(true);
    try {
      await staffFn({
        data: {
          ...(editingStaffId ? { id: editingStaffId } : {}),
          name: staffName,
          phone: normalizeKenyanPhone(staffPhone),
          ...(staffPasscode ? { passcode: staffPasscode } : {}),
        },
      });
      setStaffName("");
      setStaffPhone("");
      setStaffPasscode("");
      setEditingStaffId(null);
      setMessage(
        editingStaffId
          ? "Employee details saved."
          : "Employee added — they can log in with their phone and passcode.",
      );
      await onRefresh();
    } catch (error) {
      setMessage(error instanceof Error ? error.message : "Could not save employee details.");
    } finally {
      setBusy(false);
    }
  }

  async function saveBarName(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setBusy(true);
    try {
      await renameBarFn({ data: { name: barName } });
      setMessage("Bar name saved.");
      await onRefresh();
    } catch (error) {
      setMessage(error instanceof Error ? error.message : "Could not save the bar name.");
    } finally {
      setBusy(false);
    }
  }

  async function submitManualPayment(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (paymentControlsDisabled) {
      setMessage("Your free trial is still active. Payments open when it ends.");
      return;
    }
    if (!activePackageId) {
      setMessage("Choose a prepaid package first.");
      return;
    }
    setBusy(true);
    setMessage("");
    try {
      const result = await manualPaymentFn({
        data: { packageId: activePackageId, reference: manualRef },
      });
      setManualRef("");
      setMessage(
        result["already"] === true
          ? "This payment request is already recorded. An administrator will review it."
          : "Payment request sent. It is pending administrator approval.",
      );
      await onRefresh();
    } catch (error) {
      setMessage(error instanceof Error ? error.message : "Could not create the payment request.");
    } finally {
      setBusy(false);
    }
  }

  async function sendStkPayment(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (paymentControlsDisabled) {
      setMessage("Your free trial is still active. Payments open when it ends.");
      return;
    }
    if (!activePackageId) {
      setMessage("Choose a prepaid package first.");
      return;
    }
    setBusy(true);
    setMessage("");
    try {
      await stkFn({ data: { packageId: activePackageId, phone: mpesaPhone } });
      setStkRecoveryRequired(false);
      setMessage("M-Pesa prompt sent. Wait for the confirmed payment.");
      await onRefresh();
    } catch (error) {
      const message = error instanceof Error ? error.message : "Could not send the prompt.";
      setStkRecoveryRequired(
        message.includes("remains pending; contact an administrator") ||
          message.includes("checkout reference could not be saved"),
      );
      setMessage(message);
    } finally {
      setBusy(false);
    }
  }

  async function runReport(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (ownerDeskLocked) {
      setMessage("Owner reports are locked until the subscription is renewed.");
      return;
    }
    setBusy(true);
    setMessage("");
    try {
      const from = new Date(`${dateFrom}T00:00:00`).getTime();
      const until = new Date(`${dateTo}T23:59:59.999`).getTime();
      const { sales, truncated } = await salesReportFn({ data: { from, until } });
      const visible = sales.filter((sale) => !sale.drink.startsWith("_"));
      setReportRows(visible);
      setMessage(
        `Loaded ${visible.length} sale records${
          truncated
            ? " — capped at the most recent 4,000; narrow the date range for a complete report"
            : "."
        }`,
      );
    } catch (error) {
      setMessage(error instanceof Error ? error.message : "Could not load the report.");
    } finally {
      setBusy(false);
    }
  }

  async function downloadReport() {
    const rows = reportRows;
    const lines = [
      "Time,Product,Portion,Quantity,Amount KES,Payment,Customer,Staff",
      ...rows.map((sale) =>
        [
          new Date(sale.t).toISOString(),
          data.drinks.find((drink) => drink.id === sale.drink)?.name ?? sale.drink,
          sale.size,
          sale.qty,
          sale.price,
          sale.pay,
          sale.who,
          sale.staff,
        ]
          .map((cell) => `"${String(cell).replaceAll('"', '""')}"`)
          .join(","),
      ),
    ];
    const url = URL.createObjectURL(
      new Blob([lines.join("\n")], { type: "text/csv;charset=utf-8" }),
    );
    const anchor = document.createElement("a");
    anchor.href = url;
    anchor.download = `kaunta-report-${dateFrom}-${dateTo}.csv`;
    anchor.click();
    URL.revokeObjectURL(url);
  }

  const reportTotals = reportRows.reduce(
    (totals, sale) => {
      if (sale.pay in totals) totals[sale.pay as "cash" | "mpesa" | "deni"] += sale.price;
      return totals;
    },
    { cash: 0, mpesa: 0, deni: 0 },
  );
  const reportFrom = new Date(`${dateFrom}T00:00:00`).getTime();
  const reportUntil = new Date(`${dateTo}T23:59:59.999`).getTime();
  const reportReturns = reportRows.filter((sale) => sale.price < 0).length;
  const reportOwnerTakes = reportRows
    .filter((sale) => sale.pay === "owner" && sale.price > 0)
    .reduce((sum, sale) => sum + sale.price, 0);
  const reportProfit = summarizeSales(reportRows);
  const reportRestocks = data.restocks.filter(
    (item) => item.t >= reportFrom && item.t <= reportUntil,
  ).length;
  const reportWaste = data.waste.filter(
    (item) => item.t >= reportFrom && item.t <= reportUntil,
  ).length;
  const reportCounts = data.stocktakes.filter(
    (item) => item.t >= reportFrom && item.t <= reportUntil,
  ).length;
  const lowStockDrinks = data.drinks.filter((drink) => stockUnits(drink) <= 2);
  const orderedDrinks = [...data.drinks].sort(
    (first, second) => stockUnits(first) - stockUnits(second),
  );
  const todayStart = new Date();
  todayStart.setHours(0, 0, 0, 0);
  // Profit today comes from the day's own rows; the coverage note refuses
  // to show a confident number while buying prices are missing. Declared
  // after todayStart — a closure referencing it earlier throws at runtime
  // (TDZ) even though tsc accepts it.
  const todayProfit = summarizeSales(
    data.recentSales.filter((sale) => sale.t >= todayStart.getTime()),
  );
  const todayProfitValue =
    todayProfit.revenue === 0 && todayProfit.cost === 0 && todayProfit.uncosted > 0
      ? "—"
      : formatKes(todayProfit.profit);
  const todayProfitNote =
    todayProfit.uncosted > 0
      ? `${todayProfit.uncosted} sale${todayProfit.uncosted === 1 ? "" : "s"} missing buying price`
      : "Revenue after stock cost";
  const shiftSummaries = data.shifts.slice(0, 8).map((shift) => {
    const { sales, returns, ownerTakes, debt, lateSync } = summarizeShiftActivity(
      data.recentSales,
      shift,
    );
    // The handover record saved when this shift closed (counted totals,
    // float, expected, variance, explanation) — null while still open.
    const handover =
      shift.close_at === null
        ? null
        : {
            cash: shift.close_cash ?? 0,
            mpesa: shift.close_mpesa ?? 0,
            debt: shift.close_deni ?? 0,
            float: closeNum(shift, "open_float"),
            expectedCash: closeNum(shift, "expected_cash"),
            varianceCash: closeNum(shift, "variance_cash"),
            tillRestocks: closeNum(shift, "till_restocks") ?? 0,
            ownerCash: closeNum(shift, "owner_cash_takes") ?? 0,
            note:
              typeof closeCounts(shift)["variance_note"] === "string"
                ? (closeCounts(shift)["variance_note"] as string)
                : "",
          };
    return {
      shift,
      sales,
      returns,
      ownerTakes,
      debt,
      lateSync,
      handover,
    };
  });

  return (
    <div className="owner-desk">
      <div className="owner-section-nav" aria-label="Owner desk sections">
        {ownerSectionItems.map((item) => {
          const Icon = item.icon;
          return (
            <Button
              key={item.id}
              type="button"
              variant={activeSection === item.id ? "secondary" : "ghost"}
              aria-pressed={activeSection === item.id}
              disabled={ownerDeskLocked && item.id !== "money" && item.id !== "settings"}
              onClick={() => setActiveSection(item.id)}
            >
              <Icon size={15} />
              {item.label}
            </Button>
          );
        })}
      </div>
      {ownerDeskLocked && (
        <div className="banner-line banner-danger mb-4">
          <CreditCard size={16} />
          <span>
            Owner reports and desk tools are locked. Renew a package in Money to restore them.
          </span>
        </div>
      )}
      {message && (
        <p className="inline-message success mb-4" role="status">
          {message}
        </p>
      )}
      {activeSection === "today" && !ownerDeskLocked && (
        <section className="owner-pane">
          <div className="metric-grid section-first">
            <Metric
              label="Open shifts"
              value={String(data.shifts.filter((shift) => shift.close_at === null).length)}
              note="Currently serving"
            />
            <Metric
              label="Low stock"
              value={String(lowStockDrinks.length)}
              note="At or below two units"
            />
            <Metric
              label="Owner takes"
              value={formatKes(
                data.recentSales
                  .filter(
                    (sale) =>
                      sale.t >= todayStart.getTime() && sale.pay === "owner" && sale.price > 0,
                  )
                  .reduce((sum, sale) => sum + sale.price, 0),
              )}
              note="Today"
            />
            <Metric label="Profit today" value={todayProfitValue} note={todayProfitNote} />
          </div>
          <div className="content-columns">
            <section className="section-block section-first">
              <div className="section-head">
                <div>
                  <h2>Recent activity</h2>
                  <p>Latest actions on this bar</p>
                </div>
                <Activity size={18} />
              </div>
              {data.changes.length === 0 ? (
                <EmptyNote>
                  Nothing logged yet — sales, restocks, staff changes, and shifts will show up here.
                </EmptyNote>
              ) : (
                <div className="data-list">
                  {data.changes.slice(0, 8).map((change) => (
                    <div className="data-row" key={change.seq}>
                      <div className="data-row-main">
                        <strong>{change.type.replaceAll("_", " ")}</strong>
                        <span>
                          {change.uname || "Team member"} ·{" "}
                          {new Date(change.created_at).toLocaleString("en-KE")}
                        </span>
                      </div>
                    </div>
                  ))}
                </div>
              )}
            </section>
            <section className="section-block section-first">
              <div className="section-head">
                <div>
                  <h2>Recent shifts</h2>
                  <p>Returns, owner takes, and debt by operator</p>
                </div>
                <Users size={18} />
              </div>
              {shiftSummaries.length === 0 ? (
                <EmptyNote>Staff shifts will appear here after the first shift opens.</EmptyNote>
              ) : (
                <div className="data-list">
                  {shiftSummaries.map(
                    ({ shift, sales, returns, ownerTakes, debt, lateSync, handover }) => (
                      <div className="data-row" key={shift.id}>
                        <div className="data-row-main">
                          <strong>{shift.user_name || "Team member"}</strong>
                          <span>
                            {new Date(shift.open_at).toLocaleString("en-KE")} ·{" "}
                            {shift.close_at === null ? "Open shift" : "Closed"}
                          </span>
                          <span>
                            {sales} sales · {returns} returns · {ownerTakes} owner takes ·{" "}
                            {formatKes(debt)} debt
                            {lateSync > 0 && <> · {lateSync} late sync</>}
                          </span>
                          {handover && (
                            <span>
                              Handover: {formatKes(handover.cash)} cash ·{" "}
                              {formatKes(handover.mpesa)} M-Pesa · {formatKes(handover.debt)} debt
                              {handover.float !== null && <> · float {formatKes(handover.float)}</>}
                              {handover.expectedCash !== null && (
                                <>
                                  {" "}
                                  · expect {formatKes(handover.expectedCash)}
                                  {handover.varianceCash !== null &&
                                    handover.varianceCash !== 0 && (
                                      <span className="status-chip warn ml-2">
                                        {formatKes(Math.abs(handover.varianceCash))}{" "}
                                        {handover.varianceCash > 0 ? "over" : "short"}
                                      </span>
                                    )}
                                </>
                              )}
                              {handover.tillRestocks > 0 && (
                                <> · till restocks {formatKes(handover.tillRestocks)}</>
                              )}
                              {handover.ownerCash > 0 && (
                                <> · owner cash {formatKes(handover.ownerCash)}</>
                              )}
                              {handover.note && <> — “{handover.note}”</>}
                            </span>
                          )}
                        </div>
                      </div>
                    ),
                  )}
                </div>
              )}
            </section>
          </div>
        </section>
      )}

      {activeSection === "stock" && !ownerDeskLocked && (
        <section className="owner-pane">
          <div className="metric-grid metrics-three section-first">
            <Metric label="Products" value={String(data.drinks.length)} note="In the ledger" />
            <Metric
              label="Low stock"
              value={String(lowStockDrinks.length)}
              note="At or below two units"
            />
            <Metric
              label="Shelf counts"
              value={String(data.stocktakes.length)}
              note="Recent records"
            />
          </div>
          <div className="content-columns">
            <section className="section-block section-first">
              <div className="section-head">
                <div>
                  <h2>Stock watch</h2>
                  <p>Lowest quantities first</p>
                </div>
                <Boxes size={18} />
              </div>
              {orderedDrinks.length === 0 ? (
                <EmptyNote>Add the first bottle, keg, or item from Stock.</EmptyNote>
              ) : (
                <div className="data-list">
                  {orderedDrinks.map((drink) => (
                    <div className="data-row" key={drink.id}>
                      <div className="data-row-main">
                        <strong>{drink.name}</strong>
                        <span>
                          {drink.keg
                            ? "Keg"
                            : drink.goods
                              ? drink.unit || "Goods"
                              : `${drink.size} ml bottle`}
                        </span>
                      </div>
                      <div className="data-row-side">
                        <strong>
                          {stockUnits(drink).toLocaleString("en-KE", { maximumFractionDigits: 1 })}
                        </strong>
                        <span className="metric-note">
                          {drink.keg ? "ml" : drink.unit || "units"}
                        </span>
                      </div>
                      {stockUnits(drink) <= 2 && <span className="status-chip warn">Low</span>}
                    </div>
                  ))}
                </div>
              )}
            </section>
            <section className="section-block section-first">
              <div className="section-head">
                <div>
                  <h2>Physical counts</h2>
                  <p>Latest shelf checks</p>
                </div>
                <ClipboardCheck size={18} />
              </div>
              {data.stocktakes.length === 0 ? (
                <EmptyNote>
                  No shelf counts yet — save a count from Stock to check for shrinkage.
                </EmptyNote>
              ) : (
                <div className="data-list">
                  {data.stocktakes.slice(0, 8).map((take) => (
                    <div className="data-row" key={take.id}>
                      <div className="data-row-main">
                        <strong>{take.by_name || "Shelf count"}</strong>
                        <span>{new Date(take.t).toLocaleString("en-KE")}</span>
                      </div>
                      <span className="metric-note">{take.note || "Count saved"}</span>
                      <VarianceChip totals={take.totals} />
                    </div>
                  ))}
                </div>
              )}
            </section>
          </div>
        </section>
      )}

      {activeSection === "staff" && !ownerDeskLocked && (
        <section className="owner-pane">
          <div className="content-columns">
            <section>
              <div className="section-block section-first">
                <div className="section-head">
                  <div>
                    <h2>Staff roster</h2>
                    <p>Share the join code with employees who have verified email accounts.</p>
                  </div>
                  <Users size={18} />
                </div>
                <div className="banner-line">
                  <ShieldCheck size={15} />
                  <span>
                    Bar code <strong>{data.bar?.join_code ?? "—"}</strong> ·{" "}
                    <Button
                      variant="link"
                      className="h-auto p-0"
                      onClick={() => void navigator.clipboard.writeText(data.bar?.join_code ?? "")}
                    >
                      Copy code
                      <Copy size={12} />
                    </Button>
                  </span>
                </div>
                <div className="data-list mt-3">
                  {data.staff.map((staff) => (
                    <div className="data-row" key={staff.id}>
                      <div className="data-row-main">
                        <strong>{staff.full_name}</strong>
                        <span>
                          {staff.phone || "No phone"}
                          {staff.auth_user_id ? " · Account linked" : " · Waiting to join"}
                        </span>
                        {revealedStaffId === staff.id && (
                          <span>
                            Passcode: <strong>{staff.passcode_plain ?? "not set"}</strong>
                          </span>
                        )}
                      </div>
                      <div className="button-row">
                        <Button
                          variant="ghost"
                          size="icon"
                          aria-label={
                            revealedStaffId === staff.id
                              ? `Hide passcode for ${staff.full_name}`
                              : `Show passcode for ${staff.full_name}`
                          }
                          onClick={() =>
                            setRevealedStaffId((current) =>
                              current === staff.id ? null : staff.id,
                            )
                          }
                        >
                          {revealedStaffId === staff.id ? <EyeOff size={14} /> : <Eye size={14} />}
                        </Button>
                        <Button
                          variant="ghost"
                          size="icon"
                          aria-label={`Edit ${staff.full_name}`}
                          onClick={() => {
                            setEditingStaffId(staff.id);
                            setStaffName(staff.full_name);
                            setStaffPhone(staff.phone);
                            setStaffPasscode("");
                          }}
                        >
                          <Pencil size={14} />
                        </Button>
                        <Button
                          variant="ghost"
                          size="icon"
                          aria-label={`Remove ${staff.full_name}`}
                          onClick={async () => {
                            if (!window.confirm(`Remove ${staff.full_name} from this roster?`))
                              return;
                            await staffFn({
                              data: {
                                id: staff.id,
                                name: staff.full_name,
                                phone: staff.phone || "0000000",
                                remove: true,
                              },
                            });
                            await onRefresh();
                          }}
                        >
                          <X size={14} />
                        </Button>
                      </div>
                    </div>
                  ))}
                </div>
                <form className="form-fields" onSubmit={addStaff}>
                  <Field label="Employee name">
                    <Input
                      value={staffName}
                      onChange={(event) => setStaffName(event.target.value)}
                      required
                      maxLength={60}
                    />
                  </Field>
                  <Field label="Phone">
                    <Input
                      type="tel"
                      value={staffPhone}
                      onChange={(event) => setStaffPhone(event.target.value)}
                      required
                      placeholder="07xx xxx xxx"
                    />
                  </Field>
                  <Field
                    label={
                      editingStaffId
                        ? "New passcode (leave blank to keep)"
                        : "Passcode for staff login"
                    }
                  >
                    <Input
                      type="password"
                      inputMode="numeric"
                      maxLength={6}
                      pattern="\d{6}"
                      value={staffPasscode}
                      onChange={(event) => setStaffPasscode(event.target.value)}
                      required={!editingStaffId}
                      placeholder="6 digits"
                    />
                  </Field>
                  <div className="button-row">
                    <Button variant="outline" type="submit" disabled={busy}>
                      {editingStaffId ? (
                        "Save employee"
                      ) : (
                        <>
                          <Plus size={14} />
                          Add employee
                        </>
                      )}
                    </Button>
                    {editingStaffId && (
                      <Button
                        variant="ghost"
                        type="button"
                        onClick={() => {
                          setEditingStaffId(null);
                          setStaffName("");
                          setStaffPhone("");
                          setStaffPasscode("");
                        }}
                      >
                        Cancel edit
                      </Button>
                    )}
                  </div>
                </form>
              </div>
            </section>
            <section className="section-block section-first">
              <div className="section-head">
                <div>
                  <h2>Recent shifts</h2>
                  <p>Sales, returns, owner takes, and debt</p>
                </div>
                <History size={18} />
              </div>
              {shiftSummaries.length === 0 ? (
                <EmptyNote>
                  No shifts yet — open one from the top of the screen to start tracking the till.
                </EmptyNote>
              ) : (
                <div className="data-list">
                  {shiftSummaries.map(
                    ({ shift, sales, returns, ownerTakes, debt, lateSync, handover }) => (
                      <div className="data-row" key={shift.id}>
                        <div className="data-row-main">
                          <strong>{shift.user_name || "Team member"}</strong>
                          <span>
                            {new Date(shift.open_at).toLocaleString("en-KE")} ·{" "}
                            {shift.close_at === null ? "Open" : "Closed"}
                          </span>
                          <span>
                            {sales} sales · {returns} returns · {ownerTakes} owner takes ·{" "}
                            {formatKes(debt)} debt
                            {lateSync > 0 && <> · {lateSync} late sync</>}
                          </span>
                          {handover && (
                            <span>
                              Handover: {formatKes(handover.cash)} cash ·{" "}
                              {formatKes(handover.mpesa)} M-Pesa · {formatKes(handover.debt)} debt
                              {handover.float !== null && <> · float {formatKes(handover.float)}</>}
                              {handover.expectedCash !== null && (
                                <>
                                  {" "}
                                  · expect {formatKes(handover.expectedCash)}
                                  {handover.varianceCash !== null &&
                                    handover.varianceCash !== 0 && (
                                      <span className="status-chip warn ml-2">
                                        {formatKes(Math.abs(handover.varianceCash))}{" "}
                                        {handover.varianceCash > 0 ? "over" : "short"}
                                      </span>
                                    )}
                                </>
                              )}
                              {handover.tillRestocks > 0 && (
                                <> · till restocks {formatKes(handover.tillRestocks)}</>
                              )}
                              {handover.ownerCash > 0 && (
                                <> · owner cash {formatKes(handover.ownerCash)}</>
                              )}
                              {handover.note && <> — “{handover.note}”</>}
                            </span>
                          )}
                        </div>
                      </div>
                    ),
                  )}
                </div>
              )}
            </section>
          </div>
          <OwnerShiftPanel data={data} onRefresh={onRefresh} />
        </section>
      )}

      {activeSection === "money" && (
        <div className="owner-pane">
          {!ownerDeskLocked && <MoneyStatementPanel data={data} />}
          <div className="content-columns">
            {!ownerDeskLocked && (
              <section>
                <div className="section-block section-first">
                  <div className="section-head">
                    <div>
                      <h2>Seven-day report</h2>
                      <p>Filter, copy, or download recorded sales</p>
                    </div>
                    <BookOpen size={18} />
                  </div>
                  <form className="form-grid" onSubmit={runReport}>
                    <Field label="From">
                      <Input
                        type="date"
                        value={dateFrom}
                        onChange={(event) => setDateFrom(event.target.value)}
                      />
                    </Field>
                    <Field label="To">
                      <Input
                        type="date"
                        value={dateTo}
                        onChange={(event) => setDateTo(event.target.value)}
                      />
                    </Field>
                    <div className="wide button-row">
                      <Button type="submit" variant="outline" disabled={busy}>
                        <RefreshCw size={14} />
                        Load report
                      </Button>
                      <Button
                        type="button"
                        variant="ghost"
                        disabled={reportRows.length === 0}
                        onClick={downloadReport}
                      >
                        <ArrowDownToLine size={14} />
                        Download CSV
                      </Button>
                      <Button
                        type="button"
                        variant="ghost"
                        disabled={reportRows.length === 0}
                        onClick={() =>
                          void navigator.clipboard.writeText(
                            `Kaunta report ${dateFrom} to ${dateTo}\nCash ${formatKes(reportTotals.cash)} · M-Pesa ${formatKes(reportTotals.mpesa)} · Debt ${formatKes(reportTotals.deni)} · Owner takes ${formatKes(reportOwnerTakes)}`,
                          )
                        }
                      >
                        <Copy size={14} />
                        Copy totals
                      </Button>
                    </div>
                  </form>
                  {reportRows.length > 0 && (
                    <div className="metric-grid mt-3">
                      <Metric
                        label="Cash"
                        value={formatKes(reportTotals.cash)}
                        note="Selected range"
                      />
                      <Metric
                        label="M-Pesa"
                        value={formatKes(reportTotals.mpesa)}
                        note="Selected range"
                      />
                      <Metric
                        label="Debt"
                        value={formatKes(reportTotals.deni)}
                        note="Selected range"
                      />
                      <Metric
                        label="Owner takes"
                        value={formatKes(reportOwnerTakes)}
                        note="Selected range"
                      />
                      <Metric
                        label="Sales"
                        value={String(reportRows.filter((sale) => sale.price > 0).length)}
                        note="Selected range"
                      />
                      <Metric
                        label="Stock cost"
                        value={formatKes(reportProfit.cost)}
                        note="Cost of what sold"
                      />
                      <Metric
                        label="Profit"
                        value={formatKes(reportProfit.profit)}
                        note={
                          reportProfit.uncosted > 0
                            ? `${reportProfit.uncosted} sale${reportProfit.uncosted === 1 ? "" : "s"} missing buying price`
                            : "Revenue after stock cost"
                        }
                      />
                    </div>
                  )}
                  {reportRows.length > 0 && (
                    <div className="banner-line mt-3">
                      <BookOpen size={15} />
                      <span>
                        From {dateFrom} to {dateTo}:{" "}
                        {reportRows.filter((sale) => sale.price > 0 && sale.pay !== "owner").length}{" "}
                        sales, {formatKes(reportTotals.cash + reportTotals.mpesa)} collected,{" "}
                        {formatKes(reportTotals.deni)} added to customer debt, {reportReturns}{" "}
                        returns, {reportRestocks} restocks, {reportWaste} stock losses,{" "}
                        {reportCounts} shelf counts, {formatKes(reportOwnerTakes)} in owner takes,
                        and {formatKes(reportProfit.profit)} profit after stock cost.
                      </span>
                    </div>
                  )}
                </div>
              </section>
            )}
            <section>
              <div className="section-block section-first">
                <div className="section-head">
                  <div>
                    <h2>Prepaid subscription</h2>
                    <p>
                      {paymentControlsDisabled
                        ? "Your free trial is active; payment options open after the trial."
                        : "Choose a package, then pay or request admin review"}
                    </p>
                  </div>
                  <CreditCard size={18} />
                </div>
                <p className="price-highlight">
                  {selectedPackage ? formatKes(selectedPackage.amount_ksh) : "Choose a package"}
                  {selectedPackage && (
                    <span className="metric-note">
                      {" "}
                      / {selectedPackage.days} day{selectedPackage.days === 1 ? "" : "s"}
                    </span>
                  )}
                </p>
                <p className="supporting-copy mt-2">
                  Status: {subscriptionAccess?.status.replaceAll("_", " ") ?? "suspended"}
                </p>
                {subscriptionAccess && subscriptionAccess.end > 0 && (
                  <p className="field-help">
                    Current access ends {new Date(subscriptionAccess.end).toLocaleString("en-KE")}.
                  </p>
                )}
                {trialEnd !== null && (
                  <div className="banner-line mt-3" role="status">
                    <CreditCard size={16} />
                    <span>
                      Free trial active: {trialRemaining} remaining. Payments open after{" "}
                      {new Date(trialEnd).toLocaleString("en-KE")}.
                    </span>
                  </div>
                )}
                {subscriptionAccess?.owner_locked && (
                  <div className="banner-line banner-danger mt-3">
                    <CreditCard size={16} />
                    <span>Owner reports are locked. Renew a package to restore them.</span>
                  </div>
                )}
                <div className="form-fields mt-3">
                  <Field label="Prepaid package">
                    <Select
                      value={activePackageId}
                      onValueChange={setPackageId}
                      disabled={paymentControlsDisabled}
                    >
                      <SelectTrigger aria-label="Prepaid package">
                        <SelectValue placeholder="Loading packages…" />
                      </SelectTrigger>
                      <SelectContent>
                        {paymentInfo?.packages.map((item) => (
                          <SelectItem key={item.id} value={item.id}>
                            {item.label} · {formatKes(item.amount_ksh)}
                          </SelectItem>
                        ))}
                      </SelectContent>
                    </Select>
                  </Field>
                  <Field label="Payment method">
                    <Select
                      value={payMode}
                      onValueChange={(value) => setPayMode(value as "manual" | "stk")}
                      disabled={paymentControlsDisabled}
                    >
                      <SelectTrigger aria-label="Payment method">
                        <SelectValue />
                      </SelectTrigger>
                      <SelectContent>
                        <SelectItem value="manual">Pay Bill + code</SelectItem>
                        {paymentInfo?.stkEnabled && (
                          <SelectItem value="stk">M-Pesa prompt</SelectItem>
                        )}
                      </SelectContent>
                    </Select>
                  </Field>
                </div>
                {payMode === "stk" && paymentInfo?.stkEnabled ? (
                  <div className="section-block">
                    <form className="form-fields" onSubmit={sendStkPayment}>
                      <Field label="Owner’s M-Pesa phone">
                        <Input
                          type="tel"
                          aria-label="Owner M-Pesa phone"
                          value={mpesaPhone}
                          onChange={(event) => setMpesaPhone(event.target.value)}
                          placeholder="07xx xxx xxx"
                          disabled={paymentControlsDisabled}
                          required
                        />
                      </Field>
                      <Button
                        disabled={
                          busy || paymentControlsDisabled || !selectedPackage || stkRecoveryRequired
                        }
                      >
                        <CreditCard size={14} />
                        Send M-Pesa prompt
                      </Button>
                    </form>
                    {stkRecoveryRequired && (
                      <p className="field-help mt-2" role="alert">
                        A previous M-Pesa response is uncertain. Use Pay Bill while an administrator
                        reconciles the pending payment.
                      </p>
                    )}
                  </div>
                ) : (
                  <div className="section-block">
                    <p className="metric-label">Pay Bill + code</p>
                    <p className="supporting-copy mt-2">
                      Pay{" "}
                      {selectedPackage
                        ? formatKes(selectedPackage.amount_ksh)
                        : "the selected package"}{" "}
                      to Pay Bill {paymentInfo?.paybill || "not configured"}, account{" "}
                      <strong>{paymentInfo?.account || data.bar?.slug}</strong>, then submit the
                      transaction code for administrator review.
                    </p>
                    <form className="form-fields" onSubmit={submitManualPayment}>
                      <Field label="M-Pesa transaction code">
                        <Input
                          aria-label="M-Pesa transaction code"
                          value={manualRef}
                          onChange={(event) => setManualRef(event.target.value.toUpperCase())}
                          maxLength={40}
                          disabled={paymentControlsDisabled}
                          required
                        />
                      </Field>
                      <Button
                        type="submit"
                        variant="outline"
                        disabled={busy || paymentControlsDisabled || !selectedPackage}
                      >
                        Request admin approval
                      </Button>
                    </form>
                    <p className="field-help">Owners cannot approve their own payment.</p>
                  </div>
                )}
                {data.payments.length > 0 && (
                  <div className="data-list">
                    {data.payments.slice(0, 5).map((item) => (
                      <div className="data-row" key={item.id}>
                        <div className="data-row-main">
                          <strong>
                            {item.status === "paid"
                              ? "Paid"
                              : item.status === "pending"
                                ? "Pending approval"
                                : item.status === "rejected"
                                  ? "Rejected"
                                  : "Failed"}
                          </strong>
                          <span>
                            {new Date(item.created_at).toLocaleDateString("en-KE")} ·{" "}
                            {item.mpesa_ref || item.checkout_id || "M-Pesa"}
                          </span>
                        </div>
                        <strong>{formatKes(item.amount)}</strong>
                      </div>
                    ))}
                  </div>
                )}
              </div>
            </section>
          </div>
        </div>
      )}

      {activeSection === "settings" && (
        <section className="owner-pane section-block section-first">
          <div className="section-head">
            <div>
              <h2>Account settings</h2>
              <p>Bar, owner profile, work day, and password</p>
            </div>
            <ShieldCheck size={18} />
          </div>
          <form className="form-fields" onSubmit={saveBarName}>
            <Field label="Bar name">
              <Input
                value={barName}
                onChange={(event) => setBarName(event.target.value)}
                required
                maxLength={60}
              />
            </Field>
            <Button type="submit" variant="outline" disabled={busy || ownerDeskLocked}>
              Save bar name
            </Button>
          </form>
          <form
            className="form-fields"
            onSubmit={async (event) => {
              event.preventDefault();
              setBusy(true);
              try {
                await updateProfileFn({ data: { name: profileName, phone: profilePhone } });
                setMessage("Profile saved.");
                await onRefresh();
              } catch (error) {
                setMessage(error instanceof Error ? error.message : "Could not save profile.");
              } finally {
                setBusy(false);
              }
            }}
          >
            <Field label="Your name">
              <Input
                value={profileName}
                onChange={(event) => setProfileName(event.target.value)}
                required
              />
            </Field>
            <Field label="Phone">
              <Input
                type="tel"
                value={profilePhone}
                onChange={(event) => setProfilePhone(event.target.value)}
              />
            </Field>
            <Button type="submit" variant="outline" disabled={busy}>
              Save profile
            </Button>
          </form>
          <div className="button-row mt-3">
            <Button
              variant="outline"
              disabled={ownerDeskLocked}
              onClick={async () => {
                if (!window.confirm("Start a new business day and reset the sold-today totals?"))
                  return;
                try {
                  const execution = await runOffline(
                    data,
                    "new_day",
                    { operationId: crypto.randomUUID(), occurredAt: Date.now() },
                    async () => newDayFn(),
                  );
                  if (execution.status === "synced") await onRefresh();
                  setMessage(offlineResultMessage(execution, "A new business day has started."));
                } catch (error) {
                  setMessage(error instanceof Error ? error.message : "Could not start the day.");
                }
              }}
            >
              <RefreshCw size={14} />
              Start new day
            </Button>
            <Button
              variant="outline"
              disabled={ownerDeskLocked}
              onClick={async () => {
                if (
                  !window.confirm(
                    "Replace the current six-digit staff code? Anyone using the old code will need the new one.",
                  )
                )
                  return;
                try {
                  const result = await regenerateCodeFn();
                  await onRefresh();
                  setMessage(`New staff code: ${JSON.stringify(result)}`);
                } catch (error) {
                  setMessage(error instanceof Error ? error.message : "Could not change the code.");
                }
              }}
            >
              <ShieldCheck size={14} />
              Change staff code
            </Button>
          </div>
          <PasswordChange />
        </section>
      )}
    </div>
  );
}

export function PasswordChange() {
  const [current, setCurrent] = useState("");
  const [next, setNext] = useState("");
  const [message, setMessage] = useState("");
  const [busy, setBusy] = useState(false);
  return (
    <form
      className="section-block form-fields"
      onSubmit={async (event) => {
        event.preventDefault();
        setBusy(true);
        setMessage("");
        const { error } = await supabase.auth.updateUser({
          password: next,
          current_password: current,
        });
        setBusy(false);
        if (error) {
          setMessage(error.message);
          return;
        }
        setCurrent("");
        setNext("");
        setMessage("Password updated.");
      }}
    >
      <p className="metric-label">Change password</p>
      <Field label="Current password">
        <Input
          type="password"
          autoComplete="current-password"
          value={current}
          onChange={(event) => setCurrent(event.target.value)}
          required
        />
      </Field>
      <Field label="New password">
        <Input
          type="password"
          autoComplete="new-password"
          value={next}
          onChange={(event) => setNext(event.target.value)}
          required
          minLength={6}
        />
      </Field>
      {message && (
        <p className="inline-message success" role="status">
          {message}
        </p>
      )}
      <Button type="submit" variant="outline" disabled={busy}>
        {busy ? "Saving…" : "Save password"}
      </Button>
    </form>
  );
}
