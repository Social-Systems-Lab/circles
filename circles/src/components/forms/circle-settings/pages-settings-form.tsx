"use client";

import React from "react";
import { Button } from "@/components/ui/button";
import { Card, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Form } from "@/components/ui/form";
import { Switch } from "@/components/ui/switch";
import { useToast } from "@/components/ui/use-toast";
import { Circle, ModuleInfo } from "@/models/models";
import { useRouter } from "next/navigation";
import { useState } from "react";
import { useForm } from "react-hook-form";
import { savePages } from "@/app/circles/[handle]/settings/pages/actions";
import { hiddenPublicModuleHandles, modules } from "@/lib/data/constants";
import { useAtom } from "jotai";
import { userAtom } from "@/lib/data/atoms";
import { getUserPrivateAction } from "@/components/modules/home/actions";
import { useMeetingOrigin } from "@/components/modules/events/use-event-join";
import { planningPath } from "@/lib/event-meeting";

interface PagesSettingsFormProps {
    circle: Pick<Circle, "enabledModules" | "circleType"> & { _id: string };
    showRepository: boolean;
    planEvent?: boolean;
}

export function PagesSettingsForm({
    circle,
    showRepository,
    planEvent = false,
}: PagesSettingsFormProps): React.ReactElement {
    const { toast } = useToast();
    const router = useRouter();
    const origin = useMeetingOrigin();
    const [user, setUser] = useAtom(userAtom);
    const [isSubmitting, setIsSubmitting] = useState(false);

    // Get all available modules from features
    const availableModules: ModuleInfo[] = modules.filter(
        ({ handle }) =>
            (!planEvent || handle === "events") &&
            (handle === "repository" ? showRepository : !hiddenPublicModuleHandles.includes(handle)),
    );

    const form = useForm({
        defaultValues: { _id: circle._id, enabledModules: circle.enabledModules || ["general", "settings"] },
    });

    const enabledModules = form.watch("enabledModules");

    const handleToggle = (moduleHandle: string, enabled: boolean) => {
        let updatedModules = [...enabledModules];

        if (enabled && !updatedModules.includes(moduleHandle)) {
            updatedModules.push(moduleHandle);
        } else if (!enabled) {
            updatedModules = updatedModules.filter((m) => m !== moduleHandle);
        }

        form.setValue("enabledModules", updatedModules);
    };

    const onSubmit = async (data: { _id: string; enabledModules: string[] }) => {
        setIsSubmitting(true);
        try {
            const changes = availableModules.flatMap(({ handle, readOnly }) => {
                const enabled = data.enabledModules.includes(handle);
                const wasEnabled = form.formState.defaultValues?.enabledModules?.includes(handle) ?? false;
                return !readOnly && enabled !== wasEnabled ? [{ handle, enabled }] : [];
            });
            const result = await savePages({ circleId: data._id, changes, planEvent });
            if (result.success) {
                toast({ title: "Success", description: "Modules settings updated successfully" });
                let userData = await getUserPrivateAction();
                setUser(userData);
                if (planEvent && data.enabledModules.includes("events")) {
                    router.replace(planningPath(origin));
                } else {
                    form.reset(data);
                    router.refresh();
                }
            } else {
                toast({
                    title: "Error",
                    description: result.message || "Failed to update modules settings",
                    variant: "destructive",
                });
            }
        } catch (error) {
            toast({ title: "Error", description: "An unexpected error occurred", variant: "destructive" });
        } finally {
            setIsSubmitting(false);
        }
    };

    return (
        <Form {...form}>
            <form onSubmit={form.handleSubmit(onSubmit)} className="formatted space-y-6">
                <div className="space-y-4">
                    {availableModules.map((module) => (
                        <Card key={module.handle}>
                            <CardHeader className="pb-2">
                                <div className="flex items-center justify-between">
                                    <CardTitle className="text-lg">{module.name}</CardTitle>
                                    <Switch
                                        aria-label={module.name}
                                        checked={enabledModules.includes(module.handle)}
                                        onCheckedChange={(checked) => handleToggle(module.handle, checked)}
                                        disabled={
                                            (planEvent && (!form.formState.isReady || isSubmitting)) ||
                                            module.readOnly ||
                                            (module.handle === "funding" && (!user?.isAdmin || circle.circleType !== "circle"))
                                        }
                                        aria-readonly={
                                            module.readOnly ||
                                            (module.handle === "funding" && (!user?.isAdmin || circle.circleType !== "circle"))
                                        }
                                    />
                                </div>
                                <CardDescription>
                                    {module.description}
                                    {module.handle === "funding" ? (
                                        <span className="mt-1.5 block">
                                            MVP: circles only. Super Admins only.
                                        </span>
                                    ) : null}
                                </CardDescription>
                            </CardHeader>
                        </Card>
                    ))}
                </div>

                <Button type="submit" disabled={isSubmitting || (planEvent && !enabledModules.includes("events"))}>
                    {isSubmitting ? "Saving..." : planEvent ? "Spara och fortsätt" : "Save Changes"}
                </Button>
            </form>
        </Form>
    );
}
