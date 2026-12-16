"use server";

import { revalidatePath } from "next/cache";
import { requireSuperAdmin } from "@/lib/auth/superadmin";
import {
    addAdminVerificationMessage,
    approveVerificationRequest,
    getAdminVerificationRequestDetail,
    listAdminVerificationRequests,
    notifyApplicantIndependentCircleClarification,
    notifyApplicantOfIndependentCircleApproval,
    notifyApplicantOfIndependentCircleRejection,
    notifyApplicantOfVerificationApproval,
    notifyApplicantOfVerificationRejection,
    notifyApplicantVerificationClarification,
    rejectVerificationRequest,
} from "@/lib/data/verification-workflow";

export async function getVerificationRequestsAction() {
    await requireSuperAdmin();
    return await listAdminVerificationRequests();
}

export async function getVerificationRequestDetailAction(requestId: string) {
    await requireSuperAdmin();
    return await getAdminVerificationRequestDetail(requestId);
}

export async function requestMoreVerificationInfoAction(requestId: string, body: string) {
    try {
        const adminDid = await requireSuperAdmin();
        const result = await addAdminVerificationMessage({ requestId, adminDid, body });
        if (result.request.requestType === "independent_circle" && result.targetCircle) {
            await notifyApplicantIndependentCircleClarification({
                applicant: result.applicant,
                admin: result.admin,
                targetCircle: result.targetCircle,
            });

            if (result.targetCircle.handle) {
                revalidatePath(`/circles/${result.targetCircle.handle}`);
                revalidatePath(`/circles/${result.targetCircle.handle}/settings/about`);
            }
            revalidatePath("/circles");
        } else {
            await notifyApplicantVerificationClarification(result.applicant, result.admin);

            if (result.applicant.handle) {
                revalidatePath(`/circles/${result.applicant.handle}/settings/subscription`);
            }
        }
        revalidatePath("/admin");

        return { success: true, message: "Clarification request sent." };
    } catch (error) {
        return {
            success: false,
            message: error instanceof Error ? error.message : "Could not send clarification request.",
        };
    }
}

export async function approveVerificationRequestAction(requestId: string) {
    try {
        const adminDid = await requireSuperAdmin();
        const result = await approveVerificationRequest({ requestId, adminDid });
        if (result.request.requestType === "independent_circle" && result.targetCircle) {
            await notifyApplicantOfIndependentCircleApproval({
                applicant: result.applicant,
                targetCircle: result.targetCircle,
            });

            if (result.targetCircle.handle) {
                revalidatePath(`/circles/${result.targetCircle.handle}`);
                revalidatePath(`/circles/${result.targetCircle.handle}/settings/about`);
            }
            revalidatePath("/circles");
        } else {
            await notifyApplicantOfVerificationApproval(result.applicant);

            if (result.applicant.handle) {
                revalidatePath(`/circles/${result.applicant.handle}/settings/subscription`);
            }
        }
        revalidatePath("/admin");

        return { success: true, message: "Verification request approved." };
    } catch (error) {
        return {
            success: false,
            message: error instanceof Error ? error.message : "Could not approve verification request.",
        };
    }
}

export async function rejectVerificationRequestAction(requestId: string, reason: string) {
    try {
        const adminDid = await requireSuperAdmin();
        const result = await rejectVerificationRequest({ requestId, adminDid, reason });
        if (result.request.requestType === "independent_circle" && result.targetCircle) {
            await notifyApplicantOfIndependentCircleRejection({
                applicant: result.applicant,
                targetCircle: result.targetCircle,
                reason,
            });

            if (result.targetCircle.handle) {
                revalidatePath(`/circles/${result.targetCircle.handle}`);
                revalidatePath(`/circles/${result.targetCircle.handle}/settings/about`);
            }
            revalidatePath("/circles");
        } else {
            await notifyApplicantOfVerificationRejection(result.applicant, reason);

            if (result.applicant.handle) {
                revalidatePath(`/circles/${result.applicant.handle}/settings/subscription`);
            }
        }
        revalidatePath("/admin");

        return { success: true, message: "Verification request rejected." };
    } catch (error) {
        return {
            success: false,
            message: error instanceof Error ? error.message : "Could not reject verification request.",
        };
    }
}
