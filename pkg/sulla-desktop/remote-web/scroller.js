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
    this.lastVvh = 0;
    this.lastVvt = -1;
    this.lastKbOpen = false;
    this.lastFullH = 0;
    this.jumpingUntil = 0;
  }

  standaloneFullHeight(layoutH, kbOpen) {
    if (kbOpen || typeof window === 'undefined' || typeof navigator === 'undefined') return 0;
    const isStandalone = window.navigator.standalone === true || window.matchMedia?.('(display-mode: standalone)').matches === true;
    const isIphone = /iPhone|iPod/i.test(navigator.userAgent || '');
    const isPortrait = (window.innerWidth || 0) < (window.innerHeight || 0);
    if (!isStandalone || !isIphone || !isPortrait) return 0;
    const screenH = Math.max(window.screen?.height || 0, window.screen?.width || 0);
    const gap = screenH - layoutH;
    // Only compensate for the known iOS standalone safe-area-inset-top shortfall (typically 47–62px).
    return gap > 2 && gap <= 100 ? Math.round(screenH) : 0;
  }

  bindVisualViewport() {
    if (this.viewportBound || typeof window === 'undefined' || !window.visualViewport) return;
    this.viewportBound = true;
    let rafId = 0;
    const syncViewport = () => {
      if (rafId) return;
      rafId = requestAnimationFrame(() => {
        rafId = 0;
        const vv = window.visualViewport;
        if (!vv || !Number.isFinite(vv.height) || vv.height < 200) return;
        const nextH = Math.round(vv.height);
        const nextT = Math.max(0, Math.round(vv.offsetTop || 0));
        const layoutH = Math.max(window.innerHeight || 0, document.documentElement.clientHeight || 0);
        const kbOpen = layoutH > 0 && nextH < layoutH - 100;
        const nextFullH = this.standaloneFullHeight(layoutH, kbOpen);
        const hChanged = Math.abs(nextH - this.lastVvh) >= 2;
        const tChanged = Math.abs(nextT - this.lastVvt) >= 2;
        const kbChanged = kbOpen !== this.lastKbOpen;
        const fullHChanged = nextFullH !== this.lastFullH;
        if (!hChanged && !tChanged && !kbChanged && !fullHChanged) return;
        this.lastVvh = nextH;
        this.lastVvt = nextT;
        this.lastKbOpen = kbOpen;
        this.lastFullH = nextFullH;
        const root = document.documentElement;
        root.classList.toggle('kb-open', kbOpen);
        if (kbOpen) {
          root.style.setProperty('--vvh', `${ nextH }px`);
          root.style.setProperty('--vvt', `${ nextT }px`);
        } else {
          root.style.removeProperty('--vvh');
          root.style.removeProperty('--vvt');
        }
        root.classList.toggle('ios-standalone-fill', nextFullH > 0);
        if (nextFullH > 0) root.style.setProperty('--app-full-h', `${ nextFullH }px`);
        else root.style.removeProperty('--app-full-h');
        if ((hChanged || kbChanged || fullHChanged) && this.stickToBottom) {
          const el = document.getElementById('transcript');
          if (el) el.scrollTop = el.scrollHeight;
        }
      });
    };
    const scheduleResync = () => {
      syncViewport();
      setTimeout(syncViewport, 80);
      setTimeout(syncViewport, 300);
    };
    window.visualViewport.addEventListener('resize', syncViewport);
    window.visualViewport.addEventListener('scroll', syncViewport);
    window.addEventListener('resize', syncViewport);
    window.addEventListener('orientationchange', scheduleResync);
    window.addEventListener('pageshow', scheduleResync);
    document.addEventListener('visibilitychange', () => {
      if (!document.hidden) scheduleResync();
    });
    document.addEventListener('focusin', scheduleResync);
    document.addEventListener('focusout', scheduleResync);
    syncViewport();
  }

  pinToBottom() {
    this.stickToBottom = true;
    this.showJumpBottom = false;
  }

  clearJumpLock() {
    this.jumpingUntil = 0;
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
    if (!el.dataset.scrollBound) {
      el.dataset.scrollBound = '1';
      el.addEventListener('scroll', () => {
        this.savedScrollTop = el.scrollTop;
        this.syncJumpButton();
      }, { passive: true });
    }

    if (this.stickToBottom) {
      this.scrollToBottom(false);
    } else {
      el.scrollTop = this.savedScrollTop;
      this.syncJumpButton();
    }
  }

  scrollToBottom(smooth = false) {
    this.pinToBottom();
    const elNow = document.getElementById('transcript');
    const dist = elNow ? (elNow.scrollHeight - elNow.scrollTop - elNow.clientHeight) : 0;
    const useSmooth = Boolean(smooth && elNow && dist <= elNow.clientHeight * 2.5 && typeof elNow.scrollTo === 'function');
    this.jumpingUntil = useSmooth ? Date.now() + 900 : 0;
    const snap = () => {
      const el = document.getElementById('transcript');
      if (!el) return;
      if (useSmooth) {
        el.scrollTo({ top: el.scrollHeight, behavior: 'smooth' });
      } else {
        el.scrollTop = el.scrollHeight;
      }
      this.savedScrollTop = el.scrollTop;
      this.syncJumpButton();
    };
    requestAnimationFrame(snap);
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
      if (activityText) {
        let mainEl = document.getElementById('activity-bar-main');
        if (!mainEl) {
          actEl.innerHTML = '<div class="activity-row"><span class="activity-left"><span class="state-icon working" aria-label="Working"><svg viewBox="0 0 24 24"><path d="M12 3a9 9 0 1 1-9 9" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round"/></svg></span><span id="activity-bar-main" class="activity-main"></span></span></div>';
          mainEl = document.getElementById('activity-bar-main');
        }
        if (mainEl) mainEl.textContent = activityText;
      }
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
    if (Date.now() < this.jumpingUntil && distance > 80) {
      this.stickToBottom = true;
      this.showJumpBottom = false;
      btn.classList.add('hidden');
      return;
    }
    if (distance <= 80) this.clearJumpLock();
    const away = distance > 80;
    this.stickToBottom = !away;
    this.showJumpBottom = away;
    btn.classList.toggle('hidden', !away);
  }
}
