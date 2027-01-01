"use server";

import { getCircleById, getCirclePath } from "@/lib/data/circle";
import { ACCESS_SETTINGS_CONFLICT, saveCircleAccessSettings } from "@/lib/data/circle-access-settings";
import { recoverCircleRepositoryPublication } from "@/lib/data/repository-publication";
import { Circles } from "@/lib/data/db";
import type { FormSubmitResponse } from "@/models/models";
import { revalidatePath } from "next/cache";
import { getAuthenticatedUserDid, isAuthorized } from "@/lib/auth/auth";
import { features } from "@/lib/data/constants";
import { accessRuleSelection, validateAccessRules, type AccessRulesPatch } from "@/lib/data/repository-rules";
import { repositoryIdSchema } from "@/models/repository";
import { boundedSafeParse } from "@/lib/security/bounded-input";
import { z } from "zod";

const submission = z.strictObject({
    _id: repositoryIdSchema,
    version: repositoryIdSchema.nullable(),
    accessRules: z.unknown(),
});

type AccessRulesResponse = FormSubmitResponse & { conflict?: true; version?: string };

export async function saveAccessRules(values: {
    _id: string;
    version: string | null;
    accessRules: AccessRulesPatch;
}): Promise<AccessRulesResponse> {
    const input = boundedSafeParse(submission, values, { maxArrayItems: 500 });
    if (!input.success) return { success: false, message: "Invalid Access Rules submission." };
    const { _id, version, accessRules } = input.data;

    try {
        const userDid = await getAuthenticatedUserDid();
        if (!userDid) return { success: false, message: "You need to be logged in to edit circle settings" };
        const circle = await getCircleById(_id);
        if (!circle || !(await isAuthorized(userDid, _id, features.settings.edit_access_rules))) {
            return { success: false, message: "You are not authorized to edit circle settings" };
        }
        if ((circle.accessSettingsVersion ?? null) !== version) {
            return { success: false, conflict: true, message: ACCESS_SETTINGS_CONFLICT };
        }

        const patch = validateAccessRules(accessRules, circle.userGroups ?? []);
        const changes: Record<string, string[]> = {};
        for (const [module, rules] of Object.entries(patch)) {
            for (const [rule, groups] of Object.entries(rules)) {
                const existing = accessRuleSelection(module, rule, circle.accessRules, circle.userGroups ?? []);
                if (existing.length === groups.length && groups.every((group) => existing.includes(group))) continue;
                changes[`accessRules.${module}.${rule}`] = groups;
            }
        }
        if (!Object.keys(changes).length) return { success: true, message: "No Access Rules changes to save." };

        await recoverCircleRepositoryPublication(_id);
        const saved = await saveCircleAccessSettings(circle, userDid, changes, Circles);
        if (!saved) return { success: false, conflict: true, message: ACCESS_SETTINGS_CONFLICT };

        revalidatePath(`${await getCirclePath(circle)}settings/access-rules`);
        return { success: true, version: saved, message: "Access rules updated successfully" };
    } catch (error) {
        return {
            success: false,
            message: error instanceof Error ? error.message : "Failed to save circle access rules.",
        };
    }
}
