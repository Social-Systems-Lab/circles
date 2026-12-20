import { redirect } from "next/navigation";
import { getAuthenticatedUserDid } from "@/lib/auth/auth";
import { ShareComposer } from "@/components/mobile/share-composer";

export const dynamic = "force-dynamic";

type SharePageProps = {
    searchParams: Promise<{ [key: string]: string | string[] | undefined }>;
};

function firstParam(value: string | string[] | undefined): string {
    if (typeof value === "string") {
        return value;
    }
    if (Array.isArray(value) && typeof value[0] === "string") {
        return value[0];
    }
    return "";
}

export default async function SharePage(props: SharePageProps) {
    const userDid = await getAuthenticatedUserDid();
    if (!userDid) {
        redirect("/login?redirectTo=/share");
    }

    const searchParams = await props.searchParams;
    return (
        <ShareComposer
            initialTitle={firstParam(searchParams?.title)}
            initialText={firstParam(searchParams?.text)}
            initialUrl={firstParam(searchParams?.url)}
        />
    );
}
