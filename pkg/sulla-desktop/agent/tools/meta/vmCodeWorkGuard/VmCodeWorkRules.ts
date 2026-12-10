// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

/** What one code-work command would write, relative to its working directory. */
export interface VmCodeWorkMatch {
  /** Short label for logs, e.g. `git clone`. */
  readonly action: string;
  /** Paths the command writes into; relative paths are resolved against `cwd`. */
  readonly targets: readonly string[];
  /** Working-directory override the command itself sets (`git -C`, `npm --prefix`). */
  readonly cwdOverride?: string;
}

/** One blocked command family. Returns undefined when the words are not that command. */
export interface VmCodeWorkRule {
  match(words: readonly string[]): VmCodeWorkMatch | undefined;
}

/** Separates positional arguments from options, given which options take a value. */
export class CommandArgumentReader {
  constructor(
    private readonly valueOptions: ReadonlySet<string>,
  ) {}

  /** Positional words, plus the values of the requested options (last one wins). */
  read(words: readonly string[], wanted: ReadonlySet<string> = new Set()): { positionals: string[]; options: Map<string, string> } {
    const positionals: string[] = [];
    const options = new Map<string, string>();
    let endOfOptions = false;

    for (let i = 0; i < words.length; i++) {
      const word = words[i];
      if (endOfOptions || !word.startsWith('-') || word === '-') {
        positionals.push(word);
        continue;
      }
      if (word === '--') {
        endOfOptions = true;
        continue;
      }
      const eq = word.indexOf('=');
      if (word.startsWith('--') && eq > 0) {
        const name = word.slice(0, eq);
        if (wanted.has(name)) options.set(name, word.slice(eq + 1));
        continue;
      }
      if (this.valueOptions.has(word) || wanted.has(word)) {
        if (i + 1 < words.length) {
          if (wanted.has(word)) options.set(word, words[i + 1]);
          i++;
        }
      }
    }

    return { positionals, options };
  }
}

/** `git clone`, `git worktree add` and `git init` create checkouts. */
export class GitCheckoutRule implements VmCodeWorkRule {
  private readonly globalValueOptions = new Set(['-C', '-c', '--git-dir', '--work-tree', '--namespace', '--exec-path', '--config-env']);
  private readonly cloneArgs = new CommandArgumentReader(new Set([
    '-b', '--branch', '-o', '--origin', '--depth', '--reference', '--reference-if-able', '--separate-git-dir',
    '-c', '--config', '--template', '-u', '--upload-pack', '--filter', '-j', '--jobs', '--shallow-since',
    '--shallow-exclude', '--server-option', '--bundle-uri', '--ref-format',
  ]));
  private readonly worktreeArgs = new CommandArgumentReader(new Set(['-b', '-B', '--reason']));
  private readonly initArgs = new CommandArgumentReader(new Set(['--template', '--separate-git-dir', '-b', '--initial-branch', '--object-format', '--ref-format', '--shared']));

  match(words: readonly string[]): VmCodeWorkMatch | undefined {
    if (words[0] !== 'git') return undefined;

    let cwdOverride: string | undefined;
    let i = 1;
    for (; i < words.length && words[i].startsWith('-'); i++) {
      if (words[i] === '-C' && i + 1 < words.length) {
        // Repeated -C options compose, like `cd a && cd b`.
        cwdOverride = cwdOverride && !words[i + 1].startsWith('/') ? `${ cwdOverride }/${ words[i + 1] }` : words[i + 1];
        i++;
      } else if (this.globalValueOptions.has(words[i])) {
        i++;
      }
    }
    const sub = words[i];
    const rest = words.slice(i + 1);

    if (sub === 'clone') {
      const { positionals, options } = this.cloneArgs.read(rest, new Set(['--separate-git-dir']));
      if (!positionals.length) return undefined;
      const dest = positionals[1] ?? this.defaultCloneDirectory(positionals[0]);
      const targets = [dest, ...(options.has('--separate-git-dir') ? [options.get('--separate-git-dir') as string] : [])];
      return { action: 'git clone', targets, cwdOverride };
    }
    if (sub === 'worktree' && rest[0] === 'add') {
      const { positionals } = this.worktreeArgs.read(rest.slice(1));
      if (!positionals.length) return undefined;
      return { action: 'git worktree add', targets: [positionals[0]], cwdOverride };
    }
    if (sub === 'init') {
      const { positionals, options } = this.initArgs.read(rest, new Set(['--separate-git-dir']));
      const targets = [positionals[0] ?? '.', ...(options.has('--separate-git-dir') ? [options.get('--separate-git-dir') as string] : [])];
      return { action: 'git init', targets, cwdOverride };
    }

    return undefined;
  }

  /** Git's own rule: the last path component of the URL, minus `.git`. */
  private defaultCloneDirectory(source: string): string {
    const trimmed = source.replace(/[/\\]+$/, '').replace(/\.git$/, '').replace(/[/\\]+$/, '');
    const name = trimmed.split(/[/:\\]/).pop() || 'repo';

    return name;
  }
}

/** npm / yarn / pnpm / bun dependency installs write node_modules where they run. */
export class NodePackageInstallRule implements VmCodeWorkRule {
  private readonly installVerbs: Record<string, ReadonlySet<string>> = {
    npm:  new Set(['install', 'i', 'in', 'ins', 'inst', 'insta', 'instal', 'isnt', 'isnta', 'isntal', 'isntall', 'ci', 'clean-install', 'add', 'install-clean', 'install-ci-test', 'install-test', 'it', 'cit']),
    yarn: new Set(['install', 'add']),
    pnpm: new Set(['install', 'i', 'add', 'ci']),
    bun:  new Set(['install', 'i', 'add', 'a']),
  };
  private readonly dirOptions = new Set(['--prefix', '-C', '--cwd', '--dir']);
  private readonly args = new CommandArgumentReader(new Set(['--registry', '--cache', '--userconfig', '--workspace', '-w', '--filter', '--loglevel', '--omit', '--include', '--save-prefix', '--tag']));

  match(words: readonly string[]): VmCodeWorkMatch | undefined {
    const verbs = this.installVerbs[words[0]];
    if (!verbs) return undefined;

    const { positionals, options } = this.args.read(words.slice(1), this.dirOptions);
    // A bare `yarn` is `yarn install`.
    const verb = positionals[0] ?? (words[0] === 'yarn' ? 'install' : undefined);
    if (!verb || !verbs.has(verb)) return undefined;
    if (words.includes('-g') || words.includes('--global') || words.includes('--location=global')) return undefined;

    const dir = [...this.dirOptions].map(name => options.get(name)).find(Boolean);

    return { action: `${ words[0] } ${ verb }`, targets: ['.'], cwdOverride: dir };
  }
}

/** `pip install` (also `python -m pip install`) run in or targeting a guarded directory. */
export class PipInstallRule implements VmCodeWorkRule {
  private readonly targetOptions = new Set(['-t', '--target', '--prefix', '--root', '-e', '--editable']);
  private readonly args = new CommandArgumentReader(new Set(['-r', '--requirement', '-c', '--constraint', '-i', '--index-url', '--extra-index-url', '-f', '--find-links', '--python-version', '--platform', '--src']));

  match(words: readonly string[]): VmCodeWorkMatch | undefined {
    let rest: readonly string[];
    if (/^pip[0-9.]*$/.test(words[0])) {
      rest = words.slice(1);
    } else if (/^python[0-9.]*$/.test(words[0]) && words[1] === '-m' && /^pip[0-9.]*$/.test(words[2] ?? '')) {
      rest = words.slice(3);
    } else {
      return undefined;
    }
    const { positionals, options } = this.args.read(rest, this.targetOptions);
    if (positionals[0] !== 'install') return undefined;

    const targets = ['.', ...[...this.targetOptions].map(name => options.get(name)).filter((v): v is string => !!v)];

    return { action: 'pip install', targets };
  }
}

/** `cargo build` / `cargo fetch` fill `target/` and the registry where they run. */
export class CargoBuildRule implements VmCodeWorkRule {
  private readonly verbs = new Set(['build', 'b', 'fetch']);
  private readonly pathOptions = new Set(['--target-dir', '--manifest-path']);
  private readonly args = new CommandArgumentReader(new Set(['-p', '--package', '--target', '--features', '-F', '-j', '--jobs', '--profile', '--bin', '--example', '--test', '--bench', '--config', '-Z', '--color', '--message-format']));

  match(words: readonly string[]): VmCodeWorkMatch | undefined {
    if (words[0] !== 'cargo') return undefined;
    const rest = words.slice(1).filter(word => !word.startsWith('+')); // toolchain selector
    const { positionals, options } = this.args.read(rest, this.pathOptions);
    if (!this.verbs.has(positionals[0])) return undefined;

    const targets = ['.'];
    const targetDir = options.get('--target-dir');
    const manifest = options.get('--manifest-path');
    if (targetDir) targets.push(targetDir);
    if (manifest) targets.push(manifest.replace(/\/[^/]*$/, '') || '.');

    return { action: `cargo ${ positionals[0] }`, targets };
  }
}

/** `mkdir`, `cp` and `ln` create new entries at their destination. */
export class PathCreateRule implements VmCodeWorkRule {
  private readonly mkdirArgs = new CommandArgumentReader(new Set(['-m', '--mode', '--context']));
  private readonly copyArgs = new CommandArgumentReader(new Set(['-S', '--suffix', '--backup', '--reflink', '--sparse', '--preserve', '--no-preserve', '--context']));
  private readonly targetDirOptions = new Set(['-t', '--target-directory']);

  match(words: readonly string[]): VmCodeWorkMatch | undefined {
    if (words[0] === 'mkdir') {
      const { positionals } = this.mkdirArgs.read(words.slice(1));
      return positionals.length ? { action: 'mkdir', targets: positionals } : undefined;
    }
    if (words[0] === 'cp' || words[0] === 'ln') {
      const { positionals, options } = this.copyArgs.read(words.slice(1), this.targetDirOptions);
      const targetDir = options.get('-t') ?? options.get('--target-directory');
      if (targetDir) return { action: words[0], targets: [targetDir] };
      // `ln -s target` with one operand links into the current directory.
      if (positionals.length === 1 && words[0] === 'ln') return { action: 'ln', targets: ['.'] };
      if (positionals.length < 2) return undefined;
      return { action: words[0], targets: [positionals[positionals.length - 1]] };
    }

    return undefined;
  }
}

/** The default blocked command families. */
export class DefaultVmCodeWorkRules {
  create(): VmCodeWorkRule[] {
    return [new GitCheckoutRule(), new NodePackageInstallRule(), new PipInstallRule(), new CargoBuildRule(), new PathCreateRule()];
  }
}
