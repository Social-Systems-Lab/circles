import assert from "node:assert/strict";
import { join } from "node:path";

export async function verifyChecklist({ a, b, db, req, open, url }) {
    assert.equal(url, "http://localhost:3214/");
    const rules = Object.fromEntries(
        req("./src/lib/community-guidelines.ts").COMMUNITY_GUIDELINE_RULE_IDS.map((id) => [
            id,
            { accepted: true, acceptedAt: new Date() },
        ]),
    );
    await db.Circles.updateOne(a.owned, {
        $set: { communityGuidelinesAcceptance: rules, description: "", content: "" },
        $pull: { completedOnboardingSteps: "profileCompletionWelcomeSeen" },
    });
    const page = await open(false, a.cookie);
    const own = url + "circles/" + a.handle;
    const go = (path) => page.goto(path, { waitUntil: "load", timeout: 150000 });
    const card = page.getByRole("region", { name: "Get ready to participate" });
    const button = (name) => card.getByRole("button", { name, exact: true });
    const capture = async (label) => {
        await page.evaluate(() => document.fonts.ready);
        await card.evaluate((el) => el.scrollIntoView({ block: "center", behavior: "instant" }));
        assert.ok(
            await card.evaluate(
                (el) =>
                    el.scrollWidth <= el.clientWidth + 1 && el.getBoundingClientRect().right <= window.innerWidth + 1,
            ),
        );
        if (process.env.SHOTS)
            await card.screenshot({ path: join(process.env.SHOTS, label + ".png"), animations: "disabled" });
    };
    try {
        await go(own + "/home");
        await card.getByText("2 of 3 complete").waitFor();
        await card.getByText("Email verified").waitFor();
        await card.getByText("Rules accepted").waitFor();
        assert.equal(await card.getByText("Profile photo added").count(), 0);
        await capture("profile-steps");
        console.log("Checklist: desktop OK");
        await page.setViewportSize({ width: 390, height: 844 });
        await page.waitForFunction(() => document.querySelector("section[aria-labelledby]")?.clientWidth < 390);
        await capture("profile-steps-mobile");
        await button("Write introduction").click();
        const editor = card.getByRole("textbox", { name: "Introduce yourself" });
        assert.ok(await editor.evaluate((el) => document.activeElement === el));
        await editor.fill("   ");
        assert.ok(await button("Save introduction").isDisabled());
        await button("Cancel").click();
        await button("Write introduction").click();
        const intro = "I enjoy meeting people who make music.";
        await editor.fill(intro);
        await capture("profile-introduction");
        await button("Save introduction").click();
        await page.getByText("You're ready to participate!", { exact: false }).first().waitFor();
        assert.equal((await db.Circles.findOne(a.owned, { projection: { description: 1 } })).description, intro);
        console.log("Checklist: mobile, focus, cancel, validation and save OK");
        await go(url + "circles/" + b.handle + "/home");
        await page.getByText(b.name, { exact: true }).first().waitFor();
        assert.equal(await card.count(), 0);
        await db.Circles.updateOne(a.owned, { $unset: { picture: "", communityGuidelinesAcceptance: "" } });
        await go(own + "/home");
        await button("Review rules").waitFor();
        await capture("profile-rules");
        await button("Review rules").click();
        await page.getByRole("dialog", { name: "Agree to the Kamooni rules" }).waitFor();
        await page.keyboard.press("Escape");
        await card.getByRole("link", { name: /Add a profile photo/ }).click();
        await page.locator("#profile-images").waitFor({ timeout: 120000 });
        console.log("Checklist: visitor, rules and optional photo link OK");
        await db.Circles.updateOne(a.owned, { $set: { isEmailVerified: false, communityGuidelinesAcceptance: rules } });
        await go(own + "/home");
        const account = card.getByRole("link", { name: "Account settings" });
        assert.equal(
            await account.getAttribute("href"),
            new URL(own).pathname + "/settings/subscription#email-verification",
        );
        await card.getByText("2 of 3 complete").waitFor();
        console.log("Checklist: email action OK");
    } finally {
        await page.context().close();
    }
}
