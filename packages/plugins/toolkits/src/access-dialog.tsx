import { useMemo, useState } from "react";
import { useAtomSet, useAtomValue } from "@effect/atom-react";
import { Exit } from "effect";
import * as Atom from "effect/unstable/reactivity/Atom";
import * as AsyncResult from "effect/unstable/reactivity/AsyncResult";
import { PlusIcon, ShieldCheckIcon, Trash2Icon, UsersIcon } from "lucide-react";
import { createPluginAtomClient } from "@executor-js/sdk/client";
import { orgMembersAtom } from "@executor-js/react/api/account-atoms";
import { ReactivityKey } from "@executor-js/react/api/reactivity-keys";
import {
  getExecutorApiBaseUrl,
  getExecutorOrganizationHeaders,
  getExecutorServerAuthorizationHeader,
} from "@executor-js/react/api/server-connection";
import { Badge } from "@executor-js/react/components/badge";
import { Button } from "@executor-js/react/components/button";
import { Checkbox } from "@executor-js/react/components/checkbox";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@executor-js/react/components/dialog";
import { Input } from "@executor-js/react/components/input";
import { Label } from "@executor-js/react/components/label";
import { NativeSelect, NativeSelectOption } from "@executor-js/react/components/native-select";

import {
  ToolkitsApi,
  type ToolkitGrantResponse,
  type ToolkitGroupResponse,
  type ToolkitResponse,
  type ToolkitUsageResponse,
} from "./shared";

const AccessClient = createPluginAtomClient(ToolkitsApi, {
  baseUrl: getExecutorApiBaseUrl,
  authorizationHeader: getExecutorServerAuthorizationHeader,
  headers: getExecutorOrganizationHeaders,
});

const groupsAtom = AccessClient.query("toolkits", "listGroups", {
  timeToLive: "30 seconds",
  reactivityKeys: [ReactivityKey.toolkitAccess],
});

const grantsAtom = Atom.family((toolkitId: string) =>
  AccessClient.query("toolkits", "listGrants", {
    params: { toolkitId },
    timeToLive: "30 seconds",
    reactivityKeys: [ReactivityKey.toolkitAccess],
  }),
);

const usageAtom = Atom.family((toolkitId: string) =>
  AccessClient.query("toolkits", "listUsage", {
    params: { toolkitId },
    timeToLive: "30 seconds",
    reactivityKeys: [ReactivityKey.toolkitAccess],
  }),
);

const createGroup = AccessClient.mutation("toolkits", "createGroup");
const updateGroup = AccessClient.mutation("toolkits", "updateGroup");
const removeGroup = AccessClient.mutation("toolkits", "removeGroup");
const createGrant = AccessClient.mutation("toolkits", "createGrant");
const updateGrant = AccessClient.mutation("toolkits", "updateGrant");
const removeGrant = AccessClient.mutation("toolkits", "removeGrant");

const accessWriteKeys = [ReactivityKey.toolkitAccess, ReactivityKey.policies] as const;

type Member = {
  readonly userId: string;
  readonly email: string;
  readonly name: string | null;
  readonly status: string;
};

const parseLimit = (value: string): number | null => {
  const trimmed = value.trim();
  return trimmed === "" ? null : Number(trimmed);
};

const limitsAreValid = (...values: readonly string[]): boolean =>
  values.every((value) => {
    if (value.trim() === "") return true;
    const parsed = Number(value);
    return Number.isSafeInteger(parsed) && parsed >= 0;
  });

const limitValue = (value: number | null): string => (value === null ? "" : String(value));

const memberLabel = (member: Member): string => member.name?.trim() || member.email;
const memberCountLabel = (count: number): string =>
  `${count} ${count === 1 ? "member" : "members"}`;

function MemberPicker(props: {
  members: readonly Member[];
  selected: readonly string[];
  onChange: (memberIds: readonly string[]) => void;
}) {
  const selected = new Set(props.selected);
  return (
    <div className="max-h-40 space-y-1 overflow-y-auto rounded-md border border-border/70 p-2">
      {props.members.length === 0 ? (
        <div className="px-1 py-2 text-xs text-muted-foreground">No active members found.</div>
      ) : (
        props.members.map((member) => (
          <Label
            key={member.userId}
            className="flex cursor-pointer items-center gap-2 rounded px-1.5 py-1.5 hover:bg-muted/40"
          >
            <Checkbox
              checked={selected.has(member.userId)}
              onCheckedChange={(checked) => {
                const next = new Set(selected);
                if (checked === true) next.add(member.userId);
                else next.delete(member.userId);
                props.onChange([...next]);
              }}
            />
            <span className="min-w-0">
              <span className="block truncate text-xs font-medium">{memberLabel(member)}</span>
              {member.name ? (
                <span className="block truncate text-[11px] text-muted-foreground">
                  {member.email}
                </span>
              ) : null}
            </span>
          </Label>
        ))
      )}
    </div>
  );
}

function LimitFields(props: {
  idPrefix: string;
  minute: string;
  day: string;
  month: string;
  onMinuteChange: (value: string) => void;
  onDayChange: (value: string) => void;
  onMonthChange: (value: string) => void;
}) {
  const fields: ReadonlyArray<{
    readonly period: string;
    readonly label: string;
    readonly value: string;
    readonly onChange: (value: string) => void;
  }> = [
    {
      period: "minute",
      label: "Per minute",
      value: props.minute,
      onChange: props.onMinuteChange,
    },
    { period: "day", label: "Per day", value: props.day, onChange: props.onDayChange },
    { period: "month", label: "Per month", value: props.month, onChange: props.onMonthChange },
  ];
  return (
    <div className="grid grid-cols-3 gap-2">
      {fields.map((field) => {
        const id = `${props.idPrefix}-${field.period}`;
        return (
          <div key={field.period} className="space-y-1">
            <Label htmlFor={id} className="text-[11px] text-muted-foreground">
              {field.label}
            </Label>
            <Input
              id={id}
              type="number"
              min={0}
              step={1}
              inputMode="numeric"
              placeholder="Unlimited"
              value={field.value}
              onChange={(event) => field.onChange(event.target.value)}
              className="h-8 text-xs"
            />
          </div>
        );
      })}
    </div>
  );
}

function GrantEditor(props: {
  toolkitId: string;
  grant: ToolkitGrantResponse;
  group: ToolkitGroupResponse | undefined;
  usage: readonly ToolkitUsageResponse[];
  members: readonly Member[];
}) {
  const [minute, setMinute] = useState(limitValue(props.grant.callsPerMinute));
  const [day, setDay] = useState(limitValue(props.grant.callsPerDay));
  const [month, setMonth] = useState(limitValue(props.grant.callsPerMonth));
  const [error, setError] = useState("");
  const [saving, setSaving] = useState(false);
  const doUpdate = useAtomSet(updateGrant, { mode: "promiseExit" });
  const doRemove = useAtomSet(removeGrant, { mode: "promiseExit" });
  const groupMemberIds = new Set(props.group?.memberIds ?? []);
  const groupUsage = props.usage.filter((row) => groupMemberIds.has(row.subjectId));

  return (
    <div className="space-y-3 rounded-md border border-border/70 bg-muted/10 p-3">
      <div className="flex items-start justify-between gap-3">
        <div>
          <div className="text-sm font-medium">{props.group?.name ?? "Deleted group"}</div>
          <div className="mt-0.5 text-xs text-muted-foreground">
            {memberCountLabel(props.group?.memberIds.length ?? 0)}
          </div>
        </div>
        <Button
          type="button"
          variant="ghost"
          size="icon-sm"
          aria-label={`Remove access for ${props.group?.name ?? "group"}`}
          onClick={() =>
            void doRemove({
              params: { toolkitId: props.toolkitId, grantId: props.grant.id },
              reactivityKeys: accessWriteKeys,
            })
          }
          className="text-muted-foreground hover:text-destructive"
        >
          <Trash2Icon className="size-3.5" />
        </Button>
      </div>
      <LimitFields
        idPrefix={`toolkit-grant-${props.grant.id}`}
        minute={minute}
        day={day}
        month={month}
        onMinuteChange={setMinute}
        onDayChange={setDay}
        onMonthChange={setMonth}
      />
      {error ? (
        <p role="alert" className="text-xs text-destructive">
          {error}
        </p>
      ) : null}
      <div className="flex items-center justify-between gap-3">
        <div className="min-w-0 text-[11px] text-muted-foreground">
          {groupUsage.length === 0
            ? "No calls in the current windows"
            : groupUsage
                .map((row) => {
                  const member = props.members.find(
                    (candidate) => candidate.userId === row.subjectId,
                  );
                  return `${member ? memberLabel(member) : row.subjectId}: ${row.dailyCount} today`;
                })
                .join(" · ")}
        </div>
        <Button
          type="button"
          variant="outline"
          size="sm"
          aria-busy={saving}
          onClick={() => {
            if (!limitsAreValid(minute, day, month)) {
              setError("Limits must be whole numbers greater than or equal to zero.");
              return;
            }
            setError("");
            setSaving(true);
            void doUpdate({
              params: { toolkitId: props.toolkitId, grantId: props.grant.id },
              payload: {
                callsPerMinute: parseLimit(minute),
                callsPerDay: parseLimit(day),
                callsPerMonth: parseLimit(month),
              },
              reactivityKeys: accessWriteKeys,
            }).then((exit) => {
              setSaving(false);
              if (Exit.isFailure(exit)) setError("Could not save these limits. Try again.");
            });
          }}
          className="h-7 shrink-0 text-xs"
        >
          {saving ? "Saving limits…" : "Save limits"}
        </Button>
      </div>
    </div>
  );
}

export function ToolkitAccessDialog(props: {
  toolkit: ToolkitResponse;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onReturnFocus: () => void;
}) {
  const groupsResult = useAtomValue(groupsAtom);
  const grantsResult = useAtomValue(grantsAtom(props.toolkit.id));
  const usageResult = useAtomValue(usageAtom(props.toolkit.id));
  const membersResult = useAtomValue(orgMembersAtom);
  const doCreateGroup = useAtomSet(createGroup, { mode: "promiseExit" });
  const doUpdateGroup = useAtomSet(updateGroup, { mode: "promiseExit" });
  const doRemoveGroup = useAtomSet(removeGroup, { mode: "promiseExit" });
  const doCreateGrant = useAtomSet(createGrant, { mode: "promiseExit" });

  const groups = AsyncResult.isSuccess(groupsResult) ? groupsResult.value.groups : [];
  const grants = AsyncResult.isSuccess(grantsResult) ? grantsResult.value.grants : [];
  const usage = AsyncResult.isSuccess(usageResult) ? usageResult.value.usage : [];
  const members = useMemo(
    () =>
      AsyncResult.isSuccess(membersResult)
        ? membersResult.value.members.filter((member) => member.status === "active")
        : [],
    [membersResult],
  );

  const [editingGroupId, setEditingGroupId] = useState("");
  const [groupName, setGroupName] = useState("");
  const [groupMemberIds, setGroupMemberIds] = useState<readonly string[]>([]);
  const [grantGroupId, setGrantGroupId] = useState("");
  const [minute, setMinute] = useState("");
  const [day, setDay] = useState("");
  const [month, setMonth] = useState("");
  const [groupError, setGroupError] = useState("");
  const [grantError, setGrantError] = useState("");
  const [savingGroup, setSavingGroup] = useState(false);
  const [savingGrant, setSavingGrant] = useState(false);

  const selectGroup = (groupId: string) => {
    setEditingGroupId(groupId);
    const group = groups.find((candidate) => candidate.id === groupId);
    setGroupName(group?.name ?? "");
    setGroupMemberIds(group?.memberIds ?? []);
  };

  const saveGroup = async () => {
    if (!groupName.trim()) {
      setGroupError("Enter a group name.");
      return;
    }
    setGroupError("");
    setSavingGroup(true);
    const exit = editingGroupId
      ? await doUpdateGroup({
          params: { groupId: editingGroupId },
          payload: { name: groupName, memberIds: groupMemberIds },
          reactivityKeys: accessWriteKeys,
        })
      : await doCreateGroup({
          payload: { name: groupName, memberIds: groupMemberIds },
          reactivityKeys: accessWriteKeys,
        });
    setSavingGroup(false);
    if (Exit.isFailure(exit)) {
      setGroupError("Could not save this group. Try again.");
      return;
    }
    setEditingGroupId("");
    setGroupName("");
    setGroupMemberIds([]);
  };

  const ungrantedGroups = groups.filter(
    (group) => !grants.some((grant) => grant.groupId === group.id),
  );

  return (
    <Dialog open={props.open} onOpenChange={props.onOpenChange}>
      <DialogContent
        className="max-h-[88vh] max-w-3xl overflow-y-auto overscroll-contain"
        onCloseAutoFocus={(event) => {
          event.preventDefault();
          props.onReturnFocus();
        }}
      >
        <DialogHeader>
          <DialogTitle className="flex items-center gap-2">
            <ShieldCheckIcon className="size-4" />
            Access and usage limits
          </DialogTitle>
          <DialogDescription>
            A workspace toolkit is available to everyone until its first group is granted access.
            Limits are enforced per member before an upstream tool call starts.
          </DialogDescription>
        </DialogHeader>

        <div className="space-y-5 py-1">
          <section className="space-y-3">
            <div className="flex items-center justify-between gap-3">
              <div>
                <h3 className="text-sm font-semibold">Groups</h3>
                <p className="text-xs text-muted-foreground">
                  Choose exactly who belongs together.
                </p>
              </div>
              <Button type="button" variant="outline" size="sm" onClick={() => selectGroup("")}>
                <PlusIcon className="size-3.5" /> New group
              </Button>
            </div>
            {groups.length > 0 ? (
              <div>
                <Label htmlFor="toolkit-group-selector" className="sr-only">
                  Group to edit
                </Label>
                <NativeSelect
                  id="toolkit-group-selector"
                  value={editingGroupId}
                  onChange={(event) => selectGroup(event.target.value)}
                  className="w-full"
                >
                  <NativeSelectOption value="">Create a new group</NativeSelectOption>
                  {groups.map((group) => (
                    <NativeSelectOption key={group.id} value={group.id}>
                      {group.name} · {memberCountLabel(group.memberIds.length)}
                    </NativeSelectOption>
                  ))}
                </NativeSelect>
              </div>
            ) : null}
            <div className="space-y-2 rounded-md border border-border/70 p-3">
              <div className="space-y-1">
                <Label htmlFor="toolkit-group-name">Group name</Label>
                <Input
                  id="toolkit-group-name"
                  aria-invalid={groupError ? true : undefined}
                  aria-describedby={groupError ? "toolkit-group-error" : undefined}
                  value={groupName}
                  onChange={(event) => setGroupName(event.target.value)}
                  placeholder="Support team"
                />
              </div>
              <MemberPicker
                members={members}
                selected={groupMemberIds}
                onChange={setGroupMemberIds}
              />
              {groupError ? (
                <p id="toolkit-group-error" role="alert" className="text-xs text-destructive">
                  {groupError}
                </p>
              ) : null}
              <div className="flex items-center justify-between gap-2">
                {editingGroupId ? (
                  <Button
                    type="button"
                    variant="ghost"
                    size="sm"
                    onClick={() =>
                      void doRemoveGroup({
                        params: { groupId: editingGroupId },
                        reactivityKeys: accessWriteKeys,
                      }).then(() => selectGroup(""))
                    }
                    className="text-destructive"
                  >
                    <Trash2Icon className="size-3.5" /> Delete group
                  </Button>
                ) : (
                  <span />
                )}
                <Button
                  type="button"
                  size="sm"
                  aria-busy={savingGroup}
                  onClick={() => void saveGroup()}
                >
                  {savingGroup
                    ? editingGroupId
                      ? "Saving group…"
                      : "Creating group…"
                    : editingGroupId
                      ? "Save group"
                      : "Create group"}
                </Button>
              </div>
            </div>
          </section>

          <section className="space-y-3 border-t border-border/60 pt-5">
            <div className="flex items-center justify-between gap-3">
              <div>
                <h3 className="text-sm font-semibold">Toolkit grants</h3>
                <p className="text-xs text-muted-foreground">
                  {grants.length === 0
                    ? "Everyone in the workspace can currently use this toolkit."
                    : `${grants.length} ${grants.length === 1 ? "group has" : "groups have"} access.`}
                </p>
              </div>
              <Badge variant={grants.length === 0 ? "secondary" : "outline"}>
                {grants.length === 0 ? "Workspace" : "Restricted"}
              </Badge>
            </div>

            {grants.map((grant) => (
              <GrantEditor
                key={grant.id}
                toolkitId={props.toolkit.id}
                grant={grant}
                group={groups.find((group) => group.id === grant.groupId)}
                usage={usage}
                members={members}
              />
            ))}

            <div className="space-y-3 rounded-md border border-dashed border-border p-3">
              <div className="flex items-center gap-2 text-sm font-medium">
                <UsersIcon className="size-4 text-muted-foreground" /> Grant another group
              </div>
              <div>
                <Label htmlFor="toolkit-grant-group" className="sr-only">
                  Group to grant access
                </Label>
                <NativeSelect
                  id="toolkit-grant-group"
                  value={grantGroupId}
                  onChange={(event) => setGrantGroupId(event.target.value)}
                  className="w-full"
                  disabled={ungrantedGroups.length === 0}
                >
                  <NativeSelectOption value="">
                    {ungrantedGroups.length === 0 ? "Create another group first" : "Select a group"}
                  </NativeSelectOption>
                  {ungrantedGroups.map((group) => (
                    <NativeSelectOption key={group.id} value={group.id}>
                      {group.name} · {memberCountLabel(group.memberIds.length)}
                    </NativeSelectOption>
                  ))}
                </NativeSelect>
              </div>
              <LimitFields
                idPrefix="toolkit-new-grant"
                minute={minute}
                day={day}
                month={month}
                onMinuteChange={setMinute}
                onDayChange={setDay}
                onMonthChange={setMonth}
              />
              {grantError ? (
                <p role="alert" className="text-xs text-destructive">
                  {grantError}
                </p>
              ) : null}
              <div className="flex justify-end">
                <Button
                  type="button"
                  size="sm"
                  aria-busy={savingGrant}
                  onClick={() => {
                    if (!grantGroupId) {
                      setGrantError("Choose a group to grant access.");
                      return;
                    }
                    if (!limitsAreValid(minute, day, month)) {
                      setGrantError("Limits must be whole numbers greater than or equal to zero.");
                      return;
                    }
                    setGrantError("");
                    setSavingGrant(true);
                    void doCreateGrant({
                      params: { toolkitId: props.toolkit.id },
                      payload: {
                        groupId: grantGroupId,
                        callsPerMinute: parseLimit(minute),
                        callsPerDay: parseLimit(day),
                        callsPerMonth: parseLimit(month),
                      },
                      reactivityKeys: accessWriteKeys,
                    }).then((exit) => {
                      setSavingGrant(false);
                      if (Exit.isFailure(exit)) {
                        setGrantError("Could not grant access. Try again.");
                        return;
                      }
                      setGrantGroupId("");
                      setMinute("");
                      setDay("");
                      setMonth("");
                    });
                  }}
                >
                  <ShieldCheckIcon className="size-3.5" />
                  {savingGrant ? "Granting access…" : "Grant access"}
                </Button>
              </div>
            </div>
          </section>
        </div>

        <DialogFooter>
          <Button type="button" variant="outline" onClick={() => props.onOpenChange(false)}>
            Done
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
