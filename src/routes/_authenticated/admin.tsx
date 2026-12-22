import { useMemo, useState, type FormEvent, type ReactNode } from "react";
import { createFileRoute, Link } from "@tanstack/react-router";
import { queryOptions, useQueryClient, useSuspenseQuery } from "@tanstack/react-query";
import { useServerFn } from "@tanstack/react-start";
import {
  ArrowLeft,
  Bell,
  Building2,
  CircleDollarSign,
  LogOut,
  RefreshCw,
  ShieldCheck,
  Users,
} from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { supabase } from "@/integrations/supabase/client";
import {
  adminSetSubscription,
  deleteAnnouncement,
  getAdminDashboard,
  saveAnnouncement,
} from "@/lib/kaunta.functions";
import { formatKes, getSubscriptionStatus } from "@/lib/kaunta.rules";

const adminQuery = queryOptions({
  queryKey: ["kaunta", "admin"],
  queryFn: () => getAdminDashboard(),
  staleTime: 20_000,
});

export const Route = createFileRoute("/_authenticated/admin")({
  head: () => ({
    meta: [
      { title: "Kaunta Systems — Bar operator console" },
      {
        name: "description",
        content: "Manage Kaunta bar subscriptions, payments, and system announcements.",
      },
      { property: "og:title", content: "Kaunta Systems — Bar operator console" },
      {
        property: "og:description",
        content: "Manage Kaunta bar subscriptions, payments, and system announcements.",
      },
      { property: "og:type", content: "website" },
      { name: "twitter:card", content: "summary_large_image" },
    ],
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
  const { data } = useSuspenseQuery({ ...adminQuery, refetchInterval: 30_000 });
  const queryClient = useQueryClient();
  const updateSubscription = useServerFn(adminSetSubscription);
  const saveAnnouncementFn = useServerFn(saveAnnouncement);
  const deleteAnnouncementFn = useServerFn(deleteAnnouncement);
  const [search, setSearch] = useState("");
  const [announcement, setAnnouncement] = useState("");
  const [resetEmail, setResetEmail] = useState("");
  const [message, setMessage] = useState("");
  const [busy, setBusy] = useState(false);

  const bars = useMemo(
    () =>
      data.bars.filter((bar) =>
        `${bar.name} ${bar.slug} ${bar.join_code}`.toLowerCase().includes(search.toLowerCase()),
      ),
    [data.bars, search],
  );
  const counts = useMemo(() => {
    const result = { active: 0, trial: 0, grace: 0, suspended: 0 };
    data.subscriptions.forEach((subscription) => {
      result[
        getSubscriptionStatus(
          subscription.trial_ends_at,
          subscription.current_period_end,
          Date.now(),
        )
      ] += 1;
    });
    return result;
  }, [data.subscriptions]);
  const totalPaid = data.payments
    .filter((payment) => payment.status === "paid")
    .reduce((sum, payment) => sum + payment.amount, 0);
  const todayStart = new Date();
  todayStart.setHours(0, 0, 0, 0);
  const todaySales = data.sales.filter(
    (sale) => sale.t >= todayStart.getTime() && !sale.drink.startsWith("_") && sale.pay !== "owner",
  );
  const salesValue = todaySales.reduce((sum, sale) => sum + Math.max(0, sale.price), 0);

  async function refresh() {
    await queryClient.invalidateQueries({ queryKey: ["kaunta", "admin"] });
  }

  async function changeStatus(
    barId: string,
    action: "trial" | "activate" | "suspend" | "renew",
    days = 30,
  ) {
    setBusy(true);
    setMessage("");
    try {
      await updateSubscription({ data: { barId, action, days } });
      setMessage(`Subscription updated: ${action}.`);
      await refresh();
    } catch (error) {
      setMessage(error instanceof Error ? error.message : "Could not update subscription.");
    } finally {
      setBusy(false);
    }
  }

  async function setPrice(barId: string, value: string) {
    const priceKsh = Number(value);
    if (!Number.isInteger(priceKsh) || priceKsh <= 0) {
      setMessage("Enter a monthly price greater than zero.");
      return;
    }
    setBusy(true);
    try {
      await updateSubscription({ data: { barId, action: "price", priceKsh } });
      setMessage("Monthly price updated.");
      await refresh();
    } catch (error) {
      setMessage(error instanceof Error ? error.message : "Could not change the price.");
    } finally {
      setBusy(false);
    }
  }

  async function postAnnouncement(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setBusy(true);
    try {
      await saveAnnouncementFn({ data: { body: announcement } });
      setAnnouncement("");
      setMessage("Announcement posted to all bars.");
      await refresh();
    } catch (error) {
      setMessage(error instanceof Error ? error.message : "Could not post announcement.");
    } finally {
      setBusy(false);
    }
  }

  async function resetPassword(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setBusy(true);
    const { error } = await supabase.auth.resetPasswordForEmail(resetEmail.trim(), {
      redirectTo: `${window.location.origin}/reset-password`,
    });
    setBusy(false);
    setMessage(
      error ? error.message : "If that account exists, a password-reset link has been sent.",
    );
    setResetEmail("");
  }

  async function logout() {
    await supabase.auth.signOut();
    await queryClient.clear();
  }

  return (
    <div className="app-frame">
      <header className="app-topbar">
        <div className="brand-lockup">
          <span className="brand-stamp">
            <ShieldCheck size={20} />
          </span>
          <span>
            <span className="brand-name">Kaunta Systems</span>
            <span className="brand-caption">Operator console</span>
          </span>
        </div>
        <div className="button-row">
          <span className="status-chip online">Online</span>
          <Button variant="ghost" size="icon" aria-label="Sign out" onClick={logout}>
            <LogOut size={16} />
          </Button>
        </div>
      </header>
      <main className="page-shell app-workspace app-workspace-single">
        <div className="page-heading">
          <div>
            <p className="eyebrow">Systems administration</p>
            <h1>All bars, one view.</h1>
            <p>Subscription health, payments, and service messages.</p>
          </div>
          <div className="button-row">
            <Button asChild variant="outline" size="sm">
              <Link to="/app">
                <ArrowLeft size={14} />
                Bar ledger
              </Link>
            </Button>
            <Button variant="outline" size="sm" onClick={() => void refresh()}>
              <RefreshCw size={14} />
              Refresh
            </Button>
          </div>
        </div>
        {message && (
          <p className="inline-message success mb-4" role="status">
            {message}
          </p>
        )}
        <div className="metric-grid">
          <Metric label="Total bars" value={String(data.bars.length)} note="Registered" />
          <Metric label="Active" value={String(counts.active)} note="Paid subscriptions" />
          <Metric
            label="Trial / grace"
            value={`${counts.trial} / ${counts.grace}`}
            note="Time-limited access"
          />
          <Metric
            label="Paid revenue"
            value={formatKes(totalPaid)}
            note={`${data.payments.filter((payment) => payment.status === "paid").length} payments`}
          />
        </div>
        <div className="content-columns">
          <section className="section-block section-first">
            <div className="section-head">
              <div>
                <h2>Bar directory</h2>
                <p>
                  {formatKes(salesValue)} sales today · {todaySales.length} sales recorded
                </p>
              </div>
              <Building2 size={18} />
            </div>
            <div className="form-field mb-3">
              <label htmlFor="bar-search">Search bars</label>
              <Input
                id="bar-search"
                value={search}
                onChange={(event) => setSearch(event.target.value)}
                placeholder="Name, slug, or join code"
              />
            </div>
            {bars.length === 0 ? (
              <EmptyNote>No bars match this search.</EmptyNote>
            ) : (
              <div className="data-list">
                {bars.map((bar) => {
                  const subscription = data.subscriptions.find((item) => item.bar_id === bar.id);
                  const status = subscription
                    ? getSubscriptionStatus(
                        subscription.trial_ends_at,
                        subscription.current_period_end,
                        Date.now(),
                      )
                    : "suspended";
                  return (
                    <div className="section-block" key={bar.id}>
                      <div className="data-row">
                        <div className="data-row-main">
                          <strong>{bar.name}</strong>
                          <span>
                            {bar.slug} · code {bar.join_code} · started{" "}
                            {new Date(bar.created_at).toLocaleDateString("en-KE")}
                          </span>
                        </div>
                        <span
                          className={`status-chip${status === "active" ? " online" : status === "suspended" ? " danger" : " warn"}`}
                        >
                          {status}
                        </span>
                      </div>
                      <div className="button-row mt-2">
                        <Button
                          size="sm"
                          variant="outline"
                          disabled={busy}
                          onClick={() => void changeStatus(bar.id, "renew", 7)}
                        >
                          +7d
                        </Button>
                        <Button
                          size="sm"
                          variant="outline"
                          disabled={busy}
                          onClick={() => void changeStatus(bar.id, "renew", 30)}
                        >
                          +30d
                        </Button>
                        <Button
                          size="sm"
                          variant="outline"
                          disabled={busy}
                          onClick={() => void changeStatus(bar.id, "renew", 90)}
                        >
                          +90d
                        </Button>
                        <Button
                          size="sm"
                          variant="outline"
                          disabled={busy}
                          onClick={() => void changeStatus(bar.id, "trial")}
                        >
                          Trial
                        </Button>
                        <Button
                          size="sm"
                          variant="outline"
                          disabled={busy}
                          onClick={() => void changeStatus(bar.id, "activate")}
                        >
                          Activate
                        </Button>
                        <Button
                          size="sm"
                          variant="destructive"
                          disabled={busy}
                          onClick={() => {
                            if (window.confirm(`Suspend ${bar.name}?`))
                              void changeStatus(bar.id, "suspend");
                          }}
                        >
                          Suspend
                        </Button>
                        <PriceEditor
                          price={subscription ? Math.round(subscription.price_cents / 100) : 999}
                          onSave={(value) => void setPrice(bar.id, value)}
                        />
                      </div>
                    </div>
                  );
                })}
              </div>
            )}
          </section>
          <section>
            <div className="section-block section-first">
              <div className="section-head">
                <div>
                  <h2>Payments ledger</h2>
                  <p>Most recent 100 payment records</p>
                </div>
                <CircleDollarSign size={18} />
              </div>
              {data.payments.length === 0 ? (
                <EmptyNote>No payments have been recorded.</EmptyNote>
              ) : (
                <div className="data-list">
                  {data.payments.slice(0, 30).map((payment) => (
                    <div className="data-row" key={payment.id}>
                      <div className="data-row-main">
                        <strong>
                          {data.bars.find((bar) => bar.id === payment.bar_id)?.name ??
                            payment.bar_id}{" "}
                          · {payment.status}
                        </strong>
                        <span>
                          {payment.verified_by || "M-Pesa"} ·{" "}
                          {payment.mpesa_ref || payment.checkout_id || "No reference"}
                        </span>
                      </div>
                      <div className="data-row-side">
                        <strong>{formatKes(payment.amount)}</strong>
                        <span className="metric-note">
                          {new Date(payment.created_at).toLocaleDateString("en-KE")}
                        </span>
                      </div>
                    </div>
                  ))}
                </div>
              )}
            </div>
            <div className="section-block">
              <div className="section-head">
                <div>
                  <h2>Broadcast</h2>
                  <p>Send a note to every bar</p>
                </div>
                <Bell size={18} />
              </div>
              <form className="form-fields" onSubmit={postAnnouncement}>
                <Field label="Message">
                  <Input
                    value={announcement}
                    onChange={(event) => setAnnouncement(event.target.value)}
                    required
                    maxLength={300}
                    placeholder="Maintenance, service note, or update"
                  />
                </Field>
                <Button disabled={busy}>Post announcement</Button>
              </form>
              <div className="data-list mt-2">
                {data.announcements.map((item) => (
                  <div className="data-row" key={item.id}>
                    <div className="data-row-main">
                      <strong>{item.body}</strong>
                      <span>
                        {new Date(item.created_at).toLocaleDateString("en-KE")} ·{" "}
                        {item.active ? "Live" : "Off"}
                      </span>
                    </div>
                    <Button
                      size="icon"
                      variant="ghost"
                      aria-label="Delete announcement"
                      onClick={async () => {
                        if (!window.confirm("Delete this announcement?")) return;
                        await deleteAnnouncementFn({ data: { id: item.id } });
                        await refresh();
                      }}
                    >
                      <span aria-hidden="true">×</span>
                    </Button>
                  </div>
                ))}
              </div>
            </div>
            <div className="section-block">
              <div className="section-head">
                <div>
                  <h2>Password reset</h2>
                  <p>Send a reset link to an account</p>
                </div>
                <Users size={18} />
              </div>
              <form className="form-fields" onSubmit={resetPassword}>
                <Field label="Account email">
                  <Input
                    type="email"
                    value={resetEmail}
                    onChange={(event) => setResetEmail(event.target.value)}
                    required
                  />
                </Field>
                <Button variant="outline" disabled={busy}>
                  Send reset link
                </Button>
              </form>
            </div>
          </section>
        </div>
      </main>
    </div>
  );
}

function PriceEditor({ price, onSave }: { price: number; onSave: (value: string) => void }) {
  const [value, setValue] = useState(String(price));
  return (
    <form
      className="button-row"
      onSubmit={(event) => {
        event.preventDefault();
        onSave(value);
      }}
    >
      <Input
        aria-label="Monthly price in KES"
        className="w-24"
        type="number"
        min="1"
        value={value}
        onChange={(event) => setValue(event.target.value)}
      />
      <Button size="sm" variant="outline" type="submit">
        Set price
      </Button>
    </form>
  );
}

function Metric({ label, value, note }: { label: string; value: string; note: string }) {
  return (
    <div className="metric">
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

function EmptyNote({ children }: { children: ReactNode }) {
  return <div className="empty-note">{children}</div>;
}

function AdminError({ message }: { message: string }) {
  return (
    <main className="page-shell py-14">
      <p className="eyebrow">Kaunta Systems</p>
      <h1 className="display-title">This console is restricted.</h1>
      <p className="lead-copy">
        {message.includes("administrator")
          ? "This account does not have systems administrator access."
          : "The systems console could not be loaded."}
      </p>
      <Button asChild variant="outline" className="mt-5">
        <Link to="/app">
          <ArrowLeft size={15} />
          Back to the bar ledger
        </Link>
      </Button>
    </main>
  );
}
