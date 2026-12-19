import type { Circle } from "@/models/models";
import { getParticipationReadiness, getProfileCompletionRequirements } from "@/lib/profile-completion";

export type ProfileCompletionStepId = "email" | "profile-image" | "about" | "rules";

export type ProfileCompletionChecklistItem = {
    id: ProfileCompletionStepId;
    label: string;
    completedLabel: string;
    description: string;
    complete: boolean;
    actionLabel: string;
    requiredForParticipation: boolean;
};

export type ProfileCompletionChecklistState = {
    items: ProfileCompletionChecklistItem[];
    complete: boolean;
    participationReady: boolean;
};

export const getProfileCompletionChecklistState = (
    profile?: Partial<Circle> | null,
): ProfileCompletionChecklistState => {
    const requirements = getProfileCompletionRequirements(profile);
    const participation = getParticipationReadiness(profile);

    return {
        complete: participation.ready,
        participationReady: participation.ready,
        items: [
            {
                id: "email",
                label: "Verify your email",
                completedLabel: "Email verified",
                description: "Follow the link in your inbox or request a new one in Account Settings.",
                complete: participation.requirements["verified-email"],
                actionLabel: "Account settings",
                requiredForParticipation: true,
            },
            {
                id: "profile-image",
                label: "Add a profile photo (optional)",
                completedLabel: "Profile photo added",
                description:
                    "Optional for participation. A genuine profile photo and a selected location help your profile appear in map discovery.",
                complete: requirements.hasRealProfileImage,
                actionLabel: "Add photo",
                requiredForParticipation: false,
            },
            {
                id: "about",
                label: "Introduce yourself",
                completedLabel: "Introduction added",
                description: "Tell people what brings you to Kamooni. A sentence is enough.",
                complete: participation.requirements.introduction,
                actionLabel: "Write introduction",
                requiredForParticipation: true,
            },
            {
                id: "rules",
                label: "Review the Kamooni rules",
                completedLabel: "Rules accepted",
                description: "Read and accept the guidelines for taking part in our community.",
                complete: participation.requirements["community-guidelines"],
                actionLabel: "Review rules",
                requiredForParticipation: true,
            },
        ],
    };
};
