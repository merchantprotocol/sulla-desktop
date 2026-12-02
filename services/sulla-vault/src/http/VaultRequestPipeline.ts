// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import express from 'express';

import type { VaultConfig } from '../config.js';
import type { VaultCallInstrumentation } from '../observability/VaultCallInstrumentation.js';
import {
  AdmissionController, DEFAULT_MAX_BROKER_BODY_BYTES,
} from './AdmissionController.js';
import type { BrokerAdmissionController } from './AdmissionController.js';

/** The app-wide front of the vault: CORS/preflight, broker admission, and bounded JSON parsing. */
export class VaultRequestPipeline {
  constructor(
    private readonly config: VaultConfig,
    private readonly callInstrumentation?: VaultCallInstrumentation,
    private readonly admission: BrokerAdmissionController = new AdmissionController({
      budgetBytes: config.brokerMemoryBudgetBytes,
      eventLoopLagThresholdMs: config.brokerEventLoopLagThresholdMs,
    }),
  ) {}

  register(app: express.Express): void {
    const config = this.config;
    app.disable('x-powered-by');
    app.use((request, response, next) => {
      const origin = request.header('origin');
      const allowed = Boolean(origin && (origin.startsWith('chrome-extension://') || config.extensionOrigins.includes(origin)));
      if (allowed) {
        response.setHeader('Access-Control-Allow-Origin', origin as string);
        response.setHeader('Vary', 'Origin');
        response.setHeader('Access-Control-Allow-Headers', 'Authorization, Content-Type, X-Sulla-Accounts-Authorization, X-Sulla-Accounts-Authority-Id, X-Sulla-Authority-Id, X-Sulla-Broker-Request, X-Sulla-Call-Id, X-Sulla-Organization-Id');
        response.setHeader('Access-Control-Allow-Methods', 'GET, POST, PATCH, PUT, DELETE, OPTIONS');
        response.setHeader('Access-Control-Allow-Credentials', 'true');
      }
      if (request.method === 'OPTIONS') { response.status(allowed ? 204 : 403).end(); return; }
      next();
    });
    const maxBodyBytes = this.config.maxRequestBodyBytes ?? DEFAULT_MAX_BROKER_BODY_BYTES;
    app.use(this.admission.middleware(
      maxBodyBytes,
      (request, bytes) => this.callInstrumentation?.recordRequestBytes(request, bytes),
      (request, error) => {
        const timeline = this.callInstrumentation?.timelineFor(request);
        timeline?.setStatus(error.status);
        timeline?.setEndReason('refused');
      },
    ));
    app.use(express.json({
      limit: maxBodyBytes,
      verify: (request, _response, body) => this.callInstrumentation?.recordRequestBytes(request, body.byteLength),
    }));
  }
}
