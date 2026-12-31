// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import type { CellAddress, CellRange, SpreadsheetChart, SpreadsheetChartSeries } from '../SpreadsheetContracts';
import { FormulaTextMapper } from './FormulaTextMapper';
import { OoxmlWorkbookIndex, type OoxmlSheetInfo } from './OoxmlWorkbookIndex';
import { OoxmlWorksheetPart } from './OoxmlWorksheetPart';
import { OoxmlZipWriter } from './OoxmlZipWriter';
import { StreamingXmlTokenizer, type XmlToken } from './StreamingXmlTokenizer';

interface OoxmlRelationship { id: string; target: string; type: string }
interface OoxmlAnchor { row: number; col: number; relationshipId: string }
interface ParsedRange { sheetId: string; range: CellRange }
interface RawSeries { titleFormula: string; titleText: string; categoryFormula: string; valueFormula: string }
interface ParsedChart { type: SpreadsheetChart['type']; title?: string; series: SpreadsheetChartSeries[] }
interface XmlContainer { openStart: number; openEnd: number; closeStart: number; end: number; openingTag: string; closingTag: string; selfClosing: boolean }

const RELATIONSHIP_NS = 'http://schemas.openxmlformats.org/package/2006/relationships';
const OFFICE_RELATIONSHIP_NS = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships';
const CHART_CONTENT_TYPE = 'application/vnd.openxmlformats-officedocument.drawingml.chart+xml';
const DRAWING_CONTENT_TYPE = 'application/vnd.openxmlformats-officedocument.drawing+xml';
const CHART_GRAPHIC_URI = 'http://schemas.openxmlformats.org/drawingml/2006/chart';

/** Reads supported chart references and appends new native chart parts without reserializing existing charts. */
export class OoxmlChartPackage {
  private readonly unsupportedBySheet = new Map<string, string[]>();
  private readonly textCodec = new TextDecoder();

  constructor(private readonly index: OoxmlWorkbookIndex, private readonly zip: OoxmlZipWriter) {}

  readCharts(sheets: readonly OoxmlSheetInfo[]): SpreadsheetChart[] {
    const charts: SpreadsheetChart[] = [];

    for (const sheet of sheets) {
      try {
        charts.push(...this.readSheetCharts(sheet, sheets));
      }
      catch (error) {
        this.markUnsupported(sheet.id, error instanceof Error ? error.message : 'This worksheet drawing could not be read safely');
      }
    }

    return charts;
  }

  canAddToSheet(sheetId: string): string | null {
    const issue = this.unsupportedBySheet.get(sheetId)?.[0];

    return issue ? `This sheet already has a chart or drawing Sulla cannot model safely: ${ issue }` : null;
  }

  nextChartPartName(charts: readonly SpreadsheetChart[]): string {
    const used = new Set(charts.map(chart => chart.id));
    let number = 1;

    while (this.zip.hasPart(`xl/charts/chart${ number }.xml`) || used.has(`xl/charts/chart${ number }.xml`)) number++;

    return `xl/charts/chart${ number }.xml`;
  }

  writeNewCharts(
    charts: readonly SpreadsheetChart[],
    sheets: readonly OoxmlSheetInfo[],
    existingChanges: ReadonlyMap<string, Uint8Array>,
  ): Map<string, Uint8Array> {
    if (!charts.length) return new Map();
    const changed = new Map(existingChanges);
    const newContentTypes = new Set<string>();

    for (const chart of charts) {
      const host = sheets.find(sheet => sheet.id === chart.sheetId);

      if (!host) throw new Error('The chart target sheet no longer exists');
      const issue = this.canAddToSheet(host.id);

      if (issue) throw new Error(issue);
      const chartPartName = chart.id;

      if (this.zip.hasPart(chartPartName) || changed.has(chartPartName)) throw new Error(`Chart package part already exists: ${ chartPartName }`);
      const worksheetRelsName = this.index.relationshipTarget(host.partName);
      let worksheetRels = this.partXml(worksheetRelsName, changed);
      const worksheetBytes = this.partBytes(host.partName, changed);

      if (!worksheetBytes) throw new Error(`Worksheet package part is missing: ${ host.partName }`);
      let worksheetXml = this.decode(worksheetBytes);
      let drawingPartName: string;

      if (!worksheetRels) {
        drawingPartName = this.nextPartName('xl/drawings/drawing', '.xml', changed);
        const drawingRelId = 'rId1';
        worksheetRels = this.emptyRelationships();
        worksheetRels = this.appendRelationship(worksheetRels, {
          id: drawingRelId, type: `${ OFFICE_RELATIONSHIP_NS }/drawing`,
          target: this.relativeTarget(host.partName, drawingPartName),
        });
        worksheetXml = this.addWorksheetDrawing(worksheetXml, drawingRelId);
        changed.set(worksheetRelsName, this.index.encodeXml(worksheetRels, new TextEncoder().encode(worksheetRels)));
        changed.set(host.partName, this.index.encodeXml(worksheetXml, worksheetBytes));
        changed.set(drawingPartName, this.emptyDrawing());
        changed.set(this.index.relationshipTarget(drawingPartName), this.emptyRelationshipsBytes());
        newContentTypes.add(drawingPartName);
      }
      else {
        const relationships = this.readRelationships(worksheetRels);
        const drawingRelationships = relationships.filter(relation => relation.type.endsWith('/drawing'));

        if (drawingRelationships.length > 1) throw new Error(`Worksheet ${ host.name } has multiple drawing relationships`);
        const worksheetDrawingId = this.drawingRelationshipId(worksheetXml);

        if (drawingRelationships.length === 1) {
          const relation = drawingRelationships[0];

          if (!worksheetDrawingId || worksheetDrawingId !== relation.id) throw new Error(`Worksheet ${ host.name } drawing id does not match its relationship`);
          drawingPartName = this.index.resolvePart(host.partName, relation.target);
          if (!this.partBytes(drawingPartName, changed)) throw new Error(`Worksheet drawing part is missing: ${ drawingPartName }`);
        }
        else {
          if (worksheetDrawingId) throw new Error(`Worksheet ${ host.name } refers to a missing drawing relationship`);
          drawingPartName = this.nextPartName('xl/drawings/drawing', '.xml', changed);
          const relationshipId = this.nextRelationshipId(relationships);

          worksheetRels = this.appendRelationship(worksheetRels, {
            id: relationshipId, type: `${ OFFICE_RELATIONSHIP_NS }/drawing`,
            target: this.relativeTarget(host.partName, drawingPartName),
          });
          worksheetXml = this.addWorksheetDrawing(worksheetXml, relationshipId);
          changed.set(worksheetRelsName, this.index.encodeXml(worksheetRels, this.partBytes(worksheetRelsName, changed) ?? worksheetBytes));
          changed.set(host.partName, this.index.encodeXml(worksheetXml, worksheetBytes));
          changed.set(drawingPartName, this.emptyDrawing());
          changed.set(this.index.relationshipTarget(drawingPartName), this.emptyRelationshipsBytes());
          newContentTypes.add(drawingPartName);
        }
      }

      const drawingRelsName = this.index.relationshipTarget(drawingPartName);
      newContentTypes.add(drawingPartName);
      let drawingRels = this.partXml(drawingRelsName, changed) ?? this.emptyRelationships();
      const chartRelationshipId = this.nextRelationshipId(this.readRelationships(drawingRels));

      drawingRels = this.appendRelationship(drawingRels, {
        id: chartRelationshipId,
        type: `${ OFFICE_RELATIONSHIP_NS }/chart`,
        target: this.relativeTarget(drawingPartName, chartPartName),
      });
      const drawingBytes = this.partBytes(drawingPartName, changed);

      if (!drawingBytes) throw new Error(`Drawing package part is missing: ${ drawingPartName }`);
      const drawingXml = this.appendAnchor(this.decode(drawingBytes), chart, chartRelationshipId);

      changed.set(drawingRelsName, this.index.encodeXml(drawingRels, this.partBytes(drawingRelsName, changed) ?? drawingBytes));
      changed.set(drawingPartName, this.index.encodeXml(drawingXml, drawingBytes));
      changed.set(chartPartName, new TextEncoder().encode(this.writeChartXml(chart, sheets)));
      newContentTypes.add(chartPartName);
    }

    const contentTypesName = this.index.parts.contentTypesName;
    const contentTypesBytes = changed.get(contentTypesName) ?? this.index.parts.contentTypesBytes;
    const contentTypesXml = this.appendContentTypeOverrides(this.decode(contentTypesBytes), newContentTypes);

    changed.set(contentTypesName, this.index.encodeXml(contentTypesXml, contentTypesBytes));

    return changed;
  }

  private readSheetCharts(host: OoxmlSheetInfo, sheets: readonly OoxmlSheetInfo[]): SpreadsheetChart[] {
    const worksheetBytes = this.zip.readPart(host.partName);
    const worksheetXml = this.decode(worksheetBytes);
    const drawingId = this.drawingRelationshipId(worksheetXml);

    if (!drawingId) return [];
    const worksheetRelsName = this.index.relationshipTarget(host.partName);

    if (!this.zip.hasPart(worksheetRelsName)) throw new Error('Worksheet drawing relationship part is missing');
    const worksheetRelationships = this.readRelationships(this.decode(this.zip.readPart(worksheetRelsName)));
    const drawingRelation = worksheetRelationships.find(relation => relation.id === drawingId && relation.type.endsWith('/drawing'));

    if (!drawingRelation) throw new Error('Worksheet drawing reference has no matching relationship');
    const drawingPartName = this.index.resolvePart(host.partName, drawingRelation.target);

    if (!this.zip.hasPart(drawingPartName)) throw new Error(`Worksheet drawing part is missing: ${ drawingPartName }`);
    const drawingXml = this.decode(this.zip.readPart(drawingPartName));
    const drawingRelsName = this.index.relationshipTarget(drawingPartName);
    const drawingRelationships = this.zip.hasPart(drawingRelsName)
      ? this.readRelationships(this.decode(this.zip.readPart(drawingRelsName))) : [];
    const sourceSheetParts = new Map<string, OoxmlWorksheetPart>();
    const charts: SpreadsheetChart[] = [];

    for (const anchor of this.drawingAnchors(drawingXml)) {
      const relation = drawingRelationships.find(item => item.id === anchor.relationshipId && item.type.endsWith('/chart'));

      if (!relation) {
        this.markUnsupported(host.id, `drawing chart relationship ${ anchor.relationshipId } is missing`);
        continue;
      }
      const chartPartName = this.index.resolvePart(drawingPartName, relation.target);

      if (!this.zip.hasPart(chartPartName)) {
        this.markUnsupported(host.id, `chart part ${ chartPartName } is missing`);
        continue;
      }
      try {
        const parsed = this.parseChart(this.decode(this.zip.readPart(chartPartName)), sheets, sourceSheetParts);
        const chart: SpreadsheetChart = {
          id: chartPartName,
          sheetId: host.id,
          type: parsed.type,
          ...(parsed.title ? { title: parsed.title } : {}),
          dataRange: this.dataRange(parsed.series),
          anchor: { row: anchor.row, col: anchor.col },
          series: parsed.series,
        };

        charts.push(chart);
      }
      catch (error) {
        this.markUnsupported(host.id, `${ chartPartName }: ${ error instanceof Error ? error.message : 'unsupported chart data' }`);
      }
    }

    return charts;
  }

  private parseChart(xml: string, sheets: readonly OoxmlSheetInfo[], sourceParts: Map<string, OoxmlWorksheetPart>): ParsedChart {
    const stack: string[] = [];
    const chartTypes: string[] = [];
    const series: RawSeries[] = [];
    let currentSeries: RawSeries | null = null;
    let formulaCapture: { field: 'titleFormula' | 'categoryFormula' | 'valueFormula'; value: string } | null = null;
    let chartTitleCapture = false;
    let title = '';
    let token: XmlToken | null;

    try {
      const tokenizer = new StreamingXmlTokenizer(xml);

      while ((token = tokenizer.next())) {
        if (token.kind === 'start') {
          if (token.localName.endsWith('Chart') && stack.includes('plotArea')) chartTypes.push(token.localName);
          if (token.localName === 'externalData' || token.localName === 'pivotSource') throw new Error('External or pivot chart data is not modelled');
          if (token.localName === 'title' && stack.includes('chart') && !stack.includes('plotArea')) chartTitleCapture = true;
          if (token.localName === 'ser' && chartTypes.length) currentSeries = { titleFormula: '', titleText: '', categoryFormula: '', valueFormula: '' };
          if (token.localName === 'f' && currentSeries) {
            const serIndex = stack.lastIndexOf('ser');
            const path = stack.slice(serIndex + 1);
            const field = path.includes('cat') ? 'categoryFormula' : path.includes('val') ? 'valueFormula' : path.includes('tx') ? 'titleFormula' : null;

            if (field) formulaCapture = { field, value: '' };
          }
          if (!token.selfClosing) stack.push(token.localName);
        }
        else if (token.kind === 'text') {
          const value = StreamingXmlTokenizer.decodeEntities(token.raw);

          if (formulaCapture) formulaCapture.value += value;
          else if (chartTitleCapture && stack.includes('t')) title += value;
          else if (currentSeries && stack.includes('tx') && stack.at(-1) === 'v') currentSeries.titleText += value;
        }
        else if (token.kind === 'end') {
          if (token.localName === 'f' && formulaCapture && currentSeries) {
            currentSeries[formulaCapture.field] = formulaCapture.value.trim();
            formulaCapture = null;
          }
          if (token.localName === 'title' && chartTitleCapture) chartTitleCapture = false;
          if (token.localName === 'ser' && currentSeries) {
            series.push(currentSeries);
            currentSeries = null;
          }
          const index = stack.lastIndexOf(token.localName);

          if (index >= 0) stack.splice(index);
        }
      }
    }
    catch (error) {
      throw new Error(error instanceof Error ? error.message : 'Chart XML is malformed');
    }

    if (chartTypes.length !== 1) throw new Error('Only a single bar, line, or pie chart is modelled');
    const type = chartTypes[0] === 'barChart' ? 'bar' : chartTypes[0] === 'lineChart' ? 'line' : chartTypes[0] === 'pieChart' ? 'pie' : null;

    if (!type) throw new Error(`Unsupported chart type ${ chartTypes[0] }`);
    if (!series.length) throw new Error('Chart contains no series');
    const parsedSeries = series.map((item, index) => {
      const category = this.parseRangeFormula(item.categoryFormula, sheets);
      const values = this.parseRangeFormula(item.valueFormula, sheets);

      if (!category || !values) throw new Error(`Chart series ${ index + 1 } does not use a supported cell range`);
      if (category.sheetId !== values.sheetId) throw new Error(`Chart series ${ index + 1 } uses different category and value sheets`);
      if (!this.vectorRange(category.range) || !this.vectorRange(values.range) || this.rangeLength(category.range) !== this.rangeLength(values.range)) {
        throw new Error(`Chart series ${ index + 1 } has incompatible category and value ranges`);
      }
      const titleRange = item.titleFormula ? this.parseRangeFormula(item.titleFormula, sheets) : null;

      if (item.titleFormula && (!titleRange || titleRange.sheetId !== category.sheetId || !this.singleCell(titleRange.range))) {
        throw new Error(`Chart series ${ index + 1 } has an unsupported title reference`);
      }
      const name = item.titleText.trim() || (titleRange ? this.cellText(titleRange, sheets, sourceParts) : '') || `Series ${ index + 1 }`;

      return {
        name,
        sheetId: category.sheetId,
        categoryRange: category.range,
        valueRange: values.range,
        ...(titleRange ? { titleRange: titleRange.range } : {}),
      };
    });

    return { type, ...(title.trim() ? { title: title.trim() } : {}), series: parsedSeries };
  }

  private parseRangeFormula(formula: string, sheets: readonly OoxmlSheetInfo[]): ParsedRange | null {
    const match = /^(?:'((?:[^']|'')+)'|([^!]+))!\$?([A-Z]{1,3})\$?([1-9]\d*)(?::\$?([A-Z]{1,3})\$?([1-9]\d*))?$/i.exec(formula.trim());

    if (!match) return null;
    const name = (match[1] ?? match[2] ?? '').replace(/''/g, "'");
    const sheet = sheets.find(item => item.name.toLocaleLowerCase('en-US') === name.toLocaleLowerCase('en-US'));

    if (!sheet) return null;
    const start = { row: Number(match[4] ?? 0) - 1, col: this.columnIndex(match[3] ?? '') };
    const end = match[5] ? { row: Number(match[6] ?? 0) - 1, col: this.columnIndex(match[5]) } : { ...start };

    if (!this.validAddress(start) || !this.validAddress(end) || start.row > end.row || start.col > end.col) return null;

    return { sheetId: sheet.id, range: { start, end } };
  }

  private cellText(reference: ParsedRange, sheets: readonly OoxmlSheetInfo[], sourceParts: Map<string, OoxmlWorksheetPart>): string {
    const info = sheets.find(sheet => sheet.id === reference.sheetId);

    if (!info) return '';
    let part = sourceParts.get(info.id);

    if (!part) {
      part = new OoxmlWorksheetPart(this.zip.readPart(info.partName), this.index.parts.sharedStrings, new FormulaTextMapper());
      sourceParts.set(info.id, part);
    }
    const address = reference.range.start;
    const cell = part.cells.get(part.ref(address))?.cell;

    if (!cell || cell.value.kind === 'empty') return '';
    if (cell.value.kind === 'text') return cell.value.text;
    if (cell.value.kind === 'number') return cell.value.raw ?? String(cell.value.value);
    if (cell.value.kind === 'boolean') return cell.value.value ? 'TRUE' : 'FALSE';
    if (cell.value.kind === 'date') return cell.value.raw ?? String(cell.value.serial);

    return cell.value.code;
  }

  private drawingRelationshipId(worksheetXml: string): string | null {
    const tokenizer = new StreamingXmlTokenizer(worksheetXml);
    let token: XmlToken | null;

    while ((token = tokenizer.next())) {
      if (token.kind !== 'start' || token.localName !== 'drawing') continue;
      return Object.entries(token.attributes).find(([key]) => key === 'r:id' || key.endsWith(':id'))?.[1] ?? null;
    }

    return null;
  }

  private drawingAnchors(xml: string): OoxmlAnchor[] {
    const output: OoxmlAnchor[] = [];
    let anchor: { row?: number; col?: number; relationshipId?: string } | null = null;
    let readingFrom = false;
    let coordinate: 'row' | 'col' | null = null;
    const tokenizer = new StreamingXmlTokenizer(xml);
    let token: XmlToken | null;

    while ((token = tokenizer.next())) {
      if (token.kind === 'start') {
        if (token.localName === 'oneCellAnchor' || token.localName === 'twoCellAnchor') anchor = {};
        if (anchor && token.localName === 'from') readingFrom = true;
        if (anchor && readingFrom && (token.localName === 'row' || token.localName === 'col')) coordinate = token.localName;
        if (anchor && token.localName === 'chart') {
          anchor.relationshipId = Object.entries(token.attributes).find(([key]) => key === 'r:id' || key.endsWith(':id'))?.[1];
        }
      }
      else if (token.kind === 'text' && anchor && coordinate) {
        const value = Number(token.raw.trim());

        if (Number.isInteger(value) && value >= 0) anchor[coordinate] = value;
        coordinate = null;
      }
      else if (token.kind === 'end') {
        if (token.localName === 'from') readingFrom = false;
        if ((token.localName === 'oneCellAnchor' || token.localName === 'twoCellAnchor') && anchor) {
          if (anchor.relationshipId && Number.isInteger(anchor.row) && Number.isInteger(anchor.col)) {
            output.push({ row: anchor.row as number, col: anchor.col as number, relationshipId: anchor.relationshipId });
          }
          anchor = null;
          readingFrom = false;
          coordinate = null;
        }
      }
    }

    return output;
  }

  private readRelationships(xml: string): OoxmlRelationship[] {
    const output: OoxmlRelationship[] = [];
    const tokenizer = new StreamingXmlTokenizer(xml);
    let token: XmlToken | null;

    while ((token = tokenizer.next())) {
      if (token.kind !== 'start' || token.localName !== 'Relationship') continue;
      const id = token.attributes.Id;
      const target = token.attributes.Target;
      const type = token.attributes.Type;

      if (id && target && type) output.push({ id, target, type });
    }

    return output;
  }

  private nextRelationshipId(relations: readonly OoxmlRelationship[]): string {
    const used = new Set(relations.map(relation => relation.id));
    let number = 1;

    while (used.has(`rId${ number }`)) number++;

    return `rId${ number }`;
  }

  private appendRelationship(xml: string, relationship: OoxmlRelationship): string {
    const element = `<Relationship Id="${ StreamingXmlTokenizer.escapeAttribute(relationship.id) }" Type="${ StreamingXmlTokenizer.escapeAttribute(relationship.type) }" Target="${ StreamingXmlTokenizer.escapeAttribute(relationship.target) }"/>`;

    return this.appendRootChild(xml, 'Relationships', element);
  }

  private addWorksheetDrawing(xml: string, relationshipId: string): string {
    const root = this.rootContainer(xml, 'worksheet');

    if (!root) throw new Error('Worksheet root element is missing');
    if (this.drawingRelationshipId(xml)) throw new Error('Worksheet drawing is already attached');
    let opening = root.openingTag;

    if (!/\sxmlns:r\s*=/.test(opening)) opening = this.setAttribute(opening, 'xmlns:r', OFFICE_RELATIONSHIP_NS);
    const tag = `<drawing r:id="${ StreamingXmlTokenizer.escapeAttribute(relationshipId) }"/>`;

    if (root.selfClosing) {
      const open = opening.replace(/\s*\/\s*>$/, '>');
      const name = opening.match(/^<([^\s/>]+)/)?.[1] ?? 'worksheet';

      return `${ xml.slice(0, root.openStart) }${ open }${ tag }</${ name }>${ xml.slice(root.end) }`;
    }
    const position = this.firstRootChildPosition(xml, 'worksheet', [
      'legacyDrawing', 'legacyDrawingHF', 'picture', 'oleObjects', 'controls', 'webPublishItems', 'tableParts', 'extLst',
    ]) ?? root.closeStart;

    return `${ xml.slice(0, root.openStart) }${ opening }${ xml.slice(root.openEnd, position) }${ tag }${ xml.slice(position) }`;
  }

  private appendAnchor(xml: string, chart: SpreadsheetChart, relationshipId: string): string {
    const root = this.rootContainer(xml, 'wsDr');

    if (!root) throw new Error('Drawing root element is missing');
    let opening = root.openingTag;

    if (!/\sxmlns:xdr\s*=/.test(opening)) opening = this.setAttribute(opening, 'xmlns:xdr', 'http://schemas.openxmlformats.org/drawingml/2006/spreadsheetDrawing');
    if (!/\sxmlns:a\s*=/.test(opening)) opening = this.setAttribute(opening, 'xmlns:a', 'http://schemas.openxmlformats.org/drawingml/2006/main');
    const frameId = Math.max(0, ...[...xml.matchAll(/<(?:(?:\w+):)?cNvPr\b[^>]*\bid=["'](\d+)["']/g)].map(match => Number(match[1]))) + 1;
    const cx = 4_953_000;
    const cy = 2_190_750;
    const anchor = `<xdr:oneCellAnchor><xdr:from><xdr:col>${ chart.anchor.col }</xdr:col><xdr:colOff>0</xdr:colOff><xdr:row>${ chart.anchor.row }</xdr:row><xdr:rowOff>0</xdr:rowOff></xdr:from><xdr:ext cx="${ cx }" cy="${ cy }"/><xdr:graphicFrame macro=""><xdr:nvGraphicFramePr><xdr:cNvPr id="${ frameId }" name="${ StreamingXmlTokenizer.escapeAttribute(chart.title || 'Chart') }"/><xdr:cNvGraphicFramePr/></xdr:nvGraphicFramePr><xdr:xfrm><a:off x="0" y="0"/><a:ext cx="${ cx }" cy="${ cy }"/></xdr:xfrm><a:graphic><a:graphicData uri="${ CHART_GRAPHIC_URI }"><c:chart xmlns:c="http://schemas.openxmlformats.org/drawingml/2006/chart" xmlns:r="${ OFFICE_RELATIONSHIP_NS }" r:id="${ StreamingXmlTokenizer.escapeAttribute(relationshipId) }"/></a:graphicData></a:graphic></xdr:graphicFrame><xdr:clientData/></xdr:oneCellAnchor>`;

    if (root.selfClosing) {
      const open = opening.replace(/\s*\/\s*>$/, '>');
      const name = opening.match(/^<([^\s/>]+)/)?.[1] ?? 'wsDr';

      return `${ xml.slice(0, root.openStart) }${ open }${ anchor }</${ name }>${ xml.slice(root.end) }`;
    }

    return `${ xml.slice(0, root.openStart) }${ opening }${ xml.slice(root.openEnd, root.closeStart) }${ anchor }${ xml.slice(root.closeStart) }`;
  }

  private writeChartXml(chart: SpreadsheetChart, sheets: readonly OoxmlSheetInfo[]): string {
    const series = chart.series.map((item, index) => {
      const title = item.titleRange
        ? `<c:tx><c:strRef>${ this.formulaElement(item.sheetId, item.titleRange, sheets) }</c:strRef></c:tx>`
        : `<c:tx><c:v>${ StreamingXmlTokenizer.escapeText(item.name) }</c:v></c:tx>`;

      return `<c:ser><c:idx val="${ index }"/><c:order val="${ index }"/>${ title }<c:cat><c:strRef>${ this.formulaElement(item.sheetId, item.categoryRange, sheets) }</c:strRef></c:cat><c:val><c:numRef>${ this.formulaElement(item.sheetId, item.valueRange, sheets) }</c:numRef></c:val></c:ser>`;
    });
    const seriesXml = series.join('');
    const title = chart.title?.trim()
      ? `<c:title><c:tx><c:rich><a:bodyPr/><a:lstStyle/><a:p><a:r><a:t xml:space="preserve">${ StreamingXmlTokenizer.escapeText(chart.title.trim()) }</a:t></a:r><a:endParaRPr lang="en-US"/></a:p></c:rich></c:tx><c:overlay val="0"/></c:title>`
      : '<c:autoTitleDeleted val="1"/>';
    const categoryAxisId = 486501;
    const valueAxisId = 486502;
    const axis = `<c:catAx><c:axId val="${ categoryAxisId }"/><c:scaling><c:orientation val="minMax"/></c:scaling><c:delete val="0"/><c:axPos val="b"/><c:majorTickMark val="none"/><c:minorTickMark val="none"/><c:tickLblPos val="nextTo"/><c:crossAx val="${ valueAxisId }"/><c:crosses val="autoZero"/><c:auto val="1"/><c:lblAlgn val="ctr"/><c:lblOffset val="100"/></c:catAx><c:valAx><c:axId val="${ valueAxisId }"/><c:scaling><c:orientation val="minMax"/></c:scaling><c:delete val="0"/><c:axPos val="l"/><c:majorGridlines><c:spPr><a:ln><a:solidFill><a:srgbClr val="D9E1F2"/></a:solidFill></a:ln></c:spPr></c:majorGridlines><c:numFmt formatCode="General" sourceLinked="1"/><c:majorTickMark val="none"/><c:minorTickMark val="none"/><c:tickLblPos val="nextTo"/><c:crossAx val="${ categoryAxisId }"/><c:crosses val="autoZero"/><c:crossBetween val="between"/></c:valAx>`;
    let plot: string;

    if (chart.type === 'bar') plot = `<c:barChart><c:barDir val="col"/><c:grouping val="clustered"/><c:varyColors val="0"/>${ seriesXml }<c:gapWidth val="150"/><c:overlap val="0"/><c:axId val="${ categoryAxisId }"/><c:axId val="${ valueAxisId }"/></c:barChart>${ axis }`;
    else if (chart.type === 'line') plot = `<c:lineChart><c:grouping val="standard"/><c:varyColors val="0"/>${ seriesXml }<c:marker val="1"/><c:smooth val="0"/><c:axId val="${ categoryAxisId }"/><c:axId val="${ valueAxisId }"/></c:lineChart>${ axis }`;
    else plot = `<c:pieChart><c:varyColors val="1"/>${ series.slice(0, 1).join('') }<c:firstSliceAng val="0"/></c:pieChart>`;

    const legend = chart.type === 'pie' || chart.series.length > 1 ? '<c:legend><c:legendPos val="r"/><c:overlay val="0"/></c:legend>' : '';

    return `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><c:chartSpace xmlns:c="http://schemas.openxmlformats.org/drawingml/2006/chart" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main"><c:chart>${ title }<c:plotArea><c:layout/>${ plot }</c:plotArea>${ legend }<c:plotVisOnly val="1"/><c:dispBlanksAs val="gap"/></c:chart><c:spPr><a:ln><a:noFill/></a:ln></c:spPr></c:chartSpace>`;
  }

  private formulaElement(sheetId: string, range: CellRange, sheets: readonly OoxmlSheetInfo[]): string {
    return `<c:f>${ StreamingXmlTokenizer.escapeText(this.cellFormula(sheetId, range, sheets)) }</c:f>`;
  }

  private cellFormula(sheetId: string, range: CellRange, sheets: readonly OoxmlSheetInfo[]): string {
    const sheetName = sheets.find(sheet => sheet.id === sheetId)?.name;

    if (!sheetName) throw new Error(`Chart data sheet ${ sheetId } no longer exists`);
    const quote = `'${ sheetName.replace(/'/g, "''") }'`;
    const start = `$${ this.columnName(range.start.col) }$${ range.start.row + 1 }`;
    const end = `$${ this.columnName(range.end.col) }$${ range.end.row + 1 }`;

    return `${ quote }!${ start }${ start === end ? '' : `:${ end }` }`;
  }

  private appendContentTypeOverrides(xml: string, partNames: ReadonlySet<string>): string {
    const existing = new Set<string>();
    const tokenizer = new StreamingXmlTokenizer(xml);
    let token: XmlToken | null;

    while ((token = tokenizer.next())) {
      if (token.kind === 'start' && token.localName === 'Override' && token.attributes.PartName) existing.add(token.attributes.PartName.replace(/^\//, ''));
    }
    const additions = [...partNames].filter(partName => !existing.has(partName)).map(partName => {
      const type = partName.startsWith('xl/charts/') ? CHART_CONTENT_TYPE : DRAWING_CONTENT_TYPE;

      return `<Override PartName="/${ StreamingXmlTokenizer.escapeAttribute(partName) }" ContentType="${ type }"/>`;
    }).join('');

    return additions ? this.appendRootChild(xml, 'Types', additions) : xml;
  }

  private appendRootChild(xml: string, rootName: string, childXml: string): string {
    const root = this.rootContainer(xml, rootName);

    if (!root) throw new Error(`OOXML part is missing its ${ rootName } root element`);
    if (root.selfClosing) {
      const opening = root.openingTag.replace(/\s*\/\s*>$/, '>');

      return `${ xml.slice(0, root.openStart) }${ opening }${ childXml }</${ root.openingTag.match(/^<([^\s/>]+)/)?.[1] ?? rootName }>${ xml.slice(root.end) }`;
    }

    return `${ xml.slice(0, root.closeStart) }${ childXml }${ xml.slice(root.closeStart) }`;
  }

  private rootContainer(xml: string, localName: string): XmlContainer | null {
    const tokenizer = new StreamingXmlTokenizer(xml);
    const stack: Array<{ name: string; token: XmlToken }> = [];
    let root: XmlToken | null = null;
    let token: XmlToken | null;

    while ((token = tokenizer.next())) {
      if (token.kind === 'start') {
        if (!root) {
          if (token.localName !== localName) return null;
          root = token;
          if (token.selfClosing) return {
            openStart: token.start, openEnd: token.end, closeStart: token.end, end: token.end,
            openingTag: token.raw, closingTag: '', selfClosing: true,
          };
          stack.push({ name: token.localName, token });
        }
        else if (!token.selfClosing) stack.push({ name: token.localName, token });
      }
      else if (token.kind === 'end' && root) {
        const top = stack.at(-1);

        if (top?.name === token.localName) stack.pop();
        if (!stack.length) return {
          openStart: root.start, openEnd: root.end, closeStart: token.start, end: token.end,
          openingTag: root.raw, closingTag: token.raw, selfClosing: false,
        };
      }
    }

    return null;
  }

  private firstRootChildPosition(xml: string, rootName: string, childNames: readonly string[]): number | null {
    const tokenizer = new StreamingXmlTokenizer(xml);
    const names = new Set(childNames);
    let depth = 0;
    let rootSeen = false;
    let token: XmlToken | null;

    while ((token = tokenizer.next())) {
      if (token.kind === 'start') {
        if (!rootSeen && token.localName === rootName) {
          rootSeen = true;
          depth = 1;
          continue;
        }
        if (rootSeen && depth === 1 && names.has(token.localName)) return token.start;
        if (rootSeen && !token.selfClosing) depth++;
      }
      else if (token.kind === 'end' && rootSeen) {
        depth--;
        if (depth === 0) return token.start;
      }
    }

    return null;
  }

  private setAttribute(tag: string, name: string, value: string): string {
    if (new RegExp(`(?:^|\\s)${ name.replace(':', '\\:') }\\s*=`).test(tag)) return tag;
    const close = /\s*\/?>$/.exec(tag)?.[0] ?? '>';

    return `${ tag.slice(0, -close.length) } ${ name }="${ StreamingXmlTokenizer.escapeAttribute(value) }"${ close }`;
  }

  private nextPartName(prefix: string, suffix: string, changed: ReadonlyMap<string, Uint8Array>): string {
    let number = 1;

    while (this.zip.hasPart(`${ prefix }${ number }${ suffix }`) || changed.has(`${ prefix }${ number }${ suffix }`)) number++;

    return `${ prefix }${ number }${ suffix }`;
  }

  private emptyRelationships(): string {
    return `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="${ RELATIONSHIP_NS }"/>`;
  }

  private emptyRelationshipsBytes(): Uint8Array {
    return new TextEncoder().encode(this.emptyRelationships());
  }

  private emptyDrawing(): Uint8Array {
    return new TextEncoder().encode('<?xml version="1.0" encoding="UTF-8" standalone="yes"?><xdr:wsDr xmlns:xdr="http://schemas.openxmlformats.org/drawingml/2006/spreadsheetDrawing" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main"/>');
  }

  private partBytes(partName: string, changed: ReadonlyMap<string, Uint8Array>): Uint8Array | null {
    const updated = changed.get(partName);

    if (updated) return updated;

    return this.zip.hasPart(partName) ? this.zip.readPart(partName) : null;
  }

  private partXml(partName: string, changed: ReadonlyMap<string, Uint8Array>): string | null {
    const bytes = this.partBytes(partName, changed);

    return bytes ? this.decode(bytes) : null;
  }

  private decode(bytes: Uint8Array): string {
    return this.textCodec.decode(bytes);
  }

  private relativeTarget(fromPart: string, toPart: string): string {
    const from = fromPart.split('/').slice(0, -1);
    const to = toPart.split('/');
    let common = 0;

    while (common < from.length && common < to.length && from[common] === to[common]) common++;

    return `${ '../'.repeat(from.length - common) }${ to.slice(common).join('/') }`;
  }

  private markUnsupported(sheetId: string, reason: string): void {
    const list = this.unsupportedBySheet.get(sheetId) ?? [];

    list.push(reason);
    this.unsupportedBySheet.set(sheetId, list);
  }

  private dataRange(series: readonly SpreadsheetChartSeries[]): CellRange {
    const first = series[0];

    if (!first) return { start: { row: 0, col: 0 }, end: { row: 0, col: 0 } };
    const ranges = [first.categoryRange, first.valueRange];

    return {
      start: {
        row: Math.min(...ranges.map(range => range.start.row)),
        col: Math.min(...ranges.map(range => range.start.col)),
      },
      end: {
        row: Math.max(...ranges.map(range => range.end.row)),
        col: Math.max(...ranges.map(range => range.end.col)),
      },
    };
  }

  private vectorRange(range: CellRange): boolean {
    return range.start.row === range.end.row || range.start.col === range.end.col;
  }

  private rangeLength(range: CellRange): number {
    return Math.max(range.end.row - range.start.row + 1, range.end.col - range.start.col + 1);
  }

  private singleCell(range: CellRange): boolean {
    return range.start.row === range.end.row && range.start.col === range.end.col;
  }

  private columnIndex(name: string): number {
    let value = 0;

    for (const character of name.toLocaleUpperCase('en-US')) value = value * 26 + character.charCodeAt(0) - 64;

    return value - 1;
  }

  private columnName(index: number): string {
    let value = index + 1;
    let output = '';

    while (value > 0) {
      value--;
      output = String.fromCharCode(65 + value % 26) + output;
      value = Math.floor(value / 26);
    }

    return output;
  }

  private validAddress(address: CellAddress): boolean {
    return Number.isInteger(address.row) && Number.isInteger(address.col) && address.row >= 0 && address.row < 1_048_576 && address.col >= 0 && address.col < 16_384;
  }
}
