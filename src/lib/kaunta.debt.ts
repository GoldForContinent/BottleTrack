export type LegacyDebtItem = {
  description: string;
  quantity: number;
  /** Amount charged for one unit of this book entry. */
  amount: number;
};

export type LegacyDebtItemDraft = {
  description: string;
  quantity: string;
  amount: string;
};

export function blankLegacyDebtItem(): LegacyDebtItemDraft {
  return { description: "", quantity: "1", amount: "" };
}

/** Convert the form's string fields into validated numeric book entries. */
export function normalizeLegacyDebtItems(drafts: readonly LegacyDebtItemDraft[]): LegacyDebtItem[] {
  if (drafts.length === 0) throw new Error("Add at least one book entry.");
  if (drafts.length > 50) throw new Error("Add no more than 50 book entries at a time.");

  return drafts.map((draft, index) => {
    const description = draft.description.trim();
    const quantity = Number(draft.quantity);
    const amount = Number(draft.amount);
    if (!description) throw new Error(`Enter a description for book entry ${index + 1}.`);
    if (description.length > 120) {
      throw new Error(`Book entry ${index + 1} description is too long.`);
    }
    if (!Number.isInteger(quantity) || quantity <= 0 || quantity > 1_000_000) {
      throw new Error(`Enter a valid quantity for book entry ${index + 1}.`);
    }
    if (!Number.isInteger(amount) || amount <= 0 || amount > 100_000_000) {
      throw new Error(`Enter a valid amount for book entry ${index + 1}.`);
    }
    return { description, quantity, amount };
  });
}

export function legacyDebtTotal(items: readonly LegacyDebtItem[]): number {
  return items.reduce((total, item) => total + item.quantity * item.amount, 0);
}

/** Read the structured details stored on a legacy debt sale. */
export function parseLegacyDebtItems(value: unknown): LegacyDebtItem[] {
  let candidate = value;
  if (typeof value === "string") {
    try {
      candidate = JSON.parse(value) as unknown;
    } catch {
      return [];
    }
  }
  if (!Array.isArray(candidate) || candidate.length > 50) return [];

  return candidate.flatMap((entry): LegacyDebtItem[] => {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) return [];
    const record = entry as Record<string, unknown>;
    if (
      typeof record["description"] !== "string" ||
      typeof record["quantity"] !== "number" ||
      typeof record["amount"] !== "number"
    ) {
      return [];
    }
    const description = record["description"].trim();
    const quantity = record["quantity"];
    const amount = record["amount"];
    if (
      !description ||
      description.length > 120 ||
      !Number.isInteger(quantity) ||
      quantity <= 0 ||
      quantity > 1_000_000 ||
      !Number.isInteger(amount) ||
      amount <= 0 ||
      amount > 100_000_000
    ) {
      return [];
    }
    return [{ description, quantity, amount }];
  });
}
