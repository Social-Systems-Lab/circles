import { execFileSync } from "node:child_process";
import { readFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { parseEnv } from "node:util";

// The site runs outside Compose. Only borrow the local credentials for this
// process, never copy the parent environment (or its database and JWT settings).
export async function configureSiteStorage() {
    const env = process.env;
    const test = env.CIRCLES_URL === "http://localhost:3214";
    const bucket = test ? "kamooni-meeting-test-profiles" : "kamooni-meeting-test";
    if (
        env.NODE_ENV !== "development" ||
        env.KAMOONI_MAP_MEETING !== "site" ||
        (!test && env.CIRCLES_URL !== "http://localhost:3213") ||
        env.CIRCLES_MONGODB_DATABASE !==
            (test ? "circles_stage1a_test_meetings_profiles" : "circles_stage1a_test_meetings") ||
        env.MINIO_HOST !== "127.0.0.1" ||
        env.MINIO_PORT !== "9000" ||
        env.MINIO_BUCKET !== bucket ||
        env.LOCAL_FS_STORAGE === "true"
    )
        throw Error("Unexpected local meeting storage configuration");

    const id = execFileSync(
        "docker",
        ["ps", "-q", "--filter", "label=com.docker.compose.service=minio", "--filter", "publish=9000"],
        { encoding: "utf8", windowsHide: true },
    ).trim();
    if (!/^[a-f0-9]{12,64}$/.test(id)) throw Error("Expected one local Compose MinIO service on port 9000");
    const [container] = JSON.parse(
        execFileSync("docker", ["inspect", id], {
            encoding: "utf8",
            windowsHide: true,
            stdio: ["ignore", "pipe", "ignore"],
        }),
    );
    const ports = container.NetworkSettings.Ports["9000/tcp"];
    if (
        !container.State.Running ||
        container.Config.Labels["com.docker.compose.service"] !== "minio" ||
        ports?.length !== 1 ||
        ports[0].HostIp !== env.MINIO_HOST ||
        ports[0].HostPort !== env.MINIO_PORT
    )
        throw Error("Expected loopback-only Kamooni development MinIO");

    const local = parseEnv(await readFile(new URL("../../.env", import.meta.url), "utf8"));
    const accessKey = local.MINIO_ROOT_USERNAME;
    const secretKey = local.MINIO_ROOT_PASSWORD;
    if (
        !accessKey ||
        !secretKey ||
        !container.Config.Env.includes("MINIO_ROOT_USER=" + accessKey) ||
        !container.Config.Env.includes("MINIO_ROOT_PASSWORD=" + secretKey)
    )
        throw Error("Local MinIO and development configuration do not match");

    const { Client } = createRequire(process.cwd() + "/package.json")("minio");
    const client = new Client({ endPoint: "127.0.0.1", port: 9000, useSSL: false, accessKey, secretKey });
    try {
        if (!(await client.bucketExists(bucket))) await client.makeBucket(bucket);
    } catch {
        throw Error("Could not prepare local meeting storage");
    }

    env.MINIO_ROOT_USERNAME = accessKey;
    env.MINIO_ROOT_PASSWORD = secretKey;
    env.MINIO_PRIVATE_BUCKET = bucket + "-private";
    env.MINIO_VERIFICATION_BUCKET = bucket + "-verification";
    return client;
}
