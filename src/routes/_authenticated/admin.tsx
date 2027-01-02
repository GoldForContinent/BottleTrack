import { useMemo, useState } from "react";
import { createFileRoute, Link, useNavigate } from "@tanstack/react-router";
import { queryOptions, useQuery, useQueryClient, useSuspenseQuery } from "@tanstack/react-query";
import { useServerFn } from "@tanstack/react-start";
import {
  ArrowLeft,
  CalendarClock,
  Check,
  CircleDollarSign,
  LogOut,
  MessageSquare,
  Phone,
  RefreshCw,
  ShieldCheck,
  Undo2,
} from "lucide-react";

import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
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
import { Textarea } from "@/components/ui/textarea";
import { supabase } from "@/integrations/supabase/client";
import { AdminMessagesControl } from "@/components/screens/admin-messages";
import {
  addAdminNote,
  adminSetSubscription,
  dismissAdminTask,
  getAdminBar,
  getAdminDashboard,
  resetAdminPassword,
  reviewManualPayment,
  setAdminFollowUp,
} from "@/lib/kaunta.functions";
import { formatKes } from "@/lib/kaunta.rules";
import {
  ADMIN_DAY_MS,
  ADMIN_TIME_ZONE,
  adminCallUrl,
  adminDaysLeftLabel,
  adminPhoneLabel,
  adminStatusLabel,
  adminTaskContactMessage,
  adminWhatsappUrl,
  filterAdminBars,
  formatAdminDate,
  type AdminBar,
  type AdminBarDetail,
  type AdminBarFilter,
  type AdminConsoleData,
  type AdminPayment,
  type AdminRecentlyDone,
  type AdminTab,
  type AdminTask,
} from "@/lib/kaunta.admin";

const adminQuery = queryOptions({
  queryKey: ["kaunta", "admin"],
  queryFn: () => getAdminDashboard(),
  staleTime: 20_000,
});

type AdminSearch = { tab?: AdminTab | undefined; bar?: string | undefined };
type AdminAction =
  | { kind: "payment"; payment: AdminPayment; action: "approve" | "reject" }
  | { kind: "subscription"; bar: AdminBar; action: "suspend" | "add_days" | "reactivate" }
  | { kind: "reset"; bar: AdminBar }
  | { kind: "note"; bar: AdminBar }
  | { kind: "followup"; bar: AdminBar };

export const Route = createFileRoute("/_authenticated/admin")({
  head: () => ({
    meta: [
      { title: "MyKaunta Systems — Bar operator console" },
      {
        name: "description",
        content: "Today’s follow-ups, bar subscriptions, payments, and service messages.",
      },
      { property: "og:title", content: "MyKaunta Systems — Bar operator console" },
      {
        property: "og:description",
        content: "Manage MyKaunta bars, payments, follow-ups, and service messages.",
      },
      { property: "og:type", content: "website" },
      { name: "twitter:card", content: "summary_large_image" },
    ],
  }),
  validateSearch: (search: Record<string, unknown>): AdminSearch => ({
    tab: ["today", "bars", "business"].includes(String(search["tab"]))
      ? (search["tab"] as AdminTab)
      : undefined,
    bar: typeof search["bar"] === "string" && search["bar"] ? search["bar"] : undefined,
  }),
  loader: ({ context }) => context.queryClient.ensureQueryData(adminQuery),
  errorComponent: ({ error }) => (
    <AdminError
      message={error instanceof Error ? error.message : "The systems console could not be loaded."}
    />
  ),
  component: AdminPage,
});

function AdminPage() {
  const { data: rawData } = useSuspenseQuery({ ...adminQuery, refetchInterval: 30_000 });
  const data = rawData as unknown as AdminConsoleData;
  const search = Route.useSearch();
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const [notice, setNotice] = useState<{ text: string; kind: "error" | "success" } | null>(null);
  const [busy, setBusy] = useState(false);
  const [action, setAction] = useState<AdminAction | null>(null);
  const [actionReason, setActionReason] = useState("");
  const [actionDays, setActionDays] = useState(30);
  const [actionNote, setActionNote] = useState("");
  const [actionDate, setActionDate] = useState("");
  const [packageId, setPackageId] = useState("");
  const [taskNotes, setTaskNotes] = useState<Record<string, string>>({});
  const [lastDone, setLastDone] = useState<AdminRecentlyDone | null>(null);
  const [barFilter, setBarFilter] = useState<AdminBarFilter>("all");
  const [barSearch, setBarSearch] = useState("");

  const updateSubscriptionFn = useServerFn(adminSetSubscription);
  const reviewPaymentFn = useServerFn(reviewManualPayment);
  const addNoteFn = useServerFn(addAdminNote);
  const followUpFn = useServerFn(setAdminFollowUp);
  const dismissTaskFn = useServerFn(dismissAdminTask);
  const resetPasswordFn = useServerFn(resetAdminPassword);

  const barId = search.bar;
  const activeTab: AdminTab = barId ? "bars" : (search.tab ?? "today");
  const detailQuery = useQuery({
    queryKey: ["kaunta", "admin", "bar", barId],
    queryFn: () => (barId ? getAdminBar({ data: { barId } }) : Promise.resolve(null)),
    enabled: Boolean(barId),
  });
  const detail = detailQuery.data as AdminBarDetail | null | undefined;

  async function refresh() {
    await queryClient.invalidateQueries({ queryKey: ["kaunta", "admin"] });
    if (barId) await queryClient.invalidateQueries({ queryKey: ["kaunta", "admin", "bar", barId] });
  }

  function goToTab(tab: AdminTab) {
    setLastDone(null);
    void navigate({ to: "/admin", search: { tab } });
  }

  function openBar(id: string) {
    void navigate({ to: "/admin", search: { tab: "bars", bar: id } });
  }

  function closeBar() {
    void navigate({ to: "/admin", search: { tab: "bars" } });
  }

  function openAction(next: AdminAction) {
    setAction(next);
    setActionReason("");
    setActionNote("");
    setActionDays(30);
    setPackageId(next.kind === "payment" ? (next.payment.package_id ?? "") : "");
    setActionDate(nairobiDateInput(new Date(Date.now() + ADMIN_DAY_MS)));
    setNotice(null);
  }

  async function runAction() {
    if (!action) return;
    setBusy(true);
    setNotice(null);
    try {
      if (action.kind === "payment") {
        if (action.action === "reject" && !actionReason.trim())
          throw new Error("Enter a rejection reason.");
        if (action.action === "approve" && !action.payment.package_id && !packageId) {
          throw new Error("Choose a package for this legacy payment.");
        }
        await reviewPaymentFn({
          data: {
            paymentId: action.payment.id,
            action: action.action,
            reason: action.action === "reject" ? actionReason : "",
            packageId:
              action.action === "approve" ? (action.payment.package_id ?? packageId) : undefined,
          },
        });
      } else if (action.kind === "subscription") {
        if (!actionReason.trim()) throw new Error("Enter a reason for this subscription action.");
        await updateSubscriptionFn({
          data: {
            barId: action.bar.id,
            action: action.action,
            days: action.action === "suspend" ? undefined : actionDays,
            reason: actionReason,
          },
        });
      } else if (action.kind === "reset") {
        await resetPasswordFn({ data: { barId: action.bar.id, reason: "" } });
      } else if (action.kind === "note") {
        if (!actionNote.trim()) throw new Error("Enter a private note.");
        await addNoteFn({ data: { barId: action.bar.id, body: actionNote } });
      } else {
        const dueAt = Date.parse(`${actionDate}T09:00:00+03:00`);
        if (!Number.isFinite(dueAt)) throw new Error("Choose a valid follow-up date.");
        await followUpFn({ data: { barId: action.bar.id, dueAt, note: actionNote } });
      }
      await refresh();
      setAction(null);
      setNotice({ text: actionSucceeded(action), kind: "success" });
    } catch (cause) {
      setNotice({
        text: cause instanceof Error ? cause.message : "The action could not be completed.",
        kind: "error",
      });
    } finally {
      setBusy(false);
    }
  }

  async function doneTask(task: AdminTask) {
    setBusy(true);
    setNotice(null);
    const note = taskNotes[task.task_key] ?? "";
    try {
      await dismissTaskFn({
        data: {
          action: "done",
          taskKey: task.task_key,
          barId: task.bar_id,
          conditionKey: task.condition_key,
          taskLabel: task.task_label,
          reason: task.reason,
          note,
        },
      });
      setTaskNotes((current) => ({ ...current, [task.task_key]: "" }));
      setLastDone({
        id: Date.now(),
        task_key: task.task_key,
        condition_key: task.condition_key,
        bar_id: task.bar_id,
        task_label: task.task_label,
        reason: task.reason,
        note,
        dismissed_at: Date.now(),
        bar_name: task.bar_name,
        owner_name: task.owner_name,
        owner_phone: task.owner_phone,
        normalized_phone: task.normalized_phone,
      });
      await refresh();
      setNotice({
        text: "Task done. You can undo it from the banner or Done in last 24 hours.",
        kind: "success",
      });
    } catch (cause) {
      setNotice({
        text: cause instanceof Error ? cause.message : "Could not mark this task done.",
        kind: "error",
      });
    } finally {
      setBusy(false);
    }
  }

  async function undoTask(item: AdminRecentlyDone) {
    setBusy(true);
    setNotice(null);
    try {
      await dismissTaskFn({
        data: {
          action: "undo",
          taskKey: item.task_key,
          barId: item.bar_id,
          conditionKey: item.condition_key,
          taskLabel: item.task_label,
          reason: item.reason,
          note: item.note,
        },
      });
      setLastDone(null);
      await refresh();
      setNotice({ text: "Task restored to Today.", kind: "success" });
    } catch (cause) {
      setNotice({
        text: cause instanceof Error ? cause.message : "Could not undo this task.",
        kind: "error",
      });
    } finally {
      setBusy(false);
    }
  }

  async function logout() {
    await supabase.auth.signOut();
    await queryClient.clear();
  }

  const detailBar = detail?.bar ?? data.bars.find((bar) => bar.id === barId) ?? null;

  return (
    <div className="app-frame admin-frame">
      <header className="app-topbar admin-topbar">
        <div className="brand-lockup">
          <span className="brand-stamp">
            <ShieldCheck size={20} />
          </span>
          <span>
            <span className="brand-name">MyKaunta Systems</span>
            <span className="brand-caption">Operator console</span>
          </span>
        </div>
        <div className="button-row admin-topbar-actions">
          <AdminMessagesControl
            bars={data.bars}
            onSent={(count) => {
              setNotice({
                text: `In-app message posted to ${count} bar${count === 1 ? "" : "s"}.`,
                kind: "success",
              });
              void refresh();
            }}
          />
          <Button
            variant="ghost"
            size="icon"
            aria-label="Refresh console"
            onClick={() => void refresh()}
          >
            <RefreshCw size={16} />
          </Button>
          <Button variant="ghost" size="icon" aria-label="Sign out" onClick={() => void logout()}>
            <LogOut size={16} />
          </Button>
        </div>
      </header>

      <main className="page-shell admin-workspace">
        <div className="page-heading admin-page-heading">
          <div>
            <p className="eyebrow">Systems administration</p>
            <h1>
              {detailBar
                ? detailBar.name
                : activeTab === "today"
                  ? "Today"
                  : activeTab === "bars"
                    ? "Bars"
                    : "Business"}
            </h1>
            <p>All dates and periods use {ADMIN_TIME_ZONE}.</p>
          </div>
          <Button asChild variant="outline" size="sm">
            <Link to="/app">
              <ArrowLeft size={14} /> Bar ledger
            </Link>
          </Button>
        </div>

        <nav className="admin-tabs" aria-label="Admin console sections">
          {(["today", "bars", "business"] as AdminTab[]).map((tab) => (
            <button
              key={tab}
              type="button"
              aria-pressed={activeTab === tab}
              onClick={() => goToTab(tab)}
            >
              {tab === "today" ? "Today" : tab === "bars" ? "Bars" : "Business"}
            </button>
          ))}
        </nav>

        {notice && (
          <p
            className={`inline-message${notice.kind === "success" ? " success" : ""} admin-notice`}
            role={notice.kind === "error" ? "alert" : "status"}
          >
            {notice.text}
          </p>
        )}
        {lastDone && (
          <div className="admin-undo-banner" role="status">
            <span>
              <strong>{lastDone.task_label || "Task"} done.</strong> {lastDone.bar_name}
            </span>
            <Button
              size="sm"
              variant="outline"
              disabled={busy}
              onClick={() => void undoTask(lastDone)}
            >
              <Undo2 size={14} /> Undo
            </Button>
          </div>
        )}

        {barId ? (
          detailQuery.isLoading ? (
            <p className="empty-note">Loading bar detail…</p>
          ) : detailQuery.isError ? (
            <p className="inline-message" role="alert">
              {detailQuery.error instanceof Error
                ? detailQuery.error.message
                : "Could not load bar detail."}
            </p>
          ) : detailBar ? (
            <AdminBarDetailPanel
              detail={detail}
              bar={detailBar}
              busy={busy}
              onBack={closeBar}
              onAction={openAction}
            />
          ) : (
            <p className="empty-note">Bar not found.</p>
          )
        ) : activeTab === "today" ? (
          <AdminTodayPanel
            data={data}
            busy={busy}
            taskNotes={taskNotes}
            onNoteChange={(key, value) => setTaskNotes((current) => ({ ...current, [key]: value }))}
            onDone={(task) => void doneTask(task)}
            onUndo={(item) => void undoTask(item)}
            onReview={(payment) => openAction({ kind: "payment", payment, action: "approve" })}
          />
        ) : activeTab === "bars" ? (
          <AdminBarsPanel
            bars={data.bars}
            filter={barFilter}
            search={barSearch}
            onFilterChange={setBarFilter}
            onSearchChange={setBarSearch}
            onOpen={openBar}
          />
        ) : (
          <section className="section-block section-first admin-business-placeholder">
            <p className="eyebrow">Next review stage</p>
            <h2>Business metrics</h2>
            <p className="lead-copy">
              Business totals and the month-by-month chart are intentionally held for the next
              review. Today and Bars are ready for review now.
            </p>
          </section>
        )}
      </main>

      <AdminActionDialog
        action={action}
        packages={data.packages}
        busy={busy}
        reason={actionReason}
        setReason={setActionReason}
        days={actionDays}
        setDays={setActionDays}
        note={actionNote}
        setNote={setActionNote}
        date={actionDate}
        setDate={setActionDate}
        packageId={packageId}
        setPackageId={setPackageId}
        onClose={() => setAction(null)}
        onConfirm={() => void runAction()}
      />
    </div>
  );
}

function AdminTodayPanel({
  data,
  busy,
  taskNotes,
  onNoteChange,
  onDone,
  onUndo,
  onReview,
}: {
  data: AdminConsoleData;
  busy: boolean;
  taskNotes: Record<string, string>;
  onNoteChange: (key: string, value: string) => void;
  onDone: (task: AdminTask) => void;
  onUndo: (item: AdminRecentlyDone) => void;
  onReview: (payment: AdminPayment) => void;
}) {
  return (
    <>
      <section className="section-block section-first">
        <div className="section-head">
          <div>
            <h2>Urgent to-dos</h2>
            <p>{data.tasks.length} open · most urgent first</p>
          </div>
          <CircleDollarSign size={18} />
        </div>
        {data.tasks.length === 0 ? (
          <p className="empty-note">Nothing needs attention right now.</p>
        ) : (
          <div className="admin-task-list">
            {data.tasks.map((task) => {
              const call = adminCallUrl(task.owner_phone);
              const whatsapp = adminWhatsappUrl(task.owner_phone, adminTaskContactMessage(task));
              const payment = data.payments.find((item) => item.id === task.payment_id);
              return (
                <article className="admin-task-card" key={task.task_key}>
                  <div className="admin-task-heading">
                    <div>
                      <span className="admin-task-kind">{task.task_label}</span>
                      <h3>{task.bar_name}</h3>
                    </div>
                    {task.amount !== null && <strong>{formatKes(task.amount)}</strong>}
                  </div>
                  <p>{task.reason}</p>
                  <p className="admin-task-owner">
                    {task.owner_name} · {adminPhoneLabel(task.owner_phone)}
                    {task.due_at ? ` · ${formatAdminDate(task.due_at)}` : ""}
                  </p>
                  <div className="admin-task-actions">
                    {call ? (
                      <Button asChild size="sm" variant="outline">
                        <a href={call}>
                          <Phone size={14} /> Call
                        </a>
                      </Button>
                    ) : (
                      <span className="field-help">Call unavailable — add a valid owner phone</span>
                    )}
                    {whatsapp ? (
                      <Button asChild size="sm" variant="outline">
                        <a href={whatsapp} target="_blank" rel="noreferrer">
                          <MessageSquare size={14} /> WhatsApp
                        </a>
                      </Button>
                    ) : (
                      <span className="field-help">
                        WhatsApp unavailable — add a valid owner phone
                      </span>
                    )}
                    {payment?.status === "pending" && payment.verified_by !== "stk" && (
                      <Button
                        size="sm"
                        variant="outline"
                        disabled={busy}
                        onClick={() => onReview(payment)}
                      >
                        Review payment
                      </Button>
                    )}
                    <Button size="sm" disabled={busy} onClick={() => onDone(task)}>
                      <Check size={14} /> Done
                    </Button>
                  </div>
                  <Input
                    className="admin-task-note"
                    value={taskNotes[task.task_key] ?? ""}
                    onChange={(event) => onNoteChange(task.task_key, event.target.value)}
                    maxLength={500}
                    placeholder="Optional note for Done"
                    aria-label={`Optional note for ${task.task_label} at ${task.bar_name}`}
                  />
                </article>
              );
            })}
          </div>
        )}
      </section>
      {data.recently_done.length > 0 && (
        <section className="section-block">
          <div className="section-head">
            <div>
              <h2>Done in last 24 hours</h2>
              <p>Undo restores the task</p>
            </div>
            <Undo2 size={18} />
          </div>
          <div className="admin-recent-list">
            {data.recently_done.map((item) => (
              <div className="admin-recent-row" key={item.id}>
                <div>
                  <strong>{item.task_label || item.task_key}</strong>
                  <span>
                    {item.bar_name} · {formatAdminDate(item.dismissed_at)}
                  </span>
                  {item.note && <p>{item.note}</p>}
                </div>
                <Button size="sm" variant="outline" disabled={busy} onClick={() => onUndo(item)}>
                  <Undo2 size={14} /> Undo
                </Button>
              </div>
            ))}
          </div>
        </section>
      )}
    </>
  );
}

function AdminBarsPanel({
  bars,
  filter,
  search,
  onFilterChange,
  onSearchChange,
  onOpen,
}: {
  bars: AdminBar[];
  filter: AdminBarFilter;
  search: string;
  onFilterChange: (filter: AdminBarFilter) => void;
  onSearchChange: (search: string) => void;
  onOpen: (id: string) => void;
}) {
  const filtered = useMemo(() => filterAdminBars(bars, filter, search), [bars, filter, search]);
  const filters: Array<{ id: AdminBarFilter; label: string }> = [
    { id: "all", label: "All" },
    { id: "trial", label: "Trial" },
    { id: "paying", label: "Paying" },
    { id: "late", label: "Late" },
    { id: "quiet", label: "Quiet" },
  ];
  return (
    <section className="section-block section-first">
      <div className="section-head">
        <div>
          <h2>Bar directory</h2>
          <p>
            {filtered.length} of {bars.length} bars
          </p>
        </div>
      </div>
      <Input
        value={search}
        onChange={(event) => onSearchChange(event.target.value)}
        placeholder="Search bar, owner, or phone"
        aria-label="Search bars"
      />
      <div className="admin-filters" aria-label="Bar filters">
        {filters.map((item) => (
          <button
            key={item.id}
            type="button"
            aria-pressed={filter === item.id}
            onClick={() => onFilterChange(item.id)}
          >
            {item.label}
          </button>
        ))}
      </div>
      {filtered.length === 0 ? (
        <p className="empty-note">No bars match this search or filter.</p>
      ) : (
        <>
          <div className="admin-table-wrap">
            <table className="admin-bar-table">
              <thead>
                <tr>
                  <th>Bar</th>
                  <th>Owner / phone</th>
                  <th>Status</th>
                  <th>Days left</th>
                  <th>Last sale</th>
                  <th>Active 7d</th>
                  <th>Total paid</th>
                  <th />
                </tr>
              </thead>
              <tbody>
                {filtered.map((bar) => (
                  <BarTableRow key={bar.id} bar={bar} onOpen={onOpen} />
                ))}
              </tbody>
            </table>
          </div>
          <div className="admin-bar-cards">
            {filtered.map((bar) => (
              <BarCard key={bar.id} bar={bar} onOpen={onOpen} />
            ))}
          </div>
        </>
      )}
    </section>
  );
}

function BarTableRow({ bar, onOpen }: { bar: AdminBar; onOpen: (id: string) => void }) {
  return (
    <tr>
      <td>
        <strong>{bar.name}</strong>
        <span className="admin-table-sub">
          {bar.slug} · {bar.join_code}
        </span>
      </td>
      <td>
        {bar.owner_name}
        <span className="admin-table-sub">{adminPhoneLabel(bar.owner_phone)}</span>
      </td>
      <td>
        <StatusBadge bar={bar} />
      </td>
      <td>{adminDaysLeftLabel(bar)}</td>
      <td>{bar.last_sale_at ? formatAdminDate(bar.last_sale_at, false) : "Never · Not set up"}</td>
      <td>{bar.days_active_7}/7</td>
      <td>{formatKes(bar.total_paid)}</td>
      <td>
        <Button size="sm" variant="outline" onClick={() => onOpen(bar.id)}>
          Open
        </Button>
      </td>
    </tr>
  );
}

function BarCard({ bar, onOpen }: { bar: AdminBar; onOpen: (id: string) => void }) {
  return (
    <article className="admin-bar-card">
      <div className="admin-task-heading">
        <div>
          <h3>{bar.name}</h3>
          <span className="admin-table-sub">
            {bar.owner_name} · {adminPhoneLabel(bar.owner_phone)}
          </span>
        </div>
        <StatusBadge bar={bar} />
      </div>
      <dl className="admin-bar-facts">
        <div>
          <dt>Days left</dt>
          <dd>{adminDaysLeftLabel(bar)}</dd>
        </div>
        <div>
          <dt>Last sale</dt>
          <dd>
            {bar.last_sale_at ? formatAdminDate(bar.last_sale_at, false) : "Never · Not set up"}
          </dd>
        </div>
        <div>
          <dt>Active in last 7 days</dt>
          <dd>{bar.days_active_7}/7</dd>
        </div>
        <div>
          <dt>Total paid</dt>
          <dd>{formatKes(bar.total_paid)}</dd>
        </div>
      </dl>
      <Button variant="outline" size="sm" onClick={() => onOpen(bar.id)}>
        Open bar detail
      </Button>
    </article>
  );
}

function StatusBadge({ bar }: { bar: AdminBar }) {
  const tone =
    bar.status === "active"
      ? "online"
      : ["suspended", "shifts_blocked", "owner_locked"].includes(bar.status)
        ? "danger"
        : "warn";
  return (
    <span className={`status-chip ${tone}`}>
      {adminStatusLabel(bar.status)}
      {bar.not_set_up ? " · Not set up" : ""}
    </span>
  );
}

function AdminBarDetailPanel({
  detail,
  bar,
  busy,
  onBack,
  onAction,
}: {
  detail: AdminBarDetail | null | undefined;
  bar: AdminBar;
  busy: boolean;
  onBack: () => void;
  onAction: (action: AdminAction) => void;
}) {
  const payments = detail?.payments ?? [];
  const notes = detail?.notes ?? [];
  const followUps = detail?.follow_ups ?? [];
  const audit = detail?.audit ?? [];
  return (
    <div className="admin-detail">
      <Button variant="ghost" size="sm" onClick={onBack}>
        <ArrowLeft size={14} /> Back to Bars
      </Button>
      <section className="section-block section-first admin-detail-header">
        <div>
          <p className="eyebrow">Bar detail</p>
          <h2>{bar.name}</h2>
          <p>
            {bar.owner_name} · {adminPhoneLabel(bar.owner_phone)}
          </p>
        </div>
        <StatusBadge bar={bar} />
      </section>
      <section className="section-block">
        <div className="section-head">
          <div>
            <h2>Setup progress</h2>
            <p>Counts and dates only</p>
          </div>
        </div>
        <div className="admin-setup-grid">
          <SetupItem
            label="Products"
            value={`${bar.product_count} added`}
            done={bar.product_count > 0}
          />
          <SetupItem label="Staff" value={`${bar.staff_count} added`} done={bar.staff_count > 0} />
          <SetupItem
            label="First shift"
            value={formatAdminDate(bar.first_shift_at, false)}
            done={Boolean(bar.first_shift_at)}
          />
          <SetupItem
            label="First sale"
            value={bar.first_sale_at ? formatAdminDate(bar.first_sale_at, false) : "Not set up"}
            done={Boolean(bar.first_sale_at)}
          />
        </div>
      </section>
      <section className="section-block">
        <div className="section-head">
          <div>
            <h2>Usage and access</h2>
            <p>
              {adminDaysLeftLabel(bar)} · {ADMIN_TIME_ZONE}
            </p>
          </div>
        </div>
        <div className="admin-usage-grid">
          <div>
            <span>Active days in last 7</span>
            <strong>{bar.days_active_7}/7</strong>
          </div>
          <div>
            <span>Last sale</span>
            <strong>{bar.last_sale_at ? formatAdminDate(bar.last_sale_at) : "Never"}</strong>
          </div>
          <div>
            <span>Total subscription paid</span>
            <strong>{formatKes(bar.total_paid)}</strong>
          </div>
          <div>
            <span>Next follow-up</span>
            <strong>
              {bar.next_follow_up_at ? formatAdminDate(bar.next_follow_up_at) : "None scheduled"}
            </strong>
          </div>
        </div>
      </section>
      <section className="section-block">
        <div className="section-head">
          <div>
            <h2>Actions</h2>
            <p>Confirmations and reasons are handled in-app</p>
          </div>
        </div>
        <div className="button-row">
          <Button
            variant="outline"
            disabled={busy}
            onClick={() => onAction({ kind: "subscription", bar, action: "add_days" })}
          >
            Add days
          </Button>
          <Button
            variant="destructive"
            disabled={busy}
            onClick={() => onAction({ kind: "subscription", bar, action: "suspend" })}
          >
            Suspend
          </Button>
          <Button
            variant="outline"
            disabled={busy}
            onClick={() => onAction({ kind: "subscription", bar, action: "reactivate" })}
          >
            Reactivate
          </Button>
          <Button
            variant="outline"
            disabled={busy}
            onClick={() => onAction({ kind: "reset", bar })}
          >
            Reset password
          </Button>
        </div>
      </section>
      <section className="section-block">
        <div className="section-head">
          <div>
            <h2>Payments</h2>
            <p>Subscription payments only</p>
          </div>
        </div>
        {payments.length === 0 ? (
          <p className="empty-note">No payments recorded.</p>
        ) : (
          <div className="admin-payment-list">
            {payments.map((payment) => (
              <PaymentRow
                key={payment.id}
                payment={payment}
                bar={bar}
                busy={busy}
                onAction={onAction}
              />
            ))}
          </div>
        )}
      </section>
      <section className="section-block">
        <div className="section-head">
          <div>
            <h2>Private notes</h2>
            <p>Admin only</p>
          </div>
          <Button
            size="sm"
            variant="outline"
            disabled={busy}
            onClick={() => onAction({ kind: "note", bar })}
          >
            Add note
          </Button>
        </div>
        {notes.length === 0 ? (
          <p className="empty-note">No private notes yet.</p>
        ) : (
          <div className="admin-note-list">
            {notes.map((note) => (
              <article key={note.id}>
                <p>{note.body}</p>
                <span>
                  {note.author_name || note.author_id} · {formatAdminDate(note.created_at)}
                </span>
              </article>
            ))}
          </div>
        )}
      </section>
      <section className="section-block">
        <div className="section-head">
          <div>
            <h2>Follow-ups</h2>
            <p>Next open date is shown above</p>
          </div>
          <Button
            size="sm"
            variant="outline"
            disabled={busy}
            onClick={() => onAction({ kind: "followup", bar })}
          >
            <CalendarClock size={14} /> Schedule
          </Button>
        </div>
        {followUps.length === 0 ? (
          <p className="empty-note">No follow-ups scheduled.</p>
        ) : (
          <div className="admin-note-list">
            {followUps.map((followUp) => (
              <article key={followUp.id}>
                <p>{followUp.note || "Follow-up"}</p>
                <span>Due {formatAdminDate(followUp.due_at)}</span>
              </article>
            ))}
          </div>
        )}
      </section>
      {audit.length > 0 && (
        <details className="admin-audit">
          <summary>Admin activity ({audit.length})</summary>
          <div>
            {audit.map((entry) => (
              <p key={entry.id}>
                <strong>{entry.action}</strong> · {formatAdminDate(entry.created_at)}
                {entry.reason ? ` · ${entry.reason}` : ""}
              </p>
            ))}
          </div>
        </details>
      )}
    </div>
  );
}

function SetupItem({ label, value, done }: { label: string; value: string; done: boolean }) {
  return (
    <div className={`admin-setup-item${done ? " done" : ""}`}>
      <span>
        {done ? <Check size={14} /> : null}
        {label}
      </span>
      <strong>{value}</strong>
    </div>
  );
}

function PaymentRow({
  payment,
  bar,
  busy,
  onAction,
}: {
  payment: AdminPayment;
  bar: AdminBar;
  busy: boolean;
  onAction: (action: AdminAction) => void;
}) {
  const withBar = { ...payment, bar_name: bar.name };
  return (
    <article className="admin-payment-row">
      <div>
        <strong>
          {formatKes(payment.amount)} · {payment.status}
        </strong>
        <span>
          {formatAdminDate(payment.created_at)} ·{" "}
          {payment.mpesa_ref || payment.checkout_id || "No reference"}
        </span>
        {payment.rejection_reason && <p>{payment.rejection_reason}</p>}
      </div>
      {payment.status === "pending" && payment.verified_by !== "stk" && (
        <div className="button-row">
          <Button
            size="sm"
            variant="outline"
            disabled={busy}
            onClick={() => onAction({ kind: "payment", payment: withBar, action: "approve" })}
          >
            Approve
          </Button>
          <Button
            size="sm"
            variant="destructive"
            disabled={busy}
            onClick={() => onAction({ kind: "payment", payment: withBar, action: "reject" })}
          >
            Reject
          </Button>
        </div>
      )}
      {payment.status === "pending" && payment.verified_by === "stk" && (
        <span className="field-help">Daraja verification required</span>
      )}
    </article>
  );
}

function AdminActionDialog({
  action,
  packages,
  busy,
  reason,
  setReason,
  days,
  setDays,
  note,
  setNote,
  date,
  setDate,
  packageId,
  setPackageId,
  onClose,
  onConfirm,
}: {
  action: AdminAction | null;
  packages: AdminConsoleData["packages"];
  busy: boolean;
  reason: string;
  setReason: (value: string) => void;
  days: number;
  setDays: (value: number) => void;
  note: string;
  setNote: (value: string) => void;
  date: string;
  setDate: (value: string) => void;
  packageId: string;
  setPackageId: (value: string) => void;
  onClose: () => void;
  onConfirm: () => void;
}) {
  if (!action) return null;
  const title =
    action.kind === "payment"
      ? `${action.action === "approve" ? "Approve" : "Reject"} payment?`
      : action.kind === "subscription"
        ? `${action.action === "add_days" ? "Add days" : action.action === "suspend" ? "Suspend" : "Reactivate"} ${action.bar.name}?`
        : action.kind === "reset"
          ? `Send password reset for ${action.bar.name}?`
          : action.kind === "note"
            ? "Add private note"
            : "Schedule follow-up";
  const needsReason =
    action.kind === "subscription" || (action.kind === "payment" && action.action === "reject");
  const needsPackage =
    action.kind === "payment" && action.action === "approve" && !action.payment.package_id;
  const invalid =
    busy ||
    (needsReason && !reason.trim()) ||
    (action.kind === "note" && !note.trim()) ||
    (needsPackage && !packageId) ||
    (action.kind === "subscription" &&
      action.action !== "suspend" &&
      (!Number.isInteger(days) || days < 1 || days > 3650));
  return (
    <Dialog open onOpenChange={(open) => !open && onClose()}>
      <DialogContent className="admin-dialog sm:max-w-md">
        <DialogHeader>
          <DialogTitle>{title}</DialogTitle>
          <DialogDescription>
            {action.kind === "payment"
              ? `${action.payment.bar_name ?? "Bar"} · ${formatKes(action.payment.amount)}`
              : action.kind === "subscription" ||
                  action.kind === "reset" ||
                  action.kind === "note" ||
                  action.kind === "followup"
                ? `${action.bar.name} · ${adminPhoneLabel(action.bar.owner_phone)}`
                : ""}
          </DialogDescription>
        </DialogHeader>
        <div className="form-fields">
          {needsPackage && (
            <div className="form-field">
              <label htmlFor="review-package">Package for legacy payment</label>
              <Select value={packageId} onValueChange={setPackageId}>
                <SelectTrigger id="review-package">
                  <SelectValue placeholder="Choose a package" />
                </SelectTrigger>
                <SelectContent>
                  {packages.map((item) => (
                    <SelectItem key={item.id} value={item.id}>
                      {item.label} · {formatKes(item.amount_ksh)}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>
          )}
          {action.kind === "subscription" && action.action !== "suspend" && (
            <div className="form-field">
              <label htmlFor="action-days">Days to add</label>
              <Input
                id="action-days"
                type="number"
                min={1}
                max={3650}
                value={days}
                onChange={(event) => setDays(Number(event.target.value))}
                required
              />
            </div>
          )}
          {needsReason && (
            <div className="form-field">
              <label htmlFor="action-reason">Reason (required)</label>
              <Textarea
                id="action-reason"
                value={reason}
                onChange={(event) => setReason(event.target.value)}
                maxLength={action.kind === "payment" ? 300 : 500}
                rows={3}
                placeholder="Why is this action needed?"
                required
              />
            </div>
          )}
          {action.kind === "note" && (
            <div className="form-field">
              <label htmlFor="private-note">Private note</label>
              <Textarea
                id="private-note"
                value={note}
                onChange={(event) => setNote(event.target.value)}
                maxLength={1000}
                rows={4}
                required
              />
            </div>
          )}
          {action.kind === "followup" && (
            <>
              <div className="form-field">
                <label htmlFor="follow-up-date">Follow-up date (09:00 {ADMIN_TIME_ZONE})</label>
                <Input
                  id="follow-up-date"
                  type="date"
                  value={date}
                  onChange={(event) => setDate(event.target.value)}
                  required
                />
              </div>
              <div className="form-field">
                <label htmlFor="follow-up-note">Note (optional)</label>
                <Textarea
                  id="follow-up-note"
                  value={note}
                  onChange={(event) => setNote(event.target.value)}
                  maxLength={500}
                  rows={3}
                />
              </div>
            </>
          )}
          {action.kind === "reset" && (
            <p className="field-help">
              A secure reset email will be requested for the bar owner. No password is shown or
              changed here.
            </p>
          )}
        </div>
        <DialogFooter>
          <Button type="button" variant="outline" onClick={onClose} disabled={busy}>
            Cancel
          </Button>
          <Button type="button" onClick={onConfirm} disabled={invalid}>
            {busy
              ? "Working…"
              : action.kind === "note"
                ? "Save note"
                : action.kind === "followup"
                  ? "Schedule"
                  : "Confirm"}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

function actionSucceeded(action: AdminAction): string {
  if (action.kind === "payment")
    return action.action === "approve" ? "Payment approved." : "Payment rejected.";
  if (action.kind === "subscription") return `Subscription updated: ${action.action}.`;
  if (action.kind === "reset") return "Password reset email requested.";
  if (action.kind === "note") return "Private note saved.";
  return "Follow-up scheduled.";
}

function nairobiDateInput(date: Date): string {
  const parts = new Intl.DateTimeFormat("en-KE", {
    timeZone: ADMIN_TIME_ZONE,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).formatToParts(date);
  const part = (type: Intl.DateTimeFormatPartTypes) =>
    parts.find((item) => item.type === type)?.value ?? "";
  return `${part("year")}-${part("month")}-${part("day")}`;
}

function AdminError({ message }: { message: string }) {
  return (
    <main className="page-shell py-14">
      <p className="eyebrow">MyKaunta Systems</p>
      <h1 className="display-title">This console is restricted.</h1>
      <p className="lead-copy">
        {message.includes("administrator")
          ? "This account does not have systems administrator access."
          : message}
      </p>
      <Button asChild variant="outline" className="mt-5">
        <Link to="/app">
          <ArrowLeft size={15} /> Back to the bar ledger
        </Link>
      </Button>
    </main>
  );
}
