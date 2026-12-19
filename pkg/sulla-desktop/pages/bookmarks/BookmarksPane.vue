<!--
  Sulla Desktop · https://sulladesktop.com
  Copyright (c) 2025-2026 Merchant Protocol LLC.
  SPDX-License-Identifier: GPL-2.0-or-later
  "Sulla" is a trademark. See TRADEMARK.md.
-->
<!--
  BookmarksPane — window-level left pane (sits beside the ModeRail) that
  lists browser bookmarks and folders.

  Browsing model (VS Code "preview" semantics):
    click            → show the bookmark in the single preview tab; the pane
                       stays open so you can keep clicking through bookmarks
    ↑ / ↓            → move through the list, previewing as you go
    double-click / ⏎ → keep the preview tab open (it becomes a normal tab)
    ⌘/Ctrl-click, middle-click → open in a new tab in the background
  The preview tab also becomes a normal tab the moment you click or type in
  the page (see BrowserTab.vue + browserTabViewManager input-event).

  Everything that pops up (edit, confirm, undo) is rendered inline inside the
  pane: the native browser view is layered above the DOM, so anything that
  overflowed to the right would be hidden behind the page.
-->
<template>
  <aside
    class="bm"
    aria-label="Bookmarks"
  >
    <header class="bm-header">
      <span class="bm-title">Bookmarks</span>
      <div class="bm-actions">
        <button
          class="bm-action"
          type="button"
          :disabled="!canBookmarkActive"
          :title="canBookmarkActive ? (activeIsBookmarked ? 'Page already bookmarked' : 'Bookmark this page') : 'Open a web page to bookmark it'"
          aria-label="Bookmark this page"
          @click="bookmarkActivePage"
        >
          <svg
            width="14"
            height="14"
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            stroke-width="1.6"
            stroke-linecap="round"
            stroke-linejoin="round"
          >
            <path d="M19 21l-7-5-7 5V5a2 2 0 0 1 2-2h10a2 2 0 0 1 2 2z" />
            <line
              x1="12"
              y1="7"
              x2="12"
              y2="13"
            /><line
              x1="9"
              y1="10"
              x2="15"
              y2="10"
            />
          </svg>
        </button>
        <button
          class="bm-action"
          type="button"
          title="New folder"
          aria-label="New folder"
          @click="createFolder"
        >
          <svg
            width="14"
            height="14"
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            stroke-width="1.6"
            stroke-linecap="round"
            stroke-linejoin="round"
          >
            <path d="M22 19a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h5l2 3h9a2 2 0 0 1 2 2z" />
            <line
              x1="12"
              y1="11"
              x2="12"
              y2="17"
            /><line
              x1="9"
              y1="14"
              x2="15"
              y2="14"
            />
          </svg>
        </button>
        <button
          class="bm-action"
          type="button"
          title="Close bookmarks"
          aria-label="Close bookmarks"
          @click="$emit('close')"
        >
          <svg
            width="14"
            height="14"
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            stroke-width="1.6"
            stroke-linecap="round"
            stroke-linejoin="round"
          >
            <line
              x1="18"
              y1="6"
              x2="6"
              y2="18"
            /><line
              x1="6"
              y1="6"
              x2="18"
              y2="18"
            />
          </svg>
        </button>
      </div>
    </header>

    <div class="bm-search">
      <svg
        width="12"
        height="12"
        viewBox="0 0 24 24"
        fill="none"
        stroke="currentColor"
        stroke-width="2"
        stroke-linecap="round"
      >
        <circle
          cx="11"
          cy="11"
          r="7"
        /><line
          x1="21"
          y1="21"
          x2="16.65"
          y2="16.65"
        />
      </svg>
      <input
        ref="searchRef"
        v-model="query"
        type="text"
        placeholder="Search bookmarks"
        spellcheck="false"
        @keydown.down.prevent="focusList(0)"
        @keydown.esc="query = ''"
      >
    </div>

    <div class="bm-scroll">
      <section
        class="bm-pinned-box"
        aria-label="Pinned to Start Page"
      >
        <div class="bm-section-head">
          <span class="bm-section-label">
            <svg
              width="12"
              height="12"
              viewBox="0 0 24 24"
              fill="none"
              stroke="currentColor"
              stroke-width="1.8"
              stroke-linecap="round"
              stroke-linejoin="round"
              aria-hidden="true"
            >
              <path d="M12 17v5" />
              <path d="M9 10.76a2 2 0 0 1-1.11 1.79l-1.78.9A2 2 0 0 0 5 15.24V16a1 1 0 0 0 1 1h12a1 1 0 0 0 1-1v-.76a2 2 0 0 0-1.11-1.79l-1.78-.9A2 2 0 0 1 15 10.76V7a1 1 0 0 1 1-1 2 2 0 0 0 0-4H8a2 2 0 0 0 0 4 1 1 0 0 1 1 1z" />
            </svg>
            Pinned to Start Page
          </span>
          <span class="bm-pinned-count">{{ pinnedBookmarks.length }}</span>
        </div>

        <div
          v-if="pinnedBookmarks.length === 0"
          class="bm-pinned-empty"
        >
          No pinned bookmarks yet. Pin any bookmark or add a prompt pill to customize the start page — the 4 default prompts show while empty.
        </div>

        <div
          v-else
          class="bm-pinned-list"
          role="list"
          aria-label="Pinned start-page bookmarks"
        >
          <div
            v-for="(bm, pinIndex) in pinnedBookmarks"
            :key="bm.id"
            class="bm-pin-row"
            role="listitem"
            draggable="true"
            :data-pin-id="bm.id"
            :data-dragging="pinnedDragId === bm.id ? 'true' : 'false'"
            :data-drag-over="pinnedDragOverId === bm.id ? 'true' : 'false'"
            :title="pinnedController.tooltipFor(bm)"
            @click="onPinnedRowClick($event, bm)"
            @dblclick="onPinnedRowDblClick(bm)"
            @auxclick="onPinnedRowAuxClick($event, bm)"
            @contextmenu.prevent.stop="openPinnedContextMenu($event, bm)"
            @dragstart.stop="onPinnedDragStart($event, bm.id)"
            @dragover.stop="onPinnedDragOver($event, bm.id)"
            @dragleave.stop="onPinnedDragLeave($event, bm.id)"
            @drop.stop="onPinnedDrop($event, bm.id)"
            @dragend.stop="onPinnedDragEnd"
          >
            <span
              class="bm-drag-grip"
              aria-hidden="true"
            >
              <svg
                width="11"
                height="11"
                viewBox="0 0 24 24"
                fill="currentColor"
              >
                <circle
                  cx="9"
                  cy="6"
                  r="1.7"
                /><circle
                  cx="15"
                  cy="6"
                  r="1.7"
                /><circle
                  cx="9"
                  cy="12"
                  r="1.7"
                /><circle
                  cx="15"
                  cy="12"
                  r="1.7"
                /><circle
                  cx="9"
                  cy="18"
                  r="1.7"
                /><circle
                  cx="15"
                  cy="18"
                  r="1.7"
                />
              </svg>
            </span>

            <span
              v-if="pinnedKind(bm) === 'file'"
              class="bm-kind-icon bm-kind-file"
              data-kind="file"
            >
              <svg
                width="14"
                height="14"
                viewBox="0 0 24 24"
                fill="none"
                stroke="currentColor"
                stroke-width="1.6"
                stroke-linecap="round"
                stroke-linejoin="round"
              >
                <rect
                  x="3"
                  y="3"
                  width="7"
                  height="9"
                  rx="1.5"
                /><rect
                  x="14"
                  y="3"
                  width="7"
                  height="5"
                  rx="1.5"
                /><rect
                  x="14"
                  y="12"
                  width="7"
                  height="9"
                  rx="1.5"
                /><rect
                  x="3"
                  y="16"
                  width="7"
                  height="5"
                  rx="1.5"
                />
              </svg>
            </span>
            <span
              v-else-if="pinnedKind(bm) === 'prompt'"
              class="bm-kind-icon bm-kind-prompt"
              data-kind="prompt"
            >
              <svg
                width="14"
                height="14"
                viewBox="0 0 24 24"
                fill="none"
                stroke="currentColor"
                stroke-width="1.6"
                stroke-linecap="round"
                stroke-linejoin="round"
              >
                <path d="M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z" />
              </svg>
            </span>
            <span
              v-else-if="pinnedKind(bm) === 'artifact'"
              class="bm-kind-icon bm-kind-artifact"
              data-kind="artifact"
            >
              <svg
                width="14"
                height="14"
                viewBox="0 0 24 24"
                fill="none"
                stroke="currentColor"
                stroke-width="1.6"
                stroke-linecap="round"
                stroke-linejoin="round"
              >
                <path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z" />
                <polyline points="14 2 14 8 20 8" />
                <line
                  x1="8"
                  y1="13"
                  x2="16"
                  y2="13"
                />
                <line
                  x1="8"
                  y1="17"
                  x2="13"
                  y2="17"
                />
              </svg>
            </span>
            <img
              v-else-if="bm.favicon"
              class="bm-icon bm-favicon"
              :src="bm.favicon"
              alt=""
              draggable="false"
            >
            <span
              v-else
              class="bm-kind-icon bm-kind-url"
              data-kind="url"
            >
              <svg
                width="14"
                height="14"
                viewBox="0 0 24 24"
                fill="none"
                stroke="currentColor"
                stroke-width="1.6"
                stroke-linecap="round"
                stroke-linejoin="round"
              >
                <circle
                  cx="12"
                  cy="12"
                  r="9"
                />
                <path d="M3.6 9h16.8M3.6 15h16.8" />
                <path d="M11.5 3a15 15 0 0 0 0 18M12.5 3a15 15 0 0 1 0 18" />
              </svg>
            </span>

            <span class="bm-pin-title">{{ bm.title }}</span>

            <span
              class="bm-pin-actions"
              @click.stop
              @dblclick.stop
            >
              <button
                class="bm-pin-action-btn"
                type="button"
                :disabled="pinIndex === 0"
                title="Move up"
                aria-label="Move up"
                @click="movePinnedBookmark(bm.id, -1)"
              >
                <svg
                  width="12"
                  height="12"
                  viewBox="0 0 24 24"
                  fill="none"
                  stroke="currentColor"
                  stroke-width="1.8"
                  stroke-linecap="round"
                  stroke-linejoin="round"
                ><polyline points="18 15 12 9 6 15" /></svg>
              </button>
              <button
                class="bm-pin-action-btn"
                type="button"
                :disabled="pinIndex === pinnedBookmarks.length - 1"
                title="Move down"
                aria-label="Move down"
                @click="movePinnedBookmark(bm.id, 1)"
              >
                <svg
                  width="12"
                  height="12"
                  viewBox="0 0 24 24"
                  fill="none"
                  stroke="currentColor"
                  stroke-width="1.8"
                  stroke-linecap="round"
                  stroke-linejoin="round"
                ><polyline points="6 9 12 15 18 9" /></svg>
              </button>
              <button
                class="bm-pin-action-btn"
                type="button"
                title="Unpin from Start Page"
                aria-label="Unpin from Start Page"
                @click="toggleBookmarkPin(bm.id)"
              >
                <svg
                  width="12"
                  height="12"
                  viewBox="0 0 24 24"
                  fill="none"
                  stroke="currentColor"
                  stroke-width="1.8"
                  stroke-linecap="round"
                ><line
                  x1="18"
                  y1="6"
                  x2="6"
                  y2="18"
                /><line
                  x1="6"
                  y1="6"
                  x2="18"
                  y2="18"
                /></svg>
              </button>
            </span>
          </div>
        </div>

        <button
          class="bm-add-prompt-trigger"
          type="button"
          :aria-expanded="promptFormOpen"
          @click="togglePromptForm"
        >
          <svg
            width="13"
            height="13"
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            stroke-width="1.7"
            stroke-linecap="round"
            aria-hidden="true"
          >
            <line
              x1="12"
              y1="5"
              x2="12"
              y2="19"
            />
            <line
              x1="5"
              y1="12"
              x2="19"
              y2="12"
            />
          </svg>
          Add prompt pill
        </button>

        <form
          v-if="promptFormOpen"
          class="bm-prompt-form"
          novalidate
          @submit.prevent="submitPromptPill"
          @keydown.esc.stop.prevent="closePromptForm"
        >
          <div class="bm-prompt-field">
            <label for="bm-prompt-label-input">Pill label</label>
            <input
              id="bm-prompt-label-input"
              ref="promptLabelRef"
              v-model="promptLabel"
              class="bm-input"
              type="text"
              placeholder="e.g. Daily Standup Brief"
              maxlength="220"
              spellcheck="false"
            >
          </div>
          <div class="bm-prompt-field">
            <label for="bm-prompt-text-input">Prompt text</label>
            <input
              id="bm-prompt-text-input"
              ref="promptTextRef"
              v-model="promptText"
              class="bm-input"
              type="text"
              placeholder="What Sulla should run in chat…"
              spellcheck="true"
            >
          </div>
          <div
            class="bm-uri-preview"
            :title="promptUriPreview"
          >
            {{ promptUriPreview }}
          </div>
          <p
            v-if="promptFormError"
            class="bm-prompt-error"
            role="alert"
          >
            {{ promptFormError }}
          </p>
          <div class="bm-edit-actions">
            <button
              class="bm-btn"
              type="button"
              @click="closePromptForm"
            >
              Cancel
            </button>
            <button
              class="bm-btn bm-btn-primary"
              type="submit"
              :disabled="promptSubmitting"
            >
              Pin prompt
            </button>
          </div>
        </form>
      </section>

      <div class="bm-tree-section">
        <div class="bm-section-head bm-tree-head">
          <span class="bm-section-label">All Bookmarks</span>
        </div>

        <div
          ref="listRef"
          class="bm-list"
          tabindex="0"
          role="tree"
          :class="{ 'drop-root': dropHint?.zone === 'root' }"
          @keydown="onListKeydown"
          @dragover.prevent="onRootDragOver"
          @dragleave="onRootDragLeave"
          @drop.prevent="onDrop"
          @contextmenu.prevent="openContextMenu($event, null)"
          @keydown.esc="contextMenu = null"
        >
      <div
        v-if="!loaded && !error"
        class="bm-empty"
      >
        Loading…
      </div>
      <div
        v-else-if="!loaded && error"
        class="bm-empty"
      >
        Waiting for the database…
      </div>
      <div
        v-else-if="rows.length === 0 && query"
        class="bm-empty"
      >
        No bookmarks match “{{ query }}”.
      </div>
      <div
        v-else-if="rows.length === 0"
        class="bm-empty"
      >
        <p>No bookmarks yet.</p>
        <button
          v-if="canBookmarkActive"
          class="bm-link"
          type="button"
          @click="bookmarkActivePage"
        >
          Bookmark the current page
        </button>
      </div>

      <template
        v-for="(row, index) in rows"
        :key="row.record.id"
      >
        <!-- Inline editor -->
        <form
          v-if="editingId === row.record.id"
          class="bm-edit"
          :style="{ paddingLeft: `${12 + row.depth * 14}px` }"
          @submit.prevent="commitEdit"
          @keydown.esc.stop.prevent="cancelEdit"
        >
          <input
            ref="editTitleRef"
            v-model="editTitle"
            class="bm-input"
            type="text"
            placeholder="Name"
            spellcheck="false"
          >
          <input
            v-if="row.record.kind === 'bookmark'"
            v-model="editUrl"
            class="bm-input bm-input-url"
            type="text"
            placeholder="https://"
            spellcheck="false"
          >
          <p
            v-if="editError"
            class="bm-edit-error"
            role="alert"
          >
            {{ editError }}
          </p>
          <div class="bm-edit-actions">
            <button
              class="bm-btn"
              type="button"
              @click="cancelEdit"
            >
              Cancel
            </button>
            <button
              class="bm-btn bm-btn-primary"
              type="submit"
            >
              Save
            </button>
          </div>
        </form>

        <!-- Inline delete confirm (folders with contents) -->
        <div
          v-else-if="confirmDeleteId === row.record.id"
          class="bm-confirm"
          :style="{ paddingLeft: `${12 + row.depth * 14}px` }"
        >
          <span>Delete “{{ row.record.title }}” and {{ countDescendants(row) }} inside?</span>
          <div class="bm-edit-actions">
            <button
              class="bm-btn"
              type="button"
              @click="confirmDeleteId = null"
            >
              Cancel
            </button>
            <button
              class="bm-btn bm-btn-danger"
              type="button"
              @click="removeRow(row, true)"
            >
              Delete
            </button>
          </div>
        </div>

        <div
          v-else
          class="bm-row"
          role="treeitem"
          :aria-expanded="row.record.kind === 'folder' ? isExpanded(row.record.id) : undefined"
          :aria-selected="selectedId === row.record.id"
          :title="pinnedController.tooltipFor(row.record)"
          :class="{
            selected: selectedId === row.record.id,
            open: isOpenInActiveTab(row.record),
            previewing: isPreviewing(row.record),
            dragging: dragId === row.record.id,
            'drop-before': dropHint?.id === row.record.id && dropHint.zone === 'before',
            'drop-after': dropHint?.id === row.record.id && dropHint.zone === 'after',
            'drop-inside': dropHint?.id === row.record.id && dropHint.zone === 'inside',
            live: row.readonly,
          }"
          :style="{ paddingLeft: `${10 + row.depth * 14}px` }"
          :draggable="!row.readonly"
          @click="onRowClick($event, row, index)"
          @dblclick="onRowDblClick(row)"
          @auxclick="onRowAuxClick($event, row)"
          @dragstart="onDragStart($event, row)"
          @dragend="onDragEnd"
          @dragover.prevent.stop="onRowDragOver($event, row)"
          @drop.prevent.stop="onDrop"
          @contextmenu.prevent.stop="openContextMenu($event, row)"
        >
          <span
            v-if="row.record.kind === 'folder'"
            class="bm-chevron"
            :class="{ expanded: isExpanded(row.record.id) || !!query }"
          >
            <svg
              width="10"
              height="10"
              viewBox="0 0 24 24"
              fill="none"
              stroke="currentColor"
              stroke-width="2.5"
              stroke-linecap="round"
              stroke-linejoin="round"
            ><polyline points="9 6 15 12 9 18" /></svg>
          </span>
          <span
            v-else
            class="bm-chevron-spacer"
          />

          <span
            v-if="row.record.id === DOCKER_FOLDER_ID"
            class="bm-icon bm-icon-folder"
          >
            <svg
              width="14"
              height="14"
              viewBox="0 0 24 24"
              fill="none"
              stroke="currentColor"
              stroke-width="1.6"
              stroke-linecap="round"
              stroke-linejoin="round"
            >
              <path d="M21 16V8a2 2 0 0 0-1-1.73l-7-4a2 2 0 0 0-2 0l-7 4A2 2 0 0 0 3 8v8a2 2 0 0 0 1 1.73l7 4a2 2 0 0 0 2 0l7-4A2 2 0 0 0 21 16z" />
              <polyline points="3.27 6.96 12 12.01 20.73 6.96" /><line
                x1="12"
                y1="22.08"
                x2="12"
                y2="12"
              />
            </svg>
          </span>
          <span
            v-else-if="row.record.kind === 'folder'"
            class="bm-icon bm-icon-folder"
          >
            <svg
              width="14"
              height="14"
              viewBox="0 0 24 24"
              fill="none"
              stroke="currentColor"
              stroke-width="1.6"
              stroke-linecap="round"
              stroke-linejoin="round"
            >
              <path d="M22 19a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h5l2 3h9a2 2 0 0 1 2 2z" />
            </svg>
          </span>
          <span
            v-else-if="isSullaFileBookmark(row.record)"
            class="bm-icon bm-icon-file"
          >
            <svg
              width="14"
              height="14"
              viewBox="0 0 24 24"
              fill="none"
              stroke="currentColor"
              stroke-width="1.6"
              stroke-linecap="round"
              stroke-linejoin="round"
            >
              <rect
                x="3"
                y="3"
                width="7"
                height="9"
                rx="1.5"
              /><rect
                x="14"
                y="3"
                width="7"
                height="5"
                rx="1.5"
              /><rect
                x="14"
                y="12"
                width="7"
                height="9"
                rx="1.5"
              /><rect
                x="3"
                y="16"
                width="7"
                height="5"
                rx="1.5"
              />
            </svg>
          </span>
          <span
            v-else-if="isPromptBookmark(row.record)"
            class="bm-icon bm-icon-prompt"
          >
            <svg
              width="14"
              height="14"
              viewBox="0 0 24 24"
              fill="none"
              stroke="currentColor"
              stroke-width="1.6"
              stroke-linecap="round"
              stroke-linejoin="round"
            >
              <path d="M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z" />
            </svg>
          </span>
          <span
            v-else-if="isArtifactBookmark(row.record)"
            class="bm-icon bm-icon-artifact"
          >
            <svg
              width="14"
              height="14"
              viewBox="0 0 24 24"
              fill="none"
              stroke="currentColor"
              stroke-width="1.6"
              stroke-linecap="round"
              stroke-linejoin="round"
            >
              <path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z" />
              <polyline points="14 2 14 8 20 8" />
              <line x1="8" y1="13" x2="16" y2="13" />
              <line x1="8" y1="17" x2="16" y2="17" />
            </svg>
          </span>
          <img
            v-else-if="row.record.favicon"
            class="bm-icon bm-favicon"
            :src="row.record.favicon"
            alt=""
            draggable="false"
          >
          <span
            v-else
            class="bm-icon bm-monogram"
            :style="monogramStyle(row.record)"
          >{{ monogram(row.record) }}</span>

          <span class="bm-label">{{ row.record.title }}</span>
          <span
            v-if="query && row.path"
            class="bm-path"
          >{{ row.path }}</span>

          <span
            v-if="row.record.id === DOCKER_FOLDER_ID"
            class="bm-row-actions"
            @click.stop
            @dblclick.stop
          >
            <button
              class="bm-row-btn bm-row-btn-secondary"
              type="button"
              title="Refresh containers"
              aria-label="Refresh containers"
              @click="refreshDocker"
            >
              <svg
                width="12"
                height="12"
                viewBox="0 0 24 24"
                fill="none"
                stroke="currentColor"
                stroke-width="1.8"
                stroke-linecap="round"
                stroke-linejoin="round"
              ><path d="M21 12a9 9 0 1 1-3.2-6.8" /><polyline points="21 3.5 21 9 15.5 9" /></svg>
            </button>
          </span>
          <span
            v-else-if="!row.readonly"
            class="bm-row-actions"
            @click.stop
            @dblclick.stop
          >
            <button
              v-if="pinnedController.canPin(row.record, row.readonly)"
              class="bm-row-btn bm-pin-btn"
              :class="{ pinned: row.record.pinned }"
              type="button"
              :data-pinned="row.record.pinned ? 'true' : 'false'"
              :aria-pressed="row.record.pinned"
              :title="row.record.pinned ? 'Unpin from Start Page' : 'Pin to Start Page'"
              :aria-label="row.record.pinned ? 'Unpin from Start Page' : 'Pin to Start Page'"
              @click="toggleBookmarkPin(row.record.id)"
            >
              <svg
                v-if="row.record.pinned"
                width="12"
                height="12"
                viewBox="0 0 24 24"
                fill="currentColor"
                stroke="currentColor"
                stroke-width="1.4"
                stroke-linecap="round"
                stroke-linejoin="round"
              >
                <path
                  d="M12 17v5"
                  fill="none"
                />
                <path d="M9 10.76a2 2 0 0 1-1.11 1.79l-1.78.9A2 2 0 0 0 5 15.24V16a1 1 0 0 0 1 1h12a1 1 0 0 0 1-1v-.76a2 2 0 0 0-1.11-1.79l-1.78-.9A2 2 0 0 1 15 10.76V7a1 1 0 0 1 1-1 2 2 0 0 0 0-4H8a2 2 0 0 0 0 4 1 1 0 0 1 1 1z" />
              </svg>
              <svg
                v-else
                width="12"
                height="12"
                viewBox="0 0 24 24"
                fill="none"
                stroke="currentColor"
                stroke-width="1.6"
                stroke-linecap="round"
                stroke-linejoin="round"
              >
                <path d="M12 17v5" />
                <path d="M9 10.76a2 2 0 0 1-1.11 1.79l-1.78.9A2 2 0 0 0 5 15.24V16a1 1 0 0 0 1 1h12a1 1 0 0 0 1-1v-.76a2 2 0 0 0-1.11-1.79l-1.78-.9A2 2 0 0 1 15 10.76V7a1 1 0 0 1 1-1 2 2 0 0 0 0-4H8a2 2 0 0 0 0 4 1 1 0 0 1 1 1z" />
              </svg>
            </button>
            <button
              class="bm-row-btn bm-row-btn-secondary"
              type="button"
              title="Edit"
              aria-label="Edit"
              @click="startEdit(row.record)"
            >
              <svg
                width="12"
                height="12"
                viewBox="0 0 24 24"
                fill="none"
                stroke="currentColor"
                stroke-width="1.8"
                stroke-linecap="round"
                stroke-linejoin="round"
              ><path d="M12 20h9" /><path d="M16.5 3.5a2.12 2.12 0 0 1 3 3L7 19l-4 1 1-4z" /></svg>
            </button>
            <button
              class="bm-row-btn bm-row-btn-secondary"
              type="button"
              title="Delete"
              aria-label="Delete"
              @click="removeRow(row)"
            >
              <svg
                width="12"
                height="12"
                viewBox="0 0 24 24"
                fill="none"
                stroke="currentColor"
                stroke-width="1.8"
                stroke-linecap="round"
                stroke-linejoin="round"
              ><polyline points="3 6 5 6 21 6" /><path d="M19 6l-1 14a2 2 0 0 1-2 2H8a2 2 0 0 1-2-2L5 6" /><path d="M10 11v6M14 11v6" /><path d="M9 6V4a1 1 0 0 1 1-1h4a1 1 0 0 1 1 1v2" /></svg>
            </button>
          </span>
        </div>
      </template>
        </div>
      </div>
    </div>

    <div
      v-if="contextMenu"
      class="bm-context-menu"
      role="menu"
      :style="{ left: `${contextMenu.x}px`, top: `${contextMenu.y}px` }"
      @keydown.esc="contextMenu = null"
      @contextmenu.prevent
    >
      <button
        v-if="!contextMenu.row || contextMenu.row.record.kind === 'folder'"
        type="button"
        role="menuitem"
        @click="contextNewFolder"
      >
        New folder{{ contextMenu.row ? ' inside' : '' }}
      </button>
      <button
        v-if="contextMenu.row && contextMenu.row.record.kind === 'folder'"
        type="button"
        role="menuitem"
        disabled
        class="bm-menu-disabled"
      >
        Folders can't be pinned
      </button>
      <template v-if="contextMenu.row && !contextMenu.row.readonly">
        <button
          v-if="contextMenu.row.record.kind === 'bookmark'"
          type="button"
          role="menuitem"
          @click="contextOpen"
        >
          {{ isPromptBookmark(contextMenu.row.record) ? 'Send prompt in chat' : 'Open' }}
        </button>
        <button
          v-if="pinnedController.canPin(contextMenu.row.record, contextMenu.row.readonly)"
          type="button"
          role="menuitem"
          @click="contextTogglePin"
        >
          {{ contextMenu.row.record.pinned ? 'Unpin from Start Page' : 'Pin to Start Page' }}
        </button>
        <button
          type="button"
          role="menuitem"
          @click="contextRename"
        >
          Rename
        </button>
        <button
          type="button"
          role="menuitem"
          class="danger"
          @click="contextDelete"
        >
          Delete
        </button>
      </template>
    </div>

    <div
      v-if="undo"
      class="bm-toast"
    >
      <span class="bm-toast-text">Deleted “{{ undo.record.title }}”</span>
      <button
        class="bm-link"
        type="button"
        @click="undoDelete"
      >
        Undo
      </button>
    </div>
    <div
      v-else-if="actionError"
      class="bm-toast bm-toast-error"
    >
      <span class="bm-toast-text">{{ actionError }}</span>
    </div>
    <footer
      v-else
      class="bm-hint"
    >
      Click to preview · Double-click to keep
    </footer>
  </aside>
</template>

<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue';
import { useRouter } from 'vue-router';

import { useBookmarks, bookmarkUrlKey, type BookmarkNode, type BookmarkRecord } from '@pkg/composables/useBookmarks';
import { openDocumentTab, openWorkspaceTab, useBrowserTabs } from '@pkg/composables/useBrowserTabs';
import { restoreChatFromHistory } from '@pkg/pages/chat/services/historyRestore';
import { supportsDocumentEditor } from '@pkg/pages/files/editor/editorTypes';
import { PinnedBookmarksController, type BookmarkVisualKind } from '@pkg/pages/bookmarks/PinnedBookmarksController';
import { SullaFileBookmarkOpener } from '@pkg/pages/bookmarks/SullaFileBookmarkOpener';
import { SullaPromptBookmarkOpener } from '@pkg/pages/bookmarks/SullaPromptBookmarkOpener';
import { SullaFileBookmarkLink } from '@pkg/shared/sullaFileBookmark';
import type { ChatArtifactRecord } from '@pkg/shared/chatArtifacts';
import { ipcRenderer } from '@pkg/utils/ipcRenderer';

interface ActiveTabInfo {
  id:    string;
  url:   string;
  title: string;
  mode:  string;
}

interface Row {
  record:    BookmarkRecord;
  depth:     number;
  node:      BookmarkNode;
  /** Folder path shown next to search results. */
  path?:     string;
  /** Live Docker rows — can't be edited, deleted, dragged, or dropped onto. */
  readonly?: boolean;
}

const props = defineProps<{
  activeTab?: ActiveTabInfo;
  /** Bookmark to reveal + select when the pane opens (e.g. from the toolbar star). */
  revealId?:  string | null;
}>();

defineEmits<(e: 'close') => void>();

const router = useRouter();
const { tree, records, pinnedBookmarks, loaded, error, findByUrl, addBookmark, addFolder, update, togglePin, reorderPinned, remove, move } = useBookmarks();
const { tabs, previewTabId, openInPreviewTab, promoteTab, createTab, updateTab } = useBrowserTabs();
const pinnedController = new PinnedBookmarksController();

const query = ref('');
const selectedId = ref<string | null>(null);
const listRef = ref<HTMLElement | null>(null);
const searchRef = ref<HTMLInputElement | null>(null);
const actionError = ref<string | null>(null);
let actionErrorTimer: ReturnType<typeof setTimeout> | null = null;
const contextMenu = ref<{ x: number; y: number; row: Row | null } | null>(null);

function showActionError(message: string): void {
  actionError.value = message;
  if (actionErrorTimer) clearTimeout(actionErrorTimer);
  actionErrorTimer = setTimeout(() => {
    actionError.value = null;
    actionErrorTimer = null;
  }, 5_000);
}

function openContextMenu(event: MouseEvent, row: Row | null): void {
  const width = 188, height = row ? 184 : 44;
  contextMenu.value = { x: Math.max(6, Math.min(event.clientX, window.innerWidth - width - 6)), y: Math.max(6, Math.min(event.clientY, window.innerHeight - height - 6)), row };
  void nextTick(() => document.querySelector<HTMLElement>('.bm-context-menu button:not(:disabled)')?.focus());
}
function openPinnedContextMenu(event: MouseEvent, record: BookmarkRecord): void {
  const existingRow = rows.value.find(r => r.record.id === record.id);
  const row: Row = existingRow ?? { record, depth: 0, node: { record, children: [] } };
  openContextMenu(event, row);
}
function contextNewFolder(): void {
  const row = contextMenu.value?.row; contextMenu.value = null;
  const parentId = row?.record.kind === 'folder' ? row.record.id : null;
  void createFolder(parentId);
}
function contextRename(): void {
  const row = contextMenu.value?.row; contextMenu.value = null;
  if (!row) return;
  if (!rows.value.some(r => r.record.id === row.record.id)) reveal(row.record.id);
  startEdit(row.record);
}
function contextDelete(): void { const row = contextMenu.value?.row; contextMenu.value = null; if (row) void removeRow(row); }
function contextOpen(): void { const row = contextMenu.value?.row; contextMenu.value = null; if (row) keepOpen(row.record); }
function contextTogglePin(): void {
  const row = contextMenu.value?.row; contextMenu.value = null;
  if (row && pinnedController.canPin(row.record, row.readonly)) void toggleBookmarkPin(row.record.id);
}

// ── Pinned to Start Page section ──
const pinnedDragId = ref<string | null>(null);
const pinnedDragOverId = ref<string | null>(null);
const promptFormOpen = ref(false);
const promptLabel = ref('');
const promptText = ref('');
const promptFormError = ref<string | null>(null);
const promptSubmitting = ref(false);
const promptLabelRef = ref<HTMLInputElement | null>(null);
const promptTextRef = ref<HTMLInputElement | null>(null);

const promptUriPreview = computed(() => pinnedController.buildPromptPreview(promptText.value));

function pinnedKind(record: BookmarkRecord): BookmarkVisualKind {
  return pinnedController.classifyKind(record);
}

async function toggleBookmarkPin(id: string): Promise<void> {
  await run(() => togglePin(id));
}

async function movePinnedBookmark(id: string, direction: -1 | 1): Promise<void> {
  const currentIds = pinnedBookmarks.value.map(bm => bm.id);
  const nextIds = pinnedController.buildMoveOrder(currentIds, id, direction);
  if (nextIds) await run(() => reorderPinned(nextIds));
}

function onPinnedDragStart(event: DragEvent, id: string): void {
  if ((event.target as HTMLElement | null)?.closest('.bm-pin-actions')) {
    event.preventDefault();

    return;
  }
  dragId.value = null;
  dropHint.value = null;
  pinnedDragId.value = id;
  pinnedDragOverId.value = null;
  if (event.dataTransfer) {
    event.dataTransfer.effectAllowed = 'move';
    event.dataTransfer.setData('application/x-sulla-pinned-bookmark', id);
    event.dataTransfer.setData('text/plain', id);
  }
}

function onPinnedDragOver(event: DragEvent, targetId: string): void {
  if (!pinnedDragId.value || pinnedDragId.value === targetId) return;
  event.preventDefault();
  if (event.dataTransfer) event.dataTransfer.dropEffect = 'move';
  pinnedDragOverId.value = targetId;
}

function onPinnedDragLeave(event: DragEvent, targetId: string): void {
  const current = event.currentTarget as HTMLElement | null;
  const related = event.relatedTarget as Node | null;
  if (current && related && current.contains(related)) return;
  if (pinnedDragOverId.value === targetId) pinnedDragOverId.value = null;
}

async function onPinnedDrop(event: DragEvent, targetId: string): Promise<void> {
  const sourceId = pinnedDragId.value;
  pinnedDragId.value = null;
  pinnedDragOverId.value = null;
  if (!sourceId) return;
  event.preventDefault();

  const currentIds = pinnedBookmarks.value.map(bm => bm.id);
  const nextIds = pinnedController.buildDropOrder(currentIds, sourceId, targetId);
  if (nextIds) await run(() => reorderPinned(nextIds));
}

function onPinnedDragEnd(): void {
  pinnedDragId.value = null;
  pinnedDragOverId.value = null;
}

function onPinnedRowClick(event: MouseEvent, record: BookmarkRecord): void {
  if (event.metaKey || event.ctrlKey) {
    openInBackground(record);

    return;
  }
  if (event.detail > 1) return;
  preview(record);
}

function onPinnedRowDblClick(record: BookmarkRecord): void {
  if (isPromptBookmark(record)) return;
  keepOpen(record);
}

function onPinnedRowAuxClick(event: MouseEvent, record: BookmarkRecord): void {
  if (event.button === 1) openInBackground(record);
}

function togglePromptForm(): void {
  promptFormOpen.value = !promptFormOpen.value;
  promptFormError.value = null;
  if (promptFormOpen.value) {
    void nextTick(() => promptLabelRef.value?.focus());
  }
}

function closePromptForm(): void {
  promptFormOpen.value = false;
  promptLabel.value = '';
  promptText.value = '';
  promptFormError.value = null;
}

async function submitPromptPill(): Promise<void> {
  if (promptSubmitting.value) return;
  const prepared = pinnedController.preparePromptPill(promptLabel.value, promptText.value);
  if (!prepared.ok) {
    promptFormError.value = prepared.error;
    void nextTick(() => promptTextRef.value?.focus());

    return;
  }

  promptSubmitting.value = true;
  promptFormError.value = null;
  try {
    await addBookmark({ url: prepared.url, title: prepared.title, pinned: true });
    closePromptForm();
  } catch (err) {
    promptFormError.value = pinnedController.formatIpcError(err);
  } finally {
    promptSubmitting.value = false;
  }
}

// ── Expanded folders (persisted) ──
const EXPANDED_KEY = 'sulla:bookmarks-expanded';
const expanded = ref<Set<string>>(new Set(loadExpanded()));

function loadExpanded(): string[] {
  try {
    const stored = localStorage.getItem(EXPANDED_KEY);
    // First run: show the live Docker section open.
    if (stored === null) return ['docker:root'];
    const parsed = JSON.parse(stored);

    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

watch(expanded, (set) => {
  try { localStorage.setItem(EXPANDED_KEY, JSON.stringify([...set])) } catch { /* best-effort */ }
}, { deep: true });

function isExpanded(id: string): boolean {
  return expanded.value.has(id);
}

function setExpanded(id: string, open: boolean): void {
  const next = new Set(expanded.value);
  if (open) next.add(id); else next.delete(id);
  expanded.value = next;
}

// ── Live Docker section ──
// Running containers with published ports, re-read from `docker ps` while the
// pane is open. Shown as a read-only folder above the saved bookmarks.
const DOCKER_FOLDER_ID = 'docker:root';
const DOCKER_POLL_MS = 15_000;

interface DockerLink { id: string; container: string; title: string; url: string }

const dockerLinks = ref<DockerLink[]>([]);
const dockerAvailable = ref(true);
let dockerTimer: ReturnType<typeof setInterval> | null = null;
let dockerInflight = false;

async function refreshDocker(): Promise<void> {
  if (dockerInflight) return;
  dockerInflight = true;
  try {
    const result = await ipcRenderer.invoke('bookmarks:docker-links');
    dockerAvailable.value = !!result?.available;
    dockerLinks.value = result?.links ?? [];
  } catch {
    dockerAvailable.value = false;
    dockerLinks.value = [];
  } finally {
    dockerInflight = false;
  }
}

refreshDocker();
dockerTimer = setInterval(refreshDocker, DOCKER_POLL_MS);

function liveRecord(id: string, kind: 'bookmark' | 'folder', title: string, url: string | null, parentId: string | null, position: number): BookmarkRecord {
  return { id, parent_id: parentId, kind, title, url, favicon: null, position, pinned: false, pinnedPosition: null, created_at: '', updated_at: '' };
}

const dockerNode = computed<BookmarkNode | null>(() => {
  if (!dockerAvailable.value && dockerLinks.value.length === 0) return null;
  const children = dockerLinks.value.map((link, i) => ({
    record:   liveRecord(link.id, 'bookmark', link.title, link.url, DOCKER_FOLDER_ID, i),
    children: [],
  }));

  return { record: liveRecord(DOCKER_FOLDER_ID, 'folder', `Docker (${ children.length })`, null, null, -1), children };
});

// ── Visible rows ──
const rows = computed<Row[]>(() => {
  const q = query.value.trim().toLowerCase();
  const out: Row[] = [];
  const docker = dockerNode.value;

  if (q) {
    for (const node of docker?.children ?? []) {
      const r = node.record;
      if (r.title.toLowerCase().includes(q) || (r.url || '').toLowerCase().includes(q)) {
        out.push({ record: r, depth: 0, node, path: 'Docker', readonly: true });
      }
    }
    const walk = (nodes: BookmarkNode[], path: string[]) => {
      for (const node of nodes) {
        const r = node.record;
        if (r.kind === 'folder') {
          walk(node.children, [...path, r.title]);
        } else if (r.title.toLowerCase().includes(q) || (r.url || '').toLowerCase().includes(q)) {
          out.push({ record: r, depth: 0, node, path: path.join(' / ') });
        }
      }
    };
    walk(tree.value, []);

    return out;
  }

  if (docker) {
    out.push({ record: docker.record, depth: 0, node: docker, readonly: true });
    if (isExpanded(DOCKER_FOLDER_ID)) {
      for (const node of docker.children) out.push({ record: node.record, depth: 1, node, readonly: true });
    }
  }

  const walk = (nodes: BookmarkNode[], depth: number) => {
    for (const node of nodes) {
      out.push({ record: node.record, depth, node });
      if (node.record.kind === 'folder' && isExpanded(node.record.id)) walk(node.children, depth + 1);
    }
  };
  walk(tree.value, 0);

  return out;
});

// ── Active / preview tab awareness ──
const previewTab = computed(() => (previewTabId.value ? tabs.find(t => t.id === previewTabId.value) : undefined));

const canBookmarkActive = computed(() => {
  const t = props.activeTab;

  return !!t && t.mode === 'browser' && /^(https?|file):/i.test(t.url || '');
});
const activeIsBookmarked = computed(() => !!(props.activeTab && findByUrl(props.activeTab.url)));

function isOpenInActiveTab(record: BookmarkRecord): boolean {
  return record.kind === 'bookmark' && !!props.activeTab && bookmarkUrlKey(record.url) === bookmarkUrlKey(props.activeTab.url);
}

function isPreviewing(record: BookmarkRecord): boolean {
  return record.kind === 'bookmark' && !!previewTab.value && bookmarkUrlKey(record.url) === bookmarkUrlKey(previewTab.value.url);
}

// ── Opening bookmarks ──
function isArtifactBookmark(record: BookmarkRecord): boolean {
  return record.kind === 'bookmark' && !!record.url?.startsWith('sulla-artifact:');
}

function isSullaFileBookmark(record: BookmarkRecord): boolean {
  return record.kind === 'bookmark' && SullaFileBookmarkLink.isSullaFileUrl(record.url);
}

const sullaPromptOpener = new SullaPromptBookmarkOpener({
  openChatPrompt: request => openWorkspaceTab(request),
});

function isPromptBookmark(record: BookmarkRecord): boolean {
  return sullaPromptOpener.isPromptBookmark(record);
}

async function openPromptBookmark(record: BookmarkRecord): Promise<void> {
  const result = await sullaPromptOpener.open(record);
  if (result.handled && !result.ok) {
    showActionError(pinnedController.formatIpcError(result.error));
  }
}

const sullaFileOpener = new SullaFileBookmarkOpener({
  canOpenInEditor: path => supportsDocumentEditor(path),
  openDocument:    request => { openDocumentTab({ ...request, reloadNonce: Date.now() }); },
  openWithFilesHandler: fileId => ipcRenderer.invoke('files-ui:open-file', { fileId }),
});

/** Files bookmarks open in the Files document tab (latest version), never in the web browser. */
async function openSullaFile(record: BookmarkRecord): Promise<void> {
  try {
    await sullaFileOpener.open(record);
  } catch {
    showActionError('Could not open this file.');
  }
}

function artifactIdFromUrl(url: string): string {
  try {
    const parsed = new URL(url);

    return decodeURIComponent(parsed.hostname || parsed.pathname.replace(/^\//, ''));
  } catch {
    return '';
  }
}

const HTML_ESCAPES: Record<string, string> = {
  '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
};

function escapeHtml(value: string): string {
  return value.replace(/[&<>"']/g, character => HTML_ESCAPES[character] || character);
}

function fallbackArtifactContent(artifact: ChatArtifactRecord): string {
  if (artifact.kind === 'html') return artifact.content;
  const language = artifact.kind === 'code' && artifact.language ? ` · ${ escapeHtml(artifact.language) }` : '';

  return `<main style="max-width:960px;margin:0 auto;padding:32px;color:var(--text-primary);font:14px/1.6 var(--font-mono)"><h1 style="font:600 22px/1.3 var(--font-body)">${ escapeHtml(artifact.name) }</h1><p style="color:var(--text-muted)">${ artifact.kind }${ language }</p><pre style="white-space:pre-wrap;overflow-wrap:anywhere">${ escapeHtml(artifact.content) }</pre></main>`;
}

async function openArtifact(record: BookmarkRecord): Promise<void> {
  const artifactId = artifactIdFromUrl(record.url || '');
  if (!artifactId) {
    actionError.value = 'This artifact bookmark is invalid.';

    return;
  }
  try {
    const result = await ipcRenderer.invoke('chat-artifacts:get-by-id', { artifactId });
    if (!result?.artifact) {
      actionError.value = 'This artifact was deleted.';

      return;
    }

    if (result.history) {
      const tab = restoreChatFromHistory(result.history);
      await router.push(`/Browser/${ tab.id }`);
      await nextTick();
      // Focus an open artifact; only reopen (a versioned write) when it was closed.
      await ipcRenderer.invoke(result.artifact.isOpen ? 'chat-artifacts:focus' : 'chat-artifacts:reopen', { threadId: result.threadId, idOrName: result.artifact.id });

      return;
    }

    const tab = createTab('about:blank', { mode: 'document', title: result.artifact.name });
    updateTab(tab.id, { content: fallbackArtifactContent(result.artifact) });
    await router.push(`/Browser/${ tab.id }`);
  } catch {
    actionError.value = 'Could not open this artifact.';
  }
}

function preview(record: BookmarkRecord): void {
  if (record.kind !== 'bookmark' || !record.url) return;
  if (isPromptBookmark(record)) {
    void openPromptBookmark(record);

    return;
  }
  if (isSullaFileBookmark(record)) {
    void openSullaFile(record);

    return;
  }
  if (isArtifactBookmark(record)) {
    void openArtifact(record);

    return;
  }
  const tab = openInPreviewTab(record.url, record.title);
  router.push(`/Browser/${ tab.id }`);
}

function keepOpen(record: BookmarkRecord): void {
  if (record.kind !== 'bookmark' || !record.url) return;
  if (isPromptBookmark(record)) {
    void openPromptBookmark(record);

    return;
  }
  if (isSullaFileBookmark(record)) {
    void openSullaFile(record);

    return;
  }
  if (isArtifactBookmark(record)) {
    void openArtifact(record);

    return;
  }
  const current = previewTab.value;
  // Already showing it in the preview tab — just promote that tab.
  const tab = current && bookmarkUrlKey(current.url) === bookmarkUrlKey(record.url)
    ? current
    : openInPreviewTab(record.url, record.title);
  promoteTab(tab.id);
  router.push(`/Browser/${ tab.id }`);
}

function openInBackground(record: BookmarkRecord): void {
  if (record.kind !== 'bookmark' || !record.url) return;
  if (isPromptBookmark(record)) {
    void openPromptBookmark(record);

    return;
  }
  if (isSullaFileBookmark(record)) {
    void openSullaFile(record);

    return;
  }
  if (isArtifactBookmark(record)) {
    void openArtifact(record);

    return;
  }
  createTab(record.url);
}

let previewTimer: ReturnType<typeof setTimeout> | null = null;

function previewSoon(record: BookmarkRecord): void {
  if (previewTimer) clearTimeout(previewTimer);
  previewTimer = setTimeout(() => {
    previewTimer = null;
    preview(record);
  }, 220);
}

function closeContextMenuOutside(event: PointerEvent): void {
  if (!(event.target as HTMLElement)?.closest('.bm-context-menu')) contextMenu.value = null;
}
onMounted(() => document.addEventListener('pointerdown', closeContextMenuOutside));
onBeforeUnmount(() => {
  document.removeEventListener('pointerdown', closeContextMenuOutside);
  if (dockerTimer) clearInterval(dockerTimer);
  if (previewTimer) clearTimeout(previewTimer);
  if (undoTimer) clearTimeout(undoTimer);
  if (actionErrorTimer) clearTimeout(actionErrorTimer);
});

function onRowClick(event: MouseEvent, row: Row, _index: number): void {
  selectedId.value = row.record.id;
  listRef.value?.focus({ preventScroll: true });

  if (row.record.kind === 'folder') {
    if (!query.value) setExpanded(row.record.id, !isExpanded(row.record.id));

    return;
  }
  if (event.metaKey || event.ctrlKey) {
    openInBackground(row.record);

    return;
  }
  // A dblclick arrives as click, click, dblclick — the second click must not
  // re-navigate the page that's already loading.
  if (event.detail > 1) return;
  preview(row.record);
}

function onRowDblClick(row: Row): void {
  if (isPromptBookmark(row.record)) return;
  keepOpen(row.record);
}

function onRowAuxClick(event: MouseEvent, row: Row): void {
  if (event.button === 1) openInBackground(row.record);
}

// ── Keyboard ──
function focusList(index: number): void {
  const row = rows.value[index];
  if (!row) return;
  selectedId.value = row.record.id;
  listRef.value?.focus();
  scrollSelectedIntoView();
}

function scrollSelectedIntoView(): void {
  nextTick(() => {
    listRef.value?.querySelector('.bm-row.selected')?.scrollIntoView({ block: 'nearest' });
  });
}

function onListKeydown(event: KeyboardEvent): void {
  if (editingId.value || (event.target as HTMLElement) !== listRef.value) return;
  const list = rows.value;
  const idx = list.findIndex(r => r.record.id === selectedId.value);
  const row = idx >= 0 ? list[idx] : undefined;

  const select = (next: Row | undefined) => {
    if (!next) return;
    selectedId.value = next.record.id;
    scrollSelectedIntoView();
    if (previewTimer) {
      clearTimeout(previewTimer);
      previewTimer = null;
    }
    if (next.record.kind === 'bookmark' && !isPromptBookmark(next.record)) previewSoon(next.record);
  };

  switch (event.key) {
  case 'ArrowDown':
    event.preventDefault();
    select(list[Math.min(idx + 1, list.length - 1)] ?? list[0]);
    break;
  case 'ArrowUp':
    event.preventDefault();
    if (idx <= 0) {
      searchRef.value?.focus();
    } else {
      select(list[idx - 1]);
    }
    break;
  case 'ArrowRight':
    if (row?.record.kind === 'folder' && !query.value) {
      event.preventDefault();
      setExpanded(row.record.id, true);
    }
    break;
  case 'ArrowLeft':
    if (!row || query.value) break;
    event.preventDefault();
    if (row.record.kind === 'folder' && isExpanded(row.record.id)) {
      setExpanded(row.record.id, false);
    } else if (row.record.parent_id) {
      selectedId.value = row.record.parent_id;
      scrollSelectedIntoView();
    }
    break;
  case 'Enter':
    if (!row) break;
    event.preventDefault();
    if (row.record.kind === 'folder') {
      if (!query.value) setExpanded(row.record.id, !isExpanded(row.record.id));
    } else if (event.metaKey || event.ctrlKey) {
      openInBackground(row.record);
    } else {
      if (previewTimer) clearTimeout(previewTimer);
      keepOpen(row.record);
    }
    break;
  case 'F2':
    if (row && !row.readonly) {
      event.preventDefault();
      startEdit(row.record);
    }
    break;
  case 'Delete':
  case 'Backspace':
    if (row && !row.readonly) {
      event.preventDefault();
      removeRow(row);
    }
    break;
  }
}

// ── Monogram fallback icon ──
function hostOf(record: BookmarkRecord): string {
  try {
    return new URL(record.url || '').hostname.replace(/^www\./, '');
  } catch {
    return '';
  }
}

function monogram(record: BookmarkRecord): string {
  const source = hostOf(record) || record.title || '?';

  return source.charAt(0).toUpperCase();
}

function monogramStyle(record: BookmarkRecord): Record<string, string> {
  const key = hostOf(record) || record.title;
  let hash = 0;
  for (let i = 0; i < key.length; i++) hash = (hash * 31 + key.charCodeAt(i)) | 0;
  const hue = Math.abs(hash) % 360;

  return {
    color:      `hsl(${ hue }, 45%, 78%)`,
    background: `hsla(${ hue }, 40%, 45%, 0.22)`,
  };
}

// ── Create ──
function selectedFolderId(): string | null {
  const sel = records.value.find(r => r.id === selectedId.value);
  if (!sel || query.value) return null;
  if (sel.kind === 'folder') return sel.id;

  return sel.parent_id;
}

async function run<T>(fn: () => Promise<T>): Promise<T | undefined> {
  actionError.value = null;
  try {
    return await fn();
  } catch (err) {
    showActionError(pinnedController.formatIpcError(err));

    return undefined;
  }
}

async function bookmarkActivePage(): Promise<void> {
  const tab = props.activeTab;
  if (!tab || !canBookmarkActive.value) return;
  const existing = findByUrl(tab.url);
  if (existing) {
    reveal(existing.id);

    return;
  }
  const parentId = selectedFolderId();
  const created = await run(() => addBookmark({ url: tab.url, title: tab.title, parentId, tabId: tab.id }));
  if (created) {
    if (parentId) setExpanded(parentId, true);
    reveal(created.id);
  }
}

async function createFolder(parentOverride?: string | null): Promise<void> {
  const parentId = parentOverride === undefined ? selectedFolderId() : parentOverride;
  const created = await run(() => addFolder('New folder', parentId));
  if (created) {
    if (parentId) setExpanded(parentId, true);
    query.value = '';
    selectedId.value = created.id;
    startEdit(created);
  }
}

/** Expand ancestors, select, and scroll to a bookmark. */
function reveal(id: string): void {
  query.value = '';
  let cursor = records.value.find(r => r.id === id);
  const next = new Set(expanded.value);
  while (cursor?.parent_id) {
    next.add(cursor.parent_id);
    cursor = records.value.find(r => r.id === cursor!.parent_id);
  }
  expanded.value = next;
  selectedId.value = id;
  scrollSelectedIntoView();
}

watch(() => props.revealId, (id) => {
  if (id && records.value.some(r => r.id === id)) reveal(id);
}, { immediate: true });
// The star may create the bookmark just before the list refreshes.
watch(records, () => {
  if (props.revealId && selectedId.value !== props.revealId && records.value.some(r => r.id === props.revealId)) reveal(props.revealId);
});

// ── Edit ──
const editingId = ref<string | null>(null);
const editTitle = ref('');
const editUrl = ref('');
const editError = ref<string | null>(null);
const editTitleRef = ref<HTMLInputElement[] | HTMLInputElement | null>(null);

function startEdit(record: BookmarkRecord): void {
  editingId.value = record.id;
  editTitle.value = record.title;
  editUrl.value = record.url || '';
  editError.value = null;
  nextTick(() => {
    const el = Array.isArray(editTitleRef.value) ? editTitleRef.value[0] : editTitleRef.value;
    el?.focus();
    el?.select();
  });
}

function cancelEdit(): void {
  editingId.value = null;
  editError.value = null;
  listRef.value?.focus();
}

function normalizeTypedUrl(input: string): string {
  const trimmed = input.trim();
  if (!trimmed || /^[a-z][a-z0-9+.-]*:/i.test(trimmed)) return trimmed;

  return /^(localhost|127\.0\.0\.1)(:\d+)?/i.test(trimmed) ? `http://${ trimmed }` : `https://${ trimmed }`;
}

async function commitEdit(): Promise<void> {
  const id = editingId.value;
  const record = records.value.find(r => r.id === id);
  if (!id || !record) return cancelEdit();

  try {
    await update(id, record.kind === 'bookmark'
      ? { title: editTitle.value, url: normalizeTypedUrl(editUrl.value) }
      : { title: editTitle.value });
    editingId.value = null;
    editError.value = null;
    listRef.value?.focus();
  } catch (err) {
    editError.value = pinnedController.formatIpcError(err);
  }
}

// ── Delete + undo ──
const confirmDeleteId = ref<string | null>(null);
const undo = ref<{ record: BookmarkRecord; index: number } | null>(null);
let undoTimer: ReturnType<typeof setTimeout> | null = null;

function countDescendants(row: Row): number {
  let n = 0;
  const walk = (nodes: BookmarkNode[]) => {
    for (const c of nodes) {
      n++;
      walk(c.children);
    }
  };
  walk(row.node.children);

  return n;
}

async function removeRow(row: Row, confirmed = false): Promise<void> {
  if (row.readonly) return;
  const record = row.record;
  // Folders with contents need an explicit confirm — undo only restores a
  // single row, so it can't bring back a whole subtree.
  if (record.kind === 'folder' && row.node.children.length > 0 && !confirmed) {
    confirmDeleteId.value = record.id;

    return;
  }
  confirmDeleteId.value = null;

  const siblings = records.value
    .filter(r => r.parent_id === record.parent_id)
    .sort((a, b) => a.position - b.position);
  const index = siblings.findIndex(r => r.id === record.id);

  // Keep keyboard selection on a neighbour.
  const visible = rows.value;
  const vIdx = visible.findIndex(r => r.record.id === record.id);
  const neighbour = visible[vIdx + 1] ?? visible[vIdx - 1];

  const ok = await run(() => remove(record.id));
  if (ok === undefined) return;

  selectedId.value = neighbour && neighbour.record.parent_id !== record.id ? neighbour.record.id : null;
  listRef.value?.focus();

  if (record.kind === 'bookmark' || row.node.children.length === 0) {
    undo.value = { record, index };
    if (undoTimer) clearTimeout(undoTimer);
    undoTimer = setTimeout(() => { undo.value = null }, 6_000);
  }
}

async function undoDelete(): Promise<void> {
  const entry = undo.value;
  if (!entry) return;
  undo.value = null;
  if (undoTimer) clearTimeout(undoTimer);
  const { record, index } = entry;
  const parentId = record.parent_id && records.value.some(r => r.id === record.parent_id) ? record.parent_id : null;

  const restored = await run(async() => {
    const created = record.kind === 'folder'
      ? await addFolder(record.title, parentId)
      : await addBookmark(pinnedController.buildUndoRestoreInput(record, parentId));
    await move(created.id, parentId, index);

    return created;
  });
  if (restored) reveal(restored.id);
}

// ── Drag and drop ──
type DropZone = 'before' | 'after' | 'inside' | 'root';
const dragId = ref<string | null>(null);
const dropHint = ref<{ id: string | null; zone: DropZone } | null>(null);

function onDragStart(event: DragEvent, row: Row): void {
  if (editingId.value || row.readonly) {
    event.preventDefault();

    return;
  }
  pinnedDragId.value = null;
  pinnedDragOverId.value = null;
  dragId.value = row.record.id;
  if (event.dataTransfer) {
    event.dataTransfer.effectAllowed = 'move';
    event.dataTransfer.setData('text/plain', row.record.url || row.record.title);
  }
}

function onDragEnd(): void {
  dragId.value = null;
  dropHint.value = null;
}

function isDescendant(candidateId: string, ancestorId: string): boolean {
  let cursor = records.value.find(r => r.id === candidateId);
  while (cursor) {
    if (cursor.id === ancestorId) return true;
    cursor = cursor.parent_id ? records.value.find(r => r.id === cursor!.parent_id) : undefined;
  }

  return false;
}

function onRowDragOver(event: DragEvent, row: Row): void {
  if (pinnedDragId.value || !dragId.value || query.value) return;
  if (row.readonly) {
    dropHint.value = null;

    return;
  }
  if (row.record.id === dragId.value || isDescendant(row.record.id, dragId.value)) {
    dropHint.value = null;

    return;
  }
  const rect = (event.currentTarget as HTMLElement).getBoundingClientRect();
  const y = (event.clientY - rect.top) / rect.height;
  let zone: DropZone;
  if (row.record.kind === 'folder') {
    zone = y < 0.25 ? 'before' : y > 0.75 && !isExpanded(row.record.id) ? 'after' : 'inside';
  } else {
    zone = y < 0.5 ? 'before' : 'after';
  }
  dropHint.value = { id: row.record.id, zone };
  if (event.dataTransfer) event.dataTransfer.dropEffect = 'move';
}

function onRootDragOver(event: DragEvent): void {
  if (pinnedDragId.value || !dragId.value || query.value) return;
  // Only the empty area below the rows counts as "top level, at the end".
  if ((event.target as HTMLElement) === listRef.value) dropHint.value = { id: null, zone: 'root' };
}

function onRootDragLeave(event: DragEvent): void {
  if ((event.target as HTMLElement) === listRef.value && dropHint.value?.zone === 'root') dropHint.value = null;
}

async function onDrop(): Promise<void> {
  if (pinnedDragId.value) return;
  const id = dragId.value;
  const hint = dropHint.value;
  dragId.value = null;
  dropHint.value = null;
  if (!id || !hint) return;

  let parentId: string | null;
  let index: number;
  const siblingsOf = (pid: string | null) => records.value
    .filter(r => r.parent_id === pid && r.id !== id)
    .sort((a, b) => a.position - b.position);

  if (hint.zone === 'root') {
    parentId = null;
    index = siblingsOf(null).length;
  } else {
    const target = records.value.find(r => r.id === hint.id);
    if (!target) return;
    if (hint.zone === 'inside') {
      parentId = target.id;
      index = siblingsOf(parentId).length;
      setExpanded(target.id, true);
    } else {
      parentId = target.parent_id;
      const sibs = siblingsOf(parentId);
      index = sibs.findIndex(r => r.id === target.id) + (hint.zone === 'after' ? 1 : 0);
    }
  }

  await run(() => move(id, parentId, index));
  selectedId.value = id;
}

defineExpose({ focusSearch: () => searchRef.value?.focus(), reveal });
</script>

<style scoped>
.bm {
  display: flex;
  flex-direction: column;
  width: 280px;
  height: 100%;
  flex-shrink: 0;
  overflow: hidden;
  background: var(--bg-page);
  border-right: 1px solid var(--border-default);
  user-select: none;
}

.bm-header {
  display: flex;
  align-items: center;
  height: 35px;
  padding: 0 8px 0 16px;
  flex-shrink: 0;
  border-bottom: 1px solid var(--border-default);
}

.bm-title {
  font-family: var(--font-mono);
  font-size: 9.5px;
  letter-spacing: 0.28em;
  text-transform: uppercase;
  color: var(--text-primary);
}

.bm-actions {
  display: flex;
  align-items: center;
  gap: 2px;
  margin-left: auto;
}

.bm-action {
  display: flex;
  align-items: center;
  justify-content: center;
  width: 22px;
  height: 22px;
  border: none;
  border-radius: 4px;
  background: none;
  color: var(--text-primary);
  cursor: pointer;
  transition: background 0.12s ease, color 0.12s ease;
}
.bm-action:hover:not(:disabled) {
  background: var(--accent-dim);
  color: var(--text-primary);
}
.bm-action:disabled {
  opacity: 0.35;
  cursor: default;
}

.bm-search {
  display: flex;
  align-items: center;
  gap: 7px;
  margin: 10px 10px 6px;
  padding: 0 10px;
  height: 28px;
  border: 1px solid var(--border-default);
  border-radius: 7px;
  color: var(--text-primary);
  background: color-mix(in srgb, var(--text-primary) 7%, var(--bg-page));
  border-color: color-mix(in srgb, var(--text-primary) 22%, var(--bg-page));
  transition: border-color 0.12s ease, box-shadow 0.12s ease;
}
.bm-search:focus-within {
  border-color: var(--accent-border, var(--accent));
  box-shadow: 0 0 0 2px var(--accent-dim);
}
.bm-search input {
  flex: 1;
  min-width: 0;
  border: none;
  outline: none;
  background: none;
  color: var(--text-primary);
  font-size: 12px;
}
.bm-search input::placeholder {
  color: var(--text-secondary, var(--text-muted));
}
.bm-label { color: var(--text-primary); }
.bm-icon, .bm-chevron { color: var(--text-secondary, var(--text-muted)); }
.bm-context-menu { position: fixed; z-index: 1000; min-width: 176px; padding: 5px; border: 1px solid color-mix(in srgb, var(--text-primary) 18%, var(--bg-page)); border-radius: 8px; background: var(--bg-elevated, var(--bg-page)); box-shadow: 0 8px 24px color-mix(in srgb, var(--text-primary) 18%, transparent); }
.bm-context-menu button { display:block; width:100%; padding:7px 9px; border:0; border-radius:5px; background:transparent; color:var(--text-primary); text-align:left; font:inherit; cursor:pointer; }
.bm-context-menu button:hover:not(:disabled), .bm-context-menu button:focus-visible:not(:disabled) { outline:none; background:var(--accent-dim); }
.bm-context-menu button:disabled, .bm-context-menu button.bm-menu-disabled { color:var(--text-muted, var(--text-dim)); opacity:0.65; cursor:not-allowed; }
.bm-context-menu button.danger { color:var(--text-error, var(--status-error, var(--danger, var(--text-primary)))); }

.bm-scroll {
  flex: 1;
  min-height: 0;
  overflow-x: hidden;
  overflow-y: auto;
  display: flex;
  flex-direction: column;
  gap: 12px;
  padding: 4px 8px 12px;
}
.bm-scroll::-webkit-scrollbar { width: 4px; }
.bm-scroll::-webkit-scrollbar-track { background: transparent; }
.bm-scroll::-webkit-scrollbar-thumb {
  background: var(--border-default);
  border-radius: 2px;
}

.bm-pinned-box {
  background: var(--bg-surface);
  border: 1px solid var(--border-subtle, var(--border-default));
  border-radius: 10px;
  padding: 8px;
  flex-shrink: 0;
  box-shadow: 0 1px 2px color-mix(in srgb, var(--text-primary) 5%, transparent);
}

.bm-section-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 6px;
  padding: 2px 4px 6px;
}

.bm-tree-head {
  padding: 0 4px 4px;
}

.bm-section-label {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  font-size: 11px;
  font-weight: 600;
  letter-spacing: 0.04em;
  text-transform: uppercase;
  color: var(--text-secondary);
}

.bm-section-label svg {
  color: var(--primary-btn-bg, var(--accent));
  flex-shrink: 0;
}

.bm-pinned-count {
  font-family: var(--font-mono);
  font-size: 10.5px;
  font-variant-numeric: tabular-nums;
  padding: 1px 6px;
  border-radius: 999px;
  background: var(--bg-surface-alt, var(--bg-page));
  color: var(--text-muted, var(--text-secondary));
}

.bm-pinned-empty {
  padding: 9px 8px;
  font-size: 11.5px;
  line-height: 1.45;
  color: var(--text-muted, var(--text-secondary));
  text-align: left;
  border-radius: 7px;
  background: var(--bg-surface-alt, var(--bg-page));
}

.bm-pinned-list {
  display: flex;
  flex-direction: column;
  gap: 2px;
}

.bm-pin-row {
  display: flex;
  align-items: center;
  gap: 5px;
  min-height: 30px;
  padding: 3px 4px 3px 5px;
  border-radius: 7px;
  border: 1px solid transparent;
  background: transparent;
  cursor: pointer;
  transition: background-color 0.12s ease, border-color 0.12s ease, opacity 0.14s ease;
}
.bm-pin-row:hover {
  background: var(--bg-hover, var(--accent-dim));
}
.bm-pin-row[data-dragging="true"] {
  opacity: 0.45;
  cursor: grabbing;
}
.bm-pin-row[data-drag-over="true"] {
  border-color: var(--primary-btn-bg, var(--accent));
  background: var(--accent-dim);
}

.bm-drag-grip {
  color: var(--text-muted, var(--text-dim));
  opacity: 0.45;
  display: inline-flex;
  flex-shrink: 0;
  cursor: grab;
}
.bm-pin-row:hover .bm-drag-grip {
  opacity: 0.9;
}

.bm-kind-icon {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 16px;
  height: 16px;
  color: var(--text-secondary);
  flex-shrink: 0;
}
.bm-kind-file {
  color: var(--primary-btn-bg, var(--accent));
}
.bm-kind-artifact {
  color: var(--status-info, var(--text-secondary));
}
.bm-kind-prompt,
.bm-kind-url {
  color: var(--text-secondary);
}

.bm-pin-title {
  flex: 1;
  min-width: 0;
  font-size: 12.5px;
  color: var(--text-primary);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}

.bm-pin-actions {
  display: inline-flex;
  align-items: center;
  gap: 1px;
  flex-shrink: 0;
  opacity: 0;
  transition: opacity 0.12s ease;
}
.bm-pin-row:hover .bm-pin-actions,
.bm-pin-row:focus-within .bm-pin-actions {
  opacity: 1;
}

.bm-pin-action-btn {
  width: 20px;
  height: 20px;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  border: 0;
  border-radius: 5px;
  background: transparent;
  color: var(--text-muted, var(--text-secondary));
  cursor: pointer;
  padding: 0;
  transition: background-color 0.12s ease, color 0.12s ease;
}
.bm-pin-action-btn:hover:not(:disabled) {
  background: var(--bg-active, var(--accent-dim));
  color: var(--text-primary);
}
.bm-pin-action-btn:disabled {
  opacity: 0.25;
  cursor: default;
}

.bm-add-prompt-trigger {
  margin-top: 6px;
  width: 100%;
  height: 30px;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 6px;
  border: 1px dashed var(--border-default);
  border-radius: 7px;
  background: transparent;
  color: var(--text-secondary);
  font-size: 12px;
  font-weight: 500;
  cursor: pointer;
  transition: border-color 0.14s ease, background-color 0.14s ease, color 0.14s ease;
}
.bm-add-prompt-trigger:hover {
  border-color: var(--primary-btn-bg, var(--accent));
  background: var(--accent-dim);
  color: var(--primary-btn-bg, var(--accent));
}

.bm-prompt-form {
  margin-top: 8px;
  padding: 9px;
  border-radius: 8px;
  background: var(--bg-surface-alt, var(--bg-page));
  border: 1px solid var(--border-subtle, var(--border-default));
  display: flex;
  flex-direction: column;
  gap: 7px;
  min-width: 0;
}

.bm-prompt-field {
  display: flex;
  flex-direction: column;
  gap: 3px;
  min-width: 0;
}
.bm-prompt-field label {
  font-size: 11px;
  font-weight: 500;
  color: var(--text-secondary);
}

.bm-uri-preview {
  font-family: var(--font-mono);
  font-size: 10px;
  color: var(--text-muted, var(--text-secondary));
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
  padding: 3px 6px;
  border-radius: 5px;
  background: var(--bg-surface);
  border: 1px solid var(--border-subtle, var(--border-default));
  user-select: text;
}

.bm-prompt-error {
  margin: 0;
  font-size: 11px;
  line-height: 1.35;
  color: var(--text-error, var(--status-error, var(--text-primary)));
}

.bm-tree-section {
  display: flex;
  flex-direction: column;
  flex: 1 0 auto;
  min-height: 0;
}

.bm-list {
  flex: 1 0 auto;
  min-height: 80px;
  padding: 0;
  outline: none;
}
.bm-list.drop-root {
  box-shadow: inset 0 -2px 0 var(--accent);
}

.bm-empty {
  padding: 22px 12px;
  color: var(--text-primary);
  font-size: 12px;
  text-align: center;
  line-height: 1.6;
}
.bm-empty p {
  margin: 0 0 6px;
}

.bm-row {
  position: relative;
  display: flex;
  align-items: center;
  gap: 6px;
  height: 30px;
  padding-right: 6px;
  border-radius: 6px;
  color: var(--text-primary);
  font-size: 12.5px;
  cursor: pointer;
  transition: background 0.1s ease, color 0.1s ease;
}
.bm-row:hover {
  background: var(--bg-surface);
  color: var(--text-primary);
}
.bm-row.open {
  color: var(--text-primary);
}
.bm-row.open::before {
  content: "";
  position: absolute;
  left: -6px;
  top: 7px;
  bottom: 7px;
  width: 2px;
  border-radius: 0 2px 2px 0;
  background: var(--accent);
  box-shadow: 0 0 8px var(--accent);
}
.bm-row.previewing .bm-label {
  font-style: italic;
}
.bm-row.selected {
  background: var(--accent-dim, var(--bg-surface));
  color: var(--text-primary);
}
.bm-list:focus .bm-row.selected {
  box-shadow: inset 0 0 0 1px var(--accent-border, var(--border-subtle));
}
.bm-row.dragging {
  opacity: 0.4;
}
.bm-row.drop-before { box-shadow: inset 0 2px 0 var(--accent); }
.bm-row.drop-after { box-shadow: inset 0 -2px 0 var(--accent); }
.bm-row.drop-inside {
  background: var(--accent-dim, var(--bg-surface));
  box-shadow: inset 0 0 0 1px var(--accent);
}

.bm-chevron,
.bm-chevron-spacer {
  display: flex;
  align-items: center;
  justify-content: center;
  width: 10px;
  flex-shrink: 0;
  color: var(--text-primary);
}
.bm-chevron svg {
  transition: transform 0.15s ease;
}
.bm-chevron.expanded svg {
  transform: rotate(90deg);
}

.bm-icon {
  display: flex;
  align-items: center;
  justify-content: center;
  width: 16px;
  height: 16px;
  flex-shrink: 0;
}
.bm-icon-folder {
  color: var(--accent);
  opacity: 0.85;
}
.bm-icon-artifact {
  color: var(--status-info);
}
.bm-icon-file {
  color: var(--primary-btn-bg, var(--accent));
}
.bm-icon-prompt {
  color: var(--text-secondary);
}
.bm-favicon {
  object-fit: contain;
  border-radius: 3px;
}
.bm-monogram {
  border-radius: 4px;
  font-family: var(--font-mono);
  font-size: 9.5px;
  font-weight: 600;
  line-height: 1;
}

.bm-label {
  flex: 1;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.bm-path {
  max-width: 40%;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  color: var(--text-primary);
  font-size: 10.5px;
}

.bm-row-actions {
  display: flex;
  align-items: center;
  gap: 1px;
  flex-shrink: 0;
}
.bm-row-btn-secondary {
  display: none;
}
.bm-row:hover .bm-row-btn-secondary,
.bm-row:focus-within .bm-row-btn-secondary,
.bm-row.selected .bm-row-btn-secondary {
  display: flex;
}
.bm-pin-btn {
  opacity: 0;
  transition: opacity 0.12s ease, background-color 0.12s ease, color 0.12s ease;
}
.bm-row:hover .bm-pin-btn,
.bm-row:focus-within .bm-pin-btn,
.bm-row.selected .bm-pin-btn,
.bm-pin-btn.pinned {
  opacity: 1;
}
.bm-row-btn {
  display: flex;
  align-items: center;
  justify-content: center;
  width: 20px;
  height: 20px;
  border: none;
  border-radius: 4px;
  background: none;
  color: var(--text-primary);
  cursor: pointer;
}
.bm-row-btn:hover {
  background: var(--bg-surface);
  color: var(--text-primary);
}

.bm-edit,
.bm-confirm {
  display: flex;
  flex-direction: column;
  gap: 6px;
  margin: 2px 0;
  padding: 8px 8px 8px 12px;
  border: 1px solid var(--accent-border, var(--border-default));
  border-radius: 7px;
  background: var(--bg-surface);
  color: var(--text-primary);
  font-size: 12px;
}
.bm-input {
  width: 100%;
  height: 26px;
  padding: 0 8px;
  border: 1px solid var(--border-default);
  border-radius: 5px;
  outline: none;
  background: var(--bg-page);
  color: var(--text-primary);
  font-size: 12px;
  user-select: text;
}
.bm-input:focus {
  border-color: var(--accent);
}
.bm-input-url {
  font-family: var(--font-mono);
  font-size: 11px;
  color: var(--text-primary);
}
.bm-edit-error {
  margin: 0;
  color: var(--status-error, var(--text-primary));
  font-size: 11px;
}
.bm-edit-actions {
  display: flex;
  justify-content: flex-end;
  gap: 6px;
}
.bm-btn {
  height: 24px;
  padding: 0 10px;
  border: 1px solid var(--border-default);
  border-radius: 5px;
  background: none;
  color: var(--text-primary);
  font-size: 11.5px;
  cursor: pointer;
}
.bm-btn:hover {
  color: var(--text-primary);
  border-color: var(--accent-border, var(--border-default));
}
.bm-btn-primary {
  border-color: var(--accent);
  background: var(--accent);
  color: var(--text-primary);
}
.bm-btn-primary:hover {
  color: var(--text-primary);
  filter: brightness(1.1);
}
.bm-btn-danger {
  border-color: var(--status-error, var(--border-default));
  color: var(--status-error, var(--text-primary));
}

.bm-link {
  border: none;
  background: none;
  padding: 0;
  color: var(--accent);
  font-size: 12px;
  cursor: pointer;
}
.bm-link:hover {
  text-decoration: underline;
}

.bm-toast,
.bm-hint {
  display: flex;
  align-items: center;
  gap: 10px;
  height: 30px;
  padding: 0 14px;
  flex-shrink: 0;
  border-top: 1px solid var(--border-default);
  font-size: 11px;
}
.bm-hint {
  color: var(--text-primary);
  font-family: var(--font-mono);
  font-size: 10px;
  letter-spacing: 0.04em;
}
.bm-toast {
  color: var(--text-primary);
}
.bm-toast-text {
  flex: 1;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.bm-toast-error {
  color: var(--status-error, var(--text-primary));
}
</style>

<style scoped>
.bm {
  width: 292px;
  background: color-mix(in srgb, var(--bg-page) 96%, transparent);
  border-color: var(--border-subtle);
  box-shadow: 16px 0 44px color-mix(in srgb, var(--border-subtle) 20%, transparent);
  backdrop-filter: blur(18px);
}

.bm-header {
  height: 46px;
  padding: 0 10px 0 16px;
  border-color: var(--border-subtle);
}

.bm-title {
  color: var(--text-primary);
  font-size: 10px;
  letter-spacing: 0.18em;
}

.bm-action {
  width: 28px;
  height: 28px;
  border-radius: 14px;
  color: var(--text-dim);
  transition: color 0.16s, background 0.16s, transform 0.45s cubic-bezier(.22, 1, .36, 1);
}

.bm-action:hover:not(:disabled) {
  color: var(--text-primary);
  background: color-mix(in srgb, var(--accent) 12%, transparent);
  transform: translateY(-1px);
}

.bm-search {
  height: 36px;
  margin: 12px 10px 8px;
  color: var(--text-secondary);
  background: color-mix(in srgb, var(--text-primary) 7%, var(--bg-page));
  border-color: color-mix(in srgb, var(--text-primary) 24%, var(--bg-page));
  border-radius: 11px;
}

.bm-search:focus-within {
  border-color: var(--accent);
  box-shadow: 0 0 0 3px color-mix(in srgb, var(--accent) 22%, transparent);
}

.bm-search input {
  color: var(--text-primary);
  font-family: ui-monospace, 'SF Mono', monospace;
}

.bm-list { padding: 0; }
.bm-row {
  height: 36px;
  margin-bottom: 3px;
  border: 1px solid transparent;
  border-radius: 10px;
  color: var(--text-primary);
  transition: background 0.16s, color 0.16s, border-color 0.16s, transform 0.42s cubic-bezier(.22, 1, .36, 1);
}

.bm-row:hover {
  color: var(--text-secondary);
  background: color-mix(in srgb, var(--accent) 8%, transparent);
  border-color: color-mix(in srgb, var(--border-subtle) 37.5%, transparent);
  transform: translateX(2px);
}

.bm-row.open,
.bm-row.selected {
  color: var(--text-primary);
  background: linear-gradient(90deg, color-mix(in srgb, var(--accent) 20%, transparent), color-mix(in srgb, var(--accent) 8%, transparent));
  border-color: color-mix(in srgb, var(--accent-hover) 24%, transparent);
}

.bm-row.open::before {
  left: -9px;
  top: 7px;
  bottom: 7px;
  width: 3px;
  background: var(--accent-hover);
  box-shadow: 0 0 10px color-mix(in srgb, var(--accent-hover) 80%, transparent);
}

.bm-path {
  color: var(--text-dim);
  font-family: ui-monospace, 'SF Mono', monospace;
}

.bm-row-btn {
  border-radius: 10px;
  color: var(--text-dim);
}
.bm-row-btn:hover {
  color: var(--text-primary);
  background: color-mix(in srgb, var(--accent) 15%, transparent);
}
.bm-row-btn.bm-pin-btn.pinned {
  color: var(--primary-btn-bg, var(--accent));
}
.bm-row-btn.bm-pin-btn.pinned:hover {
  color: var(--primary-btn-hover-bg, var(--primary-btn-bg, var(--accent)));
}

.bm-edit,
.bm-confirm {
  padding: 12px;
  border-color: color-mix(in srgb, var(--accent-hover) 30%, transparent);
  border-radius: 14px;
  background: color-mix(in srgb, var(--accent) 7%, transparent);
}

.bm-input {
  height: 34px;
  box-sizing: border-box;
  color: var(--text-primary);
  background: color-mix(in srgb, var(--bg-page) 72%, transparent);
  border-color: color-mix(in srgb, var(--border-subtle) 75%, transparent);
  border-radius: 9px;
}
.bm-prompt-form .bm-input {
  height: 30px;
  background: var(--bg-surface);
  border-color: var(--border-default);
  border-radius: 6px;
}

.bm-btn { border-radius: 12px; }
.bm-btn-primary {
  background: var(--primary-btn-bg, var(--accent));
  border-color: var(--primary-btn-bg, var(--accent));
  color: var(--primary-btn-text, var(--text-on-accent, #ffffff));
  box-shadow: 0 0 14px color-mix(in srgb, var(--accent) 24%, transparent);
}
.bm-btn-primary:hover:not(:disabled) {
  background: var(--primary-btn-hover-bg, var(--accent-primary-hover, var(--accent)));
  border-color: var(--primary-btn-hover-bg, var(--accent-primary-hover, var(--accent)));
  color: var(--primary-btn-text, var(--text-on-accent, #ffffff));
  filter: none;
}
.bm-btn-primary:disabled {
  opacity: 0.55;
  cursor: default;
}

.bm-toast,
.bm-hint {
  height: 36px;
  border-color: var(--border-subtle);
  background: color-mix(in srgb, var(--bg-page) 42%, transparent);
}

@media (prefers-reduced-motion: reduce) {
  .bm-row,
  .bm-action { transition-duration: 0.01ms; }
}
.bm-search input::placeholder { color: var(--text-secondary, var(--text-muted)); opacity: 1; }
</style>
