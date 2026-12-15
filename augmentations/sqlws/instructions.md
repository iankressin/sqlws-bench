/workspace/schema.toml lists this database's tables, columns, types, unique keys and foreign keys.

Before submitting, use sqlws to test a property the question requires. For example, if each order should appear at most once, save a query like this in /workspace/check.sql with the law above it.

```sql
-- @law unique(order_id)
SELECT o.order_id
FROM orders o JOIN payments p ON p.order_id = o.order_id
```

Run `sqlws check --schema /workspace/schema.toml /workspace/check.sql`. Use your actual tables and output names. Other laws include `not_null(col)` and `preserves_sum(orders.amount -> total)`. For aggregates, you can check the joins for duplicate keys before grouping.

FAIL shows example rows. Check whether the question permits that outcome and revise if needed. PASS covers only the stated law within the row bound. An unsupported query gives no verdict. Keep using the live database to check your answer. Submit the full SQL without directives.
