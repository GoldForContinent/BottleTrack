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