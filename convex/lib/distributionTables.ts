import { defineTable } from 'convex/server';
import { v } from 'convex/values';

export const distributionWrite = v.object({
  protocol: v.number(), accountId: v.string(), libraryId: v.string(), libraryFrom: v.number(),
  keyGeneration: v.number(), by: v.string(), uploadsSince: v.number(), version: v.number(),
  previous: v.union(v.string(), v.null()), value: v.string(), keyCheck: v.string(),
});

export const distributionTables = {
  /** One row even when the new map is empty. Deleting it would make old writes replayable. */
  distributions: defineTable({
    accountId: v.id('accounts'),
    author: v.id('devices'),
    write: distributionWrite,
    signature: v.string(),
    sealed: v.string(),
    keys: v.array(v.object({ keyGeneration: v.number(), by: v.id('devices'), wrapped: v.string(), signature: v.string() })),
  }).index('by_library', ['accountId', 'write.libraryFrom', 'write.libraryId']),
};
