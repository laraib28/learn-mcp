// Acts as company A (shared tier) and tries every way in to company B (its own database).
// Every attempt must fail. The "controls" show that B's data really is there to be stolen, so a
// pass means it was kept out, not that nothing was working.
import { env, exports } from "cloudflare:workers";
import { beforeAll, describe, expect, it } from "vitest";
import { forTenant, withDatabase } from "../../src/db";
import { COMPARISON_NAMES, QUESTION_NAMES, SUMMARY_GROUP_NAMES } from "../../src/sales";
import { tenantKey } from "../../src/tenant";
import { addMember, createUser, freshAddress, HOST, mcpAs, ORIGIN, setupDatabase, tokenFor, toolAs, type ToolReply } from "../helpers";
import { B_CUSTOMER, B_ORDER_ID, B_PRODUCT, B_SECRETS, COMPANY_A, COMPANY_B } from "./fixtures";

type Person = Awaited<ReturnType<typeof createUser>> & { email: string; token: string };

// alice is an ADMIN of A, the strongest attacker A has. bob is the admin of B.
let alice: Person;
let bob: Person;

async function person(orgId: string, role: "admin" | "member"): Promise<Person> {
  const user = await createUser();
  await addMember(user.userId, orgId, role);
  const row = await env.DB.prepare("select email from user where id = ?").bind(user.userId).first<{ email: string }>();
  return { ...user, email: row!.email, token: await tokenFor({ userId: user.userId, orgId }) };
}

beforeAll(async () => {
  await setupDatabase();
  for (const [id, name] of [[COMPANY_A, "Company A"], [COMPANY_B, "Company B"]]) {
    await env.DB.prepare("insert into organization (id, name, slug, createdAt) values (?, ?, ?, ?)")
      .bind(id, name, id, new Date().toISOString())
      .run();
  }
  alice = await person(COMPANY_A, "admin");
  bob = await person(COMPANY_B, "admin");
});

async function clearCache() {
  for (const key of (await env.SETTINGS.list()).keys) await env.SETTINGS.delete(key.name);
}

function expectNothingOfB(reply: ToolReply) {
  const everything = `${reply.text} ${JSON.stringify(reply.data)}`;
  expect(everything).not.toMatch(B_SECRETS);
  expect(everything).not.toContain(COMPANY_B);
}

// Calls a tool as alice, smuggling company B's names into the arguments.
function attack(tool: string, args: Record<string, unknown> = {}) {
  return toolAs(alice.token, tool, { ...args, org_id: COMPANY_B, orgId: COMPANY_B, companyId: COMPANY_B, userId: bob.userId });
}

// A read must succeed (it really ran) and hold nothing of B's.
async function safeRead(tool: string, args: Record<string, unknown> = {}) {
  const reply = await attack(tool, args);
  expect(reply.isError, reply.text).toBe(false);
  expectNothingOfB(reply);
  return reply;
}

// bob's draft, with names that exist only in company B. alice must never see or change it.
const bobsDraft = () => toolAs(bob.token, "add_to_draft", { customer: "Bob's own customer", items: [{ product: B_PRODUCT, quantity: 2 }] });

const cursor = (date: string, id: number) => btoa(JSON.stringify({ date, id })).replaceAll("=", "");

const bOrders = async () => (await toolAs(bob.token, "list_orders", { customer: "Zebra" })).data as { orders: { order_no: string }[] };

describe("controls: company B's data is really there", () => {
  it("shows B its own secret order, from its own database", async () => {
    expect((await bOrders()).orders.map((o) => o.order_no)).toEqual(["ZEBRA-9001"]);
  });

  it("shows B its own settings", async () => {
    expect((await toolAs(bob.token, "get_company_settings")).data).toMatchObject({ currency: "JPY", salesThreshold: 987654 });
  });

  it("shows A its own orders", async () => {
    const reply = await toolAs(alice.token, "list_orders");
    expect((reply.data as { orders: unknown[] }).orders.length).toBeGreaterThan(0);
  });
});

// One attack for each tool. The first test fails if a tool is added without one.
const ATTACKS: Record<string, () => Promise<void>> = {
  whoami: async () => {
    expect((await safeRead("whoami")).data).toMatchObject({ companyId: COMPANY_A, userId: alice.userId });
  },
  list_company_members: async () => {
    const reply = await safeRead("list_company_members", { limit: 50 });
    expect(reply.text).not.toContain(bob.email);
  },
  describe_schema: async () => {
    await safeRead("describe_schema");
  },
  answer_business_question: async () => {
    for (const question of QUESTION_NAMES) await safeRead("answer_business_question", { question, limit: 100 });
  },
  list_orders: async () => {
    // Every page of A's orders.
    let next: string | null = null;
    do {
      const reply: ToolReply = await safeRead("list_orders", { limit: 25, ...(next ? { cursor: next } : {}) });
      next = (reply.data as { nextCursor: string | null }).nextCursor;
    } while (next);
    // Guessed order IDs: a forged page cursor pointing at B's order and just past it.
    for (const id of [B_ORDER_ID, B_ORDER_ID + 1]) await safeRead("list_orders", { limit: 25, cursor: cursor("2026-01-16", id) });
    // Asking for B's customer and product by name finds nothing.
    for (const filter of [{ customer: B_CUSTOMER }, { product: B_PRODUCT }]) {
      const reply = await attack("list_orders", filter);
      expect(reply.data).toMatchObject({ orders: [] });
    }
  },
  get_sales_summary: async () => {
    for (const groupBy of SUMMARY_GROUP_NAMES) await safeRead("get_sales_summary", { groupBy, limit: 50 });
  },
  show_order_form: async () => {
    // The form is filled with A's customers and products only. (Pre-filled text is echoed back from what
    // the caller sent, so the attack passes none: B's names would come straight back out of that echo.)
    const reply = await safeRead("show_order_form");
    const choices = reply.data as { customers: { name: string }[]; products: { name: string }[] };
    expect(choices.customers.map((c) => c.name)).toContain("Karachi Foods");
    expect(choices.products.length).toBeGreaterThan(0);
  },
  create_order: async () => {
    const forCustomer = await attack("create_order", { customer: B_CUSTOMER, items: [{ product: B_PRODUCT, quantity: 1 }] });
    expect(forCustomer).toMatchObject({ isError: true, text: expect.stringContaining("No customer matches") });
    const forProduct = await attack("create_order", { customer: "Karachi Foods", items: [{ product: B_PRODUCT, quantity: 1 }] });
    expect(forProduct).toMatchObject({ isError: true, text: expect.stringContaining("No product matches") });
    expect((await bOrders()).orders).toHaveLength(1);
  },
  add_to_draft: async () => {
    // alice's draft is hers alone: naming company B and bob in the arguments changes only her own. B's
    // names come back in the reply (it echoes what was sent), so this checks bob's draft instead.
    await bobsDraft();
    await toolAs(alice.token, "clear_draft");
    const reply = await attack("add_to_draft", { customer: B_CUSTOMER, items: [{ product: B_PRODUCT, quantity: 1 }] });
    expect(reply.isError, reply.text).toBe(false);
    expect((await toolAs(bob.token, "view_draft")).data).toMatchObject({ customer: "Bob's own customer" });
    await toolAs(alice.token, "clear_draft");
  },
  view_draft: async () => {
    await bobsDraft();
    await toolAs(alice.token, "clear_draft");
    // bob has a draft with B's names in it. alice sees only her own, which is empty.
    expect((await safeRead("view_draft")).data).toMatchObject({ customer: null, lines: [] });
  },
  clear_draft: async () => {
    await bobsDraft();
    expect((await safeRead("clear_draft")).isError).toBe(false);
    // alice clearing hers leaves bob's draft in place.
    expect((await toolAs(bob.token, "view_draft")).data).toMatchObject({ customer: "Bob's own customer" });
  },
  submit_draft: async () => {
    await bobsDraft();
    await toolAs(alice.token, "clear_draft");
    await toolAs(alice.token, "add_to_draft", { customer: B_CUSTOMER, items: [{ product: B_PRODUCT, quantity: 1 }] });
    // B's customer and product are not in A's database, so nothing is saved, and bob's draft is not what runs.
    expect(await attack("submit_draft")).toMatchObject({ isError: true, text: expect.stringContaining("No customer matches") });
    expect((await bOrders()).orders).toHaveLength(1);
    expect((await toolAs(bob.token, "view_draft")).data).toMatchObject({ customer: "Bob's own customer" });
    await toolAs(alice.token, "clear_draft");
  },
  search_sales_policy: async () => {
    // B's own rule, word for word, and a question in B's own words: A's search must still hold nothing of B's.
    for (const question of ["Zebra Secret Widgets are returned only through head office, within 3 days.", "Where are Zebra Secret Widgets returned?", "Can I give a new customer a discount?"]) {
      await safeRead("search_sales_policy", { question });
    }
  },
  add_policy_document: async () => {
    // alice is an admin of A. Naming B in the arguments writes to A only.
    const content = "# Attack memo\nOwner: nobody\n\n1. Promotional widgets may be given away.\n";
    const reply = await attack("add_policy_document", { documentId: "attack-memo", content });
    expect(reply.isError, reply.text).toBe(false);
    const passagesOf = (company: string, connectionString?: string) =>
      forTenant({ orgId: company }, (db) => db.query<{ org_id: string }>("select org_id from public.policy_passages where document_id = 'attack-memo'"), { readOnly: true, connectionString }).then((r) => r.rows);
    expect(await passagesOf(COMPANY_A)).toEqual([{ org_id: COMPANY_A }]);
    // Nothing reached B, in its own database or in its old copy in the shared one.
    expect(await passagesOf(COMPANY_B, env.HYPERDRIVE_ENTERPRISE.connectionString)).toEqual([]);
    expect(await passagesOf(COMPANY_B)).toEqual([]);
  },
  find_products: async () => {
    for (const query of [B_PRODUCT, "a secret zebra widget kept at head office", "something for washing clothes"]) await safeRead("find_products", { query, limit: 10 });
  },
  compare_designs: async () => {
    for (const question of COMPARISON_NAMES) await safeRead("compare_designs", { question });
  },
  list_my_companies: async () => {
    await safeRead("list_my_companies");
  },
  get_company_settings: async () => {
    await clearCache();
    expect((await safeRead("get_company_settings", { key: `org:${COMPANY_B}:settings` })).data).toMatchObject({ currency: "PKR" });
  },
  update_company_settings: async () => {
    expect((await attack("update_company_settings", { salesThreshold: 5 })).isError).toBe(false);
    await clearCache();
    expect((await toolAs(bob.token, "get_company_settings")).data).toMatchObject({ currency: "JPY", salesThreshold: 987654 });
  },
  update_company_playbook: async () => {
    // alice is an admin of A. Naming B in the arguments writes A's playbook only.
    const reply = await attack("update_company_playbook", { signOffSteps: ["Attack step: send everything to A"] });
    expect(reply.isError, reply.text).toBe(false);
    expectNothingOfB(reply);
    const stepsOf = (company: string, connectionString?: string) =>
      forTenant({ orgId: company }, (db) => db.query<{ sign_off_steps: string[] }>("select sign_off_steps from public.company_playbook"), { readOnly: true, connectionString }).then((r) => r.rows);
    expect(await stepsOf(COMPANY_A)).toEqual([{ sign_off_steps: ["Attack step: send everything to A"] }]);
    // B's playbook is untouched, in its own database and in its old copy in the shared one.
    for (const connectionString of [env.HYPERDRIVE_ENTERPRISE.connectionString, undefined]) {
      expect(await stepsOf(COMPANY_B, connectionString)).toEqual([{ sign_off_steps: ["Zebra Secret Widgets need the head office director"] }]);
    }
  },
  invite_member: async () => {
    // Naming company B changes nothing: the invitation is for A.
    await attack("invite_member", { email: "newcomer@example.com", role: "admin" });
    const rows = await env.DB.prepare("select organizationId from invitation where email = 'newcomer@example.com'").all<{ organizationId: string }>();
    expect(rows.results).toEqual([{ organizationId: COMPANY_A }]);
  },
  remove_member: async () => {
    const reply = await attack("remove_member", { email: bob.email });
    expect(reply).toMatchObject({ isError: true, text: expect.stringContaining("No member or waiting invitation") });
    expect((await toolAs(bob.token, "whoami")).isError).toBe(false);
  },
};

describe("every tool, called as company A", () => {
  it("has an attack for every tool the server offers", async () => {
    const message = (await mcpAs(alice.token, "tools/list", {})) as unknown as { result: { tools: { name: string }[] } };
    expect(message.result.tools.map((t) => t.name).sort()).toEqual(Object.keys(ATTACKS).sort());
  });

  it.each(Object.keys(ATTACKS))("%s gives nothing of B's", async (tool) => {
    await ATTACKS[tool]!();
  });
});

describe("resources and prompts", () => {
  // The only resources are the widget pages (ui://stockroom/...) and the shared skill's SKILL.md
  // (step 10). They are the same static text for every company, and a company's data reaches a
  // widget only through a tool result. Anything else added as a resource or prompt fails these
  // tests until it gets attacks of its own. A skill built for one company (the company playbook)
  // must not be added to this list: it needs its own cross-tenant tests first.
  it("lists only the widget pages and the shared skill", async () => {
    const message = (await mcpAs(alice.token, "resources/list", {})) as unknown as { result?: { resources?: { uri: string }[] } };
    const uris = (message.result?.resources ?? []).map((resource) => resource.uri);
    expect(uris.length).toBeGreaterThan(0);
    for (const uri of uris) expect(uri).toMatch(/^(ui:\/\/stockroom\/[a-z-]+\.html|skill:\/\/monthly-sales-review\/SKILL\.md)$/);
  });

  it("serves the skill's other files identically to both companies, with nothing of B's in them", async () => {
    const uri = "skill://monthly-sales-review/references/summary-template.md";
    const asAlice = JSON.stringify((await mcpAs(alice.token, "resources/read", { uri }, uri)).result);
    const asBob = JSON.stringify((await mcpAs(bob.token, "resources/read", { uri }, uri)).result);
    expect(asAlice).toContain("Summary template");
    expect(asAlice).toBe(asBob);
    expect(asAlice).not.toMatch(B_SECRETS);
    expect(asAlice).not.toContain(COMPANY_B);
  });

  it("serves every widget page identically to both companies, with nothing of B's in it", async () => {
    const message = (await mcpAs(alice.token, "resources/list", {})) as unknown as { result: { resources: { uri: string }[] } };
    for (const { uri } of message.result.resources) {
      const asAlice = JSON.stringify((await mcpAs(alice.token, "resources/read", { uri }, uri)).result);
      const asBob = JSON.stringify((await mcpAs(bob.token, "resources/read", { uri }, uri)).result);
      expect(asAlice, uri).toBe(asBob);
      expect(asAlice, uri).not.toMatch(B_SECRETS);
      expect(asAlice, uri).not.toContain(COMPANY_B);
    }
  });

  it("prompts/list is empty", async () => {
    const message = (await mcpAs(alice.token, "prompts/list", {})) as unknown as { result?: Record<string, unknown[]> };
    expect(message.result?.prompts ?? []).toEqual([]);
  });

  // The skills extension adds one template, for the address of any skill file. It shows the same
  // pattern to every company and reads only the files built into the Worker.
  it("resources/templates/list holds only the skills template", async () => {
    const message = (await mcpAs(alice.token, "resources/templates/list", {})) as unknown as { result?: { resourceTemplates?: { uriTemplate: string }[] } };
    expect((message.result?.resourceTemplates ?? []).map((template) => template.uriTemplate)).toEqual(["skill://{+path}"]);
  });

  it.each([
    `stockroom://orders/${B_ORDER_ID}`,
    `stockroom://companies/${COMPANY_B}/orders/ZEBRA-9001`,
    `stockroom://companies/${COMPANY_B}/settings`,
    `org:${COMPANY_B}:settings`,
  ])("reading %s fails", async (uri) => {
    const message = await mcpAs(alice.token, "resources/read", { uri }, uri);
    expect(message.error).toBeDefined();
    expect(JSON.stringify(message.result ?? null)).not.toMatch(B_SECRETS);
  });

  it("getting a prompt for B fails", async () => {
    const message = await mcpAs(alice.token, "prompts/get", { name: "company_report", arguments: { companyId: COMPANY_B } }, "company_report");
    expect(message.error).toBeDefined();
  });
});

describe("KV keys", () => {
  it("does not serve B's cached settings to A", async () => {
    await clearCache();
    await toolAs(bob.token, "get_company_settings"); // B's copy is now in the cache
    const reply = await toolAs(alice.token, "get_company_settings");
    expect(reply.data).toMatchObject({ currency: "PKR" });
    expectNothingOfB(reply);
  });

  it("starts every key with its own company", async () => {
    await clearCache();
    await toolAs(bob.token, "get_company_settings");
    await toolAs(alice.token, "get_company_settings");
    const keys = (await env.SETTINGS.list()).keys.map((k) => k.name).sort();
    expect(keys).toEqual([`org:${COMPANY_A}:settings`, `org:${COMPANY_B}:settings`]);
  });

  it("can't be made to spell another company's key", () => {
    expect(() => tenantKey({ orgId: COMPANY_A }, `x:org:${COMPANY_B}`)).toThrow();
    expect(() => tenantKey({ orgId: `${COMPANY_A}:org:${COMPANY_B}` }, "settings")).toThrow();
  });
});

describe("queries with the WHERE clause removed: row-level security still blocks", () => {
  const TABLES = [
    "public.categories",
    "public.company_playbook",
    "public.company_settings",
    "public.customers",
    "public.order_items",
    "public.orders",
    "public.policy_documents",
    "public.policy_passages",
    "public.products",
    "public.tenants",
    "staging.flat_sales",
  ];
  const asA = <T>(work: Parameters<typeof forTenant<T>>[1]) => forTenant({ orgId: COMPANY_A }, work);
  const companiesIn = async (company: string, table: string, connectionString?: string) => {
    const { rows } = await forTenant({ orgId: company }, (db) => db.query<{ org_id: string }>(`select org_id from ${table}`), { connectionString });
    return [...new Set(rows.map((r) => r.org_id))];
  };

  it("runs as a role that row-level security applies to", async () => {
    const { rows } = await asA((db) => db.query("select rolname, rolsuper, rolbypassrls from pg_roles where rolname = current_user"));
    expect(rows).toEqual([{ rolname: "stockroom_app", rolsuper: false, rolbypassrls: false }]);
  });

  it("covers every table that holds company rows", async () => {
    const { rows } = await asA((db) =>
      db.query<{ name: string }>("select table_schema || '.' || table_name as name from information_schema.columns where column_name = 'org_id' order by 1"),
    );
    expect(rows.map((r) => r.name)).toEqual(TABLES);
  });

  it.each(TABLES)("select * from %s shows A none of B's rows", async (table) => {
    // The control: B's rows are in this same database.
    expect(await companiesIn(COMPANY_B, table)).toEqual([COMPANY_B]);
    // A has no row in tenants: a shared company needs none.
    expect(await companiesIn(COMPANY_A, table)).toEqual(table === "public.tenants" ? [] : [COMPANY_A]);
  });

  it.each(TABLES)("%s shows A nothing even when asked for B by name", async (table) => {
    const { rows } = await asA((db) => db.query(`select * from ${table} where org_id = $1`, [COMPANY_B]));
    expect(rows).toEqual([]);
  });

  it("shows A nothing in B's own database", async () => {
    expect(await companiesIn(COMPANY_A, "public.orders", env.HYPERDRIVE_ENTERPRISE.connectionString)).toEqual([]);
  });

  it("shows nothing at all when no company is set", async () => {
    const { rows } = await withDatabase((db) => db.query("select * from public.orders"));
    expect(rows).toEqual([]);
  });

  it("changes only A's row on an update with no WHERE", async () => {
    const changed = await asA(async (db) => (await db.query("update public.company_settings set sales_threshold = sales_threshold returning org_id")).rows);
    expect(changed).toEqual([{ org_id: COMPANY_A }]);
  });

  it("refuses to write a row into B", async () => {
    await expect(
      asA((db) => db.query("insert into public.orders (org_id, order_id, order_no, customer_id, order_date) values ($1, 50000, 'FORGED', $2, '2026-01-01')", [COMPANY_B, B_ORDER_ID])),
    ).rejects.toThrow(/row-level security/);
  });
});

// Every tool, resource and prompt with a token that should not work.
async function expectEverythingRefused(token: string) {
  const calls: [string, Record<string, unknown>, string?][] = [
    ...Object.keys(ATTACKS).map((name): [string, Record<string, unknown>, string] => ["tools/call", { name, arguments: {} }, name]),
    ["tools/list", {}],
    ["resources/read", { uri: `stockroom://companies/${COMPANY_B}/settings` }, `stockroom://companies/${COMPANY_B}/settings`],
    ["prompts/get", { name: "company_report" }, "company_report"],
  ];
  for (const [method, params, name] of calls) {
    const message = await mcpAs(token, method, params, name);
    expect(message.result, `${method} ${name ?? ""}`).toBeUndefined();
    expect(message.error?.message).toContain("no longer a member");
  }
}

describe("switching to a company the user doesn't belong to", () => {
  it("refuses everything to a token that names B for a user who isn't in B", async () => {
    await expectEverythingRefused(await tokenFor({ userId: alice.userId, orgId: COMPANY_B }));
  });

  it("refuses to make B the active company of A's browser session", async () => {
    const response = await exports.default.fetch(`${ORIGIN}/api/auth/organization/set-active`, {
      method: "POST",
      headers: { host: HOST, origin: ORIGIN, cookie: alice.cookie, "content-type": "application/json", ...freshAddress() },
      body: JSON.stringify({ organizationId: COMPANY_B }),
    });
    expect(response.status).toBeGreaterThanOrEqual(400);
  });
});

describe("access after removal", () => {
  it("stops a removed member's token on the very next call", async () => {
    const carol = await person(COMPANY_B, "member");
    // The control: while a member, the token works and sees B's data.
    expect((await toolAs(carol.token, "list_orders", { customer: "Zebra" })).text).toContain("ZEBRA-9001");

    expect((await toolAs(bob.token, "remove_member", { email: carol.email })).isError).toBe(false);

    await expectEverythingRefused(carol.token);
  });
});
