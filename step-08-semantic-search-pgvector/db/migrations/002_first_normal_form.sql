-- First normal form (1NF): every cell holds one value, and every row is identified by a key.
-- Broken in staging.flat_sales by product_name, category, unit_price and quantity, where some
-- cells hold lists such as 'Mango Juice 1L, Laundry Powder 2kg'.
-- The fix: one row per product on an order, with real numbers for price and quantity.
-- staging.flat_sales is kept unchanged, so the two designs can be compared.

create table staging.sales_1nf (
  org_id         text          not null,
  order_no       text          not null,
  product_name   text          not null,
  order_date     date          not null,
  customer_name  text          not null,
  customer_email text          not null,
  customer_city  text          not null,
  category       text          not null,
  unit_price     numeric(10,2) not null,
  quantity       integer       not null,
  primary key (org_id, order_no, product_name)
);

-- The four lists are split side by side: the first name goes with the first price, and so on.
-- If one list were shorter, its missing value would be null and NOT NULL would stop the migration.
insert into staging.sales_1nf
  (org_id, order_no, product_name, order_date, customer_name, customer_email, customer_city, category, unit_price, quantity)
select f.org_id, f.order_no, item.product_name, f.order_date, f.customer_name, f.customer_email, f.customer_city,
       item.category, item.unit_price::numeric, item.quantity::integer
  from staging.flat_sales f
 cross join lateral unnest(
         string_to_array(f.product_name, ', '),
         string_to_array(f.category, ', '),
         string_to_array(f.unit_price, ', '),
         string_to_array(f.quantity, ', ')
       ) as item(product_name, category, unit_price, quantity);
