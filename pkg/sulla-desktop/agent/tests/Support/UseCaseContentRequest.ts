// SPDX-License-Identifier: GPL-2.0-or-later

/**
 * Files test doubles use this to recognise SullaUseCaseFiles' published-content read,
 * `GET /v1/local/system-areas/use-case-content?fileId=…&versionId=…` (since #4507).
 */
export class UseCaseContentRequest {
  static readonly PATH = '/v1/local/system-areas/use-case-content';

  private constructor(readonly fileId: string, readonly versionId: string) {}

  /** The requested file and version, or undefined when the endpoint is any other Files request. */
  static parse(endpoint: string): UseCaseContentRequest | undefined {
    const url = new URL(endpoint, 'http://files.test');
    if (url.pathname !== UseCaseContentRequest.PATH) return undefined;
    const fileId = url.searchParams.get('fileId');
    const versionId = url.searchParams.get('versionId');
    return fileId && versionId ? new UseCaseContentRequest(fileId, versionId) : undefined;
  }
}
