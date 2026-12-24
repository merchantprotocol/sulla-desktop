// SPDX-License-Identifier: GPL-2.0-or-later

/** Identifies persisted native exec steps that directly address the Files mount. */
export class ScheduledWorkflowFilesDependencyClassifier {
  private readonly mountRoots = ['/mnt/sulla-files', '/mnt/sulla/files'] as const;

  requiresFilesMount(definition: unknown): boolean {
    if (!definition || typeof definition !== 'object') return false;
    const nodes = (definition as { nodes?: unknown }).nodes;
    if (!Array.isArray(nodes)) return false;

    return nodes.some(node => {
      if (!node || typeof node !== 'object') return false;
      const data = (node as { data?: unknown }).data;
      if (!data || typeof data !== 'object') return false;
      const config = (data as { config?: unknown }).config;
      if (!config || typeof config !== 'object') return false;
      return this.configUsesFilesMount(config as Record<string, unknown>);
    });
  }

  private configUsesFilesMount(config: Record<string, unknown>): boolean {
    const toolName = typeof config.toolName === 'string' ? config.toolName.trim() : '';
    if (toolName !== 'exec' && toolName !== 'meta/exec') return false;

    const defaults = config.defaults && typeof config.defaults === 'object'
      ? config.defaults as Record<string, unknown>
      : {};
    const target = defaults.target ?? config.target;
    if (target !== undefined && target !== null && (typeof target !== 'string' || target.trim() !== 'vm')) return false;

    return this.commandUsesFilesMount(defaults.command)
      || this.commandUsesFilesMount(defaults.cmd)
      || this.commandUsesFilesMount(defaults.cwd);
  }

  private commandUsesFilesMount(value: unknown): boolean {
    const command = typeof value === 'string'
      ? value
      : Array.isArray(value) && value.every(part => typeof part === 'string')
        ? value.join(' ')
        : '';
    if (!command) return false;

    const beforeBoundaries = [' ', '\t', '\n', '\r', '"', "'", '`', '=', ':', '(', ',', '[', '{', '>', '<', ';', '|', '&'];
    const afterBoundaries = [' ', '\t', '\n', '\r', '"', "'", '`', ';', '|', '&', ')', ']', '}', ',', '>'];
    return this.mountRoots.some(root => {
      let index = command.indexOf(root);
      while (index >= 0) {
        const before = command[index - 1];
        const after = command[index + root.length];
        const startsAtBoundary = index === 0 || (before !== undefined && beforeBoundaries.includes(before));
        const endsAtBoundary = after === undefined || after === '/' || after === '*' || after === '?'
          || afterBoundaries.includes(after);
        if (startsAtBoundary && endsAtBoundary) return true;
        index = command.indexOf(root, index + root.length);
      }
      return false;
    });
  }
}
