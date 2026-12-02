// SPDX-License-Identifier: GPL-2.0-or-later
import { createHash } from 'node:crypto';

/** CLI options intentionally contain no database URL or target-host setting. */
export class BenchmarkOptions {
  static parse(argv, defaults = {}) {
    const options = {
      baselineSqlFile: defaults.baselineSqlFile,
      minutes: 1,
      rows: 50_000,
      seed: 20_261_202,
    };
    const names = new Map([
      ['--minutes', 'minutes'],
      ['--rows', 'rows'],
      ['--seed', 'seed'],
    ]);

    for (let index = 0; index < argv.length; index++) {
      const argument = argv[index];
      if (argument === '--help' || argument === '-h') return { help: true };
      const [flag, inlineValue] = argument.split('=', 2);
      const property = names.get(flag);
      if (!property) throw new Error(`Unknown option: ${ flag }`);
      const value = inlineValue ?? argv[++index];
      if (!value || value.startsWith('--')) throw new Error(`Missing value for ${ flag }`);
      if (property.endsWith('File')) {
        options[property] = value;
        continue;
      }
      if (!/^\d+$/.test(value)) throw new Error(`${ flag } must be an integer`);
      options[property] = Number(value);
    }

    if (!options.baselineSqlFile) throw new Error('A baseline SQL file is required.');
    if (!Number.isSafeInteger(options.minutes) || options.minutes < 1 || options.minutes > 10) {
      throw new Error('--minutes must be between 1 and 10.');
    }
    if (!Number.isSafeInteger(options.rows) || options.rows < 1_000 || options.rows > 250_000) {
      throw new Error('--rows must be between 1000 and 250000.');
    }
    if (!Number.isSafeInteger(options.seed) || options.seed < 0 || options.seed > 2_147_483_647) {
      throw new Error('--seed must be between 0 and 2147483647.');
    }
    return options;
  }
}

/** Restricts query replay to one read-only SELECT against the synthetic fixture. */
export class SqlContract {
  static stripComments(sql) {
    return sql.replace(/\/\*[\s\S]*?\*\//g, ' ').replace(/^\s*--.*$/gm, ' ').trim();
  }

  static query(sql, label = 'query') {
    const statement = this.stripComments(sql).replace(/;\s*$/, '').trim();
    if (!/^(SELECT|WITH)\b/i.test(statement)) throw new Error(`${ label } must be a read-only SELECT.`);
    if (statement.includes(';')) throw new Error(`${ label } must contain exactly one SQL statement.`);
    if (/\b(INSERT|UPDATE|DELETE|MERGE|COPY|CALL|DO|ALTER|CREATE|DROP|TRUNCATE|GRANT|REVOKE)\b/i.test(statement)) {
      throw new Error(`${ label } must not contain a data-changing statement.`);
    }
    if (!/\bFROM\s+(?:(?:public)\s*\.\s*)?human_decisions\b/i.test(statement)) {
      throw new Error(`${ label } must read the synthetic public.human_decisions fixture.`);
    }
    return statement;
  }

  static fingerprint(source) {
    return createHash('sha256').update(source).digest('hex');
  }
}
