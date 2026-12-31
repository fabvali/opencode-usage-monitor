/**
 * Google AI Plan (Google AI Ultra / Pro): the pooled monthly allowance of each OpenCode
 * `google-ai-plan` OAuth sign-in (`GET https://generativelanguage.googleapis.com/v1alpha:getUsagePerUserQuota`).
 * A sign-in OpenCode could not return shows as its own error. OpenCode alone refreshes the OAuth tokens.
 */
import { sanitizeSingleLineDisplaySnippet } from "../lib/display-sanitize.js";
import { clampPercent } from "../lib/format-utils.js";
import { errorWords, failureFacts, requestJson } from "../lib/http.js";
import { isRecord, nonEmptyString } from "../lib/json-guards.js";
import { readCredentialRows, readOAuthLogin } from "../lib/opencode-auth.js";
import { modelProviderMatchesRuntimeId } from "../lib/provider-model-matching.js";
import { deriveResolvedAuthIdentity, loginListIdentity, } from "../lib/resolved-auth-identity.js";
import { fetchEachLogin, fetchError, MONTHLY, quotaRow, } from "./contract.js";
const ID = "google-ai-plan";
const USAGE_URL = "https://generativelanguage.googleapis.com/v1alpha:getUsagePerUserQuota";
// Google attributes traffic by a plain <harness>/<semver> User-Agent.
const USER_AGENT = "opencode/0.0.0";
function isoOrUndefined(value) {
    const raw = nonEmptyString(value);
    if (!raw)
        return undefined;
    const date = new Date(raw);
    return Number.isNaN(date.getTime()) ? undefined : date.toISOString();
}
function resolveGoogleAiPlanOAuth(row) {
    const login = readOAuthLogin(row);
    if (!login)
        return { state: "none" };
    if (login.state === "failed")
        return { state: "failed", error: login.error };
    if (!login.accessToken)
        return { state: "none" };
    return { state: "configured", accessToken: login.accessToken, expiresAt: login.expiresAt };
}
/**
 * Every OpenCode `google-ai-plan` sign-in, read fresh: OpenCode can replace one while servicing a
 * model request. A sign-in OpenCode could not return stays, so it shows as its own error.
 */
async function readGoogleAiPlanLogins() {
    return (await readCredentialRows([ID], { methods: ["oauth"] })).flatMap((row) => {
        if (row.registered === false)
            return [];
        const auth = resolveGoogleAiPlanOAuth(row);
        return auth.state === "none" ? [] : [{ row, auth }];
    });
}
/** Who Google AI Plan is signed in as: every sign-in's access token. */
async function googleAiPlanLoginsIdentity(logins) {
    return loginListIdentity(ID, await Promise.all(logins.map(async ({ row, auth }) => ({
        identity: auth.state === "configured"
            ? await deriveResolvedAuthIdentity({
                providerId: ID,
                principal: { kind: "credential", value: auth.accessToken },
            })
            : null,
        row,
    }))));
}
/** The pooled monthly allowance row from `getUsagePerUserQuota`. */
function parseUsageRow(payload) {
    if (!isRecord(payload)) {
        throw new Error("Google AI Plan quota response returned an unexpected response shape");
    }
    if (!Object.hasOwn(payload, "remainingPercentage") || payload.remainingPercentage === undefined) {
        return null;
    }
    const remainingPercentage = payload.remainingPercentage;
    if (typeof remainingPercentage !== "number" || !Number.isFinite(remainingPercentage)) {
        throw new Error("Google AI Plan quota response returned an invalid remaining percentage");
    }
    return quotaRow({
        ...MONTHLY,
        percentRemaining: clampPercent(remainingPercentage),
        resetsAt: isoOrUndefined(payload.resetTime),
    });
}
function safeErrorText(message) {
    return sanitizeSingleLineDisplaySnippet(message, 160);
}
function failedLogin(message, facts) {
    return { rows: [], errors: [fetchError(message, facts)] };
}
/** The monthly allowance row of one sign-in. */
async function queryGoogleAiPlanLogin(auth, requestTimeoutMs) {
    if (auth.state === "failed") {
        return failedLogin(`Google AI Plan sign-in could not be refreshed: ${auth.error}. Run \`opencode auth login google-ai-plan\`.`);
    }
    if (auth.expiresAt !== undefined && auth.expiresAt <= Date.now()) {
        return failedLogin("Google AI Plan OAuth token expired; use Google AI Plan in OpenCode to refresh it or reconnect Google AI Plan");
    }
    const reply = await requestJson(USAGE_URL, {
        method: "GET",
        headers: {
            Authorization: `Bearer ${auth.accessToken}`,
            Accept: "application/json",
            "User-Agent": USER_AGENT,
        },
        secrets: [auth.accessToken],
        timeoutMs: requestTimeoutMs,
    });
    if (!reply.ok) {
        const { failure } = reply;
        return failedLogin(failure.kind === "http"
            ? `Google AI Plan API error ${failure.status}${errorWords(safeErrorText(failure.detail))}`
            : safeErrorText(failure.detail), failureFacts(failure));
    }
    let row;
    try {
        row = parseUsageRow(reply.json);
    }
    catch (error) {
        return failedLogin(safeErrorText(error instanceof Error ? error.message : String(error)));
    }
    if (!row)
        return failedLogin("No quota data");
    return { rows: [row], errors: [] };
}
export const googleAiPlanProvider = {
    id: ID,
    cachePolicy: {
        kind: "resolved-auth",
        resolveIdentity: async () => googleAiPlanLoginsIdentity(await readGoogleAiPlanLogins()),
    },
    async isAvailable() {
        return (await readGoogleAiPlanLogins()).length > 0;
    },
    matchesCurrentModel(model, context) {
        if (context?.currentProviderID) {
            return context.currentProviderID.trim().toLowerCase() === ID;
        }
        return modelProviderMatchesRuntimeId(model, ID);
    },
    async fetch(ctx) {
        const requestTimeoutMs = ctx.config?.requestTimeoutMs;
        const logins = await readGoogleAiPlanLogins();
        const accounts = await fetchEachLogin({
            providerName: "Google AI Plan",
            logins,
            fetchLogin: ({ auth }) => queryGoogleAiPlanLogin(auth, requestTimeoutMs),
        });
        return { attempted: logins.length > 0, accounts, debug: [] };
    },
};
