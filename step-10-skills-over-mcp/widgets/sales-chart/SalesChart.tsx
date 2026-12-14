import { useApp, useHostStyles } from "@modelcontextprotocol/ext-apps/react";
import { useState } from "react";
import { moneyFormat, textOf, useSafeArea } from "../shared/host";
import { barPercent, type GroupBy, parseSummary, type Summary } from "./parse";

type View = { kind: "waiting" } | { kind: "error"; message: string } | { kind: "ready"; summary: Summary };

const TITLE: Record<GroupBy, string> = { month: "Revenue by month", product: "Revenue by product", customer: "Revenue by customer" };
const GROUP_WORD: Record<GroupBy, string> = { month: "months", product: "products", customer: "customers" };

export function SalesChart() {
  const [view, setView] = useState<View>({ kind: "waiting" });

  const { app, error } = useApp({
    appInfo: { name: "sales-chart", version: "1.0.0" },
    capabilities: {},
    autoResize: true,
    // Set before the connection opens, because the host can send the result straight away.
    onAppCreated: (created) => {
      created.ontoolresult = (params) => {
        if (params.isError) {
          setView({ kind: "error", message: textOf(params.content) ?? "The sales figures could not be loaded." });
          return;
        }
        const summary = parseSummary(params.structuredContent);
        setView(
          summary
            ? { kind: "ready", summary }
            : { kind: "error", message: "The figures came back in a shape this chart cannot show. Ask for them again, or ask for fewer groups." },
        );
      };
      created.ontoolcancelled = () => setView({ kind: "error", message: "The request was cancelled." });
    },
  });

  useHostStyles(app, app?.getHostContext());
  useSafeArea(app);

  if (error) return <p className="message error">Could not connect to the host: {error.message}</p>;
  if (view.kind === "waiting") return <p className="message">Loading sales…</p>;
  if (view.kind === "error") return <p className="message error">{view.message}</p>;
  return <Chart summary={view.summary} locale={app?.getHostContext()?.locale} />;
}

function Chart({ summary, locale }: { summary: Summary; locale: string | undefined }) {
  const money = moneyFormat(locale);
  if (summary.totalOrders === 0 || summary.bars.length === 0) return <p className="message">No matching sales in that period.</p>;

  const max = Math.max(...summary.bars.map((bar) => bar.value));
  // "2026-03" as "Mar 2026", in the host's language. Read as UTC so no time zone moves the month.
  const monthName = new Intl.DateTimeFormat(locale, { month: "short", year: "numeric", timeZone: "UTC" });
  const labelOf = (label: string) => {
    if (summary.groupBy !== "month") return label;
    const date = new Date(`${label}-01T00:00:00Z`);
    return Number.isNaN(date.getTime()) ? label : monthName.format(date);
  };

  return (
    <>
      <h1>{TITLE[summary.groupBy]}</h1>
      <p className="totals">
        {money.format(summary.totalRevenue)} from {summary.totalOrders} {summary.totalOrders === 1 ? "order" : "orders"}
      </p>
      <ul className="bars" aria-label={TITLE[summary.groupBy]}>
        {summary.bars.map((bar) => (
          <li key={bar.label}>
            {/* Names are stored data. React writes them as text, never as markup. */}
            <span className="name" title={bar.note ? `${bar.label}, ${bar.note}` : bar.label}>
              {labelOf(bar.label)}
              {bar.note && <span className="note">{bar.note}</span>}
            </span>
            <span className="track" aria-hidden="true">
              <span className="bar" style={{ width: `${barPercent(bar.value, max)}%` }} />
            </span>
            <span className="value">
              {money.format(bar.value)}
              <span className="count">{bar.count}</span>
            </span>
          </li>
        ))}
      </ul>
      {summary.truncated && (
        <p className="foot">
          Showing the {summary.groupBy === "month" ? "first" : "top"} {summary.bars.length} {GROUP_WORD[summary.groupBy]}. The total above covers all of them.
        </p>
      )}
    </>
  );
}
