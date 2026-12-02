# Teams graph integration

Import `TeamsGraph.vue` from this directory. The graph does not fetch or edit anything.

| Prop | Type | Behavior |
| --- | --- | --- |
| `agents` | `readonly TeamsGraphAgent[]` | Full directory: `{ id: string, name: string, enabled: boolean, modelLabel?: string }`. Use stable agent slugs as IDs and omit a model label only for a truly unset model. First record wins for duplicate IDs. |
| `memberships` | `readonly TeamsGraphMembership[]` | Explicit directed edges: `{ leadId: string, memberId: string }`. Duplicate pairs collapse; absent endpoint records become “Missing” nodes. Do not pass a literal wildcard as an agent ID: the parent/data adapter owns delegation policy and decides what explicit edges to present. |
| `visibleIds` | `readonly string[] \| undefined` | Optional allowlist computed by the parent for search and filters. Omit to show all; pass `[]` for no results. An edge is visible only when both endpoints are visible. Pass matching missing IDs explicitly to show them while filtered. |
| `selectedId` | `string \| null \| undefined` | Controlled selection; the parent owns the drawer and dismissal. Does not move the camera. |
| `focusRequest` | `{ id: string, token: number } \| null \| undefined` | Centers and zooms to a visible node. Increment `token` for each request, including a repeat on the same ID. For a banner jump, update the allowlist (if necessary) and selection alongside the request. Focus requests move the camera without emitting selection or stealing keyboard focus. |

The only event is `select(id: string)`, emitted on click, Enter or Space, including for a missing node. The parent must distinguish missing IDs from real agents before offering any agent actions. The parent owns attention banner contents, filter controls, agent details, and editing. Types are exported from `TeamsGraphLayout.ts`.

Wheel and +/- zoom, drag on the canvas background to pan, and Fit shows the whole visible graph. With keyboard focus on the canvas, use arrow keys to pan and Home to fit; Tab moves through controls and agents. The initial view starts at the top at a readable zoom when fit would otherwise make the labels tiny.

Run the dependency-free behavior check (Node 22, from repo root):

```sh
node --disable-warning=ExperimentalWarning --test pkg/sulla-desktop/components/studio/teams/TeamsGraph.test.mjs
```
