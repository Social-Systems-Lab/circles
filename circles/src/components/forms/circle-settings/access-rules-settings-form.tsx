"use client";

import React from "react";
import { Button } from "@/components/ui/button";
import { Form } from "@/components/ui/form";
import { useToast } from "@/components/ui/use-toast";
import type { Circle, UserGroup } from "@/models/models";
import { useRouter } from "next/navigation";
import { useState } from "react";
import { useForm, Controller, Control } from "react-hook-form";
import { saveAccessRules } from "@/app/circles/[handle]/settings/access-rules/actions";
import { DynamicAccessRulesField } from "@/components/forms/dynamic-field";

import { accessRuleSelection, type AccessRulesPatch } from "@/lib/data/repository-rules";

type AccessRulesFormData = {
    _id: string;
    accessRules: AccessRulesPatch;
    userGroups: UserGroup[];
    enabledModules: string[];
};

interface AccessRulesSettingsFormProps {
    circle: Circle;
}

export function AccessRulesSettingsForm({ circle }: AccessRulesSettingsFormProps): React.ReactElement {
    const { toast } = useToast();
    const router = useRouter();
    const [isSubmitting, setIsSubmitting] = useState(false);
    const [conflict, setConflict] = useState<string>();
    const [version, setVersion] = useState(circle.accessSettingsVersion ?? null);
    const [baseline, setBaseline] = useState(circle.accessRules ?? {});

    const form = useForm<AccessRulesFormData>({
        defaultValues: {
            _id: circle._id?.toString(),
            accessRules: circle.accessRules || {},
            userGroups: circle.userGroups || [],
            enabledModules: circle.enabledModules || [],
        },
    });

    const onSubmit = async (data: AccessRulesFormData) => {
        setIsSubmitting(true);
        try {
            const accessRules: AccessRulesPatch = {};
            for (const [module, rules] of Object.entries(data.accessRules)) {
                for (const [rule, groups] of Object.entries(rules)) {
                    const prior = accessRuleSelection(module, rule, baseline, data.userGroups);
                    if (prior.length === groups.length && groups.every((group) => prior.includes(group))) continue;
                    (accessRules[module] ??= {})[rule] = groups;
                }
            }
            const result = await saveAccessRules({ _id: data._id, version, accessRules });

            if (result.success) {
                if (result.version) setVersion(result.version);
                const saved = structuredClone(baseline);
                for (const [module, rules] of Object.entries(accessRules)) {
                    Object.assign((saved[module] ??= {}), rules);
                }
                setBaseline(saved);
                form.reset({ ...data, accessRules: saved });
                toast({ title: "Access Rules", description: result.message });
                router.refresh();
            } else if (result.conflict) {
                setConflict(result.message ?? "Reload settings before saving again.");
            } else {
                toast({
                    title: "Error",
                    description: result.message || "Failed to update access rules",
                    variant: "destructive",
                });
            }
        } catch (error) {
            toast({
                title: "Error",
                description: "An unexpected error occurred",
                variant: "destructive",
            });
        } finally {
            setIsSubmitting(false);
        }
    };

    return (
        <Form {...form}>
            <form onSubmit={form.handleSubmit(onSubmit)} className="formatted space-y-6">
                <fieldset disabled={isSubmitting || !!conflict} className="min-w-0 space-y-6">
                    <Controller
                        name="accessRules"
                        control={form.control}
                        render={({ field }) => (
                            <DynamicAccessRulesField
                                field={{
                                    name: "accessRules",
                                    type: "access-rules",
                                    label: "Access Rules",
                                }}
                                formField={field}
                                control={form.control as unknown as Control}
                            />
                        )}
                    />

                    <Button type="submit" disabled={isSubmitting}>
                        {isSubmitting ? "Saving..." : "Save Changes"}
                    </Button>
                </fieldset>
                {conflict && (
                    <div role="alert" className="space-y-2">
                        <p>{conflict}</p>
                        <Button type="button" variant="outline" onClick={() => window.location.reload()}>
                            Reload settings
                        </Button>
                    </div>
                )}
            </form>
        </Form>
    );
}
