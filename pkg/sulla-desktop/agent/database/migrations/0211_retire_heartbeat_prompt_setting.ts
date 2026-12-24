// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import { createHash } from 'crypto';

import type { PoolClient } from 'pg';

/**
 * Retires the `heartbeatPrompt` setting. Nothing has read it since the
 * Heartbeat started running its assigned agent's own prompt (#4398), but every
 * install still carries the old ~10 KB idea-lab directive in PostgreSQL.
 *
 * A row that holds any shipped default (verbatim, differing only in line
 * endings or trailing whitespace, or carrying a stable shipped phrase) is
 * deleted. Any other row the human wrote is kept by appending it to
 * `heartbeatMobileInstructions`, the human-instructions setting every wake
 * message already carries, so nothing the human wrote is lost. SullaSettingsModel's legacy cache cleanup evicts
 * both keys from Redis on the same boot.
 */
export class RetireHeartbeatPromptSettingMigration {
  static readonly RETIRED_PROPERTY = 'heartbeatPrompt';
  static readonly INSTRUCTIONS_PROPERTY = 'heartbeatMobileInstructions';

  /** SHA-256 of every heartbeatPrompt default shipped in agent/prompts/heartbeat.{ts,md}. */
  static readonly SHIPPED_DEFAULT_SHA256: ReadonlySet<string> = new Set([
    '00794656b2fc84c37e8f82d8533af58ff467da45101c65b6ca6805888730a4aa',
    '019fdcd8bab8533d49024456463ae239ccc550f79b02d635fd91212b27204df4',
    '04d0362139d493ac1141357ecf51c9073929afa554a5f8e6060cead6c86388aa',
    '1d9e17cae0e56929115cf381b65302a1e9f7fbef42d06344186af64b7edd370f',
    '22060386b680b9d0946f5fea47a24fd721cf278303aba5df1b93af5255366c9e',
    '233d804de942a02bb94c2156ee30a801aac6959e3c28facbc5a990fe9f0097f2',
    '2c5a9013d5d322b274fc1c54ac407efc53c6bd2559dd77fecc1c7debd1959cd9',
    '308997de0dc03fc09d3c5b0551475eab8696ee5fc1eb7a344da3cd3d22a1b010',
    '3163896e2da66efc29081f32c75fc0aa3a67856f82e5bb88b47e2b1ea02f7681',
    '3291ad4867a5fe788840c0b5e3eb5c312f89f3a85b40f2ba01e0bee5507421b1',
    '38f49ce4b8efa6e22b434b84253bb8fb78c088c518dbfcd5abafaf51b54e4580',
    '3c5abdc0cabf1f48ae8f62a3e463b7ebf9846a5fef4faeee8217e2ba08f055a1',
    '41a3457ef2fe06cc326ff7f13a287ba4b09f64eef15db409ef784bf76e99aae7',
    '45f8e5a38fd42c6e83fa424bb41d0429a12fb85fdfe5aa938d4baf05b79b08e1',
    '472456d921bdf521ff5a2e9b29a7a7b634ab0156da0058b67e4f95d0197257be',
    '4ac9a677da6a2911d86fa9c50d1454f76749f04f57ec2a97a29dd3402d84891f',
    '515a146c75511b157387b2c53c41fa09a17009a775fae0b59f0c68379c587ceb',
    '54e733564efa95e4476d48ed4f431ad5fa41ee8238e44e96219ef78ca5ccd7db',
    '5a2419c09ca4df29d48ced14676e1e1c2d3196cb4489fd8ed7ecc5c6307db4a4',
    '5d8315a3529a4d271682d1094382bf96f4eb43209dccedf61b7b39ff00b09152',
    '62821f88fc1713a848b0999e4b4435471fa22ef397a56c4859da5c27a37a46cf',
    '6293e699d9ecbd43cf8066b63f1c6a83f2f010c7f6952dcc37ac46d6fcf73d58',
    '6505334dc628730d7464cd24c3924b7ecbb945296ce30ff853008627cb44ee29',
    '65815d0d264451f6594e328632fdf9374bd85b7787aa13bd67bddb61cfd42837',
    '675efdffbfa828c89fbc4e99b53a5f525e286a243d1749a80e65f6ab8b5660cb',
    '69aabf5a8892e081427e280d03c2d33efe7589dfc97f636721f04d7981765611',
    '731ff96a27d2192aaeadd618a1af67379c9e3bea9fe7f466a0af2ca88160cf26',
    '739fcbbd395adb87edb588da5ec9150b6e1ff610f539d62c0f662c93bf05ba42',
    '76a088ddd3aac268ad1517cba647f84da6039b29c96bf16cb13444ce5c558b34',
    '7717fb02993180084b134a6a908f045eaa7bd48db9ec58b93901a272093f447b',
    '77e4b86175c06593dd127045fa7edd13a8ae160c4ed6d30d4f15e06af176a53c',
    '795c34bae6ff64bc19c106afd22c537fe5d29f635857e70c7dbf732aaf37a0ba',
    '7d781c2708a78672bd1fa0d6ce7c73d5ee154b39dbe0e4d72a1cd976bde6afda',
    '7e8e21796d1b259a5fbc820adc4e98d1b30c659460136d1f7d4c0af395a9f834',
    '81afd0936620c47205bbba764937858d07f39ad4dcca2672a85ab2d8ee9d7f1d',
    '82cb8d874892634bcafc3758ecd59f529861283876c2ac13d6bc7d5e3dae544c',
    '85eba458cfc83d916b7d2ad9daa26eadaf7aa1a44954499375f6995faef9f5b9',
    '87846e99a8a71b4a0f3107e3ae27526229bd66b4c54b7ec26e22ecb303bc010a',
    '8d85391e1267232bffe82ec2c0f88c92b3ab5488b2915b11a586cd7d34e4f5c7',
    '8eea673d6d17e17b9086ee7c9eadf15510ac0ae8e4a1c92bbccc2e2862008a86',
    '93db1042fe03d231ee153350bda37e7187043b6610c23a91741e94d1538c292a',
    '97672bad8ed1e2979c440e67e51937669c35063c1f0e7d3eb5e8d377a3526101',
    '9788415e1d5cabcdf6128884eda8782dc76c22ed7b29c1a3829e727021add6de',
    '97ef46df0cecd5e867a9f03f7230444c67483bfa2a147752be04823a70a54cbe',
    '98a3bb359df1db8e63a8c6b2da3e7ed3011abb6f6a7639da418929dd25cc88fc',
    '9b5b3cd7c7d32fa5593b2a0cb0e951c003091706d2db4159fe66b6e81de5d81e',
    'a02fae129ee825cb8ecfc6a56f4bb955e9a3a602da424239164eb801947e209c',
    'a69ac644cbcd4b89ba6f5211e49ec37ac25b84c7b2738c4932e06ba057ad3594',
    'a98d430e44b8b3ccc49ca9212aec0b6d76a37237c341f589f47a48ab46157224',
    'ae043200188b6ea6b0d392a2fb30eab29e20f130fe5e7a7fd2bea29b278236df',
    'afba12e74c11851cca79351ba2978ed66ef82533223fecf43874e4158ac646b3',
    'b0717302cc394abe2cf249c951b5a2622543a26d491167ccd3e158fea81fed7e',
    'b943b6900f9bc4c3827062b8f668232baa0a93d0266a2128943530e1ddc1e68f',
    'bd21f4826d35beda1456db3b101396caebf6c5882c144504d1cad246c8249e52',
    'bdaced6c7b42ac8a3bb705508cd89a073e0ea743cc666c7ac82aa7f5a5d51a1f',
    'cca04cc234f10c401c70c1784083dc314d0894b11c11553b90cb3e307d4a788c',
    'ce851eac95d75fe9f038bfc72a6d1e969d060a0be94168259b50a80d31ee3767',
    'cf5c256de1fa7b031b7b63d0aa12709df2053bcd51d7396a3063585d8c563a33',
    'd7452deee085b6f9eb94c34d67e5086cdf5f6caa54a55e56fff7450094b6a4f3',
    'd818048551463090cf46983bd8d4abbdd55ec87054172fc3ae96595d75c37bc6',
    'd9722311330b52abf3b4dfc0e37d52fe0ef5aa883189a5567e33bc3088ee4269',
    'e0bebfee583052cdb39751aa7ddaac11749bc72849d96a85f684bd1f6d542f19',
    'e197aa2ff2c08172c49b1eb263f34978108f93022f44633d05a6885c67b6d9c8',
    'e1caaa3b341aa57cda67cb4c4ef6ff2c43fa75c74d21d809271c68443e80f4be',
    'e5bf823bba073e431e781347399897263a6297eff29a9dcd274a6854267df13f',
    'ea972b60da823e5661fed22236ddc6180be1dee9ba1f840aac9f0e1a8d307037',
    'edfb0a7f5ed31f609b6193ef7d8242b531e0cded80a351b8e1448faf2418c382',
    'ee90292436dc3d17bc860e6ea0653002249083a56dd6ca0ccabbb1eaf2f9152b',
    'f0555996b5f5fc444ba8d90e6add8674a3ac0f32c5a81091fda85cd0845dc0ee',
    'f9f6db58722a07d7f380dddc00e21656a11a25caa60bbe1b2f8497929836c5c8',
    'fdfc3a271d5ac689269e0e9f4e0f2614be0806d4f27e91a08d6ababb27963248',
    'fe30a446a1ccb33734710765475315b63b61cb85534ed4231f6a22f0fba2ef3c',
  ]);

  static async up(client: Pick<PoolClient, 'query'>): Promise<void> {
    const self = RetireHeartbeatPromptSettingMigration;
    const rows = (await client.query<{ value: string | null }>(
      'DELETE FROM sulla_settings WHERE property = $1 RETURNING value',
      [self.RETIRED_PROPERTY],
    )).rows;
    const value = rows[0]?.value ?? '';
    if (!value.trim() || self.isShippedDefault(value)) return;

    await client.query(
      `INSERT INTO sulla_settings (property, value, "cast") VALUES ($1, $2, 'string')
       ON CONFLICT (property) DO UPDATE
         SET value = CASE WHEN COALESCE(btrim(sulla_settings.value), '') = '' THEN EXCLUDED.value
                          ELSE sulla_settings.value || E'\\n\\n' || EXCLUDED.value END`,
      [self.INSTRUCTIONS_PROPERTY, value.trim()],
    );
  }

  /** The retired setting has no reader, so there is nothing to restore. */
  static async down(): Promise<void> {}

  /** Stable phrases only the shipped idea-lab defaults carry. */
  static readonly SHIPPED_DEFAULT_PHRASES: readonly string[] = [
    'brainstorm at least five fresh ideas',
    'this is your time to think, invent, and try',
  ];

  /**
   * A shipped default survives as the retired default even after CRLF line
   * endings or trailing whitespace changed its bytes; a value is treated as
   * the default when any normalized form hashes into the set or it carries a
   * stable shipped phrase.
   */
  private static isShippedDefault(value: string): boolean {
    const unixLines = value.replace(/\r\n?/g, '\n');
    const strippedLines = unixLines.split('\n').map(line => line.trimEnd()).join('\n');
    // Shipped defaults may end with a newline, so try each normalization both untrimmed and trimmed.
    const forms = new Set([value, value.trim(), unixLines, unixLines.trim(), strippedLines, strippedLines.trim(), `${ strippedLines.trim() }\n`]);
    if ([...forms].some(form => this.SHIPPED_DEFAULT_SHA256.has(this.sha256(form)))) return true;
    const prose = unixLines.replace(/\s+/g, ' ').toLowerCase();
    return this.SHIPPED_DEFAULT_PHRASES.some(phrase => prose.includes(phrase));
  }

  private static sha256(text: string): string {
    return createHash('sha256').update(text).digest('hex');
  }
}

export const up = RetireHeartbeatPromptSettingMigration.up;
export const down = RetireHeartbeatPromptSettingMigration.down;
