<!--
  Sulla Desktop · https://sulladesktop.com
  Copyright (c) 2026 Praxeic Inc.
  SPDX-License-Identifier: GPL-2.0-or-later
  "Sulla" is a trademark. See TRADEMARK.md.
-->
<template>
  <section class="spreadsheet-file-info" aria-label="File info">
    <header class="spreadsheet-file-info-header">
      <div>
        <span class="spreadsheet-file-info-kicker">FILE INFO</span>
        <h2>Still a normal {{ fileKind }}</h2>
      </div>
      <button type="button" class="spreadsheet-file-info-close" aria-label="Close file info" @click="emit('close')">×</button>
    </header>

    <div class="spreadsheet-file-info-body">
      <div class="spreadsheet-file-info-file">
        <span class="spreadsheet-file-info-extension">{{ fileExtension }}</span>
        <div><strong>{{ fileName }}</strong><small>{{ sheetCountLabel }} · version {{ versionLabel }}</small></div>
      </div>

      <div class="spreadsheet-file-info-checks">
        <div><span aria-hidden="true">✓</span><p>Opens in spreadsheet apps<small>{{ sheetNames.join(' · ') }}</small></p></div>
        <div><span aria-hidden="true">✓</span><p>Your original stays in Files<small>Plain copies include visible sheets only; hidden database metadata is excluded.</small></p></div>
        <div><span aria-hidden="true">✓</span><p>Every save is a version you can restore<small>Including changes made by Sulla and connected pages.</small></p></div>
      </div>

      <h3>What someone in a spreadsheet app sees</h3>
      <div v-if="preview.columns.length" class="spreadsheet-file-preview-scroll">
        <table class="spreadsheet-file-preview">
          <thead><tr><th /> <th v-for="(column, index) in preview.columns" :key="`${column}-${index}`">{{ columnLetter(index) }}</th></tr></thead>
          <tbody>
            <tr><th>1</th><td v-for="(column, index) in preview.columns" :key="`${column}-${index}`">{{ column }}</td></tr>
            <tr v-for="(row, rowIndex) in preview.rows" :key="rowIndex">
              <th>{{ rowIndex + 2 }}</th>
              <td v-for="(value, columnIndex) in row" :key="columnIndex">{{ value }}</td>
            </tr>
          </tbody>
        </table>
      </div>
      <p v-else class="spreadsheet-file-preview-empty">A plain workbook preview will appear when this sheet has typed columns.</p>
      <p class="spreadsheet-file-info-note">Views, comments and site connections are Sulla features. Spreadsheet values remain ordinary cells that Excel can open.</p>
    </div>

    <footer class="spreadsheet-file-info-footer">
      <button type="button" @click="emit('open-file')"><span aria-hidden="true">↗</span> Open in app</button>
      <button type="button" @click="emit('download-plain-copy')"><span aria-hidden="true">↓</span> Download plain copy</button>
    </footer>
  </section>
</template>

<script setup lang="ts">
import type { SpreadsheetFilePreview } from './SpreadsheetFileInfoPresenter';

defineProps<{
  fileName:string;
  fileKind:string;
  fileExtension:string;
  versionLabel:string;
  sheetNames:readonly string[];
  sheetCountLabel:string;
  preview:SpreadsheetFilePreview;
}>();
const emit = defineEmits<{
  close:[];
  'open-file':[];
  'download-plain-copy':[];
}>();

function columnLetter(index:number):string {
  let value = index + 1;
  let result = '';
  while (value > 0) {
    result = String.fromCharCode(65 + ((value - 1) % 26)) + result;
    value = Math.floor((value - 1) / 26);
  }
  return result;
}
</script>

<style scoped>
.spreadsheet-file-info{display:flex;width:100%;height:100%;min-width:0;flex-direction:column;color:var(--text-primary);background:var(--bg-page)}
.spreadsheet-file-info-header{display:flex;flex:none;align-items:flex-start;justify-content:space-between;gap:12px;border-bottom:1px solid var(--border-default);padding:15px 16px 13px}
.spreadsheet-file-info-kicker{color:var(--text-muted);font-size:10px;font-weight:700;letter-spacing:.13em}
.spreadsheet-file-info-header h2{margin:4px 0 0;font-size:18px;font-weight:600;line-height:1.2}
.spreadsheet-file-info-close{width:28px;height:28px;flex:none;border:0;border-radius:6px;color:var(--text-secondary);background:transparent;font-size:22px;line-height:1;cursor:pointer}
.spreadsheet-file-info-close:hover{background:var(--bg-surface-hover)}
.spreadsheet-file-info-body{min-height:0;flex:1 1 auto;overflow:auto;padding:14px 16px 20px}
.spreadsheet-file-info-file{display:flex;align-items:center;gap:10px;border-bottom:1px solid var(--border-default);padding:0 0 14px}
.spreadsheet-file-info-extension{display:grid;width:38px;height:38px;flex:none;place-items:center;border:1px solid var(--border-default);border-radius:9px;color:var(--accent-primary);background:var(--bg-surface);font-size:10px;font-weight:700}
.spreadsheet-file-info-file strong,.spreadsheet-file-info-file small{display:block;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.spreadsheet-file-info-file strong{font-size:13px}.spreadsheet-file-info-file small{margin-top:3px;color:var(--text-muted);font-size:11px}
.spreadsheet-file-info-checks{display:grid;gap:14px;margin:15px 0 18px}
.spreadsheet-file-info-checks>div{display:flex;align-items:flex-start;gap:9px}
.spreadsheet-file-info-checks>div>span{color:var(--status-success);font-size:14px;font-weight:700}
.spreadsheet-file-info-checks p{margin:0;font-size:12px;line-height:1.35}
.spreadsheet-file-info-checks small{display:block;margin-top:3px;color:var(--text-muted);font-size:11px}
.spreadsheet-file-info-body h3{margin:0 0 8px;font-size:12px;font-weight:600}
.spreadsheet-file-preview-scroll{overflow:auto;border:1px solid var(--border-default);border-radius:8px;background:var(--bg-surface)}
.spreadsheet-file-preview{width:max-content;min-width:100%;border-collapse:collapse;font-size:11px}
.spreadsheet-file-preview th,.spreadsheet-file-preview td{max-width:185px;overflow:hidden;border-right:1px solid var(--border-default);border-bottom:1px solid var(--border-default);padding:6px 8px;text-align:left;text-overflow:ellipsis;white-space:nowrap}
.spreadsheet-file-preview th{color:var(--text-secondary);background:var(--bg-surface-hover);font-family:var(--font-mono);font-size:10px;font-weight:500}
.spreadsheet-file-preview td{max-width:185px}.spreadsheet-file-preview tbody tr:last-child th,.spreadsheet-file-preview tbody tr:last-child td{border-bottom:0}
.spreadsheet-file-preview-empty,.spreadsheet-file-info-note{margin:8px 0 0;color:var(--text-muted);font-size:11px;line-height:1.45}
.spreadsheet-file-info-footer{display:flex;flex:none;gap:8px;border-top:1px solid var(--border-default);padding:10px}
.spreadsheet-file-info-footer button{display:flex;min-width:0;min-height:34px;flex:1;align-items:center;justify-content:center;gap:6px;border:1px solid var(--border-default);border-radius:7px;padding:6px 9px;color:var(--text-primary);background:var(--bg-surface);font-size:11px;white-space:nowrap;cursor:pointer}
.spreadsheet-file-info-footer button:hover{background:var(--bg-surface-hover)}
.spreadsheet-file-info-footer span{font-size:14px}
@media (max-width:480px){.spreadsheet-file-info-header{padding-top:11px}.spreadsheet-file-info-body{padding:12px}.spreadsheet-file-info-footer{padding-bottom:calc(10px + env(safe-area-inset-bottom))}}
</style>
