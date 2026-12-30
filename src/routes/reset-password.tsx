import { useEffect, useState, type FormEvent } from "react";
import { createFileRoute, Link } from "@tanstack/react-router";
import { ArrowLeft, CheckCircle2 } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { supabase } from "@/integrations/supabase/client";

export const Route = createFileRoute("/reset-password")({
  head: () => ({
    meta: [
      { title: "Reset your MyKaunta password" },
      {
        name: "description",
        content: "Choose a new password for your MyKaunta bar ledger account.",
      },
      { property: "og:title", content: "Reset your MyKaunta password" },
      {
        property: "og:description",
        content: "Choose a new password for your MyKaunta bar ledger account.",
      },
      { property: "og:type", content: "website" },
      { name: "twitter:card", content: "summary_large_image" },
    ],
  }),
  component: ResetPasswordPage,
});

function ResetPasswordPage() {
  const [valid, setValid] = useState(false);
  const [password, setPassword] = useState("");
  const [message, setMessage] = useState("");
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    const hash = new URLSearchParams(window.location.hash.slice(1));
    if (hash.get("type") === "recovery") setValid(true);
    const { data } = supabase.auth.onAuthStateChange((event) => {
      if (event === "PASSWORD_RECOVERY") setValid(true);
    });
    return () => data.subscription.unsubscribe();
  }, []);

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setBusy(true);
    setMessage("");
    const { error } = await supabase.auth.updateUser({ password });
    setBusy(false);
    if (error) {
      setMessage(error.message);
      return;
    }
    setMessage("Your password has been updated. You can sign in now.");
  }

  return (
    <main className="page-shell max-w-lg py-14">
      <div className="brand-lockup">
        <span className="brand-stamp">
          <CheckCircle2 size={19} />
        </span>
        <span>
          <span className="brand-name">MyKaunta</span>
          <span className="brand-caption">Password reset</span>
        </span>
      </div>
      <section className="form-panel mt-6">
        <h1>Choose a new password</h1>
        <p>Use at least six characters. Your old password is no longer needed.</p>
        {valid ? (
          <form className="form-fields" onSubmit={submit}>
            <div className="form-field">
              <label htmlFor="new-password">New password</label>
              <Input
                id="new-password"
                type="password"
                autoComplete="new-password"
                minLength={6}
                required
                value={password}
                onChange={(event) => setPassword(event.target.value)}
              />
            </div>
            {message && (
              <p
                className={`inline-message${message.startsWith("Your password") ? " success" : ""}`}
                role="status"
              >
                {message}
              </p>
            )}
            <Button type="submit" disabled={busy}>
              {busy ? "Saving…" : "Save password"}
            </Button>
          </form>
        ) : (
          <p className="inline-message" role="alert">
            This reset link is invalid or has expired. Request a new one from the sign-in page.
          </p>
        )}
        <Button asChild variant="ghost" className="mt-3">
          <Link to="/">
            <ArrowLeft size={14} />
            Back to sign in
          </Link>
        </Button>
      </section>
    </main>
  );
}
