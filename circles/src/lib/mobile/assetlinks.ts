export const DEFAULT_ANDROID_PACKAGE_NAME = "org.kamooni.app";

const SHA256_FINGERPRINT_RE = /^([0-9A-F]{2}:){31}[0-9A-F]{2}$/;
const PACKAGE_NAME_RE = /^[a-zA-Z][a-zA-Z0-9_]*(\.[a-zA-Z][a-zA-Z0-9_]*)+$/;

export type AssetLinkStatement = {
    relation: string[];
    target: {
        namespace: "android_app";
        package_name: string;
        sha256_cert_fingerprints: string[];
    };
};

/**
 * Parses comma- or whitespace-separated SHA-256 certificate fingerprints into
 * a deduplicated array of uppercase colon-delimited values. Invalid entries are skipped.
 */
export function parseAndroidAppLinkFingerprints(raw: string | undefined | null): string[] {
    if (typeof raw !== "string" || !raw.trim()) {
        return [];
    }

    const seen = new Set<string>();
    for (const part of raw.split(/[\s,]+/)) {
        const normalized = part.trim().toUpperCase();
        if (SHA256_FINGERPRINT_RE.test(normalized)) {
            seen.add(normalized);
        }
    }
    return Array.from(seen);
}

/**
 * Builds the Google Digital Asset Links JSON array (`/.well-known/assetlinks.json`).
 * Returns `[]` until valid SHA-256 certificate fingerprints are configured.
 */
export function buildAssetLinksDocument({
    packageName = DEFAULT_ANDROID_PACKAGE_NAME,
    fingerprints,
}: {
    packageName?: string | null;
    fingerprints: string[];
}): AssetLinkStatement[] {
    const validFingerprints = parseAndroidAppLinkFingerprints(fingerprints.join(","));
    if (!validFingerprints.length) {
        return [];
    }

    const candidatePkg = typeof packageName === "string" ? packageName.trim() : "";
    const resolvedPackageName = PACKAGE_NAME_RE.test(candidatePkg)
        ? candidatePkg
        : DEFAULT_ANDROID_PACKAGE_NAME;

    return [
        {
            relation: ["delegate_permission/common.handle_all_urls"],
            target: {
                namespace: "android_app",
                package_name: resolvedPackageName,
                sha256_cert_fingerprints: validFingerprints,
            },
        },
    ];
}
