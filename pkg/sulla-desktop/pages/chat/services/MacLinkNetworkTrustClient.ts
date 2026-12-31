// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import {
  NetworkTrustChannels,
  type NetworkTrustAnswerResult,
  type NetworkTrustDecision,
  type NetworkTrustNetwork,
  type NetworkTrustQuestion,
} from '@pkg/shared/macLinkNetworkTrust';

export interface MacLinkNetworkTrustIpc {
  invoke(channel: string, ...args: unknown[]): Promise<unknown>;
  on(channel: string, listener: (event: unknown, ...args: unknown[]) => void): unknown;
  removeListener(channel: string, listener: (event: unknown, ...args: unknown[]) => void): unknown;
}

/** Renderer-owned adapter for network trust prompts and saved network decisions. */
export class MacLinkNetworkTrustClient {
  constructor(private readonly ipc: MacLinkNetworkTrustIpc) {}

  answer(key: string, decision: NetworkTrustDecision): Promise<NetworkTrustAnswerResult> {
    return this.ipc.invoke(NetworkTrustChannels.answer, { key, decision }) as Promise<NetworkTrustAnswerResult>;
  }

  networks(): Promise<NetworkTrustNetwork[]> {
    return this.ipc.invoke(NetworkTrustChannels.networks) as Promise<NetworkTrustNetwork[]>;
  }

  setDecision(key: string, decision: Extract<NetworkTrustDecision, 'trusted' | 'public'>): Promise<NetworkTrustAnswerResult> {
    return this.ipc.invoke(NetworkTrustChannels.setDecision, { key, decision }) as Promise<NetworkTrustAnswerResult>;
  }

  forget(key: string): Promise<NetworkTrustAnswerResult> {
    return this.ipc.invoke(NetworkTrustChannels.forget, { key }) as Promise<NetworkTrustAnswerResult>;
  }

  subscribeQuestion(listener: (question: NetworkTrustQuestion) => void): () => void {
    const onQuestion = (_event: unknown, value: unknown): void => {
      if (!value || typeof value !== 'object') return;
      const question = value as Partial<NetworkTrustQuestion>;
      if (typeof question.key !== 'string' || typeof question.subnet !== 'string') return;
      if (question.displayName !== null && typeof question.displayName !== 'string') return;
      listener({ key: question.key, displayName: question.displayName ?? null, subnet: question.subnet });
    };
    this.ipc.on(NetworkTrustChannels.question, onQuestion);
    return () => { this.ipc.removeListener(NetworkTrustChannels.question, onQuestion); };
  }
}
