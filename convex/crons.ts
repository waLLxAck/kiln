import { cronJobs } from 'convex/server';
import { internal } from './_generated/api';

const crons = cronJobs();
// Often enough that expired requests and counters go within minutes; a run with nothing to delete is a few index reads.
crons.interval('sweep expired cloud records', { minutes: 5 }, internal.maintenance.sweep, {});
// Abandoned release uploads, deleted releases and orphaned part files (releaseMaintenance.ts).
crons.interval('sweep cloud releases', { minutes: 5 }, internal.releaseMaintenance.sweep, {});
// Guest share links: abandoned uploads, expired parts, old records, codes, grants and orphaned files (shareMaintenance.ts).
crons.interval('sweep cloud share links', { minutes: 5 }, internal.shareMaintenance.sweep, {});
// Hosted-data clean-up: lost job runs, retention after the export window, old finished jobs (lifecycle.ts `tick`).
crons.interval('cloud data lifecycle', { minutes: 5 }, internal.lifecycle.tick, {});
// Remote requests: expired requests, lapsed leases and grants, old records (requestMaintenance.ts). Requests live minutes, so often.
crons.interval('sweep cloud remote requests', { minutes: 1 }, internal.requestMaintenance.sweep, {});
export default crons;
