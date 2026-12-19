"use client";

import React, { useCallback, useEffect, useMemo, useState, Suspense } from "react";
import Link from "next/link";
import { useSearchParams, useRouter, usePathname } from "next/navigation";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import CalendarView from "./calendar";
import EventTimeline, { type ShiftTimelineItem } from "./event-timeline";
import type { EventDisplay, TaskDisplay } from "@/models/models";
import { Checkbox } from "@/components/ui/checkbox";
import { Label } from "@/components/ui/label";
import { getEventsAction } from "@/app/circles/[handle]/events/actions";
import { getGoalsAction } from "@/app/circles/[handle]/goals/actions";
import { getTasksAction } from "@/app/circles/[handle]/tasks/actions";
import { getIssuesAction } from "@/app/circles/[handle]/issues/actions";
import { isPageAccessError } from "@/lib/page-action-access";
import { getShiftEndAt, getShiftStartAt, isShiftTask } from "../tasks/shift-task-utils";

type Props = {
    circleId: string;
    circleHandle: string;
    isOwnProfile: boolean;
    events: EventDisplay[];
    canCreate: boolean;
};

type Milestone = {
    id: string;
    type: "goal" | "task" | "issue";
    title: string;
    date: Date | string;
    circleHandle?: string;
};

function EventsTabsContent({ circleId, circleHandle, isOwnProfile, events, canCreate }: Props) {
    const searchParams = useSearchParams();
    const router = useRouter();
    const pathname = usePathname();

    const initialTab = useMemo(() => {
        const v = (searchParams.get("view") || "").toLowerCase();
        return v === "calendar" ? "calendar" : "timeline";
    }, [searchParams]);

    const [tab, setTab] = useState<"calendar" | "timeline">(initialTab as "calendar" | "timeline");
    const [includeCreated, setIncludeCreated] = useState(true);
    const [includeParticipating, setIncludeParticipating] = useState(true);
    const [filteredEvents, setFilteredEvents] = useState(events);
    const [loadError, setLoadError] = useState<string>();
    const [reload, setReload] = useState(0);
    const [milestones, setMilestones] = useState<Milestone[]>([]);
    const [shifts, setShifts] = useState<ShiftTimelineItem[]>([]);

    const getCanonicalEventId = useCallback((event: EventDisplay) => {
        const rawId = (event as any).originalEventId ?? (event as any)._id;
        return rawId?.toString?.() || rawId || "";
    }, []);

    const handleEventHidden = useCallback(
        (eventId: string) => {
            if (!eventId) return;
            setFilteredEvents((prev) =>
                prev.filter((evt) => {
                    const id = getCanonicalEventId(evt);
                    return id !== eventId;
                }),
            );
        },
        [getCanonicalEventId, setFilteredEvents],
    );

    useEffect(() => {
        let current = true;
        const fetchEvents = async () => {
            if (isOwnProfile) {
                const now = new Date();
                const lastYear = new Date(now);
                lastYear.setFullYear(now.getFullYear() - 1);
                const nextYear = new Date(now);
                nextYear.setFullYear(now.getFullYear() + 1);
                const data = await getEventsAction(
                    circleHandle,
                    { from: lastYear.toISOString(), to: nextYear.toISOString() },
                    includeCreated,
                    includeParticipating,
                );
                if (current) setFilteredEvents(data.events);
            }
        };

        fetchEvents().catch((error: unknown) => {
            if (!current) return;
            setFilteredEvents([]);
            setLoadError(isPageAccessError(error) ? error.message : "Det gick inte att hämta eventen. Försök igen.");
        });
        return () => {
            current = false;
        };
    }, [includeCreated, includeParticipating, circleHandle, isOwnProfile, reload]);

    useEffect(() => {
        let current = true;
        const fetchMilestones = async () => {
            try {
                const includeCreatedFinal = isOwnProfile ? includeCreated : undefined;
                const includeParticipatingFinal = isOwnProfile ? includeParticipating : undefined;

                const [goalsRes, tasksRes, issuesRes] = await Promise.all([
                    getGoalsAction(circleHandle, includeCreatedFinal, includeParticipatingFinal),
                    getTasksAction(circleHandle, includeCreatedFinal, includeParticipatingFinal),
                    getIssuesAction(circleHandle, includeCreatedFinal, includeParticipatingFinal),
                ]);

                const goalMilestones: Milestone[] = (goalsRes?.goals || [])
                    .filter((g: any) => g?.targetDate && g?.stage !== "completed")
                    .map((g: any) => ({
                        id: (g as any)._id?.toString?.() || g._id,
                        type: "goal",
                        title: g.title,
                        date: g.targetDate,
                    }));

                const taskMilestones: Milestone[] = (tasksRes?.tasks || [])
                    .filter((t: any) => t?.targetDate && t?.stage !== "resolved" && !isShiftTask(t))
                    .map((t: any) => ({
                        id: (t as any)._id?.toString?.() || t._id,
                        type: "task",
                        title: t.title,
                        date: t.targetDate,
                        circleHandle: t.circle?.handle,
                    }));

                const now = new Date();
                const shiftItems: ShiftTimelineItem[] = (tasksRes?.tasks || [])
                    .filter((task: TaskDisplay) => isShiftTask(task))
                    .map((task: TaskDisplay) => {
                        const startAt = getShiftStartAt(task);
                        const endAt = getShiftEndAt(task);
                        return {
                            id: (task as any)._id?.toString?.() || String(task._id || ""),
                            task,
                            circleHandle: task.circle?.handle,
                            startAt: startAt?.toISOString() ?? null,
                            endAt: endAt?.toISOString() ?? null,
                        };
                    })
                    .filter((shift) => {
                        if (!shift.startAt) {
                            return false;
                        }

                        if (shift.endAt) {
                            return new Date(shift.endAt) >= now;
                        }

                        return new Date(shift.startAt) >= now;
                    });

                const issueMilestones: Milestone[] = (issuesRes || [])
                    .filter((i: any) => i?.targetDate && i?.stage !== "resolved")
                    .map((i: any) => ({
                        id: (i as any)._id?.toString?.() || i._id,
                        type: "issue",
                        title: i.title,
                        date: i.targetDate,
                    }));

                if (!current) return;
                setMilestones([...goalMilestones, ...taskMilestones, ...issueMilestones]);
                setShifts(shiftItems);
            } catch (e) {
                if (!current) return;
                if (isPageAccessError(e)) {
                    setFilteredEvents([]);
                    setLoadError(e.message);
                }
                setMilestones([]);
                setShifts([]);
            }
        };

        fetchMilestones();
        return () => {
            current = false;
        };
    }, [circleHandle, isOwnProfile, includeCreated, includeParticipating, reload]);

    if (loadError)
        return (
            <div role="alert" data-event-load-error className="m-4 rounded-xl border bg-white p-5 text-sm">
                <p>{loadError}</p>
                <button
                    type="button"
                    className="mt-3 font-semibold text-emerald-800 underline"
                    onClick={() => {
                        setLoadError(undefined);
                        setMilestones([]);
                        setShifts([]);
                        setReload((value) => value + 1);
                        router.refresh();
                    }}
                >
                    Försök igen
                </button>
            </div>
        );

    const onTabChange = (value: string) => {
        const newTab = (value === "timeline" ? "timeline" : "calendar") as "calendar" | "timeline";
        setTab(newTab);
        // Keep URL in sync (optional)
        const sp = new URLSearchParams(searchParams.toString());
        if (newTab === "timeline") {
            sp.delete("view");
        } else {
            sp.set("view", "calendar");
        }
        router.replace(`${pathname}?${sp.toString()}`);
    };

    return (
        <div className="flex w-full flex-col items-center">
            <div className="w-full max-w-[1100px]">
                <Tabs value={tab} onValueChange={onTabChange} className="w-full">
                    <div className="mb-4 flex items-center justify-between">
                        <div className="text-2xl font-semibold">Events</div>
                        <div className="flex items-center gap-2">
                            <TabsList className="mr-2 bg-transparent p-0">
                                <TabsTrigger
                                    value="timeline"
                                    className="mr-1 rounded-md px-3 py-1.5 text-sm font-medium text-muted-foreground data-[state=active]:bg-muted data-[state=active]:text-foreground data-[state=active]:shadow-none"
                                >
                                    Timeline
                                </TabsTrigger>
                                <TabsTrigger
                                    value="calendar"
                                    className="rounded-md px-3 py-1.5 text-sm font-medium text-muted-foreground data-[state=active]:bg-muted data-[state=active]:text-foreground data-[state=active]:shadow-none"
                                >
                                    Calendar
                                </TabsTrigger>
                            </TabsList>

                            {canCreate && (
                                <Link
                                    href={`/circles/${circleHandle}/events/create`}
                                    className="inline-flex items-center rounded-md bg-[hsl(var(--button-primary))] px-4 py-2 text-sm font-medium text-[hsl(var(--button-primary-foreground))] hover:bg-[hsl(var(--button-primary-hover))]"
                                >
                                    Create Event
                                </Link>
                            )}
                        </div>
                    </div>
                    {isOwnProfile && (
                        <div className="flex items-center gap-4 py-2">
                            <div className="flex items-center gap-2">
                                <Checkbox
                                    id="includeCreated"
                                    checked={includeCreated}
                                    onCheckedChange={(checked) => setIncludeCreated(Boolean(checked))}
                                />
                                <Label htmlFor="includeCreated">Show created</Label>
                            </div>
                            <div className="flex items-center gap-2">
                                <Checkbox
                                    id="includeParticipating"
                                    checked={includeParticipating}
                                    onCheckedChange={(checked) => setIncludeParticipating(Boolean(checked))}
                                />
                                <Label htmlFor="includeParticipating">Show participating</Label>
                            </div>
                        </div>
                    )}

                    <TabsContent value="timeline" className="mt-0">
                        <EventTimeline
                            circleHandle={circleHandle}
                            circleId={circleId}
                            events={filteredEvents}
                            shifts={shifts}
                            milestones={milestones}
                            onEventHidden={handleEventHidden}
                        />
                    </TabsContent>
                </Tabs>
            </div>
            <Tabs value={tab} onValueChange={onTabChange} className="w-full">
                <TabsContent value="calendar" className="mt-0">
                    <CalendarView
                        circleHandle={circleHandle}
                        circleId={circleId}
                        events={filteredEvents}
                        milestones={milestones}
                    />
                </TabsContent>
            </Tabs>
        </div>
    );
}

export default function EventsTabs(props: Props) {
    return (
        <Suspense fallback={<div className="p-8 text-center text-muted-foreground">Loading events...</div>}>
            <EventsTabsContent key={props.circleId} {...props} />
        </Suspense>
    );
}
