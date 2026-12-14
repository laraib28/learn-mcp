import type { App } from "@modelcontextprotocol/ext-apps";
import { useApp, useHostStyles } from "@modelcontextprotocol/ext-apps/react";
import { useRef, useState } from "react";
import { moneyFormat, textOf, useSafeArea } from "../shared/host";
import { filtersFrom, type Order, parseOrdersPage } from "./parse";

// More than this and the table is a page to scroll, not a glance. The model is told to narrow the search.
const MAX_ROWS = 100;

type View =
  | { kind: "waiting" }
  | { kind: "error"; message: string }
  | { kind: "ready"; orders: Order[]; nextCursor: string | null; loadingMore: boolean; moreError: string | null };

export function OrdersTable() {
  const [view, setView] = useState<View>({ kind: "waiting" });
  // What the model asked for, kept so Load more repeats the same search. A ref, not state: it never
  // changes what is drawn.
  const filters = useRef<Record<string, string | number>>({});

  const { app, error } = useApp({
    appInfo: { name: "orders-table", version: "1.0.0" },
    capabilities: {},
    // The iframe's height follows the content, or a tall table would be clipped.
    autoResize: true,
    // Set before the connection opens, because the host can send the result straight away.
    onAppCreated: (created) => {
      created.ontoolinput = (params) => {
        filters.current = filtersFrom(params.arguments);
      };
      created.ontoolresult = (params) => {
        if (params.isError) {
          setView({ kind: "error", message: textOf(params.content) ?? "The orders could not be loaded." });
          return;
        }
        const page = parseOrdersPage(params.structuredContent);
        if (!page) {
          // Nothing here is safe to guess at. The model still has the text of the result.
          setView({ kind: "error", message: "The orders came back in a shape this table cannot show. Ask for them again, or ask for a shorter list." });
          return;
        }
        setView({ kind: "ready", orders: page.orders, nextCursor: page.nextCursor, loadingMore: false, moreError: null });
      };
      created.ontoolcancelled = () => setView({ kind: "error", message: "The request was cancelled." });
    },
  });

  // Follow the host's theme, colours and fonts.
  useHostStyles(app, app?.getHostContext());

  useSafeArea(app);

  if (error) return <p className="message error">Could not connect to the host: {error.message}</p>;
  if (view.kind === "waiting") return <p className="message">Loading orders…</p>;
  if (view.kind === "error") return <p className="message error">{view.message}</p>;
  return <Table view={view} app={app} locale={app?.getHostContext()?.locale} setView={setView} filters={filters.current} />;
}

type TableProps = {
  view: Extract<View, { kind: "ready" }>;
  app: App | null;
  locale: string | undefined;
  setView: (view: View) => void;
  filters: Record<string, string | number>;
};

function Table({ view, app, locale, setView, filters }: TableProps) {
  const money = moneyFormat(locale);
  // Dates arrive as plain days (2026-03-14). Read them as UTC so no time zone moves them a day.
  const day = new Intl.DateTimeFormat(locale, { dateStyle: "medium", timeZone: "UTC" });
  const total = view.orders.reduce((sum, order) => sum + order.value, 0);
  const full = view.orders.length >= MAX_ROWS;

  // The next page goes through the host to the same tool, so the company and the user's role are
  // checked again on the server. The widget never sends a company or user.
  async function loadMore() {
    if (!app || !view.nextCursor || view.loadingMore) return;
    setView({ ...view, loadingMore: true, moreError: null });
    try {
      const reply = await app.callServerTool({ name: "list_orders", arguments: { ...filters, cursor: view.nextCursor } });
      const page = reply.isError ? null : parseOrdersPage(reply.structuredContent);
      if (!page) {
        setView({ ...view, loadingMore: false, moreError: (reply.isError ? textOf(reply.content) : null) ?? "The next page could not be loaded. Try again." });
        return;
      }
      setView({ kind: "ready", orders: [...view.orders, ...page.orders].slice(0, MAX_ROWS), nextCursor: page.nextCursor, loadingMore: false, moreError: null });
    } catch {
      setView({ ...view, loadingMore: false, moreError: "The next page could not be loaded. Try again." });
    }
  }

  if (view.orders.length === 0) return <p className="message">No matching orders.</p>;

  return (
    <>
      <div className="scroll">
        <table>
          <caption className="sr-only">Orders, newest first</caption>
          <thead>
            <tr>
              <th scope="col">Order</th>
              <th scope="col">Date</th>
              <th scope="col">Customer</th>
              <th scope="col" className="num">
                Lines
              </th>
              <th scope="col" className="num">
                Value
              </th>
            </tr>
          </thead>
          <tbody>
            {view.orders.map((order) => (
              <tr key={order.order_no}>
                <td className="order-no">{order.order_no}</td>
                <td>{formatDay(day, order.order_date)}</td>
                {/* Customer names are stored data. React writes them as text, never as markup. */}
                <td className="customer" title={order.customer}>
                  {order.customer}
                </td>
                <td className="num">{order.lines}</td>
                <td className="num">{money.format(order.value)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <div className="foot" aria-live="polite">
        <span>
          {view.orders.length} {view.orders.length === 1 ? "order" : "orders"} shown, worth {money.format(total)}
        </span>
        {view.nextCursor && !full && (
          <button type="button" onClick={loadMore} disabled={view.loadingMore}>
            {view.loadingMore ? "Loading…" : "Load more"}
          </button>
        )}
        {view.nextCursor && full && <span>Showing the first {MAX_ROWS}. Narrow the dates or the customer to see others.</span>}
        {view.moreError && <span className="error">{view.moreError}</span>}
      </div>
    </>
  );
}

function formatDay(format: Intl.DateTimeFormat, value: string): string {
  const date = new Date(`${value}T00:00:00Z`);
  return Number.isNaN(date.getTime()) ? value : format.format(date);
}
