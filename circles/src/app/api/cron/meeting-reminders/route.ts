import { sendMeetingReminders } from "@/lib/data/meeting-reminders";

export async function GET(request: Request) {
    const secret = process.env.CRON_SECRET;
    if (!secret || request.headers.get("authorization") !== "Bearer " + secret)
        return new Response(null, { status: 401 });
    const result = await sendMeetingReminders();
    return Response.json(result, { status: result.failed ? 502 : 200 });
}
