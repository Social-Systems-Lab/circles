import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
    buildAssetLinksDocument,
    DEFAULT_ANDROID_PACKAGE_NAME,
    parseAndroidAppLinkFingerprints,
} from "./assetlinks";

const VALID_FP_1 =
    "AA:BB:CC:DD:EE:FF:00:11:22:33:44:55:66:77:88:99:AA:BB:CC:DD:EE:FF:00:11:22:33:44:55:66:77:88:99";
const VALID_FP_2 =
    "11:22:33:44:55:66:77:88:99:00:AA:BB:CC:DD:EE:FF:11:22:33:44:55:66:77:88:99:00:AA:BB:CC:DD:EE:FF";

describe("Android App Links (assetlinks.json) helpers", () => {
    it("parses, normalizes, deduplicates, and filters invalid SHA-256 fingerprints", () => {
        assert.deepEqual(parseAndroidAppLinkFingerprints(undefined), []);
        assert.deepEqual(parseAndroidAppLinkFingerprints("not-a-fingerprint"), []);
        assert.deepEqual(
            parseAndroidAppLinkFingerprints(`${VALID_FP_1.toLowerCase()}, invalid, ${VALID_FP_1} ${VALID_FP_2}`),
            [VALID_FP_1, VALID_FP_2],
        );
    });

    it("returns empty array when unconfigured and valid Digital Asset Links document when configured", () => {
        assert.deepEqual(buildAssetLinksDocument({ fingerprints: [] }), []);
        assert.deepEqual(buildAssetLinksDocument({ fingerprints: ["bad"] }), []);

        assert.deepEqual(
            buildAssetLinksDocument({ packageName: "org.kamooni.app", fingerprints: [VALID_FP_1] }),
            [
                {
                    relation: ["delegate_permission/common.handle_all_urls"],
                    target: {
                        namespace: "android_app",
                        package_name: DEFAULT_ANDROID_PACKAGE_NAME,
                        sha256_cert_fingerprints: [VALID_FP_1],
                    },
                },
            ],
        );

        const fallbackPkg = buildAssetLinksDocument({ packageName: "bad package!", fingerprints: [VALID_FP_1] });
        assert.equal(fallbackPkg[0].target.package_name, DEFAULT_ANDROID_PACKAGE_NAME);
    });
});
