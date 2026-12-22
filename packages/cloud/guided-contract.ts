import type { DistributionMap, DistributionRule } from './distribution';

/** What a draft says that only needs approving (`SyncRow.approveIn`), wherever it is listed. */
export const approveText = {
  review: 'Saved here from Kiln Cloud. Approve it to use it.',
  library: 'Made from the Kiln Cloud version. Approve it in Library to use it.',
} as const;

export type GuideSettings = {
  updates: boolean; installs: boolean; removals: boolean; notifications: boolean; targetIds: string[];
};
export type GuideChoice = {
  itemId: string;
  /** Choose Core or specific machines for an approved local skill, receive a shared one, or skip it here. */
  action: 'core' | 'selected' | 'receive' | 'skip' | 'removeHere' | 'removeCore' | 'returnCore';
  deviceIds?: string[];
};
export type GuidePreviewInput = { version: number; setup: boolean; choices: GuideChoice[]; settings: GuideSettings };
/** Library scope changes have no installation targets or setup permissions. */
export type GuideBulkInput =
  | { action: 'core' | 'local'; itemIds: string[] }
  | { action: 'selected'; itemIds: string[]; deviceIds: string[]; version: number };
export type GuideScopeInput = { version: number; itemId: string; scope: 'core' | 'selected'; deviceIds: string[]; confirm: true };
/** What the person confirmed in a skill's own Publish review (`cloudSync.publishPreview`), which shows every file and finding. */
export type ReviewedPublish = { token: string; acknowledgeFindings: boolean };
export type GuideApprovalInput = {
  version: number; itemId: string; revision: string;
  /** 'receive': Kiln Cloud's current version, approved here. It installs here, and replaces a customization of it. */
  action: 'publish' | 'customize' | 'core' | 'selected' | 'local' | 'receive';
  deviceIds?: string[];
  /** Publish from that review. Without it, scripts, tool permissions and likely private details stop publication with `review: 'publish'`. */
  reviewed?: ReviewedPublish;
  /** 'receive' from the version's own review, which says that approving it installs it here. Only that confirms the install whatever
   * the machine that assigned or published it may do here; an approval in Library follows that machine's access. */
  installHere?: true;
  confirm: true;
};
/** A customization stays as it is, compared with this shared version: only a newer one needs comparing again. */
export type GuideKeepInput = { version: number; itemId: string; revision: string; confirm: true };
export type GuideAction = 'publish' | 'receive' | 'remove' | 'assign' | 'skip';
export type GuideStep = {
  itemId: string; title: string; action: GuideAction; revision: string | null; targetIds: string[];
  /** Non-empty when this step cannot be applied. */
  problem: string; detail: string;
  /**
   * Where a person settles it. 'publish': this machine's approved version is newer, or needs its own Publish review (every file
   * shown) to be shared. 'incoming': approve the Kiln Cloud version here from its own review (every file and change); sync then installs it.
   */
  review?: 'publish' | 'incoming';
  /** The other skill here that holds this one's folder name, when that is the problem. */
  holder?: string;
};
/** A change that isn't offered here, because this machine doesn't let the one it came from change it (machine-access.ts). */
export type GuideWithheld = { itemId: string; title: string; action: GuideAction; by: string };
export type GuideOutcome = { itemId: string; title: string; ok: boolean; detail: string; review?: GuideStep['review'] };
export type GuidePreview = {
  token: string; steps: GuideStep[]; rules: DistributionMap; settings: GuideSettings; expiresAt: number;
};
export type GuideBulkPreview = GuidePreview & Pick<GuideState, 'devices' | 'thisDeviceId' | 'version' | 'localOnly'> & {
  before: DistributionMap;
};
/** Only observed copies, keyed by skill and trusted machine. Absence says nothing about installation or removal. */
export type GuideReports = Record<string, { seq: number; devices: Record<string, 'current' | 'different' | 'attention'>; revisions?: Record<string, string[]> }>;
export type GuideState = {
  setup: 'unavailable' | 'offer' | 'later' | 'complete'; busy: boolean; problem: string; writeTrust: boolean;
  /** Set while a confirmed batch runs: transfers finished so far, out of the batch's total. */
  progress?: { done: number; total: number } | null;
  /** `hidden`: that machine doesn’t let this one see what is installed there. */
  devices: { id: string; label: string; online: boolean; hidden?: true }[]; thisDeviceId: string;
  settings: GuideSettings; version: number; rules: DistributionMap;
  reports?: GuideReports; readOnly?: boolean;
  pending: string[]; conflicts: string[]; localOnly: string[]; needsReview: GuideStep[]; withheld?: GuideWithheld[]; outcomes: GuideOutcome[];
};
export type GuideCalls = {
  'cloudGuide.state': [unknown, GuideState];
  'cloudGuide.defer': [unknown, GuideState];
  'cloudGuide.preview': [GuidePreviewInput, GuidePreview];
  'cloudGuide.bulkPreview': [GuideBulkInput, GuideBulkPreview];
  'cloudGuide.cancel': [{ token: string }, GuideState];
  'cloudGuide.apply': [{ token: string; confirm: true }, GuideState];
  'cloudGuide.dispatch': [{ version: number; confirm: true }, GuideState];
  'cloudGuide.scope': [GuideScopeInput, GuideState];
  'cloudGuide.afterApproval': [GuideApprovalInput, GuideState];
  'cloudGuide.keep': [GuideKeepInput, GuideState];
  'cloudGuide.refresh': [unknown, GuideState];
};

/** Main process only. One exact item per transfer. The ticket is opaque to GuidedSync and never sent to the renderer.
 * GuidedTransfer(deps: SyncDeps & {sync: CloudSync}) holds no user choices. Check guard before every side effect.
 * publish may also install locally, receive approves if needed then installs, remove only removes verified owned copies.
 */
export type TransferRequest = {
  itemId: string; action: 'publish' | 'receive' | 'remove'; revision: string; targetIds: string[];
  automatic: boolean; returnCore?: boolean; reviewed?: ReviewedPublish;
};
export type TransferTicket = { step: GuideStep; opaque: unknown };
export interface GuideTransfers {
  preview(request: TransferRequest, guard: () => void): Promise<TransferTicket>;
  /** The targets a previewed transfer will write, from the destinations it saw (apply checks they are unchanged first). */
  writes(ticket: TransferTicket): string[];
  /** A `batch` transfer leaves the per-skill rereads to its caller, which reads the library and its heads once afterwards.
   * `written` hears of each folder as it is written, so a transfer that stops partway still tells which ones changed. `reached`
   * hears of each just before its write is sent: if that call fails, the folder may have changed anyway. */
  apply(ticket: TransferTicket, guard: () => void, options?: { batch?: boolean; reached?: (targetId: string) => void; written?: (targetId: string) => void }): Promise<GuideOutcome>;
}
export type { DistributionMap, DistributionRule };
