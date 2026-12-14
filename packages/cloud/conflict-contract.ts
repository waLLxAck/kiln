import type { MergePart, Resolution } from './conflict-merge';

/** Only the text being compared and display metadata leave the main process. */
export type ConflictVersion = {
  revision: string; content: string;
  metadata: { title: string; description: string; tags: string[]; source: string; licence: string };
};
export type ConflictPreview = {
  token: string; original: ConflictVersion | null; local: ConflictVersion; cloud: ConflictVersion;
  variant: boolean; parts: MergePart[]; copy: { title: string; content: string } | null;
  fileCount: number; blocked: string; provider: string; aiBlocked: string;
  releaseId: string; options: { releaseId: string; revision: string; candidate: boolean }[];
};
export type ConflictDecision = { mode: 'local' | 'cloud' | 'copy' }
  | { mode: 'merge'; resolutions: Resolution[]; metadata: 'local' | 'cloud' };
export type ConflictSave = { token: string; decision: ConflictDecision; confirm: true };
export type ConflictSuggestion = { token: string; hunk: number; confirm: true };
