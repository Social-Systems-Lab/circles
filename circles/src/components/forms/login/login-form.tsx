"use client";

import React, { useState } from "react";
import { useForm } from "react-hook-form";
import { zodResolver } from "@hookform/resolvers/zod";
import * as z from "zod";
import { Button } from "@/components/ui/button";
import { Form, FormControl, FormField, FormItem, FormLabel, FormMessage } from "@/components/ui/form";
import { Input } from "@/components/ui/input";
import { useToast } from "@/components/ui/use-toast";
import { useRouter, useSearchParams } from "next/navigation";
import Link from "next/link";
import { submitLoginFormAction } from "./actions"; // Import the action object
import { resolveLoginFormDestination } from "./login-navigation";
import { useAtom } from "jotai";
import { authInfoAtom, userAtom } from "@/lib/data/atoms";

// Zod schema based on loginFormSchema
const loginValidationSchema = z.object({
    email: z.string().email("Invalid email address"),
    password: z.string().min(1, "Password is required"), // Basic check, server handles actual auth
});

type LoginFormData = z.infer<typeof loginValidationSchema>;

export function LoginForm(): React.ReactElement {
    const { toast } = useToast();
    const router = useRouter();
    const [isSubmitting, setIsSubmitting] = useState(false);
    const [, setUser] = useAtom(userAtom);
    const [, setAuthInfo] = useAtom(authInfoAtom);
    const searchParams = useSearchParams();

    const form = useForm<LoginFormData>({
        resolver: zodResolver(loginValidationSchema),
        defaultValues: {
            email: "",
            password: "",
        },
    });

    const onSubmit = async (data: LoginFormData) => {
        setIsSubmitting(true);
        try {
            // Call the onSubmit method from the imported action object
            const result = await submitLoginFormAction({
                ...data,
                redirectTo: searchParams?.get("redirectTo") ?? null,
            });
            if (result.success) {
                toast({
                    title: "Login Successful",
                    description: "Welcome back!",
                });

                // set logged in user and authenticate status
                setUser(result.data.user);
                setAuthInfo((prev) => ({ ...prev, authStatus: "authenticated" }));

                // The server validates the explicit return URL and decides whether
                // unfinished resumable onboarding should take precedence.
                const redirectUrl = resolveLoginFormDestination(result);

                // Use a full navigation after login so the next server-rendered page
                // sees the freshly-set auth cookie/session.
                window.location.assign(redirectUrl);
            } else {
                toast({
                    title: "Login Failed",
                    description: result.message || "Invalid email or password.",
                    variant: "destructive",
                });
            }
        } catch (error) {
            toast({
                title: "Error",
                description: error instanceof Error ? error.message : "An unexpected error occurred.",
                variant: "destructive",
            });
        } finally {
            setIsSubmitting(false);
        }
    };

    return (
        <Form {...form}>
            <form
                method="post"
                action="/login"
                onSubmit={form.handleSubmit(onSubmit)}
                className="formatted mb-4 w-full space-y-6 md:min-w-[400px]"
            >
                <h2 className="text-center text-2xl font-semibold">Login</h2>
                <p className="text-center text-sm text-muted-foreground">Enter your email and password to log in.</p>

                <FormField
                    control={form.control}
                    name="email"
                    render={({ field }) => (
                        <FormItem>
                            <FormLabel>Email</FormLabel>
                            <FormControl>
                                <Input type="email" placeholder="you@example.com" {...field} autoComplete="email" />
                            </FormControl>
                            <FormMessage />
                        </FormItem>
                    )}
                />
                <FormField
                    control={form.control}
                    name="password"
                    render={({ field }) => (
                        <FormItem>
                            <FormLabel>Password</FormLabel>
                            <FormControl>
                                <Input
                                    type="password"
                                    placeholder="Enter your password"
                                    {...field}
                                    autoComplete="current-password"
                                />
                            </FormControl>
                            <FormMessage />
                        </FormItem>
                    )}
                />

                <div className="flex justify-end">
                    <Button
                        asChild
                        variant="outline"
                        size="sm"
                        className="border-orange-600 text-orange-700 hover:border-orange-700 hover:bg-orange-50 hover:text-orange-800 focus-visible:ring-orange-700"
                    >
                        <Link href="/forgot-password">Reset password</Link>
                    </Button>
                </div>

                <Button type="submit" disabled={isSubmitting} className="w-full">
                    {isSubmitting ? "Logging in..." : "Log in"}
                </Button>

                <div className="text-center text-sm text-muted-foreground">
                    Don&#39;t have an account?{" "}
                    <Link href="/signup" className="underline hover:text-primary">
                        Sign up here
                    </Link>
                </div>
            </form>
        </Form>
    );
}
