"use server";

import { getAuthenticatedUserDid } from "@/lib/auth/auth";
import { isCanonicalUserHandle } from "@/lib/auth/canonical-user-handle";
import { buildClientCircleDto } from "@/lib/data/client-circle-dto";
import { Circles } from "@/lib/data/db";
import { canShareMeetingProfile } from "@/lib/data/meeting-profile";
import { configuredMeetingOrigin } from "@/lib/event-meeting";

// Resolve on demand. Database IDs and DIDs stay out of LiveKit. Never
// copy the meeting pin or the participant's saved location to the buttons.
export async function getMeetingProfileAction(handle: string) {
    if (!configuredMeetingOrigin(process.env) || !isCanonicalUserHandle(handle) || !(await getAuthenticatedUserDid()))
        return null;
    const circle = await Circles.findOne(
        { handle, circleType: "user" },
        {
            projection: {
                name: 1,
                handle: 1,
                did: 1,
                picture: 1,
                circleType: 1,
                questionnaire: 1,
                isPublic: 1,
                accountStatus: 1,
                isEmailVerified: 1,
                visibility: 1,
                publishStatus: 1,
                enabledModules: 1,
                accessRules: 1,
            },
        },
    );
    if (!circle || !(await canShareMeetingProfile(circle))) return null;
    return buildClientCircleDto(circle);
}
