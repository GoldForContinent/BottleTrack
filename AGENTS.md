<!-- LOVABLE:BEGIN -->

> [!IMPORTANT]
> This project is connected to [Lovable](https://lovable.dev). Avoid rewriting
> published git history — force pushing, or rebasing/amending/squashing commits
> that are already pushed — as it rewrites history on Lovable's side and the
> user will likely lose their project history.
>
> Commits you push to the connected branch sync back to Lovable and show up in
> the editor, so keep the branch in a working state.

## What Lovable manages

Rules outside this block are the project's own. Change the pieces below in
Lovable, not by hand. With the [Lovable MCP](https://mcp.lovable.dev)
connected, `send_message` asks Lovable to do it; otherwise ask the user to
use the editor.

- **Database.** Do not add or edit `supabase/migrations/` or `drizzle/`.
  Ask Lovable to change the schema.
- **Generated files.** Do not edit a file whose header says it is automatically
  generated.
- **AI gateway.** Keep model calls on Lovable's gateway, and keep
  `LOVABLE_API_KEY` out of browser code.
- **Connectors.** Lovable provides native connectors. `list_connectors` shows
  which are enabled; `add_connector` only returns the dashboard link. When a
  connector is enabled, calls go through the connector gateway and need
  `LOVABLE_API_KEY`. When Lovable does not provide one, users can bring their
  own key and store it in Secrets.
- **Secrets.** Lovable manages them. Do not put secret values in the repo.

<!-- LOVABLE:END -->

## Application architecture

- Use TanStack Start server functions for app-internal calls and narrowly granted database functions for atomic multi-table writes; keep Cloud Auth identities, profiles, and roles separate so each write can verify the signed-in user and bar membership.
- Keep offline sales in a device-side IndexedDB outbox scoped to the signed-in user and bar, replaying stable operation IDs and acknowledging only IDs from a captured batch so concurrent sales are preserved.

## Code hygiene — read before every change

> **Every AI model, agent, or contributor must read this entire `AGENTS.md` before editing any file.**

1. **Pure code only.** No scratch, probe, debug, or throwaway test files may be left behind. Delete every temporary file created while investigating or verifying a change. Before finishing, check `git status --short` and confirm that only intentional, production files are modified or added.
2. **No unnecessary files.** Do not create docs, notes, helper scripts, fixtures, or config files unless they are required for the app to run or are explicitly requested. Prefer editing an existing file over adding a new one.
3. **No dead code.** Remove unused imports, variables, components, branches, and commented-out blocks. No `console.log`/debug leftovers. Every file must have a clear, single responsibility.
4. **One source of truth for business rules.** Put shared pricing, stock, debt, and subscription rules in `src/lib/kaunta.rules.ts` (or a small, focused sibling module). Call the existing TanStack Start server functions and narrowly scoped Supabase RPCs instead of writing ad-hoc client-side database mutations.
5. **Keep the existing UI language.** Build on `src/styles.css` and `src/components/ui/*`; improve the current design in place rather than introducing a second styling system, competing theme, or duplicated layout. Keep the counter fast and legible on a phone.
6. **Schema changes are explicit migrations.** When a change needs new tables, columns, or RPCs, write one clearly named, numbered `.sql` file in `sql-migrations/` for the user to run manually in the Supabase SQL editor. Do not edit `drizzle/`, `supabase/migrations/`, or any file with an "automatically generated" header; do not apply schema changes implicitly from client code.
7. **Verify, then clean.** After a change, run `npm run typecheck`, `npm run lint`, `npm test`, and `npm run build` where feasible, fix all errors introduced, and remove any generated verification artifacts. Never force-push, rebase, or amend already-pushed commits.

## Legacy reference

- The original v1 HTML/CSS/JS implementation lives at `C:\Users\987654321\Desktop\kaunta` (outside this repo). Use it only as a behavioral specification for the stock, debt, and selling flows; never copy its dirty structure, globals, or `localStorage` outbox into this project.
