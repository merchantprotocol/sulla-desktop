// SPDX-License-Identifier: GPL-2.0-or-later

export interface TeamsGraphAgent {
  id: string;
  name: string;
  enabled: boolean;
  /** Resolved model label; omit only when truly unset. */
  modelLabel?: string;
  /** Compact model name shown on the node; the full label remains in its tooltip and accessible name. */
  modelChipLabel?: string;
  modelAvailability?: 'ready' | 'waiting' | 'unavailable';
  modelPending?: boolean;
}

export interface TeamsGraphMembership {
  leadId: string;
  memberId: string;
}

export interface TeamsGraphFocusRequest {
  id: string;
  /** Change for every request, even when focusing the same node twice. */
  token: number;
}

export const NODE_WIDTH = 224;
export const NODE_HEIGHT = 66;
const COLUMN_GAP = 44;
const ROW_STEP = 120;
const MAX_COLUMNS = 5;

export interface GraphNode extends TeamsGraphAgent {
  missing: boolean;
  lead: boolean;
  x: number;
  y: number;
}

export interface GraphEdge extends TeamsGraphMembership {
  key: string;
  problem: boolean;
  path: string;
}

export class TeamsGraphLayout {
  readonly nodes: GraphNode[] = [];
  readonly edges: GraphEdge[] = [];
  readonly byId = new Map<string, GraphNode>();
  readonly width: number;
  readonly height: number;
  private readonly incident = new Map<string, GraphEdge[]>();

  modelChipText(node: GraphNode) {
    const label = node.modelChipLabel || node.modelLabel || (node.missing ? 'Missing' : 'Default');
    const visibleCharacters = 20;
    return label.length > visibleCharacters ? `${label.slice(0, visibleCharacters).trimEnd()}…` : label;
  }

  modelAvailabilityText(node: GraphNode): string {
    if (node.modelPending) return 'Pending model change (not live)';
    if (node.modelAvailability === 'waiting') return 'Model waiting';
    if (node.modelAvailability === 'unavailable') return 'Model unavailable';
    return '';
  }

  constructor(agents: readonly TeamsGraphAgent[], memberships: readonly TeamsGraphMembership[], visibleIds?: readonly string[]) {
    const directory = new Map<string, TeamsGraphAgent>();
    for (const agent of agents) {
      if (!directory.has(agent.id)) directory.set(agent.id, agent);
    }

    const memberIds = new Set<string>();
    const leadIds = new Set<string>();
    const ids = new Set(directory.keys());
    const allEdges = new Map<string, TeamsGraphMembership>();
    const outbound = new Map<string, string[]>();
    for (const membership of memberships) {
      const { leadId, memberId } = membership;
      const key = JSON.stringify([leadId, memberId]);
      if (allEdges.has(key)) continue;
      allEdges.set(key, membership);
      leadIds.add(leadId);
      memberIds.add(memberId);
      ids.add(leadId);
      ids.add(memberId);
      const children = outbound.get(leadId) ?? [];
      children.push(memberId);
      outbound.set(leadId, children);
    }

    // Assign shortest distance from any root. Seed rootless cycles separately;
    // each vertex is visited once, even for reciprocal and self memberships.
    const layers = new Map<string, number>();
    const roots = [...leadIds].filter(id => !memberIds.has(id));
    this.walk(roots, outbound, layers);
    for (const id of leadIds) {
      if (!layers.has(id)) this.walk([id], outbound, layers);
    }

    const visible = visibleIds && new Set(visibleIds);
    const groups = new Map<number, string[]>();
    for (const id of ids) {
      if (visible && !visible.has(id)) continue;
      const layer = layers.get(id) ?? Number.MAX_SAFE_INTEGER;
      const group = groups.get(layer) ?? [];
      group.push(id);
      groups.set(layer, group);
    }
    const columns = Math.max(1, ...[...groups.values()].map(group => Math.min(MAX_COLUMNS, group.length)));
    const contentWidth = columns * (NODE_WIDTH + COLUMN_GAP) - COLUMN_GAP;
    this.width = contentWidth + COLUMN_GAP * 2;
    let row = 0;
    for (const [, group] of [...groups].sort(([a], [b]) => a - b)) {
      const rowCount = Math.ceil(group.length / columns);
      const rowSize = Math.ceil(group.length / rowCount);
      for (let i = 0; i < group.length; i += rowSize, row++) {
        const chunk = group.slice(i, i + rowSize);
        const chunkWidth = chunk.length * (NODE_WIDTH + COLUMN_GAP) - COLUMN_GAP;
        chunk.forEach((id, column) => {
          const agent = directory.get(id);
          const node: GraphNode = {
            ...(agent ?? { id, name: id, enabled: false }),
            missing: !agent,
            lead: leadIds.has(id),
            x:    (this.width - chunkWidth) / 2 + column * (NODE_WIDTH + COLUMN_GAP),
            y:    28 + row * ROW_STEP,
          };
          this.nodes.push(node);
          this.byId.set(id, node);
        });
      }
    }
    this.height = row ? 28 + (row - 1) * ROW_STEP + NODE_HEIGHT + 28 : 0;

    for (const [key, membership] of allEdges) {
      const from = this.byId.get(membership.leadId);
      const to = this.byId.get(membership.memberId);
      if (!from || !to) continue;
      const edge = { ...membership, key, problem: !to.enabled, path: this.route(from, to) };
      this.edges.push(edge);
      for (const id of new Set([from.id, to.id])) {
        const adjacent = this.incident.get(id) ?? [];
        adjacent.push(edge);
        this.incident.set(id, adjacent);
      }
    }
  }

  neighborhood(id: string | null) {
    const nodes = new Set<string>();
    const edges = new Set<string>();
    if (id !== null && this.byId.has(id)) {
      nodes.add(id);
      for (const edge of this.incident.get(id) ?? []) {
        nodes.add(edge.leadId);
        nodes.add(edge.memberId);
        edges.add(edge.key);
      }
    }

    return { nodes, edges };
  }

  private walk(seeds: string[], outbound: Map<string, string[]>, layers: Map<string, number>) {
    const queue = [...seeds];
    for (const seed of seeds) layers.set(seed, 0);
    for (let i = 0; i < queue.length; i++) {
      const id = queue[i];
      const nextLayer = (layers.get(id) ?? 0) + 1;
      for (const child of outbound.get(id) ?? []) {
        if (layers.has(child)) continue;
        layers.set(child, nextLayer);
        queue.push(child);
      }
    }
  }

  private route(from: GraphNode, to: GraphNode) {
    const x1 = from.x + NODE_WIDTH / 2;
    const x2 = to.x + NODE_WIDTH / 2;
    const y1 = from.y + NODE_HEIGHT;
    const y2 = to.y - 3;
    if (to.y - from.y === ROW_STEP) {
      const mid = (y1 + y2) / 2;
      return `M${x1} ${y1} C${x1} ${mid} ${x2} ${mid} ${x2} ${y2}`;
    }

    // Skip-level and return edges use the outer gutter, clear of intermediate cards.
    const lane = this.width - 20;
    return `M${x1} ${y1} C${x1} ${y1 + 16} ${lane} ${y1 + 16} ${lane} ${y1} L${lane} ${y2} C${lane} ${y2 - 16} ${x2} ${y2 - 16} ${x2} ${y2}`;
  }
}
