// SPDX-License-Identifier: GPL-2.0-or-later
// Every path assumption the harness makes about the package, in one place.
// If the package layout moves (e.g. the collector's install location), change it here.
export class PackagePaths {
  /** Files path the Files App installs to (package.yaml files item targetPath). */
  static APP_TARGET = 'Dashboards/morning-report';

  static JOURNAL = 'journal.json';

  static DATA_JSON = 'data.json';

  static PAGES = Object.freeze(['_sulla-app.yaml', 'index.html', 'checkin-funnel.html']);

  static AGENT_SLUG = 'goal-coach';

  static WORKFLOW_SLUG = 'morning-report';

  /** Located by basename anywhere in the package, so moving it needs no change here. */
  static COLLECTOR_BASENAME = 'generate_morning_report.py';

  /** App-relative path of the collector the workflow runs (must ship). */
  static COLLECTOR_REL = 'collector/generate_morning_report.py';

  /** App-relative path of the maintainer's fixture test (must never ship). */
  static COLLECTOR_TEST_REL = 'collector/test_projects_collector.py';

  /** Prefixes the workflow exec command may use for the Files root. */
  static FILES_ROOT_TOKENS = Object.freeze(['${SULLA_FILES_ROOT:-/mnt/sulla-files}/', '${SULLA_FILES_ROOT}/', '$SULLA_FILES_ROOT/', '/mnt/sulla-files/']);

  static dataJsonRel() {
    return `${ PackagePaths.APP_TARGET }/${ PackagePaths.DATA_JSON }`;
  }

  /** Files-relative path of the script a workflow exec command runs, or null. */
  static filesPathFromCommand(command) {
    const text = String(command || '');

    for (const token of PackagePaths.FILES_ROOT_TOKENS) {
      const at = text.indexOf(token);

      if (at < 0) continue;
      const rest = text.slice(at + token.length);
      const m = /^([^"']+?\.py)/.exec(rest);

      if (m) return m[1];
    }

    return null;
  }
}
