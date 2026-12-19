import { headers } from "next/headers";
import { notFound, redirect } from "next/navigation";
import { getAuthenticatedUserDid, isAuthorized } from "@/lib/auth/auth";
import { isCanonicalUserHandle } from "@/lib/auth/canonical-user-handle";
import { isModuleEnabled } from "@/lib/auth/client-auth";
import { features } from "@/lib/data/constants";
import { Circles } from "@/lib/data/db";

// Personal shortcut only. The destination pages still perform all normal checks.
export default async function PersonalEventsShortcut() {
    const origin = process.env.CIRCLES_URL;
    if (
        process.env.NODE_ENV !== "development" ||
        process.env.KAMOONI_MAP_MEETING !== "site" ||
        !["http://localhost:3213", "http://localhost:3214"].includes(origin ?? "") ||
        "http://" + (await headers()).get("host") !== origin
    )
        notFound();
    const did = await getAuthenticatedUserDid();
    if (!did) redirect("/login?redirectTo=%2Fdev%2Fmeeting%2Fevents");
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
