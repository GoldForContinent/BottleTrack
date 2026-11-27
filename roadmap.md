# Migration roadmap

- [x] Rebuild Kaunta's public entry, counter, owner, and systems-admin experiences.
- [x] Recreate the D1 business schema in Lovable Cloud with row access boundaries.
- [x] Replace custom sessions with Lovable Cloud Auth and preserve the source identity mapping path.
- [x] Preserve subscription state, M-Pesa payment modes, and the callback contract in the preview.
- [x] Recreate the public health and announcement endpoints and keep offline sales queued for reconnect.
- [x] Verify public and protected routes, page metadata, rule tests, and preview build health.
- [ ] Request filtered existing records and user exports after preview; keep import pending until supplied.
- [ ] Securely request retained M-Pesa values and complete provider/callback verification before cutover.
- [ ] Verify imported users, one real bar write/read flow, and private-data isolation after records and emails arrive.

## Trust-first redesign
- [ ] Preserve every current Kaunta capability while improving till speed, owner review, and legibility.
- [ ] Move the offline outbox to IndexedDB, request persistent storage, fix sync races, and show pending-sale status.
- [ ] Rebuild offline support with the guarded PWA workflow; self-host fonts and keep preview registration disabled.
- [ ] Strengthen operator PIN/approval, shift cash-up, returns, audit, and M-Pesa reconciliation without weakening account security.
- [ ] Simplify the counter and owner desk, add high-contrast light mode, and reduce distracting animation and navigation.
- [ ] Keep provider-dependent messaging and live M-Pesa verification pending until credentials and provider choices are available.