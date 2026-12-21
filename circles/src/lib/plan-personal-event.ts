import { headers } from "next/headers";
import { notFound, redirect } from "next/navigation";
import { getAuthenticatedUserDid, isAuthorized } from "@/lib/auth/auth";
import { isCanonicalUserHandle } from "@/lib/auth/canonical-user-handle";
import { isModuleEnabled } from "@/lib/auth/client-auth";
import { features } from "@/lib/data/constants";
import { Circles } from "@/lib/data/db";

import { configuredMeetingOrigin, planningPath } from "@/lib/event-meeting";

// Always defer to the normal module and event creation permissions.
export async function planPersonalEvent(path: string) {
    const origin = configuredMeetingOrigin(process.env);
    if (!origin || path !== planningPath(origin) || (await headers()).get("host") !== new URL(origin).host) notFound();
    const did = await getAuthenticatedUserDid();
    if (!did) redirect("/login?redirectTo=" + encodeURIComponent(path));
    const profile = await Circles.findOne(
        { did, circleType: "user" },
        { projection: { handle: 1, enabledModules: 1 } },
    );
    if (!profile || !isCanonicalUserHandle(profile.handle)) notFound();
    const base = "/circles/" + profile.handle;
    if (!isModuleEnabled(profile, "events")) redirect(base + "/settings/pages?from=meeting");
    const create = await isAuthorized(did, String(profile._id), features.events.create);
    redirect(base + (create ? "/events/create" : "/events"));
}
