const plugin = require("@opencode/plugin");
const ui = require("@opencode/ui");
const { duration, tokens, providers, verdict, week, amount, progressed, resetText } = require("./limits");
const { t, setLanguage, NAMES } = require("./lang");

// Die Limits holt server.mjs; dieser Teil zeigt sie nur an.
const RPC = "usage-monitor";
const DEFAULTS = {
    language: "en", where: "titlebar", answer: true, warn: true, ring: false, show: "used",
    reset: true, tick: true, verdict: true, plan: true, thread: true, week: true, credits: true, cache: true,
};
/** Seiten der Anbieter zum Verwalten. @type {Record<string, string>} */
const MANAGE = {
    anthropic: "https://claude.ai/settings/usage", openai: "https://chatgpt.com/codex/settings/usage",
    openrouter: "https://openrouter.ai/settings/credits", copilot: "https://github.com/settings/copilot",
};
const WHERE = /** @type {const} */ (["titlebar", "sidebar", "off"]);
const MAIN = ["answer", "ring", "warn"];
const PLACES = /** @type {const} */ (["top", "popover", "off"]);
const MORE = ["reset", "tick", "verdict", "plan", "thread", "week", "credits", "cache"];

module.exports = plugin.defineWindow((ctx) => {
    const Server = ctx.GetService("Server");
    const Sessions = ctx.GetService("Sessions");
    const Popover = ctx.GetService("Popover");
    const Layout = ctx.GetService("Layout");
    const Store = ctx.GetService("Store");
    const Toast = ctx.GetService("Toast");
    const System = ctx.GetService("System");

    /** @type {StoreValue<Record<string, any>>} */
    const saved = Store.Value("settings", {});
    /** @type {StoreValue<Record<string, number>>} */
    const warned = Store.Value("warned", {});
    const settings = () => {
        const own = saved.Get(), places = { ...own.places };
        // Aus Version 0.2: eigene Schalter für Claude und Codex
        if (own.claude === false) places.anthropic ??= "off";
        if (own.codex === false) places.openai ??= "off";
        return /** @type {Record<string, any>} */ ({ ...DEFAULTS, ...own, where: own.where || (own.titlebar === false ? "off" : DEFAULTS.where), places });
    };

    setLanguage(settings().language);

    /** @type {any} */
    let snapshot;
    /** Tokens des offenen Chats. @type {{ id: string, provider: string | undefined, fresh: number, cached: number } | undefined} */
    let chat;
    let failed = false, more = false, attempt = 0, version = 0;
    let picked = "anthropic";
    /** @type {Contribution[]} */
    const parts = [];
    function redraw() {
        setLanguage(settings().language);
        version++;
        for (const part of parts) part.Refresh();
    }

    const percent = (/** @type {any} */ row) => {
        return settings().show === "used" ? t().used(Math.round(row.used)) : t().left(Math.round(row.left));
    };

    /** Balken mit Zeitstrich. @param {any} row @param {number} width @param {number} height */
    function bar(row, width, height) {
        const s = settings(), used = s.show === "used", share = (used ? row.used : row.left) / 100;
        const over = 3, fill = share > 0 ? Math.max(height, Math.round(width * share)) : 0;
        const nodes = [ui.box({ pin: { left: 0, top: over }, w: width, h: height, radius: height / 2, fill: "surface-3" })];
        if (fill) nodes.push(ui.box({ pin: { left: 0, top: over }, w: fill, h: height, radius: height / 2, fill: row.low ? "status-danger" : "accent" }));
        if (s.tick && row.elapsed !== undefined) {
            const at = Math.round((used ? row.elapsed : 1 - row.elapsed) * (width - 2));
            nodes.push(ui.box({ pin: { left: at, top: 0 }, w: 2, h: height + over * 2, radius: 1, fill: "text-strong" }));
        }
        return ui.box({ w: width, h: height + over * 2, label: percent(row) }, nodes);
    }

    /** @param {any} provider @param {boolean} roomy @param {boolean} side */
    function meter(provider, roomy, side) {
        const row = provider.rows[0], short = row ? percent(row) : provider.message ? t().noData : week(provider.usage, settings().cache), key = `usage-${side ? "side-" : ""}${provider.id}`;
        const spot = side ? { side: /** @type {const} */ ("top"), align: /** @type {const} */ ("start"), gap: 6 } : { side: /** @type {const} */ ("bottom"), align: /** @type {const} */ ("end"), gap: 6 };
        const name = ui.text(provider.name || t().usage, { size: 12, weight: "semibold", color: "text-strong", noWrap: true });
        const value = provider.id && ui.text(short, { size: 12, color: "text-base", tabular: true, noWrap: true });
        return ui.row({
            key, h: side ? 28 : 24, px: 8, gap: 8, align: "center", ...(side ? { w: "full", justify: "between" } : {}), radius: 6, hover: "surface-hover", role: "button", focusable: true,
            label: provider.name ? `${provider.name}: ${short}` : t().usage,
            onPress: () => {
                const other = Popover.IsOpen("usage") && picked !== provider.id;
                if (provider.id) picked = provider.id;
                redraw();
                if (other) Popover.Open({ id: "usage", anchorKey: key, ...spot });
                else Popover.Toggle({ id: "usage", anchorKey: key, ...spot });
                load("refresh");
            },
        }, side ? [name, ui.row({ gap: 8, align: "center" }, [row ? bar(row, 52, 4) : null, value])] : [
            name,
            row ? bar(row, 52, 4) : null,
            value,
            roomy && row && settings().reset && row.wait !== undefined
                ? ui.text(t().resetsIn(duration(row.wait)), { size: 12, color: "text-weak", tabular: true, noWrap: true }) : null,
        ]);
    }

    /** @param {View} view @param {number | undefined} width @param {boolean} [side] In der Seitenleiste, untereinander */
    function meters(view, width, side = false) {
        const roomy = !side && !Layout.Narrow() && !(width && width < 1100);
        return view.Memo(side ? "meters-side" : "meters", `${version}:${roomy}`, () => {
            const list = providers(snapshot, Date.now(), settings());
            if (!list.length) return null;
            const top = list.filter((/** @type {any} */ p) => p.place === "top");
            // Ohne sichtbaren Anbieter bleibt ein Knopf, damit das kleine Fenster erreichbar ist.
            const nodes = (top.length ? top : [{ id: "", name: "", rows: [] }]).map((/** @type {any} */ p) => meter(p, roomy, side));
            return side ? ui.col({ w: "full", gap: 2 }, nodes) : ui.row({ gap: 2, align: "center" }, nodes);
        });
    }

    // Nicht jedes Layout zeichnet titlebar.end oder die Seitenleiste, und das Layout kann jederzeit wechseln.
    // Darum wird laufend geprüft, welcher Platz gerade gezeichnet wird. Fehlt titlebar.end, liegt die Anzeige
    // als Ebene links neben den Fensterknöpfen. Mit Tabs oben gibt es titlebar.end, dort darf keine Ebene liegen.
    const drawn = { titlebar: false, sidebar: false }, seen = { titlebar: false, sidebar: false };
    let ready = false;
    /** @param {"titlebar" | "sidebar"} place */
    function mark(place) {
        seen[place] = true;
        if (!ready || drawn[place]) return;
        drawn[place] = true;
        task.delay(0, redraw);
    }
    const titlebar = ctx.AddSlot({
        id: "meters", at: "titlebar.end", order: 100,
        render: (view, props) => {
            mark("titlebar");
            const where = settings().where;
            // Ohne Seitenleiste erscheint die Anzeige oben, statt ganz zu fehlen.
            return where === "titlebar" || where === "sidebar" && ready && !drawn.sidebar ? meters(view, props.width) : null;
        },
    });
    const sidebar = ctx.AddSlot({
        id: "meters-sidebar", at: "sidebar.footer", order: 100,
        render: (view) => {
            mark("sidebar");
            return settings().where === "sidebar" ? meters(view, undefined, true) : null;
        },
    });
    parts.push(titlebar, sidebar);
    parts.push(ctx.AddSlot({
        id: "meters-overlay", at: "window.overlay",
        render: (view, props) => {
            const content = ready && !drawn.titlebar && settings().where === "titlebar" ? meters(view, props.width) : null;
            return content && ui.box({ pin: { top: 6, right: 144 } }, [content]);
        },
    }));
    /** @param {number} wait */
    function probe(wait) {
        seen.titlebar = seen.sidebar = false;
        titlebar.Refresh();
        sidebar.Refresh();
        task.delay(wait, () => {
            if (ready && seen.titlebar === drawn.titlebar && seen.sidebar === drawn.sidebar) return;
            ready = true;
            drawn.titlebar = seen.titlebar;
            drawn.sidebar = seen.sidebar;
            redraw();
        });
    }
    probe(2);
    const prober = setInterval(() => { if (ready) probe(0.5); }, 3000);
    ctx.Disposing.Connect(() => clearInterval(prober));

    parts.push(ctx.AddPopover({
        id: "usage", width: 340,
        render: (view) => view.Memo("usage", version, () => {
            const s = settings(), list = providers(snapshot, Date.now(), s);
            const now = list.find((/** @type {any} */ p) => p.id === picked) || list[0];
            if (!now) return ui.col({ w: 340, pad: 14, fill: "surface-1", border: "border-base", radius: 10, shadow: "floating" }, [ui.text(failed ? t().loadFailed : t().loading, { color: "text-weak" })]);
            const choose = (/** @type {any} */ e) => { if (e.value) { picked = e.value; redraw(); } };
            const inner = 312, sentence = verdict(now), used = chat && chat.id === Sessions.Routed()?.id ? chat : undefined;
            const line = (/** @type {string} */ left, /** @type {string} */ right) => ui.row({ w: "full", justify: "between", gap: 8 }, [
                ui.text(left, { size: 12, color: "text-weak", noWrap: true }), ui.text(right, { size: 12, color: "text-weak", tabular: true, noWrap: true })]);
            return ui.col({ w: 340, pad: 14, gap: 14, fill: "surface-1", border: "border-base", radius: 10, shadow: "floating" }, [
                ui.row({ w: "full", align: "center", justify: "between", gap: 8 }, [
                    list.length > 3
                        ? ui.select({ key: "usage-picker", label: t().provider, w: 170, value: now.id, options: list.map((/** @type {any} */ p) => ({ value: p.id, label: p.name })), onChange: choose })
                        : ui.tabs({ key: "usage-tabs", items: list.map((/** @type {any} */ p) => ({ id: p.id, label: p.name })), value: now.id, size: "small", onChange: choose }),
                    s.plan && now.account ? ui.text(now.account, { size: 12, color: "text-weak", truncate: true, maxW: 130 }) : null,
                ]),
                sentence && (s.verdict || !now.rows.length) ? ui.text(sentence, { size: 13, weight: "semibold", color: "text-strong", wrap: true }) : null,
                now.message && now.rows.length ? ui.text(now.message, { size: 12, color: "text-weak", wrap: true }) : null,
                ...now.rows.map((/** @type {any} */ row) => ui.col({ key: row.id, w: "full", gap: 4 }, [
                    ui.row({ w: "full", justify: "between", gap: 8 }, [
                        ui.text(row.name, { size: 13, weight: "semibold", color: "text-strong" }),
                        ui.text(percent(row), { size: 13, color: "text-base", tabular: true })]),
                    bar(row, inner, 6),
                    s.reset || s.tick ? line(s.reset ? resetText(row) : "", s.tick ? progressed(row) : "") : null,
                ])),
                ...now.facts.filter((/** @type {any} */ f) => s.credits || !f.credits).map((/** @type {any} */ f) => line(f.name, f.text)),
                s.week || !now.rows.length ? line(t().last7, week(now.usage, s.cache)) : null,
                !now.rows.length && now.usage?.costUsd >= 0.005 ? line(now.usage.unpriced ? t().costMin : t().cost, t().about(amount({ decimal: String(now.usage.costUsd), unit: { kind: "currency", code: "USD" } }))) : null,
                ui.box({ w: "full", h: 1, fill: "border-weak" }),
                MANAGE[now.id] ? ui.button({ key: "usage-manage", text: t().manage, size: "small", variant: "ghost", onPress: () => { Popover.Close(); System.OpenExternal(MANAGE[now.id]); } }) : null,
                ui.row({ w: "full", align: "center", justify: "between", gap: 8 }, [
                    ui.text(s.thread && used ? t().thisChat(t().tokens(tokens(used.fresh + (s.cache ? used.cached : 0)))) : "", { size: 12, color: "text-weak", tabular: true }),
                    ui.button({ key: "usage-settings", text: t().settings, size: "small", variant: "ghost", onPress: () => { Popover.Close(); Layout.OpenSettings("usage"); } }),
                ]),
            ]);
        }),
    }));

    /** Karte am Ring, nach dem Vorbild von ChatGPT: immer das, was noch übrig ist. @param {any} provider */
    function ringCard(provider) {
        const line = (/** @type {string} */ left, /** @type {string} */ right) => ui.row({ key: left, w: "full", justify: "between", gap: 16 }, [
            ui.text(left, { size: 13, color: "text-strong", noWrap: true }), ui.text(right, { size: 13, color: "text-strong", tabular: true, noWrap: true })]);
        const title = provider.account && provider.account.length <= 14 ? t().sourcePlan(provider.account) : t().source(provider.name);
        const credits = provider.id === "openai" && provider.rows.length && !provider.facts.some((/** @type {any} */ f) => f.id === "openai.codex_credits");
        return ui.col({ w: 248, pad: 6, gap: 10 }, [
            ui.text(title, { size: 13, color: "text-weak", truncate: true }),
            ui.box({ w: "full", h: 1, fill: "border-weak" }),
            ...provider.rows.map((/** @type {any} */ row) => line(row.label === "5h" ? row.name.replace(t().labels["5h"], t().limit5h) : row.label === "Weekly" ? row.name.replace(t().labels.Weekly, t().limitWeek) : row.name, t().left(Math.round(row.left)))),
            ...provider.facts.filter((/** @type {any} */ f) => !f.credits).map((/** @type {any} */ f) => line(f.name, f.text)),
            // Codex meldet Credits nur, wenn welche da sind.
            credits ? line(t().credits, t().creditsZero) : null,
            provider.rows.length || provider.facts.length ? null : line(t().last7short, week(provider.usage, settings().cache)),
            provider.message ? ui.text(provider.message, { size: 12, color: "text-weak", wrap: true }) : null,
            ui.box({ w: "full", h: 1, fill: "border-weak" }),
            ui.text(t().clickDetails, { size: 12, color: "text-weak" }),
        ]);
    }

    parts.push(ctx.AddSlot({
        id: "ring", at: "composer.toolbar", order: 100,
        render: (view, props) => {
            if (!settings().ring) return null;
            const model = chat && chat.id === props.sessionId ? chat.provider : undefined;
            return view.Memo("ring", `${version}:${model}`, () => {
                const list = providers(snapshot, Date.now(), settings());
                const provider = list.find((/** @type {any} */ p) => p.serves.includes(model)) || list[0];
                if (!provider) return null;
                const row = provider.rows[0], key = `usage-ring-${props.sessionId || "draft"}`;
                return ui.tooltip({ key: `${key}-card`, side: "top", align: "start", gap: 8 }, [
                    ui.row({
                        key, w: 28, h: 28, align: "center", justify: "center", radius: 14, hover: "surface-hover", role: "button", focusable: true,
                        label: row ? `${provider.name}: ${t().left(Math.round(row.left))}` : provider.name,
                        onPress: () => {
                            picked = provider.id;
                            redraw();
                            Popover.Toggle({ id: "usage", anchorKey: key, side: "top", align: "start", gap: 8 });
                            load("refresh");
                        },
                    }, [ui.progressCircle({ percentage: row ? row.left : 0, size: 16, strokeWidth: 2, progress: row?.low ? "status-danger" : "text-strong" })]),
                    ringCard(provider),
                ]);
            });
        },
    }));

    parts.push(ctx.AddSlot({
        id: "answer", at: "session.message.footer",
        render: (_view, props) => {
            const s = settings();
            if (!s.answer || !props.completed) return null;
            const fresh = props.inputTokens + props.outputTokens + props.reasoningTokens;
            const all = fresh + (s.cache ? props.cacheReadTokens + props.cacheWriteTokens : 0);
            return all ? ui.text(t().answer(tokens(all), tokens(props.outputTokens)), { size: 12, color: "text-weaker", tabular: true, noWrap: true }) : null;
        },
    }));

    /** @param {string} id */
    const row = (id) => {
        const [title, description] = t().options[id];
        return ui.settingsRow({ key: `row-${id}`, id, title, description }, ui.switch({ key: `switch-${id}`, label: title, checked: settings()[id], onChange: (e) => { saved.Set({ ...saved.Get(), [id]: !!e.checked }); } }));
    };
    parts.push(ctx.AddSettingsPage({
        id: "usage", title: t().usage, description: t().pageText,
        render: () => ui.col({ w: "full", gap: 24 }, [
            ui.settingsList({ title: t().show }, [
                ui.settingsRow({ key: "row-where", id: "where", title: t().where, description: t().whereText },
                    ui.select({ key: "select-where", label: t().where, value: settings().where, options: WHERE.map((value) => ({ value, label: t().wheres[value] })), onChange: (e) => { saved.Set({ ...saved.Get(), where: e.value }); } })),
                ...MAIN.map(row),
            ]),
            ui.settingsList({ title: t().providers }, providers(snapshot, Date.now(), settings(), true).map((/** @type {any} */ p) => ui.settingsRow(
                { key: `row-place-${p.id}`, id: `place-${p.id}`, title: p.name, description: p.rows.length ? undefined : p.message || (p.facts.length ? undefined : t().noLimitShort) },
                ui.select({ key: `select-place-${p.id}`, label: p.name, value: p.place, options: PLACES.map((value) => ({ value, label: t().places[value] })), onChange: (e) => { saved.Set({ ...saved.Get(), places: { ...settings().places, [p.id]: e.value } }); } })))),
            ui.settingsList({ title: t().look }, [
                ui.settingsRow({ key: "row-language", id: "language", title: t().language, description: t().languageText },
                    ui.select({ key: "select-language", label: t().language, value: settings().language, options: NAMES, onChange: (e) => { saved.Set({ ...saved.Get(), language: e.value }); } })),
                ui.settingsRow({ key: "row-show", id: "show", title: t().percentAs, description: t().percentAsText },
                    ui.select({ key: "select-show", label: t().percentAs, value: settings().show, options: [{ value: "used", label: t().usedOption }, { value: "left", label: t().leftOption }], onChange: (e) => { saved.Set({ ...saved.Get(), show: e.value }); } })),
            ]),
            ui.button({ key: "usage-more", text: more ? t().less : t().more, variant: "ghost", size: "small", onPress: () => { more = !more; redraw(); } }),
            more ? ui.settingsList({ title: t().more }, MORE.map(row)) : null,
            ui.settingsList({ title: t().license }, [
                ui.settingsRow({ id: "license", title: t().licenseTitle, description: t().licenseText }),
                ui.settingsRow({ id: "license-quota", title: t().quotaTitle, description: t().quotaText },
                    ui.button({ key: "usage-quota-link", text: t().view, size: "small", variant: "ghost", onPress: () => System.OpenExternal("https://github.com/slkiser/opencode-quota") })),
            ]),
        ]),
    }));

    function warn() {
        const s = settings();
        if (!s.warn) return;
        for (const provider of providers(snapshot, Date.now(), s)) for (const limit of provider.rows) {
            if (!limit.low || limit.reset === undefined || Math.abs((warned.Get()[limit.id] || 0) - limit.reset) < 600000) continue;
            warned.Set({ ...warned.Get(), [limit.id]: limit.reset });
            Toast.Show({ title: t().warnTitle(provider.name), description: t().warnText(limit.name, percent(limit), resetText(limit)), icon: "warning", duration: 9 });
        }
    }

    /** @param {"snapshot" | "refresh"} method */
    function load(method) {
        task.spawn(() => fetchLimits(method).catch((error) => { failed = true; console.warn(`usage-monitor: ${error?.message || error}`); redraw(); }));
    }

    /** @param {"snapshot" | "refresh"} method */
    async function fetchLimits(method) {
        const mine = ++attempt, session = Sessions.Routed();
        const [response, details] = await Promise.all([
            Server.RpcAsync(RPC, method, {}, { server: "local", timeout: 30 }),
            session ? Server.RequestAsync("GET", `/api/session/${Server.EncodeUri(session.id)}`, undefined, { server: session.serverId }) : undefined,
        ]);
        if (mine !== attempt) return;
        const next = response.ok && response.json?.output?.providers ? response.json.output : undefined;
        failed = !next;
        if (next) snapshot = next;
        else console.warn(`usage-monitor: ${method} ${response.status} ${response.error || ""}`);
        const count = details?.json?.data?.tokens;
        if (session && count) chat = { id: session.id, provider: details?.json?.data?.model?.providerID, fresh: count.input + count.output + count.reasoning, cached: count.cache.read + count.cache.write };
        redraw();
        warn();
    }

    saved.Changed.Connect(redraw);
    Sessions.RoutedChanged.Connect(() => { load("snapshot"); });
    Server.Connected.Connect((up) => { if (up) load("snapshot"); });
    const timer = setInterval(() => { load("snapshot"); }, 60000);
    ctx.Disposing.Connect(() => clearInterval(timer));
    load("snapshot");
});
