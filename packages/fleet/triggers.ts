/**
 * Calls that change what this machine has installed or how it compares: each schedules a Git machine report once reporting has
 * started (packages/domain/router.ts), and a fresh Kiln Cloud inventory when sharing is on (apps/desktop/main.ts). A module of
 * its own so the main process can use it without loading the router.
 */
export const reportTriggers = new Set(['skills.invocation', 'skills.install', 'skills.remove', 'skills.removeAllLocal', 'skills.update', 'skills.updateOutdated', 'deploy.apply', 'deploy.rollback', 'deploy.uninstall', 'deploy.recover', 'deploy.keepCopy', 'deploy.approveKept', 'projects.install', 'projects.forget', 'targets.enroll', 'targets.prepareDestinations', 'targets.remove', 'approvals.approve', 'approvals.unapprove', 'items.purge', 'items.restore', 'items.consolidate', 'items.unconsolidate', 'cloudLocal.keepDraft', 'cloudLocal.approve', 'cloudLocal.applyInstall', 'cloudLocal.rollback', 'cloudLocal.remoteApply', 'cloudLocal.remoteStatus']);
