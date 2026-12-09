// Shared contract for the inline agent browser (main <-> renderer).
export type InlineBrowserStatus = 'loading' | 'acting' | 'idle' | 'human_control' | 'needs_you' | 'error' | 'closed';

export interface InlineBrowserSessionSnapshot {
 sessionId: string;
 rootThreadId: string;
 executionThreadId: string;
 agentId: string;
 jobId?: string;
 taskIndex?: number;
 url: string;
 title: string;
 lastAction: string;
 lastActionAt: number;
 status: InlineBrowserStatus;
 errorMessage?: string;
 needsYouReason?: string;
 placement: 'chat' | 'pane' | 'tab';
 createdAt: number;
}

export interface InlineBrowserRect { x: number; y: number; width: number; height: number }

export interface InlineBrowserBoundsRequest { sessionId: string; rect: InlineBrowserRect; visible: boolean }

export const InlineBrowserChannels = {
 sessionUpdated: 'inline-browser:session-updated', // main -> renderer, payload InlineBrowserSessionSnapshot
 list: 'inline-browser:list', // invoke(rootThreadId) -> InlineBrowserSessionSnapshot[]
 takeControl: 'inline-browser:take-control', // invoke(sessionId)
 handBack: 'inline-browser:hand-back', // invoke(sessionId)
 close: 'inline-browser:close', // invoke(sessionId)
 openInTab: 'inline-browser:open-in-tab', // invoke(sessionId) -> { tabId: string }
 setPlacement: 'inline-browser:set-placement', // invoke(sessionId, 'chat' | 'pane')
 setBounds: 'inline-browser:set-bounds', // send(InlineBrowserBoundsRequest)
 humanInput: 'inline-browser:human-input', // main-internal event name: human clicked/typed in the view
} as const;
