"use client";

import { useId, useMemo, useState } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { useAtom } from "jotai";
import { ArrowRight, Camera, Check, Mail, PenLine, ShieldCheck } from "lucide-react";
import { saveOnboardingIntroductionAction } from "@/app/onboarding/card-actions";
import { getEmailVerificationSettingsHref } from "@/lib/auth/email-verification-recovery";
import { CodeOfConductAgreement } from "@/components/auth/code-of-conduct-agreement";
import { Button } from "@/components/ui/button";
import { Textarea } from "@/components/ui/textarea";
import { Dialog, DialogContent, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { useToast } from "@/components/ui/use-toast";
import { completeProfileCompletionWelcomeStep } from "@/components/onboarding/actions";
import { userAtom } from "@/lib/data/atoms";
import { getProfileCompletionChecklistState } from "@/lib/profile-completion-checklist";
import { cn } from "@/lib/utils";
import type { Circle, UserPrivate } from "@/models/models";

type ProfileCompletionChecklistProps = {
    profile: Circle;
};

function IntroductionEditor({ onSave, onCancel }: { onSave: (value: string) => void; onCancel: () => void }) {
    const [value, setValue] = useState("");
    const [saving, setSaving] = useState(false);
    const [error, setError] = useState("");
    const id = useId();

    return (
        <form
            className="w-full space-y-3"
            onSubmit={async (event) => {
                event.preventDefault();
                if (saving || !value.trim()) return;
                setSaving(true);
                try {
                    const result = await saveOnboardingIntroductionAction(value);
                    if (result.success && result.value) onSave(result.value);
                    else setError(result.message || "Couldn’t save your introduction. Please try again.");
                } catch {
                    setError("Couldn’t save your introduction. Please try again.");
                } finally {
                    setSaving(false);
                }
            }}
        >
            <label htmlFor={id} className="block font-semibold text-slate-900">
                Introduce yourself
            </label>
            <Textarea
                autoFocus
                id={id}
                value={value}
                readOnly={saving}
                placeholder="I’m here to…"
                maxLength={200}
                aria-describedby={id + "-help"}
                aria-invalid={!!error}
                className="min-h-24 resize-y rounded-xl border-emerald-900/20 text-base focus-visible:ring-[hsl(var(--button-primary))]"
                onChange={(event) => {
                    setValue(event.target.value);
                    setError("");
                }}
            />
            <div id={id + "-help"} className="flex justify-between gap-3 text-xs text-slate-600">
                <span>This will appear on your profile.</span>
                <span className="tabular-nums">{value.length}/200</span>
            </div>
            {error && (
                <div role="alert" className="text-sm text-red-700">
                    {error}
                </div>
            )}
            <div className="flex flex-wrap justify-end gap-2">
                <Button type="button" variant="ghost" onClick={onCancel} disabled={saving}>
                    Cancel
                </Button>
                <Button type="submit" className="rounded-xl" disabled={!value.trim() || saving}>
                    {saving ? "Saving…" : "Save introduction"}
                </Button>
            </div>
        </form>
    );
}

export function ProfileCompletionChecklist({ profile }: ProfileCompletionChecklistProps) {
    const [user, setUser] = useAtom(userAtom);
    const [rulesOpen, setRulesOpen] = useState(false);
    const [editing, setEditing] = useState(false);
    const titleId = useId();
    const [completionDismissed, setCompletionDismissed] = useState(false);
    const [isFinishing, setIsFinishing] = useState(false);
    const router = useRouter();
    const { toast } = useToast();
    const currentProfile = useMemo(
        () => (user?.did && user.did === profile.did ? { ...profile, ...user } : profile),
        [profile, user],
    );
    const hasAuthoritativeOwnProfile = Boolean(user?.did && user.did === profile.did);
    const checklist = useMemo(() => getProfileCompletionChecklistState(currentProfile), [currentProfile]);
    const hasSeenProfileCompletionWelcome = Boolean(
        currentProfile.completedOnboardingSteps?.includes("profileCompletionWelcomeSeen"),
    );
    if (profile.circleType !== "user") {
        return null;
    }

    if (!hasAuthoritativeOwnProfile) {
        return null;
    }

    const handleRulesComplete = async (nextUser: UserPrivate) => {
        setUser(nextUser);
        setRulesOpen(false);
        router.refresh();
        return { success: true };
    };

    const handleStartKamoonying = async () => {
        setIsFinishing(true);
        try {
            const result = await completeProfileCompletionWelcomeStep();
            if (!result.success) {
                throw new Error(result.message);
            }
        } catch (error) {
            toast({
                title: "Could not close the welcome card",
                description: error instanceof Error ? error.message : "An unexpected error occurred.",
                variant: "destructive",
            });
            setIsFinishing(false);
            return;
        }
        setIsFinishing(false);

        setCompletionDismissed(true);
    };

    if (checklist.complete && (completionDismissed || hasSeenProfileCompletionWelcome)) {
        return null;
    }

    if (checklist.complete) {
        return (
            <section
                role="status"
                className="mt-4 w-full rounded-2xl border border-emerald-100 bg-emerald-50/60 p-5 text-left shadow-sm"
            >
                <div className="space-y-2">
                    <h2 className="!m-0 text-xl font-semibold text-emerald-950">
                        You&apos;re ready to participate! 🎉
                    </h2>
                    <p className="text-sm text-gray-600">
                        A profile photo and location are optional for participation. Together they help people discover
                        you on the map.
                    </p>
                </div>

                <div className="mt-4 flex justify-end">
                    <Button type="button" onClick={() => void handleStartKamoonying()} disabled={isFinishing}>
                        Start Kamoonying
                    </Button>
                </div>
            </section>
        );
    }

    const required = checklist.items.filter((item) => item.requiredForParticipation);
    const remaining = required.filter((item) => !item.complete);
    const done = required.length - remaining.length;
    const photo = checklist.items.find((item) => item.id === "profile-image");
    const icons = { email: Mail, about: PenLine, rules: ShieldCheck, "profile-image": Camera };

    return (
        <section
            aria-labelledby={titleId}
            className="mt-4 w-full min-w-0 rounded-2xl border border-slate-200 bg-white p-4 text-left shadow-sm sm:p-5"
        >
            <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-2">
                <h2 id={titleId} className="!m-0 text-xl font-semibold leading-tight text-slate-950">
                    Get ready to participate
                </h2>
                <div className="flex items-center gap-3 text-sm font-medium text-slate-600" aria-live="polite">
                    <div aria-hidden="true" className="flex gap-1">
                        {required.map((item, index) => (
                            <span
                                key={item.id}
                                className={cn(
                                    "h-1.5 w-7 rounded-full",
                                    index < done ? "bg-[hsl(var(--button-primary))]" : "bg-slate-200",
                                )}
                            />
                        ))}
                    </div>
                    {done} of {required.length} complete
                </div>
            </div>

            <div className="mt-4 space-y-3">
                {remaining.map((item, index) => {
                    const Icon = icons[item.id];
                    const primary = index === 0;
                    const action = (
                        <>
                            {item.actionLabel}
                            <ArrowRight aria-hidden="true" className="h-4 w-4" />
                        </>
                    );
                    const button = cn(
                        "h-11 w-full shrink-0 gap-2 rounded-xl px-4 sm:w-auto",
                        !primary && "border-slate-200 bg-white text-[hsl(var(--button-primary))]",
                    );
                    return (
                        <div
                            key={item.id}
                            className={cn(
                                "flex flex-wrap items-center gap-4 rounded-xl p-4",
                                primary ? "bg-[#f0f7f2]" : "border border-slate-200",
                            )}
                        >
                            {editing && item.id === "about" ? (
                                <IntroductionEditor
                                    onCancel={() => setEditing(false)}
                                    onSave={(description) => {
                                        setUser((prev) =>
                                            prev?.did && prev.did === profile.did ? { ...prev, description } : prev,
                                        );
                                        setEditing(false);
                                        toast({ title: "Introduction saved" });
                                        router.refresh();
                                    }}
                                />
                            ) : (
                                <>
                                    <div className="flex min-w-0 flex-[1_1_17rem] items-start gap-3">
                                        <span className="flex h-10 w-10 shrink-0 items-center justify-center rounded-full bg-white text-[hsl(var(--button-primary))] ring-1 ring-emerald-900/10">
                                            <Icon aria-hidden="true" className="h-5 w-5" />
                                        </span>
                                        <div>
                                            <div className="font-semibold leading-5 text-slate-900">{item.label}</div>
                                            <div className="mt-1 text-sm leading-5 text-slate-600">
                                                {item.description}
                                            </div>
                                        </div>
                                    </div>
                                    {item.id === "email" ? (
                                        <Button asChild className={button}>
                                            <Link href={getEmailVerificationSettingsHref(profile.handle)}>
                                                {action}
                                            </Link>
                                        </Button>
                                    ) : (
                                        <Button
                                            type="button"
                                            className={button}
                                            variant={primary ? "default" : "outline"}
                                            onClick={() =>
                                                item.id === "rules" ? setRulesOpen(true) : setEditing(true)
                                            }
                                            disabled={!user?._id}
                                        >
                                            {action}
                                        </Button>
                                    )}
                                </>
                            )}
                        </div>
                    );
                })}
            </div>

            <div className="mt-4 flex flex-wrap items-center gap-x-5 gap-y-2 text-sm text-slate-600 empty:hidden">
                {required
                    .filter((item) => item.complete)
                    .map((item) => (
                        <span key={item.id} className="inline-flex items-center gap-1.5">
                            <Check
                                aria-hidden="true"
                                className="h-4 w-4 text-[hsl(var(--button-primary))]"
                                strokeWidth={2.5}
                            />
                            {item.completedLabel}
                        </span>
                    ))}
                {photo && !photo.complete && profile.handle && (
                    <Link
                        href={`/circles/${profile.handle}/settings/about#profile-images`}
                        className="inline-flex items-center gap-1.5 font-medium text-[hsl(var(--button-primary))] underline-offset-4 hover:underline"
                    >
                        <Camera aria-hidden="true" className="h-4 w-4" />
                        {photo.label}
                    </Link>
                )}
            </div>

            <Dialog open={rulesOpen} onOpenChange={setRulesOpen}>
                <DialogContent className="max-h-[90vh] max-w-2xl overflow-y-auto border-none bg-transparent p-0 shadow-none">
                    <DialogHeader className="sr-only">
                        <DialogTitle>Agree to the Kamooni rules</DialogTitle>
                    </DialogHeader>
                    <CodeOfConductAgreement
                        user={user}
                        onUserChange={setUser}
                        onComplete={handleRulesComplete}
                        context="profileCompletion"
                    />
                </DialogContent>
            </Dialog>
        </section>
    );
}
