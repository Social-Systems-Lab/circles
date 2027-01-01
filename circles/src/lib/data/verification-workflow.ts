import { REPOSITORY_PUBLICATION_BUSY, recoverCircleRepositoryPublication, repositoryPublicationIdle } from "./repository-publication";
import { Circles, db } from "@/lib/data/db";
import { isPlatformAdminAccount, platformAdminAccountFilter } from "@/lib/auth/superadmin";
import { activateUserAccount } from "@/lib/data/account-lifecycle";
import { sendEmail } from "@/lib/data/email";
import { sendNotifications } from "@/lib/data/notifications";
import { saveVerificationFile } from "@/lib/data/storage";
import { serializeVerificationAttachment } from "@/lib/data/verification-attachment-access";
import {
    Circle,
    FileInfo,
    UserPrivate,
    VerificationMessage,
    VerificationRequest,
    VerificationRequestStatus,
    VerificationRequestType,
} from "@/models/models";
import { ObjectId } from "mongodb";
import { getUserPrivate } from "./user";
import { getCircleById } from "./circle";

export const ACTIVE_VERIFICATION_REQUEST_STATUSES = [
    "pending",
    "submitted",
    "awaiting_admin",
    "awaiting_applicant",
] as const;

export type ActiveVerificationRequestStatus = (typeof ACTIVE_VERIFICATION_REQUEST_STATUSES)[number];

const verificationRequestsCollection = () => db.collection<VerificationRequest>("verifications");
const verificationMessagesCollection = () => db.collection<VerificationMessage>("verificationMessages");
const getEmailBaseUrl = (): string => (process.env.CIRCLES_URL || "http://localhost:3000").replace(/\/+$/, "");

const sendVerificationUpdateEmail = async ({
    recipient,
    subject,
    actionUrl,
}: {
    recipient: UserPrivate;
    subject: string;
    actionUrl: string;
}) => {
    if (recipient.emailVerificationUpdates !== true || !recipient.email) {
        return;
    }

    const baseUrl = getEmailBaseUrl();
    try {
        await sendEmail({
            to: recipient.email,
            templateAlias: "notification-reminder",
            templateModel: {
                name: recipient.name || recipient.handle || "there",
                notifications: [subject],
                actionUrl: `${baseUrl}${actionUrl}`,
                productUrl: baseUrl,
                introText: subject,
                bodyText: "Click the button below to review this on Kamooni.",
                summaryText: subject,
                actionText: "Review Update",
            },
        });
    } catch (error) {
        console.error("Failed to send verification update email:", error);
    }
};

export const normalizeVerificationRequestStatus = (
    status?: VerificationRequestStatus,
): Exclude<VerificationRequestStatus, "pending"> => {
    if (!status || status === "pending") {
        return "submitted";
    }

    return status;
};

export const normalizeVerificationRequestType = (requestType?: VerificationRequestType): VerificationRequestType =>
    requestType === "independent_circle" ? "independent_circle" : "profile";

const getProfileVerificationRequestQuery = (userDid: string) => ({
    userDid,
    $or: [{ requestType: "profile" as const }, { requestType: { $exists: false } }],
});

export const getVerificationRequestSubmittedAt = (request: VerificationRequest): Date =>
    request.submittedAt ?? request.requestedAt ?? request.updatedAt ?? request.reviewedAt ?? new Date();

export const getVerificationRequestUpdatedAt = (request: VerificationRequest): Date =>
    request.updatedAt ?? request.latestMessageAt ?? getVerificationRequestSubmittedAt(request);

export const isVerificationRequestActive = (request: VerificationRequest): boolean =>
    ACTIVE_VERIFICATION_REQUEST_STATUSES.includes((request.status ?? "submitted") as ActiveVerificationRequestStatus);

export const canApplicantReplyToVerificationRequest = (request: VerificationRequest): boolean => {
    const status = normalizeVerificationRequestStatus(request.status);
    return status !== "approved" && status !== "rejected";
};

export const serializeVerificationRequest = (request: VerificationRequest) => ({
    id: request._id?.toString?.() ?? "",
    userDid: request.userDid,
    requestType: normalizeVerificationRequestType(request.requestType),
    targetCircleId: request.targetCircleId ?? null,
    status: normalizeVerificationRequestStatus(request.status),
    submittedAt: getVerificationRequestSubmittedAt(request).toISOString(),
    updatedAt: getVerificationRequestUpdatedAt(request).toISOString(),
    latestMessageAt: request.latestMessageAt?.toISOString() ?? null,
    reviewedAt: request.reviewedAt?.toISOString() ?? null,
    reviewedBy: request.reviewedBy ?? null,
    decisionReason: request.decisionReason ?? null,
});

export const serializeVerificationMessage = (
    message: VerificationMessage,
    senderName: string,
    senderPictureUrl?: string,
) => ({
    id: message._id?.toString?.() ?? "",
    requestId: message.requestId,
    senderDid: message.senderDid,
    senderRole: message.senderRole,
    senderName,
    senderPictureUrl: senderPictureUrl ?? null,
    body: message.body,
    attachments: (message.attachments ?? []).map((file, index) =>
        serializeVerificationAttachment(file, message._id?.toString?.() ?? "", index),
    ),
    createdAt: message.createdAt.toISOString(),
});

const getNormalizedHostname = (value?: string | null): string | null => {
    if (!value) {
        return null;
    }

    try {
        const url = /^https?:\/\//i.test(value) ? new URL(value) : new URL(`https://${value}`);
        return url.hostname.toLowerCase().replace(/^www\./, "");
    } catch {
        return null;
    }
};

const getNormalizedEmailDomain = (value?: string | null): string | null => {
    const domain = value?.trim().toLowerCase().split("@")[1];
    return domain ? domain.replace(/^www\./, "") : null;
};

const getOrganizationClaimReview = (circle?: Partial<Circle> | null) => {
    if (!circle || circle.representsOrganization !== true) {
        return null;
    }

    const websiteDomain = getNormalizedHostname(circle.websiteUrl);
    const emailDomain = getNormalizedEmailDomain(circle.officialEmail);
    const domainsAlign =
        websiteDomain && emailDomain
            ? emailDomain === websiteDomain || emailDomain.endsWith(`.${websiteDomain}`)
            : null;

    return {
        representsOrganization: true,
        organizationName: circle.organizationName?.trim() || circle.name || "",
        websiteUrl: circle.websiteUrl ?? "",
        officialEmail: circle.officialEmail ?? "",
        websiteDomain,
        emailDomain,
        domainsAlign,
    };
};

export async function getVerificationAdmins(excludeDid?: string): Promise<UserPrivate[]> {
    const admins = await Circles.find({
        ...platformAdminAccountFilter,
        ...(excludeDid ? { did: { $ne: excludeDid } } : {}),
    }).toArray();
    const adminDids = admins.map((admin) => admin.did).filter((did): did is string => typeof did === "string" && !!did);
    const recipients = await Promise.all(adminDids.map(getUserPrivate));
    return recipients.filter((admin) => isPlatformAdminAccount(admin));
}

export async function getLatestVerificationRequestForUser(userDid: string): Promise<VerificationRequest | null> {
    return await verificationRequestsCollection()
        .find(getProfileVerificationRequestQuery(userDid))
        .sort({ submittedAt: -1, requestedAt: -1, updatedAt: -1, reviewedAt: -1, _id: -1 })
        .limit(1)
        .next();
}

export async function getActiveVerificationRequestForUser(userDid: string): Promise<VerificationRequest | null> {
    return await verificationRequestsCollection()
        .find({
            ...getProfileVerificationRequestQuery(userDid),
            status: { $in: [...ACTIVE_VERIFICATION_REQUEST_STATUSES] },
        })
        .sort({ submittedAt: -1, requestedAt: -1, updatedAt: -1, _id: -1 })
        .limit(1)
        .next();
}

export async function getActiveVerificationRequestForIndependentCircle(
    circleId: string,
): Promise<VerificationRequest | null> {
    return await verificationRequestsCollection()
        .find({
            requestType: "independent_circle",
            targetCircleId: circleId,
            status: { $in: [...ACTIVE_VERIFICATION_REQUEST_STATUSES] },
        })
        .sort({ submittedAt: -1, requestedAt: -1, updatedAt: -1, _id: -1 })
        .limit(1)
        .next();
}

export async function getLatestVerificationRequestForIndependentCircle(
    circleId: string,
    userDid: string,
): Promise<VerificationRequest | null> {
    return await verificationRequestsCollection()
        .find({
            requestType: "independent_circle",
            targetCircleId: circleId,
            userDid,
        })
        .sort({ submittedAt: -1, requestedAt: -1, updatedAt: -1, reviewedAt: -1, _id: -1 })
        .limit(1)
        .next();
}

export async function getVerificationMessagesForRequest(requestId: string): Promise<VerificationMessage[]> {
    return await verificationMessagesCollection().find({ requestId }).sort({ createdAt: 1, _id: 1 }).toArray();
}

export async function createVerificationRequest(params: {
    userDid: string;
    requestType?: VerificationRequestType;
    targetCircleId?: string;
}): Promise<VerificationRequest> {
    const requestType = normalizeVerificationRequestType(params.requestType);
    const existingRequest =
        requestType === "independent_circle" && params.targetCircleId
            ? await getActiveVerificationRequestForIndependentCircle(params.targetCircleId)
            : await getActiveVerificationRequestForUser(params.userDid);
    if (existingRequest) {
        return existingRequest;
    }

    const now = new Date();
    const request: VerificationRequest = {
        _id: new ObjectId(),
        userDid: params.userDid,
        requestType,
        ...(requestType === "independent_circle" && params.targetCircleId
            ? { targetCircleId: params.targetCircleId }
            : {}),
        status: "submitted",
        requestedAt: now,
        submittedAt: now,
        updatedAt: now,
        latestMessageAt: now,
    };

    await verificationRequestsCollection().insertOne(request);
    return request;
}

export async function getVerificationRequestById(requestId: string): Promise<VerificationRequest | null> {
    if (!ObjectId.isValid(requestId)) {
        return null;
    }

    return await verificationRequestsCollection().findOne({ _id: new ObjectId(requestId) });
}

const saveVerificationAttachments = async (
    files: File[],
    requestId: string,
    messageId: string,
): Promise<FileInfo[]> => {
    const attachments: FileInfo[] = [];

    for (const file of files) {
        if (!(file instanceof File) || file.size === 0) {
            continue;
        }

        const saved = await saveVerificationFile(file, requestId, messageId);
        attachments.push(saved);
    }

    return attachments;
};

export async function addApplicantVerificationMessage(params: {
    requestId: string;
    applicantDid: string;
    body: string;
    files?: File[];
}): Promise<{
    request: VerificationRequest;
    message: VerificationMessage;
    applicant: UserPrivate;
    targetCircle?: { id: string; handle?: string; name?: string } | null;
}> {
    const request = await getVerificationRequestById(params.requestId);
    if (!request) {
        throw new Error("Verification request not found.");
    }
    if (request.userDid !== params.applicantDid) {
        throw new Error("Unauthorized.");
    }
    if (!canApplicantReplyToVerificationRequest(request)) {
        throw new Error("This verification request is closed.");
    }

    const applicant = await getUserPrivate(params.applicantDid);
    const requestType = normalizeVerificationRequestType(request.requestType);
    let targetCircle: { id: string; handle?: string; name?: string } | null = null;

    if (requestType === "independent_circle" && request.targetCircleId) {
        const circle = await getCircleById(request.targetCircleId);
        if (circle) {
            targetCircle = {
                id: request.targetCircleId,
                handle: circle.handle ?? "",
                name: circle.name ?? "Untitled circle",
            };
        }
    }

    const trimmedBody = params.body.trim();
    const messageId = new ObjectId();
    const attachments = await saveVerificationAttachments(
        params.files ?? [],
        request._id!.toString(),
        messageId.toString(),
    );
    if (!trimmedBody && attachments.length === 0) {
        throw new Error("Add a message or an attachment.");
    }

    const now = new Date();
    const message: VerificationMessage = {
        _id: messageId,
        requestId: request._id!.toString(),
        senderDid: applicant.did!,
        senderRole: "applicant",
        body: trimmedBody,
        attachments,
        createdAt: now,
    };

    await verificationMessagesCollection().insertOne(message);
    await verificationRequestsCollection().updateOne(
        { _id: request._id },
        {
            $set: {
                status: "awaiting_admin",
                updatedAt: now,
                latestMessageAt: now,
            },
        },
    );

    return {
        request: {
            ...request,
            status: "awaiting_admin",
            updatedAt: now,
            latestMessageAt: now,
        },
        message,
        applicant,
        targetCircle,
    };
}

export async function addAdminVerificationMessage(params: {
    requestId: string;
    adminDid: string;
    body: string;
}): Promise<{
    request: VerificationRequest;
    message: VerificationMessage;
    admin: UserPrivate;
    applicant: UserPrivate;
    targetCircle?: { id: string; handle?: string; name?: string } | null;
}> {
    const request = await getVerificationRequestById(params.requestId);
    if (!request) {
        throw new Error("Verification request not found.");
    }

    const status = normalizeVerificationRequestStatus(request.status);
    if (status === "approved" || status === "rejected") {
        throw new Error("This verification request is closed.");
    }

    const admin = await getUserPrivate(params.adminDid);
    if (!isPlatformAdminAccount(admin)) {
        throw new Error("Unauthorized.");
    }

    const trimmedBody = params.body.trim();
    if (!trimmedBody) {
        throw new Error("Clarification message is required.");
    }

    const applicant = await getUserPrivate(request.userDid);
    const requestType = normalizeVerificationRequestType(request.requestType);
    let targetCircle: { id: string; handle?: string; name?: string } | null = null;

    if (requestType === "independent_circle") {
        if (!request.targetCircleId) {
            throw new Error("Independent circle request is missing a target circle.");
        }

        const circle = await getCircleById(request.targetCircleId);
        if (!circle) {
            throw new Error("Target circle not found.");
        }

        targetCircle = {
            id: request.targetCircleId,
            handle: circle.handle ?? "",
            name: circle.name ?? "Untitled circle",
        };
    }

    const now = new Date();
    const message: VerificationMessage = {
        _id: new ObjectId(),
        requestId: request._id!.toString(),
        senderDid: admin.did!,
        senderRole: "admin",
        body: trimmedBody,
        attachments: [],
        createdAt: now,
    };

    await verificationMessagesCollection().insertOne(message);
    await verificationRequestsCollection().updateOne(
        { _id: request._id },
        {
            $set: {
                status: "awaiting_applicant",
                updatedAt: now,
                latestMessageAt: now,
            },
        },
    );

    return {
        request: {
            ...request,
            status: "awaiting_applicant",
            updatedAt: now,
            latestMessageAt: now,
        },
        message,
        admin,
        applicant,
        targetCircle,
    };
}

export async function setVerificationCirclePublishStatus(
    circleId: string,
    publishStatus: "published" | "draft",
    circles = Circles,
    recover = recoverCircleRepositoryPublication,
) {
    await recover(circleId);
    const result = await circles.updateOne(
        { _id: new ObjectId(circleId), ...repositoryPublicationIdle },
        { $set: { publishStatus } },
    );
    if (!result.matchedCount) throw new Error(REPOSITORY_PUBLICATION_BUSY);
}

export async function approveVerificationRequest(params: { requestId: string; adminDid: string }): Promise<{
    request: VerificationRequest;
    applicant: UserPrivate;
    targetCircle?: { id: string; handle?: string; name?: string } | null;
}> {
    const request = await getVerificationRequestById(params.requestId);
    if (!request) {
        throw new Error("Verification request not found.");
    }

    const admin = await getUserPrivate(params.adminDid);
    if (!isPlatformAdminAccount(admin)) {
        throw new Error("Unauthorized.");
    }

    const status = normalizeVerificationRequestStatus(request.status);
    if (status === "approved" || status === "rejected") {
        throw new Error("This verification request is already closed.");
    }

    const applicant = await getUserPrivate(request.userDid);
    const now = new Date();
    const requestType = normalizeVerificationRequestType(request.requestType);

    let targetCircle: { id: string; handle?: string; name?: string } | null = null;

    if (requestType === "independent_circle") {
        if (!request.targetCircleId) {
            throw new Error("Independent circle request is missing a target circle.");
        }

        const circle = await getCircleById(request.targetCircleId);
        if (!circle) {
            throw new Error("Target circle not found.");
        }

        await setVerificationCirclePublishStatus(request.targetCircleId, "published");

        targetCircle = {
            id: request.targetCircleId,
            handle: circle.handle ?? "",
            name: circle.name ?? "Untitled circle",
        };
    } else {
        if (!applicant?._id) {
            throw new Error("Applicant user record not found.");
        }
        await activateUserAccount(applicant._id as string, admin.did!);
    }

    await verificationRequestsCollection().updateOne(
        { _id: request._id },
        {
            $set: {
                status: "approved",
                updatedAt: now,
                reviewedAt: now,
                reviewedBy: admin.did,
            },
        },
    );

    return {
        request: {
            ...request,
            status: "approved",
            updatedAt: now,
            reviewedAt: now,
            reviewedBy: admin.did,
        },
        applicant,
        targetCircle,
    };
}

export async function rejectVerificationRequest(params: {
    requestId: string;
    adminDid: string;
    reason: string;
}): Promise<{
    request: VerificationRequest;
    applicant: UserPrivate;
    admin: UserPrivate;
    targetCircle?: { id: string; handle?: string; name?: string } | null;
}> {
    const request = await getVerificationRequestById(params.requestId);
    if (!request) {
        throw new Error("Verification request not found.");
    }

    const admin = await getUserPrivate(params.adminDid);
    if (!isPlatformAdminAccount(admin)) {
        throw new Error("Unauthorized.");
    }

    const status = normalizeVerificationRequestStatus(request.status);
    if (status === "approved" || status === "rejected") {
        throw new Error("This verification request is already closed.");
    }

    const reason = params.reason.trim();
    if (!reason) {
        throw new Error("A rejection reason is required.");
    }

    const applicant = await getUserPrivate(request.userDid);
    const now = new Date();
    const requestType = normalizeVerificationRequestType(request.requestType);

    let targetCircle: { id: string; handle?: string; name?: string } | null = null;

    if (requestType === "independent_circle") {
        if (!request.targetCircleId) {
            throw new Error("Independent circle request is missing a target circle.");
        }

        const circle = await getCircleById(request.targetCircleId);
        if (!circle) {
            throw new Error("Target circle not found.");
        }

        await setVerificationCirclePublishStatus(request.targetCircleId, "draft");

        targetCircle = {
            id: request.targetCircleId,
            handle: circle.handle ?? "",
            name: circle.name ?? "Untitled circle",
        };
    }

    await verificationRequestsCollection().updateOne(
        { _id: request._id },
        {
            $set: {
                status: "rejected",
                updatedAt: now,
                reviewedAt: now,
                reviewedBy: admin.did,
                decisionReason: reason,
            },
        },
    );

    return {
        request: {
            ...request,
            status: "rejected",
            updatedAt: now,
            reviewedAt: now,
            reviewedBy: admin.did,
            decisionReason: reason,
        },
        applicant,
        admin,
        targetCircle,
    };
}

export async function listAdminVerificationRequests() {
    const requests = await verificationRequestsCollection()
        .find({
            status: { $in: [...ACTIVE_VERIFICATION_REQUEST_STATUSES] },
        })
        .sort({ latestMessageAt: -1, updatedAt: -1, submittedAt: -1, requestedAt: -1, _id: -1 })
        .toArray();

    const applicants = await Promise.all(
        requests.map(async (request) => {
            try {
                const applicant = await getUserPrivate(request.userDid);
                return [request.userDid, applicant] as const;
            } catch (err) {
                console.warn(
                    `listAdminVerificationRequests: applicant not found for request ${request._id?.toString()} (did=${request.userDid})`,
                    err,
                );
                return [request.userDid, null] as const;
            }
        }),
    );

    const applicantMap = new Map(applicants);
    const targetCircleIds = Array.from(
        new Set(
            requests
                .map((request) =>
                    normalizeVerificationRequestType(request.requestType) === "independent_circle"
                        ? request.targetCircleId
                        : null,
                )
                .filter((circleId): circleId is string => Boolean(circleId)),
        ),
    );
    const targetCircles = await Promise.all(
        targetCircleIds.map(async (circleId) => [circleId, await getCircleById(circleId)] as const),
    );
    const targetCircleMap = new Map(targetCircles);

    return requests.map((request) => {
        const applicant = applicantMap.get(request.userDid);
        const requestType = normalizeVerificationRequestType(request.requestType);
        const targetCircle =
            requestType === "independent_circle" ? targetCircleMap.get(request.targetCircleId ?? "") : null;
        return {
            request: serializeVerificationRequest(request),
            applicant: applicant
                ? {
                      did: applicant.did ?? "",
                      handle: applicant.handle ?? "",
                      name: applicant.name ?? "Unknown user",
                      email: applicant.email ?? "",
                      picture: applicant.picture ?? { url: "/images/default-user-picture.png" },
                  }
                : {
                      did: request.userDid,
                      handle: "",
                      name: request.userDid,
                      email: "",
                      picture: { url: "/images/default-user-picture.png" },
                  },
            targetCircle: targetCircle
                ? {
                      id: targetCircle._id?.toString?.() ?? "",
                      name: targetCircle.name ?? "Untitled circle",
                      handle: targetCircle.handle ?? "",
                  }
                : requestType === "independent_circle"
                  ? {
                        id: request.targetCircleId ?? "",
                        name: "Unknown circle",
                        handle: "",
                    }
                  : null,
        };
    });
}

export async function getAdminVerificationRequestDetail(requestId: string) {
    const request = await getVerificationRequestById(requestId);
    if (!request) {
        return null;
    }

    let applicant;
    try {
        applicant = await getUserPrivate(request.userDid);
    } catch (err) {
        console.warn(
            `getAdminVerificationRequestDetail: applicant not found for request ${request._id?.toString()} (did=${request.userDid})`,
            err,
        );
        return null;
    }
    const requestType = normalizeVerificationRequestType(request.requestType);
    const targetCircle =
        requestType === "independent_circle" && request.targetCircleId
            ? await getCircleById(request.targetCircleId)
            : null;
    const messages = await getVerificationMessagesForRequest(request._id!.toString());

    const senderNames = new Map<string, string>([[applicant.did!, applicant.name ?? "Applicant"]]);
    const senderPictures = new Map<string, string | undefined>([[applicant.did!, applicant.picture?.url]]);

    await Promise.all(
        messages.map(async (message) => {
            if (senderNames.has(message.senderDid)) {
                return;
            }

            try {
                const sender = await getUserPrivate(message.senderDid);
                senderNames.set(message.senderDid, sender.name ?? "Admin");
                senderPictures.set(message.senderDid, sender.picture?.url);
            } catch {
                senderNames.set(message.senderDid, message.senderRole === "admin" ? "Admin" : "Applicant");
            }
        }),
    );

    return {
        request: serializeVerificationRequest(request),
        applicant: {
            did: applicant.did ?? "",
            handle: applicant.handle ?? "",
            name: applicant.name ?? "Unknown user",
            email: applicant.email ?? "",
            picture: applicant.picture ?? { url: "/images/default-user-picture.png" },
            isVerified: applicant.isVerified === true,
        },
        targetCircle: targetCircle
            ? {
                  id: targetCircle._id?.toString?.() ?? "",
                  name: targetCircle.name ?? "Untitled circle",
                  handle: targetCircle.handle ?? "",
                  organizationClaimReview: getOrganizationClaimReview(targetCircle),
              }
            : requestType === "independent_circle"
              ? {
                    id: request.targetCircleId ?? "",
                    name: "Unknown circle",
                    handle: "",
                    organizationClaimReview: null,
                }
              : null,
        messages: messages.map((message) =>
            serializeVerificationMessage(
                message,
                senderNames.get(message.senderDid) ?? "Unknown user",
                senderPictures.get(message.senderDid),
            ),
        ),
    };
}

export async function getApplicantVerificationThread(userDid: string) {
    const applicant = await getUserPrivate(userDid);
    const request = await getLatestVerificationRequestForUser(userDid);
    if (!request) {
        return {
            request: null,
            messages: [],
            canReply: false,
            isVerified: applicant.isVerified === true,
        };
    }

    const messages = await getVerificationMessagesForRequest(request._id!.toString());
    const senderNames = new Map<string, string>([[applicant.did!, applicant.name ?? "You"]]);
    const senderPictures = new Map<string, string | undefined>([[applicant.did!, applicant.picture?.url]]);

    await Promise.all(
        messages.map(async (message) => {
            if (senderNames.has(message.senderDid)) {
                return;
            }

            try {
                const sender = await getUserPrivate(message.senderDid);
                senderNames.set(message.senderDid, sender.name ?? "Admin");
                senderPictures.set(message.senderDid, sender.picture?.url);
            } catch {
                senderNames.set(message.senderDid, message.senderRole === "admin" ? "Admin" : "You");
            }
        }),
    );

    return {
        request: serializeVerificationRequest(request),
        messages: messages.map((message) =>
            serializeVerificationMessage(
                message,
                senderNames.get(message.senderDid) ?? (message.senderRole === "admin" ? "Admin" : "You"),
                senderPictures.get(message.senderDid),
            ),
        ),
        canReply: canApplicantReplyToVerificationRequest(request),
        isVerified: applicant.isVerified === true,
    };
}

export async function getIndependentCircleVerificationThread(circleId: string, userDid: string) {
    const applicant = await getUserPrivate(userDid);
    const request = await getLatestVerificationRequestForIndependentCircle(circleId, userDid);
    if (!request) {
        return {
            request: null,
            messages: [],
            canReply: false,
        };
    }

    const messages = await getVerificationMessagesForRequest(request._id!.toString());
    const senderNames = new Map<string, string>([[applicant.did!, applicant.name ?? "You"]]);
    const senderPictures = new Map<string, string | undefined>([[applicant.did!, applicant.picture?.url]]);

    await Promise.all(
        messages.map(async (message) => {
            if (senderNames.has(message.senderDid)) {
                return;
            }

            try {
                const sender = await getUserPrivate(message.senderDid);
                senderNames.set(message.senderDid, sender.name ?? "Admin");
                senderPictures.set(message.senderDid, sender.picture?.url);
            } catch {
                senderNames.set(message.senderDid, message.senderRole === "admin" ? "Admin" : "You");
            }
        }),
    );

    return {
        request: serializeVerificationRequest(request),
        messages: messages.map((message) =>
            serializeVerificationMessage(
                message,
                senderNames.get(message.senderDid) ?? (message.senderRole === "admin" ? "Admin" : "You"),
                senderPictures.get(message.senderDid),
            ),
        ),
        canReply: canApplicantReplyToVerificationRequest(request),
    };
}

export async function notifyApplicantVerificationClarification(
    applicant: UserPrivate,
    admin: UserPrivate,
): Promise<void> {
    if (!applicant.handle) {
        return;
    }

    await sendNotifications("user_verification_clarification_requested", [applicant], {
        user: admin,
        messageBody: `${admin.name || "An admin"} requested more information for your verification.`,
        url: `/circles/${applicant.handle}/settings/subscription`,
    });
}

export async function notifyApplicantIndependentCircleClarification(params: {
    applicant: UserPrivate;
    admin: UserPrivate;
    targetCircle: { handle?: string; name?: string };
}): Promise<void> {
    const circlePath = params.targetCircle.handle ? `/circles/${params.targetCircle.handle}/settings/about` : "/";
    const subject = `${params.admin.name || "An admin"} requested more information for ${params.targetCircle.name || "your circle"}.`;

    await sendNotifications("user_verification_clarification_requested", [params.applicant], {
        user: params.admin,
        messageBody: subject,
        url: circlePath,
    });
}

export async function notifyAdminsOfApplicantVerificationReply(
    applicant: UserPrivate,
    admins: UserPrivate[],
): Promise<void> {
    if (!admins.length) {
        return;
    }

    await sendNotifications("user_verification_reply_received", admins, {
        user: applicant,
        messageBody: `${applicant.name || "An applicant"} replied in a verification request.`,
        url: "/admin?tab=verification-requests",
    });
}

export async function notifyApplicantOfVerificationApproval(applicant: UserPrivate): Promise<void> {
    if (!applicant.handle) {
        return;
    }

    await sendNotifications("user_verified", [applicant], {
        user: applicant,
        messageBody: "Your account verification request was approved.",
        url: `/circles/${applicant.handle}/settings/subscription`,
    });
}

export async function notifyApplicantOfVerificationRejection(applicant: UserPrivate, reason: string): Promise<void> {
    if (!applicant.handle) {
        return;
    }

    const suffix = reason.trim() ? ` Reason: ${reason.trim()}` : "";
    await sendNotifications("user_verification_rejected", [applicant], {
        user: applicant,
        messageBody: `Your account verification request was rejected.${suffix}`,
        url: `/circles/${applicant.handle}/settings/subscription`,
    });
}

export async function notifyApplicantOfIndependentCircleApproval(params: {
    applicant: UserPrivate;
    targetCircle: { handle?: string; name?: string };
}): Promise<void> {
    const circlePath = params.targetCircle.handle ? `/circles/${params.targetCircle.handle}/settings/about` : "/";

    await sendNotifications("user_verified", [params.applicant], {
        user: params.applicant,
        messageBody: `${params.targetCircle.name || "Your circle"} was approved and is now public.`,
        url: circlePath,
    });

    await sendVerificationUpdateEmail({
        recipient: params.applicant,
        subject: `${params.targetCircle.name || "Your circle"} was approved and is now public.`,
        actionUrl: circlePath,
    });
}

export async function notifyApplicantOfIndependentCircleRejection(params: {
    applicant: UserPrivate;
    targetCircle: { handle?: string; name?: string };
    reason: string;
}): Promise<void> {
    const circlePath = params.targetCircle.handle ? `/circles/${params.targetCircle.handle}/settings/about` : "/";
    const suffix = params.reason.trim() ? ` Reason: ${params.reason.trim()}` : "";
    const messageBody = `${params.targetCircle.name || "Your circle"} was not approved yet and remains non-public. You can update it and submit again later.${suffix}`;

    await sendNotifications("user_verification_rejected", [params.applicant], {
        user: params.applicant,
        messageBody,
        url: circlePath,
    });

    await sendVerificationUpdateEmail({
        recipient: params.applicant,
        subject: `${params.targetCircle.name || "Your circle"} was not approved yet.`,
        actionUrl: circlePath,
    });
}
