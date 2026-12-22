# Kaunta trust-first redesign

## Goal

Rework the existing Kaunta experience around fast, dependable counter sales and clear owner oversight, while preserving every source feature and keeping imported data intact.

## Plan

1. **Protect sales and offline records.** Move the local outbox to IndexedDB, request persistent storage, capture an immutable sync batch, and remove only operation IDs the server confirms. Sync after each sale and on reconnect; show synced/waiting status and preserve failed operations visibly.
2. **Harden operator actions.** Keep verified email/password accounts and the existing owner/staff/admin boundaries. Add staff PIN confirmation without replacing account authentication; preserve comps, returns, void/reversal semantics, stock restoration, reason history, and shift lockout. Add blind shift cash-up and per-staff shift summaries. Implement per-phone/IP PIN throttling only if the user approves the app-managed tradeoff; the platform has no built-in rate limiter.
3. **Make the till fast without hiding advanced sales.** Add a favorites/most-sold row, tap-to-add full portions, editable round quantities/portions, and one payment choice at checkout. Keep debt, owner comps, discounts/returns, product types, and an accessible path to every existing counter feature. Provide a persistent round/charge bar, a brief undo for safe recent sales, receipt/share and customer-total views.
4. **Simplify owner review.** Reorganize the long owner desk into focused sections while putting stock variance and outstanding cash-up first. Add per-bartender reports, recorded-vs-counted stock and M-Pesa reconciliation, cash-up, CSV backup, and shareable variance summaries. Keep system-admin subscriptions and announcements.
5. **Refresh accessibility and visual design.** Keep Kaunta’s distinct brand, add a high-contrast light option, increase small labels and tap targets, remove viewport zoom restrictions and distracting flashes, use solid readable numeric colors, and self-host the display/body fonts. Shorten install guidance and remove redundant standalone navigation.
6. **Rebuild offline/PWA support safely.** Replace the handwritten service worker with `vite-plugin-pwa` using the guarded registration wrapper, no registration in preview/dev, network-first page updates, and cached same-origin assets. Keep the existing manifest, icons, install prompt, offline sale queue, and clear recovery states; offline support applies to the published app, not the editor preview.
7. **Preserve all routes and verify behavior.** Keep public health/announcement and payment-callback contracts, route metadata, existing stock/debt/history/report/admin workflows, and the original account-to-bar mapping. Add focused tests for outbox race handling, sale reversal/stock math, cash-up, PIN throttling if approved, and pricing/subscription rules.

## Boundaries

- Do not delete or overwrite imported data; the existing D1 export question remains unanswered, so data import and real-account verification stay pending.
- Keep Safaricom M-Pesa and its callback; do not run live payments until credentials are collected securely and the provider target is verified.
- Do not send WhatsApp/SMS/email automatically without a provider and credentials. Build in-app/shareable variance reporting first; leave automated delivery as a later provider-dependent step.
- Do not weaken email verification, role separation, or server-side authorization to make staff PIN entry easier.

## Technical details

- Use the existing TanStack Start server-function and narrowly granted database-function patterns for app writes; preserve Cloud Auth identities, profiles, and protected roles as separate concerns.
- Persist the outbox and per-operation acknowledgements in IndexedDB, with idempotent server replay and no destructive clearing while a request is in flight.
- Use the generated PWA worker workflow, preserve stable public callback paths, and self-host bundled font files rather than relying on Google Fonts at runtime.
