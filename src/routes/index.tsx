import { useEffect, useState } from "react";
import { createFileRoute, useNavigate } from "@tanstack/react-router";
import {
  ArrowRight,
  BarChart3,
  Check,
  CloudOff,
  PackageCheck,
  ReceiptText,
  ShieldCheck,
  Users,
} from "lucide-react";
import { supabase } from "@/integrations/supabase/client";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { useServerFn } from "@tanstack/react-start";
import { PLAN_PRICES_CENTS, formatKes } from "@/lib/kaunta.rules";
import { staffLogin } from "@/lib/kaunta.functions";

export const Route = createFileRoute("/")({
  head: () => ({
    meta: [
      { title: "Kaunta — Sales, stock, and debt for your bar" },
      {
        name: "description",
        content:
          "Record every sale, track stock and customer debt, and keep the bar ledger moving when the connection drops.",
      },
      { property: "og:title", content: "Kaunta — Sales, stock, and debt for your bar" },
      {
        property: "og:description",
        content: "A dependable bar ledger for sales, stock, debt, and shifts.",
      },
      { property: "og:type", content: "website" },
      { name: "twitter:card", content: "summary_large_image" },
    ],
  }),
  component: HomePage,
});

type InstallPromptEvent = Event & {
  prompt: () => Promise<void>;
  userChoice: Promise<{ outcome: "accepted" | "dismissed" }>;
};

function HomePage() {
  const navigate = useNavigate();
  const staffLoginFn = useServerFn(staffLogin);
  const [mode, setMode] = useState<"signup" | "login" | "staff">("signup");
  const [staffPhone, setStaffPhone] = useState("");
  const [staffPasscode, setStaffPasscode] = useState("");
  const [name, setName] = useState("");
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [plan, setPlan] = useState<"small" | "club">("small");
  const [payMode, setPayMode] = useState<"manual" | "stk">("manual");
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState("");
  const [messageKind, setMessageKind] = useState<"error" | "success">("error");
  const [installPrompt, setInstallPrompt] = useState<InstallPromptEvent | null>(null);

  useEffect(() => {
    let active = true;
    void supabase.auth.getSession().then(({ data }) => {
      if (active && data.session) void navigate({ to: "/app" });
    });
    return () => {
      active = false;
    };
  }, [navigate]);

  useEffect(() => {
    const handleInstall = (event: Event) => {
      event.preventDefault();
      setInstallPrompt(event as InstallPromptEvent);
    };
    window.addEventListener("beforeinstallprompt", handleInstall);
    return () => window.removeEventListener("beforeinstallprompt", handleInstall);
  }, []);

  async function installApp() {
    if (!installPrompt) return;
    await installPrompt.prompt();
    await installPrompt.userChoice;
    setInstallPrompt(null);
  }

  async function submit(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setBusy(true);
    setMessage("");
    try {
      if (mode === "staff") {
        // Phone + passcode → server verifies (rate-limited) → the passcode
        // doubles as the account password for a standard session exchange.
        const { email: staffEmail } = await staffLoginFn({
          data: { phone: staffPhone, passcode: staffPasscode },
        });
        const { error } = await supabase.auth.signInWithPassword({
          email: staffEmail,
          password: staffPasscode,
        });
        if (error) throw error;
        await navigate({ to: "/app" });
        return;
      }
      if (mode === "signup") {
        const { data, error } = await supabase.auth.signUp({
          email: email.trim(),
          password,
          options: {
            // Carry the landing-page plan choice into account metadata so the
            // owner desk can preselect it instead of silently dropping it.
            data: {
              full_name: name.trim(),
              plan,
              pay_mode: payMode,
            },
            emailRedirectTo: `${window.location.origin}/app`,
          },
        });
        if (error) throw error;
        if (data.session) {
          await navigate({ to: "/app" });
          return;
        }
        setMessageKind("success");
        setMessage("Check your email to verify your account, then return here to sign in.");
      } else {
        const { error } = await supabase.auth.signInWithPassword({ email: email.trim(), password });
        if (error) throw error;
        await navigate({ to: "/app" });
      }
    } catch (error) {
      setMessageKind("error");
      setMessage(error instanceof Error ? error.message : "We could not complete that request.");
    } finally {
      setBusy(false);
    }
  }

  async function sendReset() {
    if (!email.trim()) {
      setMessageKind("error");
      setMessage("Enter your email address first.");
      return;
    }
    setBusy(true);
    setMessage("");
    const { error } = await supabase.auth.resetPasswordForEmail(email.trim(), {
      redirectTo: `${window.location.origin}/reset-password`,
    });
    setBusy(false);
    setMessageKind(error ? "error" : "success");
    setMessage(
      error?.message ?? "If an account exists for that email, a reset link is on its way.",
    );
  }

  return (
    <main className="page-shell">
      <header className="public-topbar">
        <div className="brand-lockup">
          <span className="brand-stamp">
            <BarChart3 size={21} strokeWidth={2.2} />
          </span>
          <span>
            <span className="brand-name">Kaunta</span>
            <span className="brand-caption">The bar ledger</span>
          </span>
        </div>
        <div className="button-row">
          <span className="status-chip">
            <ShieldCheck size={14} /> Private by bar
          </span>
          {installPrompt && (
            <Button variant="outline" size="sm" onClick={installApp}>
              Install Kaunta
            </Button>
          )}
        </div>
      </header>

      <div className="public-grid">
        <section className="public-copy">
          <p className="eyebrow">A ledger built for the counter</p>
          <h1 className="display-title">Every sale. Every shift. Accounted for.</h1>
          <p className="lead-copy">
            Keep cash, M-Pesa, customer debt, and stock in one clear place. Your team can keep
            serving; you can see what happened from anywhere.
          </p>
          <div className="feature-list" aria-label="Kaunta ledger areas">
            <div className="feature-line">
              <Check size={16} />
              <span>Cash, M-Pesa, debt, and owner takes</span>
            </div>
            <div className="feature-line">
              <PackageCheck size={16} />
              <span>Bottles, portions, goods, and stock counts</span>
            </div>
            <div className="feature-line">
              <Users size={16} />
              <span>Staff shifts and a named audit trail</span>
            </div>
            <div className="feature-line">
              <CloudOff size={16} />
              <span>Queued sales when the connection drops</span>
            </div>
            <div className="feature-line">
              <ReceiptText size={16} />
              <span>Daily totals and a seven-day view</span>
            </div>
            <div className="feature-line">
              <ShieldCheck size={16} />
              <span>One bar’s records stay with its team</span>
            </div>
          </div>
          <div className="section-block">
            <div className="section-head">
              <h2>Simple monthly plans</h2>
              <p>No card needed to start</p>
            </div>
            <div className="two-up">
              <div>
                <p className="metric-label">Small bar</p>
                <p className="price-highlight">
                  {formatKes(PLAN_PRICES_CENTS.small / 100)}
                  <span className="metric-note"> / month</span>
                </p>
              </div>
              <div>
                <p className="metric-label">Club</p>
                <p className="price-highlight">
                  {formatKes(PLAN_PRICES_CENTS.club / 100)}
                  <span className="metric-note"> / month</span>
                </p>
              </div>
            </div>
            <p className="field-help">Start with a 7-day trial. Pay by M-Pesa after the trial.</p>
          </div>
        </section>

        <section className="form-panel" aria-labelledby="account-title">
          <h2 id="account-title">
            {mode === "staff"
              ? "Staff login"
              : mode === "signup"
                ? "Start your bar account"
                : "Welcome back"}
          </h2>
          <p>
            {mode === "staff"
              ? "Enter your phone number and the passcode your owner gave you."
              : mode === "signup"
                ? "Create your owner login. You can set up the bar after verifying your email."
                : "Sign in to your bar ledger."}
          </p>
          <div className="form-fields">
            <div className="form-switch" aria-label="Account action">
              <button
                type="button"
                aria-pressed={mode === "signup"}
                onClick={() => {
                  setMode("signup");
                  setMessage("");
                }}
              >
                Create account
              </button>
              <button
                type="button"
                aria-pressed={mode === "login"}
                onClick={() => {
                  setMode("login");
                  setMessage("");
                }}
              >
                Log in
              </button>
              <button
                type="button"
                aria-pressed={mode === "staff"}
                onClick={() => {
                  setMode("staff");
                  setMessage("");
                }}
              >
                Staff login
              </button>
            </div>
            <form className="form-fields" onSubmit={submit}>
              {mode === "signup" && (
                <div className="form-field">
                  <label htmlFor="full-name">Your name</label>
                  <Input
                    id="full-name"
                    autoComplete="name"
                    value={name}
                    onChange={(event) => setName(event.target.value)}
                    required
                    maxLength={60}
                  />
                </div>
              )}
              {mode !== "staff" && (
                <>
                  <div className="form-field">
                    <label htmlFor="email">Email</label>
                    <Input
                      id="email"
                      type="email"
                      autoComplete="email"
                      value={email}
                      onChange={(event) => setEmail(event.target.value)}
                      required
                    />
                  </div>
                  <div className="form-field">
                    <label htmlFor="password">Password</label>
                    <Input
                      id="password"
                      type="password"
                      autoComplete={mode === "signup" ? "new-password" : "current-password"}
                      value={password}
                      onChange={(event) => setPassword(event.target.value)}
                      required
                      minLength={6}
                    />
                  </div>
                </>
              )}
              {mode === "staff" && (
                <>
                  <div className="form-field">
                    <label htmlFor="staff-phone">Phone</label>
                    <Input
                      id="staff-phone"
                      type="tel"
                      autoComplete="tel"
                      value={staffPhone}
                      onChange={(event) => setStaffPhone(event.target.value)}
                      required
                      placeholder="07xx xxx xxx"
                    />
                  </div>
                  <div className="form-field">
                    <label htmlFor="staff-passcode">Passcode</label>
                    <Input
                      id="staff-passcode"
                      type="password"
                      inputMode="numeric"
                      autoComplete="current-password"
                      maxLength={6}
                      pattern="\d{6}"
                      value={staffPasscode}
                      onChange={(event) => setStaffPasscode(event.target.value)}
                      required
                      placeholder="6 digits"
                    />
                  </div>
                </>
              )}
              {mode === "signup" && (
                <>
                  <div className="form-field">
                    <label>Plan</label>
                    <Select
                      value={plan}
                      onValueChange={(value) => setPlan(value as "small" | "club")}
                    >
                      <SelectTrigger>
                        <SelectValue />
                      </SelectTrigger>
                      <SelectContent>
                        <SelectItem value="small">Small bar · KES 999/month</SelectItem>
                        <SelectItem value="club">Club · KES 1,999/month</SelectItem>
                      </SelectContent>
                    </Select>
                  </div>
                  <div className="form-field">
                    <label>Payment preference</label>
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
                  </div>
                </>
              )}
              {message && (
                <div
                  className={`inline-message${messageKind === "success" ? " success" : ""}`}
                  role="status"
                >
                  {message}
                </div>
              )}
              <Button className="w-full" size="lg" disabled={busy} type="submit">
                {busy
                  ? "Please wait…"
                  : mode === "staff"
                    ? "Staff login"
                    : mode === "signup"
                      ? "Create account"
                      : "Log in"}
                <ArrowRight size={16} />
              </Button>
            </form>
            {mode === "login" && (
              <Button
                variant="link"
                className="w-fit px-0"
                type="button"
                disabled={busy}
                onClick={sendReset}
              >
                Forgot your password?
              </Button>
            )}
            <p className="field-help">
              By continuing, you agree to use this account for your bar and its staff.
            </p>
          </div>
        </section>
      </div>

      <footer className="public-footnote">
        <span>Made for the real pace of a bar.</span>
        <span>Cash · M-Pesa · Deni</span>
      </footer>
    </main>
  );
}
