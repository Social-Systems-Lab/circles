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
    mkdirSync(cwd, { recursive: true });
    mkdirSync(site, { recursive: true });
    for (const file of ["init-site.mjs", "site-env.mjs", "compose.site.yml"])
        copyFileSync(new URL(file, import.meta.url), join(cwd, file));
    const options = { cwd, env: { ...process.env, MAPBOX_API_KEY: "pk.synthetic" }, stdio: "ignore" };
    execFileSync(process.execPath, ["init-site.mjs"], options);
    assert.throws(() => execFileSync(process.execPath, ["init-site.mjs"], options));
    execFileSync("docker", ["compose", "--env-file", "../../.env", "-f", "compose.site.yml", "config", "--quiet"], options);
    execFileSync(process.execPath, ["site-env.mjs", "site"], options);
    const env = parseEnv(readFileSync(join(site, ".env.local"), "utf8"));
    const uri = new URL(env.MONGODB_URI);
    assert.equal(uri.host, "127.0.0.1:27027");
    assert.equal(uri.pathname, "/circles_stage1a_test_meetings");
    assert.equal(uri.searchParams.get("authSource"), "admin");
    assert.equal(env.CIRCLES_URL, "http://localhost:3213");
    assert.equal(env.MINIO_BUCKET, "kamooni-meeting-test");
    assert.ok(!env.MINIO_ROOT_PASSWORD);
    assert.throws(() => execFileSync(process.execPath, ["site-env.mjs", "site"], options));
    console.log("New checkout configuration, loopback database, Compose validation and overwrite guards OK");
} finally {
    rmSync(root, { recursive: true, force: true });
}
