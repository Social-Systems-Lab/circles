import { createRepositoryMaintenanceHandler } from "./handler";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export const POST = createRepositoryMaintenanceHandler(
    () => ({ secret: process.env.CRON_SECRET, enabled: process.env.REPOSITORY_MAINTENANCE_ENABLED }),
    async () => (await import("@/lib/data/repository-maintenance")).runRepositoryMaintenance(),
);
