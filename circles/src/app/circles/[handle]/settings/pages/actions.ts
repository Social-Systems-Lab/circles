"use server";

import { getCircleById, getCirclePath, updateCircle } from "@/lib/data/circle";
import type { FormSubmitResponse } from "@/models/models";
import { revalidatePath } from "next/cache";
import { getAuthenticatedUserDid, isAuthorized } from "@/lib/auth/auth";
import { features, hiddenPublicModuleHandles, modules } from "@/lib/data/constants";
import { isSuperAdminDid } from "@/lib/auth/superadmin";
import { inspectInputBounds } from "@/lib/security/bounded-input";
import { isRepositoryBackendEnabled } from "@/lib/data/repository-access";
import { configuredMeetingOrigin } from "@/lib/event-meeting";
import { z } from "zod";

const pagesUpdate = z.strictObject({
    circleId: z.string().regex(/^[0-9a-f]{24}$/i),
    changes: z.array(z.strictObject({ handle: z.string(), enabled: z.boolean() })).max(100),
    planEvent: z.boolean(),
});

export async function savePages(values: z.input<typeof pagesUpdate>): Promise<FormSubmitResponse> {
    if (inspectInputBounds(values)) return { success: false, message: "Invalid module settings" };
    const parsed = pagesUpdate.safeParse(values);
    if (!parsed.success) return { success: false, message: "Invalid module settings" };
    const { circleId, changes, planEvent } = parsed.data;

    const userDid = await getAuthenticatedUserDid();
    if (!userDid) return { success: false, message: "You need to be logged in to edit circle settings" };

    try {
        if (!(await isAuthorized(userDid, circleId, features.settings.edit_pages))) {
            return { success: false, message: "You are not authorized to edit circle settings" };
        }
        const circle = await getCircleById(circleId);
        if (!circle) throw new Error("Circle not found");

        const requested = new Map(changes.map(({ handle, enabled }) => [handle, enabled]));
        if (requested.size !== changes.length) throw new Error("Invalid module settings");
        const enabledModules = new Set(circle.enabledModules ?? []);
        if (planEvent &&
            (!configuredMeetingOrigin(process.env) || circle.circleType !== "user" || circle.did !== userDid ||
                changes.some(({ handle, enabled }) => handle !== "events" || !enabled) ||
                (!requested.has("events") && !enabledModules.has("events")))) {
            throw new Error("Event planning is unavailable");
        }

        const showRepository = isRepositoryBackendEnabled();
        for (const { handle, enabled } of changes) {
            const definition = modules.find((item) => item.handle === handle);
            if (!definition || definition.readOnly ||
                (handle === "repository" ? !showRepository : hiddenPublicModuleHandles.includes(handle))) {
                throw new Error("This module cannot be changed");
            }
            if (handle === "funding") {
                if (enabled && circle.circleType !== "circle") {
                    throw new Error("Funding Needs can only be enabled on circles in this MVP.");
                }
                if (!(await isSuperAdminDid(userDid))) {
                    throw new Error("Only Super Admins can enable or disable Funding Needs.");
                }
            }
            if (enabled) enabledModules.add(handle);
            else enabledModules.delete(handle);
        }

        if (changes.length > 0) {
            for (const definition of modules) {
                if (definition.readOnly) enabledModules.add(definition.handle);
            }
            await updateCircle(
                { _id: circleId, enabledModules: [...enabledModules] },
                userDid,
                undefined,
                { enabledModules: circle.enabledModules ?? null },
            );
        }

        const circlePath = await getCirclePath(circle);
        revalidatePath(circlePath);
        revalidatePath(`${circlePath}settings/pages`);
        return { success: true, message: "Circle modules saved successfully" };
    } catch (error) {
        return {
            success: false,
            message: error instanceof Error ? error.message : "Failed to save circle modules.",
        };
    }
}
