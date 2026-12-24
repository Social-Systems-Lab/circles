import assert from "node:assert/strict";
// @ts-expect-error Bun provides test at runtime; Bun types are not installed.
import { test } from "bun:test";
import { Errors } from "postmark";
import {
    EmailDeliveryError,
    resolveEmailTransportConfiguration,
    sendEmailWithDependencies,
    type EmailOptions,
    type EmailSenderDependencies,
} from "./email";

const token = "verification-token+/?=";
const verificationUrl = `https://staging.kamooni.org/signup/verify?token=${encodeURIComponent(token)}`;
const emailOptions: EmailOptions = {
    to: "test-member@example.invalid",
    templateAlias: "email-verification",
    templateModel: { name: "Test Member", actionUrl: verificationUrl },
};

function harness(
    role: EmailSenderDependencies["role"],
    env: Record<string, string | undefined>,
    overrides: Partial<EmailSenderDependencies> = {},
) {
    const calls = { postmark: 0, mailpit: 0 };
    const captured: unknown[] = [];
    const logs: Array<{ event: string; details: Record<string, string> }> = [];
    const dependencies: EmailSenderDependencies = {
        role,
        env,
        sendPostmark: async (configuration, options) => {
            calls.postmark += 1;
            captured.push({ configuration, options });
            return { MessageID: "test-message-id" };
        },
        sendMailpit: async (configuration, message) => {
            calls.mailpit += 1;
            captured.push({ configuration, message });
            return { messageId: "test-mailpit-message-id" };
        },
        logError: (event, details) => logs.push({ event, details }),
        ...overrides,
    };
    return { dependencies, calls, captured, logs };
}

const stagingConfig = {
    EMAIL_TRANSPORT: "mailpit",
    MAILPIT_SMTP_HOST: "mailpit",
    MAILPIT_SMTP_PORT: "1025",
    POSTMARK_API_TOKEN: "",
    POSTMARK_SENDER_EMAIL: "",
    CIRCLES_URL: "https://staging.kamooni.org",
};

test("meeting reminders carry the approved room and an optional matching RSVP link", async () => {
    const origin = stagingConfig.CIRCLES_URL;
    const id = "a".repeat(24) + "_1899000000000";
    const env = {
        ...stagingConfig, NODE_ENV: "production", KAMOONI_MEETINGS_ENABLED: "true",
        KAMOONI_MEETING_BRIDGE: "0123456789abcdef".repeat(4),
    };
    const h = harness("staging", env);
    const options = {
        to: "test@example.invalid", templateAlias: "meeting-reminder",
        templateModel: {
            title: "<Weekly>", when: "10:00 UTC", meetingEventId: id, meetingUrl: origin + "/meet/" + id,
        },
    };
    await sendEmailWithDependencies(options, h.dependencies);
    const { message } = h.captured[0] as { message: { text: string; html: string } };
    assert.ok(message.text.includes(options.templateModel.meetingUrl));
    assert.ok(message.html.includes("&lt;Weekly&gt;"));
    assert.ok(!message.html.includes("/circles/"));
    const actionUrl = origin + "/circles/demo/events/" + id + "?respond=1#event-rsvp";
    const send = (href: string) => sendEmailWithDependencies(
        { ...options, templateModel: { ...options.templateModel, actionUrl: href } }, h.dependencies,
    );
    await send(actionUrl);
    await assert.rejects(send(actionUrl.replace(id, id + "1")));
    await assert.rejects(send(actionUrl.replace(origin, "https://example.invalid")));
    assert.equal(h.calls.mailpit, 2);
});

test("Mailpit renders staging meeting links only for the exact invited occurrence", async () => {
    const origin = stagingConfig.CIRCLES_URL;
    const id = "a".repeat(24) + "_1899000000000";
    const link = origin + "/meet/" + id;
    const env = { ...stagingConfig, NODE_ENV: "production", KAMOONI_MEETINGS_ENABLED: "true",
        KAMOONI_MEETING_BRIDGE: "0123456789abcdef".repeat(4) };
    for (const guest of [true, false]) {
        const h = harness("staging", env);
        const fragment = "#" + "b".repeat(64);
        const options = {
            to: "fixture@example.invalid",
            templateAlias: guest ? "event-guest-invitation" : "event-invitation",
            templateModel: {
                title: "Test", when: "5 March 2030", location: "Hybrid", description: "",
                meetingUrl: link, meetingEventId: id,
                actionUrl: guest ? origin + "/event-invitations" + fragment :
                    origin + "/circles/demo/events/" + id + "?respond=1#event-rsvp",
                calendarUrl: origin + "/event-invitations?download=ics" + fragment,
            },
        };
        await sendEmailWithDependencies(options, h.dependencies);
        const { message } = h.captured[0] as { message: { text: string; html: string } };
        assert.ok(message.text.includes(link) && message.html.includes('href="' + link + '"'));
        assert.doesNotMatch(message.text, /localhost|local meeting/i);
        await assert.rejects(sendEmailWithDependencies(options, harness("staging", stagingConfig).dependencies));
        options.templateModel.meetingUrl = link + "1";
        await assert.rejects(sendEmailWithDependencies(options, h.dependencies));
        assert.equal(h.calls.mailpit, 1);
        assert.equal(h.calls.postmark, 0);
    }
});

test("production invitations render only the configured occurrence and never send staging or tokenized links", async () => {
    const origin = "https://kamooni.org";
    const target = "a".repeat(24) + "_1899000000000";
    const link = origin + "/meet/" + target;
    const fragment = "#" + "b".repeat(64);
    const env = {
        EMAIL_TRANSPORT: "postmark",
        POSTMARK_API_TOKEN: "fake-token",
        POSTMARK_SENDER_EMAIL: "sender@example.invalid",
        CIRCLES_URL: origin,
        NODE_ENV: "production",
        KAMOONI_MEETING_TARGET: "production",
        KAMOONI_MEETINGS_ENABLED: "true",
        KAMOONI_MEETING_BRIDGE: "0123456789abcdef".repeat(4),
    };
    for (const guest of [true, false]) {
        let delivered = 0;
        const h = harness("production", env, {
            sendPostmark: async (_, __, rendered) => {
                assert.ok(rendered?.text.split("\n").includes(link));
                assert.ok(rendered?.html.includes('href="' + link + '"'));
                delivered++;
            },
        });
        const options = {
            to: "fixture@example.invalid",
            templateAlias: guest ? "event-guest-invitation" : "event-invitation",
            templateModel: {
                title: "Test", when: "5 March 2030", location: "Hybrid", description: "",
                meetingUrl: link, meetingEventId: target,
                actionUrl: guest ? origin + "/event-invitations" + fragment :
                    origin + "/circles/demo/events/" + target + "?respond=1#event-rsvp",
                calendarUrl: origin + "/event-invitations?download=ics" + fragment,
            },
        };
        await sendEmailWithDependencies(options, h.dependencies);
        for (const meetingUrl of [link + "1", link + "?ticket=oops", link.replace(origin, stagingConfig.CIRCLES_URL)]) {
            await assert.rejects(sendEmailWithDependencies({
                ...options, templateModel: { ...options.templateModel, meetingUrl },
            }, h.dependencies), EmailDeliveryError);
        }
        await assert.rejects(sendEmailWithDependencies(options, {
            ...h.dependencies, env: { ...env, KAMOONI_MEETINGS_ENABLED: "false" },
        }), EmailDeliveryError);
        assert.equal(delivered, 1);
    }
});

test("local guest and member invitations render the validated room separately from RSVP", async () => {
    const origin = "http://localhost:3214";
    const target = "a".repeat(24) + "_1899000000000";
    const link = origin + "/dev/meeting?event=" + target;
    const fragment = "#" + "b".repeat(64);
    for (const guest of [true, false]) {
        const h = harness("development", {
            ...stagingConfig,
            MAILPIT_SMTP_HOST: "127.0.0.1",
            CIRCLES_URL: origin,
            KAMOONI_MAP_MEETING: "site",
            NODE_ENV: "development",
        });
        const invitation: EmailOptions = {
            to: "synthetic@example.invalid",
            templateAlias: guest ? "event-guest-invitation" : "event-invitation",
            templateModel: {
                title: "Å & <möte>",
                when: "5 March 2030, 15:00 UTC",
                location: "Väg 1 / Online",
                description: "Test",
                meetingUrl: link,
                meetingEventId: target,
                actionUrl: guest
                    ? origin + "/event-invitations" + fragment
                    : origin + "/circles/demo/events/" + target + "?respond=1#event-rsvp",
                calendarUrl: origin + "/event-invitations?download=ics" + fragment,
            },
        };
        await sendEmailWithDependencies(invitation, h.dependencies);
        const { message } = h.captured[0] as { message: { text: string; html: string } };
        assert.ok(message.text.split("\n").includes(link));
        assert.ok(message.html.includes('<a href="' + link + '">'));
        assert.ok(message.html.includes("Å &amp; &lt;möte&gt;"));
        assert.ok(message.text.includes(invitation.templateModel.actionUrl));
        for (const meetingUrl of [
            link + "&token=bogus",
            link + "1",
            link.replace(origin, "https://other.invalid"),
            link.replace("//", "//user@"),
        ]) {
            await assert.rejects(
                sendEmailWithDependencies(
                    {
                        ...invitation,
                        templateModel: { ...invitation.templateModel, meetingUrl },
                    },
                    h.dependencies,
                ),
                EmailDeliveryError,
            );
        }
        assert.deepEqual(h.calls, { postmark: 0, mailpit: 1 });
    }
});

test("guest invitations render the same approved details in Mailpit and Postmark", async () => {
    const guestToken = "a".repeat(64);
    const guestEmail = (origin: string): EmailOptions => ({
        to: "guest@example.invalid",
        templateAlias: "event-guest-invitation",
        templateModel: {
            title: "Park <cleanup>",
            when: "5 March 2030, 15:00–16:30 UTC",
            location: "5 Park Road / Online",
            meetingUrl: "https://meet.example.invalid/join",
            description: "Bring water & gloves",
            actionUrl: `${origin}/event-invitations#${guestToken}`,
            calendarUrl: `${origin}/event-invitations?download=ics#${guestToken}`,
        },
    });
    const staging = harness("staging", stagingConfig);
    const invitation = guestEmail(stagingConfig.CIRCLES_URL);
    await sendEmailWithDependencies(invitation, staging.dependencies);
    assert.deepEqual(staging.calls, { postmark: 0, mailpit: 1 });
    const { message } = staging.captured[0] as { message: { text: string; html: string } };
    for (const key of ["title", "when", "location", "meetingUrl", "description", "actionUrl", "calendarUrl"]) {
        assert.ok(message.text.includes(invitation.templateModel[key]));
    }
    assert.match(message.html, /Park &lt;cleanup&gt;|Bring water &amp; gloves/);
    assert.match(message.html, /href="https:\/\/staging\.kamooni\.org\/event-invitations\?download=ics#[a-f0-9]{64}"/);

    let delivered = false;
    const production = harness("production", {
        EMAIL_TRANSPORT: "postmark",
        POSTMARK_API_TOKEN: "fake-token",
        POSTMARK_SENDER_EMAIL: "sender@example.invalid",
        CIRCLES_URL: "https://kamooni.org",
    }, {
        sendPostmark: async (_, options, rendered) => {
            assert.equal(options.to, invitation.to);
            assert.ok(rendered?.html.includes(`https://kamooni.org/event-invitations#${guestToken}`));
            assert.ok(rendered?.html.includes("Bring water &amp; gloves"));
            delivered = true;
        },
    });
    await sendEmailWithDependencies(guestEmail("https://kamooni.org"), production.dependencies);
    assert.equal(delivered, true);

    for (const calendarUrl of [
        `https://example.invalid/event-invitations?download=ics#${guestToken}`,
        `${stagingConfig.CIRCLES_URL}/event-invitations?download=ics#${"b".repeat(64)}`,
        `${stagingConfig.CIRCLES_URL}/other-event?download=ics#${guestToken}`,
    ]) {
        await assert.rejects(sendEmailWithDependencies({
            ...invitation, templateModel: { ...invitation.templateModel, calendarUrl },
        }, staging.dependencies), EmailDeliveryError);
    }
    assert.deepEqual(staging.calls, { postmark: 0, mailpit: 1 });
    assert.ok(!JSON.stringify(staging.logs).includes(guestToken));
});

test("Mailpit renders event details and a safe, direct RSVP link", async () => {
    const actionUrl =
        "https://staging.kamooni.org/circles/test-host/events/64b000000000000000000099?respond=1#event-rsvp";
    const invitation = {
        to: emailOptions.to,
        templateAlias: "event-invitation",
        templateModel: {
            title: "Park <cleanup>",
            when: "24 November 2026 09:00 UTC",
            location: "1 Park Road",
            actionUrl,
        },
    };
    const testHarness = harness("staging", stagingConfig);
    await sendEmailWithDependencies(invitation, testHarness.dependencies);
    assert.equal(testHarness.calls.postmark, 0);
    assert.equal(testHarness.calls.mailpit, 1);
    const { message } = testHarness.captured[0] as { message: { text: string; html: string } };
    for (const content of ["Park <cleanup>", "24 November 2026 09:00 UTC", "1 Park Road", actionUrl]) {
        assert.ok(message.text.includes(content));
    }
    assert.ok(message.html.includes("Park &lt;cleanup&gt;"));
    assert.ok(message.html.includes(`href="${actionUrl}"`));

    const productionHarness = harness(
        "production",
        {
            EMAIL_TRANSPORT: "postmark",
            POSTMARK_API_TOKEN: "fake-token",
            POSTMARK_SENDER_EMAIL: "sender@example.invalid",
            CIRCLES_URL: "https://kamooni.example.invalid",
        },
        {
            sendPostmark: async (_configuration, _options, eventInvitation) => {
                assert.ok(eventInvitation);
                assert.ok(
                    eventInvitation.text.includes(actionUrl.replace("staging.kamooni.org", "kamooni.example.invalid")),
                );
                assert.ok(eventInvitation.html.includes("Park &lt;cleanup&gt;"));
            },
        },
    );
    await sendEmailWithDependencies(
        {
            ...invitation,
            templateModel: {
                ...invitation.templateModel,
                actionUrl: actionUrl.replace("staging.kamooni.org", "kamooni.example.invalid"),
            },
        },
        productionHarness.dependencies,
    );
    assert.equal(productionHarness.calls.mailpit, 0);

    const externalLink = {
        ...invitation,
        templateModel: {
            ...invitation.templateModel,
            actionUrl: actionUrl.replace("staging.kamooni.org", "example.invalid"),
        },
    };
    await assert.rejects(sendEmailWithDependencies(externalLink, testHarness.dependencies), EmailDeliveryError);
    assert.equal(testHarness.calls.mailpit, 1);
});

test("production Postmark transport preserves templated-message dispatch", async () => {
    const testHarness = harness("production", {
        EMAIL_TRANSPORT: "postmark",
        POSTMARK_API_TOKEN: "test-postmark-token",
        POSTMARK_SENDER_EMAIL: "sender@example.invalid",
    });

    await sendEmailWithDependencies(emailOptions, testHarness.dependencies);

    assert.equal(testHarness.calls.postmark, 1);
    assert.equal(testHarness.calls.mailpit, 0);
    assert.equal(testHarness.logs.length, 0);
});

test("Postmark delivery failures reject with a sanitized error and log no message secrets", async () => {
    const testHarness = harness(
        "production",
        {
            EMAIL_TRANSPORT: "postmark",
            POSTMARK_API_TOKEN: "test-postmark-token",
            POSTMARK_SENDER_EMAIL: "sender@example.invalid",
        },
        {
            sendPostmark: async () => {
                throw Object.assign(new Error(`failed ${verificationUrl} for ${emailOptions.to}`), {
                    code: "ECONNRESET",
                });
            },
        },
    );

    await assert.rejects(sendEmailWithDependencies(emailOptions, testHarness.dependencies), EmailDeliveryError);

    const logged = JSON.stringify(testHarness.logs);
    assert.equal(testHarness.logs[0]?.details.error, "ECONNRESET");
    assert.doesNotMatch(logged, /verification-token|staging\.kamooni|test-member|example\.invalid/);
});

test("Postmark SDK failures use stable sanitized categories despite minified names", async () => {
    const cases: Array<[Error, string]> = [
        [new Errors.InvalidAPIKeyError(`invalid key ${token}`, 10, 401), "postmark_invalid_api_key"],
        [new Errors.InvalidEmailRequestError(`invalid ${emailOptions.to}`, 300, 422), "postmark_invalid_email_request"],
        [new Errors.InactiveRecipientsError(`inactive ${emailOptions.to}`, 406, 422), "postmark_inactive_recipient"],
        [new Errors.RateLimitExceededError(`rate limit ${token}`, 429, 429), "postmark_rate_limit"],
        [new Errors.InternalServerError(`server ${verificationUrl}`, 500, 500), "postmark_internal"],
        [new Errors.ServiceUnavailablerError("unavailable", 503, 503), "postmark_unavailable"],
        [new Errors.ApiInputError("api input", 300, 422), "postmark_api_input"],
        [new Errors.HttpError("http failure", 777, 400), "postmark_http_400_777"],
        [new Errors.UnknownError("http failure", 300, 422), "postmark_http_422_300"],
    ];
    const transportError = Object.assign(new Errors.PostmarkError(`failed ${verificationUrl}`, 0, 0), {
        name: "b",
    });
    cases.push([transportError, "postmark_transport"]);
    cases.push([new Errors.PostmarkError("non-http failure", 500, 0), "postmark_error_500_0"]);

    for (const [error, expected] of cases) {
        const testHarness = harness(
            "production",
            {
                EMAIL_TRANSPORT: "postmark",
                POSTMARK_API_TOKEN: "test-postmark-token",
                POSTMARK_SENDER_EMAIL: "sender@example.invalid",
            },
            {
                sendPostmark: async () => {
                    throw error;
                },
            },
        );
        await assert.rejects(sendEmailWithDependencies(emailOptions, testHarness.dependencies), EmailDeliveryError);
        assert.equal(testHarness.logs[0]?.details.error, expected);
        const logged = JSON.stringify(testHarness.logs);
        assert.doesNotMatch(logged, /verification-token|signup\/verify|test-member|example\.invalid/);
    }

    const minifiedUnknown = Object.assign(new Error(`failed ${verificationUrl} for ${emailOptions.to}`), {
        name: "b",
    });
    const testHarness = harness(
        "production",
        {
            EMAIL_TRANSPORT: "postmark",
            POSTMARK_API_TOKEN: "test-postmark-token",
            POSTMARK_SENDER_EMAIL: "sender@example.invalid",
        },
        {
            sendPostmark: async () => {
                throw minifiedUnknown;
            },
        },
    );
    await assert.rejects(sendEmailWithDependencies(emailOptions, testHarness.dependencies), EmailDeliveryError);
    assert.equal(testHarness.logs[0]?.details.error, "unknown");
});

test("Mailpit captures the pending verification link without changing its encoded token", async () => {
    const testHarness = harness("staging", stagingConfig);

    await sendEmailWithDependencies(emailOptions, testHarness.dependencies);

    assert.equal(testHarness.calls.mailpit, 1);
    assert.equal(testHarness.calls.postmark, 0);
    const captured = testHarness.captured[0] as { message: { text: string; html: string; to: string } };
    assert.equal(captured.message.to, emailOptions.to);
    assert.ok(captured.message.text.includes(verificationUrl));
    assert.ok(captured.message.html.includes(verificationUrl.replaceAll("&", "&amp;")));
    assert.equal(testHarness.logs.length, 0);
});

test("Mailpit rejects unsupported templates and routes without sending", async () => {
    const testHarness = harness("staging", stagingConfig);
    const unsupported = { ...emailOptions, templateAlias: "password-reset" };

    await assert.rejects(sendEmailWithDependencies(unsupported, testHarness.dependencies), EmailDeliveryError);
    assert.equal(testHarness.calls.mailpit, 0);
    assert.equal(testHarness.calls.postmark, 0);

    const externalUrl = { ...emailOptions, templateModel: { actionUrl: "https://evil.example/signup/verify?token=x" } };
    await assert.rejects(sendEmailWithDependencies(externalUrl, testHarness.dependencies), EmailDeliveryError);
    assert.equal(testHarness.calls.mailpit, 0);

    const wrongPath = {
        ...emailOptions,
        templateModel: { actionUrl: `https://staging.kamooni.org/register/verify?token=${encodeURIComponent(token)}` },
    };
    await assert.rejects(sendEmailWithDependencies(wrongPath, testHarness.dependencies), EmailDeliveryError);
    assert.equal(testHarness.calls.mailpit, 0);
});

test("Mailpit supports the existing account verification route without enabling other templates", async () => {
    const testHarness = harness("staging", stagingConfig);
    const legacyVerification = {
        ...emailOptions,
        templateModel: {
            name: "Existing Member",
            actionUrl: "https://staging.kamooni.org/verify-email?token=legacy-token",
        },
    };

    await sendEmailWithDependencies(legacyVerification, testHarness.dependencies);
    assert.equal(testHarness.calls.mailpit, 1);
    assert.equal(testHarness.calls.postmark, 0);
});

test("missing or invalid transport configuration fails closed", async () => {
    for (const [role, env] of [
        ["development", {}],
        ["production", { EMAIL_TRANSPORT: "mailpit", POSTMARK_API_TOKEN: "x", POSTMARK_SENDER_EMAIL: "x" }],
        [
            "staging",
            { ...stagingConfig, EMAIL_TRANSPORT: "postmark", POSTMARK_API_TOKEN: "", POSTMARK_SENDER_EMAIL: "" },
        ],
        ["staging", { ...stagingConfig, POSTMARK_API_TOKEN: "accidental-secret" }],
        ["staging", { ...stagingConfig, MAILPIT_SMTP_HOST: "smtp.external.example" }],
        ["staging", { ...stagingConfig, CIRCLES_URL: "https://kamooni.org" }],
    ] as Array<[EmailSenderDependencies["role"], Record<string, string | undefined>]>) {
        assert.throws(() => resolveEmailTransportConfiguration(role, env), EmailDeliveryError);
        const testHarness = harness(role, env);
        await assert.rejects(sendEmailWithDependencies(emailOptions, testHarness.dependencies), EmailDeliveryError);
        assert.equal(testHarness.calls.postmark, 0);
        assert.equal(testHarness.calls.mailpit, 0);
    }
});

test("production requires both Postmark credentials and never accepts Mailpit", () => {
    for (const env of [
        { EMAIL_TRANSPORT: "postmark", POSTMARK_SENDER_EMAIL: "sender@example.invalid" },
        { EMAIL_TRANSPORT: "postmark", POSTMARK_API_TOKEN: "test-postmark-token" },
        {
            EMAIL_TRANSPORT: "mailpit",
            POSTMARK_API_TOKEN: "test-postmark-token",
            POSTMARK_SENDER_EMAIL: "sender@example.invalid",
        },
    ]) {
        assert.throws(() => resolveEmailTransportConfiguration("production", env), EmailDeliveryError);
    }
});

test("unavailable SMTP rejects and never falls back to Postmark", async () => {
    const testHarness = harness("staging", stagingConfig, {
        sendMailpit: async () => {
            throw Object.assign(new Error(`socket failure ${verificationUrl}`), { code: "ECONNREFUSED" });
        },
    });

    await assert.rejects(sendEmailWithDependencies(emailOptions, testHarness.dependencies), EmailDeliveryError);

    assert.equal(testHarness.calls.postmark, 0);
    const logged = JSON.stringify(testHarness.logs);
    assert.equal(testHarness.logs[0]?.details.error, "ECONNREFUSED");
    assert.doesNotMatch(logged, /verification-token|staging\.kamooni|test-member/);
});

test("local development requires explicit loopback Mailpit configuration", () => {
    assert.throws(() => resolveEmailTransportConfiguration("development", {}), EmailDeliveryError);
    assert.throws(
        () =>
            resolveEmailTransportConfiguration("development", {
                EMAIL_TRANSPORT: "mailpit",
                MAILPIT_SMTP_HOST: "smtp.example.com",
                MAILPIT_SMTP_PORT: "25",
                CIRCLES_URL: "https://kamooni.org",
            }),
        EmailDeliveryError,
    );
    assert.doesNotThrow(() =>
        resolveEmailTransportConfiguration("development", {
            EMAIL_TRANSPORT: "mailpit",
            MAILPIT_SMTP_HOST: "127.0.0.1",
            MAILPIT_SMTP_PORT: "1025",
            CIRCLES_URL: "http://localhost:3000",
        }),
    );
});
