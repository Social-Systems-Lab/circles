"use client";

import dynamic from "next/dynamic";
import { useEffect, useMemo, useRef, useState } from "react";
import { CheckCircle2, ImagePlus, Loader2, MapPin, ShieldCheck } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";
import { cn } from "@/lib/utils";
import { updateCircleField } from "@/components/modules/home/actions";
import {
    acceptOnboardingCommunityGuidelinesAction,
    saveOnboardingIntroductionAction,
    saveOnboardingLocationAction,
} from "@/app/onboarding/card-actions";
import {
    type CommunityGuidelineAgreementState,
    COMMUNITY_GUIDELINE_RULES,
    getAcceptedCommunityGuidelineCount,
    isCommunityGuidelinesCompleted,
    normalizeCommunityGuidelineAgreementState,
} from "@/lib/community-guidelines";
import { hasRealProfileImage, hasSelectedProfileLocation } from "@/lib/profile-completion";
import type { Location } from "@/models/models";
import styles from "./resumable-onboarding.module.css";

const LocationPicker = dynamic(() => import("@/components/forms/location-picker"), {
    ssr: false,
    loading: () => <div className="h-72 animate-pulse rounded-lg bg-muted" aria-label="Loading location map" />,
});

type OnboardingCardProfile = {
    circleId?: string;
    handle?: string;
    description?: string;
    content?: string;
    communityGuidelinesAcceptance?: Partial<CommunityGuidelineAgreementState>;
    location?: Location;
    pictureUrl?: string;
};

type HumanVerificationStatus = {
    realPersonCount: number;
    metInRealLifeCount: number;
};

type CardProps = {
    profile: OnboardingCardProfile;
    humanVerification: HumanVerificationStatus;
    onUnsavedChange: (hasUnsavedChanges: boolean) => void;
    onSavingChange: (isSaving: boolean) => void;
    onSaved: () => void;
};

export function IntroductionOnboardingCard({ profile, onUnsavedChange, onSavingChange, onSaved }: CardProps) {
    const [value, setValue] = useState(profile.description || profile.content || "");
    const [savedDescription, setSavedDescription] = useState(profile.description || "");
    const [editing, setEditing] = useState(!savedDescription.trim());
    const [saving, setSaving] = useState(false);
    const [error, setError] = useState("");
    const [message, setMessage] = useState("");
    const isDirty = value.trim() !== savedDescription.trim();

    useEffect(() => onUnsavedChange(isDirty || saving), [isDirty, saving, onUnsavedChange]);

    const save = async () => {
        if (!editing || saving || !isDirty) return;
        setError("");
        setMessage("");
        if (!value.trim()) {
            setError("Write at least one non-whitespace character for your introduction.");
            return;
        }
        setSaving(true);
        onSavingChange(true);
        try {
            const result = await saveOnboardingIntroductionAction(value);
            if (!result.success || result.value === undefined) {
                setError(result.message || "We couldn’t save your introduction. Please try again.");
                return;
            }
            setValue(result.value);
            setSavedDescription(result.value);
            setEditing(false);
            setMessage("Your introduction is saved.");
            onSaved();
        } catch {
            setError("We couldn’t save your introduction. Please try again.");
        } finally {
            setSaving(false);
            onSavingChange(false);
        }
    };

    return (
        <section className={cn("space-y-4", styles.cardSection)} aria-label="Your introduction">
            <p className={styles.cardIntro}>
                Tell us what brings you here. A sentence or a few words is enough, and you can edit this any time.
            </p>
            <div className="space-y-2">
                <Label htmlFor="onboarding-introduction">Your introduction</Label>
                <Textarea
                    id="onboarding-introduction"
                    value={value}
                    readOnly={!editing || saving}
                    onChange={(event) => {
                        setValue(event.target.value);
                        onUnsavedChange(event.target.value.trim() !== savedDescription.trim());
                        setError("");
                        setMessage("");
                    }}
                    placeholder="I’m here to…"
                    rows={4}
                    className={styles.field}
                    aria-invalid={Boolean(error)}
                    aria-describedby={error ? "onboarding-introduction-error" : "onboarding-introduction-help"}
                />
                {error ? (
                    <p id="onboarding-introduction-error" role="alert" className={cn("text-sm", styles.alert)}>
                        {error}
                    </p>
                ) : (
                    <p id="onboarding-introduction-help" className="text-sm text-muted-foreground">
                        No minimum length.
                    </p>
                )}
            </div>
            {message && (
                <p role="status" className={cn("text-sm", styles.success)}>
                    {message}
                </p>
            )}
            {editing ? (
                <Button
                    type="button"
                    onClick={save}
                    disabled={saving || !isDirty || !value.trim()}
                    className={cn("w-full sm:w-auto", styles.primaryAction)}
                >
                    {saving ? (
                        <>
                            <Loader2 className="mr-2 h-4 w-4 animate-spin" />
                            Saving…
                        </>
                    ) : (
                        "Save introduction"
                    )}
                </Button>
            ) : (
                <Button
                    type="button"
                    onClick={() => {
                        setMessage("");
                        setEditing(true);
                    }}
                    className={cn("w-full sm:w-auto", styles.primaryAction)}
                >
                    Edit introduction
                </Button>
            )}
        </section>
    );
}

export function CommunityGuidelinesOnboardingCard({ profile, onUnsavedChange, onSavingChange, onSaved }: CardProps) {
    const acceptance = useMemo(
        () => normalizeCommunityGuidelineAgreementState(profile.communityGuidelinesAcceptance),
        [profile.communityGuidelinesAcceptance],
    );
    const [agreed, setAgreed] = useState(false);
    const [saving, setSaving] = useState(false);
    const [error, setError] = useState("");
    const [acceptedThisVisit, setAcceptedThisVisit] = useState(false);
    const completed = acceptedThisVisit || isCommunityGuidelinesCompleted(acceptance);
    const acceptedCount = getAcceptedCommunityGuidelineCount(acceptance);

    useEffect(() => onUnsavedChange(agreed && !completed), [agreed, completed, onUnsavedChange]);

    const accept = async () => {
        if (!agreed || completed || saving) return;
        setSaving(true);
        onSavingChange(true);
        setError("");
        try {
            const result = await acceptOnboardingCommunityGuidelinesAction(agreed);
            if (!result.success || !result.value) {
                setError(result.message || "We couldn’t save your agreement. Please try again.");
                return;
            }
            setAgreed(false);
            setAcceptedThisVisit(true);
            onUnsavedChange(false);
            onSaved();
        } catch {
            setError("We couldn’t save your agreement. Please try again.");
        } finally {
            setSaving(false);
            onSavingChange(false);
        }
    };

    return (
        <section className={cn("space-y-4", styles.cardSection)} aria-label="Community Guidelines">
            <p className={styles.cardIntro}>
                These shared principles help make Kamooni a respectful place to take part.
            </p>
            <div
                tabIndex={0}
                role="region"
                aria-label="Community Guidelines text"
                className={cn("max-h-72 space-y-5 overflow-y-auto p-4 pr-3", styles.scrollPanel)}
            >
                {COMMUNITY_GUIDELINE_RULES.map((rule) => (
                    <article key={rule.id} className="space-y-1">
                        <h3 className="font-medium">{rule.title}</h3>
                        <p className="text-sm leading-6 text-muted-foreground">{rule.body}</p>
                    </article>
                ))}
            </div>
            {completed ? (
                <div className={cn("flex items-start gap-2 p-3 text-sm", styles.statusPanel)} role="status">
                    <CheckCircle2 className="mt-0.5 h-4 w-4 shrink-0 text-green-700" />
                    <p className="font-medium">
                        {acceptedThisVisit
                            ? "Thank you for joining Kamooni and agreeing to our Community Guidelines!"
                            : "Your Community Guidelines agreement is saved."}
                    </p>
                </div>
            ) : (
                <div className="space-y-3">
                    {acceptedCount > 0 && (
                        <p className="text-sm text-muted-foreground">
                            {acceptedCount} of {COMMUNITY_GUIDELINE_RULES.length} principles were accepted earlier.
                            Those records and timestamps will be preserved.
                        </p>
                    )}
                    <div className={cn("flex items-start gap-3 p-3", styles.checkRow)}>
                        <Checkbox
                            id="onboarding-guidelines-agreement"
                            checked={agreed}
                            onCheckedChange={(checked) => {
                                setAgreed(checked === true);
                                onUnsavedChange(checked === true && !completed);
                                setError("");
                            }}
                            className={styles.checkbox}
                            aria-describedby={error ? "onboarding-guidelines-error" : undefined}
                        />
                        <Label htmlFor="onboarding-guidelines-agreement" className="cursor-pointer leading-5">
                            I have read and agree to the Community Guidelines.
                        </Label>
                    </div>
                    {error && (
                        <p id="onboarding-guidelines-error" role="alert" className={cn("text-sm", styles.alert)}>
                            {error}
                        </p>
                    )}
                    <Button
                        type="button"
                        onClick={accept}
                        disabled={!agreed || saving}
                        className={cn("w-full sm:w-auto", styles.primaryAction)}
                    >
                        {saving ? (
                            <>
                                <Loader2 className="mr-2 h-4 w-4 animate-spin" />
                                Saving…
                            </>
                        ) : (
                            "Accept Community Guidelines"
                        )}
                    </Button>
                </div>
            )}
        </section>
    );
}

export function LocationOnboardingCard({ profile, onUnsavedChange, onSavingChange, onSaved }: CardProps) {
    const [location, setLocation] = useState<Location | undefined>(profile.location);
    const [savedLocation, setSavedLocation] = useState<Location | undefined>(profile.location);
    const [saving, setSaving] = useState(false);
    const [error, setError] = useState("");
    const [message, setMessage] = useState("");
    const isDirty = JSON.stringify(location) !== JSON.stringify(savedLocation) || saving;
    const validSelectedLocation = hasSelectedProfileLocation({ location });

    useEffect(() => onUnsavedChange(isDirty), [isDirty, onUnsavedChange]);

    const save = async () => {
        if (!location || !validSelectedLocation) {
            setError("Choose a place on the map or search for a location before saving.");
            return;
        }
        setSaving(true);
        onSavingChange(true);
        setError("");
        setMessage("");
        try {
            const result = await saveOnboardingLocationAction(location);
            if (!result.success || !result.value) {
                setError(result.message || "We couldn’t save your location. Please try again.");
                return;
            }
            setLocation(result.value);
            setSavedLocation(result.value);
            setMessage("Your location is saved with the selected precision.");
            onSaved();
        } catch {
            setError("We couldn’t save your location. Please try again.");
        } finally {
            setSaving(false);
            onSavingChange(false);
        }
    };

    return (
        <section className={cn("space-y-4", styles.cardSection)} aria-label="Choose your location">
            <p className={styles.cardIntro}>
                Search for a place or select it directly on the map. You don’t need to share an exact address.
            </p>
            <div className={cn("p-3 sm:p-4", styles.innerPanel)}>
                <div className={cn("mb-4 space-y-1 p-3 text-sm", styles.privacyNote)}>
                    <h3 className="font-medium">Choose where people can find you</h3>
                    <p className="text-muted-foreground">
                        Select a nearby public place, such as a café, park or library, rather than your home address.
                        Somewhere you could comfortably reach within 30 minutes is a good starting point. Your selected
                        location will be visible to other Kamooni members.
                    </p>
                </div>
                <LocationPicker
                    value={location}
                    onChange={(next) => {
                        setLocation(next);
                        onUnsavedChange(JSON.stringify(next) !== JSON.stringify(savedLocation));
                        setError("");
                        setMessage("");
                    }}
                    compact
                    personalProfile
                />
            </div>
            {error && (
                <p role="alert" className={cn("text-sm", styles.alert)}>
                    {error}
                </p>
            )}
            {message && (
                <p role="status" className={cn("text-sm", styles.success)}>
                    {message}
                </p>
            )}
            <Button
                type="button"
                onClick={save}
                disabled={saving || !validSelectedLocation}
                className={cn("w-full sm:w-auto", styles.primaryAction)}
            >
                {saving ? (
                    <>
                        <Loader2 className="mr-2 h-4 w-4 animate-spin" />
                        Saving…
                    </>
                ) : (
                    <>
                        <MapPin className="mr-2 h-4 w-4" />
                        Save location
                    </>
                )}
            </Button>
        </section>
    );
}

export function ProfilePhotoOnboardingCard({
    profile,
    onUnsavedChange,
    onSavingChange,
    onSaved,
    navigationPending,
    isNavigationPending,
}: CardProps & { navigationPending: boolean; isNavigationPending: () => boolean }) {
    const inputRef = useRef<HTMLInputElement>(null);
    const [file, setFile] = useState<File | null>(null);
    const [previewUrl, setPreviewUrl] = useState(profile.pictureUrl || "/images/default-user-picture.png");
    const [saving, setSaving] = useState(false);
    const [error, setError] = useState("");
    const [message, setMessage] = useState("");
    const objectUrlRef = useRef<string | null>(null);
    const uploadingRef = useRef(false);
    const mountedRef = useRef(true);
    const realPhoto = hasRealProfileImage({ picture: profile.pictureUrl ? { url: profile.pictureUrl } : undefined });

    useEffect(() => onUnsavedChange(Boolean(file)), [file, onUnsavedChange]);
    useEffect(() => {
        mountedRef.current = true;
        return () => {
            mountedRef.current = false;
            if (objectUrlRef.current) URL.revokeObjectURL(objectUrlRef.current);
            objectUrlRef.current = null;
            if (uploadingRef.current) onSavingChange(false);
        };
    }, [onSavingChange]);

    const selectFile = (nextFile?: File) => {
        if (!nextFile || uploadingRef.current || navigationPending || isNavigationPending()) return;
        if (objectUrlRef.current) URL.revokeObjectURL(objectUrlRef.current);
        objectUrlRef.current = URL.createObjectURL(nextFile);
        setFile(nextFile);
        onUnsavedChange(true);
        setPreviewUrl(objectUrlRef.current);
        setError("");
        setMessage("");
        void upload(nextFile);
    };

    const upload = async (selectedFile: File) => {
        if (uploadingRef.current || navigationPending || isNavigationPending()) return;
        if (!profile.circleId) {
            setError("We couldn’t find your profile. Please reload before trying again.");
            return;
        }
        uploadingRef.current = true;
        setSaving(true);
        onSavingChange(true);
        setError("");
        setMessage("");
        try {
            const formData = new FormData();
            formData.set("picture", selectedFile);
            const result = await updateCircleField(profile.circleId, formData);
            if (!mountedRef.current) return;
            const savedUrl = result.circle?.picture?.url;
            if (!result.success || !savedUrl || !hasRealProfileImage({ picture: { url: savedUrl } })) {
                setError(result.message || "We couldn’t upload your picture. Please try again.");
                return;
            }
            if (objectUrlRef.current) URL.revokeObjectURL(objectUrlRef.current);
            objectUrlRef.current = null;
            setPreviewUrl(savedUrl);
            setFile(null);
            if (inputRef.current) inputRef.current.value = "";
            onUnsavedChange(false);
            setMessage("Your profile picture is saved.");
            onSaved();
        } catch {
            if (mountedRef.current) setError("We couldn’t upload your picture. Please try again.");
        } finally {
            uploadingRef.current = false;
            if (mountedRef.current) {
                setSaving(false);
                onSavingChange(false);
            }
        }
    };

    return (
        <section className={cn("space-y-4", styles.cardSection)} aria-label="Add a profile picture">
            <p className={styles.cardIntro}>
                A genuine picture and a selected location are both needed before a personal profile can appear on the
                map.
            </p>
            <div
                className={cn("flex flex-col items-center gap-4 p-4 sm:flex-row sm:items-start", styles.photoLayout)}
                aria-busy={saving}
            >
                <img
                    src={previewUrl}
                    alt={
                        file
                            ? "Selected profile picture preview"
                            : realPhoto
                              ? "Your current profile picture"
                              : "Profile picture preview"
                    }
                    className={cn("h-28 w-28 rounded-full object-cover", styles.photoPreview)}
                />
                <div className="w-full space-y-3">
                    <Label htmlFor="onboarding-profile-photo" className="block text-sm font-medium">
                        Choose an image file
                    </Label>
                    <input
                        ref={inputRef}
                        id="onboarding-profile-photo"
                        type="file"
                        accept="image/*"
                        disabled={saving || navigationPending}
                        onChange={(event) => selectFile(event.target.files?.[0])}
                        className={cn(
                            "block min-h-11 w-full cursor-pointer p-2 text-sm file:mr-3 file:px-3 file:py-2 focus-visible:outline-none",
                            styles.field,
                        )}
                        aria-invalid={Boolean(error)}
                        aria-describedby="onboarding-profile-photo-help onboarding-profile-photo-status"
                    />
                    <p id="onboarding-profile-photo-help" className="text-sm text-muted-foreground">
                        Your picture uploads automatically when you choose a file. Adding a picture is optional.
                    </p>
                    {file && error && (
                        <Button
                            type="button"
                            onClick={() => void upload(file)}
                            disabled={saving || navigationPending}
                            aria-describedby="onboarding-profile-photo-status"
                            className={cn("w-full sm:w-auto", styles.primaryAction)}
                        >
                            <ImagePlus aria-hidden="true" className="mr-2 h-4 w-4" />
                            Retry upload
                        </Button>
                    )}
                </div>
            </div>
            <p
                id="onboarding-profile-photo-status"
                role="status"
                aria-live="polite"
                aria-atomic="true"
                className={cn("flex items-center text-sm", error && styles.alert, message && styles.success)}
            >
                {saving && <Loader2 aria-hidden="true" className="mr-2 h-4 w-4 animate-spin" />}
                {saving ? "Uploading your picture…" : error || message}
            </p>
        </section>
    );
}

export function HumanVerificationOnboardingCard({ humanVerification }: CardProps) {
    const verified = humanVerification.realPersonCount > 0;

    return (
        <section className="space-y-4" aria-labelledby="onboarding-humanity-heading">
            <div>
                <h2 id="onboarding-humanity-heading" className="text-lg font-semibold">
                    Get human-verified
                </h2>
                <p className="mt-1 text-sm text-muted-foreground">
                    Human verification helps members build trust and show that real people are part of Kamooni. It is
                    optional during Phase 1.
                </p>
            </div>
            <div className="flex items-start gap-3 rounded-lg border p-4" role="status">
                <ShieldCheck className="mt-0.5 h-5 w-5 shrink-0 text-muted-foreground" />
                <div className="space-y-1">
                    <p className="font-medium">
                        {verified
                            ? "Your profile has a real-person confirmation."
                            : "Your profile does not have a real-person confirmation yet."}
                    </p>
                    <p className="text-sm text-muted-foreground">
                        Real person: {humanVerification.realPersonCount}. Met in real life:{" "}
                        {humanVerification.metInRealLifeCount}.
                    </p>
                </div>
            </div>
            <p className="text-sm leading-6 text-muted-foreground">
                You&apos;re ready to participate in Kamooni. Human verification is an additional trust signal. A member
                who knows you can verify you later using the Verify Human action on your profile.
            </p>
            <p className="text-sm text-muted-foreground">Human verification is optional during Phase 1.</p>
        </section>
    );
}
