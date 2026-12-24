"use client";

import React, { useState, useTransition } from "react";
import { EventDisplay } from "@/models/models";
import { eventEndDate } from "@/lib/event-dates";
import { haversineKm, getUserLocation } from "@/lib/utils";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { useToast } from "@/components/ui/use-toast";
import {
    rsvpEventAction,
    cancelRsvpAction,
    changeEventStageAction,
    cancelEventOccurrenceAction,
    rsvpEventOccurrenceAction,
    cancelEventOccurrenceRsvpAction,
    hideCancelledEventAction,
    unhideCancelledEventAction,
    deleteEventAction,
} from "@/app/circles/[handle]/events/actions";
import { useRouter } from "next/navigation";
import Link from "next/link";
import { format } from "date-fns";
import ImageCarousel from "@/components/ui/image-carousel";
import { Calendar, Download, MapPin, Clock, X, Video, Copy, Check } from "lucide-react";
import { HoverCard, HoverCardContent, HoverCardTrigger } from "@/components/ui/hover-card";
import { MapDisplay } from "@/components/map/map";
import type { Circle, Media } from "@/models/models";

const getDistanceString = (distance: number) => {
    if (distance < 1) {
        return `${Math.round(distance * 1000)} m`;
    }
    if (distance < 10) {
        return `${distance.toFixed(1)} km`;
    }
    if (distance < 100) {
        return `${(distance / 10).toFixed(1)} mil`;
    }
    return `${(distance / 10).toFixed(0)} mil`;
};
import InvitedUserList from "./invited-user-list";
import InviteModal from "./invite-modal";
import OccurrenceInviteModal from "./occurrence-invite-modal";
import OccurrenceInviteeList from "./occurrence-invitee-list";
import AttendeesList from "./attendees-list";
import RsvpDialog from "./rsvp-dialog";
import EventTasksPanel from "./event-tasks-panel";
import { externalMeetingUrl, getMeetingEventId } from "@/lib/event-meeting";
import { googleCalendarUrl } from "@/lib/event-calendar";
import { useEventJoin, useMeetingOrigin } from "./use-event-join";
import { CommentSection } from "../feeds/CommentSection";
import RichText from "../feeds/RichText";
import { userAtom, mapboxKeyAtom, zoomContentAtom, triggerMapOpenAtom } from "@/lib/data/atoms";
import { useAtom } from "jotai";
import {
    AlertDialog,
    AlertDialogAction,
    AlertDialogCancel,
    AlertDialogContent,
    AlertDialogDescription,
    AlertDialogFooter,
    AlertDialogHeader,
    AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import { shouldShowCancelEventOccurrence } from "@/lib/event-occurrence";
import { dispatchNotificationRefresh } from "@/lib/client/notification-events";

type Props = {
    circle?: Circle;
    circleHandle: string;
    event: EventDisplay;
    signedIn?: boolean;
    guestAttendeeNames?: string[];
    canEdit?: boolean;
    canReview?: boolean;
    canModerate?: boolean;
    isAuthor?: boolean;
    isPreview?: boolean;
    onOpen?: () => void;
    onClose?: () => void;
};

export default function EventDetail({
    circle,
    circleHandle,
    event,
    signedIn,
    guestAttendeeNames = [],
    canEdit,
    canReview,
    canModerate,
    isPreview,
    onOpen, // Callback when opening the event
    onClose,
    isAuthor,
}: Props) {
    const { toast } = useToast();
    const [user, setUser] = useAtom(userAtom);
    const [mapboxKey] = useAtom(mapboxKeyAtom);
    const [, setZoomContent] = useAtom(zoomContentAtom);
    const [, setTriggerOpen] = useAtom(triggerMapOpenAtom);
    const router = useRouter();
    const [isPending, startTransition] = useTransition();
    const [isInviteModalOpen, setInviteModalOpen] = useState(false);
    const [isOccurrenceInviteModalOpen, setOccurrenceInviteModalOpen] = useState(false);
    const [isRsvpDialogOpen, setRsvpDialogOpen] = useState(false);
    const [isCancelOccurrenceOpen, setCancelOccurrenceOpen] = useState(false);
    const [isCancelEventOpen, setCancelEventOpen] = useState(false);
    const [isDeleteEventOpen, setDeleteEventOpen] = useState(false);
    const compact = !!isPreview;
    const attendeeCount = (event.attendees ?? 0) + guestAttendeeNames.length;
    const [hideUpdating, setHideUpdating] = useState(false);
    const eventId = ((event as any)._id?.toString?.() || (event as any)._id || "") as string;
    const hiddenCancelledIds = user?.hiddenCancelledEventIds || [];
    const isEventHidden = eventId ? hiddenCancelledIds.includes(eventId) : false;
    const canManageJoinLink = Boolean(canEdit || canModerate || isAuthor || user?.did === event.createdBy);
    const canInvite = Boolean(canReview || canModerate || isAuthor || user?.did === event.createdBy);
    const canDeleteEvent = Boolean(canEdit && (event.stage === "draft" || event.stage === "open"));

    const start = event.startAt ? new Date(event.startAt as any) : null;
    const end = event.endAt ? new Date(event.endAt as any) : null;
    const endsAt = eventEndDate(event);
    const isSeriesCancelled = event.stage === "cancelled";
    const isOccurrenceCancelled = event.isOccurrenceCancelled === true;
    const isCancelled = isSeriesCancelled || isOccurrenceCancelled;
    const calendarEventId = event.occurrenceId ?? eventId;
    const calendarDownloadUrl =
        event.stage === "open" && !isCancelled && circleHandle && calendarEventId
            ? `/circles/${encodeURIComponent(circleHandle)}/events/${encodeURIComponent(calendarEventId)}/ics`
            : undefined;
    const showCancelOccurrence = shouldShowCancelEventOccurrence(event, Boolean(canEdit));
    const isRecurringOccurrence = Boolean(
        event.isRecurringInstance && event.seriesId && event.occurrenceKey !== undefined,
    );
    const meetingOrigin = useMeetingOrigin();
    const joinState = useEventJoin(event, {
        canManageMissingLink: canManageJoinLink,
        missingLinkLabel: compact ? "Missing link" : "Join link missing",
    });

    const locationText =
        event.isVirtual && event.virtualUrl
            ? ""
            : event.location
              ? [event.location.city, event.location.region, event.location.country].filter(Boolean).join(", ")
              : "";
    const locationLabel = event.isVirtual && !locationText ? "Virtual" : locationText;
    const hasMapLocation = Boolean(event.location?.lngLat);
    const resolvedDistance = hasMapLocation
        ? ((event as any).distance ??
          (event.location?.lngLat && user ? haversineKm(event.location.lngLat, getUserLocation(user)) : undefined))
        : undefined;

    const handleAddressClick = () => {
        if (!eventId || !hasMapLocation) return;
        const params = new URLSearchParams({
            category: "events",
            panel: "events",
            focusEvent: eventId,
        });
        router.push(`/explore?${params.toString()}`);
    };

    // Improved date formatting
    const now = new Date();
    const sameYear = start && start.getFullYear() === now.getFullYear();
    const fmt = sameYear ? "EEE, MMM d p" : "EEE, MMM d, yyyy p";
    const calendarDate = (date: Date) =>
        new Intl.DateTimeFormat("en-US", {
            weekday: "short",
            month: "short",
            day: "numeric",
            year: "numeric",
            timeZone: "UTC",
        }).format(date);
    const [zone, setZone] = useState("");
    // Render a stable UTC time until the viewer's time zone is available.
    const utcDateTime = (date: Date) => calendarDate(date) + " " + date.toISOString().slice(11, 16);
    const startFmt = !start ? "" : event.allDay ? calendarDate(start) : zone ? format(start, fmt) : utcDateTime(start);
    const endFmt = !end
        ? ""
        : event.allDay
          ? start && +end === +start
              ? ""
              : calendarDate(end)
          : zone
            ? format(end, start && start.toDateString() === end.toDateString() ? "p" : fmt)
            : utcDateTime(end);
    React.useEffect(() => {
        if (event.startAt && !event.allDay)
            setZone(
                new Intl.DateTimeFormat("en", { timeZoneName: "short" })
                    .formatToParts(new Date(event.startAt))
                    .find((part) => part.type === "timeZoneName")?.value ?? "Local time",
            );
    }, [event.startAt, event.allDay]);
    const occurrenceDateLabel = start
        ? event.allDay || !zone
            ? calendarDate(start)
            : format(start, "PPP")
        : "this date";

    const images: Media[] =
        event.images && event.images.length > 0
            ? event.images
            : [
                  {
                      name: "Default Cover",
                      type: "image/png",
                      fileInfo: { url: "/images/default-cover.png" },
                  } as Media,
              ];

    const onRsvp = (status: "going" | "interested" | "waitlist") => {
        startTransition(async () => {
            const res = isRecurringOccurrence
                ? await rsvpEventOccurrenceAction(
                      circleHandle,
                      event.seriesId!,
                      event.occurrenceKey!,
                      status === "going" ? "going" : "interested",
                  )
                : await rsvpEventAction(circleHandle, (event as any)._id?.toString?.() || "", status);
            if (res.success) {
                toast({ title: "RSVP updated" });
                dispatchNotificationRefresh({ reason: "event-rsvp-updated" });
                router.refresh();
            } else {
                toast({ title: "Error", description: res.message || "Failed to RSVP", variant: "destructive" });
            }
        });
    };

    const hasInvitation = event.stage === "open" && !!event.userInvitationStatus;

    const onCancelRsvp = () => {
        startTransition(async () => {
            const res = isRecurringOccurrence
                ? await cancelEventOccurrenceRsvpAction(circleHandle, event.seriesId!, event.occurrenceKey!)
                : await cancelRsvpAction(circleHandle, (event as any)._id?.toString?.() || "");
            if (res.success) {
                toast({ title: hasInvitation ? "Invitation declined" : "RSVP cancelled" });
                dispatchNotificationRefresh({ reason: "event-rsvp-updated" });
                router.refresh();
            } else {
                toast({ title: "Error", description: res.message || "Failed to cancel RSVP", variant: "destructive" });
            }
        });
    };

    const onGoing = () => {
        if (isRecurringOccurrence) {
            onRsvp("going");
        } else {
            setRsvpDialogOpen(true);
        }
    };

    const attending = event.userRsvpStatus === "going";
    const [copied, setCopied] = useState("");
    const heading = React.useRef<HTMLDivElement>(null);
    React.useEffect(() => {
        if (compact || (location.hash && location.hash !== "#event-rsvp")) return;
        // A shared event should open on the invitation, below the host profile banner.
        const frame = requestAnimationFrame(() =>
            heading.current?.scrollIntoView({ block: "start", behavior: "instant" }),
        );
        return () => cancelAnimationFrame(frame);
    }, [compact, calendarEventId]);
    const invitePath = `/circles/${encodeURIComponent(circleHandle)}/events/${getMeetingEventId(event)}?respond=1#event-rsvp`;
    const videoHref = joinState?.internal ? joinState.href : externalMeetingUrl(joinState?.href, false);
    const open = event.stage === "open" && !isCancelled;
    const copyLink = async (path: string, type: string) => {
        const url = new URL(path, window.location.origin).href;
        try {
            await navigator.clipboard.writeText(url);
            setCopied(type);
            setTimeout(() => setCopied(""), 2000);
        } catch {
            window.prompt("Copy this link", url);
        }
    };
    const renderRsvpControls = () => {
        if (!open) return null;
        if (!(signedIn ?? Boolean(user?.did)))
            return (
                <Button asChild>
                    <Link href={"/login?redirectTo=" + encodeURIComponent(invitePath)}>Sign in to RSVP</Link>
                </Button>
            );
        const interested = event.userRsvpStatus === "interested";
        const declined =
            event.userRsvpStatus === "cancelled" ||
            (!attending &&
                !interested &&
                event.userRsvpStatus !== "waitlist" &&
                event.userInvitationStatus === "declined");
        return (
            <>
                <Button
                    aria-pressed={attending}
                    disabled={isPending || attending}
                    onClick={onGoing}
                    className={attending ? "bg-emerald-100 text-emerald-900 disabled:opacity-100" : ""}
                >
                    {attending ? (
                        <>
                            <Check className="mr-1 h-4 w-4" />
                            Attending
                        </>
                    ) : (
                        "I’ll attend"
                    )}
                </Button>
                <Button
                    variant={interested ? "default" : "outline"}
                    aria-pressed={interested}
                    disabled={isPending}
                    onClick={() => onRsvp("interested")}
                >
                    Interested
                </Button>
                {(hasInvitation || attending || interested || declined || event.userRsvpStatus === "waitlist") && (
                    <Button
                        variant={declined ? "secondary" : "ghost"}
                        aria-pressed={declined}
                        disabled={isPending || declined}
                        onClick={onCancelRsvp}
                    >
                        Not attending
                    </Button>
                )}
            </>
        );
    };
    const roomOpen = Boolean(joinState?.isEnabled && videoHref);
    const inviteLinkButton = (
        <Button
            type="button"
            variant={canInvite && !roomOpen && event.visibility !== "private" ? "default" : "outline"}
            onClick={() => copyLink(invitePath, "invite")}
        >
            {copied === "invite" ? <Check className="mr-2 h-4 w-4" /> : <Copy className="mr-2 h-4 w-4" />}
            {copied === "invite" ? "Invite link copied" : "Copy invite link"}
        </Button>
    );
    const videoEntry = open && videoHref && joinState && (
        <div className="flex min-w-0 flex-wrap items-center gap-2">
            <Button
                asChild
                variant={roomOpen ? "default" : "outline"}
                className={
                    roomOpen ? "grow bg-emerald-800 text-white hover:bg-emerald-900 sm:grow-0" : "grow sm:grow-0"
                }
            >
                {joinState.internal ? (
                    <Link href={videoHref} prefetch={false}>
                        <Video className="mr-2 h-4 w-4" />
                        {joinState.isEnabled ? "Join video meeting" : "Open video lobby"}
                    </Link>
                ) : (
                    <a href={videoHref} target="_blank" rel="noopener noreferrer">
                        <Video className="mr-2 h-4 w-4" />
                        Open meeting link
                    </a>
                )}
            </Button>
            <Button
                variant="outline"
                aria-label="Copy video link"
                title="Copy video link"
                onClick={() => copyLink(videoHref, "video")}
            >
                {copied === "video" ? <Check size={16} /> : <Copy size={16} />}
                <span className="ml-2 hidden sm:inline">{copied === "video" ? "Copied" : "Copy video link"}</span>
            </Button>
            {joinState.internal && !joinState.isEnabled && (
                <span className="text-xs text-slate-600">{joinState.title}</span>
            )}
        </div>
    );

    // Stage control handlers
    const onSubmitForReview = () => {
        startTransition(async () => {
            const res = await changeEventStageAction(circleHandle, (event as any)._id?.toString?.() || "", "review");
            if (res.success) {
                toast({ title: "Event submitted for review" });
                router.refresh();
            } else {
                toast({ title: "Error", description: res.message || "Failed to submit", variant: "destructive" });
            }
        });
    };

    const onOpenNow = () => {
        startTransition(async () => {
            const res = await changeEventStageAction(circleHandle, (event as any)._id?.toString?.() || "", "open");
            if (res.success) {
                toast({ title: res.message || "Event published" });
                router.refresh();
            } else {
                toast({ title: "Error", description: res.message || "Failed to open", variant: "destructive" });
            }
        });
    };

    const onRevertToDraft = () => {
        startTransition(async () => {
            const res = await changeEventStageAction(circleHandle, (event as any)._id?.toString?.() || "", "draft");
            if (res.success) {
                toast({ title: res.message || "Event reverted to draft" });
                router.refresh();
            } else {
                toast({
                    title: "Error",
                    description: res.message || "Failed to revert event",
                    variant: "destructive",
                });
            }
        });
    };

    const onCancelEvent = () => {
        startTransition(async () => {
            const res = await changeEventStageAction(circleHandle, (event as any)._id?.toString?.() || "", "cancelled");
            if (res.success) {
                setCancelEventOpen(false);
                toast({ title: res.message || "Event cancelled" });
                router.refresh();
            } else {
                toast({ title: "Error", description: res.message || "Failed to cancel", variant: "destructive" });
            }
        });
    };

    const onDeleteEvent = () => {
        if (!eventId) return;
        startTransition(async () => {
            const res = await deleteEventAction(circleHandle, eventId);
            if (res.success) {
                setDeleteEventOpen(false);
                toast({
                    title: res.cleanupComplete === false ? "Event deleted with cleanup warning" : "Event deleted",
                    description: res.cleanupComplete === false ? res.message : undefined,
                    variant: res.cleanupComplete === false ? "destructive" : undefined,
                });
                router.push(`/circles/${circleHandle}/events`);
                router.refresh();
            } else {
                toast({
                    title: "Unable to delete event",
                    description: res.message || "Please try again.",
                    variant: "destructive",
                });
            }
        });
    };

    const onCancelOccurrence = () => {
        if (!event.seriesId || event.occurrenceKey === undefined) return;
        startTransition(async () => {
            const res = await cancelEventOccurrenceAction(circleHandle, event.seriesId!, event.occurrenceKey!);
            if (res.success) {
                setCancelOccurrenceOpen(false);
                toast({ title: res.message || "Occurrence cancelled" });
                router.refresh();
            } else {
                toast({
                    title: "Unable to cancel occurrence",
                    description: res.message || "Please try again.",
                    variant: "destructive",
                });
            }
        });
    };

    const onToggleHidden = () => {
        if (!eventId) return;
        const currentlyHidden = isEventHidden;
        const action = currentlyHidden ? unhideCancelledEventAction : hideCancelledEventAction;
        setHideUpdating(true);
        action(circleHandle, eventId)
            .then((res) => {
                if (res.success) {
                    setUser((prev) => {
                        if (!prev) return prev;
                        const nextHidden = new Set(prev.hiddenCancelledEventIds || []);
                        if (currentlyHidden) {
                            nextHidden.delete(eventId);
                        } else {
                            nextHidden.add(eventId);
                        }
                        return { ...prev, hiddenCancelledEventIds: Array.from(nextHidden) };
                    });
                    toast({
                        title: currentlyHidden ? "Cancelled event restored" : "Cancelled event hidden",
                        description: currentlyHidden
                            ? "The event will appear again in your calendars."
                            : "This event will no longer appear in your calendars.",
                    });
                    router.refresh();
                } else {
                    toast({
                        title: "Unable to update event",
                        description: res.message || "Please try again.",
                        variant: "destructive",
                    });
                }
            })
            .catch((error) => {
                console.error("toggle hidden cancelled event failed:", error);
                toast({
                    title: "Unable to update event",
                    description: "Something went wrong. Please try again.",
                    variant: "destructive",
                });
            })
            .finally(() => setHideUpdating(false));
    };

    if (compact) {
        // Compact preview layout specialized for events
        return (
            <div className="space-y-3">
                <div className="relative h-[270px] w-full">
                    <ImageCarousel
                        images={images}
                        options={{ loop: images.length > 1 }}
                        containerClassName="h-full"
                        imageClassName="object-cover"
                        showArrows={false}
                        showDots={images.length > 1}
                        dotsPosition="bottom-right"
                    />
                    {onClose && (
                        <Button
                            size="icon"
                            variant="ghost"
                            className="absolute right-2 top-2 z-20 h-8 w-8 rounded-full bg-black/30 text-white hover:bg-black/50"
                            onClick={(e) => {
                                e.stopPropagation();
                                onClose();
                            }}
                        >
                            <X className="h-4 w-4" />
                        </Button>
                    )}
                    {start && (
                        <div className="absolute left-2 top-2 z-10 rounded-md bg-black/45 px-2 py-1 text-xs text-white md:text-sm">
                            {format(start, "MMM d")}
                        </div>
                    )}
                    {start && (
                        <div className="absolute bottom-2 left-2 z-10 rounded-md bg-black/45 px-2 py-1 text-xs text-white md:text-sm">
                            {event.allDay ? (
                                "All Day"
                            ) : (
                                <>
                                    {format(start, "p")}
                                    {end ? ` - ${format(end, "p")}` : ""}
                                </>
                            )}
                        </div>
                    )}

                    <div className="absolute bottom-2 right-2 z-10 flex gap-2">
                        <Button
                            asChild
                            size="icon"
                            variant="ghost"
                            className="rounded-full bg-black/30 text-white hover:bg-black/50"
                        >
                            <a
                                href={googleCalendarUrl(event, meetingOrigin)}
                                target="_blank"
                                rel="noreferrer"
                                aria-label="Add to Google Calendar"
                                title="Add to Google Calendar"
                            >
                                <Calendar className="h-4 w-4" />
                            </a>
                        </Button>
                        {calendarDownloadUrl && (
                            <Button
                                asChild
                                size="icon"
                                variant="ghost"
                                className="rounded-full bg-black/30 text-white hover:bg-black/50"
                            >
                                <a
                                    href={calendarDownloadUrl}
                                    download
                                    aria-label="Download calendar file (.ics)"
                                    title="Download calendar file (.ics)"
                                >
                                    <Download className="h-4 w-4" />
                                </a>
                            </Button>
                        )}
                    </div>
                </div>

                <div className="px-4">
                    <h1 className="text-xl font-semibold">{event.title}</h1>
                    <div className="mt-1 flex flex-wrap items-center gap-3 text-sm text-muted-foreground">
                        {/* {shortDateTimeRange && (
                            <span className="inline-flex items-center gap-1">
                                <Clock className="h-4 w-4" />
                                {shortDateTimeRange}
                            </span>
                        )} */}
                        {(locationText || event.isVirtual || event.isHybrid) && (
                            <div className="inline-flex items-center gap-1">
                                {event.location && event.location.lngLat ? (
                                    <HoverCard openDelay={0} closeDelay={0}>
                                        <HoverCardTrigger asChild>
                                            <button
                                                className="inline-flex items-center rounded-full border border-transparent bg-gray-100 px-2 py-0.5 transition-colors hover:border-gray-300 hover:bg-gray-200"
                                                onClick={(e) => {
                                                    e.stopPropagation();
                                                    setZoomContent(event);
                                                    setTriggerOpen(true);
                                                }}
                                                title="Zoom to location"
                                            >
                                                <MapPin className="mr-1 h-3 w-3 text-primary" />
                                                <span className="max-w-[200px] truncate">
                                                    {event.isVirtual && !locationText ? "Virtual" : locationText}
                                                    {event.isHybrid ? " · Hybrid" : ""}
                                                </span>
                                            </button>
                                        </HoverCardTrigger>
                                        {resolvedDistance !== undefined &&
                                            resolvedDistance !== Number.POSITIVE_INFINITY && (
                                                <HoverCardContent className="w-auto p-2" side="top" align="center">
                                                    <div className="text-xs font-medium">
                                                        {getDistanceString(resolvedDistance)} from your location
                                                    </div>
                                                </HoverCardContent>
                                            )}
                                    </HoverCard>
                                ) : (
                                    <span>
                                        {event.isVirtual && !locationText ? "Virtual" : locationText}
                                        {event.isHybrid ? " · Hybrid" : ""}
                                    </span>
                                )}
                            </div>
                        )}
                    </div>
                </div>

                <div className="px-4">
                    <div className="rounded-md border bg-white/60 p-3">
                        {videoEntry}
                        <div className="my-2 text-sm font-medium">Will you attend?</div>
                        {isRecurringOccurrence && !isOccurrenceCancelled && (
                            <Badge variant="outline" className="mb-2 border-sky-300 bg-sky-50 text-sky-800">
                                For this meeting only
                            </Badge>
                        )}
                        {isOccurrenceCancelled ? (
                            <div className="text-sm font-medium text-red-700">This occurrence is cancelled.</div>
                        ) : (
                            <div className="flex flex-wrap items-center gap-2">{renderRsvpControls()}</div>
                        )}
                        <div className="mt-2 text-xs text-muted-foreground">Attendees (going): {attendeeCount}</div>
                    </div>
                </div>

                {event.description && (
                    <div className="px-4">
                        <div className="rounded-lg border bg-white/70 p-5 shadow-sm">
                            <div className="prose prose-sm max-w-none">
                                <RichText content={event.description} />
                            </div>
                        </div>
                    </div>
                )}

                <div className="px-4">
                    <Button
                        className="w-full hover:bg-gray-300"
                        variant="secondary"
                        onClick={() => {
                            if (onOpen) onOpen();
                            router.push(
                                `/circles/${circleHandle}/events/${(event as any)._id?.toString?.() || ""}#circle-tabs`,
                            );
                        }}
                    >
                        Open Event
                    </Button>
                </div>

                <InviteModal
                    circleHandle={circleHandle}
                    eventId={event._id!.toString()}
                    open={isInviteModalOpen}
                    onOpenChange={setInviteModalOpen}
                    event={event}
                />
                <RsvpDialog
                    circleHandle={circleHandle}
                    eventId={event._id!.toString()}
                    open={isRsvpDialogOpen}
                    onOpenChange={setRsvpDialogOpen}
                />
            </div>
        );
    }

    return (
        <div
            ref={heading}
            id="event-rsvp"
            tabIndex={-1}
            className="scroll-mt-24 space-y-4 focus:outline-none md:scroll-mt-28"
        >
            {/* Cover image */}
            {event.images && event.images.length > 0 && (
                <div className="relative h-32 w-full md:h-56">
                    <ImageCarousel
                        images={images}
                        options={{ loop: images.length > 1 }}
                        containerClassName="h-full"
                        imageClassName="object-cover rounded-md"
                        showArrows={images.length > 1}
                        showDots={images.length > 1}
                        dotsPosition="bottom-right"
                    />
                </div>
            )}

            {/* Header */}
            <div className="flex min-w-0 flex-col gap-4">
                <div>
                    {/* Happening now / upcoming label */}
                    {!isCancelled && start && endsAt && now >= start && now <= endsAt && (
                        <div className="mb-1 text-sm font-medium text-green-600">Happening now</div>
                    )}
                    {!isCancelled && start && now < start && (
                        <div className="mb-1 text-sm font-medium text-blue-600">Upcoming</div>
                    )}
                    {isCancelled && <div className="mb-1 text-sm font-semibold text-red-700">Cancelled</div>}
                    <h1 className="!my-1 break-words text-2xl font-bold tracking-tight md:text-3xl">{event.title}</h1>
                    <div className="mt-1 flex flex-wrap items-center gap-3 text-sm text-muted-foreground">
                        {startFmt && (
                            <span className="inline-flex items-center gap-1">
                                <Clock className="h-4 w-4" />
                                {endFmt ? `${startFmt} — ${endFmt}` : startFmt}
                                {event.allDay ? " · All day" : " " + (zone || "UTC")}
                            </span>
                        )}
                        {(locationText || event.isVirtual || event.isHybrid) &&
                            (hasMapLocation ? (
                                <HoverCard openDelay={0} closeDelay={0}>
                                    <HoverCardTrigger asChild>
                                        <button
                                            type="button"
                                            className="inline-flex items-center gap-1 rounded-full border border-transparent bg-gray-100 px-3 py-1 text-sm transition-colors hover:border-gray-300 hover:bg-gray-200"
                                            onClick={handleAddressClick}
                                        >
                                            <MapPin className="h-4 w-4 text-primary" />
                                            <span className="max-w-[220px] truncate text-left">
                                                {locationLabel}
                                                {event.isHybrid ? " · Hybrid" : ""}
                                            </span>
                                        </button>
                                    </HoverCardTrigger>
                                    {resolvedDistance !== undefined &&
                                        resolvedDistance !== Number.POSITIVE_INFINITY && (
                                            <HoverCardContent className="w-auto p-2" side="top" align="center">
                                                <div className="text-xs font-medium">
                                                    {getDistanceString(resolvedDistance)} from your location
                                                </div>
                                            </HoverCardContent>
                                        )}
                                </HoverCard>
                            ) : (
                                <span className="inline-flex items-center gap-1">
                                    <MapPin className="h-4 w-4" />
                                    {locationLabel}
                                    {event.isHybrid ? " · Hybrid" : ""}
                                </span>
                            ))}
                    </div>
                </div>
                {open && (
                    <section className="space-y-3 rounded-2xl border border-emerald-100 bg-emerald-50/50 p-4">
                        {roomOpen && videoEntry}
                        {canInvite && (
                            <div className="space-y-2">
                                <div className="flex flex-wrap gap-2">
                                    {inviteLinkButton}
                                    {isRecurringOccurrence ? (
                                        <Button variant="outline" onClick={() => setOccurrenceInviteModalOpen(true)}>
                                            Invite to this meeting
                                        </Button>
                                    ) : (
                                        <Button variant="outline" onClick={() => setInviteModalOpen(true)}>
                                            Invite
                                        </Button>
                                    )}
                                </div>
                                <p className="text-xs text-slate-600">
                                    {event.visibility === "private"
                                        ? "Invite people first. A link alone doesn’t grant access."
                                        : event.allowMeetingGuests && joinState?.internal
                                          ? "Share the invite link for RSVPs. Guests can use the video link without an account if the circle is public."
                                          : "Share the invite link so people can sign in and RSVP."}
                                </p>
                            </div>
                        )}
                        <div>
                            {attending || isAuthor ? (
                                <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
                                    <strong className="inline-flex items-center gap-1.5 text-emerald-900">
                                        <Check size={17} />
                                        {attending ? "You’re on the list" : "You’re organizing this event"}
                                    </strong>
                                    <details className="open:w-full">
                                        <summary className="cursor-pointer text-sm font-medium text-emerald-900 underline underline-offset-2">
                                            {attending ? "Change response" : "Your RSVP"}
                                        </summary>
                                        <div className="mt-2 flex flex-wrap items-center gap-2">
                                            {renderRsvpControls()}
                                        </div>
                                    </details>
                                </div>
                            ) : (
                                <>
                                    <h2 className="!mb-2 !mt-0 !text-lg font-semibold">
                                        {event.userRsvpStatus === "waitlist"
                                            ? "You’re on the waitlist"
                                            : isRecurringOccurrence
                                              ? "Will you attend this meeting?"
                                              : event.recurrence
                                                ? "Will you attend this series?"
                                                : "Will you attend?"}
                                    </h2>
                                    <div className="flex flex-wrap items-center gap-2">{renderRsvpControls()}</div>
                                </>
                            )}
                            <p className="!mb-0 !mt-2 text-sm text-slate-600">
                                {attendeeCount} attending{isRecurringOccurrence ? " · This date only" : ""}
                                {!event.allDay && start && start > now && (event.isVirtual || event.isHybrid) && (
                                    <>
                                        {" · "}
                                        {attending ||
                                        (isAuthor &&
                                            event.userRsvpStatus === "none" &&
                                            event.userInvitationStatus !== "declined")
                                            ? "We’ll send a reminder to your verified email 10 minutes before the meeting."
                                            : "Choose “I’ll attend” for a 10-minute reminder by email."}
                                    </>
                                )}
                            </p>
                        </div>
                        {!roomOpen && videoEntry}
                        <div className="flex flex-wrap items-center gap-x-4 gap-y-2 border-t border-emerald-100 pt-3 text-sm font-medium text-emerald-900">
                            <a
                                className="inline-flex items-center gap-1.5 hover:underline"
                                href={googleCalendarUrl(event, meetingOrigin)}
                                target="_blank"
                                rel="noreferrer"
                            >
                                <Calendar size={16} /> Add to Google Calendar
                            </a>
                            {calendarDownloadUrl && (
                                <a
                                    className="inline-flex items-center gap-1.5 hover:underline"
                                    href={calendarDownloadUrl}
                                    download
                                >
                                    <Download size={16} /> Download calendar file (.ics)
                                </a>
                            )}
                            {!canInvite && event.visibility !== "private" && (
                                <button
                                    type="button"
                                    className="inline-flex items-center gap-1.5 hover:underline"
                                    onClick={() => copyLink(invitePath, "invite")}
                                >
                                    {copied === "invite" ? <Check size={16} /> : <Copy size={16} />}
                                    {copied === "invite" ? "Invite link copied" : "Copy invite link"}
                                </button>
                            )}
                        </div>
                    </section>
                )}
                <div className="flex flex-wrap gap-2">
                    {canEdit && (event.stage === "draft" || event.stage === "open") && (
                        <Button
                            variant="outline"
                            onClick={() =>
                                router.push(
                                    `/circles/${circleHandle}/events/${(event as any)._id?.toString?.() || ""}/edit`,
                                )
                            }
                        >
                            {event.recurrence ? "Edit series" : "Edit"}
                        </Button>
                    )}
                    {showCancelOccurrence && (
                        <Button
                            variant="destructive"
                            disabled={isPending}
                            onClick={() => setCancelOccurrenceOpen(true)}
                        >
                            Cancel this occurrence
                        </Button>
                    )}
                </div>
            </div>

            {(canEdit || canReview || canModerate || isAuthor || isCancelled || isEventHidden) && (
                <div className="flex flex-wrap items-center justify-between gap-3 rounded-lg border bg-white/70 p-4 shadow-sm">
                    <div className="text-sm text-muted-foreground">
                        {event.recurrence ? "Series status" : "Status"}{" "}
                        <span className="font-medium capitalize">{event.stage}</span>
                        {isOccurrenceCancelled && (
                            <span className="ml-3 font-medium text-red-700">Occurrence: Cancelled</span>
                        )}
                    </div>
                    <div className="flex flex-wrap gap-2">
                        {event.stage === "draft" && (isAuthor || canReview) && (
                            <Button disabled={isPending} variant="secondary" onClick={onSubmitForReview}>
                                Submit for review
                            </Button>
                        )}
                        {(event.stage === "draft" || event.stage === "review") && canReview && (
                            <Button disabled={isPending} onClick={onOpenNow}>
                                Publish event
                            </Button>
                        )}
                        {(event.stage === "review" || event.stage === "open" || event.stage === "cancelled") &&
                            (isAuthor || canModerate) && (
                                <Button disabled={isPending} variant="outline" onClick={onRevertToDraft}>
                                    Revert to draft
                                </Button>
                            )}
                        {event.stage === "open" && (canReview || canModerate) && (
                            <Button
                                disabled={isPending}
                                variant="outline"
                                onClick={() => setCancelEventOpen(true)}
                                className="border-amber-400 bg-amber-100 text-amber-950 hover:bg-amber-200 hover:text-amber-950 focus-visible:ring-amber-500 disabled:border-amber-300 disabled:bg-amber-50 disabled:text-amber-900"
                            >
                                {event.recurrence ? "Cancel series" : "Cancel event"}
                            </Button>
                        )}
                        {canDeleteEvent && (
                            <Button disabled={isPending} variant="destructive" onClick={() => setDeleteEventOpen(true)}>
                                {event.recurrence ? "Delete series" : "Delete event"}
                            </Button>
                        )}
                        {(isSeriesCancelled || isEventHidden) && (
                            <Button variant="outline" disabled={hideUpdating} onClick={onToggleHidden}>
                                {hideUpdating ? "Updating…" : isEventHidden ? "Show again" : "Hide"}
                            </Button>
                        )}
                    </div>
                </div>
            )}

            <div className="grid gap-6 md:grid-cols-3">
                <div className="space-y-6 md:col-span-2">
                    <div className="rounded-lg border bg-white/70 p-5 shadow-sm">
                        <div className="mb-1 text-sm font-medium text-muted-foreground">When</div>
                        <div className="text-base font-semibold">
                            {startFmt}
                            {endFmt ? ` — ${endFmt}` : ""}
                            {event.allDay ? " (All day)" : " " + (zone || "UTC")}
                        </div>
                    </div>

                    <div className="rounded-lg border bg-white/70 p-5 shadow-sm">
                        <div className="mb-1 text-sm font-medium text-muted-foreground">Where</div>
                        <div className="text-base font-semibold">
                            {event.isVirtual || joinState ? (
                                <div className="space-y-1">
                                    {event.isHybrid && locationText && <p>{locationText}</p>}
                                    {open && videoHref ? (
                                        <a
                                            className="break-all text-sm font-normal text-emerald-800 underline"
                                            href={videoHref}
                                            target={joinState?.internal ? undefined : "_blank"}
                                            rel="noreferrer"
                                        >
                                            {joinState?.internal ? meetingOrigin : ""}
                                            {videoHref}
                                        </a>
                                    ) : isCancelled ? (
                                        "Cancelled"
                                    ) : (
                                        "Join link not added yet."
                                    )}
                                </div>
                            ) : event.location ? (
                                <>
                                    {event.location.city || event.location.region || event.location.country
                                        ? [event.location.city, event.location.region, event.location.country]
                                              .filter(Boolean)
                                              .join(", ")
                                        : "Location provided"}
                                </>
                            ) : (
                                "Not specified"
                            )}
                            {event.isHybrid ? <div className="text-xs text-muted-foreground">Hybrid</div> : null}
                        </div>
                    </div>

                    {event.description && (
                        <div className="rounded-lg border bg-white/70 p-5 shadow-sm">
                            <div className="prose max-w-none">
                                <RichText content={event.description} />
                            </div>
                        </div>
                    )}
                    {isRecurringOccurrence && event.occurrenceInvitationMessage && (
                        <div className="rounded-lg border border-sky-200 bg-sky-50 p-5 text-sm text-sky-950">
                            <div className="mb-1 font-medium">Invitation message for this meeting</div>
                            <p className="whitespace-pre-wrap">{event.occurrenceInvitationMessage}</p>
                        </div>
                    )}
                </div>

                <div className="space-y-4">
                    <AttendeesList
                        circleHandle={circleHandle}
                        eventId={isRecurringOccurrence ? undefined : eventId}
                        guestNames={guestAttendeeNames}
                    />
                    {isRecurringOccurrence && canInvite ? (
                        <OccurrenceInviteeList
                            circleHandle={circleHandle}
                            seriesId={event.seriesId!}
                            occurrenceKey={event.occurrenceKey!}
                        />
                    ) : canInvite || (event.invitations && event.invitations.length > 0) ? (
                        <InvitedUserList
                            userDids={event.invitations ?? []}
                            circleHandle={circleHandle}
                            eventId={event._id!.toString()}
                            canInvite={canInvite}
                        />
                    ) : null}
                    <EventTasksPanel circleHandle={circleHandle} eventId={event._id!.toString()} />
                </div>
            </div>

            <InviteModal
                circleHandle={circleHandle}
                eventId={event._id!.toString()}
                shareAction={inviteLinkButton}
                open={isInviteModalOpen}
                onOpenChange={setInviteModalOpen}
                event={event}
            />
            {isRecurringOccurrence && event.occurrenceId && (
                <OccurrenceInviteModal
                    circleHandle={circleHandle}
                    seriesId={event.seriesId!}
                    occurrenceKey={event.occurrenceKey!}
                    occurrenceId={event.occurrenceId}
                    seriesTitle={event.title}
                    occurrenceLabel={`${startFmt}${endFmt ? ` – ${endFmt}` : ""}`}
                    event={event}
                    shareAction={inviteLinkButton}
                    open={isOccurrenceInviteModalOpen}
                    onOpenChange={setOccurrenceInviteModalOpen}
                />
            )}
            <RsvpDialog
                circleHandle={circleHandle}
                eventId={event._id!.toString()}
                open={isRsvpDialogOpen}
                onOpenChange={setRsvpDialogOpen}
            />
            <AlertDialog open={isCancelOccurrenceOpen} onOpenChange={setCancelOccurrenceOpen}>
                <AlertDialogContent>
                    <AlertDialogHeader>
                        <AlertDialogTitle>Cancel this occurrence?</AlertDialogTitle>
                        <AlertDialogDescription>
                            This will cancel only the meeting on {occurrenceDateLabel}. Other meetings in the series
                            will not be affected.
                        </AlertDialogDescription>
                    </AlertDialogHeader>
                    <AlertDialogFooter>
                        <AlertDialogCancel disabled={isPending}>Keep meeting</AlertDialogCancel>
                        <AlertDialogAction
                            disabled={isPending}
                            onClick={onCancelOccurrence}
                            className="bg-destructive text-destructive-foreground hover:bg-destructive/90"
                        >
                            {isPending ? "Cancelling…" : "Cancel occurrence"}
                        </AlertDialogAction>
                    </AlertDialogFooter>
                </AlertDialogContent>
            </AlertDialog>
            <AlertDialog open={isCancelEventOpen} onOpenChange={setCancelEventOpen}>
                <AlertDialogContent>
                    <AlertDialogHeader>
                        <AlertDialogTitle>
                            {event.recurrence ? "Cancel this event series?" : "Cancel this event?"}
                        </AlertDialogTitle>
                        <AlertDialogDescription>
                            The event will remain available as cancelled, including its RSVPs and invitations. Affected
                            participants and invitees will be notified.
                        </AlertDialogDescription>
                    </AlertDialogHeader>
                    <AlertDialogFooter>
                        <AlertDialogCancel disabled={isPending}>Keep event</AlertDialogCancel>
                        <AlertDialogAction
                            disabled={isPending}
                            onClick={onCancelEvent}
                            className="bg-destructive text-destructive-foreground hover:bg-destructive/90"
                        >
                            {isPending ? "Cancelling…" : event.recurrence ? "Cancel series" : "Cancel event"}
                        </AlertDialogAction>
                    </AlertDialogFooter>
                </AlertDialogContent>
            </AlertDialog>
            <AlertDialog open={isDeleteEventOpen} onOpenChange={setDeleteEventOpen}>
                <AlertDialogContent>
                    <AlertDialogHeader>
                        <AlertDialogTitle>
                            {event.recurrence ? "Delete this event series?" : "Delete this event?"}
                        </AlertDialogTitle>
                        <AlertDialogDescription>
                            This permanently deletes the event
                            {event.recurrence ? " series and all of its occurrences" : ""}, including linked discussions
                            and noticeboard posts. Images are retained for separate cleanup. Events with RSVPs,
                            invitations, or occurrence participation cannot be deleted; cancel them instead.
                        </AlertDialogDescription>
                    </AlertDialogHeader>
                    <AlertDialogFooter>
                        <AlertDialogCancel disabled={isPending}>Keep event</AlertDialogCancel>
                        <AlertDialogAction
                            disabled={isPending}
                            onClick={onDeleteEvent}
                            className="bg-destructive text-destructive-foreground hover:bg-destructive/90"
                        >
                            {isPending ? "Deleting…" : event.recurrence ? "Delete series" : "Delete event"}
                        </AlertDialogAction>
                    </AlertDialogFooter>
                </AlertDialogContent>
            </AlertDialog>

            {event.commentPostId ? (
                <CommentSection postId={event.commentPostId} circle={circle!} user={user ?? null} />
            ) : (
                <div className="text-sm text-gray-500">Comments are not available for this event.</div>
            )}
        </div>
    );
}
