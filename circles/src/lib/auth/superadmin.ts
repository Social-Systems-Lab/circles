import { getAuthenticatedUserDid } from "@/lib/auth/auth";
import { Circles } from "@/lib/data/db";
import type { Circle } from "@/models/models";
import type { Filter } from "mongodb";

// Aggregation equality compares the whole field value. A scalar query alone also matches array elements.
export const platformAdminAccountFilter: Filter<Circle> = {
    $expr: { $and: [{ $eq: ["$circleType", "user"] }, { $eq: ["$isAdmin", true] }] },
};

export function isPlatformAdminAccount(account: Pick<Circle, "circleType" | "isAdmin"> | null | undefined): boolean {
    return account?.circleType === "user" && account.isAdmin === true;
}

export async function isSuperAdminDid(userDid: string | undefined): Promise<boolean> {
    if (!userDid) return false;
    const user = await Circles.findOne(
        { did: userDid, ...platformAdminAccountFilter },
        { projection: { circleType: 1, isAdmin: 1 } },
    );
    return isPlatformAdminAccount(user);
}

export async function requireSuperAdmin(): Promise<string> {
    const userDid = await getAuthenticatedUserDid();
    if (!(await isSuperAdminDid(userDid))) {
        throw new Error("Unauthorized: superadmin access required.");
    }
    return userDid!;
}
