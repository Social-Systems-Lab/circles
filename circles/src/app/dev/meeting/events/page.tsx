import { planPersonalEvent } from "@/lib/plan-personal-event";

export default function PersonalEventsShortcut() {
    return planPersonalEvent("/dev/meeting/events");
}
