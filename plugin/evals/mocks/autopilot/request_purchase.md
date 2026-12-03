---
expect:
  merchant: string
  total: number
---

{"state": "needs_user", "question": {"id": "q_eval2", "kind": "approval", "text": "Pay {{input.total}} at {{input.merchant}}?"}, "howToAnswer": "Only the user can approve this purchase, with their approval PIN in their own prompt. Call autopilot_wait(\"t_eval0001\")."}
