-- An HNSW index for the nearest-passage search (book lesson 19.14): it finds near neighbours without
-- measuring every row. vector_cosine_ops matches the <=> operator the search uses, and the search
-- orders by that operator itself with a LIMIT, which is the only shape this index can serve.
--
-- At this step's size the planner reads every row instead and ignores the index (see
-- npm run explain:vector). It is here so it is ready when a company's passages number in the
-- thousands. The index is approximate and spans ALL companies: see src/policy-query.ts for how a
-- search stays complete for a small company in a big table.
create index policy_passages_embedding_hnsw on public.policy_passages using hnsw (embedding vector_cosine_ops);
