import assert from "node:assert/strict";
import test from "node:test";
import { act, createElement } from "react";
import { hydrateRoot, type Root } from "react-dom/client";
import { renderToString } from "react-dom/server";
import { createStore, Provider } from "jotai";
import { userAtom } from "../../../lib/data/atoms";
import { useHomeViewer } from "./use-home-viewer";

test("a profile can hydrate after Authenticator has already populated the shared Jotai store", async () => {
    // Same setup as chat-room-list-refresh.test.ts. Keep the profile boundary
    // independent of the root that finishes authentication while it is loading.
    const { JSDOM } = require("jsdom");
    const dom = new JSDOM("<main></main>");
    const globals = { window: dom.window, document: dom.window.document, IS_REACT_ACT_ENVIRONMENT: true };
    const previous = Object.keys(globals).map(
        (key) => [key, Object.getOwnPropertyDescriptor(globalThis, key)] as const,
    );
    let root: Root | undefined;
    try {
        for (const [key, value] of Object.entries(globals)) {
            Object.defineProperty(globalThis, key, { configurable: true, value });
        }
        const store = createStore();
        const owner = { did: "owner", memberships: [], friends: [], pendingRequests: [], chatRoomMemberships: [] };
        function Header() {
            const user = useHomeViewer(owner.did);
            return createElement(
                "header",
                null,
                user && createElement("button", null, "Add bookmark"),
                createElement("a", { href: "/settings" }, "Profile settings"),
            );
        }
        const view = createElement(Provider, { store }, createElement(Header));
        const container = document.querySelector("main")!;
        container.innerHTML = renderToString(view);
        const settings = container.querySelector("a");
        assert.ok(settings);
        assert.equal(container.querySelector("button"), null);
        store.set(userAtom, owner);
        const errors: unknown[] = [];
        await act(async () => {
            root = hydrateRoot(container, view, { onRecoverableError: (error) => errors.push(error) });
        });
        assert.equal(errors.length, 0, String(errors[0]));
        assert.equal(container.querySelector("a"), settings);
        assert.equal(container.querySelector("button")?.textContent, "Add bookmark");

        await act(async () => {
            store.set(userAtom, { ...owner, did: "different-viewer" });
        });
        assert.equal(container.querySelector("button"), null);
        await act(async () => {
            store.set(userAtom, owner);
        });
        assert.ok(container.querySelector("button"));
        await act(async () => {
            store.set(userAtom, undefined);
        });
        assert.equal(container.querySelector("button"), null);
    } finally {
        await act(async () => root?.unmount());
        dom.window.close();
        for (const [key, descriptor] of previous) {
            if (descriptor) Object.defineProperty(globalThis, key, descriptor);
            else Reflect.deleteProperty(globalThis, key);
        }
    }
});
