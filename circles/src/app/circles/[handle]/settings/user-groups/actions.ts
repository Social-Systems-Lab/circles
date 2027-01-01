"use server";

import { getCirclePath } from "@/lib/data/circle";
import {
    ACCESS_SETTINGS_CONFLICT,
    getUserGroupSettingsChanges,
    saveCircleAccessSettings,
} from "@/lib/data/circle-access-settings";
import { recoverCircleRepositoryPublication } from "@/lib/data/repository-publication";
import { Circles, Members } from "@/lib/data/db";
import { type FormSubmitResponse, type UserGroup, userGroupSchema } from "@/models/models";
import { repositoryIdSchema } from "@/models/repository";
import { revalidatePath } from "next/cache";
import { getAuthenticatedUserDid, isAuthorized } from "@/lib/auth/auth";
import { features } from "@/lib/data/constants";
import { boundedSafeParse } from "@/lib/security/bounded-input";
import { z } from "zod";
import { ObjectId } from "mongodb";

const submission = z.strictObject({
    _id: repositoryIdSchema,
    version: repositoryIdSchema.nullable(),
    userGroups: z.array(userGroupSchema).max(500),
});

export async function saveUserGroups(values: {
    _id: string;
    version: string | null;
    userGroups: UserGroup[];
}): Promise<FormSubmitResponse & { version?: string }> {
    const input = boundedSafeParse(submission, values, { maxArrayItems: 500 });
    if (!input.success) return { success: false, message: "Invalid user groups." };
    const { _id, userGroups, version } = input.data;
    const handles = userGroups.map(({ handle }) => handle);
    if (new Set(handles).size !== handles.length || handles.some((handle) => !handle || handle === "everyone")) {
        return { success: false, message: "User group handles must be unique, nonempty, and cannot be “everyone”." };
    }

    try {
        const userDid = await getAuthenticatedUserDid();
        if (!userDid) return { success: false, message: "You need to be logged in to edit circle settings" };
        const circle = await Circles.findOne({ _id: new ObjectId(_id) });
        if (!circle || !(await isAuthorized(userDid, _id, features.settings.edit_user_groups))) {
            return { success: false, message: "You are not authorized to edit circle settings" };
        }
        if ((circle.accessSettingsVersion ?? null) !== version) {
            return { success: false, message: ACCESS_SETTINGS_CONFLICT };
        }
        const changes = await getUserGroupSettingsChanges(circle, userGroups, Members);
        await recoverCircleRepositoryPublication(_id);
        const saved = await saveCircleAccessSettings(circle, userDid, changes, Circles);
        if (!saved) return { success: false, message: ACCESS_SETTINGS_CONFLICT };

        revalidatePath(`${await getCirclePath(circle)}settings`, "layout");
        return { success: true, version: saved, message: "Circle user groups saved successfully" };
    } catch (error) {
        return {
            success: false,
            message: error instanceof Error ? error.message : "Failed to save circle user groups.",
        };
    }
}
