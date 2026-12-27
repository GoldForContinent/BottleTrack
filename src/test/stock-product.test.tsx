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

const packRow = {
  id: "pack-1",
  bar_id: "bar-1",
  name: "Soda",
  cost: 0,
  size: 20,
  full_price: 0,
  half_price: 0,
  quarter_price: 0,
  shot_ml: 0,
  shot_price: 0,
  stock_ml: 72,
  open: 3.6,
  sold_ml: 0,
  unit: "pack",
  sub_unit: "piece",
  cups: [],
  keg: 0,
  goods: 1,
  product_type: "pack",
  divisible: 0,
  barrel_ml: 50000,
  barrels: 0,
};
const packData = { ...data, drinks: [packRow] } as unknown as Dashboard;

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
  fireEvent.click(within(sheet).getByRole("button", { name: /^Keg/ }));
  fireEvent.change(screen.getByLabelText("Product name"), {
    target: { value: "Test keg" },
  });
  const form = sheet.querySelector("form");
  if (!form) throw new Error("Product form was not rendered");
  return { sheet, form };
}

function openPackProductForm() {
  fireEvent.click(screen.getByRole("button", { name: "Add product" }));
  const sheet = screen.getByTestId("sheet");
  fireEvent.click(within(sheet).getByRole("button", { name: /^Pack item/ }));
  fireEvent.change(screen.getByLabelText("Product name"), {
    target: { value: "Soda" },
  });
  const form = sheet.querySelector("form");
  if (!form) throw new Error("Product form was not rendered");
  return { sheet, form };
}

function openFoodProductForm() {
  fireEvent.click(screen.getByRole("button", { name: "Add product" }));
  const sheet = screen.getByTestId("sheet");
  fireEvent.click(within(sheet).getByRole("button", { name: /^Food/ }));
  fireEvent.change(screen.getByLabelText("Product name"), {
    target: { value: "Food product" },
  });
  const form = sheet.querySelector("form");
  if (!form) throw new Error("Product form was not rendered");
  return { sheet, form };
}

function fillPackForm() {
  fireEvent.change(screen.getByLabelText("Pieces inside"), { target: { value: "20" } });
  fireEvent.change(screen.getByLabelText("Purchase price per full pack"), {
    target: { value: "220" },
  });
  fireEvent.change(screen.getByLabelText("Full packs on hand"), { target: { value: "3" } });
  fireEvent.change(screen.getByLabelText("Loose pieces on hand"), { target: { value: "12" } });
  fireEvent.change(screen.getByLabelText("Price per piece"), { target: { value: "15" } });
  fireEvent.change(screen.getByLabelText("Whole-pack price"), { target: { value: "300" } });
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

  it("shows large type choices and only pack fields for a pack item", () => {
    render(<StockView data={data} role="owner" onRefresh={vi.fn()} />);
    const { sheet } = openPackProductForm();

    expect(within(sheet).getByRole("button", { name: /^Bottle/ })).toBeInTheDocument();
    expect(within(sheet).getByRole("button", { name: /^Keg/ })).toBeInTheDocument();
    expect(within(sheet).getByRole("button", { name: /^Pack item/ })).toBeInTheDocument();
    expect(within(sheet).getByRole("button", { name: /^Food/ })).toBeEnabled();
    expect(within(sheet).getByLabelText("Whole-pack price")).toBeInTheDocument();
    expect(within(sheet).queryByText(/sub-unit|ml/i)).not.toBeInTheDocument();
  });

  it("requires pieces inside even for a whole-pack-only item", async () => {
    runOfflineMock.mockResolvedValue({ status: "synced", result: { id: "pack-1" } });
    render(<StockView data={data} role="owner" onRefresh={vi.fn()} />);
    const { sheet, form } = openPackProductForm();
    fireEvent.click(within(sheet).getByRole("switch", { name: "Single pieces" }));
    fireEvent.change(screen.getByLabelText("Pieces inside"), { target: { value: "" } });
    fireEvent.submit(form);

    expect(await within(sheet).findByRole("alert")).toHaveTextContent("Pieces inside");
    expect(runOfflineMock).not.toHaveBeenCalled();

    fireEvent.change(screen.getByLabelText("Pieces inside"), { target: { value: "20" } });
    fireEvent.change(screen.getByLabelText("Purchase price per full pack"), {
      target: { value: "220" },
    });
    fireEvent.change(screen.getByLabelText("Full packs on hand"), { target: { value: "1" } });
    fireEvent.change(screen.getByLabelText("Loose pieces on hand"), { target: { value: "0" } });
    fireEvent.change(screen.getByLabelText("Whole-pack price"), { target: { value: "300" } });
    fireEvent.submit(form);
    await waitFor(() => expect(runOfflineMock).toHaveBeenCalledOnce());
    expect(runOfflineMock.mock.calls[0]?.[2]).toMatchObject({
      size: 20,
      sellSingle: false,
      sellPack: true,
      shotMl: 0,
      shotPrice: 0,
    });
  });

  it("saves pack cost, selling options, and packs plus loose pieces", async () => {
    runOfflineMock.mockResolvedValue({ status: "synced", result: { id: "pack-1" } });
    render(<StockView data={data} role="owner" onRefresh={vi.fn()} />);
    const { sheet, form } = openPackProductForm();
    fillPackForm();

    expect(sheet).toHaveTextContent("20 singles");
    expect(sheet).toHaveTextContent("KES 300");
    expect(sheet).toHaveTextContent("KES 80");
    fireEvent.submit(form);

    await waitFor(() => expect(runOfflineMock).toHaveBeenCalledOnce());
    expect(runOfflineMock.mock.calls[0]?.[2]).toMatchObject({
      category: "pack",
      size: 20,
      cost: 220,
      fullPrice: 300,
      shotMl: 1,
      shotPrice: 15,
      initialStock: 3,
      initialPieces: 12,
      unit: "pack",
      subUnit: "piece",
      sellSingle: true,
      sellPack: true,
    });
  });

  it("warns about below-cost selling but still allows the save", async () => {
    runOfflineMock.mockResolvedValue({ status: "synced", result: { id: "pack-1" } });
    render(<StockView data={data} role="owner" onRefresh={vi.fn()} />);
    const { sheet, form } = openPackProductForm();
    fillPackForm();
    fireEvent.change(screen.getByLabelText("Price per piece"), { target: { value: "10" } });

    expect(within(sheet).getByRole("alert")).toHaveTextContent("below cost");
    fireEvent.submit(form);
    await waitFor(() => expect(runOfflineMock).toHaveBeenCalledOnce());
    expect(runOfflineMock.mock.calls[0]?.[2]).toMatchObject({ shotPrice: 10 });
  });

  it("requires confirmation before changing an existing product category", async () => {
    runOfflineMock.mockResolvedValue({ status: "synced", result: { id: "pack-1" } });
    render(<StockView data={packData} role="owner" onRefresh={vi.fn()} />);
    fireEvent.click(screen.getByRole("button", { name: "Edit" }));
    const sheet = screen.getByTestId("sheet");
    fireEvent.click(within(sheet).getByRole("button", { name: /^Bottle/ }));
    const form = sheet.querySelector("form");
    if (!form) throw new Error("Product form was not rendered");
    fireEvent.change(screen.getByLabelText("Reason for changes"), {
      target: { value: "Replace the product type" },
    });

    fireEvent.submit(form);
    expect(await within(sheet).findByRole("alert")).toHaveTextContent(
      "Confirm that you have counted the replacement stock",
    );
    expect(runOfflineMock).not.toHaveBeenCalled();

    fireEvent.click(
      within(sheet).getByRole("checkbox", {
        name: /I have counted the replacement stock/,
      }),
    );
    fireEvent.submit(form);
    await waitFor(() => expect(runOfflineMock).toHaveBeenCalledOnce());
    expect(runOfflineMock.mock.calls[0]?.[2]).toMatchObject({
      category: "bottle",
      updateStock: true,
      initialStock: 0,
    });
  });

  it("keeps long pack labels in a responsive row without changing ordinary rows", () => {
    const matches = {
      ...packRow,
      name: "matches",
      size: 8,
      stock_ml: 50,
      unit: "Matches packet",
      sub_unit: "Match box",
      full_price: 60,
      shot_ml: 1,
      shot_price: 5,
    };
    const ordinary = {
      ...packRow,
      id: "bottle-1",
      name: "Chrome",
      size: 750,
      stock_ml: 750,
      full_price: 1000,
      goods: 0,
      product_type: "bottle",
    };
    const layoutData = { ...data, drinks: [matches, ordinary] } as unknown as Dashboard;
    render(<StockView data={layoutData} role="owner" onRefresh={vi.fn()} />);

    const productName = screen.getByText("matches", { selector: ".stock-name strong" });
    const packRowElement = productName.closest(".stock-row");
    expect(packRowElement).toHaveClass("stock-row-pack");
    expect(packRowElement).toHaveTextContent("KES 60 / Whole Matches packet · KES 5 / Match box");
    expect(packRowElement).toHaveTextContent("6 Matches packets + 2 Match boxes");

    const ordinaryName = screen.getByText("Chrome", { selector: ".stock-name strong" });
    expect(ordinaryName.closest(".stock-row")).not.toHaveClass("stock-row-pack");
  });

  it("lists unpriced pack items for repair without changing their stock", () => {
    render(<StockView data={packData} role="owner" onRefresh={vi.fn()} />);

    expect(screen.getByText("Needs a sellable price")).toBeInTheDocument();
    expect(screen.getByText("3 packs + 12 pieces · no sellable price")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Repair price" }));
    const sheet = screen.getByTestId("sheet");
    expect(within(sheet).getByLabelText("Pieces inside")).toHaveValue(20);
    fireEvent.click(within(sheet).getByRole("switch", { name: "Whole pack" }));
    expect(within(sheet).getByLabelText("Whole-pack price")).toBeInTheDocument();
  });

  it("saves portion food with opening stock, total paid, and selling sizes", async () => {
    runOfflineMock.mockResolvedValue({ status: "synced", result: { id: "food-1" } });
    render(<StockView data={data} role="owner" onRefresh={vi.fn()} />);
    const { sheet, form } = openFoodProductForm();
    fireEvent.change(screen.getByLabelText("Opening food stock portions"), {
      target: { value: "2.5" },
    });
    fireEvent.change(screen.getByLabelText("Total paid for opening food stock"), {
      target: { value: "500" },
    });
    fireEvent.change(screen.getByLabelText("Food size 1 name"), {
      target: { value: "Full portion" },
    });
    fireEvent.change(screen.getByLabelText("Food size 1 quantity"), {
      target: { value: "1" },
    });
    fireEvent.change(screen.getByLabelText("Food size 1 price"), {
      target: { value: "180" },
    });
    fireEvent.submit(form);

    await waitFor(() => expect(runOfflineMock).toHaveBeenCalledOnce());
    expect(runOfflineMock.mock.calls[0]?.[2]).toMatchObject({
      category: "food",
      foodMode: "portion",
      foodTotalCost: 500,
      initialStock: 2.5,
      size: 1,
      unit: "portion",
      cups: [{ label: "Full portion", ml: 1, price: 180 }],
      updateStock: true,
    });
    await waitFor(() => expect(screen.queryByTestId("sheet")).not.toBeInTheDocument());
    expect(sheet).not.toBeInTheDocument();
  });

  it("saves weight-at-sale food with a per-kg selling size", async () => {
    runOfflineMock.mockResolvedValue({ status: "synced", result: { id: "food-weight" } });
    render(<StockView data={data} role="owner" onRefresh={vi.fn()} />);
    const { form } = openFoodProductForm();
    fireEvent.click(screen.getByRole("button", { name: "By weight" }));
    fireEvent.click(screen.getByRole("switch", { name: "Enter weight at sale" }));
    fireEvent.change(screen.getByLabelText("Opening food stock kg"), {
      target: { value: "10" },
    });
    fireEvent.change(screen.getByLabelText("Total paid for opening food stock"), {
      target: { value: "1000" },
    });
    fireEvent.change(screen.getByLabelText("Food size 1 price"), {
      target: { value: "200" },
    });
    fireEvent.submit(form);

    await waitFor(() => expect(runOfflineMock).toHaveBeenCalledOnce());
    expect(runOfflineMock.mock.calls[0]?.[2]).toMatchObject({
      category: "food",
      foodMode: "weight",
      foodTotalCost: 1000,
      initialStock: 10,
      unit: "kg",
      cups: [{ label: "Per kg", ml: 1, price: 200, customWeight: true }],
    });
  });
});
