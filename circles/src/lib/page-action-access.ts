// Next's server action client reads the server message only for an exact text/plain error.
export const PAGE_ACCESS_CHANGED = "Sidan är inte längre tillgänglig. Kontrollera din inloggning och åtkomst.";
export const PAGE_ACCESS_UNAVAILABLE = "Det gick inte att kontrollera åtkomsten. Försök igen.";

export function isPageAccessError(error: unknown): error is Error {
    return (
        error instanceof Error && (error.message === PAGE_ACCESS_CHANGED || error.message === PAGE_ACCESS_UNAVAILABLE)
    );
}
