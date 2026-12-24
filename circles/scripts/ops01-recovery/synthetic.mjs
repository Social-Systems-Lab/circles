// Disposable workflow fixture. No production accounts, keys, or backup data.
import { createHmac } from "node:crypto";
import http from "node:http";

const did = "a".repeat(64);
const sha = "b".repeat(40);
const chat = "c".repeat(24);
const message = "d".repeat(24);
const media = "e".repeat(24);
const jwt = "synthetic-recovery-fixture";
const encode = (value) => Buffer.from(JSON.stringify(value)).toString("base64url");
const unsigned = encode({ alg: "HS256" }) + "." + encode({ userDid: did, exp: Date.now() / 1000 + 300 });
const token = unsigned + "." + createHmac("sha256", jwt).update(unsigned).digest("base64url");
if (process.argv[2] === "fixture") {
    console.log(JSON.stringify({
        account_email: "rehearsal@example.invalid", password: "synthetic-login", account_did: did,
        app_sha: sha, chat_id: chat, message_id: message, attachment_path: "/private-media/" + media, jwt,
    }));
} else {
    http.createServer(async (request, response) => {
        const path = new URL(request.url, "http://localhost").pathname;
        const signedIn = request.headers.cookie === "token=" + token;
        if (path === "/api/version") {
            response.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ gitSha: sha }));
        } else if (path === "/login" && request.method === "POST") {
            const chunks = [];
            for await (const chunk of request) chunks.push(chunk);
            const form = new URLSearchParams(Buffer.concat(chunks).toString());
            if (form.get("email") !== "rehearsal@example.invalid" || form.get("password") !== "synthetic-login") {
                response.writeHead(403).end();
            } else {
                response.writeHead(303, { "set-cookie": "token=" + token + "; HttpOnly; Path=/", location: "/" }).end();
            }
        } else if (path === "/login") {
            response.writeHead(200, { "content-type": "text/html" }).end(
                '<form method="post"><input name="email"><input name="password" type="password"><button type="submit">Sign in</button></form>',
            );
        } else if (path === "/chat/" + chat && signedIn) {
            response.writeHead(200, { "content-type": "text/html" }).end(
                '<div data-message-id="' + message + '">Synthetic restored message</div>',
            );
        } else if (path === "/private-media/" + media && signedIn) {
            response.writeHead(200, { "content-type": "application/octet-stream" }).end("synthetic object");
        } else {
            response.writeHead(404).end();
        }
    }).listen(3000, "127.0.0.1");
}
