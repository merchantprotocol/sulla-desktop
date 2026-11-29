---
slug: sulla-decide-approval
label: Handle Sulla Decide approvals
trigger_when: When a tool call, publication request, or irreversible side effect is waiting for human approval in chat or Decide.
trigger_actions: [approve tool call, deny request, defer decision, review approval]
trigger_phrases: [Decide, approval request, approve, deny, defer]
scope: [sulla-decide]
---

**Do:**
1. Open the pending request in its chat card or on Decide and inspect the original conversation and tool call. Both surfaces show the same record and decision id.
2. Never decide an approval for the human. The human can approve, deny, answer, or defer an existing request from either surface; the same action settles both views and the waiting call.
3. Confirm the response reports `settled: true` before showing acceptance to a remote client.
4. Create a new request in its original context only after the old request is terminal: answered, denied, or expired.

**Don't:** post a second copy or re-ask a live request. Treat a snapshot as authorization or replay a request after expiry.
