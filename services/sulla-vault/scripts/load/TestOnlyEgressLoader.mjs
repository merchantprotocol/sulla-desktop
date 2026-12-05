// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

const UPSTREAM_CLIENT_MODULE = /\/dist\/localAuthority\/UpstreamHttpClient\.js(?:\?.*)?$/;
const INITIAL_RESOLVER_CALL = 'const pinnedAddresses = await this.resolvePinnedAddresses(url.hostname, {}, 1, timeline);';
const RETRY_RESOLVER_CALL = 'this.resolvePinnedAddresses(target.hostname, { fresh: true }, 1, options.timeline).then(fresh => {';
const TEST_POLICY_IMPORT = 'import { TestOnlyEgressPolicy } from "file:///opt/loadtest/TestOnlyEgressPolicy.mjs";\n';

/** A narrow ESM load hook that changes only the shipped upstream target validation call. */
export class TestOnlyEgressLoader {
  async resolve(specifier, context, nextResolve) {
    return nextResolve(specifier, context);
  }

  async load(url, context, nextLoad) {
    const loaded = await nextLoad(url, context);
    if (!UPSTREAM_CLIENT_MODULE.test(new URL(url).pathname)) return loaded;
    if (loaded.format !== 'module' || loaded.source === undefined) {
      throw new Error('Test-only preload refused: shipped upstream client is not an ESM module');
    }
    return { ...loaded, source: this.transformUpstreamClientSource(String(loaded.source)) };
  }

  transformUpstreamClientSource(source) {
    const initialCount = source.split(INITIAL_RESOLVER_CALL).length - 1;
    const retryCount = source.split(RETRY_RESOLVER_CALL).length - 1;
    if (initialCount !== 1 || retryCount !== 1) {
      throw new Error('Test-only preload refused: shipped upstream validation and retry hooks did not each match exactly once');
    }
    const initialReplacement = 'const pinnedAddresses = await new TestOnlyEgressPolicy(process.env.LOADTEST_SYNTHETIC_UPSTREAM)'
      + '.resolveTarget(url, hostname => this.resolvePinnedAddresses(hostname, {}, 1, timeline));';
    const retryReplacement = 'new TestOnlyEgressPolicy(process.env.LOADTEST_SYNTHETIC_UPSTREAM)'
      + '.resolveTarget(target, hostname => this.resolvePinnedAddresses(hostname, { fresh: true }, 1, options.timeline)).then(fresh => {';
    const withInitialHook = source.replace(INITIAL_RESOLVER_CALL, initialReplacement);
    return `${ TEST_POLICY_IMPORT }${ withInitialHook.replace(RETRY_RESOLVER_CALL, retryReplacement) }`;
  }
}

export async function resolve(specifier, context, nextResolve) {
  return new TestOnlyEgressLoader().resolve(specifier, context, nextResolve);
}

export async function load(url, context, nextLoad) {
  return new TestOnlyEgressLoader().load(url, context, nextLoad);
}
