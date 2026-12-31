# Spreadsheet fidelity corpus (Epic B)

Fixtures for B2, B9, B10 and B12 and the break-it charter. They live next to the specs
(`agent/tests/Unit/<Area>/fixtures`, the same layout as `Unit/Files/fixtures`), so the
`agent/tests/**/*.spec.ts` include in `vitest.agent.config.mts` picks the specs up.

`manifest.ts` says what each file covers and `../SpreadsheetCorpus.spec.ts` proves it.
`.gitattributes` turns off line-ending conversion so CSV bytes survive checkout.

## Sources and licences

- **POI** = Apache POI, Apache-2.0, commit `66a1e95e8f467db58ff934bae0223f661e66ad0d`,
  `https://github.com/apache/poi/blob/66a1e95e8f467db58ff934bae0223f661e66ad0d/test-data/spreadsheet/<file>`
- **LO** = LibreOffice core, MPL-2.0, commit `68f5a20e9ec85c817cb30fa695eccc3f723aa6c4`,
  `https://github.com/LibreOffice/core/blob/68f5a20e9ec85c817cb30fa695eccc3f723aa6c4/<path>/<file>`
- **Generated** = `generate-fixtures.py` in this folder, GPL-2.0-or-later, synthetic data only.

Third-party files are unmodified, unexecuted test data. Macros in the `.xlsm` must never be run.

| File | Source | Licence |
|---|---|---|
| xlsx/123233_charts.xlsx | POI | Apache-2.0 |
| xlsx/FormulaEvalTestData_Copy.xlsx | POI | Apache-2.0 |
| xlsx/57798.xlsx | POI | Apache-2.0 |
| xlsx/xlookup.xlsx | POI | Apache-2.0 |
| xlsx/InlineStrings.xlsx | POI | Apache-2.0 |
| xlsx/ExcelPivotTableSample.xlsx | POI | Apache-2.0 |
| xlsx/WithThreeCharts.xlsx | POI | Apache-2.0 |
| xlsx/SimpleScatterChart.xlsx | POI | Apache-2.0 |
| xlsx/simple-monthly-budget.xlsx | POI | Apache-2.0 |
| xlsx/62629_target.xlsm | POI | Apache-2.0 |
| xlsx/Sparklines.xlsx | LO `sc/qa/unit/data/xlsx` | MPL-2.0 |
| xlsx/threadedComment.xlsx | LO `sc/qa/unit/data/xlsx` | MPL-2.0 |
| xlsx/customxml.xlsx | LO `sc/qa/unit/data/xlsx` | MPL-2.0 |
| xlsx/hyperlink.xlsx | LO `sc/qa/unit/data/xlsx` | MPL-2.0 |
| xlsx/dataValidity.xlsx | LO `sc/qa/unit/data/xlsx` | MPL-2.0 |
| xlsx/waterfall.xlsx | LO `chart2/qa/extras/data/xlsx` | MPL-2.0 |
| xlsx/edge-cases.generated.xlsx | Generated | GPL-2.0-or-later |
| xlsx/twenty-sheets.generated.xlsx | Generated | GPL-2.0-or-later |
| refuse/protected_passtika.xlsx | POI | Apache-2.0 |
| refuse/SampleSS.xls | POI | Apache-2.0 |
| refuse/empty.xlsx | Generated (0 bytes) | GPL-2.0-or-later |
| refuse/truncated-zip.xlsx | First 3,900 bytes of POI InlineStrings.xlsx | Apache-2.0 |
| csv/*.csv | Generated | GPL-2.0-or-later |

The 50,000-row CSV is built at test time by `Support/Spreadsheets/SeededCsvGenerator.ts`.

## Known limits

- The generated workbooks come from openpyxl: no cached formula values, strings are inline.
  Cached-value and shared-string behaviour is covered by the Excel-authored files.
- No slicer sample (extLst is covered by sparklines, tables, VBA and budget files).
- No Excel-authored combo chart; scatter and chartex are the "unsupported chart" cases.
- "Opens identically in Excel" is approximated by part bytes + package integrity. Nobody has
  opened these round-trips in real Excel; that stays a manual check.

## Round-trip specs to add once the reader/writer lands

Helpers: `OoxmlPackageComparator` and `CsvDialectAssertions` in `agent/tests/Support/Spreadsheets/`.

1. **No-edit save, every xlsx/xlsm fixture (B10):** open -> save;
   `compare(before, after).assertOnlyAllowed()` with no allow-list (every part byte-identical,
   none added or lost, so formulas cannot be flattened and no sheet dropped).
2. **One cell edit (B9):** edit one value cell that feeds a formula. Allowed to change: that
   worksheet, `xl/sharedStrings.xml` (only if a string was written); `xl/calcChain.xml` may be
   removed. `xl/workbook.xml` may change only its `calcPr`. On the edited sheet,
   `changedElements()` may report only `sheetData` / `dimension`, and `changedCells()` only the
   edited cell plus cached values of its dependents (formula and style unchanged everywhere).
   `vbaProject.bin`, pivot*, charts*, drawings, comments*, threadedComments, persons, customXml,
   media, styles stay byte-identical. `integrityProblems(after)` adds nothing to `before`.
3. **Formatting edit:** as 2, plus `xl/styles.xml` may change; other cells keep their style.
4. **Structural edits** (insert/delete row or column, sort): formulas, merges, CF, validation,
   autofilter, defined names, chart and pivot source ranges must shift with the cells; parts
   unrelated to the sheet stay byte-identical; comments stay on their cell.
5. **Sheet edits** (add, rename, reorder, delete): only `workbook.xml`, its rels,
   `[Content_Types].xml`, `docProps/app.xml` and the sheet's own parts may change; a rename
   rewrites references; duplicate or empty names and deleting the last sheet are refused.
6. **CSV (B2):** no-edit save `assertByteIdentical`; one cell edit `assertOnlyCellsChanged`;
   add/remove rows and columns `assertSameDialect` plus untouched field tokens.
7. **Refuse files:** each entry in `REFUSE_FIXTURES` is refused with a clear reason and the
   file on disk is left byte-identical.
8. **Safety:** double save is stable; a failed or interrupted save leaves the old file.
9. **Size (B12):** 50k-row CSV and the 20-sheet workbook open; timing and smooth scrolling are
   a manual/perf check, not a unit assertion.
