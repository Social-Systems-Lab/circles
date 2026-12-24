import { PagesSettingsForm } from "@/components/forms/circle-settings/pages-settings-form";
import { configuredMeetingOrigin } from "@/lib/event-meeting";
import { getCircleSettingsAccess } from "../../circle-page-access";
import { notFound } from "next/navigation";

type PageProps = {
    params: Promise<{ handle: string }>;
    searchParams: Promise<{ [key: string]: string | string[] | undefined }>;
};

export default async function PagesSettingsPage(props: PageProps) {
    const { handle } = await props.params;
    const access = await getCircleSettingsAccess(handle);
    if (!access) notFound();
    const { circle } = access;
    const planEvent =
        !!configuredMeetingOrigin(process.env) &&
        (await props.searchParams).from === "meeting" &&
        circle.circleType === "user" &&
        circle.did === access.viewerDid;

    return (
        <div className="container py-6">
            <h1 className="mb-6 text-2xl font-bold">{planEvent ? "Plan an event" : "Modules Settings"}</h1>
            <p className="mb-6 text-muted-foreground">
                {planEvent
                    ? "Enable Events to plan a meeting on your profile. Saving adds Events to your menu and opens the event form."
                    : "Manage the modules that appear in the circle’s navigation menu. Enable or disable modules to control what functionality is available in your circle."}
            </p>
            <PagesSettingsForm
                circle={{ _id: circle._id, enabledModules: circle.enabledModules, circleType: circle.circleType }}
                planEvent={planEvent}
            />
        </div>
    );
}
