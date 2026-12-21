"use client";

import React, { useCallback, useEffect, useRef, useState, useTransition } from "react";
import { useLocalMeetings } from "./use-event-join";
import EventAttendanceOptions from "./event-attendance-options";
import { initialAttendance, eventStart } from "./event-attendance";
import { useRouter } from "next/navigation";
import { createEventAction, getEventHostCirclesAction, updateEventAction } from "@/app/circles/[handle]/events/actions";
import { Circle, EventDisplay, Location, Media } from "@/models/models";
import { MultiImageUploader, ImageItem } from "@/components/forms/controls/multi-image-uploader";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import { Checkbox } from "@/components/ui/checkbox";
import { Label } from "@/components/ui/label";
import { Switch } from "@/components/ui/switch";
import { useToast } from "@/components/ui/use-toast";
import LocationPicker from "@/components/forms/location-picker";
import TimePicker from "@/components/forms/time-picker";
import { format, addHours, setHours, setMinutes } from "date-fns";
import { Bold, Italic, List, Link as LinkIcon, Heading1, Heading2 } from "lucide-react";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { resolveEventCreationCapability, type EventHostCircleOption } from "@/lib/event-publish-capability";

type Props = {
    localMeetings?: boolean;
    circleHandle?: string; // optional, can come from context or picker
    event?: EventDisplay | null;
    showCirclePicker?: boolean;
    initialSelectedCircleId?: string;
    canPublish?: boolean;
    initialNoticeboardShared?: boolean;
};

function toISOStringLocal(date: Date) {
    // Convert to yyyy-MM-ddTHH:mm for input[type=datetime-local]
    const pad = (n: number) => `${n}`.padStart(2, "0");
    const y = date.getFullYear();
    const m = pad(date.getMonth() + 1);
    const d = pad(date.getDate());
    const h = pad(date.getHours());
    const min = pad(date.getMinutes());
    return `${y}-${m}-${d}T${h}:${min}`;
}

function formatDate(date: Date) {
    return format(date, "yyyy-MM-dd");
}

function formatTime(date: Date) {
    return format(date, "HH:mm");
}

function toUtcEndOfDayIso(dateOnly: string) {
    return `${dateOnly}T23:59:59.999Z`;
}

import CircleSelector from "@/components/global-create/circle-selector";
import { CreatableItemDetail, creatableItemsList } from "@/components/global-create/global-create-dialog-content";
import { CirclePicture } from "@/components/modules/circles/circle-picture";

export default function EventForm({
    localMeetings,
    circleHandle,
    event,
    showCirclePicker,
    initialSelectedCircleId,
    canPublish,
    initialNoticeboardShared,
}: Props) {
    const [selectedCircle, setSelectedCircle] = useState<string | undefined>(circleHandle);
    const [selectedCircleId, setSelectedCircleId] = useState<string | undefined>(
        initialSelectedCircleId || event?.circleId,
    );
    const router = useRouter();
    const { toast } = useToast();
    const [isPending, startTransition] = useTransition();
    const itemDetail = creatableItemsList.find((item: CreatableItemDetail) => item.key === "event");

    const [title, setTitle] = useState(event?.title || "");
    const [description, setDescription] = useState(event?.description || "");
    // Full pages use the same server snapshot as their heading. The global dialog opens in the active layout.
    const layoutMeetings = useLocalMeetings();
    const localSite = localMeetings ?? layoutMeetings;
    const text = (sv: string, en: string) => (localSite ? sv : en);
    const [attendance, setAttendance] = useState(() => initialAttendance(event));
    const [allowGuests, setAllowGuests] = useState(event?.allowMeetingGuests === true);
    const [virtual, setIsVirtual] = useState(!!event?.isVirtual);
    const [hybrid, setIsHybrid] = useState(!!event?.isHybrid);
    const isVirtual = localSite ? attendance.mode === "video" : virtual;
    const isHybrid = localSite ? attendance.mode === "hybrid" : hybrid;
    const localVideo = localSite && (isVirtual || isHybrid) && attendance.provider === "kamooni";
    const [virtualUrl, setVirtualUrl] = useState<string>(event?.virtualUrl || "");
    const [allDay, setAllDay] = useState<boolean>(!!event?.allDay);
    const [capacity, setCapacity] = useState<string>(event?.capacity ? String(event.capacity) : "");
    const [isPrivate, setIsPrivate] = useState<boolean>(event?.visibility === "private");
    const [location, setLocation] = useState<Location | undefined>(event?.location);
    const [images, setImages] = useState<ImageItem[]>([]);
    const [publishToNoticeboard, setPublishToNoticeboard] = useState<boolean>(
        Boolean(
            initialNoticeboardShared ||
                event?.noticeboardPostId ||
                Object.keys(event?.noticeboardPostIdsByCircleId || {}).length > 0,
        ),
    );
    const [eligibleHostCircles, setEligibleHostCircles] = useState<EventHostCircleOption[]>([]);
    const [hostCircleIds, setHostCircleIds] = useState<string[]>(() =>
        Array.from(
            new Set(
                [event?.circleId, ...(event?.hostCircleIds || []), initialSelectedCircleId].filter(Boolean) as string[],
            ),
        ),
    );
    const selectedHostCircleIds = Array.from(
        new Set([selectedCircleId, ...hostCircleIds].filter((circleId): circleId is string => Boolean(circleId))),
    );
    const creationCapability = event
        ? null
        : resolveEventCreationCapability(selectedHostCircleIds, eligibleHostCircles);
    const canDirectPublish = event ? Boolean(canPublish) : creationCapability === "draft-or-publish";
    const canSubmitForReview = !event && creationCapability === "draft-or-review";
    const canSubmitCreation = !event && creationCapability !== "unavailable";
    const [showAdditionalHosts, setShowAdditionalHosts] = useState<boolean>(() => {
        const primaryCircleId = initialSelectedCircleId || event?.circleId;
        const initialHostCircleIds = [event?.circleId, ...(event?.hostCircleIds || [])].filter(Boolean) as string[];
        return Boolean(primaryCircleId && initialHostCircleIds.some((circleId) => circleId !== primaryCircleId));
    });

    // Recurrence State
    const [isRecurring, setIsRecurring] = useState<boolean>(!!event?.recurrence);
    const [recurrenceFreq, setRecurrenceFreq] = useState<"daily" | "weekly" | "monthly" | "yearly">(
        event?.recurrence?.frequency || "daily",
    );
    const [recurrenceInterval, setRecurrenceInterval] = useState<string>(
        event?.recurrence?.interval ? String(event?.recurrence.interval) : "1",
    );
    const [recurrenceEndMode, setRecurrenceEndMode] = useState<"date" | "count">(
        event?.recurrence?.count ? "count" : "date",
    );
    const [recurrenceEndDate, setRecurrenceEndDate] = useState<string>(
        event?.recurrence?.endDate
            ? formatDate(new Date(event.recurrence.endDate))
            : formatDate(addHours(new Date(), 24 * 7)), // Default to one week later
    );
    const [recurrenceCount, setRecurrenceCount] = useState<string>(
        event?.recurrence?.count ? String(event.recurrence.count) : "7",
    );

    const [startDate, setStartDate] = useState(() =>
        event?.startAt ? formatDate(new Date(event.startAt)) : format(new Date(), "yyyy-MM-dd"),
    );
    const [endDate, setEndDate] = useState(() =>
        event?.endAt ? formatDate(new Date(event.endAt)) : formatDate(new Date()),
    );
    const [startTime, setStartTime] = useState(() => (event?.startAt ? formatTime(new Date(event.startAt)) : "12:00"));
    const [endTime, setEndTime] = useState(() => (event?.endAt ? formatTime(new Date(event.endAt)) : "13:00"));
    const [endDirty, setEndDirty] = useState(false);
    const [startDirty, setStartDirty] = useState(false);
    const seededRef = useRef(false);
    const textareaRef = useRef<HTMLTextAreaElement>(null);

    const insertMarkdown = (prefix: string, suffix: string = "") => {
        const textarea = textareaRef.current;
        if (!textarea) return;

        const start = textarea.selectionStart;
        const end = textarea.selectionEnd;
        const text = description;
        const before = text.substring(0, start);
        const selection = text.substring(start, end);
        const after = text.substring(end);

        const newText = before + prefix + selection + suffix + after;
        setDescription(newText);

        // Restore focus and selection
        setTimeout(() => {
            textarea.focus();
            const newCursorPos = start + prefix.length + selection.length + suffix.length;
            textarea.setSelectionRange(
                start + prefix.length,
                selection.length ? start + prefix.length + selection.length : start + prefix.length,
            );
        }, 0);
    };

    useEffect(() => {
        if (allDay || !startDate || !startTime) return;

        // Only auto-sync when user changed start fields and end hasn't been manually edited
        if (!startDirty || endDirty) return;

        const [h, m] = startTime.split(":").map(Number);
        const newStart = setMinutes(setHours(new Date(startDate + "T00:00"), h), m);
        const newEnd = addHours(newStart, 1);

        setEndDate(formatDate(newEnd));
        setEndTime(formatTime(newEnd));
    }, [startTime, startDate, allDay, startDirty, endDirty]);

    // Seed date/time from event once when it becomes available
    useEffect(() => {
        if (!event || seededRef.current) return;
        if (event.startAt) {
            const sd = new Date(event.startAt as any);
            setStartDate(formatDate(sd));
            setStartTime(formatTime(sd));
        }
        if (event.endAt) {
            const ed = new Date(event.endAt as any);
            setEndDate(formatDate(ed));
            setEndTime(formatTime(ed));
        }
        seededRef.current = true;
    }, [event]);

    // Seed images for edit
    useEffect(() => {
        if (event?.images?.length) {
            const initial = event.images.map((media) => ({
                id: media.fileInfo.url,
                preview: media.fileInfo.url,
                existingMediaUrl: media.fileInfo.url,
            }));
            setImages(initial);
        }
    }, [event?.images]);

    useEffect(() => {
        setPublishToNoticeboard(
            Boolean(
                initialNoticeboardShared ||
                    event?.noticeboardPostId ||
                    Object.keys(event?.noticeboardPostIdsByCircleId || {}).length > 0,
            ),
        );
    }, [initialNoticeboardShared, event?.noticeboardPostId, event?.noticeboardPostIdsByCircleId]);

    useEffect(() => {
        let cancelled = false;
        const loadHostCircles = async () => {
            const result = await getEventHostCirclesAction();
            if (!cancelled) {
                setEligibleHostCircles(result.circles || []);
            }
        };
        void loadHostCircles();
        return () => {
            cancelled = true;
        };
    }, []);

    useEffect(() => {
        if (!selectedCircleId) return;
        setHostCircleIds((current) => Array.from(new Set([selectedCircleId, ...current])));
    }, [selectedCircleId]);

    const handleImagesChange = (items: ImageItem[]) => setImages(items);
    const handleCircleSelected = useCallback((circle: Circle | null) => {
        setSelectedCircle(circle?.handle);
        setSelectedCircleId(circle?._id?.toString());
    }, []);

    const toggleHostCircle = (circleId: string, checked: boolean) => {
        setHostCircleIds((current) => {
            if (checked) {
                return Array.from(new Set([...(selectedCircleId ? [selectedCircleId] : []), ...current, circleId]));
            }
            if (circleId === selectedCircleId) {
                return current;
            }
            return current.filter((id) => id !== circleId);
        });
    };

    const submitEvent = (submitStage: "draft" | "review" | "open" | "preserve") => {
        if (submitStage === "open" && !canDirectPublish) {
            toast({
                title: text("Behörighet saknas", "Not allowed"),
                description: text(
                    "Du har inte behörighet att publicera eventet.",
                    "You do not have permission to publish this event.",
                ),
                variant: "destructive",
            });
            return;
        }

        // Basic client checks
        if (!title || !description) {
            toast({
                title: text("Kontrollera formuläret", "Validation"),
                description: text("Ange titel och beskrivning.", "Title and description are required."),
                variant: "destructive",
            });
            return;
        }
        if (!startDate || !endDate || (!allDay && (!startTime || !endTime))) {
            toast({
                title: text("Kontrollera formuläret", "Validation"),
                description: text("Ange start- och sluttid samt datum.", "Start and end date and time are required."),
                variant: "destructive",
            });
            return;
        }

        if (!selectedCircle) {
            toast({
                title: text("Kontrollera formuläret", "Validation"),
                description: text("Välj en profil eller cirkel.", "Please select a profile or circle."),
                variant: "destructive",
            });
            return;
        }

        startTransition(async () => {
            try {
                const fd = new FormData();
                fd.set("title", title);
                fd.set("description", description);

                // Append images: files or existing JSON
                for (const item of images) {
                    if (item.file) {
                        fd.append("images", item.file);
                    } else if (item.existingMediaUrl) {
                        // Minimal Media JSON so server can keep existing
                        const existingMedia: Media = {
                            name: "image",
                            type: "image",
                            fileInfo: { url: item.existingMediaUrl },
                        } as any;
                        fd.append("images", JSON.stringify(existingMedia));
                    }
                }

                if (location && !(localSite && isVirtual)) {
                    fd.set("location", JSON.stringify(location));
                }

                fd.set("isVirtual", isVirtual ? "on" : "");
                fd.set("isHybrid", isHybrid ? "on" : "");
                if (localVideo) fd.set("kamooniMeeting", "on");
                else if (virtualUrl && (!localSite || isVirtual || isHybrid)) fd.set("virtualUrl", virtualUrl);
                if (localVideo && !isPrivate && allowGuests) fd.set("allowMeetingGuests", "on");

                const finalStart = eventStart(startDate, startTime, allDay);
                const finalEnd = allDay ? new Date(endDate) : new Date(`${endDate}T${endTime}`);

                fd.set("startAt", finalStart.toISOString());
                fd.set("endAt", finalEnd.toISOString());
                fd.set("allDay", allDay ? "on" : localSite ? "false" : "");
                if (capacity) fd.set("capacity", capacity);
                fd.set("visibility", isPrivate ? "private" : "public");

                if (isRecurring) {
                    const recurrenceData = {
                        frequency: recurrenceFreq,
                        interval: parseInt(recurrenceInterval) || 1,
                        endDate: recurrenceEndMode === "date" ? toUtcEndOfDayIso(recurrenceEndDate) : undefined,
                        count: recurrenceEndMode === "count" ? parseInt(recurrenceCount) : undefined,
                    };
                    fd.set("recurrence", JSON.stringify(recurrenceData));
                } else {
                    fd.set("recurrence", "");
                }
                fd.set("publishToNoticeboard", String(publishToNoticeboard));
                fd.set("submitStage", submitStage);
                fd.set(
                    "hostCircleIds",
                    JSON.stringify(Array.from(new Set([selectedCircleId, ...hostCircleIds].filter(Boolean)))),
                );

                const result = event?._id
                    ? await updateEventAction(selectedCircle, event._id as string, fd)
                    : await createEventAction(selectedCircle, fd);

                if (result.success) {
                    const message = localSite
                        ? event
                            ? "Eventet har uppdaterats."
                            : "Eventet har skapats."
                        : result.message || (event ? "Event updated." : "Event created.");
                    toast({
                        title:
                            result.searchIndexWarning || result.noticeboardSyncFailed
                                ? text("Sparat med varningar", "Saved with warnings")
                                : text("Sparat", "Success"),
                        description: result.searchIndexWarning
                            ? `${message} ${text("Sökindexet kunde inte uppdateras.", "The search index could not be refreshed.")}`
                            : message,
                    });
                    if (!event && result.eventId) {
                        router.push(`/circles/${selectedCircle}/events/${result.eventId}`);
                    } else {
                        router.push(`/circles/${selectedCircle}/events`);
                    }
                    router.refresh();
                } else {
                    toast({
                        title: text("Fel", "Error"),
                        description: result.message || text("Kunde inte spara eventet", "Failed to save event"),
                        variant: "destructive",
                    });
                }
            } catch (err) {
                console.error(err);
                toast({
                    title: text("Fel", "Error"),
                    description: text("Kunde inte spara eventet", "Failed to save event"),
                    variant: "destructive",
                });
            }
        });
    };

    return (
        <form className="space-y-6" onSubmit={(e) => e.preventDefault()}>
            {showCirclePicker && itemDetail && (
                <div>
                    <CircleSelector
                        itemType={itemDetail}
                        onCircleSelected={handleCircleSelected}
                        initialSelectedCircleId={initialSelectedCircleId}
                        showModuleEnableMessage={false}
                        locale={localSite ? "sv" : "en"}
                    />
                </div>
            )}
            {eligibleHostCircles.length > 0 && (
                <div className="rounded-lg border p-4">
                    <Label className="text-sm font-medium">{text("Huvudarrangör", "Primary host circle")}</Label>
                    {(() => {
                        const eventCircle = event?.circle;
                        const primaryCircle =
                            eligibleHostCircles.find((circle) => circle._id?.toString() === selectedCircleId) ||
                            (eventCircle?._id?.toString() === selectedCircleId ? eventCircle : undefined);
                        const additionalHostCircles = eligibleHostCircles.filter(
                            (circle) => circle._id?.toString() !== selectedCircleId,
                        );

                        return (
                            <div className="mt-3 space-y-3">
                                {primaryCircle && (
                                    <div className="flex items-center gap-2 rounded-md border bg-muted/30 p-2 text-sm">
                                        <CirclePicture circle={primaryCircle} size="20px" />
                                        <span className="min-w-0 flex-1 truncate">
                                            {primaryCircle.name || primaryCircle.handle}
                                        </span>
                                        <span className="text-xs text-muted-foreground">{text("Låst", "Locked")}</span>
                                    </div>
                                )}
                                {additionalHostCircles.length > 0 && (
                                    <Button
                                        type="button"
                                        variant="outline"
                                        size="sm"
                                        onClick={() => setShowAdditionalHosts((value) => !value)}
                                    >
                                        {showAdditionalHosts
                                            ? text("Dölj medarrangörer", "Hide additional host circles")
                                            : text("Lägg till medarrangörer", "Add additional host circles")}
                                    </Button>
                                )}
                                {showAdditionalHosts && additionalHostCircles.length > 0 && (
                                    <div className="grid gap-2 sm:grid-cols-2">
                                        {additionalHostCircles.map((circle) => {
                                            const circleId = circle._id?.toString() || "";
                                            if (!circleId) return null;
                                            return (
                                                <label
                                                    key={circleId}
                                                    className="flex items-center gap-2 rounded-md border p-2 text-sm"
                                                >
                                                    <Checkbox
                                                        checked={hostCircleIds.includes(circleId)}
                                                        onCheckedChange={(checked) =>
                                                            toggleHostCircle(circleId, Boolean(checked))
                                                        }
                                                    />
                                                    <CirclePicture circle={circle} size="20px" />
                                                    <span className="min-w-0 flex-1 truncate">
                                                        {circle.name || circle.handle}
                                                    </span>
                                                </label>
                                            );
                                        })}
                                    </div>
                                )}
                            </div>
                        );
                    })()}
                </div>
            )}
            <div
                className={
                    localSite
                        ? "grid min-w-0 gap-6 xl:grid-cols-[minmax(0,2fr)_minmax(16rem,1fr)]"
                        : "grid gap-6 md:grid-cols-2"
                }
            >
                <div className="space-y-4">
                    <div>
                        <Label htmlFor="title">{text("Titel", "Title")}</Label>
                        <Input id="title" value={title} onChange={(e) => setTitle(e.target.value)} required />
                    </div>

                    <div>
                        <Label htmlFor="description">{text("Beskrivning", "Description")}</Label>
                        <div className="mb-2 flex items-center gap-1 rounded-md border bg-gray-50 p-1">
                            <Button
                                type="button"
                                variant="ghost"
                                size="sm"
                                className="h-8 w-8 p-0"
                                onClick={() => insertMarkdown("**", "**")}
                                title={text("Fetstil", "Bold")}
                            >
                                <Bold className="h-4 w-4" />
                            </Button>
                            <Button
                                type="button"
                                variant="ghost"
                                size="sm"
                                className="h-8 w-8 p-0"
                                onClick={() => insertMarkdown("*", "*")}
                                title={text("Kursiv", "Italic")}
                            >
                                <Italic className="h-4 w-4" />
                            </Button>
                            <div className="mx-1 h-4 w-px bg-gray-300" />
                            <Button
                                type="button"
                                variant="ghost"
                                size="sm"
                                className="h-8 w-8 p-0"
                                onClick={() => insertMarkdown("- ")}
                                title={text("Lista", "List")}
                            >
                                <List className="h-4 w-4" />
                            </Button>
                            <Button
                                type="button"
                                variant="ghost"
                                size="sm"
                                className="h-8 w-8 p-0"
                                onClick={() => insertMarkdown("[", "](url)")}
                                title={text("Länk", "Link")}
                            >
                                <LinkIcon className="h-4 w-4" />
                            </Button>
                            <div className="mx-1 h-4 w-px bg-gray-300" />
                            <Button
                                type="button"
                                variant="ghost"
                                size="sm"
                                className="h-8 w-8 p-0"
                                onClick={() => insertMarkdown("# ")}
                                title={text("Rubrik 1", "Heading 1")}
                            >
                                <Heading1 className="h-4 w-4" />
                            </Button>
                            <Button
                                type="button"
                                variant="ghost"
                                size="sm"
                                className="h-8 w-8 p-0"
                                onClick={() => insertMarkdown("## ")}
                                title={text("Rubrik 2", "Heading 2")}
                            >
                                <Heading2 className="h-4 w-4" />
                            </Button>
                        </div>
                        <Textarea
                            id="description"
                            ref={textareaRef}
                            className="min-h-[140px]"
                            value={description}
                            onChange={(e) => setDescription(e.target.value)}
                            required
                        />
                    </div>

                    <div className="grid grid-cols-2 gap-4 [&>*]:min-w-0">
                        <div>
                            <Label>{text("Startdatum", "Start Date")}</Label>
                            <Input
                                type="date"
                                value={startDate}
                                onChange={(e) => {
                                    setStartDate(e.target.value);
                                    setStartDirty(true);
                                }}
                            />
                        </div>
                        {!allDay && (
                            <div>
                                <Label>{text("Starttid", "Start Time")}</Label>
                                <TimePicker
                                    value={startTime}
                                    onChange={(val) => {
                                        setStartTime(val);
                                        setStartDirty(true);
                                    }}
                                />
                            </div>
                        )}
                    </div>

                    <div className="grid grid-cols-2 gap-4 [&>*]:min-w-0">
                        {!isRecurring && (
                            <div>
                                <Label>{text("Slutdatum", "End Date")}</Label>
                                <Input
                                    type="date"
                                    value={endDate}
                                    onChange={(e) => {
                                        setEndDate(e.target.value);
                                        setEndDirty(true);
                                    }}
                                />
                            </div>
                        )}
                        {!allDay && (
                            <div>
                                <Label>{text("Sluttid", "End Time")}</Label>
                                <TimePicker
                                    value={endTime}
                                    onChange={(val) => {
                                        setEndTime(val);
                                        setEndDirty(true);
                                    }}
                                />
                            </div>
                        )}
                    </div>

                    <div className="flex items-center gap-2">
                        <Switch id="allDay" checked={allDay} onCheckedChange={setAllDay} />
                        <Label htmlFor="allDay">{text("Hela dagen", "All day")}</Label>
                    </div>

                    {!localSite && (
                        <div className="grid gap-4 sm:grid-cols-2">
                            <div className="flex items-center gap-2">
                                <Switch id="isVirtual" checked={isVirtual} onCheckedChange={setIsVirtual} />
                                <Label htmlFor="isVirtual">Virtual</Label>
                            </div>
                            <div className="flex items-center gap-2">
                                <Switch id="isHybrid" checked={isHybrid} onCheckedChange={setIsHybrid} />
                                <Label htmlFor="isHybrid">Hybrid</Label>
                            </div>
                        </div>
                    )}

                    <div className="space-y-4 rounded-lg border p-4">
                        <div className="flex items-center gap-2">
                            <Switch
                                id="isRecurring"
                                checked={isRecurring}
                                onCheckedChange={(checked) => {
                                    setIsRecurring(checked);
                                    if (checked) {
                                        // Reset end date to start date to avoid multi-day recurrence confusion
                                        setEndDate(startDate);
                                        if (!recurrenceFreq) {
                                            setRecurrenceFreq("daily");
                                            setRecurrenceInterval("1");
                                            setRecurrenceEndMode("date");
                                            setRecurrenceEndDate(endDate);
                                        }
                                    }
                                }}
                            />
                            <Label htmlFor="isRecurring" className="font-medium">
                                {text("Återkommande event", "Recurring meeting")}
                            </Label>
                        </div>

                        {isRecurring && (
                            <div className="grid gap-4 pt-2 sm:pl-6">
                                <div className="grid grid-cols-2 gap-4 [&>*]:min-w-0">
                                    <div className="space-y-2">
                                        <Label>{text("Upprepning", "Recurrence")}</Label>
                                        <Select
                                            value={recurrenceFreq}
                                            onValueChange={(val) => setRecurrenceFreq(val as any)}
                                        >
                                            <SelectTrigger>
                                                <SelectValue />
                                            </SelectTrigger>
                                            <SelectContent>
                                                <SelectItem value="daily">{text("Dagligen", "Daily")}</SelectItem>
                                                <SelectItem value="weekly">{text("Varje vecka", "Weekly")}</SelectItem>
                                                <SelectItem value="monthly">
                                                    {text("Varje månad", "Monthly")}
                                                </SelectItem>
                                                <SelectItem value="yearly">{text("Årligen", "Yearly")}</SelectItem>
                                            </SelectContent>
                                        </Select>
                                    </div>
                                    <div className="space-y-2">
                                        <Label>{text("Intervall", "Repeat every")}</Label>
                                        <div className="flex items-center gap-2">
                                            <Input
                                                type="number"
                                                min="1"
                                                value={recurrenceInterval}
                                                onChange={(e) => setRecurrenceInterval(e.target.value)}
                                            />
                                            <span className="text-sm text-muted-foreground">
                                                {recurrenceFreq === "daily"
                                                    ? text("dag(ar)", "day(s)")
                                                    : recurrenceFreq === "weekly"
                                                      ? text("vecka/veckor", "week(s)")
                                                      : recurrenceFreq === "monthly"
                                                        ? text("månad(er)", "month(s)")
                                                        : text("år", "year(s)")}
                                            </span>
                                        </div>
                                    </div>
                                </div>

                                <div className="space-y-2">
                                    <Label>{text("Slutdatum", "End Date")}</Label>
                                    <div className="flex flex-col gap-2">
                                        <div className="flex items-center gap-2">
                                            <div
                                                className={`flex h-4 w-4 cursor-pointer items-center justify-center rounded-full border ${
                                                    recurrenceEndMode === "date"
                                                        ? "border-primary bg-primary text-primary-foreground"
                                                        : "border-input"
                                                }`}
                                                onClick={() => setRecurrenceEndMode("date")}
                                            >
                                                {recurrenceEndMode === "date" && (
                                                    <div className="h-2 w-2 rounded-full bg-white" />
                                                )}
                                            </div>
                                            <Label
                                                className="cursor-pointer font-normal"
                                                onClick={() => setRecurrenceEndMode("date")}
                                            >
                                                {text("Senast", "By")}
                                            </Label>
                                            <Input
                                                type="date"
                                                disabled={recurrenceEndMode !== "date"}
                                                value={recurrenceEndDate}
                                                onChange={(e) => setRecurrenceEndDate(e.target.value)}
                                                className="w-40"
                                            />
                                        </div>
                                        <div className="flex items-center gap-2">
                                            <div
                                                className={`flex h-4 w-4 cursor-pointer items-center justify-center rounded-full border ${
                                                    recurrenceEndMode === "count"
                                                        ? "border-primary bg-primary text-primary-foreground"
                                                        : "border-input"
                                                }`}
                                                onClick={() => setRecurrenceEndMode("count")}
                                            >
                                                {recurrenceEndMode === "count" && (
                                                    <div className="h-2 w-2 rounded-full bg-white" />
                                                )}
                                            </div>
                                            <Label
                                                className="cursor-pointer font-normal"
                                                onClick={() => setRecurrenceEndMode("count")}
                                            >
                                                {text("Efter", "After")}
                                            </Label>
                                            <Input
                                                type="number"
                                                min="1"
                                                disabled={recurrenceEndMode !== "count"}
                                                value={recurrenceCount}
                                                onChange={(e) => setRecurrenceCount(e.target.value)}
                                                className="w-20"
                                            />
                                            <span className="text-sm text-muted-foreground">
                                                {text("tillfällen", "occurrences")}
                                            </span>
                                        </div>
                                    </div>
                                </div>
                            </div>
                        )}
                    </div>

                    {localSite ? (
                        <EventAttendanceOptions
                            mode={attendance.mode}
                            onMode={(mode) => setAttendance((previous) => ({ ...previous, mode }))}
                            provider={attendance.provider}
                            onProvider={(provider) => setAttendance((previous) => ({ ...previous, provider }))}
                            url={virtualUrl}
                            onUrl={setVirtualUrl}
                            startDate={startDate}
                            startTime={startTime}
                            recurring={isRecurring}
                            allDay={allDay}
                            hasSavedPlace={!!event?.location}
                        >
                            <LocationPicker value={location} onChange={setLocation} compact locale="sv" />
                        </EventAttendanceOptions>
                    ) : (
                        isVirtual && (
                            <div>
                                <Label htmlFor="virtualUrl">Virtual URL</Label>
                                <Input
                                    id="virtualUrl"
                                    type="url"
                                    placeholder="https://meet.example.com/..."
                                    value={virtualUrl}
                                    onChange={(e) => setVirtualUrl(e.target.value)}
                                />
                            </div>
                        )
                    )}

                    <div>
                        <Label htmlFor="capacity">
                            {text("Max antal deltagare (valfritt)", "Capacity (optional)")}
                        </Label>
                        <Input
                            id="capacity"
                            type="number"
                            inputMode="numeric"
                            placeholder={text("Till exempel 50", "e.g., 50")}
                            value={capacity}
                            onChange={(e) => setCapacity(e.target.value)}
                        />
                    </div>

                    <div className="flex items-center gap-2">
                        <Switch id="isPrivate" checked={isPrivate} onCheckedChange={setIsPrivate} />
                        <Label htmlFor="isPrivate">{text("Privat event", "Private event")}</Label>
                    </div>
                    <p className="text-xs text-muted-foreground">
                        {text(
                            "Bara du och de inbjudna kan se eventet.",
                            "Private events are visible only to the creator and invited participants.",
                        )}
                    </p>

                    {localVideo && !isPrivate && (
                        <div className="flex items-start gap-3 rounded-xl border border-emerald-100 bg-emerald-50/50 p-4">
                            <Switch id="allowMeetingGuests" checked={allowGuests} onCheckedChange={setAllowGuests} />
                            <div>
                                <Label htmlFor="allowMeetingGuests">Tillåt gäster utan konto</Label>
                                <p className="mt-1 text-sm text-muted-foreground">
                                    När eventet är offentligt kan alla med länken delta i det pågående mötet.
                                    Värden kan stänga av anonym visning.
                                </p>
                            </div>
                        </div>
                    )}
                    <div className="rounded-lg border p-4">
                        <div className="flex items-start gap-3">
                            <Checkbox
                                id="publishToNoticeboard"
                                checked={publishToNoticeboard}
                                onCheckedChange={(checked) => setPublishToNoticeboard(Boolean(checked))}
                            />
                            <div className="space-y-1">
                                <Label htmlFor="publishToNoticeboard">
                                    {text("Dela eventet på anslagstavlan", "Share this event on the Noticeboard")}
                                </Label>
                                <p className="text-sm text-muted-foreground">
                                    {text(
                                        "Skapar eller uppdaterar ett inlägg med en länk till eventet.",
                                        "Create or update one linked Noticeboard post for this event.",
                                    )}
                                </p>
                            </div>
                        </div>
                    </div>
                </div>

                <div className="space-y-4">
                    <div>
                        <Label>{text("Bilder", "Images")}</Label>
                        <MultiImageUploader
                            locale={localSite ? "sv" : "en"}
                            initialImages={event?.images || []}
                            onChange={handleImagesChange}
                        />
                    </div>

                    {!localSite && (
                        <div>
                            <Label htmlFor="location">Location</Label>
                            <LocationPicker value={location} onChange={(val) => setLocation(val)} compact />
                            <p className="mt-1 text-xs text-muted-foreground">
                                Set the event location. For online events, toggle &quot;Virtual&quot; above.
                            </p>
                        </div>
                    )}
                </div>
            </div>

            <div className="flex flex-wrap gap-3">
                {event?.stage === "draft" || !event ? (
                    <Button
                        type="button"
                        disabled={isPending || (!event && !canSubmitCreation) || (localSite && !selectedCircle)}
                        onClick={() => submitEvent("draft")}
                    >
                        {isPending
                            ? text("Sparar…", "Saving...")
                            : event
                              ? text("Spara utkast", "Save draft")
                              : text("Spara som utkast", "Save as draft")}
                    </Button>
                ) : (
                    <Button type="button" disabled={isPending} onClick={() => submitEvent("preserve")}>
                        {isPending ? text("Sparar…", "Saving...") : text("Spara ändringar", "Save changes")}
                    </Button>
                )}
                {canDirectPublish && (event?.stage === "draft" || !event) && (
                    <Button
                        type="button"
                        disabled={isPending || (localSite && !selectedCircle)}
                        onClick={() => submitEvent("open")}
                    >
                        {isPending ? text("Sparar…", "Saving...") : text("Publicera", "Publish")}
                    </Button>
                )}
                {canSubmitForReview && (
                    <Button
                        type="button"
                        disabled={isPending || (localSite && !selectedCircle)}
                        onClick={() => submitEvent("review")}
                    >
                        {isPending ? text("Sparar…", "Saving...") : text("Skicka för granskning", "Submit for review")}
                    </Button>
                )}
                <Button type="button" variant="outline" onClick={() => router.back()}>
                    {text("Avbryt", "Cancel")}
                </Button>
            </div>
        </form>
    );
}
