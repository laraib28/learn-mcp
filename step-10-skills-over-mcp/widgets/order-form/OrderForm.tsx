import type { App } from "@modelcontextprotocol/ext-apps";
import { useApp, useHostStyles } from "@modelcontextprotocol/ext-apps/react";
import { useRef, useState } from "react";
import { moneyFormat, textOf, useSafeArea } from "../shared/host";
import {
  type Choices,
  type Created,
  type Draft,
  draftFrom,
  emptyDraft,
  estimate,
  MAX_ITEMS,
  MAY_BE_SAVED,
  type OrderArguments,
  parseChoices,
  parseCreated,
  type Problems,
  validateDraft,
} from "./parse";

// Where the form is. "placing" is while create_order is running; "unsure" is when it may or may not have saved.
type Phase = "editing" | "review" | "placing" | "done" | "unsure";

type Loaded = { kind: "waiting" } | { kind: "error"; message: string } | { kind: "ready"; choices: Choices };

export function OrderForm() {
  const [loaded, setLoaded] = useState<Loaded>({ kind: "waiting" });
  const [draft, setDraft] = useState<Draft>(emptyDraft());

  const { app, error } = useApp({
    appInfo: { name: "order-form", version: "1.0.0" },
    capabilities: {},
    autoResize: true,
    // Set before the connection opens, because the host can send the result straight away.
    onAppCreated: (created) => {
      created.ontoolresult = (params) => {
        if (params.isError) {
          setLoaded({ kind: "error", message: textOf(params.content) ?? "The order form could not be opened." });
          return;
        }
        const choices = parseChoices(params.structuredContent);
        if (!choices) {
          setLoaded({ kind: "error", message: "The form's data came back in a shape this form cannot show. Ask for the form again." });
          return;
        }
        setDraft(draftFrom(choices.prefill));
        setLoaded({ kind: "ready", choices });
      };
      created.ontoolcancelled = () => setLoaded({ kind: "error", message: "The request was cancelled." });
    },
  });

  useHostStyles(app, app?.getHostContext());
  useSafeArea(app);

  if (error) return <p className="message error">Could not connect to the host: {error.message}</p>;
  if (loaded.kind === "waiting") return <p className="message">Opening the order form…</p>;
  if (loaded.kind === "error") return <p className="message error">{loaded.message}</p>;
  return <Form app={app} choices={loaded.choices} draft={draft} setDraft={setDraft} locale={app?.getHostContext()?.locale} />;
}

type FormProps = { app: App | null; choices: Choices; draft: Draft; setDraft: (draft: Draft) => void; locale: string | undefined };

function Form({ app, choices, draft, setDraft, locale }: FormProps) {
  const [phase, setPhase] = useState<Phase>("editing");
  const [problems, setProblems] = useState<Problems>({ items: [] });
  const [reviewed, setReviewed] = useState<OrderArguments | null>(null);
  const [created, setCreated] = useState<Created | null>(null);
  const [serverMessage, setServerMessage] = useState<string | null>(null);
  // A click handler can run twice before React redraws. This makes a second Place order impossible
  // while the first is running, which matters because create_order makes a NEW order every time.
  const inFlight = useRef(false);
  const money = moneyFormat(locale);

  // The server's idea of "today" is the UTC date, so the form uses it as the latest allowed date.
  const today = new Date().toISOString().slice(0, 10);

  // Names the user may pick. Two customers with the same name are offered by email, because
  // create_order cannot tell them apart by name.
  const nameCount = new Map<string, number>();
  for (const c of choices.customers) nameCount.set(c.name.toLowerCase(), (nameCount.get(c.name.toLowerCase()) ?? 0) + 1);
  const customerOptions = choices.customers.map((c) => ((nameCount.get(c.name.toLowerCase()) ?? 0) > 1 ? c.email : c.name));

  function review() {
    const checked = validateDraft(draft, today);
    setProblems(checked.problems);
    setServerMessage(null);
    if (checked.order) {
      setReviewed(checked.order);
      setPhase("review");
    }
  }

  // HERE is the widget calling a tool back through the host. The widget has no network access
  // and no login of its own: app.callServerTool sends the request to the host, the host sends it
  // to this server on the user's connection, and the server runs its usual checks (who the user is,
  // which company, what role) before it writes anything. The widget never names a company.
  async function place() {
    if (!app || !reviewed || inFlight.current) return;
    inFlight.current = true;
    setPhase("placing");
    try {
      const reply = await app.callServerTool({ name: "create_order", arguments: reviewed });
      const text = textOf(reply.content);
      if (reply.isError) {
        if (text?.includes(MAY_BE_SAVED)) {
          setServerMessage(text);
          setPhase("unsure");
        } else {
          // Nothing was written, so the user can fix the form and place it again.
          setServerMessage(text ?? "The order could not be placed.");
          setPhase("editing");
        }
        return;
      }
      const order = parseCreated(reply.structuredContent);
      if (!order) {
        setServerMessage("The server answered, but this form could not read the answer. The order may have been saved.");
        setPhase("unsure");
        return;
      }
      setCreated(order);
      setPhase("done");
      // Tell the model, silently, so a later "show me that order" works. It is not a chat message.
      app
        .updateModelContext({ content: [{ type: "text", text: `The user placed order ${order.orderNo} for ${order.customer}, total ${order.total}, with the order form.` }] })
        .catch(() => undefined);
    } catch {
      // The host or the connection failed: there is no way to know whether the server got it.
      setServerMessage(`The order ${MAY_BE_SAVED}: the connection failed before an answer came back.`);
      setPhase("unsure");
    } finally {
      inFlight.current = false;
    }
  }

  function askToCheck() {
    // A visible message from the user: Claude can look the order up with list_orders.
    app
      ?.sendMessage({
        role: "user",
        content: [{ type: "text", text: `Please check whether my order for ${reviewed?.customer ?? "that customer"} was saved by looking at the latest orders. Do not create it again unless it is missing.` }],
      })
      .catch(() => undefined);
  }

  function reset() {
    setDraft(emptyDraft());
    setProblems({ items: [] });
    setReviewed(null);
    setCreated(null);
    setServerMessage(null);
    setPhase("editing");
  }

  if (phase === "done" && created) {
    return (
      <div className="panel" role="status">
        <h1 className="ok">Order {created.orderNo} saved</h1>
        <p className="message">
          For {created.customer}, dated {created.orderDate}.
        </p>
        <table>
          <thead>
            <tr>
              <th scope="col">Product</th>
              <th scope="col" className="num">Qty</th>
              <th scope="col" className="num">Price</th>
              <th scope="col" className="num">Amount</th>
            </tr>
          </thead>
          <tbody>
            {created.lines.map((line) => (
              <tr key={line.product}>
                <td>{line.product}</td>
                <td className="num">{line.quantity}</td>
                <td className="num">{money.format(line.unit_price)}</td>
                <td className="num">{money.format(line.amount)}</td>
              </tr>
            ))}
          </tbody>
          <tfoot>
            <tr>
              <td colSpan={3}>Total</td>
              <td className="num">{money.format(created.total)}</td>
            </tr>
          </tfoot>
        </table>
        <div className="actions">
          <button type="button" onClick={reset}>
            New order
          </button>
        </div>
      </div>
    );
  }

  if (phase === "unsure") {
    return (
      <div className="panel" role="alert">
        <h1 className="error">Check before you try again</h1>
        <p>{serverMessage}</p>
        <p className="hint">Placing it again could record the order twice, so this form will not do it. Ask Claude to look at the latest orders first.</p>
        <div className="actions">
          <button type="button" onClick={askToCheck}>
            Ask Claude to check
          </button>
        </div>
      </div>
    );
  }

  if ((phase === "review" || phase === "placing") && reviewed) {
    const sum = estimate(reviewed, choices.products);
    return (
      <div className="panel">
        <h1>Check the order</h1>
        <p className="message">
          For {reviewed.customer}, dated {reviewed.orderDate ?? `today (${today})`}.
        </p>
        <table>
          <thead>
            <tr>
              <th scope="col">Product</th>
              <th scope="col" className="num">Qty</th>
              <th scope="col" className="num">Amount</th>
            </tr>
          </thead>
          <tbody>
            {sum.lines.map((line) => (
              <tr key={line.product}>
                <td>{line.product}</td>
                <td className="num">{line.quantity}</td>
                <td className="num">{line.amount === null ? "price on saving" : money.format(line.amount)}</td>
              </tr>
            ))}
          </tbody>
          {sum.total !== null && (
            <tfoot>
              <tr>
                <td colSpan={2}>Total</td>
                <td className="num">{money.format(sum.total)}</td>
              </tr>
            </tfoot>
          )}
        </table>
        <p className="hint">Prices are today's list prices, which is what the order is charged at.</p>
        <div className="actions" aria-live="polite">
          <button type="button" className="primary" onClick={place} disabled={phase === "placing"}>
            {phase === "placing" ? "Placing…" : "Place order"}
          </button>
          <button type="button" onClick={() => setPhase("editing")} disabled={phase === "placing"}>
            Back to edit
          </button>
        </div>
      </div>
    );
  }

  const setItem = (index: number, change: Partial<Draft["items"][number]>) =>
    setDraft({ ...draft, items: draft.items.map((row, i) => (i === index ? { ...row, ...change } : row)) });

  return (
    // Not a <form>: the host's sandbox may lack allow-forms, and then a submit button does nothing at
    // all. Buttons use onClick, and Enter in a field is handled here, so it works either way.
    <div
      className="form"
      role="group"
      aria-labelledby="form-title"
      onKeyDown={(event) => {
        if (event.key === "Enter" && event.target instanceof HTMLInputElement) {
          event.preventDefault();
          review();
        }
      }}
    >
      <h1 id="form-title">New order</h1>
      {serverMessage && (
        <p className="problem" role="alert">
          {serverMessage}
        </p>
      )}

      <label>
        Customer
        <input
          list="customers"
          value={draft.customer}
          onChange={(event) => setDraft({ ...draft, customer: event.target.value })}
          aria-invalid={problems.customer ? true : undefined}
          autoComplete="off"
          maxLength={120}
        />
        {problems.customer && <span className="problem">{problems.customer}</span>}
      </label>
      <datalist id="customers">
        {customerOptions.map((value) => (
          <option key={value} value={value} />
        ))}
      </datalist>

      <div className="label">
        Products
        <ul className="lines">
          {draft.items.map((row, index) => (
            // A row has no identity of its own, so its position is its key.
            <li key={index}>
              <div className="line">
                <input
                  list="products"
                  aria-label={`Product ${index + 1}`}
                  value={row.product}
                  onChange={(event) => setItem(index, { product: event.target.value })}
                  aria-invalid={problems.items[index] ? true : undefined}
                  autoComplete="off"
                  maxLength={80}
                />
                <input
                  aria-label={`Quantity for product ${index + 1}`}
                  inputMode="numeric"
                  value={row.quantity}
                  onChange={(event) => setItem(index, { quantity: event.target.value })}
                  aria-invalid={problems.items[index] ? true : undefined}
                />
                <button type="button" aria-label={`Remove product ${index + 1}`} disabled={draft.items.length === 1} onClick={() => setDraft({ ...draft, items: draft.items.filter((_, i) => i !== index) })}>
                  Remove
                </button>
              </div>
              {problems.items[index] && <p className="problem">{problems.items[index]}</p>}
            </li>
          ))}
        </ul>
      </div>
      <datalist id="products">
        {choices.products.map((product) => (
          <option key={product.name} value={product.name} label={money.format(product.unit_price)} />
        ))}
      </datalist>
      {problems.form && <p className="problem">{problems.form}</p>}
      {(choices.customersTruncated || choices.productsTruncated) && (
        <p className="hint">The company has more {choices.customersTruncated ? "customers" : "products"} than are suggested here. You can still type any name; it is checked when you place the order.</p>
      )}

      <label>
        Date (leave blank for today)
        <input type="date" max={today} value={draft.orderDate} onChange={(event) => setDraft({ ...draft, orderDate: event.target.value })} aria-invalid={problems.date ? true : undefined} />
        {problems.date && <span className="problem">{problems.date}</span>}
      </label>

      <div className="actions">
        <button type="button" onClick={() => setDraft({ ...draft, items: [...draft.items, { product: "", quantity: "1" }] })} disabled={draft.items.length >= MAX_ITEMS}>
          Add product
        </button>
        <button type="button" className="primary" onClick={review}>
          Review order
        </button>
      </div>
    </div>
  );
}
