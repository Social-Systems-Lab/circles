import { isAboutSettingsEditor } from "@/lib/auth/settings-editor-access";
import { verifyUserToken } from "@/lib/auth/jwt";
import { getAuthCookieNamesForClearing, readAuthToken } from "@/lib/auth/cookie";
import { NextResponse, type NextRequest } from "next/server";
import { GUEST_INVITATION_PATH } from "@/lib/event-guest-invitation";
import { resolveAndroidAppEntryRedirect } from "@/lib/mobile/android-app-routing";
import { configuredMeetingOrigin } from "@/lib/event-meeting";
import { PAGE_ACCESS_CHANGED, PAGE_ACCESS_UNAVAILABLE } from "@/lib/page-action-access";

function actionFailure(status: 401 | 403 | 404 | 503) {
    return new NextResponse(status === 503 ? PAGE_ACCESS_UNAVAILABLE : PAGE_ACCESS_CHANGED, {
        status,
        headers: { "Content-Type": "text/plain", "Cache-Control": "no-store" },
    });
}

export async function middleware(request: NextRequest) {
    const pathname = request.nextUrl.pathname;
    // A redirect on a Server Action POST follows through to a full HTML page.
    // Never pass a refused action to that page or replay it after cookie removal.
    const localAction =
        request.method === "POST" && request.headers.has("next-action") && !!configuredMeetingOrigin(process.env);
    const isMaintenanceMode = process.env.NEXT_PUBLIC_MAINTENANCE_MODE === "true";

    if (isMaintenanceMode) {
        const maintenanceBypassPrefixes = ["/holding"];
        const isBypassed = maintenanceBypassPrefixes.some(
            (prefix) => pathname === prefix || pathname.startsWith(`${prefix}/`),
        );

        if (!isBypassed) {
            if (localAction) return actionFailure(503);
            const redirectUrl = new URL("/holding", request.url);
            redirectUrl.searchParams.set("redirectTo", pathname);
            return Response.redirect(redirectUrl);
        }
    }

    if (request.method === "POST") {
        const contentType = request.headers.get("content-type")?.split(";", 1)[0].trim().toLowerCase();
        const contentLength = Number(request.headers.get("content-length"));
        if (contentType === "multipart/form-data" && contentLength > Number(process.env.MIDDLEWARE_BODY_SIZE_LIMIT)) {
            return new Response("Upload request is too large.", { status: 413 });
        }
    }

    // This route uses the invitation token in the request body and has no session dependency.
    if (pathname === GUEST_INVITATION_PATH) return;

    // Private media performs its own signed-session check and must return the same
    // neutral 404 for missing, invalid, and unauthorized requests.
    if (pathname === "/private-media" || pathname.startsWith("/private-media/")) {
        return;
    }

    const host = process.env.CIRCLES_HOST;
    const port = process.env.CIRCLES_PORT || 3000;
    const accessApiUrls = getAccessApiUrls(request, host, port);

    if (process.env.NODE_ENV === "development") {
        console.log("Requesting access to", request.url);
    }

    const token = readAuthToken(request.cookies);
    try {
        if (token) {
            let payload = await verifyUserToken(token);
            if (typeof payload.userDid !== "string") throw new Error("Invalid authenticated session");
        }
    } catch (error) {
        console.error("Error verifying token", error);

        // If a user has an old/invalid cookie (e.g. after a deploy or secret change),
        // clear it automatically and reload the same URL once.
        const res = localAction ? actionFailure(401) : NextResponse.redirect(request.nextUrl);
        for (const cookieName of getAuthCookieNamesForClearing()) {
            res.cookies.set(cookieName, "", { maxAge: 0, path: "/" });
        }
        return res;
    }

    const androidAppRedirect = resolveAndroidAppEntryRedirect({
        pathname,
        method: request.method,
        userAgent: request.headers.get("user-agent"),
        isAuthenticated: Boolean(token),
    });
    if (androidAppRedirect) {
        return NextResponse.redirect(new URL(androidAppRedirect, request.url));
    }

    if (
        !token &&
        /^\/circles\/[\w-]+\/events\/[a-f\d]{24}(?:_\d+)?$/i.test(pathname) &&
        (request.method === "GET" || request.nextUrl.searchParams.get("respond") === "1")
    ) {
        if (localAction) return actionFailure(401);
        const loginUrl = new URL("/login", request.url);
        loginUrl.searchParams.set("redirectTo", `${pathname}?respond=1#event-rsvp`);
        return NextResponse.redirect(loginUrl);
    }

    // get circle handle and module handle from url
    const urlSegments = request.nextUrl.pathname?.split("/")?.filter(Boolean);
    let circleHandle = "";
    let moduleHandle = "";
    if (urlSegments.length === 0) {
        // route: /
        moduleHandle = "";
        return;
    } else if (urlSegments[0] === "circles") {
        circleHandle = urlSegments[1];
        if (urlSegments.length === 1) {
            // route: /circles
            moduleHandle = "circles";
        } else if (urlSegments.length === 2) {
            // Default to feed module if no module specified
            moduleHandle = "feed";
        } else if (urlSegments.length >= 3) {
            // route: /circles/<circle-handle>/<module-handle>
            moduleHandle = urlSegments[2];

            // Special case for post view routes
            if (moduleHandle === "post" && urlSegments.length >= 4) {
                // For post routes, use 'feed' as the module handle for permission checking
                // This ensures post viewing uses the same permissions as feed viewing
                moduleHandle = "feed";
            }

            // Exempt in-circle error pages from access checks to avoid redirect loops
            if (moduleHandle === "access-denied" || moduleHandle === "not-found") {
                return;
            }
        }
    } else {
        // route: /<module-handle>
        moduleHandle = urlSegments[0];
        return;
    }

    const settingsEditor =
        moduleHandle === "settings" && urlSegments.length === 4 && isAboutSettingsEditor(urlSegments[3])
            ? urlSegments[3]
            : undefined;

    // fetch access rules for specified circle and module
    try {
        const response = await fetchFirstAccessApi(
            accessApiUrls,
            { circleHandle, moduleHandle, settingsEditor },
            request.headers.get("cookie"),
        );
        const { authenticated, authorized, notFound, notFoundType, error } = await response.json();
        if (localAction) {
            if (notFound) return actionFailure(404);
            if (error || !response.ok) return actionFailure(503);
            if (!authenticated || !authorized) return actionFailure(403);
        }
        if (error) {
            return redirectToErrorPage(request);
        }
        if (notFound) {
            // If the circle itself is missing, use global not-found.
            if (notFoundType === "circle") {
                return redirectToNotFound(request);
            }
            // Otherwise, show the in-circle not-found page.
            return redirectToCircleNotFound(request, circleHandle, moduleHandle);
        }
        if (!authenticated) {
            // Show in-circle access denied for unauthenticated users.
            return redirectToCircleAccessDenied(request, circleHandle, moduleHandle, "unauthenticated");
        }
        if (!authorized) {
            // Show in-circle access denied for authenticated users lacking permission.
            return redirectToCircleAccessDenied(request, circleHandle, moduleHandle, "unauthorized");
        }
    } catch (error) {
        if (localAction) return actionFailure(503);
        return redirectToErrorPage(request);
    }
}

function getAccessApiUrls(request: NextRequest, host: string | undefined, port: string | number) {
    if (process.env.NODE_ENV === "production") {
        return [`http://${host}:${port}/api/access`];
    }

    const urls: string[] = [];
    const requestOriginAccessUrl = new URL("/api/access", request.url).toString();
    const hostname = request.nextUrl.hostname;
    const isLocalHostname = hostname === "localhost" || hostname === "127.0.0.1" || hostname === "::1";

    if (isLocalHostname) {
        urls.push(requestOriginAccessUrl);
    }

    const configuredDevOrigin = process.env.CIRCLES_DEV_INTERNAL_ORIGIN;
    if (configuredDevOrigin) {
        urls.push(new URL("/api/access", configuredDevOrigin).toString());
    }

    const devPorts = [process.env.PORT, process.env.CIRCLES_PORT, "3006", "3000"].filter(Boolean);
    for (const devPort of devPorts) {
        urls.push(`http://127.0.0.1:${devPort}/api/access`);
    }

    if (!isLocalHostname) {
        urls.push(requestOriginAccessUrl);
    }

    return [...new Set(urls)];
}

async function fetchFirstAccessApi(
    accessApiUrls: string[],
    body: { circleHandle: string; moduleHandle: string; settingsEditor?: "about" | "presence" },
    cookieHeader: string | null,
) {
    let lastError: unknown;

    for (const accessApiUrl of accessApiUrls) {
        try {
            const response = await fetch(accessApiUrl, {
                method: "POST",
                body: JSON.stringify(body),
                headers: {
                    "Content-Type": "application/json",
                    ...(cookieHeader ? { Cookie: cookieHeader } : {}),
                },
            });

            if (response.status >= 500) {
                lastError = new Error(`Access API returned ${response.status} from ${accessApiUrl}`);
                continue;
            }

            return response;
        } catch (error) {
            lastError = error;
        }
    }

    throw lastError;
}

function redirectToNotFound(request: NextRequest) {
    const redirectUrl = new URL("/not-found", request.url);
    redirectUrl.searchParams.set("redirectTo", request.nextUrl.pathname);
    return Response.redirect(redirectUrl);
}

function redirectToUnauthorized(request: NextRequest) {
    const redirectUrl = new URL("/unauthorized", request.url);
    redirectUrl.searchParams.set("redirectTo", request.nextUrl.pathname);
    return Response.redirect(redirectUrl);
}

function redirectToUnauthenticated(request: NextRequest) {
    const redirectUrl = new URL("/unauthenticated", request.url);
    redirectUrl.searchParams.set("redirectTo", request.nextUrl.pathname);
    return Response.redirect(redirectUrl);
}

function redirectToErrorPage(request: NextRequest) {
    const redirectUrl = new URL("/error", request.url);
    return Response.redirect(redirectUrl);
}

function redirectToCircleAccessDenied(
    request: NextRequest,
    circleHandle: string,
    moduleHandle: string,
    reason: "unauthenticated" | "unauthorized",
) {
    const redirectUrl = new URL(`/circles/${circleHandle}/access-denied`, request.url);
    redirectUrl.searchParams.set("redirectTo", request.nextUrl.pathname);
    redirectUrl.searchParams.set("module", moduleHandle);
    redirectUrl.searchParams.set("reason", reason);
    return Response.redirect(redirectUrl);
}

function redirectToCircleNotFound(request: NextRequest, circleHandle: string, moduleHandle: string) {
    const redirectUrl = new URL(`/circles/${circleHandle}/not-found`, request.url);
    redirectUrl.searchParams.set("redirectTo", request.nextUrl.pathname);
    redirectUrl.searchParams.set("module", moduleHandle);
    return Response.redirect(redirectUrl);
}

export const config = {
    matcher: [
        "/((?!api|_next/static|_next/image|robots.txt|sitemap.xml|favicon.ico|.*\\.(?:css|js|json|txt|svg|jpg|jpeg|png|gif|webp|ico|pdf|mp4|webm|ogg|woff|woff2|ttf|eot|webmanifest)$).*)",
    ],
};
