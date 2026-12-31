/**
 * Explicit native prices from local OpenCode configs. Mirrors OpenCode 2's
 * packages/core/src/config/plugin/provider.ts (replacement and cache defaults)
 * and packages/core/src/session/usage.ts (context tiers).
 * OpenCode returns zero USD for an empty cost list or no applicable rate; Quota
 * records zero USD and counts the tokens as unpriced.
 */
import { finiteNumber, isRecord } from "./json-guards.js";
import { readOpenCodeConfigs } from "./opencode-config-files.js";
export const EMPTY_CONFIGURED_USAGE_PRICES = Object.freeze({
    providers: Object.freeze(Object.create(null)),
    fingerprint: "{}",
});
function own(value, key) {
    return isRecord(value) && Object.hasOwn(value, key) ? value[key] : undefined;
}
function isPrice(value) {
    const number = finiteNumber(value);
    return number !== undefined && number >= 0;
}
function readRate(raw) {
    if (!isRecord(raw))
        return undefined;
    const input = own(raw, "input");
    const output = own(raw, "output");
    if (!isPrice(input) || !isPrice(output))
        return undefined;
    const cache = own(raw, "cache");
    if (Object.hasOwn(raw, "cache") && !isRecord(cache))
        return undefined;
    const read = isRecord(cache) && Object.hasOwn(cache, "read") ? cache.read : 0;
    const write = isRecord(cache) && Object.hasOwn(cache, "write") ? cache.write : 0;
    if (!isPrice(read) || !isPrice(write))
        return undefined;
    let context;
    if (Object.hasOwn(raw, "tier")) {
        const tier = own(raw, "tier");
        const size = own(tier, "size");
        if (own(tier, "type") !== "context" ||
            typeof size !== "number" ||
            !Number.isSafeInteger(size) ||
            size < 0) {
            return undefined;
        }
        context = size;
    }
    return Object.freeze({
        input,
        output,
        reasoning: output,
        cache_read: read,
        cache_write: write,
        ...(context === undefined ? {} : { context }),
    });
}
/** Invalid declarations preserve earlier prices; only an explicitly empty array clears them. */
function readRates(raw) {
    const entries = Array.isArray(raw) ? raw : [raw];
    const rates = entries.flatMap((entry) => {
        const rate = readRate(entry);
        return rate ? [rate] : [];
    });
    return entries.length > 0 && rates.length === 0 ? undefined : Object.freeze(rates);
}
/** Legacy OpenCode 1 `provider.<id>.models.<id>.cost` shape migrated in memory by OpenCode 2. */
function readLegacyRate(raw, context) {
    if (!isRecord(raw))
        return undefined;
    const input = own(raw, "input");
    const output = own(raw, "output");
    if (!isPrice(input) || !isPrice(output))
        return undefined;
    const read = Object.hasOwn(raw, "cache_read") ? raw.cache_read : 0;
    const write = Object.hasOwn(raw, "cache_write") ? raw.cache_write : 0;
    if (!isPrice(read) || !isPrice(write))
        return undefined;
    return Object.freeze({
        input,
        output,
        reasoning: output,
        cache_read: read,
        cache_write: write,
        ...(context === undefined ? {} : { context }),
    });
}
function readLegacyRates(raw) {
    if (!isRecord(raw))
        return undefined;
    const base = readLegacyRate(raw);
    if (!base)
        return undefined;
    if (!Object.hasOwn(raw, "context_over_200k") || raw.context_over_200k === undefined) {
        return Object.freeze([base]);
    }
    const over200k = readLegacyRate(raw.context_over_200k, 200_000);
    return over200k ? Object.freeze([base, over200k]) : undefined;
}
/** One frozen snapshot for a report location, with later explicit cost lists replacing earlier ones. */
export async function loadConfiguredUsagePrices(directory) {
    const providers = Object.create(null);
    const collect = (section, parse) => {
        if (!isRecord(section))
            return;
        for (const [providerID, provider] of Object.entries(section)) {
            const models = own(provider, "models");
            if (!isRecord(models))
                continue;
            for (const [modelID, model] of Object.entries(models)) {
                const rates = parse(own(model, "cost"));
                if (rates)
                    (providers[providerID] ??= Object.create(null))[modelID] = rates;
            }
        }
    };
    for (const { config } of await readOpenCodeConfigs(directory)) {
        // OpenCode 2 still migrates legacy `provider` entries in memory; native `providers` wins.
        collect(own(config, "provider"), readLegacyRates);
        collect(own(config, "providers"), readRates);
    }
    if (Object.keys(providers).length === 0)
        return EMPTY_CONFIGURED_USAGE_PRICES;
    const sorted = Object.create(null);
    for (const providerID of Object.keys(providers).sort()) {
        const models = providers[providerID];
        const ordered = Object.create(null);
        for (const modelID of Object.keys(models).sort())
            ordered[modelID] = models[modelID];
        sorted[providerID] = Object.freeze(ordered);
    }
    return Object.freeze({ providers: Object.freeze(sorted), fingerprint: JSON.stringify(sorted) });
}
