# Epic C · Sheets as databases

Brief: Sulla Files `Projects/sulla-desktop/files-editing/Brief · C · Sheets as databases.md` (frozen).
Acceptance C1-C12 in the brief. Builds on Epic B (Univer grid, OOXML part-preserving codec, Files binary I/O).

## Decisions
- Data stays ordinary cells; the file opens as a normal workbook in Excel/Numbers (C9).
- Stable row ids: hidden trailing column `_sulla_row_id` on each typed sheet (survives Excel sort/insert).
- Schema (column types, links, views, page grants): JSON in very-hidden sheet `_sulla_db`.
- Activity feed: very-hidden sheet `_sulla_activity`, one change per row, person and agent actors alike.
- Link cells show linked rows' primary text; ids live in the schema; back-links derived (two-way).
- Links within one workbook first. Cross-file later.
- Agents have no restrictions; every change is a Files version and can be undone with Files restore.
- Connected pages talk to a bridge that enforces the grant (columns, access); pages never get raw bytes.
- Public pages get an explicit published copy of only the granted columns.
- Contracts: `pkg/sulla-desktop/shared/spreadsheet/database/SheetDatabaseContracts.ts`.

## Undo
The epic is not merged to main. Until then main is untouched. After a merge: revert the merge commit.
