"use client";
import Link from "next/link";
import { CalendarPlus } from "lucide-react";
import { useMeetingOrigin } from "./use-event-join";
import { planningPath } from "@/lib/event-meeting";

export function PlanEventLink() {
    const origin = useMeetingOrigin();
    if (!origin) return null;
    return (
        <Link
            prefetch={false}
            href={planningPath(origin)}
            className="mx-3 my-2 inline-flex items-center justify-center gap-2 rounded-xl bg-[hsl(var(--button-primary))] px-4 py-2.5 text-sm font-medium text-white hover:bg-[hsl(var(--button-primary-hover))]"
        >
            <CalendarPlus size={17} aria-hidden="true" />
            Planera ett event
        </Link>
    );
}
