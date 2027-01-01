import { ObjectId, type Collection } from "mongodb";
import type { Circle, Member } from "@/models/models";
import { defaultUserGroups } from "./constants";
import { assertCircleWritesAllowed } from "./circle-lifecycle-policy";
import { repositoryPublicationIdle } from "./repository-publication";

export const ACCESS_SETTINGS_CONFLICT =
    "Access settings changed or a Repository upload is being finalized. Reload settings before saving again.";

export async function saveCircleAccessSettings(
    circle: Circle,
    actor: string,
    changes: Record<string, string[] | Circle["userGroups"]>,
    circles: Collection<Circle>,
) {
    await assertCircleWritesAllowed(circle);
    if (circle.circleType === "user" && circle.did !== actor) {
        throw new Error("Unauthorized: Cannot update another user's circle profile.");
    }
    const version = new ObjectId().toHexString();
    const result = await circles.updateOne(
        {
            _id: new ObjectId(circle._id),
            accessSettingsVersion: circle.accessSettingsVersion ?? { $exists: false },
            ...repositoryPublicationIdle,
            ...(circle.circleType === "user"
                ? { circleType: "user", did: actor }
                : { $or: [{ moderationStatus: "active" }, { moderationStatus: { $exists: false } }] }),
        },
        { $set: { ...changes, accessSettingsVersion: version } },
    );
    return result.matchedCount ? version : null;
}

export async function getUserGroupSettingsChanges(
    circle: Circle,
    groups: NonNullable<Circle["userGroups"]>,
    members: Collection<Member>,
): Promise<Record<string, string[] | Circle["userGroups"]>> {
    const existing = new Map(circle.userGroups?.map((group) => [group.handle, group]));
    const submitted = new Set(groups.map(({ handle }) => handle));
    const builtIns = new Set(defaultUserGroups.map(({ handle }) => handle));
    const removed = [...existing.keys()].filter((handle) => !submitted.has(handle));
    if (removed.some((handle) => builtIns.has(handle) || existing.get(handle)?.readOnly)) {
        throw new Error("Built-in groups cannot be removed.");
    }
    const retired = new Set(circle.retiredUserGroupHandles);
    const added = groups.map(({ handle }) => handle).filter((handle) => !existing.has(handle) && !builtIns.has(handle));
    const ruleChanges: Record<string, string[]> = {};
    for (const [module, rules] of Object.entries(circle.accessRules ?? {})) {
        for (const [rule, allowed] of Object.entries(rules ?? {})) {
            // The path is used in a MongoDB update, including for older persisted settings.
            if (!/^[a-zA-Z0-9_-]+$/.test(module) || !/^[a-zA-Z0-9_-]+$/.test(rule) || !Array.isArray(allowed)) continue;
            if (added.some((handle) => allowed.includes(handle))) {
                throw new Error("A new group uses a previously assigned handle. Choose a different handle.");
            }
            const remaining = allowed.filter((handle) => !removed.includes(handle));
            if (remaining.length !== allowed.length) ruleChanges[`accessRules.${module}.${rule}`] = remaining;
        }
    }
    if (
        added.some((handle) => retired.has(handle)) ||
        (added.length && (await members.findOne({ circleId: circle._id.toString(), userGroups: { $in: added } })))
    ) {
        throw new Error("A new group uses a previously assigned handle. Choose a different handle.");
    }
    return {
        ...ruleChanges,
        userGroups: groups.map((group) => ({
            ...group,
            readOnly: builtIns.has(group.handle) || existing.get(group.handle)?.readOnly === true,
        })),
        ...(removed.length && { retiredUserGroupHandles: [...retired, ...removed] }),
    };
}
