// Validate setup without touching the actual checkout's environment or starting containers.
import { execFileSync } from "node:child_process";
import { copyFileSync, mkdtempSync, mkdirSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { parseEnv } from "node:util";
import assert from "node:assert/strict";

const root = mkdtempSync(join(tmpdir(), "kamooni-setup-"));
try {
    const cwd = join(root, "new-checkout", "circles", "scripts", "livekit-local");
    const site = join(root, "kamooni-local", "livekit", "site", "circles");
    const testSite = join(root, "kamooni-local", "livekit", "site-test", "circles");
    mkdirSync(cwd, { recursive: true });
    mkdirSync(site, { recursive: true });
    mkdirSync(testSite, { recursive: true });
    for (const file of ["init-site.mjs", "site-env.mjs", "compose.site.yml"])
        copyFileSync(new URL(file, import.meta.url), join(cwd, file));
    const options = { cwd, env: { ...process.env, MAPBOX_API_KEY: "pk.synthetic" }, stdio: "ignore" };
    execFileSync(process.execPath, ["init-site.mjs"], options);
    assert.throws(() => execFileSync(process.execPath, ["init-site.mjs"], options));
    const compose = JSON.parse(
        execFileSync("docker", ["compose", "--env-file", "../../.env", "-f", "compose.site.yml", "config", "--format", "json"],
            { ...options, stdio: "pipe", encoding: "utf8" }),
    );
    const { "minio-site": regular, "minio-site-test": test } = compose.services;
    assert.equal(regular.ports[0].host_ip, "127.0.0.1");
    assert.equal(test.ports[0].host_ip, "127.0.0.1");
    assert.equal(String(regular.ports[0].published), "19083");
    assert.equal(String(test.ports[0].published), "19084");
    assert.notEqual(regular.volumes[0].source, test.volumes[0].source);
    execFileSync(process.execPath, ["site-env.mjs", "site"], options);
    const env = parseEnv(readFileSync(join(site, ".env.local"), "utf8"));
    const uri = new URL(env.MONGODB_URI);
    assert.equal(uri.host, "127.0.0.1:27027");
    assert.equal(uri.pathname, "/circles_stage1a_test_meetings");
    assert.equal(uri.searchParams.get("authSource"), "admin");
    assert.equal(env.CIRCLES_URL, "http://localhost:3213");
    assert.equal(env.MINIO_BUCKET, "circles");
    assert.equal(env.MINIO_PORT, "19083");
    execFileSync(process.execPath, ["site-env.mjs", "site-test"], options);
    const testEnv = parseEnv(readFileSync(join(testSite, ".env.local"), "utf8"));
    assert.equal(testEnv.MINIO_BUCKET, "circles");
    assert.equal(testEnv.MINIO_PORT, "19084");
    assert.equal(testEnv.CIRCLES_MONGODB_DATABASE, "circles_stage1a_test_meetings_profiles");
    assert.ok(!testEnv.MINIO_ROOT_PASSWORD);
    assert.ok(!env.MINIO_ROOT_PASSWORD);
    assert.throws(() => execFileSync(process.execPath, ["site-env.mjs", "site"], options));
    console.log("New checkout configuration, loopback database, Compose validation and overwrite guards OK");
} finally {
    rmSync(root, { recursive: true, force: true });
}
