import assert from "node:assert/strict";
import { test } from "node:test";
import { createRepositoryMaintenanceHandler } from "./handler";

test("Repository maintenance requires the exact cron bearer secret and an explicit gate", async () => {
    let runs = 0;
    let enabled: string | undefined;
    let secret: string | undefined = "synthetic-repository-cron";
    const run = createRepositoryMaintenanceHandler(
        () => ({ enabled, secret }),
        async () => ++runs,
    );
    const request = (authorization?: string) =>
        new Request("http://localhost/maintenance", {
            method: "POST",
            ...(authorization && { headers: { authorization } }),
        });
    for (const authorization of [undefined, "Basic synthetic-repository-cron", "Bearer wrong"]) {
        assert.equal((await run(request(authorization))).status, 401);
    }
    const signed = "Bearer synthetic-repository-cron";
    for (const setting of [undefined, "false", "TRUE"] as const) {
        enabled = setting;
        assert.deepEqual(await (await run(request(signed))).json(), { status: "disabled" });
    }
    enabled = "true";
    secret = undefined;
    assert.equal((await run(request(signed))).status, 401);
    assert.equal(runs, 0);
    secret = "synthetic-repository-cron";
    const result = await run(request(signed));
    assert.equal(result.headers.get("Cache-Control"), "no-store");
    assert.deepEqual(await result.json(), { status: "completed", result: 1 });
});
