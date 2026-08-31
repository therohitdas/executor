import {
  Context,
  definePlugin,
  definePluginStorageCollection,
  Effect,
  HttpApiBuilder,
  isValidPattern,
  matchPattern,
  Schema,
  type EffectivePolicy,
  type Owner,
  type PluginCtx,
  type PluginStorageFacade,
  type PluginStorageCollectionFacade,
  type StorageFailure,
  type ToolPolicyAction,
  type ToolPolicyProvider,
  type ToolPolicyProviderRule,
} from "@executor-js/sdk/core";
import { addGroup, capture } from "@executor-js/api";
import { generateKeyBetween } from "fractional-indexing";

import { ToolkitError, ToolkitInvocationDeniedError, ToolkitsApi } from "./shared";

const ToolkitRecord = Schema.Struct({
  id: Schema.String,
  slug: Schema.String,
  name: Schema.String,
  createdBy: Schema.optional(Schema.String),
  createdAt: Schema.Number,
  updatedAt: Schema.Number,
});
type ToolkitRecord = typeof ToolkitRecord.Type;

const ToolkitPolicyRecord = Schema.Struct({
  id: Schema.String,
  toolkitId: Schema.String,
  pattern: Schema.String,
  action: Schema.Literals(["approve", "require_approval", "block"]),
  position: Schema.String,
  createdAt: Schema.Number,
  updatedAt: Schema.Number,
});
type ToolkitPolicyRecord = typeof ToolkitPolicyRecord.Type;

const ToolkitConnectionRecord = Schema.Struct({
  id: Schema.String,
  toolkitId: Schema.String,
  pattern: Schema.String,
  position: Schema.String,
  createdAt: Schema.Number,
  updatedAt: Schema.Number,
});
type ToolkitConnectionRecord = typeof ToolkitConnectionRecord.Type;

const ToolkitGroupRecord = Schema.Struct({
  id: Schema.String,
  name: Schema.String,
  memberIds: Schema.Array(Schema.String),
  createdAt: Schema.Number,
  updatedAt: Schema.Number,
});
type ToolkitGroupRecord = typeof ToolkitGroupRecord.Type;

const ToolkitGrantRecord = Schema.Struct({
  id: Schema.String,
  toolkitId: Schema.String,
  groupId: Schema.String,
  callsPerMinute: Schema.NullOr(Schema.Number),
  callsPerDay: Schema.NullOr(Schema.Number),
  callsPerMonth: Schema.NullOr(Schema.Number),
  createdAt: Schema.Number,
  updatedAt: Schema.Number,
});
type ToolkitGrantRecord = typeof ToolkitGrantRecord.Type;

const ToolkitUsageRecord = Schema.Struct({
  id: Schema.String,
  toolkitId: Schema.String,
  subjectId: Schema.String,
  period: Schema.Literals(["minute", "day", "month"]),
  windowStart: Schema.Number,
  count: Schema.Number,
  updatedAt: Schema.Number,
});
type ToolkitUsageRecord = typeof ToolkitUsageRecord.Type;

const toolkitsCollection = definePluginStorageCollection("toolkits", ToolkitRecord, {
  indexes: ["slug", "name", "updatedAt"],
});

const toolkitPoliciesCollection = definePluginStorageCollection(
  "toolkitPolicies",
  ToolkitPolicyRecord,
  {
    indexes: ["toolkitId", "pattern", "position", ["toolkitId", "position"]],
  },
);

const toolkitConnectionsCollection = definePluginStorageCollection(
  "toolkitConnections",
  ToolkitConnectionRecord,
  {
    indexes: ["toolkitId", "pattern", "position", ["toolkitId", "position"]],
  },
);

const toolkitGroupsCollection = definePluginStorageCollection("toolkitGroups", ToolkitGroupRecord, {
  indexes: ["name", "updatedAt"],
});

const toolkitGrantsCollection = definePluginStorageCollection("toolkitGrants", ToolkitGrantRecord, {
  indexes: ["toolkitId", "groupId", ["toolkitId", "groupId"]],
});

const toolkitUsageCollection = definePluginStorageCollection("toolkitUsage", ToolkitUsageRecord, {
  indexes: ["toolkitId", "subjectId", "period", "windowStart", ["toolkitId", "subjectId"]],
});

type ToolkitStorage = {
  readonly toolkits: PluginStorageCollectionFacade<typeof toolkitsCollection>;
  readonly policies: PluginStorageCollectionFacade<typeof toolkitPoliciesCollection>;
  readonly connections: PluginStorageCollectionFacade<typeof toolkitConnectionsCollection>;
  readonly groups: PluginStorageCollectionFacade<typeof toolkitGroupsCollection>;
  readonly grants: PluginStorageCollectionFacade<typeof toolkitGrantsCollection>;
  readonly usage: PluginStorageCollectionFacade<typeof toolkitUsageCollection>;
};

export interface ToolkitsPluginOptions {
  /** When set, this executor instance enforces only the named toolkit's rules. */
  readonly activeToolkitSlug?: string;
}

const newId = (prefix: string): string =>
  `${prefix}_${Math.random().toString(36).slice(2)}${Date.now().toString(36)}`;

const slugPattern = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;

const slugify = (name: string): string =>
  name
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 63);

const normalizeSlugEffect = (input: {
  readonly name: string;
  readonly slug?: string;
}): Effect.Effect<string, ToolkitError> => {
  const slug = (input.slug ?? slugify(input.name)).trim().toLowerCase();
  if (!slugPattern.test(slug)) {
    return Effect.fail(
      new ToolkitError({
        message:
          "Toolkit slug must be 1-63 lowercase letters, numbers, or hyphens, and cannot start or end with a hyphen.",
      }),
    );
  }
  return Effect.succeed(slug);
};

const fail = (message: string): Effect.Effect<never, ToolkitError> =>
  Effect.fail(new ToolkitError({ message }));

const validatePolicyPattern = (pattern: string): Effect.Effect<void, ToolkitError> =>
  isValidPattern(pattern)
    ? Effect.void
    : Effect.fail(
        new ToolkitError({
          message: `Invalid toolkit policy pattern: ${pattern}`,
        }),
      );

const comparePositioned = (
  a: Pick<ToolkitPolicyRecord, "id" | "position">,
  b: Pick<ToolkitPolicyRecord, "id" | "position">,
): number => {
  if (a.position < b.position) return -1;
  if (a.position > b.position) return 1;
  return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
};

const blockedPolicy = (pattern = "*"): EffectivePolicy => ({
  action: "block",
  source: "user",
  pattern,
});

const pluginDefaultPolicy = (defaultRequiresApproval: boolean | undefined): EffectivePolicy =>
  defaultRequiresApproval
    ? { action: "require_approval", source: "plugin-default" }
    : { action: "approve", source: "plugin-default" };

const isLegacyConnectionPolicy = (policy: ToolkitPolicyRecord): boolean => {
  if (policy.action !== "approve") return false;
  const parts = policy.pattern.split(".");
  return parts.at(-1) === "*" && (parts.length === 3 || parts.length === 4);
};

const resolveToolkitPolicy = (
  toolId: string,
  connections: readonly ToolkitConnectionRecord[],
  policies: readonly ToolkitPolicyRecord[],
  defaultRequiresApproval?: boolean,
): EffectivePolicy => {
  const legacyPolicyIds = legacyConnectionPolicyIds(policies, connections);
  const connected =
    connections.some((connection) => matchPattern(connection.pattern, toolId)) ||
    policies.some(
      (policy) => legacyPolicyIds.has(policy.id) && matchPattern(policy.pattern, toolId),
    );
  if (!connected) return blockedPolicy();

  for (const policy of [...policies].sort(comparePositioned)) {
    if (legacyPolicyIds.has(policy.id)) continue;
    if (!matchPattern(policy.pattern, toolId)) continue;
    return {
      action: policy.action,
      source: "user",
      pattern: policy.pattern,
      policyId: policy.id,
    };
  }
  return pluginDefaultPolicy(defaultRequiresApproval);
};

const legacyConnectionPolicyIds = (
  policies: readonly ToolkitPolicyRecord[],
  connections: readonly ToolkitConnectionRecord[],
): ReadonlySet<string> => {
  return new Set(
    policies
      .filter(
        (policy) =>
          isLegacyConnectionPolicy(policy) &&
          !connections.some((connection) => matchPattern(policy.pattern, connection.pattern)),
      )
      .map((policy) => policy.id),
  );
};

const isPersonalDynamicToolId = (toolId: string): boolean => toolId.split(".")[1] === "user";

const toolkitToResponse = (
  entry: { readonly owner: Owner; readonly data: ToolkitRecord },
  options: { readonly restricted: boolean; readonly canUse: boolean },
) => ({
  id: entry.data.id,
  owner: entry.owner,
  slug: entry.data.slug,
  name: entry.data.name,
  createdAt: entry.data.createdAt,
  updatedAt: entry.data.updatedAt,
  accessMode:
    entry.owner === "user"
      ? ("personal" as const)
      : options.restricted
        ? ("restricted" as const)
        : ("workspace" as const),
  canUse: options.canUse,
});

const policyToResponse = (policy: ToolkitPolicyRecord) => ({
  id: policy.id,
  toolkitId: policy.toolkitId,
  pattern: policy.pattern,
  action: policy.action,
  position: policy.position,
  createdAt: policy.createdAt,
  updatedAt: policy.updatedAt,
});

const connectionToResponse = (connection: ToolkitConnectionRecord) => ({
  id: connection.id,
  toolkitId: connection.toolkitId,
  pattern: connection.pattern,
  position: connection.position,
  createdAt: connection.createdAt,
  updatedAt: connection.updatedAt,
});

const groupToResponse = (group: ToolkitGroupRecord) => ({
  id: group.id,
  name: group.name,
  memberIds: group.memberIds,
  createdAt: group.createdAt,
  updatedAt: group.updatedAt,
});

const grantToResponse = (grant: ToolkitGrantRecord) => ({
  id: grant.id,
  toolkitId: grant.toolkitId,
  groupId: grant.groupId,
  callsPerMinute: grant.callsPerMinute,
  callsPerDay: grant.callsPerDay,
  callsPerMonth: grant.callsPerMonth,
  createdAt: grant.createdAt,
  updatedAt: grant.updatedAt,
});

const makeToolkitStorage = (pluginStorage: PluginStorageFacade): ToolkitStorage => ({
  toolkits: pluginStorage.collection(toolkitsCollection),
  policies: pluginStorage.collection(toolkitPoliciesCollection),
  connections: pluginStorage.collection(toolkitConnectionsCollection),
  groups: pluginStorage.collection(toolkitGroupsCollection),
  grants: pluginStorage.collection(toolkitGrantsCollection),
  usage: pluginStorage.collection(toolkitUsageCollection),
});

const makeToolkitsExtension = (ctx: PluginCtx<ToolkitStorage>) => {
  const storage = ctx.storage;
  const subjectId = ctx.owner.subject === null ? null : String(ctx.owner.subject);

  const listGroupsForRecord = () =>
    storage.groups
      .query({ orderBy: [{ field: "name" }] })
      .pipe(Effect.map((entries) => entries.map((entry) => entry.data)));

  const listGrantsForRecord = (toolkitId: string) =>
    storage.grants
      .query({ where: { toolkitId } })
      .pipe(Effect.map((entries) => entries.map((entry) => entry.data)));

  const groupIdsForSubject = (
    groups: readonly ToolkitGroupRecord[],
    subject: string | null,
  ): ReadonlySet<string> =>
    new Set(
      subject === null
        ? []
        : groups.filter((group) => group.memberIds.includes(subject)).map((group) => group.id),
    );

  const toolkitAccess = (
    entry: { readonly owner: Owner; readonly data: ToolkitRecord },
    grants: readonly ToolkitGrantRecord[],
    memberGroupIds: ReadonlySet<string>,
  ) => {
    if (entry.owner === "user") return { restricted: false, canUse: true, canManage: true };
    if (grants.length === 0) return { restricted: false, canUse: true, canManage: true };
    const canUse = grants.some((grant) => memberGroupIds.has(grant.groupId));
    const canManage =
      canUse ||
      subjectId === null ||
      (entry.data.createdBy !== undefined && entry.data.createdBy === subjectId);
    return { restricted: true, canUse, canManage };
  };

  const list = () =>
    Effect.gen(function* () {
      const [entries, groups, grants] = yield* Effect.all([
        storage.toolkits.query({ orderBy: [{ field: "name" }] }),
        listGroupsForRecord(),
        storage.grants.query().pipe(Effect.map((rows) => rows.map((row) => row.data))),
      ]);
      const memberGroupIds = groupIdsForSubject(groups, subjectId);
      return entries
        .map((entry) => {
          const toolkitGrants = grants.filter((grant) => grant.toolkitId === entry.data.id);
          const access = toolkitAccess(entry, toolkitGrants, memberGroupIds);
          return access.canManage
            ? toolkitToResponse(entry, {
                restricted: access.restricted,
                canUse: access.canUse,
              })
            : null;
        })
        .filter((entry) => entry !== null)
        .sort(
          (a, b) =>
            (a.owner === b.owner ? 0 : a.owner === "org" ? -1 : 1) ||
            a.name.localeCompare(b.name) ||
            a.slug.localeCompare(b.slug),
        );
    });

  const getEntry = (toolkitId: string) => storage.toolkits.get({ key: toolkitId });

  const getBySlugEntry = (slug: string) =>
    storage.toolkits
      .query({ where: { slug } })
      .pipe(
        Effect.map(
          (entries) => entries.find((entry) => entry.owner === "org") ?? entries[0] ?? null,
        ),
      );

  const requireToolkit = (toolkitId: string) =>
    getEntry(toolkitId).pipe(
      Effect.flatMap((entry) => (entry ? Effect.succeed(entry) : fail("Toolkit not found."))),
    );

  const assertSlugAvailable = (slug: string, ignoreToolkitId?: string) =>
    storage.toolkits.query({ where: { slug } }).pipe(
      Effect.flatMap((entries) => {
        const collision = entries.find((entry) => entry.data.id !== ignoreToolkitId);
        return collision ? fail(`Toolkit slug "${slug}" is already in use.`) : Effect.void;
      }),
    );

  const listPoliciesForRecord = (toolkitId: string) =>
    storage.policies
      .query({ where: { toolkitId } })
      .pipe(Effect.map((entries) => entries.map((entry) => entry.data).sort(comparePositioned)));

  const listConnectionsForRecord = (toolkitId: string) =>
    storage.connections
      .query({ where: { toolkitId } })
      .pipe(Effect.map((entries) => entries.map((entry) => entry.data).sort(comparePositioned)));

  const listUsageForRecord = (toolkitId: string) =>
    storage.usage
      .query({ where: { toolkitId } })
      .pipe(Effect.map((entries) => entries.map((entry) => entry.data)));

  const requirePolicy = (toolkitId: string, policyId: string, owner: Owner) =>
    storage.policies
      .getForOwner({ owner, key: policyId })
      .pipe(
        Effect.flatMap((entry) =>
          entry && entry.data.toolkitId === toolkitId
            ? Effect.succeed(entry)
            : fail("Toolkit policy not found."),
        ),
      );

  const requireConnection = (toolkitId: string, connectionId: string, owner: Owner) =>
    storage.connections
      .getForOwner({ owner, key: connectionId })
      .pipe(
        Effect.flatMap((entry) =>
          entry && entry.data.toolkitId === toolkitId
            ? Effect.succeed(entry)
            : fail("Toolkit connection not found."),
        ),
      );

  const create = (input: {
    readonly owner: Owner;
    readonly name: string;
    readonly slug?: string;
  }) =>
    Effect.gen(function* () {
      const name = input.name.trim();
      if (!name) return yield* fail("Toolkit name is required.");
      const slug = yield* normalizeSlugEffect({ name, slug: input.slug });
      yield* assertSlugAvailable(slug);
      const now = Date.now();
      const id = newId("tk");
      const entry = yield* storage.toolkits.put({
        owner: input.owner,
        key: id,
        data: {
          id,
          slug,
          name,
          ...(subjectId === null ? {} : { createdBy: subjectId }),
          createdAt: now,
          updatedAt: now,
        },
      });
      return toolkitToResponse(entry, { restricted: false, canUse: true });
    });

  const update = (toolkitId: string, input: { readonly name?: string; readonly slug?: string }) =>
    Effect.gen(function* () {
      const existing = yield* requireToolkit(toolkitId);
      const name = input.name === undefined ? existing.data.name : input.name.trim();
      if (!name) return yield* fail("Toolkit name is required.");
      const slug =
        input.slug === undefined
          ? existing.data.slug
          : yield* normalizeSlugEffect({ name, slug: input.slug });
      yield* assertSlugAvailable(slug, toolkitId);
      const entry = yield* storage.toolkits.put({
        owner: existing.owner,
        key: toolkitId,
        data: { ...existing.data, name, slug, updatedAt: Date.now() },
      });
      const grants = yield* listGrantsForRecord(toolkitId);
      const groups = yield* listGroupsForRecord();
      const access = toolkitAccess(entry, grants, groupIdsForSubject(groups, subjectId));
      return toolkitToResponse(entry, { restricted: access.restricted, canUse: access.canUse });
    });

  const remove = (toolkitId: string) =>
    Effect.gen(function* () {
      const toolkit = yield* requireToolkit(toolkitId);
      const policies = yield* listPoliciesForRecord(toolkitId);
      const connections = yield* listConnectionsForRecord(toolkitId);
      const grants = yield* listGrantsForRecord(toolkitId);
      const usage = yield* listUsageForRecord(toolkitId);
      yield* ctx.pluginStorage.removeMany({
        owner: toolkit.owner,
        entries: [
          { collection: toolkitsCollection.name, key: toolkitId },
          ...policies.map((policy) => ({
            collection: toolkitPoliciesCollection.name,
            key: policy.id,
          })),
          ...connections.map((connection) => ({
            collection: toolkitConnectionsCollection.name,
            key: connection.id,
          })),
          ...grants.map((grant) => ({
            collection: toolkitGrantsCollection.name,
            key: grant.id,
          })),
          ...usage.map((row) => ({
            collection: toolkitUsageCollection.name,
            key: row.id,
          })),
        ],
      });
    });

  const listPolicies = (toolkitId: string) =>
    requireToolkit(toolkitId).pipe(Effect.flatMap(() => listPoliciesForRecord(toolkitId)));

  const createPolicy = (
    toolkitId: string,
    input: {
      readonly pattern: string;
      readonly action: ToolPolicyAction;
      readonly position?: string;
    },
  ) =>
    Effect.gen(function* () {
      yield* validatePolicyPattern(input.pattern);
      const toolkit = yield* requireToolkit(toolkitId);
      const existing = yield* listPoliciesForRecord(toolkitId);
      const minPosition = existing
        .map((row) => row.position)
        .sort()
        .at(0);
      const now = Date.now();
      const id = newId("tkpol");
      const entry = yield* storage.policies.put({
        owner: toolkit.owner,
        key: id,
        data: {
          id,
          toolkitId,
          pattern: input.pattern,
          action: input.action,
          position: input.position ?? generateKeyBetween(null, minPosition ?? null),
          createdAt: now,
          updatedAt: now,
        },
      });
      return policyToResponse(entry.data);
    });

  const updatePolicy = (
    toolkitId: string,
    policyId: string,
    input: {
      readonly pattern?: string;
      readonly action?: ToolPolicyAction;
      readonly position?: string;
    },
  ) =>
    Effect.gen(function* () {
      if (input.pattern !== undefined) yield* validatePolicyPattern(input.pattern);
      const toolkit = yield* requireToolkit(toolkitId);
      const existing = yield* requirePolicy(toolkitId, policyId, toolkit.owner);
      const entry = yield* storage.policies.put({
        owner: toolkit.owner,
        key: policyId,
        data: {
          ...existing.data,
          ...(input.pattern !== undefined ? { pattern: input.pattern } : {}),
          ...(input.action !== undefined ? { action: input.action } : {}),
          ...(input.position !== undefined ? { position: input.position } : {}),
          updatedAt: Date.now(),
        },
      });
      return policyToResponse(entry.data);
    });

  const removePolicy = (toolkitId: string, policyId: string) =>
    Effect.gen(function* () {
      const toolkit = yield* requireToolkit(toolkitId);
      yield* requirePolicy(toolkitId, policyId, toolkit.owner);
      yield* storage.policies.remove({ owner: toolkit.owner, key: policyId });
    });

  const listConnections = (toolkitId: string) =>
    requireToolkit(toolkitId).pipe(Effect.flatMap(() => listConnectionsForRecord(toolkitId)));

  const createConnection = (
    toolkitId: string,
    input: {
      readonly pattern: string;
      readonly position?: string;
    },
  ) =>
    Effect.gen(function* () {
      yield* validatePolicyPattern(input.pattern);
      const toolkit = yield* requireToolkit(toolkitId);
      const existing = yield* listConnectionsForRecord(toolkitId);
      const duplicate = existing.find((connection) => connection.pattern === input.pattern);
      if (duplicate) return connectionToResponse(duplicate);
      const minPosition = existing
        .map((row) => row.position)
        .sort()
        .at(0);
      const now = Date.now();
      const id = newId("tkconn");
      const entry = yield* storage.connections.put({
        owner: toolkit.owner,
        key: id,
        data: {
          id,
          toolkitId,
          pattern: input.pattern,
          position: input.position ?? generateKeyBetween(null, minPosition ?? null),
          createdAt: now,
          updatedAt: now,
        },
      });
      return connectionToResponse(entry.data);
    });

  const removeConnection = (toolkitId: string, connectionId: string) =>
    Effect.gen(function* () {
      const toolkit = yield* requireToolkit(toolkitId);
      yield* requireConnection(toolkitId, connectionId, toolkit.owner);
      yield* storage.connections.remove({ owner: toolkit.owner, key: connectionId });
    });

  const normalizeMemberIds = (memberIds: readonly string[]): readonly string[] =>
    [...new Set(memberIds.map((memberId) => memberId.trim()).filter(Boolean))].sort();

  const normalizeLimit = (
    value: number | null | undefined,
    label: string,
  ): Effect.Effect<number | null, ToolkitError> => {
    if (value === undefined || value === null) return Effect.succeed(null);
    return Number.isSafeInteger(value) && value >= 0
      ? Effect.succeed(value)
      : fail(`${label} must be a whole number greater than or equal to zero, or unlimited.`);
  };

  const requireGroup = (groupId: string) =>
    storage.groups
      .getForOwner({ owner: "org", key: groupId })
      .pipe(Effect.flatMap((entry) => (entry ? Effect.succeed(entry) : fail("Group not found."))));

  const requireGrant = (toolkitId: string, grantId: string) =>
    storage.grants
      .getForOwner({ owner: "org", key: grantId })
      .pipe(
        Effect.flatMap((entry) =>
          entry && entry.data.toolkitId === toolkitId
            ? Effect.succeed(entry)
            : fail("Toolkit grant not found."),
        ),
      );

  const listGroups = () =>
    listGroupsForRecord().pipe(
      Effect.map((groups) =>
        groups
          .map(groupToResponse)
          .sort((a, b) => a.name.localeCompare(b.name) || a.id.localeCompare(b.id)),
      ),
    );

  const createGroup = (input: { readonly name: string; readonly memberIds: readonly string[] }) =>
    Effect.gen(function* () {
      const name = input.name.trim();
      if (!name) return yield* fail("Group name is required.");
      const now = Date.now();
      const id = newId("tkgrp");
      const entry = yield* storage.groups.put({
        owner: "org",
        key: id,
        data: {
          id,
          name,
          memberIds: normalizeMemberIds(input.memberIds),
          createdAt: now,
          updatedAt: now,
        },
      });
      return groupToResponse(entry.data);
    });

  const updateGroup = (
    groupId: string,
    input: { readonly name?: string; readonly memberIds?: readonly string[] },
  ) =>
    Effect.gen(function* () {
      const existing = yield* requireGroup(groupId);
      const name = input.name === undefined ? existing.data.name : input.name.trim();
      if (!name) return yield* fail("Group name is required.");
      const entry = yield* storage.groups.put({
        owner: "org",
        key: groupId,
        data: {
          ...existing.data,
          name,
          ...(input.memberIds === undefined
            ? {}
            : { memberIds: normalizeMemberIds(input.memberIds) }),
          updatedAt: Date.now(),
        },
      });
      return groupToResponse(entry.data);
    });

  const removeGroup = (groupId: string) =>
    Effect.gen(function* () {
      yield* requireGroup(groupId);
      const grants = yield* storage.grants
        .query({ where: { groupId } })
        .pipe(Effect.map((entries) => entries.map((entry) => entry.data)));
      yield* ctx.pluginStorage.removeMany({
        owner: "org",
        entries: [
          { collection: toolkitGroupsCollection.name, key: groupId },
          ...grants.map((grant) => ({ collection: toolkitGrantsCollection.name, key: grant.id })),
        ],
      });
    });

  const listGrants = (toolkitId: string) =>
    requireToolkit(toolkitId).pipe(
      Effect.flatMap(() => listGrantsForRecord(toolkitId)),
      Effect.map((grants) =>
        grants
          .map(grantToResponse)
          .sort((a, b) => a.createdAt - b.createdAt || a.id.localeCompare(b.id)),
      ),
    );

  const createGrant = (
    toolkitId: string,
    input: {
      readonly groupId: string;
      readonly callsPerMinute?: number | null;
      readonly callsPerDay?: number | null;
      readonly callsPerMonth?: number | null;
    },
  ) =>
    Effect.gen(function* () {
      const toolkit = yield* requireToolkit(toolkitId);
      if (toolkit.owner !== "org") return yield* fail("Only workspace toolkits can be shared.");
      yield* requireGroup(input.groupId);
      const existing = yield* listGrantsForRecord(toolkitId);
      const duplicate = existing.find((grant) => grant.groupId === input.groupId);
      if (duplicate) return grantToResponse(duplicate);
      const callsPerMinute = yield* normalizeLimit(input.callsPerMinute, "Calls per minute");
      const callsPerDay = yield* normalizeLimit(input.callsPerDay, "Calls per day");
      const callsPerMonth = yield* normalizeLimit(input.callsPerMonth, "Calls per month");
      const now = Date.now();
      const id = newId("tkgrant");
      const entry = yield* storage.grants.put({
        owner: "org",
        key: id,
        data: {
          id,
          toolkitId,
          groupId: input.groupId,
          callsPerMinute,
          callsPerDay,
          callsPerMonth,
          createdAt: now,
          updatedAt: now,
        },
      });
      return grantToResponse(entry.data);
    });

  const updateGrant = (
    toolkitId: string,
    grantId: string,
    input: {
      readonly callsPerMinute?: number | null;
      readonly callsPerDay?: number | null;
      readonly callsPerMonth?: number | null;
    },
  ) =>
    Effect.gen(function* () {
      const existing = yield* requireGrant(toolkitId, grantId);
      const callsPerMinute =
        input.callsPerMinute === undefined
          ? existing.data.callsPerMinute
          : yield* normalizeLimit(input.callsPerMinute, "Calls per minute");
      const callsPerDay =
        input.callsPerDay === undefined
          ? existing.data.callsPerDay
          : yield* normalizeLimit(input.callsPerDay, "Calls per day");
      const callsPerMonth =
        input.callsPerMonth === undefined
          ? existing.data.callsPerMonth
          : yield* normalizeLimit(input.callsPerMonth, "Calls per month");
      const entry = yield* storage.grants.put({
        owner: "org",
        key: grantId,
        data: {
          ...existing.data,
          callsPerMinute,
          callsPerDay,
          callsPerMonth,
          updatedAt: Date.now(),
        },
      });
      return grantToResponse(entry.data);
    });

  const removeGrant = (toolkitId: string, grantId: string) =>
    Effect.gen(function* () {
      yield* requireGrant(toolkitId, grantId);
      yield* storage.grants.remove({ owner: "org", key: grantId });
    });

  type UsagePeriod = "minute" | "day" | "month";
  const usageWindow = (period: UsagePeriod, now: number) => {
    const date = new Date(now);
    if (period === "minute") {
      const windowStart = Math.floor(now / 60_000) * 60_000;
      return { windowStart, resetAt: windowStart + 60_000 };
    }
    if (period === "day") {
      const windowStart = Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate());
      return { windowStart, resetAt: windowStart + 86_400_000 };
    }
    const windowStart = Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), 1);
    return {
      windowStart,
      resetAt: Date.UTC(date.getUTCFullYear(), date.getUTCMonth() + 1, 1),
    };
  };

  const effectiveLimit = (
    grants: readonly ToolkitGrantRecord[],
    field: "callsPerMinute" | "callsPerDay" | "callsPerMonth",
  ): number | null => {
    const values = grants.map((grant) => grant[field]).filter((value) => value !== null);
    return values.length === 0 ? null : Math.min(...values);
  };

  const authorizeAndConsume = (slug: string) =>
    Effect.gen(function* () {
      const toolkit = yield* getBySlugEntry(slug);
      if (!toolkit) {
        return yield* new ToolkitInvocationDeniedError({ toolkitSlug: slug, reason: "access" });
      }
      if (toolkit.owner === "user") return;
      const grants = yield* listGrantsForRecord(toolkit.data.id);
      if (grants.length === 0) return;
      if (subjectId === null) {
        return yield* new ToolkitInvocationDeniedError({ toolkitSlug: slug, reason: "access" });
      }
      const groups = yield* listGroupsForRecord();
      const memberGroupIds = groupIdsForSubject(groups, subjectId);
      const matchedGrants = grants.filter((grant) => memberGroupIds.has(grant.groupId));
      if (matchedGrants.length === 0) {
        return yield* new ToolkitInvocationDeniedError({ toolkitSlug: slug, reason: "access" });
      }

      const now = Date.now();
      const limits = [
        {
          period: "minute" as const,
          reason: "minute_limit" as const,
          limit: effectiveLimit(matchedGrants, "callsPerMinute"),
        },
        {
          period: "day" as const,
          reason: "daily_limit" as const,
          limit: effectiveLimit(matchedGrants, "callsPerDay"),
        },
        {
          period: "month" as const,
          reason: "monthly_limit" as const,
          limit: effectiveLimit(matchedGrants, "callsPerMonth"),
        },
      ].flatMap((item) => (item.limit === null ? [] : [{ ...item, limit: item.limit }]));

      yield* ctx.transaction(
        Effect.forEach(
          limits,
          (item) =>
            Effect.gen(function* () {
              const window = usageWindow(item.period, now);
              const id = `usage:${toolkit.data.id}:${subjectId}:${item.period}:${window.windowStart}`;
              const existing = yield* storage.usage.getForOwner({ owner: "org", key: id });
              const count = existing?.data.count ?? 0;
              if (count >= item.limit) {
                return yield* new ToolkitInvocationDeniedError({
                  toolkitSlug: slug,
                  reason: item.reason,
                  limit: item.limit,
                  resetAt: window.resetAt,
                });
              }
              yield* storage.usage.put({
                owner: "org",
                key: id,
                data: {
                  id,
                  toolkitId: toolkit.data.id,
                  subjectId,
                  period: item.period,
                  windowStart: window.windowStart,
                  count: count + 1,
                  updatedAt: now,
                },
              });
            }),
          { discard: true },
        ),
      );
    });

  const listUsage = (toolkitId: string) =>
    Effect.gen(function* () {
      yield* requireToolkit(toolkitId);
      const rows = yield* listUsageForRecord(toolkitId);
      const now = Date.now();
      const starts = {
        minute: usageWindow("minute", now).windowStart,
        day: usageWindow("day", now).windowStart,
        month: usageWindow("month", now).windowStart,
      };
      const bySubject = new Map<
        string,
        { subjectId: string; minuteCount: number; dailyCount: number; monthlyCount: number }
      >();
      for (const row of rows) {
        if (row.windowStart !== starts[row.period]) continue;
        const summary = bySubject.get(row.subjectId) ?? {
          subjectId: row.subjectId,
          minuteCount: 0,
          dailyCount: 0,
          monthlyCount: 0,
        };
        if (row.period === "minute") summary.minuteCount = row.count;
        if (row.period === "day") summary.dailyCount = row.count;
        if (row.period === "month") summary.monthlyCount = row.count;
        bySubject.set(row.subjectId, summary);
      }
      return [...bySubject.values()].sort((a, b) => a.subjectId.localeCompare(b.subjectId));
    });

  const canUseEntry = (toolkit: { readonly owner: Owner; readonly data: ToolkitRecord }) =>
    Effect.gen(function* () {
      if (toolkit.owner === "user") return true;
      const grants = yield* listGrantsForRecord(toolkit.data.id);
      if (grants.length === 0) return true;
      const groups = yield* listGroupsForRecord();
      const memberGroupIds = groupIdsForSubject(groups, subjectId);
      return grants.some((grant) => memberGroupIds.has(grant.groupId));
    });

  const policyRulesForSlug = (
    slug: string,
  ): Effect.Effect<readonly ToolPolicyProviderRule[], StorageFailure> =>
    Effect.gen(function* () {
      const toolkit = yield* getBySlugEntry(slug);
      if (!toolkit) return [];
      if (!(yield* canUseEntry(toolkit))) return [];
      const policies = yield* listPoliciesForRecord(toolkit.data.id);
      const connections = yield* listConnectionsForRecord(toolkit.data.id);
      const legacyPolicyIds = legacyConnectionPolicyIds(policies, connections);
      return policies
        .filter((policy) => !legacyPolicyIds.has(policy.id))
        .map((policy) => ({
          id: policy.id,
          pattern: policy.pattern,
          action: policy.action,
          position: policy.position,
        }));
    });

  const resolvePolicyForSlug = (
    slug: string,
    toolId: string,
    defaultRequiresApproval?: boolean,
  ): Effect.Effect<EffectivePolicy, StorageFailure> =>
    Effect.gen(function* () {
      const toolkit = yield* getBySlugEntry(slug);
      if (!toolkit) return blockedPolicy();
      if (!(yield* canUseEntry(toolkit))) return blockedPolicy();
      if (toolkit.owner === "org" && isPersonalDynamicToolId(toolId)) return blockedPolicy();
      const policies = yield* listPoliciesForRecord(toolkit.data.id);
      const connections = yield* listConnectionsForRecord(toolkit.data.id);
      return resolveToolkitPolicy(toolId, connections, policies, defaultRequiresApproval);
    });

  // Batched form of `resolvePolicyForSlug`: fetch the toolkit, its policies, and
  // its connections ONCE, then hand back a pure resolver core can run for every
  // tool in a single tools/list or tools/call. `resolvePolicyForSlug` re-fetches
  // policies + connections on every tool, which is the per-tool N+1 that scales
  // with the whole catalog on the list surface. This is byte-for-byte the same
  // resolution, just hoisted out of the loop.
  const preparePolicyResolverForSlug = (
    slug: string,
  ): Effect.Effect<
    (input: {
      readonly toolId: string;
      readonly defaultRequiresApproval?: boolean;
    }) => EffectivePolicy,
    StorageFailure
  > =>
    Effect.gen(function* () {
      const toolkit = yield* getBySlugEntry(slug);
      if (!toolkit) return () => blockedPolicy();
      if (!(yield* canUseEntry(toolkit))) return () => blockedPolicy();
      const isOrg = toolkit.owner === "org";
      const policies = yield* listPoliciesForRecord(toolkit.data.id);
      const connections = yield* listConnectionsForRecord(toolkit.data.id);
      return (input: { readonly toolId: string; readonly defaultRequiresApproval?: boolean }) => {
        if (isOrg && isPersonalDynamicToolId(input.toolId)) return blockedPolicy();
        return resolveToolkitPolicy(
          input.toolId,
          connections,
          policies,
          input.defaultRequiresApproval,
        );
      };
    });

  return {
    list,
    create,
    update,
    remove,
    listPolicies: (toolkitId: string) =>
      listPolicies(toolkitId).pipe(Effect.map((policies) => policies.map(policyToResponse))),
    createPolicy,
    updatePolicy,
    removePolicy,
    listConnections: (toolkitId: string) =>
      listConnections(toolkitId).pipe(
        Effect.map((connections) => connections.map(connectionToResponse)),
      ),
    createConnection,
    removeConnection,
    listGroups,
    createGroup,
    updateGroup,
    removeGroup,
    listGrants,
    createGrant,
    updateGrant,
    removeGrant,
    listUsage,
    authorizeAndConsume,
    policyRulesForSlug,
    resolvePolicyForSlug,
    preparePolicyResolverForSlug,
  };
};

export type ToolkitsExtension = ReturnType<typeof makeToolkitsExtension>;

export class ToolkitsExtensionService extends Context.Service<
  ToolkitsExtensionService,
  ToolkitsExtension
>()("ToolkitsExtensionService") {}

const ExecutorApiWithToolkits = addGroup(ToolkitsApi);

const ToolkitsHandlers = HttpApiBuilder.group(ExecutorApiWithToolkits, "toolkits", (handlers) =>
  handlers
    .handle("list", () =>
      capture(
        Effect.gen(function* () {
          const ext = yield* ToolkitsExtensionService;
          const toolkits = yield* ext.list();
          return { toolkits };
        }),
      ),
    )
    .handle("create", ({ payload }) =>
      capture(
        Effect.gen(function* () {
          const ext = yield* ToolkitsExtensionService;
          return yield* ext.create(payload);
        }),
      ),
    )
    .handle("update", ({ params, payload }) =>
      capture(
        Effect.gen(function* () {
          const ext = yield* ToolkitsExtensionService;
          return yield* ext.update(params.toolkitId, payload);
        }),
      ),
    )
    .handle("remove", ({ params }) =>
      capture(
        Effect.gen(function* () {
          const ext = yield* ToolkitsExtensionService;
          yield* ext.remove(params.toolkitId);
          return { removed: true };
        }),
      ),
    )
    .handle("listPolicies", ({ params }) =>
      capture(
        Effect.gen(function* () {
          const ext = yield* ToolkitsExtensionService;
          const policies = yield* ext.listPolicies(params.toolkitId);
          return { policies };
        }),
      ),
    )
    .handle("createPolicy", ({ params, payload }) =>
      capture(
        Effect.gen(function* () {
          const ext = yield* ToolkitsExtensionService;
          return yield* ext.createPolicy(params.toolkitId, payload);
        }),
      ),
    )
    .handle("updatePolicy", ({ params, payload }) =>
      capture(
        Effect.gen(function* () {
          const ext = yield* ToolkitsExtensionService;
          return yield* ext.updatePolicy(params.toolkitId, params.policyId, payload);
        }),
      ),
    )
    .handle("removePolicy", ({ params }) =>
      capture(
        Effect.gen(function* () {
          const ext = yield* ToolkitsExtensionService;
          yield* ext.removePolicy(params.toolkitId, params.policyId);
          return { removed: true };
        }),
      ),
    )
    .handle("listConnections", ({ params }) =>
      capture(
        Effect.gen(function* () {
          const ext = yield* ToolkitsExtensionService;
          const connections = yield* ext.listConnections(params.toolkitId);
          return { connections };
        }),
      ),
    )
    .handle("createConnection", ({ params, payload }) =>
      capture(
        Effect.gen(function* () {
          const ext = yield* ToolkitsExtensionService;
          return yield* ext.createConnection(params.toolkitId, payload);
        }),
      ),
    )
    .handle("removeConnection", ({ params }) =>
      capture(
        Effect.gen(function* () {
          const ext = yield* ToolkitsExtensionService;
          yield* ext.removeConnection(params.toolkitId, params.connectionId);
          return { removed: true };
        }),
      ),
    )
    .handle("listGroups", () =>
      capture(
        Effect.gen(function* () {
          const ext = yield* ToolkitsExtensionService;
          return { groups: yield* ext.listGroups() };
        }),
      ),
    )
    .handle("createGroup", ({ payload }) =>
      capture(
        Effect.gen(function* () {
          const ext = yield* ToolkitsExtensionService;
          return yield* ext.createGroup(payload);
        }),
      ),
    )
    .handle("updateGroup", ({ params, payload }) =>
      capture(
        Effect.gen(function* () {
          const ext = yield* ToolkitsExtensionService;
          return yield* ext.updateGroup(params.groupId, payload);
        }),
      ),
    )
    .handle("removeGroup", ({ params }) =>
      capture(
        Effect.gen(function* () {
          const ext = yield* ToolkitsExtensionService;
          yield* ext.removeGroup(params.groupId);
          return { removed: true };
        }),
      ),
    )
    .handle("listGrants", ({ params }) =>
      capture(
        Effect.gen(function* () {
          const ext = yield* ToolkitsExtensionService;
          return { grants: yield* ext.listGrants(params.toolkitId) };
        }),
      ),
    )
    .handle("createGrant", ({ params, payload }) =>
      capture(
        Effect.gen(function* () {
          const ext = yield* ToolkitsExtensionService;
          return yield* ext.createGrant(params.toolkitId, payload);
        }),
      ),
    )
    .handle("updateGrant", ({ params, payload }) =>
      capture(
        Effect.gen(function* () {
          const ext = yield* ToolkitsExtensionService;
          return yield* ext.updateGrant(params.toolkitId, params.grantId, payload);
        }),
      ),
    )
    .handle("removeGrant", ({ params }) =>
      capture(
        Effect.gen(function* () {
          const ext = yield* ToolkitsExtensionService;
          yield* ext.removeGrant(params.toolkitId, params.grantId);
          return { removed: true };
        }),
      ),
    )
    .handle("listUsage", ({ params }) =>
      capture(
        Effect.gen(function* () {
          const ext = yield* ToolkitsExtensionService;
          return { usage: yield* ext.listUsage(params.toolkitId) };
        }),
      ),
    ),
);

const makePolicyProvider = (
  extension: Pick<
    ToolkitsExtension,
    "policyRulesForSlug" | "resolvePolicyForSlug" | "preparePolicyResolverForSlug"
  >,
  slug: string,
): ToolPolicyProvider => ({
  list: () => extension.policyRulesForSlug(slug),
  resolve: ({ toolId, defaultRequiresApproval }) =>
    extension.resolvePolicyForSlug(slug, toolId, defaultRequiresApproval),
  // Preferred path: core calls this once per operation, so the toolkit's
  // policies + connections are fetched once instead of once per tool.
  prepare: () => extension.preparePolicyResolverForSlug(slug),
});

export const toolkitsPlugin = definePlugin((options: ToolkitsPluginOptions = {}) => {
  const activeToolkitSlug = options.activeToolkitSlug;
  return {
    id: "toolkits" as const,
    packageName: "@executor-js/plugin-toolkits",
    pluginStorage: {
      toolkits: toolkitsCollection,
      toolkitPolicies: toolkitPoliciesCollection,
      toolkitConnections: toolkitConnectionsCollection,
      toolkitGroups: toolkitGroupsCollection,
      toolkitGrants: toolkitGrantsCollection,
      toolkitUsage: toolkitUsageCollection,
    },
    storage: ({ pluginStorage }) => makeToolkitStorage(pluginStorage),
    extension: makeToolkitsExtension,
    routes: () => ToolkitsApi,
    handlers: () => ToolkitsHandlers,
    extensionService: ToolkitsExtensionService,
    ...(activeToolkitSlug
      ? {
          toolPolicyProvider: (ctx: PluginCtx<ToolkitStorage>) =>
            makePolicyProvider(makeToolkitsExtension(ctx), activeToolkitSlug),
          beforeToolInvocation: ({ ctx }: { readonly ctx: PluginCtx<ToolkitStorage> }) =>
            makeToolkitsExtension(ctx).authorizeAndConsume(activeToolkitSlug),
        }
      : {}),
  };
});

export default toolkitsPlugin;
