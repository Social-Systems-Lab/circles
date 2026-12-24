import assert from "node:assert/strict";
import { readFile, stat } from "node:fs/promises";

export async function verifyExperience({ a, b, db, open, click, shown, url, req }) {
    assert.equal(url, "http://localhost:3214/");
    assert.equal(process.env.EMAIL_TRANSPORT, "mailpit");
    assert.equal(process.env.MAILPIT_SMTP_HOST, "127.0.0.1");
    const { ObjectId } = req("mongodb");
    const { sendMeetingReminders } = req("./src/lib/data/meeting-reminders.ts");
    const _id = new ObjectId();
    const id = String(_id);
    const own = { _id, circleId: a.id, createdBy: a.owned.did };
    const startAt = new Date(Date.now() + 590000);
    const event = {
        ...own,
        startAt,
        endAt: new Date(+startAt + 3600000),
        title: "Team check-in " + id.slice(-6),
        description: "Weekly project updates",
        stage: "open",
        visibility: "public",
        createdAt: new Date(),
        hostCircleIds: [a.id],
        isVirtual: true,
        kamooniMeeting: true,
        allowMeetingGuests: true,
    };
    const guest = (await db.getDb()).collection("eventGuestInvitations");
    const address = "guest-" + id + "@example.invalid";
    const link = url + "dev/meeting?event=" + id;
    const pages = [];
    const screenshot = async (p, name) => {
        if (process.env.SHOTS) await p.screenshot({ path: process.env.SHOTS + "/" + name + ".png" });
    };
    try {
        for (const user of [a, b])
            await db.Circles.updateOne(user.owned, {
                $addToSet: { enabledModules: "events" },
                $set: { isEmailVerified: true },
            });
        await db.Events.insertOne(event);
        await db.EventRsvps.insertOne({ eventId: id, circleId: a.id, userDid: b.owned.did, status: "going" });
        await guest.insertOne({
            eventId: id,
            circleId: a.id,
            occurrenceKey: null,
            status: "going",
            tokenHash: id,
            email: address,
            details: { title: event.title, meetingUrl: link },
        });
        const before = await sendMeetingReminders(new Date(+startAt - 601000));
        assert.equal(before.sent, 0);
        const first = await sendMeetingReminders();
        console.log("Reminders", first);
        assert.equal(first.sent, 3);
        assert.equal((await sendMeetingReminders()).sent, 0);
        const mail = await (
            await fetch("http://127.0.0.1:8025/api/v1/search?query=" + encodeURIComponent("to:" + address))
        ).json();
        assert.equal(mail.messages.length, 1);
        const message = await (await fetch("http://127.0.0.1:8025/api/v1/message/" + mail.messages[0].ID)).json();
        assert(message.Text.includes(link));
        console.log("Mailpit verified, no early or duplicate messages");
        const host = await open(true, a.cookie);
        pages.push(host);
        const mobile = await open(false, b.cookie);
        pages.push(mobile);
        await mobile.setViewportSize({ width: 390, height: 844 });
        await host.goto(link, { waitUntil: "domcontentloaded" });
        await click(host, "Start meeting");
        await click(host, "Start as host");
        await shown(host, "Camera off");
        await click(host, "Camera off");
        await click(host, "Mic off");
        await mobile.goto(link, { waitUntil: "domcontentloaded" });
        await shown(mobile, "Join meeting");
        await screenshot(mobile, "mobile-lobby");
        await click(mobile, "Join meeting");
        await click(mobile, "Confirm and join");
        await shown(mobile, "Camera off");
        const began = Date.now();
        await db.Events.updateOne(own, { $set: { startAt: new Date(began - 3600000), endAt: new Date(began - 1) } });
        // Never capture the developer's desktop. Feed a moving test slide into the real LiveKit publisher.
        await host.evaluate(() => {
            const canvas = document.createElement("canvas");
            canvas.width = 1280;
            canvas.height = 720;
            const ctx = canvas.getContext("2d");
            navigator.mediaDevices.getDisplayMedia = async () => {
                const stream = canvas.captureStream(15);
                const timer = setInterval(() => {
                    if (!stream.active) return clearInterval(timer);
                    ctx.fillStyle = "#164c40";
                    ctx.fillRect(0, 0, canvas.width, canvas.height);
                    ctx.fillStyle = "#f4d671";
                    ctx.fillRect(70, 260, 100 + (Date.now() % 6000) / 25, 8);
                    ctx.font = "bold 84px sans-serif";
                    ctx.fillStyle = "white";
                    ctx.fillText("Weekly team updates", 70, 390);
                }, 70);
                return stream;
            };
        });
        await click(host, "Share screen");
        await mobile.waitForFunction(() => document.querySelector(".screen-stage video")?.videoWidth > 0);
        await screenshot(mobile, "mobile-screen");
        await screenshot(host, "desktop-screen");
        console.log("LiveKit shared screen decoded on mobile");
        await click(host, "Recording and transcript");
        await click(host, "Start recording");
        await shown(mobile, "Recording");
        await click(host, "Stop sharing");
        await mobile.locator(".screen-stage").waitFor({ state: "detached" });
        await click(host, "Recording and transcript");
        await click(host, "Start transcription");
        await host.locator(".live-caption").filter({ hasText: "Listening" }).waitFor({ timeout: 90000 });
        await shown(mobile, "Recording · Transcribing");
        await screenshot(host, "desktop-recording");
        await screenshot(mobile, "mobile-recording");
        await host.waitForTimeout(Math.max(1000, 14000 - (Date.now() - began)));
        const speech = process.env.MEETING_TEST_SPEECH;
        if (speech) {
            await host
                .locator(".live-caption")
                .filter({ hasText: /country/i })
                .waitFor({ timeout: 60000 });
        }
        await click(host, "Recording and transcript");
        const download = host.waitForEvent("download");
        await click(host, "Stop and save recording");
        const recording = await download;
        assert((await stat(await recording.path())).size > 1000);
        const textFile = speech && host.waitForEvent("download");
        await click(host, "Stop and save transcript");
        if (textFile) {
            const transcript = await textFile;
            assert.match(transcript.suggestedFilename(), /[.]txt$/);
            assert.match(await readFile(await transcript.path(), "utf8"), /00:00:\d\d .*country/i);
            console.log("Speech recognized and timestamped transcript downloaded");
        }
        await host.keyboard.press("Escape");
        await mobile.locator(".capture-notice").waitFor({ state: "detached" });
        assert.equal(await mobile.locator(".tile").count(), 2);
        console.log("Recording download, Whisper startup, participant notices and overtime OK");
        await db.Events.updateOne(own, { $set: { stage: "cancelled" } });
        await mobile.locator(".tile").first().waitFor({ state: "detached" });
        await host.locator(".tile").first().waitFor({ state: "detached" });
        console.log("Cancellation closed both sessions");
    } catch (error) {
        for (const [index, page] of pages.entries()) await screenshot(page, "experience-failed-" + index);
        throw error;
    } finally {
        for (const page of pages) await page.context().close();
        await guest.deleteOne({ eventId: id, email: address });
        await db.EventRsvps.deleteOne({ eventId: id, userDid: b.owned.did });
        await db.Events.deleteOne(own);
    }
}
