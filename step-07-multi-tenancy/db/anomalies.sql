-- The three anomalies of staging.flat_sales. Run with `npm run db:anomalies`, which rolls
-- everything back. In Neon's SQL editor, keep the begin and rollback lines.
-- Predict each result before you run it.
begin;
-- Row-level security: act as the demo company for this transaction.
select set_config('app.tenant_id', 'demo', true);

-- UPDATE anomaly: one fact (where a customer is) is stored on every row, so it can disagree.
-- Query 1: this customer has two cities. Which is right? The table cannot say.
select customer_name, customer_city, count(*) as lines, min(order_date) as first_seen, max(order_date) as last_seen
  from staging.flat_sales
 where org_id = 'demo' and customer_name = 'Madina Mart'
 group by customer_name, customer_city
 order by first_seen;

-- Query 2: renaming one customer's city on a single order leaves every other row unchanged.
update staging.flat_sales set customer_city = 'Gwadar'
 where org_id = 'demo'
   and order_no = (select max(order_no) from staging.flat_sales where org_id = 'demo' and customer_name = 'Karachi Foods');

select customer_city, count(*) as lines
  from staging.flat_sales
 where org_id = 'demo' and customer_name = 'Karachi Foods'
 group by customer_city
 order by lines desc;

-- INSERT anomaly: a new product cannot be recorded until somebody orders it, because every
-- row must also have an order and a customer. This statement is meant to fail.
savepoint insert_anomaly;
insert into staging.flat_sales (org_id, line_no, product_name, category, unit_price)
values ('demo', 100000, 'Green Tea 200g', 'Beverages', '650');
rollback to savepoint insert_anomaly;

-- DELETE anomaly: cancelling a customer's only order erases the customer too.
select order_no, customer_name, customer_email, customer_city, product_name
  from staging.flat_sales
 where org_id = 'demo' and customer_name = 'Quetta Dry Fruits';

delete from staging.flat_sales where org_id = 'demo' and customer_name = 'Quetta Dry Fruits';

select count(*) as rows_that_still_know_this_customer
  from staging.flat_sales
 where org_id = 'demo' and customer_email = 'contact@quettadry.example.com';

rollback;
