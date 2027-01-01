import assert from "node:assert/strict";
// @ts-expect-error The test module comes from the Bun runtime.
import { beforeEach, mock, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import { ObjectId } from "mongodb";

const id = new ObjectId("0123456789abcdef01234567");
const circle = { _id: id, did: "did:fixture:owner", circleType: "user", enabledModules: ["home", "repository"] };
let viewerDid: string;
let delegatedAboutEditor: boolean;
let canView: boolean;
let backend: boolean;
let meeting: boolean;

mock.module("../../circle-page-access", () => ({
    getCircleSettingsAccess: async () => ({ circle, viewerDid, delegatedAboutEditor }),
}));
mock.module("@/lib/auth/auth", () => ({
    isAuthorized: async (_did: string, circleId: string) => {
        assert.equal(circleId, id.toHexString());
        return canView;
    },
}));
mock.module("@/lib/data/repository-access", () => ({ isRepositoryBackendEnabled: () => backend }));
mock.module("@/lib/event-meeting", () => ({
    configuredMeetingOrigin: () => meeting ? "http://localhost:3214" : undefined,
}));
mock.module("next/navigation", () => ({
    notFound: () => { throw new Error("NEXT_NOT_FOUND"); },
}));
mock.module("@/components/forms/circle-settings/pages-settings-form", () => ({
    PagesSettingsForm: (props: unknown) => <output>{JSON.stringify(props)}</output>,
}));

const { default: PagesSettingsPage } = await import("./page");
const props = { params: Promise.resolve({ handle: "fixture" }), searchParams: Promise.resolve({ from: "meeting" }) };

beforeEach(() => {
    viewerDid = circle.did;
    delegatedAboutEditor = false;
    canView = true;
    backend = false;
    meeting = true;
});

test("meeting planning never bypasses Settings authorization or the delegated About restriction", async () => {
    canView = false;
    await assert.rejects(PagesSettingsPage(props), /NEXT_NOT_FOUND/);
    canView = true;
    delegatedAboutEditor = true;
    await assert.rejects(PagesSettingsPage(props), /NEXT_NOT_FOUND/);
});

test("only an owner with meetings configured sees planning and a disabled Repository is stripped", async () => {
    const planning = renderToStaticMarkup(await PagesSettingsPage(props));
    assert.match(planning, /Planera ett event/);
    assert.doesNotMatch(planning, /&quot;repository&quot;/);
    assert.match(planning, /0123456789abcdef01234567/);

    backend = true;
    viewerDid = "did:fixture:other";
    const other = renderToStaticMarkup(await PagesSettingsPage(props));
    assert.doesNotMatch(other, /Planera ett event/);
    assert.match(other, /&quot;repository&quot;/);

    viewerDid = circle.did;
    meeting = false;
    assert.doesNotMatch(renderToStaticMarkup(await PagesSettingsPage(props)), /Planera ett event/);
});
