import { readFileSync, writeFileSync } from 'node:fs';

const file = 'pkg/sulla-desktop/agent/tests/Feature/UseCases/PublishedAgentActivation.spec.ts';
let source = readFileSync(file, 'utf8');

const probes = [
  ['await database.initialize();', 'database.initialize'],
  ['await postgresClient.initialize();', 'postgresClient.initialize'],
  ['await postgresClient.query(`SET search_path TO "${ database.schema }", public`);', 'postgresClient SET search_path'],
  ['await database.applyMigrations();', 'database.applyMigrations'],
  ['await modelRouter.getEditableState();', 'modelRouter.getEditableState'],
  ["await database.query('UPDATE use_case_files_state SET initial_export_completed_at=NOW() WHERE singleton=TRUE');", 'use_case_files_state bootstrap update'],
  ['await expect(service.scan()).rejects.toThrow(\'activation will retry\');', 'first service.scan expected rejection'],
  ['await service.scan();', 'second service.scan activation'],
];

for (const [statement, label] of probes) {
  if (!source.includes(statement)) {
    console.error(`diagnostic probe target missing: ${ label }`);
    continue;
  }
  const replacement = `console.error('[A2-DIAG] BEFORE ${ label}');\n    ${ statement}\n    console.error('[A2-DIAG] AFTER ${ label}');`;
  source = source.replace(statement, replacement);
}

writeFileSync(file, source);
