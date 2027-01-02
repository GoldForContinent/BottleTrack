import { useCallback, useEffect, useRef, useState, type FormEvent } from "react";
import { createFileRoute, Link } from "@tanstack/react-router";
import { queryOptions, useQueryClient, useSuspenseQuery } from "@tanstack/react-query";
import { useServerFn } from "@tanstack/react-start";
import { z } from "zod";
import {
  ArrowRight,
  Beer,
  Bell,
  Boxes,
  CheckCircle2,
  CircleDollarSign,
  CloudOff,
  CreditCard,
  History,
  LayoutDashboard,
  LoaderCircle,
  ChevronDown,
  Clock,
  LogOut,
  Minus,
  Plus,
  RefreshCw,
  ShieldCheck,
  Moon,
  Sun,
  Utensils,
  Wifi,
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
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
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
  claimStaffAccount,
  createBarAccount,
  getDashboard,
  recordSale,
  setShift,
  shiftExpected,
} from "@/lib/kaunta.functions";
import {
  formatKes,
  formatTrialRemaining,
  getSubscriptionAccess,
  isWeightAtSale,
  roundLineTotal,
} from "@/lib/kaunta.rules";
import {
  appendOperation,
  discardOperation,
  OFFLINE_QUEUE_EVENT,
  readOperations,
  retryOperation,
  syncOperations,
  type OfflineOperation,
  type PendingSale,
} from "@/lib/kaunta.offline";
import { useOfflineOperationHandlers } from "@/lib/kaunta.offline.handlers";
import {
  type Dashboard,
  type Sale,
  type Tab,
  type PaymentType,
  type RoundLine,
  closeCounts,
  closeNum,
  Metric,
  Field,
  paymentLabel,
} from "@/components/screens/shared";
import {
  offlineStorageKey,
  runOffline,
  offlineResultMessage,
  withQueuedShiftActions,
} from "@/lib/kaunta.offline.execution";
import { OfflineQueueDialog } from "@/components/screens/offline-queue";
import { OverviewView } from "@/components/screens/overview";
import { CounterView } from "@/components/screens/counter";
import { FoodView } from "@/components/screens/food";
import { StockView } from "@/components/screens/stock";
import { DebtsView } from "@/components/screens/debts";
import { HistoryView } from "@/components/screens/history";
import { OwnerDesk } from "@/components/screens/owner-desk";
import { AdminMessagesControl } from "@/components/screens/admin-messages";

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
      { title: "MyKaunta Counter — Bar ledger" },
      {
        name: "description",
        content: "Record bar sales, track stock, manage customer debt, and review shifts.",
      },
      { property: "og:title", content: "MyKaunta Counter — Bar ledger" },
      {
        property: "og:description",
        content: "Record bar sales, track stock, manage customer debt, and review shifts.",
      },
      { property: "og:type", content: "website" },
      { name: "twitter:card", content: "summary_large_image" },
    ],
  }),
  validateSearch: z.object({
    tab: z.enum(["overview", "counter", "food", "stock", "debts", "history", "owner"]).optional(),
  }),
  loader: ({ context }) => context.queryClient.ensureQueryData(dashboardQuery),
  component: AppPage,
});

type NoticeKind = "success" | "error";

const tabItems: { id: Tab; label: string; icon: LucideIcon }[] = [
  { id: "overview", label: "Overview", icon: LayoutDashboard },
  { id: "counter", label: "Counter", icon: Beer },
  { id: "food", label: "Food", icon: Utensils },
  { id: "stock", label: "Stock", icon: Boxes },
  { id: "debts", label: "Debts", icon: CircleDollarSign },
  { id: "history", label: "History", icon: History },
  { id: "owner", label: "Owner desk", icon: ShieldCheck },
];

/** "3:41" — hours:minutes a shift has been running. */
function formatShiftElapsed(ms: number): string {
  const totalMinutes = Math.max(0, Math.floor(ms / 60_000));
  return `${Math.floor(totalMinutes / 60)}:${String(totalMinutes % 60).padStart(2, "0")}`;
}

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
  const offlineHandlers = useOfflineOperationHandlers();
  const [activeTab, setActiveTab] = useState<Tab>(
    search.tab ?? (data.role === "staff" ? "counter" : "overview"),
  );
  const [online, setOnline] = useState(true);
  const [pendingOperations, setPendingOperations] = useState<OfflineOperation[]>([]);
  // This user's open shift, including a shift whose open operation is still
  // waiting in the durable outbox. The clock is defined before early returns
  // so the hooks always run in the same order.
  const screenData = withQueuedShiftActions(data, pendingOperations);
  const currentShift = screenData.shifts.find(
    (shift) => shift.user_id === data.user.id && shift.close_at === null,
  );
  const phase2Shift = currentShift?.open_cash !== null && currentShift?.open_cash !== undefined;
  const [clockTick, setClockTick] = useState(() => Date.now());
  useEffect(() => {
    if (!currentShift) return;
    const timer = window.setInterval(() => setClockTick(Date.now()), 10_000);
    return () => window.clearInterval(timer);
  }, [currentShift]);
  const [round, setRound] = useState<RoundLine[]>([]);
  const [roundId, setRoundId] = useState("");
  const [payment, setPayment] = useState<PaymentType>("cash");
  const [customer, setCustomer] = useState("");
  // Optional debtor phone captured with debt sales — the owner can call
  // the customer when the bartender is away.
  const [debtPhone, setDebtPhone] = useState("");
  const [closeShiftOpen, setCloseShiftOpen] = useState(false);
  const [staffCountSaved, setStaffCountSaved] = useState(false);
  const [startShiftOpen, setStartShiftOpen] = useState(false);
  // Optional change money placed in the drawer when the shift opens —
  // recorded once at open so it cannot be edited later at close.
  const [openFloat, setOpenFloat] = useState("");
  const [openMpesa, setOpenMpesa] = useState("");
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
  const [notice, setNoticeState] = useState("");
  const [noticeKind, setNoticeKind] = useState<NoticeKind>("error");
  const setNotice = useCallback((message: string, kind: NoticeKind = "error") => {
    setNoticeState(message);
    setNoticeKind(kind);
  }, []);
  const [queueReviewOpen, setQueueReviewOpen] = useState(false);
  const [queueBusy, setQueueBusy] = useState(false);
  // Sale charging and shift saves have different progress indicators. Sharing
  // this flag made the counter show its sale spinner during a shift save.
  const [busy, setBusy] = useState(false);
  const [shiftBusy, setShiftBusy] = useState(false);
  const [saleSaving, setSaleSaving] = useState(false);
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
  // Carry-over made physical: when a new handover is opened, suggest its
  // counted Cash and M-Pesa. The operator still confirms or corrects both
  // figures before Start shift — nothing is recorded without confirmation.
  // Keying by handover lets later shifts refresh the suggestion while
  // cancelling and reopening the same handover preserves the user's edits.
  const suggestedHandoverRef = useRef<string | null>(null);
  useEffect(() => {
    if (!startShiftOpen) return;
    const handover = data.handover;
    if (!handover) return;
    const suggestionKey = `${data.user.id}:${data.bar?.id ?? ""}:${handover.id}`;
    if (suggestedHandoverRef.current === suggestionKey) return;
    suggestedHandoverRef.current = suggestionKey;
    setOpenFloat(
      handover.close_cash === null || handover.close_cash === undefined
        ? ""
        : String(handover.close_cash),
    );
    setOpenMpesa(
      handover.close_mpesa === null || handover.close_mpesa === undefined
        ? ""
        : String(handover.close_mpesa),
    );
  }, [data.bar?.id, data.handover, data.user.id, startShiftOpen]);

  const storageKey = offlineStorageKey(data);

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

  const refreshQueue = useCallback(async () => {
    const operations = await readOperations(storageKey);
    setPendingOperations(operations);
  }, [storageKey]);
  const syncInFlightRef = useRef(false);
  const syncQueue = useCallback(async () => {
    setOnline(navigator.onLine);
    if (!navigator.onLine || !data.bar || syncInFlightRef.current) return;
    syncInFlightRef.current = true;
    try {
      const summary = await syncOperations(storageKey, offlineHandlers, { receiptBacked: true });
      setPendingOperations(summary.operations);
      if (summary.synced > 0) {
        await queryClient.invalidateQueries({ queryKey: ["kaunta", "dashboard"] });
      }
      if (summary.conflicts > 0) {
        setNotice(
          `${summary.conflicts} offline transaction${summary.conflicts === 1 ? "" : "s"} need review before replay can continue.`,
        );
      }
    } catch (error) {
      setNotice(error instanceof Error ? error.message : "Could not sync offline transactions.");
    } finally {
      syncInFlightRef.current = false;
    }
  }, [data.bar, offlineHandlers, queryClient, setNotice, storageKey]);

  useEffect(() => {
    let cancelled = false;
    const updateNetwork = () => setOnline(navigator.onLine);
    const onQueueChanged = (event: Event) => {
      const key = (event as CustomEvent<{ key?: string }>).detail?.key;
      if (key === storageKey && !cancelled) void refreshQueue().catch(() => undefined);
    };
    const onStorage = (event: StorageEvent) => {
      // localStorage mirrors are written after every IndexedDB update, so
      // another tab can refresh without waiting for the next focus/refetch.
      if (!cancelled && (event.key === storageKey || event.key === `${storageKey}:operations`)) {
        void refreshQueue().catch(() => undefined);
      }
    };
    updateNetwork();
    window.addEventListener("online", syncQueue);
    window.addEventListener("offline", updateNetwork);
    window.addEventListener("storage", onStorage);
    window.addEventListener(OFFLINE_QUEUE_EVENT, onQueueChanged);
    void refreshQueue()
      .then(() => {
        if (!cancelled && navigator.storage?.persist)
          void navigator.storage.persist().catch(() => false);
        if (!cancelled && navigator.onLine) void syncQueue();
      })
      .catch((error) => {
        if (!cancelled)
          setNotice(
            error instanceof Error ? error.message : "Could not read offline transactions.",
          );
      });
    return () => {
      cancelled = true;
      window.removeEventListener("online", syncQueue);
      window.removeEventListener("offline", updateNetwork);
      window.removeEventListener("storage", onStorage);
      window.removeEventListener(OFFLINE_QUEUE_EVENT, onQueueChanged);
    };
  }, [refreshQueue, setNotice, storageKey, syncQueue]);

  // Once a real difference has appeared, keep the explanation field
  // visible until the form closes — it must never vanish mid-edit.
  useEffect(() => {
    if (closeDiffers) setNoteShown(true);
  }, [closeDiffers]);

  const refresh = async () => {
    await queryClient.invalidateQueries({ queryKey: ["kaunta", "dashboard"] });
  };

  async function makeBar(name: string, phone: string) {
    setBusy(true);
    setNotice("");
    try {
      await createBarFn({ data: { name, phone } });
      await refresh();
      setNotice(
        "Your bar is ready with a free 7-day trial. Payments open when the trial ends.",
        "success",
      );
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

  async function queueSales(sales: PendingSale[]): Promise<OfflineOperation[]> {
    const operations: OfflineOperation[] = [];
    for (const sale of sales) {
      operations.push(await appendOperation(storageKey, { type: "sale", payload: sale }));
    }
    await refreshQueue();
    return operations;
  }

  async function runQueueSync() {
    setQueueBusy(true);
    try {
      await syncQueue();
    } finally {
      setQueueBusy(false);
    }
  }

  async function retryQueuedOperation(id: string) {
    const operation = pendingOperations.find((item) => item.id === id);
    if (
      operation?.conflict?.uncertain &&
      !window.confirm(
        "The server may already have received this transaction. Review the ledger before retrying it?",
      )
    ) {
      return;
    }
    setQueueBusy(true);
    try {
      await retryOperation(storageKey, id);
      await refreshQueue();
      await syncQueue();
    } finally {
      setQueueBusy(false);
    }
  }

  async function discardQueuedOperation(operation: OfflineOperation) {
    if (!window.confirm(`Remove this queued ${operation.type} from this device?`)) return;
    setQueueBusy(true);
    try {
      await discardOperation(storageKey, operation.id);
      await refreshQueue();
    } finally {
      setQueueBusy(false);
    }
  }

  function roundWeightError(): string | null {
    const invalid = round.find((line) => {
      const drink = data.drinks.find((item) => item.id === line.drinkId);
      if (!drink || !isWeightAtSale(drink, line.size)) return false;
      return (
        line.quantity !== 1 ||
        typeof line.weightKg !== "number" ||
        !Number.isFinite(line.weightKg) ||
        line.weightKg <= 0 ||
        line.weightKg > 100000 ||
        line.weightKg !== Math.round(line.weightKg * 1000) / 1000 ||
        roundLineTotal(line) <= 0
      );
    });
    return invalid
      ? "Enter a valid weight for every weighed food line with a total of at least KES 1 before charging."
      : null;
  }

  // Pre-charge confirmation: show the round's lines, totals and payment
  // method before anything is recorded — a mis-tapped tender is otherwise
  // only fixable by returning the sale afterwards.
  function openChargeConfirm() {
    if (round.length === 0) return;
    const weightError = roundWeightError();
    if (weightError) {
      setNotice(weightError);
      return;
    }
    if (payment === "deni" && !customer.trim()) {
      setNotice("Enter the customer name before charging to debt.");
      return;
    }
    setChargeConfirmOpen(true);
  }

  async function chargeRound() {
    if (round.length === 0) return;
    const weightError = roundWeightError();
    if (weightError) {
      setNotice(weightError);
      return;
    }
    if (!currentShift) {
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
    const occurredAt = Date.now();
    const shiftId = currentShift.id;
    const sales: PendingSale[] = round.map((item) => ({
      drinkId: item.drinkId,
      size: item.size,
      quantity: item.quantity,
      ...(item.weightKg === undefined ? {} : { weightKg: item.weightKg }),
      payment,
      customer: customer.trim(),
      phone: debtPhone.trim(),
      round: roundId,
      operationId: item.operationId,
      occurredAt,
      shiftId,
    }));
    const clearRound = () => {
      setRound([]);
      setRoundId("");
    };
    if (!navigator.onLine) {
      try {
        const operations = await queueSales(sales);
        clearRound();
        if (operations.some((operation) => operation.status === "conflict")) {
          setNotice(
            "A sale needs review before it can sync. Open Offline transactions to review it.",
          );
          setQueueReviewOpen(true);
        } else {
          setSaleCard({ kind: "offline", ...receipt });
        }
      } catch {
        setNotice("This device could not save the sale. Keep this screen open and retry.");
      } finally {
        setBusy(false);
      }
      return;
    }
    try {
      for (let index = 0; index < sales.length; index += 1) {
        const sale = sales[index];
        if (!sale) continue;
        const result = await runOffline(data, "sale", sale, recordSaleFn);
        if (result.status !== "synced") {
          // The current operation is already durable after a network failure.
          // Queue only this sale and the unsent remainder, never earlier acks.
          const operations = await queueSales(sales.slice(index));
          clearRound();
          if (
            result.status === "conflict" ||
            operations.some((operation) => operation.status === "conflict")
          ) {
            setNotice("A sale needs review before replay can continue.");
            setQueueReviewOpen(true);
          } else {
            setSaleCard({ kind: "offline", ...receipt });
          }
          return;
        }
      }
      clearRound();
      setCustomer("");
      setDebtPhone("");
      await refresh();
      setSaleCard({ kind: "recorded", ...receipt });
    } catch (error) {
      if (!navigator.onLine) {
        try {
          await queueSales(sales);
          clearRound();
          setSaleCard({ kind: "offline", ...receipt });
        } catch {
          setNotice("This device could not save the sale. Keep this screen open and retry.");
        }
      } else {
        // Keep the round visible for correction. Already confirmed sale IDs
        // are idempotent if the operator retries the same round.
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
      <div className="app-frame admin-frame">
        <header className="app-topbar admin-topbar">
          <div className="brand-lockup">
            <span className="brand-stamp">
              <ShieldCheck size={20} />
            </span>
            <span>
              <span className="brand-name">MyKaunta Systems</span>
              <span className="brand-caption">Operator access</span>
            </span>
          </div>
          <div className="button-row admin-topbar-actions">
            <AdminMessagesControl />
            <Button variant="ghost" size="icon" aria-label="Sign out" onClick={() => void logout()}>
              <LogOut size={16} />
            </Button>
          </div>
        </header>
        <main className="page-shell admin-workspace">
          <section className="section-block section-first">
            <p className="eyebrow">MyKaunta Systems</p>
            <h1 className="display-title">Operator access</h1>
            <p className="lead-copy">This account manages every bar in the systems console.</p>
            <div className="button-row mt-6">
              <Button asChild>
                <Link to="/admin">
                  Open systems console
                  <ArrowRight size={16} />
                </Link>
              </Button>
              <Button variant="outline" onClick={() => void logout()}>
                <LogOut size={15} />
                Sign out
              </Button>
            </div>
          </section>
        </main>
      </div>
    );
  }

  if (!data.role || !data.bar) {
    return (
      <SetupAccount
        profileName={data.profile.full_name}
        profilePhone={data.profile.phone}
        busy={busy}
        notice={notice}
        noticeKind={noticeKind}
        onMakeBar={makeBar}
        onJoinBar={joinBar}
      />
    );
  }

  const role = data.role === "owner" ? "owner" : "staff";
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
  const subscriptionStatus = subscriptionAccess?.status ?? "suspended";
  const visibleTabs = role === "owner" ? tabItems : tabItems.filter((item) => item.id !== "owner");
  const initials = (data.profile.full_name || data.user.email || "MyKaunta")
    .split(/\s+/)
    .map((word) => word[0] ?? "")
    .slice(0, 2)
    .join("")
    .toUpperCase();

  // Most recent closed shift on this bar — the drawer handover the next
  // operator inherits, shown before they start their own shift.
  const previousHandover = data.handover;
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
  const roundTotal = round.reduce((sum, line) => sum + roundLineTotal(line), 0);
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

  function beginCloseShift() {
    const opening = !closeShiftOpen;
    setCloseShiftOpen(opening);
    if (opening && currentShift) {
      if (role === "staff") {
        // Staff enter a physical count first. Expected balances are not
        // sent to the browser until that count has been submitted.
        setCloseExpected(null);
        setCloseCash("");
        setCloseMpesa("");
        setCloseDebt("");
        setVarianceNote("");
        setNoteShown(false);
        setExpectedSettled(true);
        setStaffCountSaved(false);
        return;
      }
      // Owners may pre-fill expectations; staff use the count-first flow.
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
    setShiftBusy(true);
    try {
      const operationId = crypto.randomUUID();
      const execution = await runOffline(
        data,
        "shift",
        {
          action: "close",
          id: currentShift.id,
          cash: countedCash,
          mpesa: countedMpesa,
          debt: countedDebt,
          counts: {
            ...(varianceNote.trim() ? { variance_note: varianceNote.trim() } : {}),
            operation_id: operationId,
          },
          operationId,
          occurredAt: Date.now(),
        },
        setShiftFn,
      );
      setCloseShiftOpen(false);
      setCloseExpected(null);
      setVarianceNote("");
      setCloseCash("");
      setCloseMpesa("");
      setCloseDebt("");
      if (execution.status === "synced") await refresh();
      else await refreshQueue();
      setNotice(
        offlineResultMessage(execution, "Shift closed with the counted till totals."),
        execution.status === "conflict" ? "error" : "success",
      );
      if (execution.status === "conflict") setQueueReviewOpen(true);
    } catch (error) {
      // The server computes its own expected totals (a sale may have landed
      // between pre-fill and submit) — if it demands an explanation, reveal
      // the field so the operator can type it.
      if (error instanceof Error && error.message.includes("explanation")) {
        setNoteShown(true);
      }
      setNotice(error instanceof Error ? error.message : "Could not close the shift.");
    } finally {
      setShiftBusy(false);
    }
  }

  async function submitShiftCount() {
    if (!currentShift) return;
    setShiftBusy(true);
    setNotice("");
    try {
      const operationId = crypto.randomUUID();
      const execution = await runOffline(
        data,
        "shift",
        {
          action: "count",
          id: currentShift.id,
          cash: Number(closeCash) || 0,
          mpesa: Number(closeMpesa) || 0,
          debt: Number(closeDebt) || 0,
          counts: {
            operation_id: operationId,
            reason: varianceNote.trim() || "Physical count",
          },
          operationId,
          occurredAt: Date.now(),
        },
        setShiftFn,
      );
      setExpectedSettled(true);
      setNoteShown(false);
      setStaffCountSaved(true);
      if (execution.status !== "synced") {
        setCloseExpected(null);
        await refreshQueue();
        setNotice(
          offlineResultMessage(
            execution,
            "Count saved. Expected totals will be available after it syncs.",
          ),
          execution.status === "conflict" ? "error" : "success",
        );
        if (execution.status === "conflict") setQueueReviewOpen(true);
        return;
      }
      let result = execution.result as {
        expected_cash?: number;
        expected_mpesa?: number;
        expected_debt?: number;
        expected_deni?: number;
        till_restocks?: number;
        owner_cash?: number;
      };
      if (typeof result.expected_cash !== "number") {
        result = await shiftExpectedFn({ data: { shiftId: currentShift.id } });
      }
      setCloseExpected({
        cash: Number(result.expected_cash ?? 0),
        mpesa: Number(result.expected_mpesa ?? 0),
        deni: Number(result.expected_debt ?? result.expected_deni ?? 0),
        till: Number(result.till_restocks ?? 0),
        owner: Number(result.owner_cash ?? 0),
      });
      setNotice("Count saved. Expected totals are now available for review.", "success");
    } catch (error) {
      setNotice(error instanceof Error ? error.message : "Could not save the count.");
    } finally {
      setShiftBusy(false);
    }
  }

  async function openShift() {
    if (
      !currentShift &&
      (subscriptionStatus === "suspended" || subscriptionStatus === "shifts_blocked")
    ) {
      setNotice("New shifts are paused until the subscription is renewed.");
      setStartShiftOpen(false);
      return;
    }
    setShiftBusy(true);
    try {
      const floatAmount = Math.max(0, Number(openFloat) || 0);
      const mpesaAmount = Math.max(0, Number(openMpesa) || 0);
      const operationId = crypto.randomUUID();
      const clientShiftId = crypto.randomUUID();
      const execution = await runOffline(
        data,
        "shift",
        {
          action: "open",
          counts: {
            cash: floatAmount,
            mpesa: mpesaAmount,
            // Legacy bars use this field; Phase 2 uses the physical cash count.
            open_float: floatAmount,
            client_shift_id: clientShiftId,
          },
          operationId,
          occurredAt: Date.now(),
        },
        setShiftFn,
      );
      setOpenFloat("");
      setOpenMpesa("");
      setStartShiftOpen(false);
      if (execution.status === "synced") await refresh();
      else await refreshQueue();
      setNotice(
        offlineResultMessage(
          execution,
          floatAmount > 0 || mpesaAmount > 0
            ? `Shift opened with Cash ${formatKes(floatAmount)} and M-Pesa ${formatKes(mpesaAmount)}.`
            : "Shift opened with a zero opening count.",
        ),
        execution.status === "conflict" ? "error" : "success",
      );
      if (execution.status === "conflict") setQueueReviewOpen(true);
    } catch (error) {
      setNotice(error instanceof Error ? error.message : "Could not open the shift.");
    } finally {
      setShiftBusy(false);
    }
  }

  return (
    <div className="app-frame">
      <header className="app-topbar">
        <div className="brand-lockup">
          <span className="brand-stamp">
            <Beer size={16} />
          </span>
          <span className="brand-name">MyKaunta</span>
          <span className="topbar-bar" title={data.bar.name}>
            {data.bar.name}
          </span>
        </div>
        <div className="topbar-meta">
          <button
            type="button"
            className={`shift-chip${currentShift ? "" : " closed"}`}
            disabled={
              !currentShift &&
              (subscriptionStatus === "suspended" || subscriptionStatus === "shifts_blocked")
            }
            onClick={() => (currentShift ? beginCloseShift() : setStartShiftOpen(true))}
            title={
              currentShift
                ? `Open since ${
                    currentShift.open_at
                      ? new Date(currentShift.open_at).toLocaleTimeString("en-KE", {
                          hour: "2-digit",
                          minute: "2-digit",
                          hour12: false,
                        })
                      : "—"
                  } · tap to end`
                : "Start shift"
            }
          >
            <Clock size={14} />
            <span className="shift-chip-label">Shift</span>
            <strong>
              {currentShift
                ? formatShiftElapsed(clockTick - (currentShift.open_at ?? clockTick))
                : "Closed"}
            </strong>
            <ChevronDown size={14} />
          </button>
          <span
            className={`status-chip${online ? " online" : " warn"}`}
            title={
              pendingOperations.length > 0
                ? `${pendingOperations.length} transactions waiting to sync`
                : undefined
            }
          >
            {online ? <Wifi size={13} /> : <CloudOff size={13} />}
            <span className="sync-text">
              {online ? "Online" : "Offline"}
              {pendingOperations.length > 0 ? ` · ${pendingOperations.length} queued` : ""}
            </span>
          </span>
          <DropdownMenu>
            <DropdownMenuTrigger asChild>
              <Button variant="ghost" className="account-trigger" aria-label="Account menu">
                <span className="avatar-initials">{initials}</span>
              </Button>
            </DropdownMenuTrigger>
            <DropdownMenuContent align="end" className="min-w-56">
              <DropdownMenuLabel className="font-normal">
                <span className="block truncate text-sm font-medium">
                  {data.profile.full_name || data.user.email}
                </span>
                <span className="block text-xs text-muted-foreground">
                  {role === "owner" ? "Bar owner" : "Staff member"}
                </span>
              </DropdownMenuLabel>
              <DropdownMenuSeparator />
              <DropdownMenuItem onClick={() => setLightMode((current) => !current)}>
                {lightMode ? <Moon size={16} /> : <Sun size={16} />}
                {lightMode ? "Dark theme" : "Light theme"}
              </DropdownMenuItem>
              <DropdownMenuItem onClick={() => void refresh()}>
                <RefreshCw size={16} />
                Refresh ledger
              </DropdownMenuItem>
              {role === "owner" && (
                <DropdownMenuItem onClick={() => navTo("owner")}>
                  <ShieldCheck size={16} />
                  Owner desk
                </DropdownMenuItem>
              )}
              <DropdownMenuSeparator />
              <DropdownMenuItem onClick={logout}>
                <LogOut size={16} />
                Sign out
              </DropdownMenuItem>
            </DropdownMenuContent>
          </DropdownMenu>
        </div>
      </header>

      <div className="app-workspace">
        <aside className="app-rail" aria-label="Main navigation">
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
        </aside>

        <main className="app-main">
          {data.announcement && (
            <div className="banner-line">
              <Bell size={16} />
              <span>{data.announcement.body}</span>
            </div>
          )}
          {subscriptionStatus === "trial" && (
            <div className="banner-line mt-3" role="status">
              <CreditCard size={16} />
              <span>
                Free trial active
                {subscriptionAccess
                  ? ` — ${formatTrialRemaining(subscriptionAccess.end, Date.now())} remaining`
                  : ""}
                . Payments open when the trial ends.
              </span>
            </div>
          )}
          {subscriptionStatus === "suspended" && (
            <div className="banner-line banner-danger mt-3">
              <CreditCard size={16} />
              <span>New sales and shifts are paused until a prepaid package is approved.</span>
            </div>
          )}
          {subscriptionStatus === "grace" && (
            <div className="banner-line mt-3">
              <CreditCard size={16} />
              <span>Grace period: renew your prepaid package before owner reports lock.</span>
            </div>
          )}
          {subscriptionStatus === "owner_locked" && (
            <div className="banner-line banner-danger mt-3">
              <CreditCard size={16} />
              <span>
                Owner reports are locked. Sales in an existing open shift remain available.
              </span>
            </div>
          )}
          {subscriptionStatus === "shifts_blocked" && (
            <div className="banner-line banner-danger mt-3">
              <CreditCard size={16} />
              <span>New shifts are paused. Sales in an existing open shift remain available.</span>
            </div>
          )}
          {pendingOperations.length > 0 && (
            <div className="banner-line mt-3">
              <CloudOff size={16} />
              <span>
                {pendingOperations.length} transaction
                {pendingOperations.length === 1 ? "" : "s"} still waiting to sync from this device.
              </span>
              <Button
                type="button"
                size="sm"
                variant="outline"
                onClick={() => setQueueReviewOpen(true)}
              >
                Review
              </Button>
            </div>
          )}

          {activeTab !== "counter" && (
            <div className="page-heading">
              <h1>{tabItems.find((item) => item.id === activeTab)?.label ?? "Overview"}</h1>
            </div>
          )}

          {activeTab === "overview" && (
            // One compact strip: cash / M-Pesa / debt / shift — four across on
            // desktop, 2×2 on phones, amounts never wrap.
            <div className="metric-grid section-first">
              <Metric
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
              <Metric
                label="Shift"
                value={currentShift ? "Open" : "Closed"}
                note={
                  currentShift
                    ? `since ${new Date(currentShift.open_at).toLocaleTimeString("en-KE", {
                        hour: "2-digit",
                        minute: "2-digit",
                        hour12: false,
                      })}`
                    : "start one from the top chip"
                }
              />
            </div>
          )}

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

          <Dialog
            open={closeShiftOpen && currentShift !== null}
            onOpenChange={(open) => {
              if (!open) setCloseShiftOpen(false);
            }}
          >
            <DialogContent>
              <DialogHeader>
                <DialogTitle>End shift</DialogTitle>
              </DialogHeader>
              {currentShift && (
                <form className="form-grid" onSubmit={submitShiftClose}>
                  <p className="supporting-copy wide">
                    {closeExpected
                      ? "Pre-filled from the system's sales — correct each figure to what you physically count."
                      : "Enter the till totals counted at handover."}
                  </p>
                  {/* The lookup failing used to degrade silently — the
                      form just looked empty. Say it out loud instead. */}
                  {expectedSettled && closeExpected === null && role === "staff" && (
                    <p className="supporting-copy wide">
                      Enter your physical counts, then choose Save count. Expected Cash and M-Pesa
                      stay hidden until that count is submitted.
                    </p>
                  )}
                  {expectedSettled && closeExpected === null && role === "owner" && (
                    <p className="supporting-copy wide">
                      <span className="status-chip warn">Expected totals unavailable</span> The
                      system couldn't pre-fill this time — count each total yourself.
                    </p>
                  )}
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
                    {role === "staff" && (
                      <Button
                        type="button"
                        variant="outline"
                        disabled={shiftBusy}
                        aria-busy={shiftBusy}
                        onClick={() => void submitShiftCount()}
                      >
                        {shiftBusy ? "Saving count…" : "Save count"}
                      </Button>
                    )}
                    <Button
                      type="submit"
                      disabled={shiftBusy || (role === "staff" && phase2Shift && !staffCountSaved)}
                      aria-busy={shiftBusy}
                    >
                      {shiftBusy
                        ? "Saving handover…"
                        : role === "staff" && phase2Shift && !staffCountSaved
                          ? "Save count first"
                          : "Save handover"}
                    </Button>
                    <Button
                      type="button"
                      variant="outline"
                      onClick={() => setCloseShiftOpen(false)}
                    >
                      Cancel
                    </Button>
                  </div>
                </form>
              )}
            </DialogContent>
          </Dialog>

          <Dialog open={startShiftOpen} onOpenChange={setStartShiftOpen}>
            <DialogContent className="max-w-sm">
              <DialogHeader>
                <DialogTitle>Start shift</DialogTitle>
              </DialogHeader>
              <p className="supporting-copy">
                Enter the physical opening counts. Cash is carried into the drawer once; M-Pesa is
                recorded separately for the money ledger.
              </p>
              <div className="form-grid">
                <Field label="Opening Cash / float · KES">
                  <Input
                    type="number"
                    min="0"
                    inputMode="numeric"
                    placeholder="0"
                    aria-label="Opening Cash in KES"
                    value={openFloat}
                    onFocus={(event) => event.currentTarget.select()}
                    onChange={(event) => setOpenFloat(event.target.value)}
                  />
                </Field>
                <Field label="Opening M-Pesa · KES">
                  <Input
                    type="number"
                    min="0"
                    inputMode="numeric"
                    placeholder="0"
                    aria-label="Opening M-Pesa in KES"
                    value={openMpesa}
                    onFocus={(event) => event.currentTarget.select()}
                    onChange={(event) => setOpenMpesa(event.target.value)}
                  />
                </Field>
              </div>
              <DialogFooter>
                <Button
                  type="button"
                  variant="outline"
                  disabled={shiftBusy}
                  onClick={() => setStartShiftOpen(false)}
                >
                  Cancel
                </Button>
                <Button
                  type="button"
                  onClick={openShift}
                  disabled={shiftBusy}
                  aria-busy={shiftBusy}
                >
                  <Plus size={14} />
                  {shiftBusy ? "Starting shift…" : "Start shift"}
                </Button>
              </DialogFooter>
            </DialogContent>
          </Dialog>
          {notice && (
            <div
              className={`inline-message${noticeKind === "success" ? " success" : ""} mb-4`}
              role={noticeKind === "error" ? "alert" : "status"}
            >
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
                        {line.weightKg === undefined
                          ? `${line.quantity} × ${formatKes(line.unitPrice)}`
                          : `${line.weightKg} kg at ${formatKes(line.unitPrice)}/kg`}
                      </span>
                    </div>
                    <div className="data-row-side">
                      <strong>{formatKes(roundLineTotal(line))}</strong>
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
                    setSaleSaving(true);
                    void chargeRound()
                      .catch((error) => {
                        setBusy(false);
                        setNotice(
                          error instanceof Error ? error.message : "Could not record this sale.",
                        );
                      })
                      .finally(() => setSaleSaving(false));
                  }}
                >
                  Confirm — charge {formatKes(roundTotal)}
                </Button>
              </DialogFooter>
            </DialogContent>
          </Dialog>

          <Dialog open={saleSaving} onOpenChange={() => undefined}>
            <DialogContent
              className="max-w-sm"
              showCloseButton={false}
              onEscapeKeyDown={(event) => event.preventDefault()}
              onPointerDownOutside={(event) => event.preventDefault()}
            >
              <DialogHeader className="items-center sm:text-center">
                <LoaderCircle
                  size={42}
                  className="animate-spin text-[var(--primary)]"
                  aria-hidden="true"
                />
                <DialogTitle>Recording sale</DialogTitle>
              </DialogHeader>
              <p className="metric-note text-center" role="status" aria-live="polite">
                Saving the sale and updating stock. Please wait.
              </p>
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
            <OverviewView data={screenData} salesToday={salesToday} onNavigate={navTo} />
          )}
          {activeTab === "counter" && (
            <CounterView
              data={screenData}
              role={role}
              round={round}
              setRound={setRound}
              roundId={roundId}
              setRoundId={setRoundId}
              payment={payment}
              setPayment={setPayment}
              customer={customer}
              setCustomer={setCustomer}
              debtPhone={debtPhone}
              setDebtPhone={setDebtPhone}
              onCharge={openChargeConfirm}
              busy={busy}
              shiftOpen={Boolean(currentShift)}
              onRefresh={refresh}
              onOpenFood={() => navTo("food")}
            />
          )}
          {activeTab === "food" && role !== null && (
            <FoodView data={screenData} role={role} onRefresh={refresh} />
          )}
          {activeTab === "stock" && <StockView data={screenData} role={role} onRefresh={refresh} />}
          {activeTab === "debts" && <DebtsView data={screenData} onRefresh={refresh} />}
          {activeTab === "history" && <HistoryView data={screenData} onRefresh={refresh} />}
          {activeTab === "owner" && role === "owner" && (
            <OwnerDesk data={screenData} onRefresh={refresh} />
          )}
        </main>
      </div>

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

      <OfflineQueueDialog
        open={queueReviewOpen}
        onOpenChange={setQueueReviewOpen}
        operations={pendingOperations}
        busy={queueBusy}
        onSync={runQueueSync}
        onRetry={retryQueuedOperation}
        onDiscard={discardQueuedOperation}
      />
    </div>
  );
}

function SetupAccount({
  profileName,
  profilePhone,
  busy,
  notice,
  noticeKind,
  onMakeBar,
  onJoinBar,
}: {
  profileName: string;
  profilePhone: string;
  busy: boolean;
  notice: string;
  noticeKind: NoticeKind;
  onMakeBar: (name: string, phone: string) => Promise<void>;
  onJoinBar: (code: string, name: string, phone: string) => Promise<void>;
}) {
  const [tab, setTab] = useState<"owner" | "staff">("owner");
  const [name, setName] = useState(profileName);
  const [ownerPhone, setOwnerPhone] = useState(profilePhone);
  const [code, setCode] = useState("");
  const [phone, setPhone] = useState("");
  return (
    <main className="page-shell max-w-2xl py-12">
      <div className="brand-lockup">
        <span className="brand-stamp">
          <Beer size={20} />
        </span>
        <span>
          <span className="brand-name">MyKaunta</span>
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
                void onMakeBar(name, ownerPhone);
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
              <Field label="Owner phone number">
                <Input
                  type="tel"
                  autoComplete="tel"
                  value={ownerPhone}
                  onChange={(event) => setOwnerPhone(event.target.value)}
                  required
                  placeholder="07xx xxx xxx"
                />
              </Field>
              <p className="field-help">
                Your new bar includes a free 7-day trial. Choose a prepaid package after the trial.
                Your phone is used for payment and support follow-ups.
              </p>
              {notice && (
                <p
                  className={`inline-message${noticeKind === "success" ? " success" : ""}`}
                  role={noticeKind === "error" ? "alert" : "status"}
                >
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
                <p
                  className={`inline-message${noticeKind === "success" ? " success" : ""}`}
                  role={noticeKind === "error" ? "alert" : "status"}
                >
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
