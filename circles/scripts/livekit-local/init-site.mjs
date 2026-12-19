// Fresh, dedicated development checkout only. Never replace existing credentials.
import { randomBytes } from "node:crypto";
import { existsSync, writeFileSync } from "node:fs";

const base = new URL("../../.env", import.meta.url);
const local = new URL("../../.env.local", import.meta.url);
if (existsSync(base) || existsSync(local)) throw Error("Existing environment detected. See README.md.");
const token = process.env.MAPBOX_API_KEY;
if (!/^pk\.[a-zA-Z0-9._-]+$/.test(token ?? "")) throw Error("Set a public MAPBOX_API_KEY first.");

const password = () => randomBytes(32).toString("hex");
const dbPassword = password();
const options = { flag: "wx", mode: 0o600 };
writeFileSync(
    base,
    [
        "MONGO_ROOT_USERNAME=meetingdb",
        "MONGO_ROOT_PASSWORD=" + dbPassword,
        "MINIO_ROOT_USERNAME=meetingmedia",
        "MINIO_ROOT_PASSWORD=" + password(),
        "",
    ].join("\n"),
    options,
);
writeFileSync(
    local,
    "MONGODB_URI=mongodb://meetingdb:" + dbPassword + "@127.0.0.1:27027/?authSource=admin\nMAPBOX_API_KEY=" + token + "\n",
    options,
);
