// layout.tsx - global app layout with the main navigation bar
import { ReactScan } from "../components/utils/react-scan";
import { Wix_Madefor_Display, Libre_Franklin, Bebas_Neue } from "next/font/google";
import "@app/globals.css";
import { Toaster } from "@/components/ui/toaster";
import { Provider } from "jotai";
import { Authenticator } from "@/components/auth/authenticator";
import GlobalNav from "@/components/layout/global-nav";
import { ProfileMenu } from "@/components/layout/profile-menu";
import "mapbox-gl/dist/mapbox-gl.css";
import ImageGallery from "@/components/layout/image-gallery";
import Onboarding from "@/components/onboarding/onboarding";
import Script from "next/script";
import { ChatRoomListProvider } from "@/components/modules/chat/chat-room-list-provider";
import { getServerSettings } from "@/lib/data/server-settings";
import { SidePanel } from "@/components/layout/side-panel";
import { Metadata, Viewport } from "next";
import { getDefaultCircle } from "@/lib/data/circle";
import { MapboxInitializer } from "@/components/map/map-initializer";
import { FeedPostDialog } from "@/components/global-create/feed-post-dialog"; // Import FeedPostDialog
import { MobileInstallBanner } from "@/components/pwa/mobile-install-banner";
import { configuredMeetingOrigin } from "@/lib/event-meeting";
import { LocalMeetingProvider } from "@/components/modules/events/use-event-join";
import { MeetingInvitationFeed } from "@/components/modules/events/meeting-invitations";
import Meeting from "./dev/meeting/meeting";
import { PwaLifecycle } from "@/components/pwa/pwa-lifecycle";
import { NativeAppBridge } from "@/components/mobile/native-app-bridge";
import { NativePushManager } from "@/components/mobile/native-push-manager";

// Disable caching for this layout to prevent the "hard refresh bug"
export const dynamic = "force-dynamic";
export const fetchCache = "force-no-store";
export const revalidate = 0;
export const viewport: Viewport = {
    themeColor: "#346f4c",
};
const enableReactScan = false;

const wix = Wix_Madefor_Display({ subsets: ["latin"], variable: "--font-wix-display" });
const libre = Libre_Franklin({ subsets: ["latin"], variable: "--font-libre-franklin" });

const bebasNeue = Bebas_Neue({
    weight: "400",
    subsets: ["latin"],
    variable: "--font-bebas-neue",
});

type RootLayoutProps = {
    children: React.ReactNode;
};

const RootLayout = async ({ children }: RootLayoutProps) => {
    // The local meeting server only serves /dev/meeting. Keep observers outside
    // authentication, push, chat, user data and the service worker lifecycle.
    if (process.env.NODE_ENV === "development" && process.env.KAMOONI_MAP_MEETING === "1") {
        return (
            <html lang="sv" className={`${wix.variable} ${libre.variable}`}>
                <body>
                    <Provider>{children}</Provider>
                </body>
            </html>
        );
    }
    let serverConfig = await getServerSettings();
    const meetingOrigin = configuredMeetingOrigin(process.env);
    const meetingSite = !!meetingOrigin;

    return (
        <Provider>
            <html lang="en" className={`${wix.variable} ${libre.variable} ${bebasNeue.variable}`}>
                {process.env.NODE_ENV === "development" && enableReactScan && <ReactScan />}
                <head>
                    <meta name="app-version" content={process.env.version} />
                </head>
                <body suppressHydrationWarning>
                    <LocalMeetingProvider value={meetingOrigin}><ChatRoomListProvider>
                        <main className="relative flex flex-col md:flex-row">
                            <GlobalNav />
                            <ProfileMenu />
                            <div className="relative flex w-full flex-row overflow-hidden">
                                <SidePanel />
                                <div className="relative min-h-[calc(100%-72px)] w-full overflow-x-hidden bg-[#fbfbfb] md:min-h-screen">
                                    {children}
                                </div>
                            </div>
                            <Toaster />
                            {meetingSite && <Meeting siteMode mapboxKey={serverConfig.mapboxKey ?? ""} />}
                            {meetingSite && <MeetingInvitationFeed />}
                            <Authenticator />
                            <PwaLifecycle />
                            <NativeAppBridge />
                            <NativePushManager />
                            <MobileInstallBanner />
                            <ImageGallery />
                            <Onboarding />
                            <MapboxInitializer mapboxKey={serverConfig.mapboxKey} />
                            <FeedPostDialog /> {/* Add FeedPostDialog here */}
                        </main>
                    </ChatRoomListProvider></LocalMeetingProvider>
                    <Script id="native-theme-init" strategy="beforeInteractive">
                        {`
                        (function() {
                            try {
                                if (!/KamooniAndroidApp\\//i.test(navigator.userAgent || "")) return;
                                var root = document.documentElement;
                                root.classList.add("kamooni-native-app");
                                var pref = localStorage.getItem("kamooni_native_theme_preference_v1");
                                var isDark = pref === "dark" || (pref !== "light" && window.matchMedia && window.matchMedia("(prefers-color-scheme: dark)").matches);
                                root.classList.toggle("kamooni-native-dark", isDark);
                                root.classList.toggle("dark", isDark);
                                root.style.colorScheme = isDark ? "dark" : "light";
                            } catch (e) {}
                        })();
                        `}
                    </Script>
                    <Script id="version-check">
                        {`
                        (function() {
                            try {
                                const currentVersion = "${process.env.version}";
                                const storedVersion = localStorage.getItem('app_version');
                                
                                if (storedVersion && storedVersion !== currentVersion) {
                                    // Version changed - clear caches
                                    localStorage.setItem('app_version', currentVersion);
                                    
                                    // Only reload if not a fresh page load (prevents infinite reloads)
                                    if (performance.navigation && performance.navigation.type !== 1) {
                                        window.location.reload(true);
                                    }
                                } else if (!storedVersion) {
                                    // First time - set version
                                    localStorage.setItem('app_version', currentVersion);
                                }
                            } catch (e) {
                                console.error('Version check error:', e);
                            }
                        })();
                        `}
                    </Script>
                </body>
            </html>
        </Provider>
    );
};

export async function generateMetadata(): Promise<Metadata> {
    if (process.env.NODE_ENV === "development" && process.env.KAMOONI_MAP_MEETING === "1") {
        return { title: "Kartmöte · Kamooni", robots: "noindex" };
    }
    // get circle from database
    let circle = await getDefaultCircle();
    let title = circle.name;
    let description = circle.description ?? "Connect. Collaborate. Create Change.";
    let icon = circle.picture?.url ?? "/images/default-picture.png";

    return {
        title: title,
        description: description,
        manifest: "/manifest.webmanifest",
        appleWebApp: {
            capable: true,
            title: "Kamooni",
            statusBarStyle: "default",
        },
        icons: {
            icon: [icon],
            apple: "/icons/apple-180.png",
        },
    };
}

export default RootLayout;
