import { readFile, writeFile } from "node:fs/promises";
import { parseEnv } from "node:util";
import { randomBytes } from "node:crypto";

const local = parseEnv(await readFile("../../.env.local", "utf8"));
const uri = new URL(local.MONGODB_URI);
if (uri.host !== "127.0.0.1:27027" || !local.MAPBOX_API_KEY?.startsWith("pk."))
    throw Error("Expected local development configuration");
const test = process.argv[2] === "site-test";
const database = test ? "circles_stage1a_test_meetings_profiles" : "circles_stage1a_test_meetings";
uri.pathname = "/" + database;
const port = test ? 3214 : 3213;
const url = "http://localhost:" + port;
const key = () => randomBytes(32).toString("hex");
const env = {
    CIRCLES_URL: url,
    CIRCLES_DOMAIN: "localhost",
    CIRCLES_INSTANCE_NAME: "Kamooni Local",
    CIRCLES_HOST: "localhost",
    CIRCLES_PORT: port,
    CIRCLES_NODE_ENV: "development",
    NEXT_PUBLIC_APP_URL: url,
    NEXT_PUBLIC_SITE_URL: url,
    NEXTAUTH_URL: url,
    CIRCLES_DEV_INTERNAL_ORIGIN: url,
    NEXT_TELEMETRY_DISABLED: 1,
    USE_SSL: false,
    CIRCLES_REGISTRY_URL: "",
    CIRCLES_JWT_SECRET: key(),
    ALTCHA_HMAC_KEY: key(),
    CRON_SECRET: key(),
    NEXTAUTH_SECRET: key(),
    MONGODB_URI: uri.href,
    CIRCLES_MONGODB_DATABASE: database,
    MINIO_BUCKET: test ? "kamooni-meeting-test-profiles" : "kamooni-meeting-test",
    MINIO_HOST: "127.0.0.1",
    MINIO_PORT: 9000,
    MAPBOX_API_KEY: local.MAPBOX_API_KEY,
    NEXT_PUBLIC_MAPBOX_TOKEN: local.MAPBOX_API_KEY,
    PENDING_REGISTRATION_ENABLED: false,
    PENDING_REGISTRATION_JOURNEY_READY: false,
    WEB_PUSH_ENABLED: false,
    WEB_PUSH_DISPATCH_ENABLED: false,
    VDB_ENABLED: false,
    EMAIL_TRANSPORT: "mailpit",
    MAILPIT_SMTP_HOST: "127.0.0.1",
    MAILPIT_SMTP_PORT: 1025,
};
await writeFile(
    "../../../../kamooni-local/livekit/" + (test ? "site-test" : "site") + "/circles/.env.local",
    Object.entries(env)
        .map(([k, v]) => k + "=" + v)
        .join("\n") + "\n",
    { flag: "wx" },
);
