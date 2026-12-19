import { headers } from "next/headers";
import { notFound } from "next/navigation";
import Meeting from "./meeting";

export default async function MeetingPage() {
    if (
        process.env.NODE_ENV === "development" &&
        process.env.KAMOONI_MAP_MEETING === "site" &&
        ["http://localhost:3213", "http://localhost:3214"].includes(process.env.CIRCLES_URL ?? "") &&
        "http://" + (await headers()).get("host") === process.env.CIRCLES_URL
    )
        return null; // Mounted by the shared layout.
    if (
        process.env.NODE_ENV !== "development" ||
        process.env.KAMOONI_MAP_MEETING !== "1" ||
        (await headers()).get("host") !== "127.0.0.1:3212"
    )
        notFound();
    const key = process.env.MAPBOX_API_KEY;
    return <Meeting mapboxKey={key?.startsWith("pk.") ? key : ""} />;
}
