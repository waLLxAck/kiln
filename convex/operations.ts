/**
 * Operating Kiln Cloud. Internal functions only. Run them from the
 * Convex dashboard or with `npx convex run`, never from a client.
 *
 * Switches (each independent, effective at the next call, no deploy):
 *
 *   npx convex run operations:pause '{"switch":"uploads","note":"storage incident"}'
 *   npx convex run operations:resume '{"switch":"uploads"}'
 *   npx convex run operations:controls
 *
 * - `uploads`: no new hosted bytes (releases, guest links, inventories). Reading, exporting, revoking and deleting go on.
 * - `commands`: no remote requests, sent or run.
 * - `enrollment`: no new machines (launch control: a closed beta, an incident).
 *
 * Resuming moves that switch's epoch: work started before it (an upload, an approval) can't complete, so nothing queued during a
 * pause slips through afterwards (lib/policy.ts).
 */
import { v } from 'convex/values';
import { internalMutation, internalQuery } from './_generated/server';
import { switchValidator } from './lib/lifecycleTables';
import { SWITCHES, deploymentPaused, switchRow } from './lib/policy';
import { billingMode, freeDevelopment } from './lib/accessConfig';

export const pause = internalMutation({
  args: { switch: switchValidator, note: v.optional(v.string()) },
  handler: async (ctx, args) => {
    const row = await switchRow(ctx, args.switch), now = Date.now(), note = args.note?.slice(0, 200) ?? null;
    if (row) await ctx.db.patch(row._id, { paused: true, note, changedAt: now });
    else await ctx.db.insert('operatorControls', { name: args.switch, paused: true, note, changedAt: now, resumedAt: null });
    console.warn(JSON.stringify({ event: 'operations.paused', switch: args.switch }));
    return { switch: args.switch, paused: true };
  },
});

export const resume = internalMutation({
  args: { switch: switchValidator },
  handler: async (ctx, args) => {
    const row = await switchRow(ctx, args.switch), now = Date.now();
    if (deploymentPaused(args.switch)) return { switch: args.switch, paused: true, changed: false };
    if (!row?.paused) return { switch: args.switch, paused: false, changed: false };
    await ctx.db.patch(row._id, { paused: false, changedAt: now, resumedAt: now });
    console.warn(JSON.stringify({ event: 'operations.resumed', switch: args.switch }));
    return { switch: args.switch, paused: false, changed: true };
  },
});

export const controls = internalQuery({
  args: {},
  handler: async ctx => {
    const out = [];
    for (const name of SWITCHES) {
      const row = await switchRow(ctx, name);
      out.push({ switch: name, paused: deploymentPaused(name) || Boolean(row?.paused), note: row?.note ?? null, changedAt: row?.changedAt ?? null, resumedAt: row?.resumedAt ?? null });
    }
    return { controls: out, billing: { mode: billingMode(), checkout: false, manage: false, development: freeDevelopment() } };
  },
});
