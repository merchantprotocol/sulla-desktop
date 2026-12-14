// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

/**
 * Keeps the chat transcript pinned to the newest message when at the bottom,
 * preserves reading position when scrolled up across live re-renders, and
 * controls the floating "↓ Latest" button.
 */
export class TranscriptScroller {
  constructor() {
    this.stickToBottom = true;
    this.savedScrollTop = 0;
    this.showJumpBottom = false;
    this.savedDraft = '';
    this.savedComposerFocused = false;
    this.viewportBound = false;
  }

  bindVisualViewport() {
    if (this.viewportBound || typeof window === 'undefined' || !window.visualViewport) return;
    this.viewportBound = true;
    const syncHeight = () => {
      const vv = window.visualViewport;
      if (!vv || !Number.isFinite(vv.height) || vv.height < 200) return;
      document.documentElement.style.setProperty('--vvh', `${ Math.round(vv.height) }px`);
      document.documentElement.classList.toggle('kb-open', vv.height < window.innerHeight - 100);
      window.scrollTo(0, 0);
      if (this.stickToBottom) this.scrollToBottom(false);
    };
    window.visualViewport.addEventListener('resize', syncHeight);
    window.visualViewport.addEventListener('scroll', () => window.scrollTo(0, 0));
    syncHeight();
  }

  pinToBottom() {
    this.stickToBottom = true;
    this.showJumpBottom = false;
  }

  captureBeforeRender() {
    const el = document.getElementById('transcript');
    if (el) {
      const dist = el.scrollHeight - el.scrollTop - el.clientHeight;
      this.stickToBottom = this.stickToBottom || dist <= 80;
      this.savedScrollTop = el.scrollTop;
    }
    const input = document.getElementById('composer-input');
    if (input) {
      this.savedDraft = input.value || '';
      this.savedComposerFocused = document.activeElement === input;
    }
  }

  clearDraft() {
    this.savedDraft = '';
  }

  attachAfterRender(composerPreserved = false) {
    if (!composerPreserved) {
      const input = document.getElementById('composer-input');
      if (input) {
        if (this.savedDraft) input.value = this.savedDraft;
        if (this.savedComposerFocused) input.focus({ preventScroll: true });
      }
    }

    const el = document.getElementById('transcript');
    if (!el) return;
    el.addEventListener('scroll', () => {
      this.savedScrollTop = el.scrollTop;
      this.syncJumpButton();
    }, { passive: true });

    if (this.stickToBottom) {
      this.scrollToBottom(false);
    } else {
      el.scrollTop = this.savedScrollTop;
      this.syncJumpButton();
    }
  }

  scrollToBottom(smooth = false) {
    this.pinToBottom();
    const snap = () => {
      const el = document.getElementById('transcript');
      const end = document.getElementById('transcript-end');
      if (!el) return;
      if (smooth && end?.scrollIntoView) {
        end.scrollIntoView({ behavior: 'smooth', block: 'end' });
      } else {
        el.scrollTop = el.scrollHeight;
        end?.scrollIntoView?.({ behavior: 'auto', block: 'end' });
      }
      this.savedScrollTop = el.scrollTop;
      this.syncJumpButton();
    };
    requestAnimationFrame(() => {
      snap();
      requestAnimationFrame(snap);
    });
  }

  patchLiveStream(streamingContent, activityText, isHtml = false) {
    const streamEl = document.getElementById('transcript-streaming');
    if (streamEl) {
      if (isHtml) streamEl.innerHTML = streamingContent || '';
      else streamEl.textContent = streamingContent || '';
      streamEl.style.display = streamingContent ? '' : 'none';
    }
    const actEl = document.getElementById('activity-bar');
    if (actEl) {
      actEl.textContent = activityText || '';
      actEl.style.display = activityText ? '' : 'none';
    }
    if (this.stickToBottom) this.scrollToBottom(false);
    else this.syncJumpButton();
  }

  syncJumpButton() {
    const el = document.getElementById('transcript');
    const btn = document.getElementById('jump-bottom-btn');
    if (!el || !btn) return;
    const distance = el.scrollHeight - el.scrollTop - el.clientHeight;
    const away = distance > 80;
    this.stickToBottom = !away;
    this.showJumpBottom = away;
    btn.classList.toggle('hidden', !away);
  }
}
