# Migration roadmap

- [x] Rebuild MyKaunta's public entry, counter, owner, and systems-admin experiences.
- [x] Recreate the D1 business schema in Lovable Cloud with row access boundaries.
- [x] Replace custom sessions with Lovable Cloud Auth and preserve the source identity mapping path.
- [x] Preserve subscription state, M-Pesa payment modes, and the callback contract in the preview.
- [x] Recreate the public health and announcement endpoints and keep offline sales queued for reconnect.
- [x] Verify public and protected routes, page metadata, rule tests, and preview build health.
- [x] Pause the remaining historical import at the user's request; 13 previously imported bars remain, with no business history or accounts imported.
- [ ] Securely request retained M-Pesa values and complete provider/callback verification before cutover.
- [ ] Verify imported users, one real bar write/read flow, and private-data isolation after records are imported.

## Trust-first redesign

- [ ] Rebuild the full MyKaunta experience to match the supplied app's exact business flow and depth without removing capabilities.
- [x] Preserve every current MyKaunta capability while improving till speed, owner review, and legibility.
- [x] Move the offline outbox to IndexedDB, request persistent storage, fix sync races, and show pending-sale status.
- [ ] Rebuild offline support with the guarded PWA workflow; self-host fonts and keep preview registration disabled.
- [ ] Add app-managed per-phone/IP staff PIN attempt limits, plus owner approvals, shift cash-up, audit, and M-Pesa reconciliation.
- [ ] Simplify the counter and owner desk, add high-contrast light mode, and reduce distracting animation and navigation.
- [ ] Keep provider-dependent messaging and live M-Pesa verification pending until credentials and provider choices are available.

## Maintenance

- [ ] Decide the fate of the unused cost-of-goods database functions (`set_drink_cost`, `write_off_customer_debt`, `get_period_summary`): wire them into a COGS report with cost input UI, or drop them via a numbered `sql-migrations/` script.
