import { headers } from "next/headers";
import { notFound } from "next/navigation";
import { configuredMeetingOrigin, eventMeetingPath, isDeployedMeetingOrigin } from "@/lib/event-meeting";

export const metadata = { title: "Kamooni · Videomöte", robots: "noindex,nofollow" };

// The persistent layout owns the call. Only the authenticated server bridge
// resolves event data and grants access, including for a pasted URL.
export default async function MeetingPage({ params }: { params: Promise<{ id: string }> }) {
    const origin = configuredMeetingOrigin(process.env);
    const { id } = await params;
    if (
        !isDeployedMeetingOrigin(origin) ||
        (await headers()).get("host") !== new URL(origin).host ||
        !eventMeetingPath(id, origin)
    )
        notFound();
    return null;
}
