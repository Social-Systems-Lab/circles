"use server";

import { deleteCircle, getCircleById, getDefaultCircle } from "@/lib/data/circle";
import { getServerSettings } from "@/lib/data/server-settings";
import { FormSubmitResponse } from "@/models/models";
import { revalidatePath } from "next/cache";
import { getAuthenticatedUserDid, isAuthorized } from "@/lib/auth/auth";
import { Feeds, Members, Posts, PrivateMediaCollection, RepositoryCategories, RepositoryDocuments, RepositoryQuotas } from "@/lib/data/db";
import { createRepositoryQuotaStore } from "@/lib/data/repository-quota";
import { clearRepositoryCategoriesForDeletion } from "@/lib/data/repository-category-cleanup";
import { repositoryIdSchema } from "@/models/repository";
import { isSuperAdminDid } from "@/lib/auth/superadmin";
import { features } from "@/lib/data/constants";
import { buildClientCircleDto } from "@/lib/data/client-circle-dto";

export async function getCircleByIdAction(id: string) {
    try {
        const circle = await getCircleById(id);
        return circle ? buildClientCircleDto(circle) : null;
    } catch (error) {
        console.error("Error getting circle by ID:", error);
        throw new Error("Failed to get circle");
    }
}

/**
 * Get statistics about what will be deleted when a circle is deleted
 * @param circleId The ID of the circle
 * @returns Object containing counts of members, feeds, and posts
 */
export async function getCircleDeletionStatsAction(circleId: string) {
    try {
        // Get the circle to be deleted
        const circle = await getCircleById(circleId);
        if (!circle) {
            throw new Error("Circle not found");
        }

        // Count members
        const membersCount = await Members.countDocuments({ circleId });

        // Count feeds and posts
        const feeds = await Feeds.find({ circleId }).toArray();
        const feedIds = feeds.map((feed) => feed._id.toString());
        const feedsCount = feeds.length;

        // Count posts across all feeds
        let postsCount = 0;
        for (const feedId of feedIds) {
            const count = await Posts.countDocuments({ feedId });
            postsCount += count;
        }

        // Check if this is a user account
        const isUser = circle.circleType === "user";

        return {
            success: true,
            stats: {
                membersCount,
                feedsCount,
                postsCount,
                isUser,
            },
        };
    } catch (error) {
        console.error("Error getting circle deletion stats:", error);
        return {
            success: false,
            message: error instanceof Error ? error.message : "An unknown error occurred",
        };
    }
}

async function isDefaultCircle(circleId: string) {
    const settings = await getServerSettings();
    const id = circleId.toLowerCase();
    return settings.defaultCircleId?.toString().toLowerCase() === id ||
        (await getDefaultCircle(settings))._id?.toString().toLowerCase() === id;
}

// This is a separate action for deleting a circle
export async function deleteCircleAction(circleId: string, confirmationName: string): Promise<FormSubmitResponse> {
    try {
        // Get authenticated user DID
        const userDid = await getAuthenticatedUserDid();
        if (!userDid) {
            return {
                success: false,
                message: "You need to be logged in to delete a circle",
            };
        }

        // Get the circle to be deleted
        const circle = await getCircleById(circleId);
        if (!circle) {
            return {
                success: false,
                message: "Circle not found",
            };
        }

        // Check if this is the default circle (which shouldn't be deletable)
        if (await isDefaultCircle(circleId)) {
            return {
                success: false,
                message: "Cannot delete the default circle",
            };
        }

        // Check if user has admin permissions for this circle
        const isAdmin = await isAuthorized(userDid, circleId, features.communities.delete);
        if (!isAdmin) {
            return {
                success: false,
                message: "You don't have permission to delete this circle. Only admins can delete circles.",
            };
        }

        // Verify the confirmation name matches the circle name
        if (confirmationName !== circle.name) {
            return {
                success: false,
                message: "Confirmation name does not match circle name",
            };
        }

        // Delete the circle
        await deleteCircle(circleId);

        // Revalidate paths
        revalidatePath("/circles");
        revalidatePath(`/circles/${circle.handle}`);

        return {
            success: true,
            message: "Circle deleted successfully",
            data: { redirectTo: "/circles" },
        };
    } catch (error) {
        console.error("Error deleting circle:", error);
        return {
            success: false,
            message: error instanceof Error ? error.message : "An unknown error occurred",
        };
    }
}

export async function manageRepositoryDeletionAction(
    circleId: string,
    confirmationName: string,
    operation: "clear-categories" | "resume-uploads",
): Promise<FormSubmitResponse> {
    if (
        !repositoryIdSchema.safeParse(circleId).success ||
        (operation !== "clear-categories" && operation !== "resume-uploads")
    ) {
        return { success: false, message: "Invalid Repository maintenance request." };
    }
    try {
        const actor = await getAuthenticatedUserDid();
        if (
            !actor ||
            (!(await isSuperAdminDid(actor)) && !(await isAuthorized(actor, circleId, features.communities.delete)))
        ) {
            return { success: false, message: "You are not authorized to manage Repository deletion for this Circle." };
        }
        const circle = await getCircleById(circleId);
        if (!circle || typeof circle.name !== "string" || confirmationName !== circle.name) {
            return { success: false, message: "The confirmation name does not match the Circle name." };
        }

        const quota = createRepositoryQuotaStore(RepositoryQuotas, RepositoryDocuments, PrivateMediaCollection);
        if (operation === "resume-uploads") {
            if (!(await quota.resumeCircleUploads(circleId))) {
                return {
                    success: false,
                    message:
                        "A Circle deletion worker may still be running or its outcome is uncertain. Uploads remain closed.",
                };
            }
            return { success: true, message: "Repository upload admission is open." };
        }

        if (await isDefaultCircle(circleId)) {
            return { success: false, message: "Cannot clear Repository categories on the default Circle." };
        }

        const remaining = await clearRepositoryCategoriesForDeletion(circleId, {
            categories: RepositoryCategories,
            documents: RepositoryDocuments,
            quota,
        });
        revalidatePath(`/circles/${circle.handle}/repository`);
        return {
            success: true,
            message: remaining
                ? "Cleared a batch of categories. Repeat to clear the remaining categories."
                : "Repository categories cleared. Affected files are now Uncategorised.",
        };
    } catch (error) {
        console.error("Repository deletion maintenance failed:", error);
        return { success: false, message: "Repository maintenance could not be completed. Please retry." };
    }
}
