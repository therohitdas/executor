import { Schema } from "effect";
import { HttpApiEndpoint, HttpApiGroup } from "effect/unstable/httpapi";
import { InternalError, Owner, ToolPolicyActionSchema } from "@executor-js/sdk/shared";

export class ToolkitError extends Schema.TaggedErrorClass<ToolkitError>()(
  "ToolkitError",
  { message: Schema.String },
  { httpApiStatus: 400 },
) {}

export class ToolkitInvocationDeniedError extends Schema.TaggedErrorClass<ToolkitInvocationDeniedError>()(
  "ToolkitInvocationDeniedError",
  {
    toolkitSlug: Schema.String,
    reason: Schema.Literals(["access", "minute_limit", "daily_limit", "monthly_limit"]),
    limit: Schema.optional(Schema.Number),
    resetAt: Schema.optional(Schema.Number),
  },
) {
  readonly __executorUserActionable = true as const;

  get code(): string {
    return this.reason === "access" ? "toolkit_access_denied" : "toolkit_quota_exceeded";
  }

  get userMessage(): string {
    return this.message;
  }

  override get message(): string {
    if (this.reason === "access") {
      return `You do not have access to toolkit "${this.toolkitSlug}".`;
    }
    const period =
      this.reason === "minute_limit"
        ? "per-minute"
        : this.reason === "daily_limit"
          ? "daily"
          : "monthly";
    const reset =
      this.resetAt === undefined ? "" : ` Resets at ${new Date(this.resetAt).toISOString()}.`;
    return `${period[0]?.toUpperCase()}${period.slice(1)} call limit reached for toolkit "${this.toolkitSlug}".${reset}`;
  }
}

const ToolkitParams = {
  toolkitId: Schema.String,
};

const ToolkitPolicyParams = {
  toolkitId: Schema.String,
  policyId: Schema.String,
};

const ToolkitConnectionParams = {
  toolkitId: Schema.String,
  connectionId: Schema.String,
};

const ToolkitGroupParams = {
  groupId: Schema.String,
};

const ToolkitGrantParams = {
  toolkitId: Schema.String,
  grantId: Schema.String,
};

export const ToolkitResponse = Schema.Struct({
  id: Schema.String,
  owner: Owner,
  slug: Schema.String,
  name: Schema.String,
  createdAt: Schema.Number,
  updatedAt: Schema.Number,
  accessMode: Schema.Literals(["personal", "workspace", "restricted"]),
  canUse: Schema.Boolean,
});
export type ToolkitResponse = typeof ToolkitResponse.Type;

export const ToolkitPolicyResponse = Schema.Struct({
  id: Schema.String,
  toolkitId: Schema.String,
  pattern: Schema.String,
  action: ToolPolicyActionSchema,
  position: Schema.String,
  createdAt: Schema.Number,
  updatedAt: Schema.Number,
});
export type ToolkitPolicyResponse = typeof ToolkitPolicyResponse.Type;

export const ToolkitConnectionResponse = Schema.Struct({
  id: Schema.String,
  toolkitId: Schema.String,
  pattern: Schema.String,
  position: Schema.String,
  createdAt: Schema.Number,
  updatedAt: Schema.Number,
});
export type ToolkitConnectionResponse = typeof ToolkitConnectionResponse.Type;

export const ToolkitGroupResponse = Schema.Struct({
  id: Schema.String,
  name: Schema.String,
  memberIds: Schema.Array(Schema.String),
  createdAt: Schema.Number,
  updatedAt: Schema.Number,
});
export type ToolkitGroupResponse = typeof ToolkitGroupResponse.Type;

export const ToolkitGrantResponse = Schema.Struct({
  id: Schema.String,
  toolkitId: Schema.String,
  groupId: Schema.String,
  callsPerMinute: Schema.NullOr(Schema.Number),
  callsPerDay: Schema.NullOr(Schema.Number),
  callsPerMonth: Schema.NullOr(Schema.Number),
  createdAt: Schema.Number,
  updatedAt: Schema.Number,
});
export type ToolkitGrantResponse = typeof ToolkitGrantResponse.Type;

export const ToolkitUsageResponse = Schema.Struct({
  subjectId: Schema.String,
  minuteCount: Schema.Number,
  dailyCount: Schema.Number,
  monthlyCount: Schema.Number,
});
export type ToolkitUsageResponse = typeof ToolkitUsageResponse.Type;

const CreateToolkitPayload = Schema.Struct({
  owner: Owner,
  name: Schema.String,
  slug: Schema.optional(Schema.String),
});

const UpdateToolkitPayload = Schema.Struct({
  name: Schema.optional(Schema.String),
  slug: Schema.optional(Schema.String),
});

const CreateToolkitPolicyPayload = Schema.Struct({
  pattern: Schema.String,
  action: ToolPolicyActionSchema,
  position: Schema.optional(Schema.String),
});

const UpdateToolkitPolicyPayload = Schema.Struct({
  pattern: Schema.optional(Schema.String),
  action: Schema.optional(ToolPolicyActionSchema),
  position: Schema.optional(Schema.String),
});

const CreateToolkitConnectionPayload = Schema.Struct({
  pattern: Schema.String,
  position: Schema.optional(Schema.String),
});

const CreateToolkitGroupPayload = Schema.Struct({
  name: Schema.String,
  memberIds: Schema.Array(Schema.String),
});

const UpdateToolkitGroupPayload = Schema.Struct({
  name: Schema.optional(Schema.String),
  memberIds: Schema.optional(Schema.Array(Schema.String)),
});

const CreateToolkitGrantPayload = Schema.Struct({
  groupId: Schema.String,
  callsPerMinute: Schema.optional(Schema.NullOr(Schema.Number)),
  callsPerDay: Schema.optional(Schema.NullOr(Schema.Number)),
  callsPerMonth: Schema.optional(Schema.NullOr(Schema.Number)),
});

const UpdateToolkitGrantPayload = Schema.Struct({
  callsPerMinute: Schema.optional(Schema.NullOr(Schema.Number)),
  callsPerDay: Schema.optional(Schema.NullOr(Schema.Number)),
  callsPerMonth: Schema.optional(Schema.NullOr(Schema.Number)),
});

const ToolkitErrors = [InternalError, ToolkitError] as const;

export const ToolkitsApi = HttpApiGroup.make("toolkits")
  .add(
    HttpApiEndpoint.get("list", "/toolkits", {
      success: Schema.Struct({ toolkits: Schema.Array(ToolkitResponse) }),
      error: ToolkitErrors,
    }),
  )
  .add(
    HttpApiEndpoint.post("create", "/toolkits", {
      payload: CreateToolkitPayload,
      success: ToolkitResponse,
      error: ToolkitErrors,
    }),
  )
  .add(
    HttpApiEndpoint.patch("update", "/toolkits/:toolkitId", {
      params: ToolkitParams,
      payload: UpdateToolkitPayload,
      success: ToolkitResponse,
      error: ToolkitErrors,
    }),
  )
  .add(
    HttpApiEndpoint.delete("remove", "/toolkits/:toolkitId", {
      params: ToolkitParams,
      success: Schema.Struct({ removed: Schema.Boolean }),
      error: ToolkitErrors,
    }),
  )
  .add(
    HttpApiEndpoint.get("listPolicies", "/toolkits/:toolkitId/policies", {
      params: ToolkitParams,
      success: Schema.Struct({ policies: Schema.Array(ToolkitPolicyResponse) }),
      error: ToolkitErrors,
    }),
  )
  .add(
    HttpApiEndpoint.post("createPolicy", "/toolkits/:toolkitId/policies", {
      params: ToolkitParams,
      payload: CreateToolkitPolicyPayload,
      success: ToolkitPolicyResponse,
      error: ToolkitErrors,
    }),
  )
  .add(
    HttpApiEndpoint.patch("updatePolicy", "/toolkits/:toolkitId/policies/:policyId", {
      params: ToolkitPolicyParams,
      payload: UpdateToolkitPolicyPayload,
      success: ToolkitPolicyResponse,
      error: ToolkitErrors,
    }),
  )
  .add(
    HttpApiEndpoint.delete("removePolicy", "/toolkits/:toolkitId/policies/:policyId", {
      params: ToolkitPolicyParams,
      success: Schema.Struct({ removed: Schema.Boolean }),
      error: ToolkitErrors,
    }),
  )
  .add(
    HttpApiEndpoint.get("listConnections", "/toolkits/:toolkitId/connections", {
      params: ToolkitParams,
      success: Schema.Struct({ connections: Schema.Array(ToolkitConnectionResponse) }),
      error: ToolkitErrors,
    }),
  )
  .add(
    HttpApiEndpoint.post("createConnection", "/toolkits/:toolkitId/connections", {
      params: ToolkitParams,
      payload: CreateToolkitConnectionPayload,
      success: ToolkitConnectionResponse,
      error: ToolkitErrors,
    }),
  )
  .add(
    HttpApiEndpoint.delete("removeConnection", "/toolkits/:toolkitId/connections/:connectionId", {
      params: ToolkitConnectionParams,
      success: Schema.Struct({ removed: Schema.Boolean }),
      error: ToolkitErrors,
    }),
  )
  .add(
    HttpApiEndpoint.get("listGroups", "/toolkit-groups", {
      success: Schema.Struct({ groups: Schema.Array(ToolkitGroupResponse) }),
      error: ToolkitErrors,
    }),
  )
  .add(
    HttpApiEndpoint.post("createGroup", "/toolkit-groups", {
      payload: CreateToolkitGroupPayload,
      success: ToolkitGroupResponse,
      error: ToolkitErrors,
    }),
  )
  .add(
    HttpApiEndpoint.patch("updateGroup", "/toolkit-groups/:groupId", {
      params: ToolkitGroupParams,
      payload: UpdateToolkitGroupPayload,
      success: ToolkitGroupResponse,
      error: ToolkitErrors,
    }),
  )
  .add(
    HttpApiEndpoint.delete("removeGroup", "/toolkit-groups/:groupId", {
      params: ToolkitGroupParams,
      success: Schema.Struct({ removed: Schema.Boolean }),
      error: ToolkitErrors,
    }),
  )
  .add(
    HttpApiEndpoint.get("listGrants", "/toolkits/:toolkitId/grants", {
      params: ToolkitParams,
      success: Schema.Struct({ grants: Schema.Array(ToolkitGrantResponse) }),
      error: ToolkitErrors,
    }),
  )
  .add(
    HttpApiEndpoint.post("createGrant", "/toolkits/:toolkitId/grants", {
      params: ToolkitParams,
      payload: CreateToolkitGrantPayload,
      success: ToolkitGrantResponse,
      error: ToolkitErrors,
    }),
  )
  .add(
    HttpApiEndpoint.patch("updateGrant", "/toolkits/:toolkitId/grants/:grantId", {
      params: ToolkitGrantParams,
      payload: UpdateToolkitGrantPayload,
      success: ToolkitGrantResponse,
      error: ToolkitErrors,
    }),
  )
  .add(
    HttpApiEndpoint.delete("removeGrant", "/toolkits/:toolkitId/grants/:grantId", {
      params: ToolkitGrantParams,
      success: Schema.Struct({ removed: Schema.Boolean }),
      error: ToolkitErrors,
    }),
  )
  .add(
    HttpApiEndpoint.get("listUsage", "/toolkits/:toolkitId/usage", {
      params: ToolkitParams,
      success: Schema.Struct({ usage: Schema.Array(ToolkitUsageResponse) }),
      error: ToolkitErrors,
    }),
  );
