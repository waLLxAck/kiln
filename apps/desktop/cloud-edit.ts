import type { AgentService } from '../../packages/agent/service';
import type { Router } from '../../packages/domain/router';
import { digest } from '../../packages/storage/files';

/**
 * Accepts an edited version a What changed? answer built while comparing with Kiln Cloud. When it is about exactly the two versions the
 * main process verified and leaves the bundled files alone, it is saved as a reviewed merge (CloudLocal.conflictDraft), which records
 * the Cloud version it took into account. Otherwise it is an ordinary draft, as for an installed copy, and claims nothing about Cloud.
 */
export function acceptCloudEdit(agent: AgentService, router: Router, input: { id: string; summary: string; fingerprint: string; draft: { expect: string; bundle: { item: string; authoring: { files: Record<string, string> } } } }) {
  const { id, summary, fingerprint, draft } = input, job = agent.job({ id });
  const reviewed = job.compare?.targetId === 'cloud' && job.itemId === draft.bundle.item && job.revision === draft.expect && job.compare.fingerprint === fingerprint;
  return agent.compareAccept({ id, summary }, (edited, { itemId, revision }) => reviewed && digest(edited.files) === digest(draft.bundle.authoring.files)
    ? router.cloudLocal.conflictDraft({ ...draft, content: edited.content, summary: edited.summary })
    : router.wb.update({ id: itemId, expect: revision, summary: edited.summary, value: { ...router.wb.authoring(itemId), content: edited.content, files: edited.files } }));
}
