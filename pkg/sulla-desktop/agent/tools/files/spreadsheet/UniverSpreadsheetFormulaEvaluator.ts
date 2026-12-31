// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { createRequire } from 'node:module';
import { randomUUID } from 'node:crypto';
import type { ICellData, IWorkbookData, IWorksheetData, ObjectMatrix, Univer } from '@univerjs/core';
import type { ErrorType, IAllRuntimeData } from '@univerjs/engine-formula';

import type { CellAddress, CellValue, SpreadsheetCell, SpreadsheetDocument } from '@pkg/shared/spreadsheet/SpreadsheetContracts';
import { OoxmlSpreadsheetDocument } from '@pkg/shared/spreadsheet/ooxml/OoxmlSpreadsheetDocument';

interface UniverSpreadsheetFormulaModules {
  core:typeof import('@univerjs/core');
  engineFormula:typeof import('@univerjs/engine-formula');
  sheets:typeof import('@univerjs/sheets');
}

/** Uses Univer's CommonJS entrypoints so Node resolves its bundled enum and service exports reliably. */
class NodeUniverSpreadsheetFormulaModules implements UniverSpreadsheetFormulaModules {
  private readonly require = createRequire(import.meta.url);
  readonly core = this.require('@univerjs/core') as typeof import('@univerjs/core');
  readonly engineFormula = this.require('@univerjs/engine-formula') as typeof import('@univerjs/engine-formula');
  readonly sheets = this.require('@univerjs/sheets') as typeof import('@univerjs/sheets');
}

export interface SpreadsheetFormulaEvaluation {
  sheetId:string;
  address:CellAddress;
  value:CellValue;
  unevaluated?:boolean;
}

/** Runs the same Univer 1.7 formula engine used by the grid in a DOM-free Node instance. */
export class UniverSpreadsheetFormulaEvaluator {
  private readonly maxRangeCells = 250_000;

  constructor(private readonly modules:UniverSpreadsheetFormulaModules = new NodeUniverSpreadsheetFormulaModules()) {}

  async evaluate(document:SpreadsheetDocument):Promise<SpreadsheetFormulaEvaluation[]> {
    const { Univer, UniverInstanceType } = this.modules.core;
    const { FormulaDataModel, ICalculateFormulaService, FormulaExecutedStateType, UniverFormulaEnginePlugin } = this.modules.engineFormula;
    const { UniverSheetsPlugin } = this.modules.sheets;
    const unitId = `agent-${ randomUUID() }`;
    const workbookData = this.workbookData(document, unitId);
    const univer = new Univer({ locale:'en-US' });
    let results:IAllRuntimeData | undefined;
    let subscription:{ unsubscribe():void } | undefined;

    try {
      univer.registerPlugin(UniverSheetsPlugin);
      univer.registerPlugin(UniverFormulaEnginePlugin);
      univer.createUnit(UniverInstanceType.UNIVER_SHEET, workbookData);
      const injector = univer.__getInjector();
      this.registerWorkbookMetadata(injector, unitId, document);
      const formulaDataModel = injector.get(FormulaDataModel);
      const calculator = injector.get(ICalculateFormulaService);
      subscription = calculator.executionCompleteListener$.subscribe((data:IAllRuntimeData) => { results = data; });
      const calculateData = formulaDataModel.getCalculateData();
      const config = {
        ...calculateData,
        formulaData:formulaDataModel.getFormulaData(),
        arrayFormulaCellData:formulaDataModel.getArrayFormulaCellData(),
        arrayFormulaRange:formulaDataModel.getArrayFormulaRange(),
        forceCalculate:true,
        dirtyRanges:[],
        dirtyNameMap:{},
        dirtyDefinedNameMap:{},
        dirtySuperTableMap:{},
        dirtyUnitFeatureMap:{},
        dirtyUnitOtherFormulaMap:{},
        preserveCircularUnits:[],
      } as Parameters<typeof calculator.execute>[0] & { preserveCircularUnits:string[] };

      await calculator.execute(config);
      return this.results(document, unitId, results);
    } finally {
      subscription?.unsubscribe();
      univer.dispose();
    }
  }

  private registerWorkbookMetadata(
    injector:ReturnType<Univer['__getInjector']>,
    unitId:string,
    document:SpreadsheetDocument,
  ):void {
    if (!(document instanceof OoxmlSpreadsheetDocument)) return;
    const { IDefinedNamesService, ISuperTableService } = this.modules.engineFormula;
    const metadata = document.getFormulaWorkbookMetadata();
    // Univer 1.7 keeps names and structured table references in formula-engine services, not IWorkbookData.
    const names:Record<string, { id:string; name:string; formulaOrRefString:string; localSheetId?:string }> = {};

    for (const [index, name] of metadata.definedNames.entries()) {
      if (name.localSheetScopeUnknown) continue;
      const id = `ooxml-defined-name-${ index }`;
      names[id] = {
        id,
        name:name.name,
        formulaOrRefString:name.formula,
        ...(name.localSheetId ? { localSheetId:name.localSheetId } : {}),
      };
    }
    if (Object.keys(names).length) injector.get(IDefinedNamesService).registerDefinedNames(unitId, names);

    const tableService = injector.get(ISuperTableService);
    for (const table of metadata.tables) {
      tableService.registerTable(unitId, table.name, {
        sheetId:table.sheetId,
        titleMap:new Map(table.columnNames.map((name, index) => [name, index] as const)),
        range:{
          startRow:table.range.start.row,
          endRow:table.range.end.row,
          startColumn:table.range.start.col,
          endColumn:table.range.end.col,
        },
        showHeader:table.headerRowCount > 0,
        showFooter:table.totalsRowCount > 0,
      });
    }
  }

  private workbookData(document:SpreadsheetDocument, unitId:string):IWorkbookData {
    const { BooleanNumber, WorksheetHiddenState } = this.modules.core;
    const sheets:IWorkbookData['sheets'] = {};
    const sheetOrder:string[] = [];

    for (const summary of document.sheets) {
      sheetOrder.push(summary.id);
      const cellData:IWorksheetData['cellData'] = {};
      const columns = summary.colCount;
      const chunkRows = columns ? Math.max(1, Math.floor(this.maxRangeCells / columns)) : 0;

      for (let startRow = 0; startRow < summary.rowCount && columns; startRow += chunkRows) {
        const endRow = Math.min(summary.rowCount - 1, startRow + chunkRows - 1);
        const rows = document.readRange(summary.id, {
          start:{ row:startRow, col:0 },
          end:{ row:endRow, col:columns - 1 },
        });

        for (let row = 0; row < rows.length; row++) {
          for (let col = 0; col < (rows[row]?.length ?? 0); col++) {
            const cell = rows[row][col];
            const data = this.univerCell(cell);

            if (!data) continue;
            const rowIndex = startRow + row;
            cellData[rowIndex] ??= {};
            cellData[rowIndex][col] = data;
          }
        }
      }
      sheets[summary.id] = {
        id:summary.id,
        name:summary.name,
        tabColor:'',
        hidden:summary.hidden ? WorksheetHiddenState.HIDDEN : WorksheetHiddenState.VISIBLE,
        freeze:{ xSplit:0, ySplit:0, startRow:0, startColumn:0 },
        rowCount:Math.max(1, summary.rowCount),
        columnCount:Math.max(1, summary.colCount),
        zoomRatio:1,
        scrollTop:0,
        scrollLeft:0,
        defaultColumnWidth:100,
        defaultRowHeight:22,
        mergeData:[],
        cellData,
        rowData:{},
        columnData:{},
        rowHeader:{ width:46 },
        columnHeader:{ height:20 },
        showGridlines:BooleanNumber.TRUE,
        rightToLeft:BooleanNumber.FALSE,
      };
    }

    return {
      id:unitId,
      name:'Agent spreadsheet calculation',
      appVersion:'1.7.0',
      locale:'en-US',
      styles:{},
      sheetOrder,
      sheets,
    };
  }

  private univerCell(cell:SpreadsheetCell):ICellData | undefined {
    const { CellValueType } = this.modules.core;
    const value = cell.value;
    const data:ICellData = value.kind === 'empty' ? { v:null }
      : value.kind === 'text' ? { v:value.text, t:CellValueType.FORCE_STRING }
        : value.kind === 'number' ? { v:value.value, t:CellValueType.NUMBER }
          : value.kind === 'date' ? { v:value.serial, t:CellValueType.NUMBER }
            : value.kind === 'boolean' ? { v:value.value, t:CellValueType.BOOLEAN }
              : { v:value.code, t:CellValueType.FORCE_STRING };

    if (cell.formula !== undefined && cell.formulaRepresentation === undefined) data.f = cell.formula.startsWith('=') ? cell.formula : `=${ cell.formula }`;
    if (cell.formulaSharedIndex !== undefined && cell.formulaRepresentation === undefined) data.si = cell.formulaSharedIndex;
    if (value.kind === 'empty' && cell.formula === undefined && cell.formulaSharedIndex === undefined) return undefined;

    return data;
  }

  private results(document:SpreadsheetDocument, unitId:string, runtime:IAllRuntimeData | undefined):SpreadsheetFormulaEvaluation[] {
    const { FormulaExecutedStateType } = this.modules.engineFormula;
    const results:SpreadsheetFormulaEvaluation[] = [];
    const canUseRuntime = runtime?.functionsExecutedState === FormulaExecutedStateType.SUCCESS;
    const representedDependents = document instanceof OoxmlSpreadsheetDocument
      ? document.formulaCellsDependingOnRepresentations()
      : new Set<string>();

    for (const sheet of document.sheets) {
      const matrix = canUseRuntime ? runtime?.unitData[unitId]?.[sheet.id] as ObjectMatrix<ICellData | null> | undefined : undefined;
      const chunkRows = sheet.colCount ? Math.max(1, Math.floor(this.maxRangeCells / sheet.colCount)) : 0;

      for (let startRow = 0; startRow < sheet.rowCount && sheet.colCount; startRow += chunkRows) {
        const endRow = Math.min(sheet.rowCount - 1, startRow + chunkRows - 1);
        const cells = document.readRange(sheet.id, {
          start:{ row:startRow, col:0 },
          end:{ row:endRow, col:sheet.colCount - 1 },
        });

        for (let row = 0; row < cells.length; row++) {
          for (let col = 0; col < (cells[row]?.length ?? 0); col++) {
            const source = cells[row][col];

            if (source.formula === undefined && source.formulaSharedIndex === undefined) continue;
            if (source.formulaRepresentation !== undefined) continue;
            if (representedDependents.has(this.cellIdentity(sheet.id, { row:startRow + row, col }))) {
              results.push({
                sheetId:sheet.id,
                address:{ row:startRow + row, col },
                value:{ kind:'empty' },
                unevaluated:true,
              });
              continue;
            }
            const computed = matrix?.getValue(startRow + row, col);
            const result = this.cellValue(computed);

            results.push({
              sheetId:sheet.id,
              address:{ row:startRow + row, col },
              value:result?.value ?? { kind:'empty' },
              ...(!result || result.unevaluated ? { unevaluated:true } : {}),
            });
          }
        }
      }
    }

    return results;
  }

  private cellValue(data:ICellData | null | undefined | void):{ value:CellValue; unevaluated?:boolean } | undefined {
    const { CellValueType } = this.modules.core;
    if (!data || data.v === null || data.v === undefined) return undefined;
    if (data.t === CellValueType.BOOLEAN) return { value:{ kind:'boolean', value:data.v === 1 || data.v === true } };
    if (data.t === CellValueType.FORCE_STRING) return typeof data.v === 'string' ? { value:{ kind:'text', text:data.v } } : undefined;
    if (data.t === CellValueType.STRING) return typeof data.v === 'string' ? this.stringCellValue(data.v) : undefined;
    if (data.t === CellValueType.NUMBER) return typeof data.v === 'number' && Number.isFinite(data.v)
      ? { value:{ kind:'number', value:data.v } }
      : undefined;
    if (typeof data.v === 'number') return Number.isFinite(data.v) ? { value:{ kind:'number', value:data.v } } : undefined;
    if (typeof data.v === 'boolean') return { value:{ kind:'boolean', value:data.v } };
    if (typeof data.v !== 'string') return undefined;

    return this.stringCellValue(data.v);
  }

  private stringCellValue(value:string):{ value:CellValue; unevaluated?:boolean } {
    const { ERROR_TYPE_SET, ErrorType } = this.modules.engineFormula;
    if (ERROR_TYPE_SET.has(value as ErrorType)) {
      return value === ErrorType.CYCLE
        ? { value:{ kind:'empty' }, unevaluated:true }
        : { value:{ kind:'error', code:value }, ...(value === ErrorType.NAME ? { unevaluated:true } : {}) };
    }

    return { value:{ kind:'text', text:value } };
  }

  private cellIdentity(sheetId:string, address:CellAddress):string {
    return `${ sheetId }:${ address.row }:${ address.col }`;
  }
}
