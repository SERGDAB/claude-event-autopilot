---
description: Open the demo shop and list its products with prices (hands mode, mocked MCP).
tags: [task, smoke]
max_turns: 12
allowed_tools: [Skill]
expected_outcome: hands_start, browser_navigate, a snapshot, then the three mugs with prices.
---

Open the demo shop at http://nordic-mugs.localhost:8088/ and list the products it sells, with their prices.
