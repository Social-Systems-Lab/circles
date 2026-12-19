import { timingSafeEqual } from "node:crypto";
import { configuredMeetingOrigin, stagingMeetingOrigin } from "./event-meeting";

// The staging bridge contacts Next directly on Docker's internal network.
// Public links never carry this secret. Do not trust forwarded host headers.
export function isMeetingBridge(headers: Headers, env: NodeJS.ProcessEnv) {
    const origin = configuredMeetingOrigin(env);
    const key = env.KAMOONI_MEETING_BRIDGE;
    if (
        !origin ||
        !key ||
        headers.get("host") !== (origin === stagingMeetingOrigin ? "circles:3000" : new URL(origin).host)
    )
        return false;
    const candidate = Buffer.from(headers.get("x-meeting-bridge") ?? "");
    const expected = Buffer.from(key);
    return candidate.length === expected.length && timingSafeEqual(candidate, expected);
}
