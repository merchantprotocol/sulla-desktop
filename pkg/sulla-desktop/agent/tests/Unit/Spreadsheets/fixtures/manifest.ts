// SPDX-License-Identifier: GPL-2.0-or-later
// Single source of truth for the corpus. README.md records source and licence.

/** [part name pattern, text that must appear in at least one matching part] */
type Proof = [RegExp, string | RegExp];

export interface XlsxFixture {
  file:   string;
  covers: string;
  sheets: number;
  proofs: Proof[];
}

const SHEET = /^xl\/worksheets\/[^/]+\.xml$/;
const WORKBOOK = /^xl\/workbook\.xml$/;
const CHART = /^xl\/charts\/chart\d*\.xml$/;
const has = (part: RegExp): Proof => [part, ''];

export const XLSX_FIXTURES: XlsxFixture[] = [
  {
    file:   'edge-cases.generated.xlsx',
    sheets: 3,
    covers: 'circular ref, #REF!/1/0, array + cross-sheet formulas, rich text, formats, merge, widths, freeze, autofilter, CF, validation, legacy comment, workbook + sheet names, hidden sheet',
    proofs: [
      [WORKBOOK, 'state="hidden"'], [WORKBOOK, 'localSheetId'], [WORKBOOK, 'TaxRate'], [SHEET, '<f>C1</f>'], [SHEET, '<f>B1</f>'], [SHEET, '#REF!'], [SHEET, '<f>1/0</f>'], [SHEET, 't="array"'], [SHEET, 'SUM(Data!B2:B11)'],
      [SHEET, '<b val="1"'], [SHEET, 'state="frozen"'], [SHEET, '<autoFilter'], [SHEET, '<conditionalFormatting'], [SHEET, '<dataValidation '], [SHEET, '<mergeCell '], [SHEET, 'customWidth="1"'],
      [/^xl\/styles\.xml$/, 'numFmtId="10"'], [/^xl\/styles\.xml$/, 'yyyy-mm-dd'], [/^xl\/styles\.xml$/, '#,##0.00'], has(/^xl\/comments\//),
    ],
  },
  { file: 'twenty-sheets.generated.xlsx', sheets: 20, covers: '20-sheet workbook with cross-sheet formulas (B12)', proofs: [[SHEET, "'Sheet 19'!B1+1"]] },
  { file: '123233_charts.xlsx', sheets: 5, covers: 'hidden sheets, bar/line/pie charts, merged cells', proofs: [[WORKBOOK, 'state="hidden"'], [CHART, 'c:barChart'], [CHART, 'c:lineChart'], [CHART, 'c:pieChart'], [SHEET, '<mergeCell ']] },
  { file: 'FormulaEvalTestData_Copy.xlsx', sheets: 4, covers: 'shared formulas, #REF!/#DIV/0!, shared strings, legacy comments, hyperlink, calcChain', proofs: [[SHEET, 't="shared"'], [SHEET, '#REF!'], [SHEET, '#DIV/0!'], [SHEET, '<hyperlink '], has(/^xl\/sharedStrings\.xml$/), has(/^xl\/comments1\.xml$/), has(/^xl\/calcChain\.xml$/)] },
  { file: '57798.xlsx', sheets: 3, covers: 'Excel-authored array formula, printer settings binary', proofs: [[SHEET, 't="array"'], has(/^xl\/printerSettings\//)] },
  { file: 'xlookup.xlsx', sheets: 3, covers: 'XLOOKUP dynamic-array formula + xl/metadata.xml (a part writers commonly drop)', proofs: [[SHEET, /XLOOKUP/i], has(/^xl\/metadata\.xml$/)] },
  { file: 'InlineStrings.xlsx', sheets: 3, covers: 'inline strings next to shared strings', proofs: [[SHEET, 't="inlineStr"'], has(/^xl\/sharedStrings\.xml$/)] },
  { file: 'ExcelPivotTableSample.xlsx', sheets: 3, covers: 'pivot tables, pivot caches, table, connections', proofs: [has(/^xl\/pivotTables\//), has(/^xl\/pivotCache\/pivotCacheDefinition/), has(/^xl\/pivotCache\/pivotCacheRecords/), has(/^xl\/tables\//), has(/^xl\/connections\.xml$/)] },
  { file: 'threadedComment.xlsx', sheets: 1, covers: 'threaded comments + persons + legacy fallback', proofs: [has(/^xl\/threadedComments\//), has(/^xl\/persons\//), has(/^xl\/comments1\.xml$/)] },
  { file: 'WithThreeCharts.xlsx', sheets: 3, covers: 'line, pie and area charts across two drawings, shared formulas', proofs: [[CHART, 'c:lineChart'], [CHART, 'c:pieChart'], [CHART, 'c:areaChart'], [SHEET, 't="shared"']] },
  { file: 'SimpleScatterChart.xlsx', sheets: 1, covers: 'unsupported chart type (scatter) and a chartsheet', proofs: [[CHART, 'scatterChart'], has(/^xl\/chartsheets\//)] },
  { file: 'waterfall.xlsx', sheets: 1, covers: 'unsupported chartex (waterfall)', proofs: [[/^xl\/charts\/chartEx1\.xml$/, 'layoutId="waterfall"']] },
  { file: 'simple-monthly-budget.xlsx', sheets: 1, covers: 'image, bar chart, tables, conditional format, extLst, customXml, custom doc props, defined names', proofs: [has(/^xl\/media\//), [CHART, 'barChart'], has(/^xl\/tables\//), [SHEET, '<conditionalFormatting'], [SHEET, '<extLst'], has(/^customXml\/item1\.xml$/), has(/^docProps\/custom\.xml$/)] },
  { file: 'Sparklines.xlsx', sheets: 3, covers: 'sparklines (worksheet extLst)', proofs: [[SHEET, 'sparklineGroup'], [SHEET, '<extLst']] },
  { file: 'customxml.xlsx', sheets: 1, covers: 'custom XML and non-standard parts (ddp/, docProps/metadata.xml)', proofs: [has(/^customXml\/item1\.xml$/), has(/^ddp\//), has(/^docProps\/metadata\.xml$/)] },
  { file: 'hyperlink.xlsx', sheets: 2, covers: 'drawing hyperlinks (relationships)', proofs: [[/^xl\/drawings\/drawing1\.xml$/, 'hlinkClick']] },
  { file: 'dataValidity.xlsx', sheets: 3, covers: 'Excel-authored data validation', proofs: [[SHEET, '<dataValidation ']] },
  { file: '62629_target.xlsm', sheets: 5, covers: 'xlsm: vbaProject.bin, form control, image, VML, sheet-scoped name', proofs: [has(/^xl\/vbaProject\.bin$/), has(/^xl\/ctrlProps\//), has(/^xl\/media\//), has(/\.vml$/), [WORKBOOK, 'localSheetId']] },
];

export const REFUSE_FIXTURES = [
  { file: 'protected_passtika.xlsx', reason: 'password' },
  { file: 'SampleSS.xls', reason: 'legacy-xls' },
  { file: 'empty.xlsx', reason: 'empty' },
  { file: 'truncated-zip.xlsx', reason: 'corrupt' },
] as const;

export interface CsvFixture {
  file:            string;
  delimiter:       ',' | ';' | '\t';
  encoding:        'utf-8' | 'windows-1252';
  bom:             boolean;
  eol:             'crlf' | 'lf' | 'none';
  trailingNewline: boolean;
  rows:            number;
  columns:         number;
}

const csv = (file: string, delimiter: CsvFixture['delimiter'], eol: CsvFixture['eol'], rows: number, columns: number, rest: Partial<CsvFixture> = {}): CsvFixture => (
  { file, delimiter, eol, rows, columns, encoding: 'utf-8', bom: false, trailingNewline: eol !== 'none', ...rest });

export const CSV_FIXTURES: CsvFixture[] = [
  csv('comma-crlf.csv', ',', 'crlf', 3, 3),
  csv('semicolon-lf.csv', ';', 'lf', 3, 3),
  csv('tab-lf.csv', '\t', 'lf', 2, 3),
  csv('quoted-fields.csv', ',', 'crlf', 6, 3),
  csv('utf8.csv', ',', 'lf', 3, 2),
  csv('utf8-bom.csv', ',', 'crlf', 2, 2, { bom: true }),
  csv('windows-1252.csv', ';', 'crlf', 3, 3, { encoding: 'windows-1252' }),
  csv('no-trailing-newline.csv', ',', 'lf', 2, 2, { trailingNewline: false }),
  csv('leading-zeros-long-numbers.csv', ',', 'lf', 3, 5),
  csv('one-cell.csv', ',', 'none', 1, 1),
  csv('empty.csv', ',', 'none', 0, 0),
  csv('thousand-columns.csv', ',', 'lf', 2, 1000),
];
