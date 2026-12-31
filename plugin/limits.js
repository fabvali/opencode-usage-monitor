// Rechnet die Limits aus der Quota-Momentaufnahme in anzeigbare Werte um. Ohne UI.
const { t } = require("./lang");

const MIN = 60000, HOUR = 60 * MIN, DAY = 24 * HOUR;
const SPAN = { five_hour: 5 * HOUR, day: DAY, week: 7 * DAY, month: 30 * DAY };
const LOW = 20;

/** @param {number} ms */
function duration(ms) {
    const minutes = Math.max(0, Math.round(ms / MIN)), hours = Math.floor(minutes / 60), days = Math.floor(hours / 24);
    return t().duration(days, days ? hours % 24 : hours, minutes % 60);
}

/** @param {number} n */
const tokens = (n) => t().number(n);

/** @param {any} row */
function rowName(row) {
    if (row.id.startsWith("anthropic.weekly_") || row.id.startsWith("openai.weekly_")) return t().weekOnly(row.label);
    return t().labels[row.label] || row.label;
}

/** @param {any} amount */
function amount({ decimal, unit }) {
    const value = Number(decimal), money = unit?.kind === "currency";
    const text = money ? value.toFixed(2).replace(".", t().decimal) : value >= 10000 ? tokens(value) : decimal.replace(".", t().decimal);
    if (money) return t().money(text, { USD: "$", EUR: "€" }[/** @type {"USD" | "EUR"} */ (unit.code)] || unit.code);
    return unit?.kind === "custom" ? `${text} ${unit.symbol}` : unit?.unit === "token" ? t().tokens(text) : text;
}

/** Zeilen ohne Prozentwert, zum Beispiel Guthaben. @param {any} row */
function fact(row) {
    const value = row.amount || row.remaining;
    const plain = row.text ? t().labels[row.text] || row.text : row.flag === undefined ? "" : row.flag ? t().yes : t().no;
    const text = !value ? plain : row.limit && !row.remaining ? t().of(amount(value), amount(row.limit)) : amount(value);
    return { id: row.id, name: rowName(row), text, credits: row.id.endsWith(".reset_credits") };
}

/** @param {any} error @param {string} name @param {number} now */
function problem(error, name, now) {
    if (!error) return undefined;
    switch (error.code) {
        case "login_expired": return t().expired(name);
        case "rate_limited": return t().limited(name, error.retryAtMs > now ? duration(error.retryAtMs - now) : "");
        case "timeout": case "network": return t().unreachable(name);
        case "provider_error": return t().failed(name, error.status);
        case "local_tool": return t().tool(name);
        default: return t().unreadable(name);
    }
}

/** @param {any} row @param {number} now */
function limit(row, now) {
    const left = Math.max(0, Math.min(100, row.percentRemaining));
    const reset = row.resetsAt ? Date.parse(row.resetsAt) : NaN;
    const known = Number.isFinite(reset) && reset > now;
    const span = row.windowStartedAt && known ? reset - Date.parse(row.windowStartedAt) : SPAN[/** @type {keyof typeof SPAN} */ (row.window)];
    const wait = known ? reset - now : undefined;
    const elapsed = wait !== undefined && span ? Math.max(0, Math.min(1, 1 - wait / span)) : undefined;
    const used = 100 - left;
    // Bei gleichem Tempo: wie lange der Rest noch reicht
    const lasts = elapsed && used > 0 && span ? left / (used / (elapsed * span)) : undefined;
    return {
        id: row.id, label: row.label, name: rowName(row), left, used, reset: known ? reset : undefined, wait, span, elapsed,
        low: left < LOW, out: lasts !== undefined && wait !== undefined && lasts < wait * 0.98 ? lasts : undefined,
    };
}

/**
 * Alle Anbieter außer den ausgeschalteten. Ohne eigene Wahl stehen die ersten zwei mit Limit oben im Fenster.
 * @param {any} snapshot @param {number} now @param {any} settings @param {boolean} [all]
 */
function providers(snapshot, now, settings, all) {
    const result = (snapshot?.providers || []).map((/** @type {any} */ found) => {
        const quota = found.rows.filter((/** @type {any} */ r) => typeof r.percentRemaining === "number");
        const account = quota[0]?.account || found.rows[0]?.account || found.plan;
        /** @type {any[]} */
        const rows = [];
        for (const raw of quota) {
            const next = limit(raw, now);
            if (raw.account !== quota[0].account) {
                // Dasselbe Konto kann doppelt angemeldet sein, zum Beispiel in OpenCode und in der Codex CLI.
                if (rows.some((r) => r.raw === raw.id && Math.abs(r.left - next.left) < 2 && Math.abs((r.reset || 0) - (next.reset || 0)) < 5 * MIN)) continue;
                next.name += ` (${raw.account})`;
                next.id += `|${raw.account}`;
            }
            rows.push({ ...next, raw: raw.id });
        }
        const facts = found.rows.filter((/** @type {any} */ r) => typeof r.percentRemaining !== "number" && r.account === found.rows[0].account).map(fact).filter((/** @type {any} */ f) => f.text);
        return { id: found.providerId, serves: found.serves || [], name: found.name, account: account?.replace(/^Codex CLI, /, ""), rows, facts, usage: found.usage, message: problem(found.error, found.name, now), place: "popover" };
    });
    const auto = result.filter((/** @type {any} */ p) => p.rows.length).slice(0, 2);
    for (const p of result) p.place = settings.places?.[p.id] || (auto.includes(p) ? "top" : "popover");
    return all ? result : result.filter((/** @type {any} */ p) => p.place !== "off");
}

/** @param {any} provider */
function verdict(provider) {
    if (!provider.rows.length) return provider.message || (provider.facts.length ? "" : t().noLimit(provider.name));
    const empty = provider.rows.find((/** @type {any} */ r) => r.left <= 0);
    if (empty) return t().reached(empty.name);
    const out = provider.rows.find((/** @type {any} */ r) => r.out !== undefined);
    if (out) return t().tight(duration(out.out), out.name);
    if (provider.rows.some((/** @type {any} */ r) => r.elapsed !== undefined && r.used > r.elapsed * 100 - 5 && r.used > 5))
        return t().close;
    if (provider.rows.every((/** @type {any} */ r) => r.elapsed === undefined)) return "";
    return t().good;
}

/** Verbrauch der letzten 7 Tage. @param {any} usage @param {boolean} cache */
function week(usage, cache) {
    const count = usage ? usage.fresh + (cache ? usage.cached : 0) : 0;
    return count ? t().tokens(tokens(count)) : t().nothing;
}

/** @param {any} row */
function progressed(row) {
    if (row.elapsed === undefined) return "";
    if (row.span <= DAY) return t().nowHours(duration(row.elapsed * row.span), t().hours(Math.round(row.span / HOUR)));
    const days = Math.round(row.span / DAY);
    return t().nowDays(Math.min(days, Math.floor(row.elapsed * days) + 1), days);
}

/** @param {any} row */
function resetText(row) {
    if (row.reset === undefined) return "";
    const at = new Date(row.reset), far = row.reset - Date.now() > 6 * DAY, time = t().time(at.getHours(), at.getMinutes());
    if (row.wait <= DAY && row.span <= DAY) return t().resetsAt(time);
    return t().resetsOn(far ? t().date(at.getDate(), at.getMonth() + 1) : t().weekdays[at.getDay()], time);
}

module.exports = { duration, tokens, providers, verdict, week, amount, progressed, resetText };
