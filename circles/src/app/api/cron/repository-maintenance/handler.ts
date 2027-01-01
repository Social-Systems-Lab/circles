export function createRepositoryMaintenanceHandler(
    configuration: () => { secret?: string; enabled?: string },
    run: () => Promise<unknown>,
) {
    const response = (body: unknown, status = 200) =>
        Response.json(body, { status, headers: { "Cache-Control": "no-store" } });

    return async (request: Request) => {
        const { secret, enabled } = configuration();
        if (!secret || request.headers.get("authorization") !== `Bearer ${secret}`) {
            return response({ error: "Unauthorized" }, 401);
        }
        if (enabled !== "true") return response({ status: "disabled" });
        try {
            return response({ status: "completed", result: await run() });
        } catch {
            console.error("Repository maintenance could not complete its batch.");
            return response({ status: "retry" }, 503);
        }
    };
}
