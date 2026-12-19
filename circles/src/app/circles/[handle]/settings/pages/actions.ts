"use server";

import { getCircleById, getCirclePath, updateCircle } from "@/lib/data/circle";
import { Circle, FormSubmitResponse } from "@/models/models";
import { revalidatePath } from "next/cache";
import { getAuthenticatedUserDid, isAuthorized } from "@/lib/auth/auth";
import { features, modules } from "@/lib/data/constants";
import { isSuperAdminDid } from "@/lib/auth/superadmin";
import { inspectInputBounds } from "@/lib/security/bounded-input";
import { isRepositoryBackendEnabled } from "@/lib/data/repository-access";

export async function savePages(values: { _id: any; enabledModules: string[] }): Promise<FormSubmitResponse> {
    if (inspectInputBounds(values) || !Array.isArray(values.enabledModules) || values.enabledModules.length > 100) {
        return { success: false, message: "Invalid input: too many enabled modules" };
    }

    let circle: Partial<Circle> = {
        _id: values._id,
        enabledModules: values.enabledModules,
    };

    // check if user is authorized to edit circle settings
    const userDid = await getAuthenticatedUserDid();
    if (!userDid) {
        return { success: false, message: "You need to be logged in to edit circle settings" };
    }

    let authorized = await isAuthorized(userDid, circle._id ?? "", features.settings.edit_pages);
    try {
        if (!authorized) {
            return { success: false, message: "You are not authorized to edit circle settings" };
        }

        // make sure the circle exists
        let existingCircle = await getCircleById(values._id);
        if (!existingCircle) {
            throw new Error("Circle not found");
        }
        const fundingWasEnabled = existingCircle.enabledModules?.includes("funding") ?? false;
        const fundingWillBeEnabled = values.enabledModules.includes("funding");

        if (fundingWillBeEnabled && existingCircle.circleType !== "circle") {
            return { success: false, message: "Funding Needs can only be enabled on circles in this MVP." };
        }

        if (fundingWasEnabled !== fundingWillBeEnabled && !(await isSuperAdminDid(userDid))) {
            return { success: false, message: "Only Super Admins can enable or disable Funding Needs." };
        }

        // go through all modules and see which should be enabled
        const repositoryAvailable = isRepositoryBackendEnabled();
        let enabledModules = modules.filter((module) => {
            if (module.handle === "repository" && !repositoryAvailable) {
                return existingCircle.enabledModules?.includes("repository");
            }
            if (module.readOnly) {
                return true;
            }

            return circle.enabledModules?.includes(module.handle);
        });

        circle.enabledModules = enabledModules.map((module) => module.handle);

        // update the circle
        await updateCircle(circle, userDid);

        // clear page cache
        let circlePath = await getCirclePath(circle);
        revalidatePath(`${circlePath}`);
        revalidatePath(`${circlePath}settings/pages`);

        return { success: true, message: "Circle modules saved successfully" };
    } catch (error) {
        if (error instanceof Error) {
            return { success: false, message: error.message };
        } else {
            return { success: false, message: "Failed to save circle modules. " + JSON.stringify(error) };
        }
    }
}
