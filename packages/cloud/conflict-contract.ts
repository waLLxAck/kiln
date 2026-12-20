import type { Comparison } from '../deployment/service';
import type { MergePart, Resolution } from './conflict-merge';

/** Only the text being compared and display metadata leave the main process. */
export type ConflictVersion = {
  revision: string; content: string;
  metadata: { title: string; description: string; tags: string[]; source: string; licence: string };
};
export type ConflictPreview = {
  token: string; original: ConflictVersion | null; local: ConflictVersion; cloud: ConflictVersion;
  variant: boolean; parts: MergePart[]; copy: { title: string; content: string } | null;
  /** Why the two can't be combined line by line. Either one can still be taken whole. */
  mergeBlocked: string;
  fileCount: number; provider: string; aiBlocked: string;
  releaseId: string; options: { releaseId: string; revision: string; candidate: boolean }[];
  /** Both versions file by file, in the shape of an installed-copy comparison: this machine's on the installed side. */
  comparison: Comparison;
  /** Why What changed? can't be asked, and whether it may edit (the switch in Settings). */
  askBlocked: string; canEdit: boolean;
};
export type ConflictDecision = { mode: 'local' | 'cloud' | 'copy' }
  | { mode: 'merge'; resolutions: Resolution[]; metadata: 'local' | 'cloud' };
export type ConflictSave = { token: string; decision: ConflictDecision; confirm: true };
/** "What changed?" about both versions, or a follow-up question in that conversation. */
export type ConflictAsk = { token: string; question?: string; conversationId?: string; confirm: true };
/** Saves the version an answer edited (`id`: that answer's run). */
export type ConflictAccept = { token: string; id: string; summary: string; confirm: true };
export type ConflictSuggestion = { token: string; hunk: number; confirm: true };
