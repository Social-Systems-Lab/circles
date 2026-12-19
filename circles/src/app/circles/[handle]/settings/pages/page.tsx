import { PagesSettingsForm } from "@/components/forms/circle-settings/pages-settings-form";
import { configuredMeetingOrigin } from "@/lib/event-meeting";
import { notFound } from "next/navigation";
import { getCircleSettingsAccess } from "../../circle-page-access";
import { isRepositoryBackendEnabled } from "@/lib/data/repository-access";
import { isAuthorized } from "@/lib/auth/auth";
import { features } from "@/lib/data/constants";

type PageProps = {
    params: Promise<{ handle: string }>;
    searchParams: Promise<{ [key: string]: string | string[] | undefined }>;
};

export default async function PagesSettingsPage(props: PageProps) {
    const params = await props.params;
    const { handle } = params;
    const access = await getCircleSettingsAccess(handle);
    if (!access?.circle._id || access.delegatedAboutEditor ||
        !(await isAuthorized(access.viewerDid, access.circle._id.toString(), features.settings.view))) notFound();
    const { circle } = access;
    const showRepository = isRepositoryBackendEnabled();
    const enabledModules = circle.enabledModules?.filter((module) => showRepository || module !== "repository");
    const planEvent =
        !!configuredMeetingOrigin(process.env) &&
        (await props.searchParams).from === "meeting" &&
        circle.circleType === "user" &&
        circle.did === access.viewerDid;

    return (
        <div className="container py-6">
            <h1 className="mb-6 text-2xl font-bold">{planEvent ? "Planera ett event" : "Modules Settings"}</h1>
            <p className="mb-6 text-muted-foreground">
                {planEvent
                    ? "För att skapa event på din profil behöver du först slå på Events. När du sparar visas Events i din profilmeny och du kommer vidare till eventplaneringen."
                    : "Manage the modules that appear in the circle’s navigation menu. Enable or disable modules to control what functionality is available in your circle."}
            </p>
            <PagesSettingsForm
                circle={{ _id: circle._id.toString(), enabledModules, circleType: circle.circleType }}
                showRepository={showRepository}
                planEvent={planEvent}
            />
        </div>
    );
}
