import { redirect } from "next/navigation";

export default function ServerSettingsPage() {
    redirect("/admin?tab=server-settings");
}
