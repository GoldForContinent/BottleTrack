import { useState } from "react";
import { useServerFn } from "@tanstack/react-start";
import { ExternalLink, MessageSquare, Send } from "lucide-react";

import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { Textarea } from "@/components/ui/textarea";
import {
  adminPhoneLabel,
  adminWhatsappUrl,
  type AdminBar,
  type AdminConsoleData,
  type AdminMessageAudience,
  type AdminMessagePreview,
} from "@/lib/kaunta.admin";
import { getAdminDashboard, previewAdminMessage, sendAdminMessage } from "@/lib/kaunta.functions";

const audiences: Array<{ value: AdminMessageAudience; label: string }> = [
  { value: "all", label: "All bars" },
  { value: "trial", label: "Trial" },
  { value: "late", label: "Late / locked" },
  { value: "quiet", label: "Quiet (ever sold)" },
  { value: "one", label: "One bar" },
];

export function AdminMessagesControl({
  bars,
  onSent,
}: {
  bars?: AdminBar[];
  onSent?: (recipientCount: number) => void;
}) {
  const dashboardFn = useServerFn(getAdminDashboard);
  const [open, setOpen] = useState(false);
  const [fetchedBars, setFetchedBars] = useState<AdminBar[]>([]);
  const [loaded, setLoaded] = useState(false);
  const [loading, setLoading] = useState(false);
  const [loadError, setLoadError] = useState("");

  async function openMessages() {
    setOpen(true);
    setLoadError("");
    if (bars !== undefined || loaded) return;
    setLoading(true);
    try {
      const result = (await dashboardFn()) as unknown as AdminConsoleData;
      setFetchedBars(result.bars ?? []);
      setLoaded(true);
    } catch (cause) {
      setLoadError(cause instanceof Error ? cause.message : "Could not load message recipients.");
    } finally {
      setLoading(false);
    }
  }

  return (
    <>
      <Button type="button" variant="outline" size="sm" onClick={() => void openMessages()}>
        <MessageSquare size={15} /> <span>Messages</span>
      </Button>
      <AdminMessagesDialog
        open={open}
        onOpenChange={setOpen}
        bars={bars ?? fetchedBars}
        loading={loading}
        loadError={loadError}
        onSent={(count) => onSent?.(count)}
      />
    </>
  );
}

export function AdminMessagesDialog({
  open,
  onOpenChange,
  bars,
  onSent,
  loading = false,
  loadError = "",
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  bars: AdminBar[];
  onSent: (recipientCount: number) => void;
  loading?: boolean;
  loadError?: string;
}) {
  const previewFn = useServerFn(previewAdminMessage);
  const sendFn = useServerFn(sendAdminMessage);
  const [audience, setAudience] = useState<AdminMessageAudience>("all");
  const [barId, setBarId] = useState("");
  const [body, setBody] = useState("");
  const [preview, setPreview] = useState<AdminMessagePreview | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  const input = () => ({
    audience,
    barId: audience === "one" ? barId : undefined,
    body,
  });
  const invalid = !body.trim() || (audience === "one" && !barId) || loading || Boolean(loadError);
  const selectedBar = bars.find((bar) => bar.id === barId);
  const missingPhoneBars = preview?.bars.filter((bar) => !bar.normalized_phone) ?? [];
  const whatsappUrl =
    audience === "one" && selectedBar
      ? adminWhatsappUrl(selectedBar.normalized_phone ?? selectedBar.owner_phone, body)
      : null;

  function changeOpen(next: boolean) {
    if (!next) {
      setPreview(null);
      setError("");
    }
    onOpenChange(next);
  }

  async function runPreview() {
    setBusy(true);
    setError("");
    setPreview(null);
    try {
      const result = await previewFn({ data: input() });
      setPreview(result as unknown as AdminMessagePreview);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Could not preview this message.");
    } finally {
      setBusy(false);
    }
  }

  async function runSend() {
    if (!preview || preview.recipient_count === 0) return;
    setBusy(true);
    setError("");
    try {
      const result = (await sendFn({ data: input() })) as unknown as {
        recipient_count?: number;
      };
      setBody("");
      setPreview(null);
      onSent(result.recipient_count ?? preview.recipient_count);
      changeOpen(false);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Could not post this message.");
    } finally {
      setBusy(false);
    }
  }

  return (
    <Dialog open={open} onOpenChange={changeOpen}>
      <DialogContent className="admin-dialog max-h-[90vh] overflow-y-auto sm:max-w-xl">
        <DialogHeader>
          <DialogTitle className="flex items-center gap-2">
            <MessageSquare size={19} /> Messages
          </DialogTitle>
          <DialogDescription>
            Post an in-app announcement after previewing its recipients. WhatsApp is a manual link
            for one bar only; nothing is sent automatically.
          </DialogDescription>
        </DialogHeader>

        <div className="form-fields">
          <div className="form-field">
            <label htmlFor="message-audience">Audience</label>
            <Select
              value={audience}
              onValueChange={(value) => {
                setAudience(value as AdminMessageAudience);
                setPreview(null);
                setError("");
              }}
            >
              <SelectTrigger id="message-audience">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                {audiences.map((item) => (
                  <SelectItem key={item.value} value={item.value}>
                    {item.label}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </div>
          {audience === "one" && (
            <div className="form-field">
              <label htmlFor="message-bar">Bar</label>
              <Select
                value={barId}
                onValueChange={(value) => {
                  setBarId(value);
                  setPreview(null);
                  setError("");
                }}
              >
                <SelectTrigger id="message-bar">
                  <SelectValue placeholder="Choose a bar" />
                </SelectTrigger>
                <SelectContent>
                  {bars.map((bar) => (
                    <SelectItem key={bar.id} value={bar.id}>
                      {bar.name}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>
          )}
          <div className="form-field">
            <label htmlFor="message-body">Message</label>
            <Textarea
              id="message-body"
              value={body}
              onChange={(event) => {
                setBody(event.target.value);
                setPreview(null);
                setError("");
              }}
              maxLength={500}
              rows={5}
              placeholder="Write the announcement owners will see"
            />
            <p className="field-help">{body.length}/500 characters</p>
          </div>
        </div>

        {(error || loadError) && (
          <p className="inline-message" role="alert">
            {error || loadError}
          </p>
        )}
        {loading && <p className="field-help">Loading message recipients…</p>}

        {preview && (
          <section className="admin-message-preview" aria-label="Message preview">
            <div className="section-head">
              <div>
                <h3>Preview before sending</h3>
                <p>
                  {preview.recipient_count} recipient{preview.recipient_count === 1 ? "" : "s"}
                  {preview.missing_phones > 0
                    ? ` · ${preview.missing_phones} missing phone${preview.missing_phones === 1 ? "" : "s"}`
                    : ""}
                </p>
              </div>
            </div>
            <blockquote className="admin-message-bubble">{body}</blockquote>
            {audience === "one" && selectedBar && (
              <p className="field-help">
                {selectedBar.name} · {adminPhoneLabel(selectedBar.owner_phone)}
              </p>
            )}
            {audience !== "one" && (
              <p className="field-help">This group message will appear in each recipient’s app.</p>
            )}
            {preview.recipient_count === 0 && (
              <p className="field-help">No bars match this audience. Choose another audience.</p>
            )}
            {missingPhoneBars.length > 0 && (
              <p className="field-help">
                Add a valid owner phone for: {missingPhoneBars.map((bar) => bar.name).join(", ")}
              </p>
            )}
          </section>
        )}

        <DialogFooter className="admin-dialog-footer">
          <Button
            type="button"
            variant="outline"
            onClick={() => void runPreview()}
            disabled={busy || invalid}
          >
            {busy ? "Working…" : preview ? "Refresh preview" : "Preview message"}
          </Button>
          {preview && (
            <Button
              type="button"
              onClick={() => void runSend()}
              disabled={busy || preview.recipient_count === 0}
            >
              <Send size={15} /> Post in-app announcement
            </Button>
          )}
          {preview && audience === "one" && (
            <Button asChild type="button" variant="outline" disabled={!whatsappUrl}>
              {whatsappUrl ? (
                <a href={whatsappUrl} target="_blank" rel="noreferrer">
                  <ExternalLink size={15} /> Open WhatsApp
                </a>
              ) : (
                <span>WhatsApp unavailable — phone missing or invalid</span>
              )}
            </Button>
          )}
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
