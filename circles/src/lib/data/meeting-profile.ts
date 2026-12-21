import type { Circle } from "@/models/models";
import { isCanonicalUserHandle } from "@/lib/auth/canonical-user-handle";
import { canDiscoverCircle } from "./circle-visibility-policy";
import { buildVisibleCircleModuleHandles } from "./client-circle-dto";

// Use the same public-profile boundary for the publisher and the person
// opening their profile. Room membership never grants access to a profile.
export async function canShareMeetingProfile(circle: Circle) {
    return (
        circle.circleType === "user" &&
        !!circle.name?.trim() &&
        isCanonicalUserHandle(circle.handle) &&
        circle.isPublic !== false &&
        circle.visibility !== "secret" &&
        (!circle.accountStatus || circle.accountStatus === "active") &&
        circle.isEmailVerified === true &&
        (!circle.publishStatus || circle.publishStatus === "published") &&
        (await canDiscoverCircle(undefined, circle)) &&
        buildVisibleCircleModuleHandles(circle, []).includes("home")
    );
}
