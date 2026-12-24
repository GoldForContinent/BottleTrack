import { useMemo } from "react";
import { ArrowRight } from "lucide-react";
import { Button } from "@/components/ui/button";
import { formatKes, stockUnits } from "@/lib/kaunta.rules";
import { type Dashboard, type Sale, type Tab, SaleRow, EmptyNote } from "./shared";

export function OverviewView({
  data,
  salesToday,
  onNavigate,
}: {
  data: Dashboard;
  salesToday: Sale[];
  onNavigate: (tab: Tab) => void;
}) {
  const latest = salesToday.slice(0, 8);
  const topProducts = useMemo(() => {
    const sums = new Map<string, number>();
    salesToday.forEach((sale) => {
      if (sale.price > 0 && sale.pay !== "owner")
        sums.set(sale.drink, (sums.get(sale.drink) ?? 0) + sale.price);
    });
    return [...sums.entries()].sort((a, b) => b[1] - a[1]).slice(0, 4);
  }, [salesToday]);
  return (
    <div className="content-columns">
      <section>
        <div className="section-block section-first">
          <div className="section-head">
            <div>
              <h2>Recent sales</h2>
              <p>Latest activity from the counter</p>
            </div>
            <Button variant="ghost" size="sm" onClick={() => onNavigate("history")}>
              Full history
              <ArrowRight size={14} />
            </Button>
          </div>
          {latest.length === 0 ? (
            <EmptyNote>
              No sales yet today — open a shift at the top, then take your first order on the
              Counter.
            </EmptyNote>
          ) : (
            <div className="data-list">
              {latest.map((sale) => (
                <SaleRow key={sale.id} sale={sale} drinks={data.drinks} />
              ))}
            </div>
          )}
        </div>
      </section>
      <section>
        {/* Actionable first: what needs restocking beats vanity metrics
            in the owner's morning glance path. */}
        <div className="section-block section-first">
          <div className="section-head">
            <div>
              <h2>Stock watch</h2>
              <p>Below two units — restock before service</p>
            </div>
            <Button variant="ghost" size="sm" onClick={() => onNavigate("stock")}>
              Open stock
              <ArrowRight size={14} />
            </Button>
          </div>
          {data.drinks
            .filter((drink) => stockUnits(drink) <= 2)
            .slice(0, 5)
            .map((drink) => (
              <div className="data-row" key={drink.id}>
                <div className="data-row-main">
                  <strong>{drink.name}</strong>
                  <span>{drink.keg ? "Keg" : drink.goods ? drink.unit || "Goods" : "Bottle"}</span>
                </div>
                <div className="data-row-side">
                  <span className="status-chip warn">
                    {stockUnits(drink).toFixed(drink.goods ? 1 : 0)} left
                  </span>
                </div>
              </div>
            ))}
          {data.drinks.filter((drink) => stockUnits(drink) <= 2).length === 0 && (
            <EmptyNote>All healthy — nothing needs restocking.</EmptyNote>
          )}
        </div>
        <div className="section-block">
          <div className="section-head">
            <div>
              <h2>Top sellers</h2>
              <p>What's selling today</p>
            </div>
          </div>
          {topProducts.length === 0 ? (
            <EmptyNote>Your top sellers will appear after the first sales.</EmptyNote>
          ) : (
            <div className="data-list">
              {topProducts.map(([id, amount], index) => (
                <div className="data-row" key={id}>
                  <div className="data-row-main">
                    <strong>
                      {index + 1}. {data.drinks.find((drink) => drink.id === id)?.name ?? "Product"}
                    </strong>
                    <span>Recorded today</span>
                  </div>
                  <div className="data-row-side">
                    <strong>{formatKes(amount)}</strong>
                  </div>
                </div>
              ))}
            </div>
          )}
        </div>
      </section>
    </div>
  );
}
