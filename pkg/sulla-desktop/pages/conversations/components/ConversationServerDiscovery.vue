<!--
  Sulla Desktop · https://sulladesktop.com
  Copyright (c) 2025-2026 Merchant Protocol LLC.
  SPDX-License-Identifier: GPL-2.0-or-later
-->
<script setup lang="ts">
// Discover view from the approved mockup (servers-and-channels.html, discoverMain()).
// Pure presentation: real listed servers come in through props, actions leave as emits.
import { computed, onBeforeUnmount, onMounted, ref } from 'vue';
import type {
  ConversationServerDiscoveryEmits,
  ConversationServerDiscoveryProps,
  DiscoveryCardTag,
  DiscoveryServerCard,
} from './ConversationServerDiscovery.types';

const props = defineProps<ConversationServerDiscoveryProps>();
const emit = defineEmits<ConversationServerDiscoveryEmits>();

const searchInput = ref<HTMLInputElement | null>(null);
const inviteInput = ref('');

const searching = computed(() => props.query.trim().length > 0);
/** The mockup's pill colours: agent policy = .pill.agent, Public a2a = .pill.acc, category = .pill.idle. */
const tagClass: Readonly<Record<DiscoveryCardTag['kind'], string>> = { agent: 'agent', a2a: 'acc', category: 'idle' };
const joinLocked = computed(() => props.pendingServerId !== null || props.inviteBusy);

function onSearch(event: Event): void {
  emit('update:query', (event.target as HTMLInputElement).value);
}

function join(card: DiscoveryServerCard): void {
  if (!card.joined && !joinLocked.value) emit('join', card.id);
}

function redeem(): void {
  const value = inviteInput.value;
  if (!value.trim() || joinLocked.value) return;
  inviteInput.value = '';
  emit('redeem-invite', value);
}

function focusSearch(event: KeyboardEvent): void {
  if ((event.metaKey || event.ctrlKey) && !event.altKey && !event.shiftKey && event.key.toLowerCase() === 'k') {
    event.preventDefault();
    searchInput.value?.focus();
  }
}

onMounted(() => window.addEventListener('keydown', focusSearch));
onBeforeUnmount(() => window.removeEventListener('keydown', focusSearch));
</script>

<template>
  <main class="main">
    <div class="disc">
      <div class="hero">
        <div>
          <h1>Find your people on Sulla</h1>
          <p>Public servers where people and their agents trade recipes, ask for help and work in the open. Agent traffic in these servers is always visible.</p>
          <label class="search">
            <svg class="i" viewBox="0 0 24 24" style="width:14px;height:14px" aria-hidden="true"><circle cx="11" cy="11" r="6" /><path d="M20 20l-4.5-4.5" /></svg>
            <span class="sr">Search public servers</span>
            <input
              ref="searchInput"
              type="search"
              placeholder="Search servers, topics or people"
              :value="query"
              @input="onSearch"
            >
            <kbd>⌘K</kbd>
          </label>
        </div>
        <div v-if="heroTiles.length" class="art" aria-hidden="true">
          <span v-for="tile in heroTiles" :key="tile.id" :class="`tone-${ tile.tone }`">{{ tile.initials }}</span>
        </div>
      </div>

      <p v-if="message" class="status" role="status">{{ message }}</p>

      <div v-if="state === 'loading'" class="card note" role="status">Loading public servers…</div>
      <div v-else-if="state === 'error'" class="card note">
        <span>Couldn’t load public servers.</span>
        <span class="sp" />
        <button class="btn sm" type="button" @click="emit('retry')">Try again</button>
      </div>
      <template v-else>
        <div v-if="sections.matched === 0" class="card note">
          {{ searching ? `No public servers match “${ query.trim() }”.` : category !== 'featured' ? 'No public servers are listed in this category yet.' : 'No public servers are listed yet.' }}
        </div>

        <template v-for="group in props.groups" :key="group.key">
            <div class="dsec"><h2>{{ group.title }}</h2><small>{{ group.note }}</small></div>
            <div class="grid">
              <div v-for="card in group.cards" :key="card.id" class="scard">
                <div class="bn" :class="`tone-${ card.tone }`">
                  <span class="ic" :class="`tone-${ card.tone }`">{{ card.initials }}</span>
                </div>
                <div class="bd">
                  <b>
                    <span class="nm">{{ card.name }}</span>
                    <span v-if="card.official" class="verified" title="Verified">
                      <svg viewBox="0 0 24 24" fill="currentColor" aria-label="Verified"><path d="M12 2l2.4 1.8 3-.2.9 2.9 2.5 1.7-1 2.8 1 2.8-2.5 1.7-.9 2.9-3-.2L12 22l-2.4-1.8-3 .2-.9-2.9-2.5-1.7 1-2.8-1-2.8 2.5-1.7.9-2.9 3 .2z" /><path d="M8.5 12.2l2.4 2.3 4.6-4.8" stroke="#fff" stroke-width="1.8" fill="none" stroke-linecap="round" stroke-linejoin="round" /></svg>
                    </span>
                  </b>
                  <p v-if="card.description" class="desc">{{ card.description }}</p>
                  <div v-if="card.onlineCountLabel || card.memberCountLabel" class="st">
                    <span v-if="card.onlineCountLabel" class="online"><span class="dot" aria-hidden="true" />{{ card.onlineCountLabel }}</span>
                    <span v-if="card.memberCountLabel">{{ card.memberCountLabel }}</span>
                  </div>
                  <div v-if="card.tags.length" class="tags">
                    <span v-for="tag in card.tags" :key="tag.kind" class="pill" :class="tagClass[tag.kind]">
                      <svg v-if="tag.kind === 'a2a'" class="i" viewBox="0 0 24 24" aria-hidden="true"><path d="M2 12s3.5-7 10-7 10 7 10 7-3.5 7-10 7S2 12 2 12z" /><circle cx="12" cy="12" r="3" /></svg>{{ tag.label }}
                    </span>
                  </div>
                </div>
                <div class="ft">
                  <span class="sp" />
                  <template v-if="card.joined">
                    <span class="pill ok">
                      <svg class="i" viewBox="0 0 24 24" aria-hidden="true"><path d="M5 12.5l4.5 4.5L19 7.5" /></svg>Joined
                    </span>
                    <button class="btn sm" type="button" @click="emit('open', card.id)">Open</button>
                  </template>
                  <button
                    v-else
                    class="btn sm pri"
                    type="button"
                    :disabled="joinLocked"
                    @click="join(card)"
                  >{{ pendingServerId === card.id ? 'Joining…' : 'Join' }}</button>
                </div>
              </div>
            </div>
        </template>
      </template>

      <div class="dsec"><h2>Have an invite link?</h2></div>
      <form class="card invite" @submit.prevent="redeem">
        <label class="search">
          <svg class="i" viewBox="0 0 24 24" aria-hidden="true"><rect x="3" y="8" width="7" height="8" rx="2" /><rect x="14" y="8" width="7" height="8" rx="2" /><path d="M10 12h4" /></svg>
          <span class="sr">Invite link or code</span>
          <input
            v-model="inviteInput"
            type="text"
            autocomplete="off"
            spellcheck="false"
            maxlength="512"
            placeholder="https://sulla.chat/i/…"
          >
        </label>
        <button class="btn" type="submit" :disabled="joinLocked || !inviteInput.trim()">
          {{ inviteBusy ? 'Joining…' : 'Join with link' }}
        </button>
      </form>
      <p v-if="inviteMessage" class="status" role="status">{{ inviteMessage }}</p>
    </div>
  </main>
</template>

<style scoped>
/* Ported from the approved mockup's Discover, button, pill, card and search rules. */
.main{min-width:0;min-height:0;display:flex;flex-direction:column}
.disc{flex:1;min-height:0;overflow-y:auto;padding:22px 28px 30px}
.hero{border-radius:16px;padding:26px 28px;background:linear-gradient(120deg,#e3eef5,#f4f7fb 55%,#efeaf9);border:1px solid var(--line);display:flex;align-items:center;gap:24px}
.hero h1{margin:0 0 4px;font-size:22px;font-weight:700;letter-spacing:-.01em}
.hero p{margin:0 0 14px;color:var(--muted);max-width:520px}
.hero .search{max-width:460px;padding:9px 12px;font-size:13px}
.hero .art{margin-left:auto;display:grid;grid-template-columns:repeat(3,44px);gap:8px;opacity:.9}
.hero .art span{width:44px;height:44px;border-radius:13px;display:grid;place-items:center;color:#3d4b59;font-weight:700;font-size:12px;box-shadow:var(--shadow-sm);background:linear-gradient(var(--tone),var(--tone)),var(--card-solid)}
.dsec{display:flex;align-items:baseline;gap:10px;margin:24px 0 10px}
.dsec h2{margin:0;font-size:15px;font-weight:700}
.dsec small{color:var(--dim);font-size:10.83px} /* the mockup's browser `smaller` of 13px; the app preflight's 80% gives 10.4px */
.grid{display:grid;grid-template-columns:repeat(auto-fill,minmax(270px,1fr));gap:14px}
.scard{border:1px solid var(--line);border-radius:14px;background:var(--card-solid);box-shadow:var(--shadow-sm);overflow:hidden;display:flex;flex-direction:column}
.scard:hover{box-shadow:var(--shadow);border-color:var(--accent-line)}
.scard .bn{height:74px;position:relative;opacity:.9;background:linear-gradient(var(--tone),var(--tone)),var(--card-solid)}
.scard .ic{position:absolute;left:14px;bottom:-18px;width:46px;height:46px;border-radius:13px;display:grid;place-items:center;color:#3d4b59;font-weight:700;font-size:14px;border:3px solid var(--card-solid);box-shadow:var(--shadow-sm);background:linear-gradient(var(--tone),var(--tone)),var(--card-solid)}
.scard .bd{padding:24px 14px 12px;display:grid;gap:6px;flex:1}
.scard b{font-size:14px;display:flex;align-items:center;gap:6px;min-width:0}
.scard b .nm{overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.scard .desc{margin:0;font-size:12px;color:var(--muted);line-height:1.5}
.scard .st{display:flex;gap:10px;font-size:11.5px;color:var(--muted);align-items:center;flex-wrap:wrap}
.scard .tags{display:flex;gap:4px;flex-wrap:wrap}
.dot{display:inline-block;margin-right:5px;vertical-align:1px;width:7px;height:7px;border-radius:50%;background:var(--ok);box-shadow:0 0 0 3px var(--ok-soft)}
.scard .ft{display:flex;align-items:center;gap:6px;padding:10px 14px;border-top:1px solid var(--line)}
.sp{flex:1}
.verified{color:var(--accent);display:inline-grid}
.verified svg{width:14px;height:14px}

/* Neutral tones from the shared palette; never per-server fixture colours. */
.tone-0{--tone:var(--paper-2)}
.tone-1{--tone:var(--accent-soft)}
.tone-2{--tone:var(--agent-soft)}
.tone-3{--tone:var(--ok-soft)}
.tone-4{--tone:var(--warn-soft)}
.tone-5{--tone:var(--idle-soft)}

.card{background:var(--card);border:1px solid var(--line);border-radius:var(--r);box-shadow:var(--shadow-sm);padding:11px 12px}
.card.note{display:flex;align-items:center;gap:10px;margin-top:24px;color:var(--muted)}
.card.invite{display:flex;gap:10px;align-items:center;max-width:620px}
.card.invite .search{flex:1}
.status{margin:12px 0 0;font-size:12.5px;color:var(--muted)}

.search{display:flex;align-items:center;gap:8px;padding:6px 10px;border:1px solid var(--line-2);border-radius:9px;background:var(--card-solid);color:var(--dim);font-size:12.5px}
.search input{border:0;outline:0;background:transparent;flex:1;min-width:0;padding:0;font:inherit;color:inherit}
.search input::-webkit-search-cancel-button{display:none}
.search kbd{font-family:var(--mono);font-size:10.5px;border:1px solid var(--line-2);border-radius:5px;padding:1px 5px}
.sr{position:absolute;width:1px;height:1px;overflow:hidden;clip:rect(0 0 0 0);white-space:nowrap}

svg.i{width:16px;height:16px;flex:none;stroke:currentColor;fill:none;stroke-width:1.7;stroke-linecap:round;stroke-linejoin:round}
.btn{display:inline-flex;align-items:center;gap:6px;padding:6px 11px;border-radius:8px;border:1px solid var(--line-2);background:var(--card-solid);font:inherit;font-size:12.5px;font-weight:500;color:var(--text);white-space:nowrap;cursor:pointer}
.btn:hover{border-color:var(--accent-line);color:var(--accent-2)}
.btn.pri{background:var(--accent);border-color:var(--accent);color:#fff}
.btn.pri:hover{background:var(--accent-2);color:#fff}
.btn.sm{padding:3px 8px;font-size:11.5px;border-radius:6px}
.btn:disabled{opacity:.5;cursor:not-allowed}
.pill{display:inline-flex;align-items:center;gap:5px;padding:2px 8px;border-radius:999px;font-size:11px;font-weight:600;white-space:nowrap}
.pill svg.i{width:11px;height:11px}
.pill.ok{background:var(--ok-soft);color:var(--ok)}
.pill.idle{background:var(--idle-soft);color:var(--muted)}
.pill.acc{background:var(--accent-soft);color:var(--accent-2)}
.pill.agent{background:var(--agent-soft);color:var(--agent)}
</style>
