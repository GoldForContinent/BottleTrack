import {
  useEffect,
  useMemo,
  useRef,
  useState,
  type Dispatch,
  type FormEvent,
  type ReactNode,
  type SetStateAction,
} from "react";
import { createFileRoute, Link } from "@tanstack/react-router";
import { queryOptions, useQueryClient, useSuspenseQuery } from "@tanstack/react-query";
import { useServerFn } from "@tanstack/react-start";
import { z } from "zod";
import {
  Activity,
  ArrowDownToLine,
  ArrowRight,
  Beer,
  Bell,
  BookOpen,
  Boxes,
  Check,
  CheckCircle2,
  ChevronDown,
  CircleDollarSign,
  ClipboardCheck,
  CloudOff,
  Copy,
  CreditCard,
  Eye,
  EyeOff,
  FileText,
  History,
  LayoutDashboard,
  LogOut,
  Minus,
  PackagePlus,
  Pencil,
  Plus,
  RefreshCw,
  RotateCcw,
  ShieldCheck,
  Sun,
  Users,
  Wifi,
  X,
} from "lucide-react";
import type { LucideIcon } from "lucide-react";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "@/components/ui/collapsible";
import { Input } from "@/components/ui/input";
import { Switch } from "@/components/ui/switch";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { supabase } from "@/integrations/supabase/client";
import {
  adjustDebt,
  changePlan,
  claimStaffAccount,
  confirmManualPayment,
  createBarAccount,
  getDashboard,
  getPaymentInfo,
  getSalesReport,
  manageBarrels,
  recordOwnerCashTake,
  recordRestock,
  recordSale,
  recordWaste,
  regenerateJoinCode,
  renameBar,
  requestStkPayment,
  removeDrink,
  returnSale,
  saveDrink,
  saveStaff,
  saveStocktake,
  setShift,
  shiftExpected,
  startNewDay,
  updateAccountProfile,
} from "@/lib/kaunta.functions";
import {
  formatKes,
  getSubscriptionStatus,
  normalizeKenyanPhone,
  portionOptions,
  portionPour,
  stockUnits,
} from "@/lib/kaunta.rules";
import {
  acknowledgeOutbox,
  appendOutbox,
  readOutbox,
  type PendingSale,
} from "@/lib/kaunta.offline";
import type { Tables } from "@/integrations/supabase/types";

type Dashboard = Awaited<ReturnType<typeof getDashboard>>;
type Drink = Tables<"drinks">;
type Sale = Tables<"sales">;
type Tab = "overview" | "counter" | "stock" | "debts" | "history" | "owner";
type PaymentType = "cash" | "mpesa" | "deni" | "owner";
type CupOption = { label: string; ml: number; price: number };
type RoundLine = {
  operationId: string;
  drinkId: string;
  size: string;
  quantity: number;
  unitPrice: number;
  label: string;
};

const dashboardQuery = queryOptions({
  queryKey: ["kaunta", "dashboard"],
  queryFn: async () => {
    if (typeof window !== "undefined") {
      const { data } = await supabase.auth.getSession();
      const userId = data.session?.user.id;
      if (!navigator.onLine && userId) {
        try {
          const cached = window.localStorage.getItem(`kaunta:dashboard:${userId}`);
          if (cached) return JSON.parse(cached) as Dashboard;
        } catch {
          // Corrupt or unreadable cache — fall through to a network fetch.
        }
      }
    }
    const result = await getDashboard();
    if (typeof window !== "undefined") {
      try {
        window.localStorage.setItem(`kaunta:dashboard:${result.user.id}`, JSON.stringify(result));
      } catch {
        // Quota exceeded or storage blocked: the in-memory result still works;
        // a failed cache write must never fail the dashboard query itself.
      }
    }
    return result;
  },
  staleTime: 30_000,
});

export const Route = createFileRoute("/_authenticated/app")({
  head: () => ({
    meta: [
      { title: "Kaunta Counter — Bar ledger" },
      {
        name: "description",
        content: "Record bar sales, track stock, manage customer debt, and review shifts.",
      },
      { property: "og:title", content: "Kaunta Counter — Bar ledger" },
      {
        property: "og:description",
        content: "Record bar sales, track stock, manage customer debt, and review shifts.",
      },
      { property: "og:type", content: "website" },
      { name: "twitter:card", content: "summary_large_image" },
    ],
  }),
  validateSearch: z.object({
    tab: z.enum(["overview", "counter", "stock", "debts", "history", "owner"]).optional(),
  }),
  loader: ({ context }) => context.queryClient.ensureQueryData(dashboardQuery),
  component: AppPage,
});

const tabItems: { id: Tab; label: string; icon: LucideIcon }[] = [
  { id: "overview", label: "Overview", icon: LayoutDashboard },
  { id: "counter", label: "Counter", icon: Beer },
  { id: "stock", label: "Stock", icon: Boxes },
  { id: "debts", label: "Debts", icon: CircleDollarSign },
  { id: "history", label: "History", icon: History },
  { id: "owner", label: "Owner desk", icon: ShieldCheck },
];

function AppPage() {
  const { data } = useSuspenseQuery({
    ...dashboardQuery,
    refetchInterval: 30_000,
    refetchOnWindowFocus: true,
  });
  const search = Route.useSearch();
  const queryClient = useQueryClient();
  const createBarFn = useServerFn(createBarAccount);
  const claimStaffFn = useServerFn(claimStaffAccount);
  const recordSaleFn = useServerFn(recordSale);
  const setShiftFn = useServerFn(setShift);
  const shiftExpectedFn = useServerFn(shiftExpected);
  const [activeTab, setActiveTab] = useState<Tab>(search.tab ?? "overview");
  const [online, setOnline] = useState(true);
  const [pendingSales, setPendingSales] = useState<PendingSale[]>([]);
  const [round, setRound] = useState<RoundLine[]>([]);
  const [roundId, setRoundId] = useState("");
  const [payment, setPayment] = useState<PaymentType>("cash");
  const [customer, setCustomer] = useState("");
  const [closeShiftOpen, setCloseShiftOpen] = useState(false);
  // Optional change money placed in the drawer when the shift opens —
  // recorded once at open so it cannot be edited later at close.
  const [openFloat, setOpenFloat] = useState("");
  // Counted-till fields start blank (a hard-coded "0" could not be erased
  // on some keyboards) and are pre-filled from shift_expected_totals when
  // the close form opens.
  const [closeCash, setCloseCash] = useState("");
  const [closeMpesa, setCloseMpesa] = useState("");
  const [closeDebt, setCloseDebt] = useState("");
  const [closeExpected, setCloseExpected] = useState<{
    cash: number;
    mpesa: number;
    deni: number;
    till: number;
    owner: number;
  } | null>(null);
  const [varianceNote, setVarianceNote] = useState("");
  // Live gap between the counted figures and the system's expectation.
  const closeDiffers =
    closeExpected !== null &&
    ((Number(closeCash) || 0) !== closeExpected.cash ||
      (Number(closeMpesa) || 0) !== closeExpected.mpesa ||
      (Number(closeDebt) || 0) !== closeExpected.deni);
  // The explanation field must never flicker: it stays hidden until the
  // expected lookup has settled AND a real difference exists, then latches
  // visible until the form closes (clearing the difference back does not
  // make it vanish mid-edit).
  const [expectedSettled, setExpectedSettled] = useState(false);
  const [noteShown, setNoteShown] = useState(false);
  const showNote = expectedSettled && (closeExpected === null || closeDiffers || noteShown);
  const [notice, setNotice] = useState("");
  const [busy, setBusy] = useState(false);
  const [lightMode, setLightMode] = useState(false);
  const [chargeConfirmOpen, setChargeConfirmOpen] = useState(false);
  // Post-charge receipt: a short-lived centered card replaces the old
  // "Sale recorded." strip for sale successes. Errors and validation
  // notices keep the strip so they never vanish unasked.
  const [saleCard, setSaleCard] = useState<null | {
    kind: "recorded" | "offline";
    total: number;
    pay: string;
    count: number;
  }>(null);
  useEffect(() => {
    if (!saleCard) return;
    const timer = setTimeout(() => setSaleCard(null), 2600);
    return () => clearTimeout(timer);
  }, [saleCard]);
  // Carry-over made physical: suggest the last shift's counted cash as this
  // shift's opening float. The operator still confirms (or corrects) it once
  // before Start shift — nothing is recorded without that confirmation.
  const floatSuggestedRef = useRef(false);
  useEffect(() => {
    if (floatSuggestedRef.current || openFloat !== "") return;
    const carried = data.shifts.find((shift) => shift.close_at !== null)?.close_cash;
    if (carried !== null && carried !== undefined) {
      floatSuggestedRef.current = true;
      setOpenFloat(String(carried));
    }
  }, [data.shifts, openFloat]);

  const storageKey = `kaunta:outbox:${data.user.id}:${data.bar?.id ?? "setup"}`;

  useEffect(() => {
    if (search.tab) setActiveTab(search.tab);
  }, [search.tab]);

  useEffect(() => {
    try {
      setLightMode(window.localStorage.getItem("kaunta:light-mode") === "true");
    } catch {
      setLightMode(false);
    }
  }, []);

  useEffect(() => {
    document.documentElement.classList.toggle("light", lightMode);
    try {
      window.localStorage.setItem("kaunta:light-mode", String(lightMode));
    } catch {
      // Theme selection still applies for this session when storage is unavailable.
    }
  }, [lightMode]);

  useEffect(() => {
    let cancelled = false;
    let syncInFlight = false;
    const readQueue = async () => {
      const saved = await readOutbox(storageKey);
      if (!cancelled) setPendingSales(saved);
    };
    const updateNetwork = () => setOnline(navigator.onLine);
    const syncQueue = async () => {
      updateNetwork();
      if (!navigator.onLine || !data.bar || syncInFlight) return;
      syncInFlight = true;
      try {
        let queue = await readOutbox(storageKey);
        if (!cancelled) setPendingSales(queue);
        const batch = [...queue];
        for (const sale of batch) {
          try {
            await recordSaleFn({ data: sale });
            queue = await acknowledgeOutbox(storageKey, new Set([sale.operationId]));
            if (!cancelled) setPendingSales(queue);
          } catch {
            break;
          }
        }
        if (!cancelled && batch.length > 0 && queue.length === 0) {
          await queryClient.invalidateQueries({ queryKey: ["kaunta", "dashboard"] });
        }
      } finally {
        syncInFlight = false;
      }
    };
    updateNetwork();
    window.addEventListener("online", syncQueue);
    window.addEventListener("offline", updateNetwork);
    void readQueue().then(() => {
      if (!cancelled && navigator.storage?.persist)
        void navigator.storage.persist().catch(() => false);
      if (!cancelled && navigator.onLine) void syncQueue();
    });
    return () => {
      cancelled = true;
      window.removeEventListener("online", syncQueue);
      window.removeEventListener("offline", updateNetwork);
    };
  }, [data.bar, queryClient, recordSaleFn, storageKey]);

  // Once a real difference has appeared, keep the explanation field
  // visible until the form closes — it must never vanish mid-edit.
  useEffect(() => {
    if (closeDiffers) setNoteShown(true);
  }, [closeDiffers]);

  const refresh = async () => {
    await queryClient.invalidateQueries({ queryKey: ["kaunta", "dashboard"] });
  };

  async function makeBar(name: string, plan: "small" | "club", payMode: "manual" | "stk") {
    setBusy(true);
    setNotice("");
    try {
      await createBarFn({ data: { name, plan, payMode } });
      await refresh();
      setNotice("Your bar is ready.");
    } catch (error) {
      setNotice(error instanceof Error ? error.message : "Could not set up your bar.");
    } finally {
      setBusy(false);
    }
  }

  async function joinBar(joinCode: string, name: string, phone: string) {
    setBusy(true);
    setNotice("");
    try {
      await claimStaffFn({ data: { joinCode, name, phone } });
      await refresh();
    } catch (error) {
      setNotice(error instanceof Error ? error.message : "Could not join that bar.");
    } finally {
      setBusy(false);
    }
  }

  async function queueOffline(sales: PendingSale[]) {
    const next = await appendOutbox(storageKey, sales);
    setPendingSales(next);
  }

  // Pre-charge confirmation: show the round's lines, totals and payment
  // method before anything is recorded — a mis-tapped tender is otherwise
  // only fixable by returning the sale afterwards.
  function openChargeConfirm() {
    if (round.length === 0) return;
    if (payment === "deni" && !customer.trim()) {
      setNotice("Enter the customer name before charging to debt.");
      return;
    }
    setChargeConfirmOpen(true);
  }

  async function chargeRound() {
    if (round.length === 0) return;
    if (!data.shifts.some((shift) => shift.user_id === data.user.id && shift.close_at === null)) {
      setNotice("Start a shift first — use the Start shift button at the top.");
      return;
    }
    if (payment === "deni" && !customer.trim()) {
      setNotice("Enter the customer name before charging to debt.");
      return;
    }
    setBusy(true);
    setNotice("");
    const receipt = { total: roundTotal, pay: payment, count: round.length };
    const sales = round.map((item) => ({
      drinkId: item.drinkId,
      size: item.size,
      quantity: item.quantity,
      payment,
      customer: customer.trim(),
      round: roundId,
      operationId: item.operationId,
    }));
    if (!navigator.onLine) {
      await queueOffline(sales);
      setRound([]);
      setRoundId("");
      setSaleCard({ kind: "offline", ...receipt });
      setBusy(false);
      return;
    }
    try {
      for (const sale of sales) await recordSaleFn({ data: sale });
      setRound([]);
      setRoundId("");
      setCustomer("");
      await refresh();
      setSaleCard({ kind: "recorded", ...receipt });
    } catch (error) {
      if (!navigator.onLine) {
        try {
          await queueOffline(sales);
          setRound([]);
          setRoundId("");
          setSaleCard({ kind: "offline", ...receipt });
        } catch {
          setNotice("This device could not save the sale. Keep this screen open and retry.");
        }
      } else {
        setNotice(error instanceof Error ? error.message : "Could not record this sale.");
      }
    } finally {
      setBusy(false);
    }
  }

  async function logout() {
    await supabase.auth.signOut();
    await queryClient.clear();
  }

  if (data.role === "admin") {
    return (
      <main className="page-shell app-workspace app-workspace-single">
        <section className="section-block">
          <p className="eyebrow">Kaunta Systems</p>
          <h1 className="display-title">Operator access</h1>
          <p className="lead-copy">This account manages every bar in the systems console.</p>
          <div className="button-row mt-6">
            <Button asChild>
              <Link to="/admin">
                Open systems console
                <ArrowRight size={16} />
              </Link>
            </Button>
            <Button variant="outline" onClick={logout}>
              <LogOut size={15} />
              Sign out
            </Button>
          </div>
        </section>
      </main>
    );
  }

  if (!data.role || !data.bar) {
    return (
      <SetupAccount
        profileName={data.profile.full_name}
        busy={busy}
        notice={notice}
        onMakeBar={makeBar}
        onJoinBar={joinBar}
      />
    );
  }

  const role = data.role === "owner" ? "owner" : "staff";
  const subscriptionStatus = data.subscription
    ? getSubscriptionStatus(
        data.subscription.trial_ends_at,
        data.subscription.current_period_end,
        Date.now(),
      )
    : "suspended";
  const visibleTabs = role === "owner" ? tabItems : tabItems.filter((item) => item.id !== "owner");
  const currentShift = data.shifts.find(
    (shift) => shift.user_id === data.user.id && shift.close_at === null,
  );
  // Most recent closed shift on this bar — the drawer handover the next
  // operator inherits, shown before they start their own shift.
  const previousHandover = data.shifts.find((shift) => shift.close_at !== null);
  const dayStart = new Date();
  dayStart.setHours(0, 0, 0, 0);
  const salesToday = data.recentSales.filter(
    (sale) => sale.t >= dayStart.getTime() && !sale.drink.startsWith("_"),
  );
  const collectedCash = salesToday.reduce(
    (sum, sale) => sum + (sale.pay === "cash" && sale.price > 0 ? sale.price : 0),
    0,
  );
  const collectedMpesa = salesToday.reduce(
    (sum, sale) => sum + (sale.pay === "mpesa" && sale.price > 0 ? sale.price : 0),
    0,
  );
  const debtOutstanding = data.debts.reduce((sum, debt) => sum + debt.amount, 0);
  const roundItems = round.reduce((sum, line) => sum + line.quantity, 0);
  const roundTotal = round.reduce((sum, line) => sum + line.unitPrice * line.quantity, 0);
  const navTo = (tab: Tab) => setActiveTab(tab);

  // Expected-vs-counted hint under each close-shift field. Null expected
  // = the lookup failed, so the form stays a pure manual entry.
  function closeExpectedHint(expected: number | null, counted: number) {
    if (expected === null) return null;
    const delta = counted - expected;
    return (
      <p className="metric-note">
        System expects {formatKes(expected)}
        {delta !== 0 && (
          <span className="status-chip warn ml-2">
            {formatKes(Math.abs(delta))} {delta > 0 ? "over" : "short"}
          </span>
        )}
      </p>
    );
  }

  async function submitShiftClose(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!currentShift) return;
    const countedCash = Number(closeCash) || 0;
    const countedMpesa = Number(closeMpesa) || 0;
    const countedDebt = Number(closeDebt) || 0;
    if (closeDiffers && !varianceNote.trim()) {
      setNotice("Counted totals differ from the system — add a short explanation.");
      return;
    }
    setBusy(true);
    try {
      await setShiftFn({
        data: {
          action: "close",
          id: currentShift.id,
          cash: countedCash,
          mpesa: countedMpesa,
          debt: countedDebt,
          counts: varianceNote.trim() ? { variance_note: varianceNote.trim() } : {},
        },
      });
      setCloseShiftOpen(false);
      setCloseExpected(null);
      setVarianceNote("");
      setCloseCash("");
      setCloseMpesa("");
      setCloseDebt("");
      await refresh();
      setNotice("Shift closed with the counted till totals.");
    } catch (error) {
      // The server computes its own expected totals (a sale may have landed
      // between pre-fill and submit) — if it demands an explanation, reveal
      // the field so the operator can type it.
      if (error instanceof Error && error.message.includes("explanation")) {
        setNoteShown(true);
      }
      setNotice(error instanceof Error ? error.message : "Could not close the shift.");
    } finally {
      setBusy(false);
    }
  }

  async function openShift() {
    setBusy(true);
    try {
      const floatAmount = Math.max(0, Number(openFloat) || 0);
      await setShiftFn({
        data: {
          action: "open",
          counts: floatAmount > 0 ? { open_float: floatAmount } : {},
        },
      });
      setOpenFloat("");
      await refresh();
      setNotice(
        floatAmount > 0 ? `Shift opened with a KES ${floatAmount} float.` : "Shift opened.",
      );
    } catch (error) {
      setNotice(error instanceof Error ? error.message : "Could not open the shift.");
    } finally {
      setBusy(false);
    }
  }

  return (
    <div
      className={`app-frame${activeTab === "counter" && round.length > 0 ? " has-round-dock" : ""}`}
    >
      <header className="app-topbar">
        <div className="brand-lockup">
          <span className="brand-stamp">
            <Beer size={20} />
          </span>
          <span>
            <span className="brand-name">Kaunta</span>
            <span className="brand-caption">{data.bar.name}</span>
          </span>
        </div>
        <div className="button-row">
          <span className={`status-chip${online ? " online" : " warn"}`}>
            {online ? <Wifi size={13} /> : <CloudOff size={13} />}
            {online ? "Online" : "Offline"}
            {pendingSales.length > 0 ? ` · ${pendingSales.length} queued` : ""}
          </span>
          <Button
            variant="ghost"
            size="icon"
            aria-label={lightMode ? "Switch to dark theme" : "Switch to light theme"}
            title={lightMode ? "Switch to dark theme" : "Switch to light theme"}
            onClick={() => setLightMode((current) => !current)}
          >
            <Sun size={16} />
          </Button>
          {role === "owner" && (
            <Button variant="outline" size="sm" onClick={() => navTo("owner")}>
              <ShieldCheck size={14} />
              Owner desk
            </Button>
          )}
          <Button
            variant="ghost"
            size="icon"
            aria-label="Sign out"
            title="Sign out"
            onClick={logout}
          >
            <LogOut size={16} />
          </Button>
        </div>
      </header>

      <div className="app-workspace">
        <aside className="app-rail" aria-label="Main navigation">
          <p className="app-rail-title">Bar ledger</p>
          {visibleTabs.map((item) => {
            const Icon = item.icon;
            return (
              <Button
                key={item.id}
                variant={activeTab === item.id ? "secondary" : "ghost"}
                className="app-nav-button"
                onClick={() => navTo(item.id)}
              >
                <Icon size={16} />
                {item.label}
              </Button>
            );
          })}
          <div className="section-block">
            <p className="metric-label">Signed in as</p>
            <p className="supporting-copy mt-2">{data.profile.full_name || data.user.email}</p>
            <p className="metric-note">{role === "owner" ? "Bar owner" : "Staff member"}</p>
          </div>
        </aside>

        <main className="app-main">
          {data.announcement && (
            <div className="banner-line">
              <Bell size={16} />
              <span>{data.announcement.body}</span>
            </div>
          )}
          {subscriptionStatus === "suspended" && (
            <div className="banner-line banner-danger mt-3">
              <CreditCard size={16} />
              <span>
                New sales are paused until the subscription is renewed. Your saved ledger is still
                here.
              </span>
            </div>
          )}
          {pendingSales.length > 0 && (
            <div className="banner-line mt-3">
              <CloudOff size={16} />
              <span>
                {pendingSales.length} sale{pendingSales.length === 1 ? "" : "s"} still waiting to
                sync from this device.
              </span>
            </div>
          )}

          {/* Day stats live on the Overview only — repeating them above every
              tab buries the actual page content, especially on phones. */}
          {activeTab === "overview" && (
            <div className="metric-grid metrics-three section-first">
              <Metric
                className="metric-hero"
                label="Cash today"
                value={formatKes(collectedCash)}
                note={`${salesToday.filter((sale) => sale.pay === "cash" && sale.price > 0).length} sales`}
              />
              <Metric
                label="M-Pesa today"
                value={formatKes(collectedMpesa)}
                note={`${salesToday.filter((sale) => sale.pay === "mpesa" && sale.price > 0).length} sales`}
              />
              <Metric
                label="Debt outstanding"
                value={formatKes(debtOutstanding)}
                note={`${data.debts.filter((debt) => debt.amount > 0).length} customers`}
              />
            </div>
          )}

          <div className="page-heading">
            <div>
              <p className="eyebrow">{data.bar.name}</p>
              <h1>{tabItems.find((item) => item.id === activeTab)?.label ?? "Overview"}</h1>
              <p>
                {new Date().toLocaleDateString("en-KE", {
                  weekday: "long",
                  day: "numeric",
                  month: "long",
                })}
              </p>
            </div>
            <div className="button-row">
              {currentShift ? (
                <Button
                  variant="outline"
                  size="sm"
                  onClick={() => {
                    const opening = !closeShiftOpen;
                    setCloseShiftOpen(opening);
                    if (opening && currentShift) {
                      // Pre-fill the counted fields with what the system
                      // expects — the operator corrects to the physical count.
                      setExpectedSettled(false);
                      setNoteShown(false);
                      const shiftId = currentShift.id;
                      void shiftExpectedFn({ data: { shiftId } })
                        .then((expected) => {
                          setCloseExpected({
                            cash: expected.expected_cash,
                            mpesa: expected.expected_mpesa,
                            deni: expected.expected_deni,
                            till: expected.till_restocks,
                            owner: expected.owner_cash,
                          });
                          setCloseCash(String(expected.expected_cash));
                          setCloseMpesa(String(expected.expected_mpesa));
                          setCloseDebt(String(expected.expected_deni));
                          setVarianceNote("");
                          setExpectedSettled(true);
                        })
                        .catch(() => {
                          // Lookup failed — manual entry still works, and the
                          // explanation field stays available because the
                          // server may still require it.
                          setCloseExpected(null);
                          setCloseCash("");
                          setCloseMpesa("");
                          setCloseDebt("");
                          setExpectedSettled(true);
                        });
                    }
                  }}
                >
                  <Minus size={14} />
                  End shift
                </Button>
              ) : (
                <>
                  <Input
                    type="number"
                    min="0"
                    inputMode="numeric"
                    className="w-24"
                    placeholder="Float KES"
                    aria-label="Opening float in KES"
                    value={openFloat}
                    onFocus={(event) => event.currentTarget.select()}
                    onChange={(event) => setOpenFloat(event.target.value)}
                  />
                  <Button variant="outline" size="sm" onClick={openShift} disabled={busy}>
                    <Plus size={14} />
                    Start shift
                  </Button>
                </>
              )}
              <Button
                variant="outline"
                size="sm"
                onClick={() => void refresh()}
                title="Refresh ledger"
              >
                <RefreshCw size={14} />
                Refresh
              </Button>
            </div>
          </div>
          {!currentShift && previousHandover && (
            <div className="banner-line mt-3">
              <History size={15} />
              <span>
                <strong>Last handover</strong> — {previousHandover.user_name || "Team member"},{" "}
                {new Date(previousHandover.close_at ?? 0).toLocaleString("en-KE")}:{" "}
                {formatKes(previousHandover.close_cash ?? 0)} cash ·{" "}
                {formatKes(previousHandover.close_mpesa ?? 0)} M-Pesa ·{" "}
                {formatKes(previousHandover.close_deni ?? 0)} debt
                {closeNum(previousHandover, "open_float") !== null && (
                  <> · float {formatKes(closeNum(previousHandover, "open_float") ?? 0)}</>
                )}
                {typeof closeCounts(previousHandover)["variance_note"] === "string" &&
                  closeCounts(previousHandover)["variance_note"] !== "" && (
                    <> — “{closeCounts(previousHandover)["variance_note"] as string}”</>
                  )}
              </span>
            </div>
          )}
          {closeShiftOpen && currentShift && (
            <form className="form-grid section-block" onSubmit={submitShiftClose}>
              <p className="supporting-copy wide">
                {closeExpected
                  ? "Pre-filled from the system's sales — correct each figure to what you physically count."
                  : "Enter the till totals counted at handover."}
              </p>
              <Field label="Cash · KES">
                <Input
                  type="number"
                  min="0"
                  inputMode="numeric"
                  value={closeCash}
                  onFocus={(event) => event.currentTarget.select()}
                  onChange={(event) => setCloseCash(event.target.value)}
                />
                {closeExpectedHint(closeExpected?.cash ?? null, Number(closeCash) || 0)}
                {(closeExpected?.till ?? 0) > 0 || (closeExpected?.owner ?? 0) > 0 ? (
                  <p className="metric-note">
                    Deducts {formatKes(closeExpected?.till ?? 0)} till restocks
                    {(closeExpected?.owner ?? 0) > 0 &&
                      ` · ${formatKes(closeExpected?.owner ?? 0)} owner cash`}
                  </p>
                ) : null}
              </Field>
              <Field label="M-Pesa · KES">
                <Input
                  type="number"
                  min="0"
                  inputMode="numeric"
                  value={closeMpesa}
                  onFocus={(event) => event.currentTarget.select()}
                  onChange={(event) => setCloseMpesa(event.target.value)}
                />
                {closeExpectedHint(closeExpected?.mpesa ?? null, Number(closeMpesa) || 0)}
              </Field>
              <Field label="Debt · KES">
                <Input
                  type="number"
                  min="0"
                  inputMode="numeric"
                  value={closeDebt}
                  onFocus={(event) => event.currentTarget.select()}
                  onChange={(event) => setCloseDebt(event.target.value)}
                />
                {closeExpectedHint(closeExpected?.deni ?? null, Number(closeDebt) || 0)}
              </Field>
              {showNote && (
                <Field label="Why the difference? (required when totals don't match)">
                  <Input
                    value={varianceNote}
                    maxLength={300}
                    placeholder="Change given, till purchase, missing…"
                    required={closeDiffers}
                    onChange={(event) => setVarianceNote(event.target.value)}
                  />
                </Field>
              )}
              <div className="wide button-row">
                <Button type="submit" disabled={busy}>
                  Save handover
                </Button>
                <Button type="button" variant="outline" onClick={() => setCloseShiftOpen(false)}>
                  Cancel
                </Button>
              </div>
            </form>
          )}
          {notice && (
            <div className="inline-message success mb-4" role="status">
              {notice}
            </div>
          )}
          <Dialog open={chargeConfirmOpen} onOpenChange={setChargeConfirmOpen}>
            <DialogContent>
              <DialogHeader>
                <DialogTitle>Confirm this sale</DialogTitle>
              </DialogHeader>
              <div className="data-list">
                {round.map((line) => (
                  <div className="data-row" key={line.operationId}>
                    <div className="data-row-main">
                      <strong>{line.label}</strong>
                      <span>
                        {line.quantity} × {formatKes(line.unitPrice)}
                      </span>
                    </div>
                    <div className="data-row-side">
                      <strong>{formatKes(line.unitPrice * line.quantity)}</strong>
                    </div>
                  </div>
                ))}
              </div>
              <div className="button-row">
                <span className="metric-label">Payment</span>
                <span className="status-chip">{paymentLabel(payment)}</span>
                <strong className="ml-auto">{formatKes(roundTotal)}</strong>
              </div>
              {payment === "owner" && (
                <p className="metric-note">
                  <span className="status-chip warn mr-2">Owner take</span>
                  No money enters the drawer — this records the owner taking stock.
                </p>
              )}
              {payment === "mpesa" && (
                <p className="field-help">M-Pesa payment — not counted in the drawer.</p>
              )}
              {payment === "deni" && (
                <p className="field-help">
                  Charged to {customer.trim()}’s debt account — collect later.
                </p>
              )}
              <DialogFooter>
                <Button type="button" variant="outline" onClick={() => setChargeConfirmOpen(false)}>
                  Go back &amp; edit
                </Button>
                <Button
                  type="button"
                  disabled={busy}
                  onClick={() => {
                    setChargeConfirmOpen(false);
                    void chargeRound();
                  }}
                >
                  Confirm — charge {formatKes(roundTotal)}
                </Button>
              </DialogFooter>
            </DialogContent>
          </Dialog>

          <Dialog
            open={saleCard !== null}
            onOpenChange={(open) => {
              if (!open) setSaleCard(null);
            }}
          >
            <DialogContent className="max-w-sm">
              <DialogHeader className="items-center sm:text-center">
                <CheckCircle2 size={42} className="text-[var(--positive)]" />
                <DialogTitle>
                  {saleCard?.kind === "offline" ? "Saved on this device" : "Sale recorded"}
                </DialogTitle>
              </DialogHeader>
              {saleCard && (
                <>
                  <p className="text-center text-3xl font-extrabold">{formatKes(saleCard.total)}</p>
                  <div className="flex justify-center gap-2">
                    <span className="status-chip">{paymentLabel(saleCard.pay)}</span>
                    <span className="status-chip online">
                      {saleCard.count} item{saleCard.count === 1 ? "" : "s"}
                    </span>
                  </div>
                  <p className="metric-note text-center">
                    {saleCard.kind === "offline"
                      ? "It will sync when you’re back online."
                      : "Added to today’s sales."}
                  </p>
                </>
              )}
            </DialogContent>
          </Dialog>

          {activeTab === "overview" && (
            <OverviewView data={data} salesToday={salesToday} onNavigate={navTo} />
          )}
          {activeTab === "counter" && (
            <CounterView
              data={data}
              role={role}
              round={round}
              setRound={setRound}
              roundId={roundId}
              setRoundId={setRoundId}
              payment={payment}
              setPayment={setPayment}
              customer={customer}
              setCustomer={setCustomer}
              onCharge={openChargeConfirm}
              busy={busy}
              onRefresh={refresh}
            />
          )}
          {activeTab === "stock" && <StockView data={data} role={role} onRefresh={refresh} />}
          {activeTab === "debts" && <DebtsView data={data} onRefresh={refresh} />}
          {activeTab === "history" && <HistoryView data={data} onRefresh={refresh} />}
          {activeTab === "owner" && role === "owner" && (
            <OwnerDesk data={data} onRefresh={refresh} />
          )}
        </main>
      </div>

      {activeTab === "counter" && round.length > 0 && (
        <div className="checkout-dock" role="region" aria-label="Current round">
          <div className="checkout-dock-summary">
            <span className="metric-label">Current round</span>
            <strong>
              {roundItems} item{roundItems === 1 ? "" : "s"}
            </strong>
          </div>
          <strong className="checkout-dock-total">{formatKes(roundTotal)}</strong>
          <Button onClick={openChargeConfirm} disabled={busy || !currentShift}>
            <ArrowRight size={16} />
            {busy ? "Recording…" : currentShift ? "Charge round" : "Start a shift first"}
          </Button>
        </div>
      )}

      <nav className="mobile-nav" aria-label="Mobile navigation">
        {visibleTabs
          .filter((item) => item.id !== "owner")
          .map((item) => {
            const Icon = item.icon;
            return (
              <button
                key={item.id}
                type="button"
                aria-current={activeTab === item.id ? "page" : undefined}
                onClick={() => navTo(item.id)}
              >
                <Icon />
                <span>{item.label}</span>
              </button>
            );
          })}
      </nav>
    </div>
  );
}

function SetupAccount({
  profileName,
  busy,
  notice,
  onMakeBar,
  onJoinBar,
}: {
  profileName: string;
  busy: boolean;
  notice: string;
  onMakeBar: (name: string, plan: "small" | "club", payMode: "manual" | "stk") => Promise<void>;
  onJoinBar: (code: string, name: string, phone: string) => Promise<void>;
}) {
  const [tab, setTab] = useState<"owner" | "staff">("owner");
  const [name, setName] = useState(profileName);
  const [code, setCode] = useState("");
  const [phone, setPhone] = useState("");
  const [plan, setPlan] = useState<"small" | "club">("small");
  const [payMode, setPayMode] = useState<"manual" | "stk">("manual");
  return (
    <main className="page-shell max-w-2xl py-12">
      <div className="brand-lockup">
        <span className="brand-stamp">
          <Beer size={20} />
        </span>
        <span>
          <span className="brand-name">Kaunta</span>
          <span className="brand-caption">Account setup</span>
        </span>
      </div>
      <section className="form-panel mt-6">
        <h1>Set up your place in the ledger</h1>
        <p>Start a new bar account or join an existing bar with its six-digit code.</p>
        <div className="form-fields">
          <div className="form-switch">
            <button type="button" aria-pressed={tab === "owner"} onClick={() => setTab("owner")}>
              I own this bar
            </button>
            <button type="button" aria-pressed={tab === "staff"} onClick={() => setTab("staff")}>
              I work here
            </button>
          </div>
          {tab === "owner" ? (
            <form
              className="form-fields"
              onSubmit={(event) => {
                event.preventDefault();
                void onMakeBar(name, plan, payMode);
              }}
            >
              <Field label="Bar name">
                <Input
                  value={name}
                  onChange={(event) => setName(event.target.value)}
                  required
                  maxLength={60}
                />
              </Field>
              <Field label="Monthly plan">
                <Select value={plan} onValueChange={(value) => setPlan(value as "small" | "club")}>
                  <SelectTrigger>
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value="small">Small bar · KES 999/month</SelectItem>
                    <SelectItem value="club">Club · KES 1,999/month</SelectItem>
                  </SelectContent>
                </Select>
              </Field>
              <Field label="Payment preference">
                <Select
                  value={payMode}
                  onValueChange={(value) => setPayMode(value as "manual" | "stk")}
                >
                  <SelectTrigger>
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value="manual">Pay Bill + code</SelectItem>
                    <SelectItem value="stk">M-Pesa prompt</SelectItem>
                  </SelectContent>
                </Select>
              </Field>
              <p className="field-help">Your seven-day trial starts when the bar is created.</p>
              {notice && (
                <p className="inline-message" role="status">
                  {notice}
                </p>
              )}
              <Button type="submit" disabled={busy}>
                {busy ? "Setting up…" : "Create bar account"}
                <ArrowRight size={16} />
              </Button>
            </form>
          ) : (
            <form
              className="form-fields"
              onSubmit={(event) => {
                event.preventDefault();
                void onJoinBar(code, name, phone);
              }}
            >
              <Field label="Your name">
                <Input
                  value={name}
                  onChange={(event) => setName(event.target.value)}
                  required
                  maxLength={60}
                />
              </Field>
              <Field label="Your phone number">
                <Input
                  type="tel"
                  value={phone}
                  onChange={(event) => setPhone(event.target.value)}
                  required
                  placeholder="07xx xxx xxx"
                />
              </Field>
              <Field label="Six-digit bar code">
                <Input
                  inputMode="numeric"
                  value={code}
                  onChange={(event) => setCode(event.target.value.replace(/\D/g, "").slice(0, 6))}
                  required
                  minLength={6}
                  maxLength={6}
                />
              </Field>
              <p className="field-help">
                Ask the owner for the bar code. You’ll keep using your verified email and password
                to sign in.
              </p>
              {notice && (
                <p className="inline-message" role="status">
                  {notice}
                </p>
              )}
              <Button type="submit" disabled={busy}>
                {busy ? "Joining…" : "Join bar"}
                <ArrowRight size={16} />
              </Button>
            </form>
          )}
        </div>
      </section>
    </main>
  );
}

// Saved handover numbers live in a shift's close_counts jsonb (written by
// record_shift on close: float, expected, variance, explanation note).
// Shifts closed before those migrations predate the keys and return null.
function closeCounts(shift: Dashboard["shifts"][number]): Record<string, unknown> {
  const counts = shift.close_counts;
  return counts && typeof counts === "object" && !Array.isArray(counts)
    ? (counts as Record<string, unknown>)
    : {};
}

function closeNum(shift: Dashboard["shifts"][number], key: string): number | null {
  const value = closeCounts(shift)[key];
  return typeof value === "number" ? value : null;
}

function Metric({
  label,
  value,
  note,
  className,
}: {
  label: string;
  value: string;
  note: string;
  className?: string;
}) {
  return (
    <div className={`metric${className ? ` ${className}` : ""}`}>
      <p className="metric-label">{label}</p>
      <p className="metric-value">{value}</p>
      <p className="metric-note">{note}</p>
    </div>
  );
}

function Field({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="form-field">
      <label>{label}</label>
      {children}
    </div>
  );
}

function OverviewView({
  data,
  salesToday,
  onNavigate,
}: {
  data: Dashboard;
  salesToday: Sale[];
  onNavigate: (tab: Tab) => void;
}) {
  const latest = salesToday.slice(0, 8);
  const topProducts = useMemo(() => {
    const sums = new Map<string, number>();
    salesToday.forEach((sale) => {
      if (sale.price > 0 && sale.pay !== "owner")
        sums.set(sale.drink, (sums.get(sale.drink) ?? 0) + sale.price);
    });
    return [...sums.entries()].sort((a, b) => b[1] - a[1]).slice(0, 4);
  }, [salesToday]);
  return (
    <div className="content-columns">
      <section>
        <div className="section-block section-first">
          <div className="section-head">
            <div>
              <h2>Recent sales</h2>
              <p>Latest activity from the counter</p>
            </div>
            <Button variant="ghost" size="sm" onClick={() => onNavigate("history")}>
              Full history
              <ArrowRight size={14} />
            </Button>
          </div>
          {latest.length === 0 ? (
            <EmptyNote>
              No sales yet today — open a shift at the top, then take your first order on the
              Counter.
            </EmptyNote>
          ) : (
            <div className="data-list">
              {latest.map((sale) => (
                <SaleRow key={sale.id} sale={sale} drinks={data.drinks} />
              ))}
            </div>
          )}
        </div>
      </section>
      <section>
        {/* Actionable first: what needs restocking beats vanity metrics
            in the owner's morning glance path. */}
        <div className="section-block section-first">
          <div className="section-head">
            <div>
              <h2>Stock watch</h2>
              <p>Below two units — restock before service</p>
            </div>
            <Button variant="ghost" size="sm" onClick={() => onNavigate("stock")}>
              Open stock
              <ArrowRight size={14} />
            </Button>
          </div>
          {data.drinks
            .filter((drink) => stockUnits(drink) <= 2)
            .slice(0, 5)
            .map((drink) => (
              <div className="data-row" key={drink.id}>
                <div className="data-row-main">
                  <strong>{drink.name}</strong>
                  <span>{drink.keg ? "Keg" : drink.goods ? drink.unit || "Goods" : "Bottle"}</span>
                </div>
                <div className="data-row-side">
                  <span className="status-chip warn">
                    {stockUnits(drink).toFixed(drink.goods ? 1 : 0)} left
                  </span>
                </div>
              </div>
            ))}
          {data.drinks.filter((drink) => stockUnits(drink) <= 2).length === 0 && (
            <EmptyNote>All healthy — nothing needs restocking.</EmptyNote>
          )}
        </div>
        <div className="section-block">
          <div className="section-head">
            <div>
              <h2>Top sellers</h2>
              <p>What's selling today</p>
            </div>
          </div>
          {topProducts.length === 0 ? (
            <EmptyNote>Your top sellers will appear after the first sales.</EmptyNote>
          ) : (
            <div className="data-list">
              {topProducts.map(([id, amount], index) => (
                <div className="data-row" key={id}>
                  <div className="data-row-main">
                    <strong>
                      {index + 1}. {data.drinks.find((drink) => drink.id === id)?.name ?? "Product"}
                    </strong>
                    <span>Recorded today</span>
                  </div>
                  <div className="data-row-side">
                    <strong>{formatKes(amount)}</strong>
                  </div>
                </div>
              ))}
            </div>
          )}
        </div>
      </section>
    </div>
  );
}

function CounterView({
  data,
  role,
  round,
  setRound,
  roundId,
  setRoundId,
  payment,
  setPayment,
  customer,
  setCustomer,
  onCharge,
  busy,
  onRefresh,
}: {
  data: Dashboard;
  role: "owner" | "staff";
  round: RoundLine[];
  setRound: Dispatch<SetStateAction<RoundLine[]>>;
  roundId: string;
  setRoundId: (id: string) => void;
  payment: PaymentType;
  setPayment: (value: PaymentType) => void;
  customer: string;
  setCustomer: (value: string) => void;
  onCharge: () => void;
  busy: boolean;
  onRefresh: () => Promise<void>;
}) {
  const ownerCashTakeFn = useServerFn(recordOwnerCashTake);
  const [drinkId, setDrinkId] = useState(data.drinks[0]?.id ?? "");
  const [portion, setPortion] = useState("full");
  // 0 means "the field is empty while typing" — the input clamps to 1–100
  // on change and restores 1 on blur, so the default is never stuck.
  const [quantity, setQuantity] = useState(1);
  const [filter, setFilter] = useState("");
  // Owner cash take: money out of the drawer, recorded at the counter.
  const [cashTakeOpen, setCashTakeOpen] = useState(false);
  const [cashTakeAmount, setCashTakeAmount] = useState("");
  const [cashTakeNote, setCashTakeNote] = useState("");
  const [cashTakeBusy, setCashTakeBusy] = useState(false);
  const [cashTakeMsg, setCashTakeMsg] = useState<{
    text: string;
    kind: "success" | "error";
  } | null>(null);
  const chosen = data.drinks.find((drink) => drink.id === drinkId) ?? data.drinks[0];
  const options = chosen ? portionOptions(chosen) : [];
  const selectedPortion = options.find((option) => option.value === portion) ?? options[0];
  const query = filter.trim().toLowerCase();
  const matches = data.drinks.filter((drink) => drink.name.toLowerCase().includes(query));
  // Chips cap at 8 so a large menu never clutters the page: while searching
  // they show matches; otherwise the most recently sold products come first,
  // so the default row surfaces what actually moves.
  const chipSource = (() => {
    if (query) return matches;
    const byId = new Map(data.drinks.map((drink) => [drink.id, drink]));
    const seen = new Set<string>();
    const ordered: Drink[] = [];
    for (const sale of data.recentSales) {
      if (sale.price <= 0 || sale.drink.startsWith("_")) continue;
      const drink = byId.get(sale.drink);
      if (!drink || seen.has(drink.id)) continue;
      seen.add(drink.id);
      ordered.push(drink);
    }
    for (const drink of data.drinks) {
      if (!seen.has(drink.id)) {
        seen.add(drink.id);
        ordered.push(drink);
      }
    }
    return ordered;
  })();
  const chipShown = chipSource.slice(0, 8);
  const chipHint = query
    ? matches.length > 8
      ? `Showing 8 of ${matches.length} matches — keep typing to narrow`
      : ""
    : data.drinks.length > chipShown.length
      ? `Showing ${chipShown.length} of ${data.drinks.length} products — search to narrow`
      : "";
  // Server pour_units_of mirror: refuse to add what the shelf can't cover
  // (record_sale raises "Not enough stock" — better to stop at the counter).
  const pourNeeded =
    chosen && selectedPortion
      ? portionPour(chosen, selectedPortion.value, Math.max(1, quantity))
      : 0;
  const insufficient = pourNeeded > 0 && !!chosen && chosen.stock_ml + 0.5 < pourNeeded;
  const favorites = useMemo(() => {
    const start = new Date();
    start.setHours(0, 0, 0, 0);
    const sold = new Map<string, number>();
    for (const sale of data.recentSales) {
      if (sale.t >= start.getTime() && sale.price > 0 && !sale.drink.startsWith("_")) {
        sold.set(sale.drink, (sold.get(sale.drink) ?? 0) + sale.qty);
      }
    }
    const bestSelling = [...sold.entries()]
      .sort((first, second) => second[1] - first[1])
      .map(([id]) => id);
    const ids = [...bestSelling, ...data.drinks.map((drink) => drink.id)];
    return [...new Set(ids)].slice(0, 5).flatMap((id) => {
      const drink = data.drinks.find((item) => item.id === id);
      return drink ? [drink] : [];
    });
  }, [data.drinks, data.recentSales]);

  function addLine(
    drink: Drink,
    option: { value: string; label: string; price: number },
    amount: number,
  ) {
    setRoundId(roundId || crypto.randomUUID());
    setRound((current) => {
      const existing = current.find(
        (line) => line.drinkId === drink.id && line.size === option.value,
      );
      if (existing) {
        return current.map((line) =>
          line.operationId === existing.operationId
            ? { ...line, quantity: Math.min(100, line.quantity + amount) }
            : line,
        );
      }
      return [
        ...current,
        {
          operationId: crypto.randomUUID(),
          drinkId: drink.id,
          size: option.value,
          quantity: amount,
          unitPrice: option.price,
          label: `${drink.name} · ${option.label}`,
        },
      ];
    });
  }

  function addToRound() {
    if (!chosen || !selectedPortion || insufficient) return;
    addLine(chosen, selectedPortion, Math.max(1, quantity));
    setQuantity(1);
  }

  function changeLinePortion(line: RoundLine, value: string) {
    const drink = data.drinks.find((item) => item.id === line.drinkId);
    const option = drink ? portionOptions(drink).find((item) => item.value === value) : null;
    if (!drink || !option) return;
    setRound((current) =>
      current.map((item) =>
        item.operationId === line.operationId
          ? {
              ...item,
              size: option.value,
              unitPrice: option.price,
              label: `${drink.name} · ${option.label}`,
            }
          : item,
      ),
    );
  }

  async function submitOwnerCashTake(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const amount = Math.round(Number(cashTakeAmount) || 0);
    if (amount <= 0) {
      setCashTakeMsg({ text: "Enter an amount greater than zero.", kind: "error" });
      return;
    }
    setCashTakeBusy(true);
    setCashTakeMsg(null);
    try {
      await ownerCashTakeFn({
        data: { amount, note: cashTakeNote.trim(), operationId: crypto.randomUUID() },
      });
      setCashTakeAmount("");
      setCashTakeNote("");
      setCashTakeMsg({
        text: `Recorded ${formatKes(amount)} — the expected drawer total now accounts for it.`,
        kind: "success",
      });
      await onRefresh();
    } catch (error) {
      setCashTakeMsg({
        text: error instanceof Error ? error.message : "Could not record the cash take.",
        kind: "error",
      });
    } finally {
      setCashTakeBusy(false);
    }
  }

  const total = round.reduce((sum, line) => sum + line.unitPrice * line.quantity, 0);
  return (
    <div className="content-columns">
      <section>
        <div className="section-block section-first">
          <div className="section-head">
            <div>
              <h2>Counter</h2>
              <p>Popular today</p>
            </div>
            <Beer size={18} />
          </div>
          {data.drinks.length === 0 ? (
            <EmptyNote>Add products in Stock before recording sales.</EmptyNote>
          ) : (
            <>
              {favorites.length > 0 && (
                <div className="counter-favorites" aria-label="Popular products">
                  {favorites.map((drink) => {
                    const drinkOptions = portionOptions(drink);
                    const standard =
                      drinkOptions.find((option) => option.value === "full") ?? drinkOptions[0];
                    const out = stockUnits(drink) <= 0;
                    return standard ? (
                      <Button
                        key={drink.id}
                        className="favorite-sale-button flex-col items-start justify-center h-auto min-h-16 gap-1"
                        variant="outline"
                        disabled={out}
                        title={out ? "Out of stock" : undefined}
                        onClick={() => addLine(drink, standard, 1)}
                      >
                        <span>{drink.name}</span>
                        <strong>{out ? "Out" : formatKes(standard.price)}</strong>
                      </Button>
                    ) : null;
                  })}
                </div>
              )}
              <Field label="Find product">
                <div className="flex items-center gap-2">
                  <Input
                    className="flex-1"
                    value={filter}
                    onChange={(event) => setFilter(event.target.value)}
                    placeholder="Search the menu"
                  />
                  {filter !== "" && (
                    <Button
                      type="button"
                      variant="outline"
                      size="icon"
                      aria-label="Clear search"
                      onClick={() => setFilter("")}
                    >
                      <X size={14} />
                    </Button>
                  )}
                </div>
              </Field>
              <div className="button-row my-3">
                {chipShown.map((drink) => {
                  const out = stockUnits(drink) <= 0;
                  return (
                    <Button
                      key={drink.id}
                      size="sm"
                      variant={chosen?.id === drink.id ? "secondary" : "outline"}
                      disabled={out}
                      title={out ? "Out of stock" : undefined}
                      onClick={() => {
                        setDrinkId(drink.id);
                        setPortion(portionOptions(drink)[0]?.value ?? "full");
                      }}
                    >
                      {drink.name}
                      {out ? " · out" : ""}
                    </Button>
                  );
                })}
              </div>
              {query !== "" && matches.length === 0 && (
                <p className="field-help">No product named “{filter.trim()}” — add it in Stock.</p>
              )}
              {chipHint !== "" && <p className="field-help">{chipHint}</p>}
              {chosen && (
                <div className="form-grid">
                  <Field label="Portion">
                    <Select value={selectedPortion?.value ?? ""} onValueChange={setPortion}>
                      <SelectTrigger>
                        <SelectValue placeholder="Choose portion" />
                      </SelectTrigger>
                      <SelectContent>
                        {options.map((option) => (
                          <SelectItem key={option.value} value={option.value}>
                            {option.label} · {formatKes(option.price)}
                          </SelectItem>
                        ))}
                      </SelectContent>
                    </Select>
                  </Field>
                  <Field label="Quantity">
                    <Input
                      type="number"
                      min={1}
                      max={100}
                      value={quantity === 0 ? "" : quantity}
                      onChange={(event) => {
                        const raw = event.target.value;
                        // Clamping to 1 on every keystroke re-inserted the
                        // default the instant the field was cleared — allow
                        // empty here and clamp on blur / add instead.
                        if (raw === "") {
                          setQuantity(0);
                          return;
                        }
                        setQuantity(Math.min(100, Math.max(1, Number(raw) || 1)));
                      }}
                      onBlur={() => {
                        if (quantity === 0) setQuantity(1);
                      }}
                    />
                  </Field>
                  <div className="wide button-row">
                    <Button
                      type="button"
                      onClick={addToRound}
                      disabled={!selectedPortion || insufficient}
                    >
                      <Plus size={15} />
                      Add to round
                    </Button>
                    <span className="field-help">
                      {insufficient ? (
                        <span style={{ color: "var(--destructive)" }}>
                          Not enough stock — only{" "}
                          {stockUnits(chosen).toLocaleString("en-KE", { maximumFractionDigits: 1 })}{" "}
                          {chosen.keg ? "ml" : chosen.unit || "units"} on hand
                        </span>
                      ) : (
                        <>
                          Stock on hand:{" "}
                          {stockUnits(chosen).toLocaleString("en-KE", { maximumFractionDigits: 1 })}{" "}
                          {chosen.keg ? "ml" : chosen.unit || "units"}
                        </>
                      )}
                    </span>
                  </div>
                </div>
              )}
            </>
          )}
        </div>
      </section>
      <section>
        <div className="section-block section-first">
          <div className="section-head">
            <div>
              <h2>Current round</h2>
              <p>
                {round.length} line{round.length === 1 ? "" : "s"}
              </p>
            </div>
            <strong>{formatKes(total)}</strong>
          </div>
          {role === "owner" && (
            <div className="mb-3">
              {!cashTakeOpen ? (
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  onClick={() => {
                    setCashTakeOpen(true);
                    setCashTakeMsg(null);
                  }}
                >
                  <CircleDollarSign size={14} />
                  Owner cash take
                </Button>
              ) : (
                <form className="form-fields" onSubmit={submitOwnerCashTake}>
                  <Field label="Cash from the drawer · KES">
                    <Input
                      type="number"
                      min="1"
                      inputMode="numeric"
                      required
                      autoFocus
                      value={cashTakeAmount}
                      onFocus={(event) => event.currentTarget.select()}
                      onChange={(event) => setCashTakeAmount(event.target.value)}
                    />
                  </Field>
                  <Field label="Note (optional)">
                    <Input
                      maxLength={120}
                      placeholder="Why the cash left the drawer"
                      value={cashTakeNote}
                      onChange={(event) => setCashTakeNote(event.target.value)}
                    />
                  </Field>
                  <div className="button-row">
                    <Button type="submit" variant="outline" disabled={cashTakeBusy}>
                      Record take
                    </Button>
                    <Button
                      type="button"
                      variant="ghost"
                      onClick={() => {
                        setCashTakeOpen(false);
                        setCashTakeMsg(null);
                      }}
                    >
                      Cancel
                    </Button>
                  </div>
                  {cashTakeMsg && (
                    <p
                      className={`inline-message${cashTakeMsg.kind === "success" ? " success" : ""}`}
                      role="status"
                    >
                      {cashTakeMsg.text}
                    </p>
                  )}
                </form>
              )}
            </div>
          )}
          {round.length === 0 ? (
            <EmptyNote>Add a drink or item to the round.</EmptyNote>
          ) : (
            <div className="round-list">
              {round.map((line) => {
                const drink = data.drinks.find((item) => item.id === line.drinkId);
                const lineOptions = drink ? portionOptions(drink) : [];
                return (
                  <div className="round-item" key={line.operationId}>
                    <div className="round-item-title">
                      <strong>{line.label}</strong>
                    </div>
                    <Select
                      value={line.size}
                      onValueChange={(value) => changeLinePortion(line, value)}
                    >
                      <SelectTrigger
                        className="round-portion-trigger"
                        aria-label={`Portion for ${line.label}`}
                      >
                        <SelectValue />
                      </SelectTrigger>
                      <SelectContent>
                        {lineOptions.map((option) => (
                          <SelectItem key={option.value} value={option.value}>
                            {option.label} · {formatKes(option.price)}
                          </SelectItem>
                        ))}
                      </SelectContent>
                    </Select>
                    <div className="quantity-stepper" aria-label={`Quantity ${line.quantity}`}>
                      <Button
                        variant="ghost"
                        size="icon"
                        aria-label={`Decrease ${line.label}`}
                        onClick={() => {
                          const next =
                            line.quantity > 1
                              ? round.map((item) =>
                                  item.operationId === line.operationId
                                    ? { ...item, quantity: item.quantity - 1 }
                                    : item,
                                )
                              : round.filter((item) => item.operationId !== line.operationId);
                          setRound(next);
                          if (next.length === 0) setRoundId("");
                        }}
                      >
                        <Minus size={14} />
                      </Button>
                      <span>{line.quantity}</span>
                      <Button
                        variant="ghost"
                        size="icon"
                        aria-label={`Increase ${line.label}`}
                        onClick={() =>
                          setRound(
                            round.map((item) =>
                              item.operationId === line.operationId
                                ? { ...item, quantity: Math.min(100, item.quantity + 1) }
                                : item,
                            ),
                          )
                        }
                      >
                        <Plus size={14} />
                      </Button>
                    </div>
                    <strong className="round-line-total">
                      {formatKes(line.unitPrice * line.quantity)}
                    </strong>
                    <Button
                      variant="ghost"
                      size="icon"
                      aria-label={`Remove ${line.label}`}
                      onClick={() => {
                        const next = round.filter((item) => item.operationId !== line.operationId);
                        setRound(next);
                        if (next.length === 0) setRoundId("");
                      }}
                    >
                      <X size={14} />
                    </Button>
                  </div>
                );
              })}
            </div>
          )}
          {round.length > 0 && (
            <div className="form-fields">
              <Field label="Payment">
                <Select value={payment} onValueChange={(value) => setPayment(value as PaymentType)}>
                  <SelectTrigger>
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value="cash">Cash</SelectItem>
                    <SelectItem value="mpesa">M-Pesa</SelectItem>
                    <SelectItem value="deni">Customer debt</SelectItem>
                    {/* Ungated on purpose: the bartender must be able to
                        record the owner taking stock (for themselves or a
                        guest) — otherwise a stock count reads it as theft. */}
                    <SelectItem value="owner">Owner take</SelectItem>
                  </SelectContent>
                </Select>
              </Field>
              {payment === "deni" && (
                <Field label="Customer">
                  <Input
                    value={customer}
                    onChange={(event) => setCustomer(event.target.value)}
                    placeholder="Customer name"
                  />
                </Field>
              )}
            </div>
          )}
        </div>
      </section>
    </div>
  );
}

function StockView({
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
  const [showForm, setShowForm] = useState(false);
  const [editing, setEditing] = useState<Drink | null>(null);
  const [selectedId, setSelectedId] = useState(data.drinks[0]?.id ?? "");
  // Quantity fields are strings so they start blank and can be erased —
  // number state used to snap back to a hardcoded 0 while typing.
  const [quantity, setQuantity] = useState("");
  const [wasteQuantity, setWasteQuantity] = useState("");
  // Receive panel: was this stock paid for with drawer cash? The amount
  // feeds the shift's expected-cash equation (sql-migrations/009).
  const [paidFromDrawer, setPaidFromDrawer] = useState(false);
  const [paidCost, setPaidCost] = useState("");
  const [barrelQty, setBarrelQty] = useState("");
  const [targetBarrels, setTargetBarrels] = useState(String(data.drinks[0]?.barrels ?? 0));
  const [counts, setCounts] = useState<Record<string, string>>({});
  // Receive/waste live in a panel opened from the sticky section header so
  // the forms never sit below a long product list.
  const [adjustPanel, setAdjustPanel] = useState<null | "receive" | "waste">(null);
  const panelAnchorRef = useRef<HTMLDivElement>(null);

  function revealPanel() {
    const reduceMotion = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    requestAnimationFrame(() =>
      panelAnchorRef.current?.scrollIntoView({
        behavior: reduceMotion ? "auto" : "smooth",
        block: "start",
      }),
    );
  }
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
  const selected = data.drinks.find((drink) => drink.id === selectedId) ?? data.drinks[0];

  useEffect(
    () => setTargetBarrels(String(selected?.barrels ?? 0)),
    [selected?.barrels, selected?.id],
  );

  async function submitProduct(input: ProductValues) {
    setBusy(true);
    setMessage("");
    try {
      await saveDrinkFn({ data: { ...input, ...(editing ? { id: editing.id } : {}) } });
      setShowForm(false);
      setEditing(null);
      await onRefresh();
    } catch (error) {
      setMessage(error instanceof Error ? error.message : "Could not save product.");
    } finally {
      setBusy(false);
    }
  }

  async function submitRestock(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!selected) return;
    const tillPaid = paidFromDrawer ? Math.round(Number(paidCost) || 0) : 0;
    if (paidFromDrawer && tillPaid <= 0) {
      setMessage("Enter the cash paid from the drawer.", "error");
      return;
    }
    setBusy(true);
    try {
      await restockFn({
        data: {
          drinkId: selected.id,
          quantity: Number(quantity),
          note: "",
          operationId: crypto.randomUUID(),
          paidFromDrawer,
          paidCost: tillPaid,
        },
      });
      setQuantity("");
      setPaidFromDrawer(false);
      setPaidCost("");
      setMessage(
        tillPaid > 0
          ? `Stock received — drawer reduced by ${formatKes(tillPaid)}.`
          : "Stock received.",
      );
      await onRefresh();
    } catch (error) {
      setMessage(error instanceof Error ? error.message : "Could not record stock.");
    } finally {
      setBusy(false);
    }
  }

  async function submitWaste(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!selected) return;
    setBusy(true);
    try {
      await wasteFn({
        data: {
          drinkId: selected.id,
          quantity: Number(wasteQuantity),
          note: wasteNote,
          operationId: crypto.randomUUID(),
        },
      });
      setWasteQuantity("");
      setWasteNote("");
      setMessage("Stock loss recorded.");
      await onRefresh();
    } catch (error) {
      setMessage(error instanceof Error ? error.message : "Could not record stock loss.");
    } finally {
      setBusy(false);
    }
  }

  async function submitTake(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setBusy(true);
    try {
      const counted = Object.fromEntries(
        data.drinks.map((drink) => [drink.id, Number(counts[drink.id] ?? stockUnits(drink))]),
      );
      const result = (await stocktakeFn({ data: { counts: counted, note } })) as {
        variance_ok?: boolean;
        expected_min?: number;
        expected_max?: number;
        ledger?: number;
      } | null;
      setNote("");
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
    } catch (error) {
      setMessage(error instanceof Error ? error.message : "Could not save the shelf count.");
    } finally {
      setBusy(false);
    }
  }

  async function submitBarrels(action: "add" | "set" | "tap") {
    if (!selected || selected.keg !== 1) return;
    setBusy(true);
    try {
      const quantity =
        action === "add" ? Number(barrelQty) : action === "set" ? Number(targetBarrels) : 0;
      await barrelFn({ data: { drinkId: selected.id, action, quantity } });
      setMessage(
        action === "tap"
          ? "Next barrel tapped. Old leftover was recorded as waste."
          : "Sealed barrel count updated.",
      );
      await onRefresh();
    } catch (error) {
      setMessage(error instanceof Error ? error.message : "Could not update the barrel reserve.");
    } finally {
      setBusy(false);
    }
  }

  return (
    <>
      <div className="section-block section-first">
        <div className="section-head stock-actions">
          <div>
            <h2>Products on hand</h2>
            <p>Keep prices and available stock current</p>
          </div>
          <div className="button-row">
            {role === "owner" && (
              <Button
                size="sm"
                onClick={() => {
                  const opening = !showForm;
                  setEditing(null);
                  setAdjustPanel(null);
                  setShowForm(opening);
                  if (opening) revealPanel();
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
                onClick={() => {
                  const opening = adjustPanel === null;
                  setShowForm(false);
                  setEditing(null);
                  setAdjustPanel(opening ? "receive" : null);
                  if (opening) revealPanel();
                }}
              >
                <ArrowDownToLine size={15} />
                Receive stock
              </Button>
            )}
          </div>
        </div>
        <div className="stock-panel-anchor" ref={panelAnchorRef}>
          {showForm && role === "owner" && (
            <ProductForm
              key={editing?.id ?? "new"}
              drink={editing}
              busy={busy}
              onCancel={() => {
                setShowForm(false);
                setEditing(null);
              }}
              onSave={submitProduct}
            />
          )}
          {adjustPanel && data.drinks.length > 0 && (
            <form
              className="section-block form-fields"
              onSubmit={adjustPanel === "receive" ? submitRestock : submitWaste}
            >
              <div className="button-row">
                <Button
                  type="button"
                  size="sm"
                  variant={adjustPanel === "receive" ? "secondary" : "outline"}
                  aria-pressed={adjustPanel === "receive"}
                  onClick={() => setAdjustPanel("receive")}
                >
                  <ArrowDownToLine size={14} />
                  Receive
                </Button>
                <Button
                  type="button"
                  size="sm"
                  variant={adjustPanel === "waste" ? "secondary" : "outline"}
                  aria-pressed={adjustPanel === "waste"}
                  onClick={() => setAdjustPanel("waste")}
                >
                  <X size={14} />
                  Record waste
                </Button>
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  className="ml-auto"
                  onClick={() => setAdjustPanel(null)}
                >
                  Close
                </Button>
              </div>
              <Field label="Product">
                <Select value={selected?.id ?? ""} onValueChange={setSelectedId}>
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
              <Field label={`Quantity · ${selected?.keg ? "ml" : selected?.unit || "units"}`}>
                {adjustPanel === "receive" ? (
                  <Input
                    type="number"
                    min="0.1"
                    step="0.1"
                    required
                    value={quantity}
                    onChange={(event) => setQuantity(event.target.value)}
                  />
                ) : (
                  <Input
                    type="number"
                    min="0.1"
                    step="0.1"
                    required
                    value={wasteQuantity}
                    onChange={(event) => setWasteQuantity(event.target.value)}
                  />
                )}
              </Field>
              {adjustPanel === "receive" && (
                <>
                  <Field label="Paid with">
                    <Select
                      value={paidFromDrawer ? "drawer" : "other"}
                      onValueChange={(value) => setPaidFromDrawer(value === "drawer")}
                    >
                      <SelectTrigger>
                        <SelectValue />
                      </SelectTrigger>
                      <SelectContent>
                        <SelectItem value="other">Owner pays (not drawer cash)</SelectItem>
                        <SelectItem value="drawer">Cash from the drawer</SelectItem>
                      </SelectContent>
                    </Select>
                  </Field>
                  {paidFromDrawer && (
                    <Field label="Cash paid from the drawer · KES">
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
                  )}
                </>
              )}
              {adjustPanel === "waste" && (
                <Field label="Reason (required)">
                  <Input
                    required
                    maxLength={120}
                    placeholder="Spill, breakage, expiry…"
                    value={wasteNote}
                    onChange={(event) => setWasteNote(event.target.value)}
                  />
                </Field>
              )}
              <Button type="submit" variant="outline" disabled={busy}>
                {adjustPanel === "receive" ? (
                  <>
                    <Plus size={14} />
                    Receive stock
                  </>
                ) : (
                  <>
                    <X size={14} />
                    Record stock loss
                  </>
                )}
              </Button>
            </form>
          )}
        </div>
        {message.text && (
          <p
            className={`inline-message${message.kind === "success" ? " success" : ""} mb-3`}
            role="status"
          >
            {message.text}
          </p>
        )}
        {data.drinks.length === 0 ? (
          <EmptyNote>No products yet. Add the first bottle, keg, or item.</EmptyNote>
        ) : (
          <div className="data-list">
            {data.drinks.map((drink) => (
              <div className="data-row" key={drink.id}>
                <div className="data-row-main">
                  <strong>{drink.name}</strong>
                  <span>
                    {drink.keg
                      ? "Keg"
                      : drink.goods
                        ? drink.unit || "Goods"
                        : `${drink.size} ml bottle`}{" "}
                    · {formatKes(drink.full_price)} {drink.goods ? "per unit" : "full"}
                  </span>
                </div>
                <div className="data-row-side">
                  <strong>
                    {stockUnits(drink).toLocaleString("en-KE", { maximumFractionDigits: 1 })}
                  </strong>
                  <span className="metric-note">{drink.keg ? "ml" : drink.unit || "units"}</span>
                </div>
                {role === "owner" && (
                  <div className="button-row">
                    <Button
                      variant="ghost"
                      size="icon"
                      title="Edit product"
                      aria-label={`Edit ${drink.name}`}
                      onClick={() => {
                        setEditing(drink);
                        setShowForm(true);
                      }}
                    >
                      <FileText size={14} />
                    </Button>
                    <Button
                      variant="ghost"
                      size="icon"
                      title="Remove product"
                      aria-label={`Remove ${drink.name}`}
                      onClick={async () => {
                        if (!window.confirm(`Remove ${drink.name} from the stock list?`)) return;
                        await removeDrinkFn({ data: { id: drink.id } });
                        await onRefresh();
                      }}
                    >
                      <X size={14} />
                    </Button>
                  </div>
                )}
              </div>
            ))}
          </div>
        )}
      </div>

      {role === "owner" && selected?.keg === 1 && (
        <div className="section-block">
          <div className="section-head">
            <div>
              <h2>Barrel reserve</h2>
              <p>
                {selected.name} · {selected.barrel_ml.toLocaleString("en-KE")} ml per barrel
              </p>
            </div>
            <Boxes size={18} />
          </div>
          <div className="form-grid">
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
                disabled={busy || selected.barrels < 1}
                onClick={() => void submitBarrels("tap")}
              >
                Tap next barrel
              </Button>
            </div>
          </div>
        </div>
      )}

      {role === "owner" && data.drinks.length > 0 && (
        <Collapsible defaultOpen={false} className="section-block">
          <div className="section-head">
            <div>
              <h2>Count the shelf</h2>
              <p>Save a physical count and reset available stock</p>
            </div>
            <CollapsibleTrigger asChild>
              <Button variant="outline" size="sm" className="count-trigger">
                Count now
                <ChevronDown size={14} />
              </Button>
            </CollapsibleTrigger>
          </div>
          <CollapsibleContent>
            <form className="form-fields" onSubmit={submitTake}>
              <div className="data-list">
                {data.drinks.map((drink) => (
                  <div className="data-row" key={drink.id}>
                    <div className="data-row-main">
                      <strong>{drink.name}</strong>
                      <span>{drink.keg ? "Count the total ml" : drink.unit || "Count units"}</span>
                    </div>
                    <Input
                      aria-label={`Count ${drink.name}`}
                      className="max-w-32"
                      type="number"
                      min="0"
                      step="0.1"
                      required
                      value={counts[drink.id] ?? String(stockUnits(drink))}
                      onChange={(event) => setCounts({ ...counts, [drink.id]: event.target.value })}
                    />
                  </div>
                ))}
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
            {data.stocktakes.slice(0, 4).map((take) => (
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
          </CollapsibleContent>
        </Collapsible>
      )}
    </>
  );
}

type ProductValues = {
  name: string;
  category: "bottle" | "goods" | "keg";
  size: number;
  fullPrice: number;
  halfPrice: number;
  quarterPrice: number;
  shotMl: number;
  shotPrice: number;
  cost: number;
  initialStock: number;
  barrels: number;
  unit: string;
  subUnit: string;
  cups: CupOption[];
  divisible: boolean;
  updateStock: boolean;
};

function readCups(drink: Drink | null): CupOption[] {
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

// Every save_stocktake row stores a variance verdict in `totals` — whether
// the counted stock reconciles with the sales ledger since the last count.
function readVariance(totals: unknown): boolean | null {
  if (totals && typeof totals === "object" && !Array.isArray(totals)) {
    const value = (totals as Record<string, unknown>)["variance_ok"];
    if (typeof value === "boolean") return value;
  }
  return null;
}

function VarianceChip({ totals }: { totals: unknown }) {
  const variance = readVariance(totals);
  if (variance === null) return null;
  return variance ? (
    <span className="status-chip">✓ reconciled</span>
  ) : (
    <span className="status-chip warn">⚠ does not reconcile</span>
  );
}

function ProductForm({
  drink,
  busy,
  onCancel,
  onSave,
}: {
  drink: Drink | null;
  busy: boolean;
  onCancel: () => void;
  onSave: (values: ProductValues) => Promise<void>;
}) {
  const category: ProductValues["category"] =
    drink?.keg === 1 ? "keg" : drink?.goods === 1 ? "goods" : "bottle";
  const [name, setName] = useState(drink?.name ?? "");
  const [type, setType] = useState<ProductValues["category"]>(category);
  // New products default to divisible; existing ones read the integer flag
  // from the row (the payload schema accepts a boolean either way).
  const [divisible, setDivisible] = useState(drink ? drink.divisible === 1 : true);
  // Numeric fields are strings so an empty box stays empty: new products
  // start blank instead of with a hardcoded 0, and a value can be erased.
  const [size, setSize] = useState(drink ? String(drink.size) : "750");
  const [fullPrice, setFullPrice] = useState(drink ? String(drink.full_price) : "");
  const [halfPrice, setHalfPrice] = useState(drink ? String(drink.half_price) : "");
  const [quarterPrice, setQuarterPrice] = useState(drink ? String(drink.quarter_price) : "");
  const [shotMl, setShotMl] = useState(drink ? String(drink.shot_ml) : "");
  const [shotPrice, setShotPrice] = useState(drink ? String(drink.shot_price) : "");
  const [cost, setCost] = useState(drink ? String(drink.cost ?? 0) : "");
  const [initialStock, setInitialStock] = useState(
    drink
      ? String(
          drink.keg === 1
            ? Math.max(0, drink.stock_ml - drink.barrels * drink.barrel_ml)
            : stockUnits(drink),
        )
      : "",
  );
  const [barrels, setBarrels] = useState(drink ? String(drink.barrels) : "");
  const [unit, setUnit] = useState(drink?.unit ?? "bottles");
  const [subUnit, setSubUnit] = useState(drink?.sub_unit ?? "");
  const [cups, setCups] = useState<CupOption[]>(readCups(drink));

  // Stock is only sent when it (or size/category, which change how stock is
  // interpreted) was edited in this form — a price-only edit must not rewrite
  // stock_ml with the value captured when the form opened.
  const updateStock =
    drink === null ||
    type !== category ||
    Number(size) !== drink.size ||
    Number(barrels) !== (drink?.barrels ?? 0) ||
    Number(initialStock) !==
      (drink.keg === 1
        ? Math.max(0, drink.stock_ml - drink.barrels * drink.barrel_ml)
        : stockUnits(drink));

  return (
    <form
      className="section-block form-fields"
      onSubmit={(event) => {
        event.preventDefault();
        void onSave({
          name,
          category: type,
          size: Number(size),
          fullPrice: Number(fullPrice),
          halfPrice: Number(halfPrice),
          quarterPrice: Number(quarterPrice),
          shotMl: Number(shotMl),
          shotPrice: Number(shotPrice),
          initialStock: Number(initialStock),
          barrels: Number(barrels),
          unit,
          subUnit,
          // Cups only apply to kegs; other types must not submit the default
          // zero-price cup row (the schema validates every cup's price).
          cups: type === "keg" ? cups : [],
          divisible: type === "bottle" ? divisible : false,
          cost: Number(cost),
          updateStock,
        });
      }}
    >
      <div className="form-grid">
        <Field label="Product name">
          <Input
            value={name}
            onChange={(event) => setName(event.target.value)}
            required
            maxLength={60}
          />
        </Field>
        <Field label="Product type">
          <Select
            value={type}
            onValueChange={(value) => setType(value as ProductValues["category"])}
          >
            <SelectTrigger>
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="bottle">Bottle</SelectItem>
              <SelectItem value="goods">Pack or goods</SelectItem>
              <SelectItem value="keg">Keg with cups</SelectItem>
            </SelectContent>
          </Select>
          <span className="text-small text-muted">
            Bottle: toggle to allow half/quarter portions
          </span>
        </Field>
        {type === "bottle" && (
          <Field label="Divisible (sell half/quarter)">
            <div className="row" style={{ gap: 10, alignItems: "center" }}>
              <Switch checked={divisible} onCheckedChange={(checked) => setDivisible(checked)} />
              <span className="text-small text-muted">
                {divisible ? "On — half & quarter portions enabled" : "Off — full bottle only"}
              </span>
            </div>
          </Field>
        )}
        <Field
          label={
            type === "goods"
              ? "Units per pack"
              : type === "keg"
                ? "Barrel size · ml"
                : "Bottle size · ml"
          }
        >
          <Input
            type="number"
            min="1"
            step="1"
            value={size}
            onChange={(event) => setSize(event.target.value)}
          />
        </Field>
        <Field
          label={
            type === "goods"
              ? "Stock units"
              : type === "keg"
                ? "Active barrel remaining · ml"
                : "Bottles on hand"
          }
        >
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
          <span className="text-small text-muted">
            What you pay per {type === "keg" ? "barrel" : type === "goods" ? "unit" : "bottle"} —
            used for profit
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
        {type !== "keg" && (
          <>
            <Field label={type === "goods" ? "Unit label" : "Full price · KES"}>
              <Input
                type={type === "goods" ? "text" : "number"}
                min={type === "goods" ? undefined : "0"}
                value={type === "goods" ? unit : fullPrice}
                onChange={(event) =>
                  type === "goods" ? setUnit(event.target.value) : setFullPrice(event.target.value)
                }
              />
            </Field>
            {type === "goods" ? (
              <>
                <Field label="Sub-unit label (optional)">
                  <Input value={subUnit} onChange={(event) => setSubUnit(event.target.value)} />
                </Field>
                {/* Goods reuse the shot fields as sub-unit size/price. */}
                <Field label="Sub-unit size · ml (optional)">
                  <Input
                    type="number"
                    min="0"
                    value={shotMl}
                    onChange={(event) => setShotMl(event.target.value)}
                  />
                </Field>
                <Field label="Sub-unit price · KES">
                  <Input
                    type="number"
                    min="0"
                    value={shotPrice}
                    onChange={(event) => setShotPrice(event.target.value)}
                  />
                </Field>
              </>
            ) : (
              divisible && (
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
              )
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
                <Plus size={14} />
                Add cup
              </Button>
            </div>
            {cups.map((cup, index) => (
              <div className="form-grid" key={`${index}-${cup.label}`}>
                <Field label="Cup name">
                  <Input
                    value={cup.label}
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
                  <X size={14} />
                </Button>
              </div>
            ))}
          </div>
        )}
      </div>
      <div className="button-row">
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

function DebtsView({ data, onRefresh }: { data: Dashboard; onRefresh: () => Promise<void> }) {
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

function paymentLabel(pay: string) {
  return pay === "cash"
    ? "Cash"
    : pay === "mpesa"
      ? "M-Pesa"
      : pay === "deni"
        ? "Customer debt"
        : "Owner take";
}

// Profit over a set of sale rows: revenue nets returns and excludes owner
// takes; cost uses the per-sale snapshot (never rewritten by later price
// changes) — returns store a negative pour_ml, so their cost reverses with
// the stock that came back. Rows without a stamped cost are excluded and
// counted — a missing buying price must never inflate the margin.
function summarizeSales(rows: Sale[]) {
  let revenue = 0;
  let cost = 0;
  let uncosted = 0;
  for (const sale of rows) {
    if (sale.drink.startsWith("_")) continue;
    const cpu = sale.cost_per_unit ?? 0;
    const pour = sale.pour_ml ?? 0;
    if (cpu <= 0 || pour === 0) {
      if (sale.price > 0 && sale.pay !== "owner") uncosted += 1;
      continue;
    }
    if (sale.pay !== "owner") revenue += sale.price;
    cost += Math.round(pour * cpu);
  }
  return { revenue, cost, profit: revenue - cost, uncosted };
}

type ChangeRow = Dashboard["changes"][number];

const changeCategories: Record<string, "sales" | "money" | "stock" | "shifts"> = {
  sale: "sales",
  return_sale: "sales",
  debt_add: "money",
  debt_payment: "money",
  debt_writeoff: "money",
  owner_cash_take: "money",
  restock: "stock",
  restock_barrels: "stock",
  set_barrels: "stock",
  set_barrel_ml: "stock",
  tap_barrel: "stock",
  waste: "stock",
  stocktake: "stock",
  set_shift: "shifts",
};

// One human sentence per logged event — the payload decides the wording.
function describeChange(change: ChangeRow, drinks: Drink[]) {
  const p = (change.payload ?? {}) as Record<string, unknown>;
  const num = (key: string) => (typeof p[key] === "number" ? (p[key] as number) : 0);
  const str = (key: string) => (typeof p[key] === "string" ? (p[key] as string) : "");
  const drinkName = () => {
    const id = str("drink");
    return (drinks.find((drink) => drink.id === id)?.name ?? id) || "product";
  };
  switch (change.type) {
    case "sale": {
      const pay = str("pay");
      const payLabel =
        pay === "mpesa"
          ? "M-Pesa"
          : pay === "deni"
            ? "debt"
            : pay === "owner"
              ? "owner take"
              : "cash";
      const who = str("who");
      return {
        label: `Sale · ${drinkName()}`,
        detail: `${str("size") || "full"} × ${num("qty")} · KES ${num("price")} · ${payLabel}${who ? ` · ${who}` : ""}`,
      };
    }
    case "return_sale":
      return {
        label: `Return · ${drinkName()}`,
        detail: "Stock restored — original sale reversed",
      };
    case "restock": {
      const parts = [`${num("qty")} × ${drinkName()}`];
      const supplier = str("supplier");
      if (supplier) parts.push(supplier);
      if (p["paid_from_drawer"] === true) parts.push(`paid from drawer KES ${num("paid_cost")}`);
      const note = str("note");
      if (note) parts.push(note);
      return { label: "Restock", detail: parts.join(" · ") };
    }
    case "waste": {
      const parts = [`${num("qty")} × ${drinkName()}`];
      const reason = str("reason") || str("note");
      if (reason) parts.push(reason);
      return { label: "Waste", detail: parts.join(" · ") };
    }
    case "stocktake": {
      const counts = p["counts"];
      const n = counts && typeof counts === "object" ? Object.keys(counts).length : 0;
      const parts = [`${n} product${n === 1 ? "" : "s"} counted`];
      const note = str("note");
      if (note) parts.push(note);
      if (p["variance_ok"] === false) parts.push("variances found");
      return { label: "Stocktake", detail: parts.join(" · ") };
    }
    case "set_shift": {
      if (str("action") === "open") {
        const float = num("open_float");
        return { label: "Shift opened", detail: float ? `float KES ${float}` : "" };
      }
      return { label: "Shift closed", detail: "Handover saved" };
    }
    case "debt_add":
      return { label: `Debt added · ${str("name")}`, detail: `KES ${num("amount")}` };
    case "debt_payment":
      return {
        label: `Debt payment · ${str("name")}`,
        detail: `KES ${num("amount")} · ${str("method") === "mpesa" ? "M-Pesa" : "cash"}`,
      };
    case "debt_writeoff": {
      const parts = [`KES ${num("amount")}`];
      const note = str("note");
      if (note) parts.push(note);
      return { label: `Debt written off · ${str("name")}`, detail: parts.join(" · ") };
    }
    case "owner_cash_take": {
      const parts = [`KES ${num("amount")}`];
      const note = str("note");
      if (note && note !== "Owner cash take") parts.push(note);
      return { label: "Owner cash take", detail: parts.join(" · ") };
    }
    case "restock_barrels":
      return {
        label: `Barrels received · ${drinkName()}`,
        detail: `${num("qty")} × ${num("barrel_ml")} ml`,
      };
    case "set_barrels":
      return { label: `Barrel count · ${drinkName()}`, detail: `${num("barrels")} barrels` };
    case "set_barrel_ml":
      return { label: `Barrel size · ${drinkName()}`, detail: `${num("barrel_ml")} ml` };
    case "tap_barrel":
      return { label: `Barrel tapped · ${drinkName()}`, detail: `${num("waste_ml")} ml waste` };
    default:
      return { label: change.type.replaceAll("_", " "), detail: "" };
  }
}

function HistoryView({ data, onRefresh }: { data: Dashboard; onRefresh: () => Promise<void> }) {
  const returnFn = useServerFn(returnSale);
  const reportFn = useServerFn(getSalesReport);
  const [rows, setRows] = useState<Sale[]>(data.recentSales);
  const [customReport, setCustomReport] = useState(false);
  const [message, setMessage] = useState("");
  const [busyId, setBusyId] = useState<number | null>(null);
  const [activityFilter, setActivityFilter] = useState("all");
  useEffect(() => {
    if (!customReport) setRows(data.recentSales);
  }, [data.recentSales, customReport]);

  async function loadToday() {
    const start = new Date();
    start.setHours(0, 0, 0, 0);
    const end = new Date();
    end.setHours(23, 59, 59, 999);
    try {
      const { sales, truncated } = await reportFn({
        data: { from: start.getTime(), until: end.getTime() },
      });
      setRows(sales);
      setCustomReport(true);
      setMessage(
        truncated
          ? "Showing the most recent 4,000 sales for today — load a narrower range for the full list."
          : "",
      );
    } catch (error) {
      setMessage(error instanceof Error ? error.message : "Could not load today’s report.");
    }
  }

  async function exportCsv() {
    const header = ["Time", "Product", "Size", "Qty", "KES", "Payment", "Customer", "Staff"];
    const lines = rows.map((sale) =>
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
    );
    const blob = new Blob([[header.join(","), ...lines].join("\n")], {
      type: "text/csv;charset=utf-8",
    });
    const url = URL.createObjectURL(blob);
    const anchor = document.createElement("a");
    anchor.href = url;
    anchor.download = `kaunta-sales-${new Date().toISOString().slice(0, 10)}.csv`;
    anchor.click();
    URL.revokeObjectURL(url);
  }

  const activityChips: Array<[string, string]> = [
    ["all", "All"],
    ["sales", "Sales"],
    ["money", "Money"],
    ["stock", "Stock"],
    ["shifts", "Shifts"],
  ];
  if (data.changes.some((change) => !changeCategories[change.type])) {
    activityChips.push(["other", "Other"]);
  }
  const activityRows = data.changes.filter(
    (change) =>
      activityFilter === "all" || (changeCategories[change.type] ?? "other") === activityFilter,
  );
  return (
    <>
      <section className="section-block section-first">
        <div className="section-head">
          <div>
            <h2>Ledger history</h2>
            <p>Recent transactions from this bar</p>
          </div>
          <div className="button-row">
            <Button variant="outline" size="sm" onClick={loadToday}>
              <RefreshCw size={14} />
              Today
            </Button>
            <Button variant="outline" size="sm" onClick={exportCsv}>
              <ArrowDownToLine size={14} />
              Download CSV
            </Button>
          </div>
        </div>
        {message && (
          <p className="inline-message" role="status">
            {message}
          </p>
        )}
        <div className="data-list">
          {rows.filter((sale) => !sale.drink.startsWith("_")).length === 0 ? (
            <EmptyNote>
              No sales in this date range — widen the dates, or take a sale on the Counter.
            </EmptyNote>
          ) : (
            rows
              .filter((sale) => !sale.drink.startsWith("_"))
              .map((sale) => (
                <div className="data-row" key={sale.id}>
                  <div className="data-row-main">
                    <strong>
                      {data.drinks.find((drink) => drink.id === sale.drink)?.name ?? sale.drink}
                      {sale.price < 0 ? " · Returned" : ""}
                    </strong>
                    <span>
                      {new Date(sale.t).toLocaleString("en-KE")} · {sale.staff || "Staff"} ·{" "}
                      {sale.size} × {sale.qty}
                    </span>
                  </div>
                  <div className="data-row-side">
                    <strong>{formatKes(Math.abs(sale.price))}</strong>
                    <span className="metric-note">
                      {sale.pay === "mpesa"
                        ? "M-Pesa"
                        : sale.pay === "deni"
                          ? "Debt"
                          : sale.pay === "owner"
                            ? "Owner"
                            : "Cash"}
                    </span>
                  </div>
                  {sale.price > 0 && sale.reverses_id === null && (
                    <Button
                      variant="ghost"
                      size="icon"
                      disabled={busyId === sale.id}
                      aria-label={`Return ${data.drinks.find((drink) => drink.id === sale.drink)?.name ?? "sale"}`}
                      onClick={async () => {
                        if (!window.confirm("Return this sale and restore its stock?")) return;
                        setBusyId(sale.id);
                        try {
                          await returnFn({ data: { saleId: sale.id } });
                          await onRefresh();
                          setMessage("Sale returned and stock restored.");
                        } catch (error) {
                          setMessage(
                            error instanceof Error ? error.message : "Could not return this sale.",
                          );
                        } finally {
                          setBusyId(null);
                        }
                      }}
                    >
                      <RotateCcw size={14} />
                    </Button>
                  )}
                </div>
              ))
          )}
        </div>
      </section>
      <section className="section-block">
        <div className="section-head">
          <div>
            <h2>Activity</h2>
            <p>
              Everything the system touched — sales, money, stock and shifts (last{" "}
              {data.changes.length} events)
            </p>
          </div>
          <Activity size={18} />
        </div>
        <div className="button-row mb-3">
          {activityChips.map(([id, label]) => (
            <Button
              key={id}
              type="button"
              size="sm"
              variant={activityFilter === id ? "secondary" : "outline"}
              aria-pressed={activityFilter === id}
              onClick={() => setActivityFilter(id)}
            >
              {label}
            </Button>
          ))}
        </div>
        {activityRows.length === 0 ? (
          <EmptyNote>
            No activity in this category yet — sales, restocks, shifts and money actions read here.
          </EmptyNote>
        ) : (
          <div className="data-list">
            {activityRows.map((change) => {
              const described = describeChange(change, data.drinks);
              return (
                <div className="data-row" key={change.seq}>
                  <div className="data-row-main">
                    <strong>{described.label}</strong>
                    {described.detail && <span>{described.detail}</span>}
                    <span>
                      {change.uname || "Team member"} ·{" "}
                      {new Date(change.created_at).toLocaleString("en-KE")}
                    </span>
                  </div>
                </div>
              );
            })}
          </div>
        )}
      </section>
    </>
  );
}

type OwnerSection = "today" | "stock" | "staff" | "money" | "settings";

const ownerSectionItems: { id: OwnerSection; label: string; icon: LucideIcon }[] = [
  { id: "today", label: "Today", icon: Activity },
  { id: "stock", label: "Stock", icon: Boxes },
  { id: "staff", label: "Staff", icon: Users },
  { id: "money", label: "Money", icon: CircleDollarSign },
  { id: "settings", label: "Settings", icon: ShieldCheck },
];

function OwnerDesk({ data, onRefresh }: { data: Dashboard; onRefresh: () => Promise<void> }) {
  const staffFn = useServerFn(saveStaff);
  const planFn = useServerFn(changePlan);
  const renameBarFn = useServerFn(renameBar);
  const paymentInfoFn = useServerFn(getPaymentInfo);
  const stkFn = useServerFn(requestStkPayment);
  const manualPaymentFn = useServerFn(confirmManualPayment);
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
  // Prefer the saved subscription; otherwise fall back to the plan chosen on
  // the landing-page signup form (stored in account metadata).
  const initialPlan: "small" | "club" =
    data.subscription?.plan === "club" || (!data.subscription && data.signupPlan === "club")
      ? "club"
      : "small";
  const initialPayMode: "manual" | "stk" =
    data.subscription?.pay_mode === "stk" || (!data.subscription && data.signupPayMode === "stk")
      ? "stk"
      : "manual";
  const [plan, setPlan] = useState<"small" | "club">(initialPlan);
  const [payMode, setPayMode] = useState<"manual" | "stk">(initialPayMode);
  const [manualRef, setManualRef] = useState("");
  const [mpesaPhone, setMpesaPhone] = useState(data.profile.phone);
  const [paymentInfo, setPaymentInfo] = useState<{
    price: number;
    paybill: string;
    account: string;
    mode: string;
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

  async function savePlan(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setBusy(true);
    setMessage("");
    try {
      await planFn({ data: { plan, payMode } });
      setMessage("Subscription preference saved.");
      await onRefresh();
    } catch (error) {
      setMessage(error instanceof Error ? error.message : "Could not save the plan.");
    } finally {
      setBusy(false);
    }
  }

  async function confirmPayment(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setBusy(true);
    setMessage("");
    try {
      await manualPaymentFn({ data: { reference: manualRef } });
      setManualRef("");
      setMessage("Payment recorded. The next 30 days are active.");
      await onRefresh();
    } catch (error) {
      setMessage(error instanceof Error ? error.message : "Could not confirm payment.");
    } finally {
      setBusy(false);
    }
  }

  async function runReport(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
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
    const shiftSales = data.recentSales.filter(
      (sale) =>
        sale.uid === shift.user_id &&
        sale.t >= shift.open_at &&
        (shift.close_at === null || sale.t <= shift.close_at) &&
        !sale.drink.startsWith("_"),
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
      sales: shiftSales.filter((sale) => sale.price > 0 && sale.pay !== "owner").length,
      returns: shiftSales.filter((sale) => sale.price < 0).length,
      ownerTakes: shiftSales.filter((sale) => sale.price > 0 && sale.pay === "owner").length,
      debt: shiftSales
        .filter((sale) => sale.price > 0 && sale.pay === "deni")
        .reduce((sum, sale) => sum + sale.price, 0),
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
              onClick={() => setActiveSection(item.id)}
            >
              <Icon size={15} />
              {item.label}
            </Button>
          );
        })}
      </div>
      {message && (
        <p className="inline-message success mb-4" role="status">
          {message}
        </p>
      )}
      {activeSection === "today" && (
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
                  {shiftSummaries.map(({ shift, sales, returns, ownerTakes, debt, handover }) => (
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
                        </span>
                        {handover && (
                          <span>
                            Handover: {formatKes(handover.cash)} cash · {formatKes(handover.mpesa)}{" "}
                            M-Pesa · {formatKes(handover.debt)} debt
                            {handover.float !== null && <> · float {formatKes(handover.float)}</>}
                            {handover.expectedCash !== null && (
                              <>
                                {" "}
                                · expect {formatKes(handover.expectedCash)}
                                {handover.varianceCash !== null && handover.varianceCash !== 0 && (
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
                  ))}
                </div>
              )}
            </section>
          </div>
        </section>
      )}

      {activeSection === "stock" && (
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

      {activeSection === "staff" && (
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
                  {shiftSummaries.map(({ shift, sales, returns, ownerTakes, debt, handover }) => (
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
                        </span>
                        {handover && (
                          <span>
                            Handover: {formatKes(handover.cash)} cash · {formatKes(handover.mpesa)}{" "}
                            M-Pesa · {formatKes(handover.debt)} debt
                            {handover.float !== null && <> · float {formatKes(handover.float)}</>}
                            {handover.expectedCash !== null && (
                              <>
                                {" "}
                                · expect {formatKes(handover.expectedCash)}
                                {handover.varianceCash !== null && handover.varianceCash !== 0 && (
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
                  ))}
                </div>
              )}
            </section>
          </div>
        </section>
      )}

      {activeSection === "money" && (
        <div className="owner-pane content-columns">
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
                  <Metric label="Cash" value={formatKes(reportTotals.cash)} note="Selected range" />
                  <Metric
                    label="M-Pesa"
                    value={formatKes(reportTotals.mpesa)}
                    note="Selected range"
                  />
                  <Metric label="Debt" value={formatKes(reportTotals.deni)} note="Selected range" />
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
                    {formatKes(reportTotals.deni)} added to customer debt, {reportReturns} returns,{" "}
                    {reportRestocks} restocks, {reportWaste} stock losses, {reportCounts} shelf
                    counts, {formatKes(reportOwnerTakes)} in owner takes, and{" "}
                    {formatKes(reportProfit.profit)} profit after stock cost.
                  </span>
                </div>
              )}
            </div>
          </section>
          <section>
            <div className="section-block section-first">
              <div className="section-head">
                <div>
                  <h2>Subscription</h2>
                  <p>Trial, plan, and M-Pesa renewal</p>
                </div>
                <CreditCard size={18} />
              </div>
              <p className="price-highlight">
                {formatKes(paymentInfo?.price ?? (data.subscription?.price_cents ?? 0) / 100)}
                <span className="metric-note"> / month</span>
              </p>
              <p className="supporting-copy mt-2">
                Status:{" "}
                {data.subscription
                  ? getSubscriptionStatus(
                      data.subscription.trial_ends_at,
                      data.subscription.current_period_end,
                      Date.now(),
                    )
                  : "not set"}
              </p>
              <form className="form-fields" onSubmit={savePlan}>
                <Field label="Plan">
                  <Select
                    value={plan}
                    onValueChange={(value) => setPlan(value as "small" | "club")}
                  >
                    <SelectTrigger>
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent>
                      <SelectItem value="small">Small bar · KES 999</SelectItem>
                      <SelectItem value="club">Club · KES 1,999</SelectItem>
                    </SelectContent>
                  </Select>
                </Field>
                <Field label="Renewal method">
                  <Select
                    value={payMode}
                    onValueChange={(value) => setPayMode(value as "manual" | "stk")}
                  >
                    <SelectTrigger>
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent>
                      <SelectItem value="manual">Pay Bill + code</SelectItem>
                      <SelectItem value="stk">M-Pesa prompt</SelectItem>
                    </SelectContent>
                  </Select>
                </Field>
                <Button type="submit" variant="outline" disabled={busy}>
                  Save preference
                </Button>
              </form>
              {payMode === "stk" && (
                <div className="section-block">
                  <form
                    className="form-fields"
                    onSubmit={async (event) => {
                      event.preventDefault();
                      setBusy(true);
                      try {
                        await stkFn({ data: { phone: mpesaPhone } });
                        setMessage("M-Pesa prompt sent. Confirm it on your phone.");
                      } catch (error) {
                        setMessage(
                          error instanceof Error ? error.message : "Could not send the prompt.",
                        );
                      } finally {
                        setBusy(false);
                      }
                    }}
                  >
                    <Field label="Owner’s M-Pesa phone">
                      <Input
                        type="tel"
                        value={mpesaPhone}
                        onChange={(event) => setMpesaPhone(event.target.value)}
                        placeholder="07xx xxx xxx"
                      />
                    </Field>
                    <Button disabled={busy}>
                      <CreditCard size={14} />
                      Send M-Pesa prompt
                    </Button>
                  </form>
                </div>
              )}
              <div className="section-block">
                <p className="metric-label">Pay Bill + code</p>
                <p className="supporting-copy mt-2">
                  Pay {formatKes(paymentInfo?.price ?? (data.subscription?.price_cents ?? 0) / 100)}{" "}
                  to Pay Bill {paymentInfo?.paybill || "your Pay Bill"}, account{" "}
                  <strong>{paymentInfo?.account || data.bar?.slug}</strong>, then enter the
                  transaction code.
                </p>
                <form className="form-fields" onSubmit={confirmPayment}>
                  <Field label="M-Pesa transaction code">
                    <Input
                      value={manualRef}
                      onChange={(event) => setManualRef(event.target.value.toUpperCase())}
                      maxLength={40}
                      required
                    />
                  </Field>
                  <Button type="submit" variant="outline" disabled={busy}>
                    Confirm payment
                  </Button>
                </form>
              </div>
              {data.payments.length > 0 && (
                <div className="data-list">
                  {data.payments.slice(0, 5).map((item) => (
                    <div className="data-row" key={item.id}>
                      <div className="data-row-main">
                        <strong>
                          {item.status === "paid"
                            ? "Paid"
                            : item.status === "pending"
                              ? "Pending"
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
            <Button type="submit" variant="outline" disabled={busy}>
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
              onClick={async () => {
                if (!window.confirm("Start a new business day and reset the sold-today totals?"))
                  return;
                try {
                  await newDayFn();
                  await onRefresh();
                  setMessage("A new business day has started.");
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

function PasswordChange() {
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

function SaleRow({ sale, drinks }: { sale: Sale; drinks: Drink[] }) {
  return (
    <div className="data-row">
      <div className="data-row-main">
        <strong>
          {drinks.find((drink) => drink.id === sale.drink)?.name ??
            (sale.drink === "_owner_cash"
              ? "Owner cash take"
              : sale.drink === "_pay"
                ? "Debt payment"
                : sale.drink === "_deni"
                  ? "Debt added"
                  : sale.drink)}
          {sale.price < 0 ? " · Return" : ""}
        </strong>
        <span>
          {new Date(sale.t).toLocaleTimeString("en-KE", { hour: "2-digit", minute: "2-digit" })} ·{" "}
          {sale.staff || "Staff"} · {sale.size} × {sale.qty}
        </span>
      </div>
      <div className="data-row-side">
        <strong>{formatKes(Math.abs(sale.price))}</strong>
        <span className="metric-note">
          {sale.pay === "mpesa"
            ? "M-Pesa"
            : sale.pay === "deni"
              ? "Debt"
              : sale.pay === "owner"
                ? "Owner"
                : "Cash"}
        </span>
      </div>
    </div>
  );
}

function EmptyNote({ children }: { children: ReactNode }) {
  return <div className="empty-note">{children}</div>;
}
