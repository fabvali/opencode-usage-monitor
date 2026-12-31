// Server-Teil: Limits aller Anbieter, die sie abrufbar machen, und der Verbrauch aus OpenCode für alle übrigen.
// Der Abruf je Anbieter stammt unverändert aus OpenCode Quota (MIT), siehe vendor/opencode-quota.
// Anmeldungen bleiben hier: An die Oberfläche gehen nur Prozentwerte, Zeiten, Guthaben und Fehlerarten.
import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { snapshotFilePath } from "./vendor/opencode-quota/dist/core/persist.js";
import { loadProviderSource } from "./vendor/opencode-quota/dist/core/provider-source.js";
import { createQuotaStore, withTimeout } from "./vendor/opencode-quota/dist/core/store.js";
import { usageReport } from "./vendor/opencode-quota/dist/core/usage.js";
import { bindCredentialSource, createIntegrationCredentialSource, notifyCredentialsChanged } from "./vendor/opencode-quota/dist/lib/opencode-auth.js";
import { getQuotaProviderRuntimeIds } from "./vendor/opencode-quota/dist/lib/provider-metadata.js";
import { defaultSettings } from "./vendor/opencode-quota/dist/settings/schema.js";

const WAIT = 12_000;
const NAMES = { anthropic: "Claude", openai: "Codex" };
const FIELDS = ["id", "label", "account", "type", "window", "percentRemaining", "used", "limit", "remaining", "amount", "flag", "text", "resetsAt", "windowStartedAt"];
const pick = (value, fields) => Object.fromEntries(fields.filter((field) => value[field] !== undefined).map((field) => [field, value[field]]));

/** Der Abo-Name steht nur in der Anmeldedatei von Claude Code. Gelesen wird allein dieses Feld. */
async function claudePlan() {
    try {
        const file = join(process.env.CLAUDE_CONFIG_DIR || join(homedir(), ".claude"), ".credentials.json");
        const plan = JSON.parse(await readFile(file, "utf8")).claudeAiOauth?.subscriptionType;
        return typeof plan === "string" && /^[a-z]{2,20}$/i.test(plan) ? plan[0].toUpperCase() + plan.slice(1) : undefined;
    } catch { return undefined; }
}

/** Verbrauch der letzten 7 Tage je OpenCode-Anbieter. */
export function usageByProvider(report) {
    const result = new Map();
    for (const model of report?.models ?? []) {
        const sum = result.get(model.providerID) ?? { fresh: 0, cached: 0, costUsd: 0, unpriced: false };
        const { input, output, cacheRead, cacheWrite } = model.tokensByType;
        sum.fresh += input + output;
        sum.cached += cacheRead + cacheWrite;
        sum.costUsd += model.costUsd;
        sum.unpriced ||= model.unpricedTokens > 0;
        result.set(model.providerID, sum);
    }
    return result;
}

/** Führt Limits, die Anbieterliste von OpenCode und den Verbrauch zu einem Eintrag je Anbieter zusammen. */
export function combine(limits, listed, usage, plan) {
    const taken = new Set();
    const order = (id) => ["anthropic", "openai"].indexOf(id) + 1 || 3;
    const claim = (ids) => {
        const sums = ids.filter((id) => !taken.has(id) && usage.has(id)).map((id) => usage.get(id));
        for (const id of ids) taken.add(id);
        return sums.length ? sums.reduce((a, b) => ({ fresh: a.fresh + b.fresh, cached: a.cached + b.cached, costUsd: a.costUsd + b.costUsd, unpriced: a.unpriced || b.unpriced })) : undefined;
    };
    // Ohne Werte und ohne echten Fehler gilt ein Anbieter hier als „kein Limit“ und kommt unten aus der OpenCode-Liste.
    const useful = limits.filter((p) => p.rows.length || (p.error && !["not_configured", "no_plan", "no_data"].includes(p.error.code)));
    const result = [...useful].sort((a, b) => order(a.providerId) - order(b.providerId)).map((p) => ({
        providerId: p.providerId, serves: getQuotaProviderRuntimeIds(p.providerId), name: NAMES[p.providerId] ?? p.label, rows: p.rows.map((row) => pick(row, FIELDS)),
        ...(p.error ? { error: pick(p.error, ["code", "status", "retryAtMs"]) } : {}),
        ...(p.providerId === "anthropic" && plan ? { plan } : {}),
        usage: claim(getQuotaProviderRuntimeIds(p.providerId)),
    }));
    const names = new Map(listed.map((p) => [p.id, p.name || p.id]));
    for (const id of new Set([...names.keys(), ...[...usage].filter(([, sum]) => sum.fresh + sum.cached > 0).map(([id]) => id)])) {
        if (!taken.has(id)) result.push({ providerId: `opencode:${id}`, serves: [id], name: names.get(id) ?? id, rows: [], usage: claim([id]) });
    }
    return result.map((p) => JSON.parse(JSON.stringify(p)));
}

const method = { input: { type: "object", additionalProperties: false }, output: { type: "object", properties: { providers: { type: "array", items: { type: "object" } } }, required: ["providers"] } };

export default {
    id: "usage-monitor",
    async setup(ctx) {
        const directory = ctx.location.directory;
        const settings = defaultSettings();
        Object.assign(settings.providers.openai, { codexCliSource: true, resetCredits: true });
        const list = async () => (await ctx.provider.list()).data;
        const host = {
            listProviderIds: async () => (await list()).map((provider) => provider.id),
            workspaceRoot: directory, locationDirectory: directory,
            settings: () => ({ settings, fromFile: [], issues: [] }),
        };
        const store = createQuotaStore({
            source: (model) => loadProviderSource(host, model),
            file: join(dirname(dirname(snapshotFilePath())), "usage-monitor", "limits.json"),
            log: (message) => console.warn(`[usage-monitor] ${message}`),
        });
        const unbind = bindCredentialSource(createIntegrationCredentialSource(ctx.integration));

        // Ein langsamer Anbieter hält die anderen nicht auf: Nach WAIT kommt, was schon da ist.
        const limits = async (reason) => {
            await withTimeout(store.refresh({ reason }), WAIT, "langsam").catch(() => undefined);
            return (await store.snapshot({ refresh: false })).providers;
        };
        const quiet = (promise, fallback, what) => withTimeout(promise, WAIT, "Zeit abgelaufen").catch((error) => {
            console.warn(`[usage-monitor] ${what}: ${error?.message ?? error}`);
            return fallback;
        });
        const answer = async (reason) => {
            const [found, listed, report, plan] = await Promise.all([
                limits(reason), quiet(list(), [], "Anbieterliste"), quiet(usageReport({ range: "7d" }, Date.now(), { directory }), undefined, "Verbrauch"), claudePlan(),
            ]);
            return { providers: combine(found, listed, usageByProvider(report), plan) };
        };
        await ctx.rpc.register({ id: "usage-monitor", methods: { snapshot: method, refresh: method }, events: {} }, {
            snapshot: () => answer("poll"),
            refresh: () => answer("turn"),
        });

        const stop = new AbortController();
        void (async () => {
            for await (const event of ctx.event.subscribe({ types: ["credential.updated", "credential.switched"], signal: stop.signal })) {
                if (event.type !== "credential.updated" && event.type !== "credential.switched") continue;
                notifyCredentialsChanged();
                store.invalidateIdentity();
            }
        })().catch((error) => { if (!stop.signal.aborted) console.warn(`[usage-monitor] Anmeldungen: ${error?.message ?? error}`); });

        return async () => {
            stop.abort();
            await store.dispose();
            unbind();
        };
    },
};
