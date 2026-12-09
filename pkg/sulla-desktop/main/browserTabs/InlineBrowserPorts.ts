import type { WebContentsView } from 'electron';
export interface InlineBrowserViewSource { getView(sessionId: string): WebContentsView | null; ownerWindowId(sessionId: string): number | null }
export interface InlineBrowserHumanInputSink { onHumanInput(sessionId: string): void }
