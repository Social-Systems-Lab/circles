"use client";

import React, { useEffect, useMemo, useState, useTransition } from "react";
import { useRouter } from "next/navigation";
import { useAtom } from "jotai";
import { ArrowLeft, MessageSquare, Search, Send, Share2, X } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import { Label } from "@/components/ui/label";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { useToast } from "@/components/ui/use-toast";
import { userAtom } from "@/lib/data/atoms";
import { useChatRoomList } from "@/components/modules/chat/chat-room-list-provider";
import { sendComposedMessageAction } from "@/components/modules/chat/actions";
import { createPostAction } from "@/components/modules/feeds/actions";
import { CircleSelector } from "@/components/global-create/circle-selector";
import type { CreatableItemDetail } from "@/components/global-create/global-create-dialog-content";
import type { Circle } from "@/models/models";
import { triggerNativeHaptic } from "@/lib/mobile/native-bridge";
import {
    base64ImageToFile,
    clearPendingNativeShare,
    fetchPendingNativeShare,
    getPendingClientShare,
    normalizeSharedContent,
} from "@/lib/mobile/native-share";

const POST_ITEM_TYPE: CreatableItemDetail = {
    key: "post",
    title: "Post",
    description: "Share an update or link.",
    moduleHandle: "feed",
    createFeatureHandle: "post",
};

type ShareComposerProps = {
    initialTitle?: string;
    initialText?: string;
    initialUrl?: string;
};

export function ShareComposer({ initialTitle = "", initialText = "", initialUrl = "" }: ShareComposerProps) {
    const router = useRouter();
    const { toast } = useToast();
    const [user] = useAtom(userAtom);
    const { rooms } = useChatRoomList();
    const [isPending, startTransition] = useTransition();

    const initialNormalized = useMemo(
        () => normalizeSharedContent({ title: initialTitle, text: initialText, url: initialUrl }),
        [initialTitle, initialText, initialUrl],
    );

    const [title, setTitle] = useState(initialNormalized.title);
    const [body, setBody] = useState(initialNormalized.body);
    const [imageFile, setImageFile] = useState<File | null>(null);
    const [imagePreviewUrl, setImagePreviewUrl] = useState<string | null>(null);
    const [selectedCircle, setSelectedCircle] = useState<Circle | null>(null);
    const [selectedRoomId, setSelectedRoomId] = useState<string>("");
    const [roomSearch, setRoomSearch] = useState("");
    const [isHydratingNative, setIsHydratingNative] = useState(true);

    // Load shared text/links/image from Capacitor ShareBridge (cold or warm share).
    useEffect(() => {
        let cancelled = false;
        let activeObjectUrl: string | null = null;

        const hydrate = async () => {
            const payload = getPendingClientShare() ?? (await fetchPendingNativeShare());
            if (cancelled) {
                return;
            }
            if (payload) {
                const normalized = normalizeSharedContent({
                    title: payload.title ?? initialTitle,
                    text: payload.text ?? initialText,
                    url: payload.url ?? initialUrl,
                });
                if (normalized.title) setTitle(normalized.title);
                if (normalized.body) setBody(normalized.body);

                const file = base64ImageToFile(payload.image);
                if (file) {
                    activeObjectUrl = URL.createObjectURL(file);
                    setImageFile(file);
                    setImagePreviewUrl(activeObjectUrl);
                }
            }
            setIsHydratingNative(false);
        };

        void hydrate();

        return () => {
            cancelled = true;
            if (activeObjectUrl) {
                URL.revokeObjectURL(activeObjectUrl);
            }
        };
    }, [initialTitle, initialText, initialUrl]);

    const filteredRooms = useMemo(() => {
        const term = roomSearch.trim().toLowerCase();
        return rooms
            .filter((room) => {
                const roomId = String(room.matrixRoomId || room._id || "");
                if (!roomId) return false;
                if (!term) return true;
                return (
                    (room.name || "").toLowerCase().includes(term) ||
                    (room.circle?.name || "").toLowerCase().includes(term)
                );
            })
            .slice(0, 30);
    }, [rooms, roomSearch]);

    const removeImage = () => {
        if (imagePreviewUrl) {
            URL.revokeObjectURL(imagePreviewUrl);
        }
        setImageFile(null);
        setImagePreviewUrl(null);
    };

    const handleCancel = async () => {
        await clearPendingNativeShare();
        router.push("/foryou");
    };

    const handleSendToChat = () => {
        if (!selectedRoomId) {
            toast({ title: "Choose a chat conversation first.", variant: "destructive" });
            return;
        }
        if (!body.trim() && !imageFile) {
            toast({ title: "Add a message or image to share.", variant: "destructive" });
            return;
        }

        const formData = new FormData();
        formData.append("roomId", selectedRoomId);
        formData.append("body", body.trim());
        if (imageFile) {
            formData.append("files", imageFile);
        }

        startTransition(async () => {
            const result = await sendComposedMessageAction(formData);
            if (!result.success) {
                toast({
                    title: result.message || "Could not send shared message.",
                    variant: "destructive",
                });
                return;
            }
            await clearPendingNativeShare();
            await triggerNativeHaptic("medium");
            toast({ title: "Shared to chat." });
            router.push("/chat");
        });
    };

    const handlePublishPost = () => {
        const targetCircleId = selectedCircle?._id || user?._id;
        if (!targetCircleId) {
            toast({ title: "Choose a circle to post in.", variant: "destructive" });
            return;
        }
        const finalTitle = title.trim() || "Shared update";
        if (!body.trim() && !imageFile) {
            toast({ title: "Add text or an image to publish.", variant: "destructive" });
            return;
        }

        const formData = new FormData();
        formData.append("circleId", String(targetCircleId));
        formData.append("title", finalTitle);
        formData.append("content", body.trim());
        if (imageFile) {
            formData.append("media", imageFile);
        }

        startTransition(async () => {
            const result = await createPostAction(formData);
            if (!result.success) {
                toast({
                    title: result.message || "Could not publish shared post.",
                    variant: "destructive",
                });
                return;
            }
            await clearPendingNativeShare();
            await triggerNativeHaptic("medium");
            toast({ title: "Post published." });
            router.push("/foryou");
        });
    };

    return (
        <div className="mx-auto flex min-h-screen w-full max-w-xl flex-col px-4 pb-24 pt-16">
            <div className="mb-4 flex items-center gap-2">
                <Button
                    type="button"
                    variant="ghost"
                    size="icon"
                    onClick={() => void handleCancel()}
                    aria-label="Cancel share"
                >
                    <ArrowLeft className="h-5 w-5" />
                </Button>
                <div className="flex items-center gap-2">
                    <Share2 className="h-5 w-5 text-[#346f4c]" aria-hidden="true" />
                    <h1 className="text-xl font-semibold tracking-tight">Share to Kamooni</h1>
                </div>
            </div>

            <Card>
                <CardHeader className="pb-4">
                    <CardTitle className="text-lg">Choose where to share</CardTitle>
                    <CardDescription>
                        {isHydratingNative
                            ? "Loading shared content..."
                            : "Send to a chat conversation or publish as a post in your feed or a circle."}
                    </CardDescription>
                </CardHeader>
                <CardContent className="space-y-4">
                    {imagePreviewUrl && (
                        <div className="relative overflow-hidden rounded-xl border border-border bg-muted/40">
                            <img
                                src={imagePreviewUrl}
                                alt="Shared attachment preview"
                                className="max-h-60 w-full object-contain"
                            />
                            <button
                                type="button"
                                onClick={removeImage}
                                className="absolute right-2 top-2 rounded-full bg-black/70 p-1.5 text-white hover:bg-black"
                                aria-label="Remove shared image"
                            >
                                <X className="h-4 w-4" />
                            </button>
                        </div>
                    )}

                    <Tabs defaultValue="chat" className="w-full">
                        <TabsList className="grid w-full grid-cols-2">
                            <TabsTrigger value="chat" className="gap-1.5">
                                <MessageSquare className="h-4 w-4" aria-hidden="true" />
                                Send to Chat
                            </TabsTrigger>
                            <TabsTrigger value="post" className="gap-1.5">
                                <Share2 className="h-4 w-4" aria-hidden="true" />
                                Publish Post
                            </TabsTrigger>
                        </TabsList>

                        <TabsContent value="chat" className="mt-4 space-y-4">
                            <div className="space-y-2">
                                <Label htmlFor="share-chat-body">Message</Label>
                                <Textarea
                                    id="share-chat-body"
                                    rows={4}
                                    value={body}
                                    onChange={(e) => setBody(e.target.value)}
                                    placeholder="Add a message..."
                                />
                            </div>

                            <div className="space-y-2">
                                <Label htmlFor="share-chat-search">Select conversation</Label>
                                <div className="relative">
                                    <Search
                                        className="pointer-events-none absolute left-3 top-2.5 h-4 w-4 text-muted-foreground"
                                        aria-hidden="true"
                                    />
                                    <Input
                                        id="share-chat-search"
                                        className="pl-9"
                                        placeholder="Search chats..."
                                        value={roomSearch}
                                        onChange={(e) => setRoomSearch(e.target.value)}
                                    />
                                </div>
                                <div className="max-h-56 space-y-1 overflow-y-auto rounded-lg border border-border p-1">
                                    {filteredRooms.length === 0 ? (
                                        <p className="px-3 py-4 text-center text-sm text-muted-foreground">
                                            No conversations found.
                                        </p>
                                    ) : (
                                        filteredRooms.map((room) => {
                                            const roomId = String(room.matrixRoomId || room._id || "");
                                            const active = selectedRoomId === roomId;
                                            return (
                                                <button
                                                    key={roomId}
                                                    type="button"
                                                    onClick={() => setSelectedRoomId(roomId)}
                                                    className={`flex w-full items-center justify-between rounded-md px-3 py-2.5 text-left text-sm transition-colors ${
                                                        active
                                                            ? "bg-[#346f4c] font-medium text-white"
                                                            : "hover:bg-accent"
                                                    }`}
                                                >
                                                    <span className="truncate">{room.name || "Conversation"}</span>
                                                    {room.isDirect ? (
                                                        <span
                                                            className={`text-[11px] ${
                                                                active ? "text-white/80" : "text-muted-foreground"
                                                            }`}
                                                        >
                                                            DM
                                                        </span>
                                                    ) : null}
                                                </button>
                                            );
                                        })
                                    )}
                                </div>
                            </div>

                            <div className="flex gap-2">
                                <Button
                                    type="button"
                                    className="flex-1 bg-[#346f4c] text-white hover:bg-[#28573b]"
                                    onClick={handleSendToChat}
                                    disabled={isPending || !selectedRoomId}
                                >
                                    <Send className="mr-1.5 h-4 w-4" aria-hidden="true" />
                                    {isPending ? "Sending..." : "Send"}
                                </Button>
                                <Button
                                    type="button"
                                    variant="outline"
                                    onClick={() => void handleCancel()}
                                    disabled={isPending}
                                >
                                    Cancel
                                </Button>
                            </div>
                        </TabsContent>

                        <TabsContent value="post" className="mt-4 space-y-4">
                            <CircleSelector
                                itemType={POST_ITEM_TYPE}
                                onCircleSelected={setSelectedCircle}
                                initialSelectedCircleId={user?._id ? String(user._id) : undefined}
                                showLabel={true}
                            />

                            <div className="space-y-2">
                                <Label htmlFor="share-post-title">Title</Label>
                                <Input
                                    id="share-post-title"
                                    value={title}
                                    onChange={(e) => setTitle(e.target.value)}
                                    placeholder="Give your post a title"
                                />
                            </div>

                            <div className="space-y-2">
                                <Label htmlFor="share-post-body">Content</Label>
                                <Textarea
                                    id="share-post-body"
                                    rows={5}
                                    value={body}
                                    onChange={(e) => setBody(e.target.value)}
                                    placeholder="Write something about what you're sharing..."
                                />
                            </div>

                            <div className="flex gap-2">
                                <Button
                                    type="button"
                                    className="flex-1 bg-[#346f4c] text-white hover:bg-[#28573b]"
                                    onClick={handlePublishPost}
                                    disabled={isPending}
                                >
                                    {isPending ? "Publishing..." : "Publish Post"}
                                </Button>
                                <Button
                                    type="button"
                                    variant="outline"
                                    onClick={() => void handleCancel()}
                                    disabled={isPending}
                                >
                                    Cancel
                                </Button>
                            </div>
                        </TabsContent>
                    </Tabs>
                </CardContent>
            </Card>
        </div>
    );
}
