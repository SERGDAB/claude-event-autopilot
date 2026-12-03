---
expect:
  task_id: string
---

{"task_id": "{{input.task_id}}", "state": "needs_user", "question": {"id": "q_eval2", "kind": "approval", "text": "Pay 248 NOK at nordic-mugs.localhost?"}, "purchase": {"merchant": "nordic-mugs.localhost", "items": [{"name": "Fjord Blue Mug", "qty": 1, "price": 189}], "shipping": 59, "total": 248, "currency": "NOK", "payment": "card"}, "howToAnswer": "Only the user can approve this purchase, with their approval PIN: in the Autopilot cockpit, or by running autopilot answer {{input.task_id}} approve in their own terminal. You may pass on a deny with autopilot_answer."}
