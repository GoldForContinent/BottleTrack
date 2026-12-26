import type { ReactNode } from "react";
import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { Dashboard } from "@/components/screens/shared";
import { StockView } from "@/components/screens/stock";

const { runOfflineMock, serverFn } = vi.hoisted(() => ({
  runOfflineMock: vi.fn(),
  serverFn: vi.fn(),
}));

vi.mock("@tanstack/react-start", () => ({ useServerFn: () => serverFn }));
vi.mock("@/lib/kaunta.functions", () => ({
  manageBarrels: () => undefined,
  recordRestock: () => undefined,
  recordWaste: () => undefined,
  removeDrink: () => undefined,
  saveDrink: () => undefined,
  saveStocktake: () => undefined,
}));
vi.mock("@/lib/kaunta.offline.execution", () => ({
  runOffline: runOfflineMock,
  offlineResultMessage: (result: { status: string }, success: string) =>
    result.status === "conflict" ? "Review required" : success,
}));
vi.mock("@/components/screens/shared", () => ({
  Field: ({ label, children }: { label: string; children: ReactNode }) => (
    <div>
      <span>{label}</span>
      {children}
    </div>
  ),
  EmptyNote: ({ children }: { children: ReactNode }) => <p>{children}</p>,
}));
vi.mock("@/components/ui/sheet", () => ({
  Sheet: ({ open, children }: { open: boolean; children: ReactNode }) =>
    open ? <>{children}</> : null,
  SheetContent: ({ children, className }: { children: ReactNode; className?: string }) => (
    <div data-testid="sheet" className={className}>
      {children}
    </div>
  ),
  SheetHeader: ({ children }: { children: ReactNode }) => <div>{children}</div>,
  SheetTitle: ({ children }: { children: ReactNode }) => <h2>{children}</h2>,
}));

beforeAll(() => {
  vi.stubGlobal(
    "ResizeObserver",
    class {
      observe() {}
      unobserve() {}
      disconnect() {}
    },
  );
});

afterAll(() => {
  vi.unstubAllGlobals();
});

const data = {
  user: { id: "owner-1" },
  bar: { id: "bar-1" },
  drinks: [],
  shifts: [],
  stocktakes: [],
} as unknown as Dashboard;

function openProductForm() {
  fireEvent.click(screen.getByRole("button", { name: "Add product" }));
  const sheet = screen.getByTestId("sheet");
  const form = sheet.querySelector("form");
  if (!form) throw new Error("Product form was not rendered");
  fireEvent.change(screen.getByLabelText("Product name"), {
    target: { value: "Test product" },
  });
  fireEvent.submit(form);
  return sheet;
}

function openKegProductForm() {
  fireEvent.click(screen.getByRole("button", { name: "Add product" }));
  const sheet = screen.getByTestId("sheet");
  const nativeSelect = sheet.querySelector("select");
  if (!nativeSelect) throw new Error("Product type select was not rendered");
  fireEvent.change(nativeSelect, { target: { value: "keg" } });
  fireEvent.change(screen.getByLabelText("Product name"), {
    target: { value: "Test keg" },
  });
  const form = sheet.querySelector("form");
  if (!form) throw new Error("Product form was not rendered");
  return { sheet, form };
}

describe("Stock product form", () => {
  beforeEach(() => {
    runOfflineMock.mockReset();
    serverFn.mockReset();
  });

  it("keeps a save error visible inside the open product sheet", async () => {
    runOfflineMock.mockRejectedValue(new Error("Cup price must be greater than zero"));
    render(<StockView data={data} role="owner" onRefresh={vi.fn()} />);

    const sheet = openProductForm();
    expect(await within(sheet).findByRole("alert")).toHaveTextContent(
      "Cup price must be greater than zero",
    );
    expect(within(sheet).getByRole("heading", { name: "Add product" })).toBeInTheDocument();
  });

  it("does not close or reset the product form when replay needs review", async () => {
    runOfflineMock.mockResolvedValue({
      status: "conflict",
      operation: { conflict: { message: "Review required" } },
    });
    render(<StockView data={data} role="owner" onRefresh={vi.fn()} />);

    const sheet = openProductForm();
    expect(await within(sheet).findByRole("alert")).toHaveTextContent("Review required");
    expect(within(sheet).getByRole("heading", { name: "Add product" })).toBeInTheDocument();
  });

  it("closes and refreshes only after a successful save", async () => {
    runOfflineMock.mockResolvedValue({ status: "synced", result: { id: "keg-1" } });
    const onRefresh = vi.fn(async () => undefined);
    render(<StockView data={data} role="owner" onRefresh={onRefresh} />);

    openProductForm();
    await waitFor(() => expect(screen.queryByTestId("sheet")).not.toBeInTheDocument());
    expect(onRefresh).toHaveBeenCalledOnce();
  });

  it("shows keg cup validation in the sheet without saving", async () => {
    runOfflineMock.mockResolvedValue({ status: "synced", result: { id: "keg-1" } });
    render(<StockView data={data} role="owner" onRefresh={vi.fn()} />);

    const { sheet, form } = openKegProductForm();
    fireEvent.submit(form);

    expect(await within(sheet).findByRole("alert")).toHaveTextContent(
      "Cup 1 price · KES is required.",
    );
    expect(runOfflineMock).not.toHaveBeenCalled();
    expect(within(sheet).getByRole("heading", { name: "Add product" })).toBeInTheDocument();
  });

  it("saves a keg after its cup price is entered", async () => {
    runOfflineMock.mockResolvedValue({ status: "synced", result: { id: "keg-1" } });
    render(<StockView data={data} role="owner" onRefresh={vi.fn()} />);

    const { sheet, form } = openKegProductForm();
    fireEvent.change(screen.getByLabelText("Cup 1 price · KES"), {
      target: { value: "100" },
    });
    fireEvent.submit(form);

    await waitFor(() => expect(runOfflineMock).toHaveBeenCalledOnce());
    expect(runOfflineMock.mock.calls[0]?.[2]).toMatchObject({
      category: "keg",
      cups: [{ label: "Glass", ml: 300, price: 100 }],
    });
    await waitFor(() => expect(screen.queryByTestId("sheet")).not.toBeInTheDocument());
    expect(sheet).not.toBeInTheDocument();
  });
});
