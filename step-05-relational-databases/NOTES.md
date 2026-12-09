Live `/mcp` URL: https://learn-mcp-step-05.laraib28.workers.dev/mcp

# Step 05 notes

> The migrations ran cleanly on the Neon dev branch and then on the fresh step-05 branch (Postgres 18).

## Normalizing the sales spreadsheet

The starting point is `staging.flat_sales`: one row per order line, repeating the customer's and product's details. It causes three anomalies (queries in `db/anomalies.sql`): a customer's city can disagree between rows (update), a product nobody has ordered can't be recorded (insert), and deleting a customer's only order erases the customer (delete).

### First normal form (`002_first_normal_form.sql`)

**Rule:** every cell holds one value, and every row is identified by a key.

**Broken by:** `product_name`, `category`, `unit_price` and `quantity`, which hold comma-separated lists on some rows.

**Fix:** `staging.sales_1nf` has one row per product on an order, keyed by `(org_id, order_no, product_name)`, with numeric price and quantity.

### Second normal form (`003_second_normal_form.sql`)

**Rule:** every non-key column depends on the whole key, not part of it.

**Broken by:** `order_date`, `customer_name`, `customer_email` and `customer_city` (they depend on the order alone), and `category` (on the product alone).

**Fix:** split into `orders_2nf`, `products_2nf` and `order_items_2nf`. Quantity and the price charged depend on both order and product, so they stay on the line.

### Third normal form (`004_third_normal_form.sql`)

**Rule:** no non-key column depends on another non-key column.

**Broken by:** `customer_name` and `customer_city` on `orders_2nf`, which depend on `customer_email`, not on `order_no`.

**Fix:** a `customers` table with one row per customer. A `categories` table is added too. Strictly, 3NF does not require it (a category is a direct fact about a product); it is there so each category is named once and a product can't point at a misspelt one.

**A decision the database can't make:** the sheet gives Madina Mart two cities. The migration takes the city on the latest order.

### The copy kept on purpose: `order_items.unit_price`

`products.list_price` is what a product costs today. `order_items.unit_price` is what the customer was charged then. If totals used the list price, raising the price of cooking oil in June would rewrite the revenue of every earlier month. The two are different facts that happen to start with the same number.

### The company is in every key

Each table's primary key starts with `org_id`, and each foreign key includes it. `orders (org_id, customer_id)` must match a customer of the same company, so the database itself refuses a row that points across companies. This does not stop a query from reading another company's rows: every query must still filter on `org_id`, and row-level security arrives in step 6.

### Constraints

- `NOT NULL` on every column.
- `UNIQUE` per company: customer email, category name, product name, order number.
- `CHECK`: no blank names, an `@` in emails, positive prices and quantities, sensible order dates.

## ER diagram

```mermaid
erDiagram
    CUSTOMERS ||--o{ ORDERS : places
    CATEGORIES ||--o{ PRODUCTS : groups
    ORDERS ||--o{ ORDER_ITEMS : contains
    PRODUCTS ||--o{ ORDER_ITEMS : "is sold as"

    CUSTOMERS {
        text org_id PK
        int customer_id PK
        text name
        text email UK "unique per company"
        text city
    }
    CATEGORIES {
        text org_id PK
        int category_id PK
        text name UK "unique per company"
    }
    PRODUCTS {
        text org_id PK, FK
        int product_id PK
        int category_id FK
        text name UK "unique per company"
        numeric list_price
    }
    ORDERS {
        text org_id PK, FK
        int order_id PK
        text order_no UK "unique per company"
        int customer_id FK
        date order_date
    }
    ORDER_ITEMS {
        text org_id PK, FK
        int order_id PK, FK
        int product_id PK, FK
        int quantity
        numeric unit_price "price charged, a copy on purpose"
    }
```

## Seeding your own company

The migrations load the sample data into the company `demo`. To copy it into yours, get your company ID from the `whoami` tool, then run in this folder:

```
npm run db:seed -- <company id>
```

## The Worker's database role

`005_read_only_role.sql` creates `stockroom_app`, which can only read the sales tables. Its password is set by hand, and the deployed `DATABASE_URL` secret uses it. Migrations and seeding use the owner.

## Testing

- `npm test`: offline tests of sign-in and the tool definitions. No SQL runs.
- `npm run test:db`: runs the migrations from empty and calls the sales tools on real Postgres, on a Neon branch used only for tests (`.env.test`). It deletes that database's tables on every run.

## Departure from AGENTS.md

`compatibility_date` is 2026-12-06, not the day this step was created. Windows Application Control blocked the newer Workers runtime on the build machine, so this step keeps step 4's tool versions.

Practice: 1 C, 2 A, 3 B, 4 A, 5 A, 6 A, 7 C, 8 D, 9 B, 10 C (5/10)

Reflection
1. I learned how to normalize a messy sales spreadsheet into separate tables, so each fact, like a customer's city, is stored only once. I also created Neon branches (step-05, dev and test) to try things safely.
2. The hardest part was managing the separate connection strings and credentials for each branch. I solved it by keeping each one in its own git-ignored file or Wrangler secret, and never pasting passwords in chat.
3. Next I will revise my weak areas from the practice questions: migrations, secrets, and fixed queries behind tools.