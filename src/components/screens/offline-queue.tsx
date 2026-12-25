import { CloudOff, RefreshCw, Trash2 } from "lucide-react";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { offlineOperationLabel, type OfflineOperation } from "@/lib/kaunta.offline";

export function OfflineQueueDialog({
  open,
  onOpenChange,
  operations,
  busy,
  onSync,
  onRetry,
  onDiscard,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  operations: OfflineOperation[];
  busy: boolean;
  onSync: () => Promise<void>;
  onRetry: (id: string) => Promise<void>;
  onDiscard: (operation: OfflineOperation) => Promise<void>;
}) {
  const conflicts = operations.filter((operation) => operation.status === "conflict");
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-w-lg">
        <DialogHeader>
          <DialogTitle>Offline transactions</DialogTitle>
        </DialogHeader>
        <p className="supporting-copy">
          Entries stay on this device until the server confirms them. Retry a conflict only after
          reviewing it; removing an entry discards its local copy.
        </p>
        {operations.length === 0 ? (
          <p className="metric-note">No transactions are waiting to sync.</p>
        ) : (
          <div className="data-list max-h-96 overflow-y-auto">
            {operations.map((operation) => (
              <div className="data-row" key={operation.id}>
                <div className="data-row-main">
                  <strong>{offlineOperationLabel(operation.type)}</strong>
                  <span>
                    {new Date(operation.occurredAt).toLocaleString("en-KE")} ·{" "}
                    {operation.status === "conflict" ? "Needs review" : "Waiting to sync"}
                  </span>
                  {operation.conflict && (
                    <span className="text-destructive">
                      {operation.conflict.message}
                      {operation.conflict.uncertain
                        ? " The server may have received it; check before retrying."
                        : ""}
                    </span>
                  )}
                </div>
                {operation.status === "conflict" && (
                  <div className="button-row">
                    <Button
                      type="button"
                      size="sm"
                      variant="outline"
                      disabled={busy}
                      onClick={() => void onRetry(operation.id)}
                    >
                      <RefreshCw size={13} />
                      Retry
                    </Button>
                    <Button
                      type="button"
                      size="sm"
                      variant="ghost"
                      disabled={busy}
                      onClick={() => void onDiscard(operation)}
                    >
                      <Trash2 size={13} />
                      Remove
                    </Button>
                  </div>
                )}
              </div>
            ))}
          </div>
        )}
        {conflicts.length > 0 && (
          <p className="metric-note">
            {conflicts.length} conflict{conflicts.length === 1 ? "" : "s"} stop ordered replay until
            they are reviewed.
          </p>
        )}
        <DialogFooter>
          <Button type="button" variant="outline" onClick={() => onOpenChange(false)}>
            Close
          </Button>
          <Button
            type="button"
            disabled={busy || operations.length === 0 || conflicts.length > 0}
            onClick={() => void onSync()}
          >
            <CloudOff size={14} />
            Sync now
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
