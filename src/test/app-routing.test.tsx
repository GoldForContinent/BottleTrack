import { readFileSync } from "node:fs";
import { QueryClient } from "@tanstack/react-query";
import { createRouter, rootRouteId } from "@tanstack/react-router";
import { describe, expect, it } from "vitest";

import { Route as AdminRoute } from "@/routes/_authenticated/admin";
import { Route as AppRoute } from "@/routes/_authenticated/app";
import { Route as ResetPasswordRoute } from "@/routes/reset-password";
import { Route as RootRoute } from "@/routes/__root";
import { Route as IndexRoute } from "@/routes/index";
import { routeTree } from "@/routeTree.gen";

// Match routes without running loaders or rendering: loaders may need a server or
// network the test run lacks, and jsdom never loads the stylesheets React waits on.
describe("App routing", () => {
  it("matches a page for / instead of falling back to not found", () => {
    const router = createRouter({ routeTree, context: { queryClient: new QueryClient() } });

    const matches = router.matchRoutes("/");

    expect(matches.at(-1)?.routeId).not.toBe(rootRouteId);
  });

  it("uses MyKaunta for public, dashboard, admin, and account browser titles", async () => {
    const rootHead = await RootRoute.options.head?.({} as never);
    const homeHead = await IndexRoute.options.head?.({} as never);
    const appHead = await AppRoute.options.head?.({} as never);
    const adminHead = await AdminRoute.options.head?.({} as never);
    const resetHead = await ResetPasswordRoute.options.head?.({} as never);

    expect(rootHead?.meta).toContainEqual({ title: "MyKaunta — Bar Ledger" });
    expect(homeHead?.meta).toContainEqual({
      title: "MyKaunta — Sales, stock, and debt for your bar",
    });
    expect(appHead?.meta).toContainEqual({ title: "MyKaunta Counter — Bar ledger" });
    expect(adminHead?.meta).toContainEqual({
      title: "MyKaunta Systems — Bar operator console",
    });
    expect(resetHead?.meta).toContainEqual({ title: "Reset your MyKaunta password" });
  });

  it("uses MyKaunta in PWA metadata while preserving legacy redirect URLs", () => {
    const readPublic = (name: string) => readFileSync(`public/${name}`, "utf8");
    const manifest = JSON.parse(readPublic("manifest.webmanifest")) as {
      name: string;
      short_name: string;
    };

    expect(manifest).toMatchObject({
      name: "MyKaunta — Bar Ledger",
      short_name: "MyKaunta",
    });
    expect(readPublic("kaunta.html")).toContain("<title>MyKaunta Counter</title>");
    expect(readPublic("kaunta.html")).toContain('location.replace("/app")');
    expect(readPublic("owner.html")).toContain("<title>MyKaunta Owner Desk</title>");
    expect(readPublic("owner.html")).toContain('location.replace("/owner")');
    expect(readPublic("admin.html")).toContain("<title>MyKaunta Systems</title>");
    expect(readPublic("admin.html")).toContain('location.replace("/admin")');
  });
});
