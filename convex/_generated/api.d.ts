/* eslint-disable */
/**
 * Generated `api` utility.
 *
 * THIS CODE IS AUTOMATICALLY GENERATED.
 *
 * To regenerate, run `npx convex dev`.
 * @module
 */

import type * as access from "../access.js";
import type * as account from "../account.js";
import type * as billing from "../billing.js";
import type * as billingTables from "../billingTables.js";
import type * as crons from "../crons.js";
import type * as devices from "../devices.js";
import type * as distribution from "../distribution.js";
import type * as enrollment from "../enrollment.js";
import type * as http from "../http.js";
import type * as inventories from "../inventories.js";
import type * as lib_access from "../lib/access.js";
import type * as lib_accessConfig from "../lib/accessConfig.js";
import type * as lib_clerk from "../lib/clerk.js";
import type * as lib_distributionTables from "../lib/distributionTables.js";
import type * as lib_entitlementPolicy from "../lib/entitlementPolicy.js";
import type * as lib_entitlements from "../lib/entitlements.js";
import type * as lib_history from "../lib/history.js";
import type * as lib_jwt from "../lib/jwt.js";
import type * as lib_lifecycleTables from "../lib/lifecycleTables.js";
import type * as lib_policy from "../lib/policy.js";
import type * as lib_preferenceTables from "../lib/preferenceTables.js";
import type * as lib_provider from "../lib/provider.js";
import type * as lib_recoveryTables from "../lib/recoveryTables.js";
import type * as lib_releaseTables from "../lib/releaseTables.js";
import type * as lib_requestTables from "../lib/requestTables.js";
import type * as lib_requests from "../lib/requests.js";
import type * as lib_retention from "../lib/retention.js";
import type * as lib_shareKeys from "../lib/shareKeys.js";
import type * as lib_shareTables from "../lib/shareTables.js";
import type * as lifecycle from "../lifecycle.js";
import type * as maintenance from "../maintenance.js";
import type * as operations from "../operations.js";
import type * as preferences from "../preferences.js";
import type * as recovery from "../recovery.js";
import type * as releaseHttp from "../releaseHttp.js";
import type * as releaseMaintenance from "../releaseMaintenance.js";
import type * as releases from "../releases.js";
import type * as requestMaintenance from "../requestMaintenance.js";
import type * as requests from "../requests.js";
import type * as sessions from "../sessions.js";
import type * as shareEmail from "../shareEmail.js";
import type * as shareHttp from "../shareHttp.js";
import type * as shareMaintenance from "../shareMaintenance.js";
import type * as shares from "../shares.js";

import type {
  ApiFromModules,
  FilterApi,
  FunctionReference,
} from "convex/server";

declare const fullApi: ApiFromModules<{
  access: typeof access;
  account: typeof account;
  billing: typeof billing;
  billingTables: typeof billingTables;
  crons: typeof crons;
  devices: typeof devices;
  distribution: typeof distribution;
  enrollment: typeof enrollment;
  http: typeof http;
  inventories: typeof inventories;
  "lib/access": typeof lib_access;
  "lib/accessConfig": typeof lib_accessConfig;
  "lib/clerk": typeof lib_clerk;
  "lib/distributionTables": typeof lib_distributionTables;
  "lib/entitlementPolicy": typeof lib_entitlementPolicy;
  "lib/entitlements": typeof lib_entitlements;
  "lib/history": typeof lib_history;
  "lib/jwt": typeof lib_jwt;
  "lib/lifecycleTables": typeof lib_lifecycleTables;
  "lib/policy": typeof lib_policy;
  "lib/preferenceTables": typeof lib_preferenceTables;
  "lib/provider": typeof lib_provider;
  "lib/recoveryTables": typeof lib_recoveryTables;
  "lib/releaseTables": typeof lib_releaseTables;
  "lib/requestTables": typeof lib_requestTables;
  "lib/requests": typeof lib_requests;
  "lib/retention": typeof lib_retention;
  "lib/shareKeys": typeof lib_shareKeys;
  "lib/shareTables": typeof lib_shareTables;
  lifecycle: typeof lifecycle;
  maintenance: typeof maintenance;
  operations: typeof operations;
  preferences: typeof preferences;
  recovery: typeof recovery;
  releaseHttp: typeof releaseHttp;
  releaseMaintenance: typeof releaseMaintenance;
  releases: typeof releases;
  requestMaintenance: typeof requestMaintenance;
  requests: typeof requests;
  sessions: typeof sessions;
  shareEmail: typeof shareEmail;
  shareHttp: typeof shareHttp;
  shareMaintenance: typeof shareMaintenance;
  shares: typeof shares;
}>;

/**
 * A utility for referencing Convex functions in your app's public API.
 *
 * Usage:
 * ```js
 * const myFunctionReference = api.myModule.myFunction;
 * ```
 */
export declare const api: FilterApi<
  typeof fullApi,
  FunctionReference<any, "public">
>;

/**
 * A utility for referencing Convex functions in your app's internal API.
 *
 * Usage:
 * ```js
 * const myFunctionReference = internal.myModule.myFunction;
 * ```
 */
export declare const internal: FilterApi<
  typeof fullApi,
  FunctionReference<any, "internal">
>;

export declare const components: {};
