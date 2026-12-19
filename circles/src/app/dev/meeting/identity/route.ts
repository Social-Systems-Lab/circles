import { createHmac } from "node:crypto";
import { NextRequest, NextResponse } from "next/server";
import { getAuthenticatedUserDid } from "@/lib/auth/auth";
import { isCanonicalUserHandle } from "@/lib/auth/canonical-user-handle";
import { readAuthToken } from "@/lib/auth/cookie";
import { Circles } from "@/lib/data/db";
import { canDiscoverCircle } from "@/lib/data/circle-visibility-policy";
import { buildVisibleCircleModuleHandles } from "@/lib/data/client-circle-dto";
import { isPersonalProfileMapEligible } from "@/lib/map-visibility";
import { projectPublicLocation } from "@/lib/location-privacy";

// Called only by the loopback meeting server. Never serialize a user document.
export async function POST(request: NextRequest) {
    const key = process.env.KAMOONI_MEETING_BRIDGE;
    const origin = process.env.CIRCLES_URL;
    if (
        process.env.NODE_ENV !== "development" ||
        process.env.KAMOONI_MAP_MEETING !== "site" ||
        !key ||
        request.headers.get("x-meeting-bridge") !== key ||
        !["http://localhost:3213", "http://localhost:3214"].includes(origin ?? "") ||
        "http://" + request.headers.get("host") !== origin
    )
        return new Response(null, { status: 404 });

    const headers = { "Cache-Control": "no-store" };
    const deny = () => new Response(null, { status: 403, headers });
    if (!readAuthToken(request.cookies)) return NextResponse.json({ guest: true }, { headers });
    try {
        const did = await getAuthenticatedUserDid();
        if (!did) return deny();
        const pointRequested = request.headers.get("x-meeting-point") === "profile";
        const circle = await Circles.findOne(
            { did, circleType: "user" },
            {
                projection: {
                    name: 1,
                    handle: 1,
                    picture: 1,
                    circleType: 1,
                    isPublic: 1,
                    accountStatus: 1,
                    isEmailVerified: 1,
                    visibility: 1,
                    publishStatus: 1,
                    enabledModules: 1,
                    accessRules: 1,
                    ...(pointRequested ? { location: 1 } : {}),
                },
            },
        );
        if (
            !circle ||
            !circle.name?.trim() ||
            !isCanonicalUserHandle(circle.handle) ||
            circle.isPublic === false ||
            circle.visibility === "secret" ||
            (circle.accountStatus && circle.accountStatus !== "active") ||
            circle.isEmailVerified !== true ||
            (circle.publishStatus && circle.publishStatus !== "published") ||
            !(await canDiscoverCircle(undefined, circle)) ||
            !buildVisibleCircleModuleHandles(circle, []).includes("home")
        )
            return deny();

        // Restrict images to this profile's own public, local raster uploads.
        const candidate = circle.picture?.url;
        let picture: string | undefined;
        if (candidate) {
            const path = candidate.startsWith(origin + "/") ? candidate.slice(origin!.length) : candidate;
            const prefix = "/storage/" + circle._id.toString() + "/";
            if (
                path.startsWith(prefix) &&
                /^[a-z0-9_-]+\.(?:png|jpe?g|webp|gif)$/i.test(path.slice(prefix.length)) &&
                !path.slice(prefix.length).startsWith("verification-attachment")
            )
                picture = path;
        }
        const point =
            pointRequested && picture && isPersonalProfileMapEligible(circle)
                ? projectPublicLocation(circle.location)?.lngLat
                : undefined;
        return NextResponse.json(
            {
                subject: createHmac("sha256", key).update(did).digest("hex"),
                profile: { name: circle.name.trim(), handle: circle.handle, picture },
                point: point && Math.abs(point.lng) <= 180 && Math.abs(point.lat) <= 90 ? point : undefined,
            },
            { headers },
        );
    } catch {
        return deny();
    }
}
