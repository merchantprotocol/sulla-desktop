// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { FilesTool } from './common';
import type { ToolResponse } from '../base';

interface AppendInput { path: string; text: string }

export class FilesAppendWorker extends FilesTool {
  name = '';
  description = '';
  protected async _validatedCall(input: AppendInput): Promise<ToolResponse> {
    const resolved = await this.resolvePath(input);
    if (!resolved?.fileId || resolved.kind !== 'file') throw new Error('Append requires an existing Files document');
    const result = await this.containerJson(`/v1/agent-files/${ encodeURIComponent(resolved.fileId) }/append`, input, {
      method: 'POST',
      body: JSON.stringify({ text: input.text }),
    });
    return { successBoolean: true, responseString: JSON.stringify(result) };
  }
}
