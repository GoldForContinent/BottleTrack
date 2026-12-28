export const MONEY_CATEGORIES = [
  "Sales",
  "Debt paid",
  "Cash added",
  "Refunds",
  "Stock bought",
  "Owner took",
  "Staff lunch",
  "Transport",
  "Other expense",
  "M-Pesa charges",
  "Moved between cash and M-Pesa",
  "Shortage",
  "Surplus",
  "Wages",
  "Rent",
  "Bills",
  "Licences",
  "Repairs",
  "Tax",
  "Loan interest",
  "Loan repayment",
  "Equipment bought",
  "Stock loss",
] as const;

export const OWNER_MONEY_CATEGORIES = [
  "Cash added",
  "Staff lunch",
  "Transport",
  "Other expense",
  "M-Pesa charges",
  "Moved between cash and M-Pesa",
  "Owner took",
  "Wages",
  "Rent",
  "Bills",
  "Licences",
  "Repairs",
  "Tax",
  "Loan interest",
  "Loan repayment",
  "Equipment bought",
  "Shortage",
  "Surplus",
  "Stock loss",
] as const;

export type MoneyCategory = (typeof MONEY_CATEGORIES)[number];
export type OwnerMoneyCategory = (typeof OWNER_MONEY_CATEGORIES)[number];
export type MoneyAccount = "cash" | "mpesa";

export type MoneyCategoryTotal = {
  in: number;
  out: number;
  net: number;
};

export type MoneyStatementEntry = {
  id: number;
  account: MoneyAccount;
  effect: number;
  original_account: MoneyAccount;
  counter_account: MoneyAccount | null;
  original_amount: number;
  category: MoneyCategory;
  note: string;
  reason: string;
  user_id: string;
  user_name: string;
  shift_id: string | null;
  occurred_at: number;
  synced_at: number;
  source_type: string;
  source_id: string;
  operation_id: string | null;
  reverses_id: number | null;
  owner_flagged: boolean;
  frequency?: "once" | "monthly";
};

export type MoneyAccountStatement = {
  opening: number;
  in: number;
  out: number;
  balance: number;
  categories: Partial<Record<MoneyCategory, MoneyCategoryTotal>>;
  entries: MoneyStatementEntry[];
};

export type MoneyStatement =
  | {
      bar_id: string;
      cutover_required: true;
    }
  | {
      bar_id: string;
      cutover_at: number;
      before_cutover: true;
      from: number;
      until: number;
    }
  | {
      bar_id: string;
      cutover_at: number;
      from: number;
      until: number;
      clamped_from: boolean;
      cutover: {
        cash: number;
        mpesa: number;
        counted_by: string;
        note: string;
      };
      cash: MoneyAccountStatement;
      mpesa: MoneyAccountStatement;
    };
