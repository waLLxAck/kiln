/** Stable account-site API. Community grants access only through explicit server configuration. */
import { query } from './_generated/server';
import { configuredStatus } from './access';
import { humanIdentity } from './lib/access';

export const status = query({
  args: {},
  handler: async ctx => configuredStatus(ctx, (await humanIdentity(ctx)).tokenIdentifier),
});
