# Step 8: Search by meaning with pgvector

Live URL: https://learn-mcp-step-08.laraib28.workers.dev/mcp

Defence video: (add the link here after I record it)

## What I built
My server can now search a company's sales policy by meaning, using pgvector on Neon. Every answer cites the document and the line it came from. When the policy does not cover the question, it abstains and says so instead of guessing.

## Numbers from my eval
- Found in top 3: 10 of 10
- Correct abstentions: 2 of 2
- Threshold: changed from 0.5 to 0.59. My lowest correct passage scored 0.623 and my highest question that should abstain scored 0.559, so 0.59 sits in the middle of the gap.

## Two companies, two answers
- Company 1 (Brightline): discount limit without approval is 10%, and above that the Sales Manager must approve in writing.
- Company 2 (Cedar Ridge): the limit is 5%, and above that the owner must approve in writing.
- I tested both in ChatGPT, and each company only saw its own policy. A question that is not in the policy (parking permits, cryptocurrency) was answered with "not covered".

## Why Wrangler and not cf
Windows Application Control blocked the newer runtime that cf needs, so I kept Wrangler as in step 7.

## Reflection
1. Today I learned that policy rules are kept separate for each company, so one company never sees the other's rules.
2. The Cloudflare IDs (Hyperdrive, KV, D1) were easy to mix up, and I had to keep them different from step 7.
3. The testing was hard for me, and I found some weak areas in it.
