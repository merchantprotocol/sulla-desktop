# Extension Contract v1

This document is the canonical Extension Contract v1 reference.

## Additive action and transform hook contract

The original v1 hooks keep their existing `HookDecision` and deny behavior. The new names use a separate non-authorizing contract:

- Actions: `on_chat_message_committed`, `on_agent_job_terminal`. Their return values are ignored.
- Filters: `workflow_input`, `tool_result_for_consumer`. A filter can replace only the previous value by returning an explicit `{ value: ... }` envelope; it cannot deny, route, authorize, or change credentials.
- Callbacks run by ascending priority (default `10`), then by registration order. Grants and enabled state are checked before every invocation. Duplicate declarations are collapsed, and removing a registration is idempotent.
- Payloads and filter results must match a strict allowlisted schema and the size/depth/time bounds (16 KiB serialized, depth 8, at most 5 seconds waiting). Handlers receive a frozen isolated projection. Invalid values, errors, and timeouts preserve the last valid filter value and emit payload-free audit outcomes.

No fields for the four new DTOs have been approved yet. Their public payload types are intentionally empty, and the production registry has no schema configured, so these names do not currently dispatch function callbacks. Keep real event fields out until the owning consumer has approved an exact allowlist. New function-hook invocations also skip run history, callback-text diagnostics, Vault integrations, and browser capabilities.

The synthetic adapter test binds explicit test-only host schemas to a local `HookRegistry` and passes that registry plus fixture function definitions to `reloadExtensionHooks`; it then exercises the real loader adapter and structured function runner. The production `extensionHooks` singleton remains schema-less, and no real consumer data is enabled by this test seam.

The following trusted-function example documents the callback envelope only; it is not enabled against real events until a per-hook schema is approved:

```yaml
hooks:
  - name: on_chat_message_committed
    priority: 10
  - name: workflow_input
    priority: 10
```

```js
// The runtime passes { hook, payload } as the function's structured inputs.
export async function run(input) {
  if (input.hook === 'on_chat_message_committed') {
    // Action return values are ignored. No message body or event fields are exposed yet.
    return { recorded: true };
  }

  if (input.hook === 'workflow_input') {
    // Filters must explicitly return a validated replacement. With the current
    // empty projection this is a pass-through; unapproved fields are rejected.
    return { value: input.payload };
  }
}
```
