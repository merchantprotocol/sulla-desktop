// SPDX-License-Identifier: GPL-2.0-or-later
// The drawer's only way to act: jump the core UI to an item in the active chat
// (navigate.*, needs chat.navigate). The plugin never answers, approves, denies,
// dismisses, sends or deletes anything; the user does that in Sulla itself.
export class NavigationService {
  /**
   * @param navigate the SDK's NavigateApi (client.navigate)
   * @param notice   { show(text), clear() } for jump failures
   */
  constructor(navigate, notice) {
    this.navigate = navigate;
    this.notice = notice;
  }

  toMessage(id) { return this.go(() => this.navigate.toMessage(id), 'that message') }
  toDecision(id) { return this.go(() => this.navigate.toDecision(id), 'that card') }
  toFile(id) { return this.go(() => this.navigate.toFile(id), 'that file') }
  toArtifact(id) { return this.go(() => this.navigate.toArtifact(id), 'that artifact') }

  async go(call, what) {
    try {
      await call();
      this.notice.clear();
      return true;
    } catch (error) {
      this.notice.show(this.describe(error, what));
      return false;
    }
  }

  describe(error, what) {
    switch (error?.code) {
    case 'permission_denied': return 'Jumping to the chat needs the "Open items in Sulla" permission. Check Settings › Plugins.';
    case 'not_found': return `Couldn't find ${ what } in this chat any more.`;
    case 'rate_limited': return 'Too many clicks at once. Try again in a moment.';
    case 'unavailable': return 'Sulla isn\'t showing a chat right now.';
    default: return `Couldn't open ${ what }.`;
    }
  }
}
