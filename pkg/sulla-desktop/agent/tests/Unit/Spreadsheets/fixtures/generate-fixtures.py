# SPDX-License-Identifier: GPL-2.0-or-later
"""Regenerates the synthetic spreadsheet fixtures: python3 generate-fixtures.py (needs openpyxl 3.1.5)."""
import datetime
from pathlib import Path

from openpyxl import Workbook
from openpyxl.cell.rich_text import CellRichText, TextBlock
from openpyxl.cell.text import InlineFont
from openpyxl.comments import Comment
from openpyxl.formatting.rule import CellIsRule, ColorScaleRule
from openpyxl.styles import PatternFill
from openpyxl.workbook.defined_name import DefinedName
from openpyxl.worksheet.datavalidation import DataValidation
from openpyxl.worksheet.formula import ArrayFormula

ROOT = Path(__file__).resolve().parent
EPOCH = datetime.datetime(2026, 1, 1)


class WorkbookFixtures:
    def save(self, book, name):
        book.properties.creator = 'sulla-fixtures'
        book.properties.created = book.properties.modified = EPOCH
        book.save(ROOT / 'xlsx' / name)

    def edge_cases(self):
        book = Workbook()
        data = book.active
        data.title = 'Data'
        data.append(['Item', 'Qty', 'Price', 'When', 'Share', 'Code', 'Card'])
        for i in range(1, 11):
            data.append([f'item {i}', i, 1.25 * i, datetime.date(2026, 1, i), i / 100, f'{i:05d}', f'411111111111{i:04d}'])
        for row in range(2, 12):
            data[f'C{row}'].number_format = '"$"#,##0.00'
            data[f'D{row}'].number_format = 'yyyy-mm-dd'
            data[f'E{row}'].number_format = '0.00%'
        data['H1'] = CellRichText(['plain ', TextBlock(InlineFont(b=True), 'bold'), TextBlock(InlineFont(i=True), ' italic 🚀')])
        data.merge_cells('I1:K1')
        data['I1'] = 'merged heading'
        data.column_dimensions['A'].width = 24
        data.column_dimensions['B'].width = 6.5
        data.freeze_panes = 'B2'
        data.auto_filter.ref = 'A1:G11'
        data.conditional_formatting.add('B2:B11', CellIsRule(operator='greaterThan', formula=['5'], fill=PatternFill('solid', fgColor='FFC7CE')))
        data.conditional_formatting.add('C2:C11', ColorScaleRule(start_type='min', start_color='FFFFFF', end_type='max', end_color='63BE7B'))
        choices = DataValidation(type='list', formula1='"red,green,blue"', allow_blank=True)
        choices.add('L2:L11')
        data.add_data_validation(choices)
        data['A2'].comment = Comment('legacy comment', 'sulla-fixtures')

        calc = book.create_sheet('Calc Sheet')
        calc['A1'] = '=SUM(Data!B2:B11)'
        calc['A2'] = "=VLOOKUP(\"item 3\",Data!A2:C11,3,FALSE)"
        calc['A3'] = '=1/0'
        calc['A4'] = '=#REF!+1'
        calc['B1'] = '=C1'  # circular pair
        calc['C1'] = '=B1'
        calc['D1'] = ArrayFormula('D1:D3', '=Data!B2:B4*2')
        calc['E1'] = '=TaxRate*A1'
        calc['F1'] = '=LocalTotal'

        hidden = book.create_sheet('Hidden')
        hidden.sheet_state = 'hidden'
        hidden['A1'] = 0.0825

        book.defined_names['TaxRate'] = DefinedName('TaxRate', attr_text='Hidden!$A$1')
        calc.defined_names['LocalTotal'] = DefinedName('LocalTotal', attr_text="'Calc Sheet'!$A$1")
        self.save(book, 'edge-cases.generated.xlsx')

    def twenty_sheets(self):
        book = Workbook()
        book.remove(book.active)
        for n in range(1, 21):
            sheet = book.create_sheet(f'Sheet {n:02d}')
            for row in range(1, 51):
                sheet.append([f's{n}r{row}', n * row, f'=B{row}*2'])
            if n > 1:
                sheet['D1'] = f"='Sheet {n - 1:02d}'!B1+1"
        self.save(book, 'twenty-sheets.generated.xlsx')


class CsvFixtures:
    def write(self, name, data):
        (ROOT / 'csv' / name).write_bytes(data)

    def all(self):
        self.write('comma-crlf.csv', b'id,name,qty\r\n1,apple,3\r\n2,pear,4\r\n')
        self.write('semicolon-lf.csv', b'id;name;price\n1;apple;1,50\n2;pear;2,75\n')
        self.write('tab-lf.csv', b'id\tname\tnote\n1\tapple\ta, b; c\n')
        self.write('quoted-fields.csv', b'id,text,extra\r\n1,"a, b",x\r\n2,"say ""hi""",y\r\n3,"line one\nline two",z\r\n4,"",""\r\n5,"always quoted","q"\r\n')
        self.write('utf8.csv', 'name,note\nZo\u00eb,emoji \U0001F680\U0001F469\u200d\U0001F4BB\nJos\u00e9,\u65e5\u672c\u8a9e\n'.encode('utf-8'))
        self.write('utf8-bom.csv', b'\xef\xbb\xbf' + 'name,city\r\nZo\u00eb,M\u00fcnchen\r\n'.encode('utf-8'))
        self.write('windows-1252.csv', 'name;price;quote\r\nJos\u00e9;\u20ac5;\u201csmart\u201d\r\nM\u00fcller;\u00a37;na\u00efve\r\n'.encode('cp1252'))
        self.write('no-trailing-newline.csv', b'a,b\n1,2')
        self.write('leading-zeros-long-numbers.csv', b'zip,card,big,exp,date\n00501,4111111111111111,9007199254740993,1E5,03/04/2026\n007,"0012",-0.10,+5,2026-04-03\n')
        self.write('one-cell.csv', b'x')
        self.write('empty.csv', b'')
        columns = range(1, 1001)
        self.write('thousand-columns.csv', (','.join(f'c{i}' for i in columns) + '\n' + ','.join(str(i) for i in columns) + '\n').encode())


if __name__ == '__main__':
    (ROOT / 'xlsx').mkdir(exist_ok=True)
    (ROOT / 'csv').mkdir(exist_ok=True)
    WorkbookFixtures().edge_cases()
    WorkbookFixtures().twenty_sheets()
    CsvFixtures().all()
