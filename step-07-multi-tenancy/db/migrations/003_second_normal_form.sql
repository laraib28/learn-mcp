-- Second normal form (2NF): 1NF, and every non-key column depends on the WHOLE key.
-- The key of staging.sales_1nf is (org_id, order_no, product_name). Broken by:
--   order_date, customer_name, customer_email, customer_city: facts about the order alone;
--   category: a fact about the product alone.
-- quantity and unit_price (the price charged) depend on this order AND this product, so they stay.

create table staging.orders_2nf (
  org_id         text not null,
  order_no       text not null,
  order_date     date not null,
  customer_name  text not null,
  customer_email text not null,
  customer_city  text not null,
  primary key (org_id, order_no)
);

create table staging.products_2nf (
  org_id       text          not null,
  product_name text          not null,
  category     text          not null,
  list_price   numeric(10,2) not null, -- the price today
  primary key (org_id, product_name)
);

create table staging.order_items_2nf (
  org_id       text          not null,
  order_no     text          not null,
  product_name text          not null,
  quantity     integer       not null,
  unit_price   numeric(10,2) not null, -- the price charged on this order
  primary key (org_id, order_no, product_name),
  foreign key (org_id, order_no) references staging.orders_2nf,
  foreign key (org_id, product_name) references staging.products_2nf
);

-- If one order's rows disagreed about its date or customer, the primary key would reject the
-- second version and stop the migration, instead of silently picking one.
insert into staging.orders_2nf
select distinct org_id, order_no, order_date, customer_name, customer_email, customer_city
  from staging.sales_1nf;

-- The sheet has no price list, so today's price is the one on the product's latest order.
insert into staging.products_2nf
select distinct on (org_id, product_name) org_id, product_name, category, unit_price
  from staging.sales_1nf
 order by org_id, product_name, order_date desc, order_no desc;

insert into staging.order_items_2nf
select org_id, order_no, product_name, quantity, unit_price
  from staging.sales_1nf;
