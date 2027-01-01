import type { Feature, UserGroup } from "@/models/models";
import { defaultUserGroups, features } from "./constants";

type RepositoryRule = keyof typeof features.repository;
export type AccessRulesPatch = Record<string, Record<string, string[]>>;

const builtInHandles = defaultUserGroups.map(({ handle }) => handle);

export function repositoryGroupsForMatrix(groups: readonly UserGroup[]): UserGroup[] {
    return [
        ...defaultUserGroups.map((builtIn) => groups.find(({ handle }) => handle === builtIn.handle) ?? builtIn),
        ...groups.filter(({ handle }) => handle !== "everyone" && !builtInHandles.includes(handle)),
    ];
}

export function repositoryRuleGroups(
    rule: RepositoryRule,
    rules: Record<string, string[]> | undefined,
    groupHandles: readonly string[],
): string[] {
    const eligible = [...builtInHandles, ...groupHandles.filter((group) => group !== "everyone")];
    const configured = rules && Object.hasOwn(rules, rule) ? rules[rule] : undefined;
    const allowed =
        configured === undefined
            ? (features.repository[rule].defaultUserGroups ?? eligible)
            : Array.isArray(configured)
              ? configured
              : [];
    return [...new Set(["admins", ...allowed.filter((group) => eligible.includes(group))])];
}

export function accessRuleSelection(
    module: string,
    rule: string,
    accessRules: AccessRulesPatch | undefined,
    groups: readonly UserGroup[],
): string[] {
    if (module === "repository") {
        return repositoryRuleGroups(
            rule as RepositoryRule,
            accessRules?.repository,
            groups.map(({ handle }) => handle),
        );
    }
    const definition: Record<string, Feature> = features[module as keyof typeof features];
    return accessRules?.[module]?.[rule] ?? definition?.[rule]?.defaultUserGroups ?? [];
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
    if (!value || typeof value !== "object") return false;
    const prototype = Object.getPrototypeOf(value);
    return prototype === Object.prototype || prototype === null;
}

export function validateAccessRules(value: unknown, groups: readonly UserGroup[]): AccessRulesPatch {
    if (!isPlainRecord(value)) throw new Error("Invalid Access Rules submission.");
    const handles = new Set(repositoryGroupsForMatrix(groups).map(({ handle }) => handle));
    const patch: AccessRulesPatch = {};
    for (const [module, rules] of Object.entries(value)) {
        if (!Object.hasOwn(features, module) || !isPlainRecord(rules)) {
            throw new Error("Invalid Access Rules module.");
        }
        const definition = features[module as keyof typeof features];
        for (const [rule, selection] of Object.entries(rules)) {
            if (!Object.hasOwn(definition, rule) || !Array.isArray(selection)) {
                throw new Error("Invalid Access Rules permission.");
            }
            for (const group of selection) {
                if (
                    typeof group !== "string" ||
                    (!handles.has(group) && !(group === "everyone" && module !== "repository"))
                ) {
                    throw new Error("Access Rules must use known circle user groups.");
                }
            }
            if (new Set(selection).size !== selection.length) throw new Error("Access Rules contain repeated groups.");
            (patch[module] ??= {})[rule] =
                module === "repository"
                    ? repositoryRuleGroups(rule as RepositoryRule, { [rule]: selection }, [...handles])
                    : selection;
        }
    }
    return patch;
}
