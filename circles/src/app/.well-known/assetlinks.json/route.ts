import { NextResponse } from "next/server";
import {
    buildAssetLinksDocument,
    DEFAULT_ANDROID_PACKAGE_NAME,
    parseAndroidAppLinkFingerprints,
} from "@/lib/mobile/assetlinks";

export const dynamic = "force-dynamic";

export async function GET() {
    const fingerprints = parseAndroidAppLinkFingerprints(process.env.ANDROID_APP_LINK_SHA256_FINGERPRINTS);
    const packageName = process.env.ANDROID_APP_LINK_PACKAGE_NAME || DEFAULT_ANDROID_PACKAGE_NAME;
    const document = buildAssetLinksDocument({ packageName, fingerprints });

    return NextResponse.json(document, {
        headers: {
            "Cache-Control": "public, max-age=3600",
        },
    });
}
