export type Json =
  | string
  | number
  | boolean
  | null
  | { [key: string]: Json | undefined }
  | Json[]

export type Database = {
  // Allows to automatically instantiate createClient with right options
  // instead of createClient<Database, { PostgrestVersion: 'XX' }>(URL, KEY)
  __InternalSupabase: {
    PostgrestVersion: "17.1"
  }
  public: {
    Tables: {
      announcements: {
        Row: {
          active: boolean
          bar_id: string | null
          body: string
          created_at: number
          id: string
          posted_by: string
        }
        Insert: {
          active?: boolean
          bar_id?: string | null
          body: string
          created_at?: number
          id?: string
          posted_by?: string
        }
        Update: {
          active?: boolean
          bar_id?: string | null
          body?: string
          created_at?: number
          id?: string
          posted_by?: string
        }
        Relationships: [
          {
            foreignKeyName: "announcements_bar_id_fkey"
            columns: ["bar_id"]
            isOneToOne: false
            referencedRelation: "bars"
            referencedColumns: ["id"]
          },
        ]
      }
      bar_meta: {
        Row: {
          bar_id: string
          last_sync: number | null
          open: number | null
        }
        Insert: {
          bar_id: string
          last_sync?: number | null
          open?: number | null
        }
        Update: {
          bar_id?: string
          last_sync?: number | null
          open?: number | null
        }
        Relationships: [
          {
            foreignKeyName: "bar_meta_bar_id_fkey"
            columns: ["bar_id"]
            isOneToOne: true
            referencedRelation: "bars"
            referencedColumns: ["id"]
          },
        ]
      }
      bar_money_cutover: {
        Row: {
          bar_id: string
          cutover_at: number
          cash_opening: number
          mpesa_opening: number
          counted_by: string
          note: string
          created_at: number
        }
        Insert: {
          bar_id: string
          cutover_at: number
          cash_opening: number
          mpesa_opening: number
          counted_by: string
          note?: string
          created_at?: number
        }
        Update: {
          bar_id?: string
          cutover_at?: number
          cash_opening?: number
          mpesa_opening?: number
          counted_by?: string
          note?: string
          created_at?: number
        }
        Relationships: [
          {
            foreignKeyName: "bar_money_cutover_bar_id_fkey"
            columns: ["bar_id"]
            isOneToOne: true
            referencedRelation: "bars"
            referencedColumns: ["id"]
          },
        ]
      }
      bars: {
        Row: {
          created_at: number
          id: string
          join_code: string
          name: string
          owner_id: string | null
          owner_source_user_id: string | null
          slug: string
          source_id: string | null
          staff_failed_attempts: number
          staff_locked_until: number | null
        }
        Insert: {
          created_at?: number
          id?: string
          join_code: string
          name: string
          owner_id?: string | null
          owner_source_user_id?: string | null
          slug: string
          source_id?: string | null
          staff_failed_attempts?: number
          staff_locked_until?: number | null
        }
        Update: {
          created_at?: number
          id?: string
          join_code?: string
          name?: string
          owner_id?: string | null
          owner_source_user_id?: string | null
          slug?: string
          source_id?: string | null
          staff_failed_attempts?: number
          staff_locked_until?: number | null
        }
        Relationships: []
      }
      changes: {
        Row: {
          bar_id: string
          created_at: number
          oid: string | null
          payload: Json
          seq: number
          type: string
          uid: string
          uname: string
        }
        Insert: {
          bar_id: string
          created_at?: number
          oid?: string | null
          payload?: Json
          seq?: number
          type: string
          uid?: string
          uname?: string
        }
        Update: {
          bar_id?: string
          created_at?: number
          oid?: string | null
          payload?: Json
          seq?: number
          type?: string
          uid?: string
          uname?: string
        }
        Relationships: [
          {
            foreignKeyName: "changes_bar_id_fkey"
            columns: ["bar_id"]
            isOneToOne: false
            referencedRelation: "bars"
            referencedColumns: ["id"]
          },
        ]
      }
      debts: {
        Row: {
          amount: number
          bar_id: string
          first_at: number | null
          last_at: number | null
          name: string
          phone: string | null
        }
        Insert: {
          amount?: number
          bar_id: string
          first_at?: number | null
          last_at?: number | null
          name: string
          phone?: string | null
        }
        Update: {
          amount?: number
          bar_id?: string
          first_at?: number | null
          last_at?: number | null
          name?: string
          phone?: string | null
        }
        Relationships: [
          {
            foreignKeyName: "debts_bar_id_fkey"
            columns: ["bar_id"]
            isOneToOne: false
            referencedRelation: "bars"
            referencedColumns: ["id"]
          },
        ]
      }
      debt_balance_snapshots: {
        Row: {
          amount: number
          bar_id: string
          created_at: number
          customer_name: string
          dedupe_key: string
          entry_id: number | null
          id: number
          snapshot_at: number
        }
        Insert: {
          amount: number
          bar_id: string
          created_at: number
          customer_name: string
          dedupe_key: string
          entry_id?: number | null
          id?: number
          snapshot_at: number
        }
        Update: {
          amount?: number
          bar_id?: string
          created_at?: number
          customer_name?: string
          dedupe_key?: string
          entry_id?: number | null
          id?: number
          snapshot_at?: number
        }
        Relationships: [
          {
            foreignKeyName: "debt_balance_snapshots_bar_id_fkey"
            columns: ["bar_id"]
            isOneToOne: false
            referencedRelation: "bars"
            referencedColumns: ["id"]
          },
        ]
      }
      debt_entries: {
        Row: {
          amount: number
          bar_id: string
          customer_name: string
          history_details: Json | null
          id: number
          kind: string
          legacy_items: Json | null
          method: string
          note: string
          operation_id: string | null
          sale_id: number | null
          shift_id: string | null
          staff: string
          synced_at: number | null
          t: number
          uid: string
        }
        Insert: {
          amount: number
          bar_id: string
          customer_name: string
          history_details?: Json | null
          id?: number
          kind: string
          legacy_items?: Json | null
          method?: string
          note?: string
          operation_id?: string | null
          sale_id?: number | null
          shift_id?: string | null
          staff?: string
          synced_at?: number | null
          t: number
          uid?: string
        }
        Update: {
          amount?: number
          bar_id?: string
          customer_name?: string
          history_details?: Json | null
          id?: number
          kind?: string
          legacy_items?: Json | null
          method?: string
          note?: string
          operation_id?: string | null
          sale_id?: number | null
          shift_id?: string | null
          staff?: string
          synced_at?: number | null
          t?: number
          uid?: string
        }
        Relationships: [
          {
            foreignKeyName: "debt_entries_bar_id_fkey"
            columns: ["bar_id"]
            isOneToOne: false
            referencedRelation: "bars"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "debt_entries_sale_id_fkey"
            columns: ["sale_id"]
            isOneToOne: false
            referencedRelation: "sales"
            referencedColumns: ["id"]
          },
        ]
      }
      drinks: {
        Row: {
          bar_id: string
          barrel_ml: number
          barrels: number
          cost: number
          cups: Json
          divisible: number
          food_mode: string | null
          food_unit_cost: number | null
          food_kind?: string | null
          food_settings?: Json
          food_operation_id?: string | null
          full_price: number
          goods: number
          half_price: number
          id: string
          keg: number
          name: string
          open: number
          product_type: string | null
          quarter_price: number
          shot_ml: number
          shot_price: number
          size: number
          sold_ml: number
          stock_ml: number
          sub_unit: string
          unit: string
        }
        Insert: {
          bar_id: string
          barrel_ml?: number
          barrels?: number
          cost?: number
          cups?: Json
          divisible?: number
          food_mode?: string | null
          food_unit_cost?: number | null
          food_kind?: string | null
          food_settings?: Json
          food_operation_id?: string | null
          full_price?: number
          goods?: number
          half_price?: number
          id?: string
          keg?: number
          name: string
          open?: number
          product_type?: string | null
          quarter_price?: number
          shot_ml?: number
          shot_price?: number
          size?: number
          sold_ml?: number
          stock_ml?: number
          sub_unit?: string
          unit?: string
        }
        Update: {
          bar_id?: string
          barrel_ml?: number
          barrels?: number
          cost?: number
          cups?: Json
          divisible?: number
          food_mode?: string | null
          food_unit_cost?: number | null
          food_kind?: string | null
          food_settings?: Json
          food_operation_id?: string | null
          full_price?: number
          goods?: number
          half_price?: number
          id?: string
          keg?: number
          name?: string
          open?: number
          product_type?: string | null
          quarter_price?: number
          shot_ml?: number
          shot_price?: number
          size?: number
          sold_ml?: number
          stock_ml?: number
          sub_unit?: string
          unit?: string
        }
        Relationships: [
          {
            foreignKeyName: "drinks_bar_id_fkey"
            columns: ["bar_id"]
            isOneToOne: false
            referencedRelation: "bars"
            referencedColumns: ["id"]
          },
        ]
      }
      legacy_users: {
        Row: {
          claimed_at: number | null
          claimed_user_id: string | null
          email: string
          full_name: string
          phone: string
          source_bar_id: string | null
          source_role: string
          source_user_id: string
        }
        Insert: {
          claimed_at?: number | null
          claimed_user_id?: string | null
          email: string
          full_name?: string
          phone?: string
          source_bar_id?: string | null
          source_role: string
          source_user_id: string
        }
        Update: {
          claimed_at?: number | null
          claimed_user_id?: string | null
          email?: string
          full_name?: string
          phone?: string
          source_bar_id?: string | null
          source_role?: string
          source_user_id?: string
        }
        Relationships: []
      }
      payments: {
        Row: {
          amount: number
          bar_id: string
          checkout_id: string | null
          created_at: number
          id: string
          mpesa_ref: string | null
          period_end: number | null
          period_start: number | null
          phone: string | null
          status: string
          verified_by: string | null
        }
        Insert: {
          amount: number
          bar_id: string
          checkout_id?: string | null
          created_at?: number
          id?: string
          mpesa_ref?: string | null
          period_end?: number | null
          period_start?: number | null
          phone?: string | null
          status?: string
          verified_by?: string | null
        }
        Update: {
          amount?: number
          bar_id?: string
          checkout_id?: string | null
          created_at?: number
          id?: string
          mpesa_ref?: string | null
          period_end?: number | null
          period_start?: number | null
          phone?: string | null
          status?: string
          verified_by?: string | null
        }
        Relationships: [
          {
            foreignKeyName: "payments_bar_id_fkey"
            columns: ["bar_id"]
            isOneToOne: false
            referencedRelation: "bars"
            referencedColumns: ["id"]
          },
        ]
      }
      profiles: {
        Row: {
          bar_id: string | null
          created_at: number
          email: string
          full_name: string
          id: string
          phone: string
          source_user_id: string | null
          staff_claim_attempts: number
          staff_claim_locked_until: number | null
          updated_at: number
        }
        Insert: {
          bar_id?: string | null
          created_at?: number
          email?: string
          full_name?: string
          id: string
          phone?: string
          source_user_id?: string | null
          staff_claim_attempts?: number
          staff_claim_locked_until?: number | null
          updated_at?: number
        }
        Update: {
          bar_id?: string | null
          created_at?: number
          email?: string
          full_name?: string
          id?: string
          phone?: string
          source_user_id?: string | null
          staff_claim_attempts?: number
          staff_claim_locked_until?: number | null
          updated_at?: number
        }
        Relationships: [
          {
            foreignKeyName: "profiles_bar_id_fkey"
            columns: ["bar_id"]
            isOneToOne: false
            referencedRelation: "bars"
            referencedColumns: ["id"]
          },
        ]
      }
      money_entries: {
        Row: {
          id: number
          bar_id: string
          account: string
          counter_account: string | null
          amount: number
          category: string
          note: string
          reason: string
          user_id: string
          user_name: string
          shift_id: string | null
          occurred_at: number
          synced_at: number
          source_type: string
          source_id: string
          operation_id: string | null
          reverses_id: number | null
          owner_flagged: boolean
          created_at: number
        }
        Insert: {
          id?: number
          bar_id: string
          account: string
          counter_account?: string | null
          amount: number
          category: string
          note?: string
          reason?: string
          user_id?: string
          user_name?: string
          shift_id?: string | null
          occurred_at: number
          synced_at?: number
          source_type: string
          source_id: string
          operation_id?: string | null
          reverses_id?: number | null
          owner_flagged?: boolean
          created_at?: number
        }
        Update: never
        Relationships: [
          {
            foreignKeyName: "money_entries_bar_id_fkey"
            columns: ["bar_id"]
            isOneToOne: false
            referencedRelation: "bars"
            referencedColumns: ["id"]
          },
        ]
      }
      money_entry_details: {
        Row: {
          created_at: number
          entry_id: number
          frequency: string
        }
        Insert: {
          created_at?: number
          entry_id: number
          frequency?: string
        }
        Update: {
          created_at?: number
          entry_id?: number
          frequency?: string
        }
        Relationships: [
          {
            foreignKeyName: "money_entry_details_entry_id_fkey"
            columns: ["entry_id"]
            isOneToOne: true
            referencedRelation: "money_entries"
            referencedColumns: ["id"]
          },
        ]
      }
      regs: {
        Row: {
          bar_id: string
          cnt: number
          name: string
        }
        Insert: {
          bar_id: string
          cnt?: number
          name: string
        }
        Update: {
          bar_id?: string
          cnt?: number
          name?: string
        }
        Relationships: [
          {
            foreignKeyName: "regs_bar_id_fkey"
            columns: ["bar_id"]
            isOneToOne: false
            referencedRelation: "bars"
            referencedColumns: ["id"]
          },
        ]
      }
      restocks: {
        Row: {
          bar_id: string
          drink: string
          funding_amount: number
          funding_method: string
          id: string
          note: string
          operation_id: string | null
          paid_cost: number
          paid_from_drawer: boolean
          qty: number
          staff: string
          shift_id: string | null
          supplier: string
          synced_at: number | null
          t: number
          total_cost: number | null
          uid: string
          unit_cost: number | null
        }
        Insert: {
          bar_id: string
          drink: string
          funding_amount?: number
          funding_method?: string
          id?: string
          note?: string
          operation_id?: string | null
          paid_cost?: number
          paid_from_drawer?: boolean
          qty: number
          staff?: string
          shift_id?: string | null
          supplier?: string
          synced_at?: number | null
          t: number
          total_cost?: number | null
          uid?: string
          unit_cost?: number | null
        }
        Update: {
          bar_id?: string
          drink?: string
          funding_amount?: number
          funding_method?: string
          id?: string
          note?: string
          operation_id?: string | null
          paid_cost?: number
          paid_from_drawer?: boolean
          qty?: number
          staff?: string
          shift_id?: string | null
          supplier?: string
          synced_at?: number | null
          t?: number
          total_cost?: number | null
          uid?: string
          unit_cost?: number | null
        }
        Relationships: [
          {
            foreignKeyName: "restocks_bar_id_fkey"
            columns: ["bar_id"]
            isOneToOne: false
            referencedRelation: "bars"
            referencedColumns: ["id"]
          },
        ]
      }
      sales: {
        Row: {
          bar_id: string
          cost_per_unit: number | null
          drink: string
          id: number
          legacy_items: Json | null
          note: string
          operation_id: string | null
          owner_flagged: boolean
          food_batch_id: string | null
          food_item: string | null
          food_sale_kind: string | null
          food_weight_kg: number | null
          food_expected_weight_kg: number | null
          food_price_per_kg: number | null
          food_expected_price: number | null
          food_price_warning: boolean
          food_meal_type: string | null
          pay: string
          pour_ml: number | null
          price: number
          qty: number
          reverses_id: number | null
          round: string
          shift_id: string | null
          size: string
          staff: string
          synced_at: number | null
          t: number
          uid: string
          who: string
        }
        Insert: {
          bar_id: string
          cost_per_unit?: number | null
          drink: string
          id?: number
          legacy_items?: Json | null
          note?: string
          operation_id?: string | null
          owner_flagged?: boolean
          food_batch_id?: string | null
          food_item?: string | null
          food_sale_kind?: string | null
          food_weight_kg?: number | null
          food_expected_weight_kg?: number | null
          food_price_per_kg?: number | null
          food_expected_price?: number | null
          food_price_warning?: boolean
          food_meal_type?: string | null
          pay: string
          pour_ml?: number | null
          price: number
          qty?: number
          reverses_id?: number | null
          round?: string
          shift_id?: string | null
          size?: string
          staff?: string
          synced_at?: number | null
          t: number
          uid?: string
          who?: string
        }
        Update: {
          bar_id?: string
          cost_per_unit?: number | null
          drink?: string
          id?: number
          legacy_items?: Json | null
          note?: string
          operation_id?: string | null
          owner_flagged?: boolean
          food_batch_id?: string | null
          food_item?: string | null
          food_sale_kind?: string | null
          food_weight_kg?: number | null
          food_expected_weight_kg?: number | null
          food_price_per_kg?: number | null
          food_expected_price?: number | null
          food_price_warning?: boolean
          food_meal_type?: string | null
          pay?: string
          pour_ml?: number | null
          price?: number
          qty?: number
          reverses_id?: number | null
          round?: string
          shift_id?: string | null
          size?: string
          staff?: string
          synced_at?: number | null
          t?: number
          uid?: string
          who?: string
        }
        Relationships: [
          {
            foreignKeyName: "sales_bar_id_fkey"
            columns: ["bar_id"]
            isOneToOne: false
            referencedRelation: "bars"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "sales_reverses_id_fkey"
            columns: ["reverses_id"]
            isOneToOne: false
            referencedRelation: "sales"
            referencedColumns: ["id"]
          },
        ]
      }
      shifts: {
        Row: {
          bar_id: string
          close_at: number | null
          close_cash: number | null
          close_counts: Json | null
          close_deni: number | null
          close_mpesa: number | null
          id: string
          open_at: number
          open_cash: number | null
          open_counted_at: number | null
          open_debt: number | null
          open_float: number
          open_mpesa: number | null
          open_reason: string
          count_revision: number
          user_id: string
          user_name: string
        }
        Insert: {
          bar_id: string
          close_at?: number | null
          close_cash?: number | null
          close_counts?: Json | null
          close_deni?: number | null
          close_mpesa?: number | null
          id?: string
          open_at: number
          open_cash?: number | null
          open_counted_at?: number | null
          open_debt?: number | null
          open_float?: number
          open_mpesa?: number | null
          open_reason?: string
          count_revision?: number
          user_id?: string
          user_name?: string
        }
        Update: {
          bar_id?: string
          close_at?: number | null
          close_cash?: number | null
          close_counts?: Json | null
          close_deni?: number | null
          close_mpesa?: number | null
          id?: string
          open_at?: number
          open_cash?: number | null
          open_counted_at?: number | null
          open_debt?: number | null
          open_float?: number
          open_mpesa?: number | null
          open_reason?: string
          count_revision?: number
          user_id?: string
          user_name?: string
        }
        Relationships: [
          {
            foreignKeyName: "shifts_bar_id_fkey"
            columns: ["bar_id"]
            isOneToOne: false
            referencedRelation: "bars"
            referencedColumns: ["id"]
          },
        ]
      }
      staff_roster: {
        Row: {
          auth_user_id: string | null
          bar_id: string
          created_at: number
          full_name: string
          id: string
          passcode_plain: string | null
          phone: string
          source_user_id: string | null
        }
        Insert: {
          auth_user_id?: string | null
          bar_id: string
          created_at?: number
          full_name: string
          id?: string
          passcode_plain?: string | null
          phone?: string
          source_user_id?: string | null
        }
        Update: {
          auth_user_id?: string | null
          bar_id?: string
          created_at?: number
          full_name?: string
          id?: string
          passcode_plain?: string | null
          phone?: string
          source_user_id?: string | null
        }
        Relationships: [
          {
            foreignKeyName: "staff_roster_bar_id_fkey"
            columns: ["bar_id"]
            isOneToOne: false
            referencedRelation: "bars"
            referencedColumns: ["id"]
          },
        ]
      }
      staff_passcodes: {
        Row: {
          attempts: number
          locked_until: number | null
          passcode_hash: string
          staff_id: string
          updated_at: number
        }
        Insert: {
          attempts?: number
          locked_until?: number | null
          passcode_hash: string
          staff_id: string
          updated_at?: number
        }
        Update: {
          attempts?: number
          locked_until?: number | null
          passcode_hash?: string
          staff_id?: string
          updated_at?: number
        }
        Relationships: [
          {
            foreignKeyName: "staff_passcodes_staff_id_fkey"
            columns: ["staff_id"]
            isOneToOne: true
            referencedRelation: "staff_roster"
            referencedColumns: ["id"]
          },
        ]
      }
      stocktakes: {
        Row: {
          bar_id: string
          by_name: string
          by_user: string
          counts: Json
          created_at: number
          id: string
          note: string
          t: number
          totals: Json
        }
        Insert: {
          bar_id: string
          by_name?: string
          by_user?: string
          counts?: Json
          created_at?: number
          id?: string
          note?: string
          t: number
          totals?: Json
        }
        Update: {
          bar_id?: string
          by_name?: string
          by_user?: string
          counts?: Json
          created_at?: number
          id?: string
          note?: string
          t?: number
          totals?: Json
        }
        Relationships: [
          {
            foreignKeyName: "stocktakes_bar_id_fkey"
            columns: ["bar_id"]
            isOneToOne: false
            referencedRelation: "bars"
            referencedColumns: ["id"]
          },
        ]
      }
      stock_value_snapshots: {
        Row: {
          bar_id: string
          created_at: number
          dedupe_key: string
          id: number
          product_id: string
          product_name: string
          product_snapshot: Json
          snapshot_at: number
          stock_ml: number
          unit_cost: number | null
        }
        Insert: {
          bar_id: string
          created_at: number
          dedupe_key: string
          id?: number
          product_id: string
          product_name?: string
          product_snapshot?: Json
          snapshot_at: number
          stock_ml: number
          unit_cost?: number | null
        }
        Update: {
          bar_id?: string
          created_at?: number
          dedupe_key?: string
          id?: number
          product_id?: string
          product_name?: string
          product_snapshot?: Json
          snapshot_at?: number
          stock_ml?: number
          unit_cost?: number | null
        }
        Relationships: [
          {
            foreignKeyName: "stock_value_snapshots_bar_id_fkey"
            columns: ["bar_id"]
            isOneToOne: false
            referencedRelation: "bars"
            referencedColumns: ["id"]
          },
        ]
      }
      subscriptions: {
        Row: {
          bar_id: string
          current_period_end: number | null
          pay_mode: string
          plan: string
          price_cents: number
          status: string
          trial_ends_at: number | null
          updated_at: number
        }
        Insert: {
          bar_id: string
          current_period_end?: number | null
          pay_mode?: string
          plan?: string
          price_cents?: number
          status?: string
          trial_ends_at?: number | null
          updated_at?: number
        }
        Update: {
          bar_id?: string
          current_period_end?: number | null
          pay_mode?: string
          plan?: string
          price_cents?: number
          status?: string
          trial_ends_at?: number | null
          updated_at?: number
        }
        Relationships: [
          {
            foreignKeyName: "subscriptions_bar_id_fkey"
            columns: ["bar_id"]
            isOneToOne: true
            referencedRelation: "bars"
            referencedColumns: ["id"]
          },
        ]
      }
      user_roles: {
        Row: {
          created_at: number
          role: string
          user_id: string
        }
        Insert: {
          created_at?: number
          role: string
          user_id: string
        }
        Update: {
          created_at?: number
          role?: string
          user_id?: string
        }
        Relationships: []
      }
      waste: {
        Row: {
          bar_id: string
          cost_snapshot: Json | null
          drink: string
          id: string
          note: string
          qty: number
          reason: string
          t: number
          unit_cost: number | null
        }
        Insert: {
          bar_id: string
          cost_snapshot?: Json | null
          drink: string
          id?: string
          note?: string
          qty: number
          reason?: string
          t: number
          unit_cost?: number | null
        }
        Update: {
          bar_id?: string
          cost_snapshot?: Json | null
          drink?: string
          id?: string
          note?: string
          qty?: number
          reason?: string
          t?: number
          unit_cost?: number | null
        }
        Relationships: [
          {
            foreignKeyName: "waste_bar_id_fkey"
            columns: ["bar_id"]
            isOneToOne: false
            referencedRelation: "bars"
            referencedColumns: ["id"]
          },
        ]
      }
    }
    Views: {
      [_ in never]: never
    }
    Functions: {
      get_owner_money_report_source: {
        Args: {
          p_as_of: number
          p_bar_id: string
          p_from: number
          p_previous_from: number
          p_previous_until: number
          p_until: number
        }
        Returns: Json
      }
      record_owner_money: {
        Args: {
          p_account: string
          p_amount: number
          p_category: string
          p_counter_account?: string | null
          p_frequency?: string
          p_note?: string
          p_occurred_at?: number | null
          p_operation_id?: string
          p_shift_id?: string | null
          p_synced_at?: number | null
        }
        Returns: Json
      }
      append_money_entry: {
        Args: {
          p_bar_id: string
          p_account: string
          p_amount: number
          p_category: string
          p_occurred_at: number
          p_source_type: string
          p_source_id: string
          p_counter_account?: string | null
          p_note?: string
          p_reason?: string
          p_user_id?: string
          p_user_name?: string
          p_shift_id?: string | null
          p_synced_at?: number | null
          p_operation_id?: string | null
          p_reverses_id?: number | null
          p_owner_flagged?: boolean
        }
        Returns: number
      }
      get_bar_handover: { Args: never; Returns: Json }
      get_bar_shifts: { Args: never; Returns: Json }
      get_money_statement: {
        Args: { p_bar_id: string; p_from: number; p_until: number }
        Returns: Json
      }
      set_money_cutover: {
        Args: {
          p_cutover_at: number
          p_cash_opening: number
          p_mpesa_opening: number
          p_note?: string
        }
        Returns: Json
      }
      adjust_customer_debt: {
        Args: { p_action: string; p_amount: number; p_method?: string; p_name: string }
        Returns: Json
      }
      adjust_customer_debt_timed: {
        Args: {
          p_action: string
          p_amount: number
          p_method?: string
          p_name: string
          p_oid?: string
          p_occurred_at?: number | null
          p_synced_at?: number | null
          p_shift_id?: string | null
        }
        Returns: Json
      }
      adjust_legacy_debt_timed: {
        Args: {
          p_items: Json
          p_name: string
          p_oid?: string
          p_occurred_at?: number | null
          p_synced_at?: number | null
          p_shift_id?: string | null
        }
        Returns: Json
      }
      record_money: {
        Args: {
          p_account: string
          p_amount: number
          p_category: string
          p_counter_account?: string | null
          p_note?: string
          p_occurred_at?: number | null
          p_operation_id?: string
          p_shift_id?: string | null
          p_synced_at?: number | null
        }
        Returns: Json
      }
      set_debt_phone: {
        Args: { p_name: string; p_phone: string }
        Returns: Json
      }
      admin_set_subscription: {
        Args: {
          p_action: string
          p_bar_id: string
          p_days?: number
          p_price_ksh?: number
        }
        Returns: Json
      }
      apply_mpesa_callback: {
        Args: {
          p_amount: number
          p_checkout_id: string
          p_phone: string
          p_receipt: string
          p_result_code: number
        }
        Returns: Json
      }
      can_access_bar: { Args: { _bar_id: string }; Returns: boolean }
      change_subscription_plan: {
        Args: { p_pay_mode: string; p_plan: string }
        Returns: Json
      }
      claim_legacy_account: { Args: never; Returns: Json }
      claim_staff_account: {
        Args: { p_join_code: string; p_name: string; p_phone: string }
        Returns: Json
      }
      confirm_manual_payment: { Args: { p_ref: string }; Returns: Json }
      create_bar_account: {
        Args: { p_name: string; p_pay_mode?: string; p_plan?: string }
        Returns: Json
      }
      has_role: { Args: { _role: string; _user_id: string }; Returns: boolean }
      is_admin: { Args: never; Returns: boolean }
      is_bar_owner: { Args: { _bar_id: string }; Returns: boolean }
      manage_barrel_stock: {
        Args: { p_action: string; p_drink_id: string; p_quantity?: number }
        Returns: Json
      }
      record_owner_cash_take: {
        Args: { p_amount: number; p_note?: string; p_oid?: string }
        Returns: Json
      }
      record_owner_cash_take_timed: {
        Args: {
          p_amount: number
          p_note?: string
          p_oid?: string
          p_occurred_at?: number | null
          p_shift_id?: string | null
          p_synced_at?: number | null
        }
        Returns: Json
      }
      record_restock: {
        Args: {
          p_drink: string
          p_note?: string
          p_oid?: string
          p_paid_cost?: number
          p_paid_from_drawer?: boolean
          p_qty: number
          p_supplier?: string
          p_unit_cost?: number
        }
        Returns: Json
      }
      record_restock_funded: {
        Args: {
          p_amount?: number
          p_drink: string
          p_funding?: string
          p_note?: string
          p_oid?: string
          p_occurred_at?: number | null
          p_qty: number
          p_shift_id?: string | null
          p_supplier?: string
          p_synced_at?: number | null
          p_unit_cost?: number | null
        }
        Returns: Json
      }
      record_food_restock_funded: {
        Args: {
          p_amount?: number
          p_drink: string
          p_funding?: string
          p_note?: string
          p_oid?: string
          p_occurred_at?: number | null
          p_qty: number
          p_shift_id?: string | null
          p_supplier?: string
          p_synced_at?: number | null
          p_total_cost?: number
        }
        Returns: Json
      }
      record_return: { Args: { p_sale_id: number }; Returns: Json }
      record_return_timed: {
        Args: {
          p_sale_id: number
          p_reason?: string
          p_approved_by?: string
          p_oid?: string
          p_occurred_at?: number | null
          p_synced_at?: number | null
          p_shift_id?: string | null
        }
        Returns: Json
      }
      record_sale: {
        Args: {
          p_drink: string
          p_oid?: string
          p_pay: string
          p_phone?: string
          p_qty: number
          p_round?: string
          p_size: string
          p_who?: string
        }
        Returns: Json
      }
      run_bar_operation: {
        Args: {
          p_operation_id: string
          p_payload: Json
          p_type: string
        }
        Returns: Json
      }
      record_sale_timed: {
        Args: {
          p_drink: string
          p_oid?: string
          p_occurred_at?: number | null
          p_pay: string
          p_phone?: string
          p_qty: number
          p_round?: string
          p_shift_id?: string | null
          p_size: string
          p_synced_at?: number | null
          p_who?: string
        }
        Returns: Json
      }
      record_food_sale_timed: {
        Args: {
          p_drink: string
          p_oid?: string
          p_occurred_at?: number | null
          p_pay: string
          p_phone?: string
          p_qty: number
          p_round?: string
          p_shift_id?: string | null
          p_size: string
          p_synced_at?: number | null
          p_who?: string
          p_weight?: number | null
        }
        Returns: Json
      }
      record_shift: {
        Args: {
          p_action: string
          p_cash?: number
          p_counts?: Json
          p_debt?: number
          p_id?: string
          p_mpesa?: number
        }
        Returns: Json
      }
      record_waste: {
        Args: {
          p_drink: string
          p_note?: string
          p_oid?: string
          p_qty: number
          p_reason?: string
        }
        Returns: Json
      }
      regenerate_bar_join_code: { Args: never; Returns: Json }
      register_stk_payment: {
        Args: { p_checkout_id: string; p_phone: string }
        Returns: Json
      }
      save_return: {
        Args: { p_approved_by?: string; p_reason: string; p_sale_id: number }
        Returns: Json
      }
      save_return_timed: {
        Args: {
          p_sale_id: number
          p_reason?: string
          p_approved_by?: string
          p_oid?: string
          p_occurred_at?: number | null
          p_synced_at?: number | null
          p_shift_id?: string | null
        }
        Returns: Json
      }
      save_stocktake: {
        Args: { p_counts: Json; p_note?: string; p_set_shelf?: boolean }
        Returns: Json
      }
      shift_count_revisions_for_shift: {
        Args: { p_shift_id: string }
        Returns: Json
      }
      shift_expected_totals: {
        Args: { p_shift_id: string }
        Returns: {
          expected_cash: number
          expected_deni: number
          expected_mpesa: number
          expected_owner: number
          owner_cash: number
          till_restocks: number
        }
      }
      shift_lock: { Args: { p_shift_id: string }; Returns: Json }
      shift_unlock: { Args: { p_shift_id: string }; Returns: Json }
      start_new_business_day: { Args: never; Returns: Json }
      update_account_profile: {
        Args: { p_name: string; p_phone: string }
        Returns: Json
      }
      verify_shift_pin: { Args: { p_pin: string; p_shift_id: string }; Returns: boolean }
    }
    Enums: {
      [_ in never]: never
    }
    CompositeTypes: {
      [_ in never]: never
    }
  }
}

type DatabaseWithoutInternals = Omit<Database, "__InternalSupabase">

type DefaultSchema = DatabaseWithoutInternals[Extract<keyof Database, "public">]

export type Tables<
  DefaultSchemaTableNameOrOptions extends
    | keyof (DefaultSchema["Tables"] & DefaultSchema["Views"])
    | { schema: keyof DatabaseWithoutInternals },
  TableName extends (DefaultSchemaTableNameOrOptions extends {
    schema: keyof DatabaseWithoutInternals
  }
    ? keyof (DatabaseWithoutInternals[DefaultSchemaTableNameOrOptions["schema"]]["Tables"] &
        DatabaseWithoutInternals[DefaultSchemaTableNameOrOptions["schema"]]["Views"])
    : never) = never,
> = DefaultSchemaTableNameOrOptions extends {
  schema: keyof DatabaseWithoutInternals
}
  ? (DatabaseWithoutInternals[DefaultSchemaTableNameOrOptions["schema"]]["Tables"] &
      DatabaseWithoutInternals[DefaultSchemaTableNameOrOptions["schema"]]["Views"])[TableName] extends {
      Row: infer R
    }
    ? R
    : never
  : DefaultSchemaTableNameOrOptions extends keyof (DefaultSchema["Tables"] &
        DefaultSchema["Views"])
    ? (DefaultSchema["Tables"] &
        DefaultSchema["Views"])[DefaultSchemaTableNameOrOptions] extends {
        Row: infer R
      }
      ? R
      : never
    : never

export type TablesInsert<
  DefaultSchemaTableNameOrOptions extends
    | keyof DefaultSchema["Tables"]
    | { schema: keyof DatabaseWithoutInternals },
  TableName extends (DefaultSchemaTableNameOrOptions extends {
    schema: keyof DatabaseWithoutInternals
  }
    ? keyof DatabaseWithoutInternals[DefaultSchemaTableNameOrOptions["schema"]]["Tables"]
    : never) = never,
> = DefaultSchemaTableNameOrOptions extends {
  schema: keyof DatabaseWithoutInternals
}
  ? DatabaseWithoutInternals[DefaultSchemaTableNameOrOptions["schema"]]["Tables"][TableName] extends {
      Insert: infer I
    }
    ? I
    : never
  : DefaultSchemaTableNameOrOptions extends keyof DefaultSchema["Tables"]
    ? DefaultSchema["Tables"][DefaultSchemaTableNameOrOptions] extends {
        Insert: infer I
      }
      ? I
      : never
    : never

export type TablesUpdate<
  DefaultSchemaTableNameOrOptions extends
    | keyof DefaultSchema["Tables"]
    | { schema: keyof DatabaseWithoutInternals },
  TableName extends (DefaultSchemaTableNameOrOptions extends {
    schema: keyof DatabaseWithoutInternals
  }
    ? keyof DatabaseWithoutInternals[DefaultSchemaTableNameOrOptions["schema"]]["Tables"]
    : never) = never,
> = DefaultSchemaTableNameOrOptions extends {
  schema: keyof DatabaseWithoutInternals
}
  ? DatabaseWithoutInternals[DefaultSchemaTableNameOrOptions["schema"]]["Tables"][TableName] extends {
      Update: infer U
    }
    ? U
    : never
  : DefaultSchemaTableNameOrOptions extends keyof DefaultSchema["Tables"]
    ? DefaultSchema["Tables"][DefaultSchemaTableNameOrOptions] extends {
        Update: infer U
      }
      ? U
      : never
    : never

export type Enums<
  DefaultSchemaEnumNameOrOptions extends
    | keyof DefaultSchema["Enums"]
    | { schema: keyof DatabaseWithoutInternals },
  EnumName extends (DefaultSchemaEnumNameOrOptions extends {
    schema: keyof DatabaseWithoutInternals
  }
    ? keyof DatabaseWithoutInternals[DefaultSchemaEnumNameOrOptions["schema"]]["Enums"]
    : never) = never,
> = DefaultSchemaEnumNameOrOptions extends {
  schema: keyof DatabaseWithoutInternals
}
  ? DatabaseWithoutInternals[DefaultSchemaEnumNameOrOptions["schema"]]["Enums"][EnumName]
  : DefaultSchemaEnumNameOrOptions extends keyof DefaultSchema["Enums"]
    ? DefaultSchema["Enums"][DefaultSchemaEnumNameOrOptions]
    : never

export type CompositeTypes<
  PublicCompositeTypeNameOrOptions extends
    | keyof DefaultSchema["CompositeTypes"]
    | { schema: keyof DatabaseWithoutInternals },
  CompositeTypeName extends (PublicCompositeTypeNameOrOptions extends {
    schema: keyof DatabaseWithoutInternals
  }
    ? keyof DatabaseWithoutInternals[PublicCompositeTypeNameOrOptions["schema"]]["CompositeTypes"]
    : never) = never,
> = PublicCompositeTypeNameOrOptions extends {
  schema: keyof DatabaseWithoutInternals
}
  ? DatabaseWithoutInternals[PublicCompositeTypeNameOrOptions["schema"]]["CompositeTypes"][CompositeTypeName]
  : PublicCompositeTypeNameOrOptions extends keyof DefaultSchema["CompositeTypes"]
    ? DefaultSchema["CompositeTypes"][PublicCompositeTypeNameOrOptions]
    : never

export const Constants = {
  public: {
    Enums: {},
  },
} as const
