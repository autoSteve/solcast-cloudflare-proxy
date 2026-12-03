import assert from "node:assert/strict";
import { test } from "node:test";

import worker, { ProxyCoordinator } from "./proxy_cloudflare.js";

const NOW = Date.parse("2026-11-12T12:00:00Z");
const SITE = "1111-1111-1111-1111";
const DISCOVERY = { sites: [{ resource_id: SITE, name: "Home", latitude: -33.8 }] };

async function harness(t, envOverrides = {}) {
    t.mock.timers.enable({ apis: ["Date"], now: NOW });
    t.mock.method(console, "log", () => { });
    const stored = new Map();
    const storage = {
        writes: 0,
        alarm: null,
        async get(key) { return stored.get(key); },
        async put(key, value) { this.writes++; stored.set(key, value); },
        async setAlarm(value) { this.alarm = value; },
        async deleteAlarm() { this.alarm = null; },
    };
    const replies = [];
    const upstream = t.mock.method(globalThis, "fetch", async (url) => {
        assert.equal(new URL(url).searchParams.has("force"), false);
        assert.ok(replies.length, "Unexpected upstream request");
        const reply = replies.shift();
        if (reply instanceof Error) throw reply;
        if (reply instanceof Response) return reply;
        return Response.json(reply.payload, { status: reply.status, headers: reply.headers || {} });
    });
    const env = { SCHEDULE_MODE: "cron", ...envOverrides };
    const state = { storage };
    let coordinator = new ProxyCoordinator(state, env);
    env.PROXY_COORDINATOR = { getByName: () => coordinator };
    await coordinator.rebuildScheduleIfNeeded();
    return {
        storage, replies, upstream,
        get coordinator() { return coordinator; },
        reload() { coordinator = new ProxyCoordinator(state, env); },
        request(path, query = "", apiKey = "1") {
            return worker.fetch(new Request(`https://proxy.test${path}?api_key=${apiKey}&format=json${query}`), env);
        },
        tick() {
            return worker.scheduled({ cron: "* * * * *" }, env);
        },
        async register(payload = DISCOVERY) {
            replies.push({ status: 200, payload });
            assert.equal((await this.request("/rooftop_sites")).status, 200);
            for (const site of payload.sites) {
                await this.request(`/rooftop_sites/${site.resource_id}/forecasts`, "&hours=24");
            }
        },
    };
}

function payloadFor(kind, power = 2) {
    const period_end = kind === "forecasts" ? "2026-11-12T12:30:00Z" : "2026-11-12T11:30:00Z";
    return { [kind]: [{ period_end, period: "PT30M", pv_estimate: power }] };
}

async function assertReadOnly(h, action, upstreamCalls = 0) {
    const before = structuredClone(await h.coordinator.load());
    const writes = h.storage.writes;
    const alarm = h.storage.alarm;
    const calls = h.upstream.mock.callCount();
    const result = await action();
    assert.deepEqual(await h.coordinator.load(), before);
    assert.equal(h.storage.writes, writes);
    assert.equal(h.storage.alarm, alarm);
    assert.equal(h.upstream.mock.callCount(), calls + upstreamCalls);
    return result;
}

for (const kind of ["forecasts", "estimated_actuals"]) {
    test(`${kind} bootstrap is explicit, isolated, and persists across reloads`, async (t) => {
        const h = await harness(t);
        await h.register({ sites: [...DISCOVERY.sites, { resource_id: "other-site" }] });
        const path = `/rooftop_sites/${SITE}/${kind}`;
        assert.equal((await h.request(path, "&hours=168")).status, 503);
        const calls = h.upstream.mock.callCount();
        const schedule = structuredClone((await h.coordinator.load()).schedule);
        h.replies.push({ status: 200, payload: payloadFor(kind) });
        assert.equal((await h.request(path, "&hours=168&bootstrap=true")).status, 200);
        assert.equal(h.upstream.mock.callCount(), calls + 1);
        const upstreamUrl = new URL(h.upstream.mock.calls.at(-1).arguments[0]);
        assert.equal(upstreamUrl.searchParams.has("bootstrap"), false);
        assert.equal(upstreamUrl.pathname, path);
        h.reload();
        assert.equal((await h.request(path, "&hours=168&bootstrap=true")).status, 200);
        assert.equal(h.upstream.mock.callCount(), calls + 1);
        const data = await h.coordinator.load();
        assert.equal(data.resources[`1|${SITE}|${kind}`].bootstrap_attempted, true);
        assert.equal(data.resources[`1|other-site|${kind}`].fetched_at, null);
        assert.deepEqual(data.schedule, schedule);
    });

    test(`${kind} bootstrap retries are bounded and cannot be restarted by reads`, async (t) => {
        const h = await harness(t, { MAX_ATTEMPTS: "2" });
        await h.register();
        const path = `/rooftop_sites/${SITE}/${kind}`;
        const calls = h.upstream.mock.callCount();
        h.replies.push({ status: 502, payload: null });
        assert.equal((await h.request(path, "&hours=168&bootstrap=true")).status, 503);
        h.reload();
        assert.equal((await h.request(path, "&hours=168&bootstrap=true")).status, 503);
        assert.equal(h.upstream.mock.callCount(), calls + 1);
        h.replies.push({ status: 502, payload: null });
        await h.coordinator.alarm();
        h.reload();
        assert.equal((await h.request(path, "&hours=168&bootstrap=true")).status, 503);
        assert.equal(h.upstream.mock.callCount(), calls + 2);
        assert.equal(h.storage.alarm, null);
        assert.equal((await h.coordinator.load()).resources[`1|${SITE}|${kind}`].give_up, true);
    });

    test(`${kind} bootstrap retry recovery leaves other sites untouched`, async (t) => {
        const h = await harness(t);
        await h.register({ sites: [...DISCOVERY.sites, { resource_id: "other-site" }] });
        const path = `/rooftop_sites/${SITE}/${kind}`;
        const calls = h.upstream.mock.callCount();
        h.replies.push(new TypeError("Network failure"));
        const failed = await h.request(path, "&hours=168&bootstrap=true");
        assert.equal(failed.headers.get("x-proxy-last-fetch-status"), "retrying");
        const other = await h.request(`/rooftop_sites/other-site/${kind}`, "&hours=168&bootstrap=true");
        assert.equal(other.headers.get("x-proxy-last-fetch-status"), "not_fetched");
        const status = await (await h.request("/proxy_status")).json();
        assert.equal(status.resources[`account-1:other-site`][kind].attempt_result, "not_fetched");
        h.reload();
        h.replies.push({ status: 200, payload: payloadFor(kind) });
        await h.coordinator.alarm();
        assert.equal((await h.request(path, "&hours=168&bootstrap=true")).status, 200);
        assert.equal(h.upstream.mock.callCount(), calls + 2);
        assert.equal((await h.coordinator.load()).resources[`1|other-site|${kind}`].bootstrap_attempted, undefined);
        assert.equal(h.storage.alarm, null);
    });

    test(`${kind} concurrent bootstrap reads share one upstream acquisition`, async (t) => {
        const h = await harness(t);
        await h.register();
        const started = Promise.withResolvers();
        const pending = Promise.withResolvers();
        const calls = h.upstream.mock.callCount();
        h.upstream.mock.mockImplementationOnce(async () => {
            started.resolve();
            return pending.promise;
        });
        const path = `/rooftop_sites/${SITE}/${kind}`;
        const first = h.request(path, "&hours=168&bootstrap=true");
        await started.promise;
        const second = h.request(path, "&hours=168&bootstrap=true");
        pending.resolve(Response.json(payloadFor(kind)));
        assert.deepEqual((await Promise.all([first, second])).map((response) => response.status), [200, 200]);
        assert.equal(h.upstream.mock.callCount(), calls + 1);
    });

    test(`${kind} bootstrap reuses a scheduled collection without an extra call`, async (t) => {
        const h = await harness(t);
        await h.register();
        h.replies.push({ status: 200, payload: payloadFor(kind) });
        await h.coordinator.collectKind(kind);
        h.reload();
        const calls = h.upstream.mock.callCount();
        assert.equal((await h.request(`/rooftop_sites/${SITE}/${kind}`, "&hours=168&bootstrap=true")).status, 200);
        assert.equal(h.upstream.mock.callCount(), calls);
    });

    for (const query of ["&bootstrap=false", "&bootstrap=invalid", "&bootstrap=true&force=true"]) {
        test(`${kind} bootstrap does not collect for ${query}`, async (t) => {
            const h = await harness(t);
            await h.register();
            const calls = h.upstream.mock.callCount();
            assert.equal((await h.request(`/rooftop_sites/${SITE}/${kind}`, `&hours=168${query}`)).status, 503);
            assert.equal(h.upstream.mock.callCount(), calls);
            assert.equal((await h.coordinator.load()).resources[`1|${SITE}|${kind}`].bootstrap_attempted, undefined);
        });
    }

    for (const status of [401, 403, 429]) {
        test(`${kind} bootstrap cannot restart after terminal status ${status}`, async (t) => {
            const h = await harness(t);
            await h.register();
            const path = `/rooftop_sites/${SITE}/${kind}`;
            const calls = h.upstream.mock.callCount();
            h.replies.push({ status, payload: { response_status: { error_code: "TooManyRequests" } } });
            assert.equal((await h.request(path, "&hours=168&bootstrap=true")).status, status);
            h.reload();
            assert.equal((await h.request(path, "&hours=168&bootstrap=true")).status, status);
            assert.equal(h.upstream.mock.callCount(), calls + 1);
            assert.equal(h.storage.alarm, null);
        });
    }
}

test("both resource bootstrap requests can initialize concurrently without enabling actuals scheduling", async (t) => {
    const h = await harness(t);
    await h.register();
    const schedule = structuredClone((await h.coordinator.load()).schedule);
    const calls = h.upstream.mock.callCount();
    h.replies.push({ status: 200, payload: payloadFor("estimated_actuals") });
    h.replies.push({ status: 200, payload: payloadFor("forecasts") });
    const responses = await Promise.all(["estimated_actuals", "forecasts"].map(
        (kind) => h.request(`/rooftop_sites/${SITE}/${kind}`, "&hours=168&bootstrap=true"),
    ));
    assert.deepEqual(responses.map((response) => response.status), [200, 200]);
    assert.equal(h.upstream.mock.callCount(), calls + 2);
    assert.deepEqual((await h.coordinator.load()).schedule, schedule);
});

for (const { name, previousSecond, history, seconds, expectedSamples, expectedCount, expectedDelay } of [
    { name: "later phase", previousSecond: 0, seconds: [33, 33, 33], expectedSamples: 3, expectedCount: 3, expectedDelay: 48 },
    { name: "earlier phase", previousSecond: 45, seconds: [10, 10, 10], expectedSamples: 3, expectedCount: 3, expectedDelay: 25 },
    { name: "clustered phase", previousSecond: 0, seconds: [33, 34, 32], expectedSamples: 3, expectedCount: 3, expectedDelay: 49 },
    { name: "interrupted shift", previousSecond: 0, seconds: [33, 0, 33], expectedSamples: 180, expectedCount: 1003, expectedDelay: 15 },
    { name: "inconsistent shift", previousSecond: 0, seconds: [33, 40, 33], expectedSamples: 180, expectedCount: 1003, expectedDelay: 15 },
    { name: "small shift", previousSecond: 0, seconds: [3, 3, 3], expectedSamples: 180, expectedCount: 1003, expectedDelay: 15 },
    { name: "mixed old phases", previousSecond: 47, history: [...Array(150).fill(0), ...Array(30).fill(47)], seconds: [3, 3, 3], expectedSamples: 3, expectedCount: 3, expectedDelay: 18 },
]) {
    test(`tick timing history handles ${name}`, async (t) => {
        const h = await harness(t, { SCHEDULE_MODE: "all_day", TIMEZONE: "UTC" });
        await h.tick();
        const data = await h.coordinator.load();
        data.telemetry = { lastTickSecond: previousSecond, tickSecondSamples: history || Array(180).fill(previousSecond), observedCount: 1000 };
        await h.coordinator.save(data);
        const { telemetry: oldTelemetry, schedule: oldSchedule, ...oldState } = structuredClone(data);

        for (const [minute, second] of seconds.entries()) {
            t.mock.timers.setTime(NOW + minute * 60000 + second * 1000);
            h.reload();
            await h.tick();
        }

        const { telemetry, schedule, ...state } = await h.coordinator.load();
        assert.equal(telemetry.tickSecondSamples.length, expectedSamples);
        assert.equal(telemetry.observedCount, expectedCount);
        assert.equal(telemetry.lastTickSecond, seconds.at(-1));
        assert.deepEqual(telemetry.tickSecondSamples.slice(-3), seconds);
        assert.deepEqual(state, oldState);
        assert.deepEqual(schedule.forecastTimesUtc, oldSchedule.forecastTimesUtc);
        assert.deepEqual(schedule.forecastDone, oldSchedule.forecastDone);
        assert.equal((await h.request("/proxy_schedule")).headers.get("x-proxy-poll-delay-seconds"), String(expectedDelay));
        assert.equal(h.upstream.mock.callCount(), 0);
    });
}

for (const entrypoint of ["discovery", "resource"]) {
    test(`re-key through ${entrypoint} migrates caches and retires the old account`, async (t) => {
        const h = await harness(t);
        await h.register();
        for (const kind of ["forecasts", "estimated_actuals"]) {
            h.replies.push({ status: 200, payload: payloadFor(kind) });
            await h.coordinator.collectKind(kind);
        }
        const otherSite = "2222-2222-2222-2222";
        h.replies.push({ status: 200, payload: { sites: [{ resource_id: otherSite }] } });
        await h.request("/rooftop_sites", "", "3");
        const before = structuredClone(await h.coordinator.load());
        h.replies.push({ status: 200, payload: DISCOVERY });
        const path = entrypoint === "discovery" ? "/rooftop_sites" : `/rooftop_sites/${SITE}/forecasts`;
        assert.equal((await h.request(path, "&hours=24", "2")).status, 200);
        h.reload();
        const data = await h.coordinator.load();
        assert.deepEqual(data.accounts, { "2": [SITE], "3": [otherSite] });
        assert.deepEqual(data.retired_api_keys, ["1"]);
        assert.equal(Object.hasOwn(data.discovery_payloads, "1"), false);
        assert.equal(Object.hasOwn(data.account_last_requested_at, "1"), false);
        assert.deepEqual(data.schedule, before.schedule);
        assert.deepEqual(data.resources[`3|${otherSite}|forecasts`], before.resources[`3|${otherSite}|forecasts`]);
        for (const kind of ["forecasts", "estimated_actuals"]) {
            assert.equal(Object.hasOwn(data.resources, `1|${SITE}|${kind}`), false);
            const migrated = data.resources[`2|${SITE}|${kind}`];
            assert.deepEqual(migrated.payload, before.resources[`1|${SITE}|${kind}`].payload);
            assert.equal(migrated.last_success_at, before.resources[`1|${SITE}|${kind}`].last_success_at);
            assert.equal(migrated.api_key, "2");
            assert.deepEqual(await (await h.request(`/rooftop_sites/${SITE}/${kind}`, "&hours=24", "2")).json(), payloadFor(kind));
            for (const force of ["", "&force=true"]) {
                assert.equal((await h.request(`/rooftop_sites/${SITE}/${kind}`, `&hours=24${force}`)).status, 403);
            }
            h.replies.push({ status: 200, payload: payloadFor(kind, 4) });
            h.replies.push({ status: 200, payload: payloadFor(kind, 5) });
            await h.coordinator.collectKind(kind);
            const calls = h.upstream.mock.calls.slice(-2);
            assert.deepEqual(calls.map((entry) => new URL(entry.arguments[0]).searchParams.get("api_key")).sort(), ["2", "3"]);
        }
        const calls = h.upstream.mock.callCount();
        assert.equal((await h.request("/rooftop_sites")).status, 403);
        assert.equal((await h.request("/rooftop_sites", "&force=true")).status, 403);
        assert.equal(h.upstream.mock.callCount(), calls);
    });
}

test("an in-flight old-key collection cannot resurrect a retired registration", async (t) => {
    const h = await harness(t);
    await h.register();
    h.replies.push({ status: 200, payload: payloadFor("forecasts") });
    await h.coordinator.collectKind("forecasts");
    const started = Promise.withResolvers();
    const pending = Promise.withResolvers();
    h.upstream.mock.mockImplementationOnce(async () => {
        started.resolve();
        return pending.promise;
    });
    const collection = h.coordinator.collectKind("forecasts");
    await started.promise;
    h.replies.push({ status: 200, payload: DISCOVERY });
    assert.equal((await h.request("/rooftop_sites", "", "2")).status, 200);
    pending.resolve(Response.json(payloadFor("forecasts", 9)));
    await collection;
    h.reload();
    const data = await h.coordinator.load();
    assert.equal(Object.hasOwn(data.resources, `1|${SITE}|forecasts`), false);
    assert.deepEqual(data.resources[`2|${SITE}|forecasts`].payload, payloadFor("forecasts"));
    assert.equal((await h.request(`/rooftop_sites/${SITE}/forecasts`, "&hours=24&force=true")).status, 403);
});

for (const status of [401, 403, 502]) {
    test(`re-key restores last successful caches after old-key status ${status}`, async (t) => {
        const h = await harness(t);
        await h.register();
        h.replies.push({ status: 200, payload: payloadFor("forecasts") });
        await h.coordinator.collectKind("forecasts");
        h.replies.push({ status, payload: { error: "Old key failed" } });
        await h.coordinator.collectKind("forecasts");
        h.replies.push({ status: 200, payload: DISCOVERY });
        assert.equal((await h.request("/rooftop_sites", "", "2")).status, 200);
        h.reload();
        const data = await h.coordinator.load();
        const migrated = data.resources[`2|${SITE}|forecasts`];
        assert.equal(migrated.halted, false);
        assert.equal(migrated.retrying, false);
        assert.equal(migrated.give_up, false);
        assert.equal(data.retry.active, false);
        assert.equal(h.storage.alarm, null);
        assert.deepEqual(await (await h.request(`/rooftop_sites/${SITE}/forecasts`, "&hours=24", "2")).json(), payloadFor("forecasts"));
    });
}

for (const status of [401, 403]) {
    test(`failed re-key discovery with status ${status} leaves old registrations unchanged`, async (t) => {
        const h = await harness(t);
        await h.register();
        const before = structuredClone(await h.coordinator.load());
        h.replies.push({ status, payload: { error: "Invalid replacement key" } });
        assert.equal((await h.request("/rooftop_sites", "", "2")).status, status);
        assert.deepEqual(await h.coordinator.load(), before);
    });

    for (const force of ["", "&force=true"]) {
        test(`discovery does not hide status ${status} behind cached success (${force || "normal"})`, async (t) => {
            const h = await harness(t);
            await h.register();
            const payload = { error: "Invalid key" };
            h.replies.push({ status, payload });
            const response = await h.request("/rooftop_sites", force);
            assert.equal(response.status, status);
            assert.deepEqual(await response.json(), payload);
        });

        for (const kind of ["forecasts", "estimated_actuals"]) {
            test(`${kind} does not hide status ${status} behind cached success (${force || "normal"})`, async (t) => {
                const h = await harness(t);
                await h.register();
                h.replies.push({ status: 200, payload: payloadFor(kind) });
                await h.coordinator.collectKind(kind);
                const payload = { error: "Invalid key" };
                h.replies.push({ status, payload });
                await h.coordinator.collectKind(kind);
                h.reload();
                const response = await h.request(`/rooftop_sites/${SITE}/${kind}`, `&hours=24${force}`);
                assert.equal(response.status, status);
                assert.deepEqual(await response.json(), payload);
            });
        }
    }
}

for (const field of ["exceptions", "exceptionsUtc"]) {
    test(`UTC exception metadata preserves compatibility with stored ${field}`, async (t) => {
        const h = await harness(t, { SCHEDULE_EXCEPTIONS_UTC: '["07:40"]' });
        const stored = structuredClone(await h.coordinator.load());
        const builtAt = stored.schedule.builtAt;
        delete stored.schedule.exceptionsUtc;
        stored.schedule[field] = ["07:40"];
        await h.coordinator.save(stored);
        h.reload();

        const response = await h.request("/proxy_status");
        assert.equal(response.status, 200);
        const { schedule } = await response.json();
        assert.deepEqual(schedule.exceptionsUtc, ["07:40"]);
        assert.equal(Object.hasOwn(schedule, "exceptions"), false);
        assert.equal(schedule.builtAt, builtAt);
        const data = await h.coordinator.load();
        assert.deepEqual(data.schedule.exceptionsUtc, ["07:40"]);
        assert.equal(Object.hasOwn(data.schedule, "exceptions"), false);
        await h.coordinator.save(data);
        h.reload();
        assert.deepEqual((await h.coordinator.load()).schedule.exceptionsUtc, ["07:40"]);
    });
}

for (const { name, exceptions, localExceptions = "[]", additional } of [
    { name: "no exceptions", exceptions: "[]", additional: [] },
    { name: "JSON daily exceptions", exceptions: '["07:40","07:40","07:29"]', additional: ["07:40"] },
    { name: "CSV daily exceptions", exceptions: "07:40,07:29,07:40", additional: ["07:40"] },
    { name: "date-specific exceptions", exceptions: '["2026-11-22T07:40:00Z","2026-11-23T08:40:00Z"]', additional: ["07:40"] },
    { name: "outside daylight", exceptions: '["12:40"]', additional: ["12:40"] },
    { name: "combined UTC and local exceptions", exceptions: '["08:40"]', localExceptions: '["18:40","18:29"]', additional: ["07:40", "08:40"] },
]) {
    test(`daylight schedule uses eight intervals plus ${name}`, async (t) => {
        const h = await harness(t, {
            SCHEDULE_MODE: "daylight", LATITUDE: "-37.8136", LONGITUDE: "144.9631",
            TIMEZONE: "Australia/Melbourne", UPDATE_DIVISIONS: "8", ENABLE_ESTIMATED_ACTUALS: "true",
        });
        t.mock.timers.setTime(Date.parse("2026-11-22T00:00:00Z"));
        const previous = await h.coordinator.rebuildScheduleIfNeeded();
        const actualsSeconds = previous.schedule.actualsTimesSecondOfDay;
        h.coordinator.env.SCHEDULE_EXCEPTIONS_UTC = exceptions;
        h.coordinator.env.SCHEDULE_EXCEPTIONS_LOCAL_TZ = localExceptions;
        h.reload();
        const data = await h.coordinator.rebuildScheduleIfNeeded();
        assert.deepEqual(data.schedule.forecastTimesUtc, [
            "00:19", "02:07", "03:54", "05:42", "07:29", "18:56", "20:44", "22:31", ...additional,
        ].sort());
        assert.deepEqual(data.schedule.actualsTimesSecondOfDay, actualsSeconds);
    });
}

for (const { name, day, timezone, local, utc = "[]", expected } of [
    { name: "summer DST and UTC deduplication", day: "2026-11-22", timezone: "Australia/Melbourne", local: '["18:40","18:40","11:00"]', utc: '["07:40"]', expected: ["00:00", "07:40"] },
    { name: "winter standard time", day: "2026-06-14", timezone: "Australia/Melbourne", local: '["18:40"]', expected: ["00:00", "08:40"] },
    { name: "daily local midnight crosses UTC date", day: "2026-11-22", timezone: "Australia/Melbourne", local: "00:20,18:40", expected: ["00:00", "07:40", "13:20"] },
    { name: "date-specific local timestamp", day: "2026-11-22", timezone: "Australia/Melbourne", local: '["2026-11-23T00:20:00","2026-11-24T00:20:00"]', expected: ["00:00", "13:20"] },
    { name: "negative offset crosses UTC date", day: "2026-11-23", timezone: "America/New_York", local: '["2026-11-22T23:20:00"]', expected: ["00:00", "04:20"] },
    { name: "nonexistent spring time", day: "2026-03-08", timezone: "America/New_York", local: '["02:30"]', expected: ["00:00"] },
    { name: "first occurrence of repeated autumn time", day: "2026-11-01", timezone: "America/New_York", local: '["01:30","2026-11-01T01:30:00"]', expected: ["00:00", "05:30"] },
    { name: "first occurrence before UTC midnight", day: "2026-10-24", timezone: "Antarctica/Troll", local: '["01:30"]', expected: ["00:00", "23:30"] },
    { name: "second occurrence after UTC midnight is omitted", day: "2026-10-25", timezone: "Antarctica/Troll", local: '["01:30","2026-10-25T01:30:00"]', expected: ["00:00"] },
    { name: "invalid local entries", day: "2026-11-22", timezone: "Australia/Melbourne", local: '["25:00","bad","2026-02-30T18:40:00","2026-11-22T18:40:00Z"]', expected: ["00:00"] },
]) {
    test(`local timezone exceptions handle ${name}`, async (t) => {
        const h = await harness(t, { FORECAST_CRONS: "0 0 * * *", TIMEZONE: timezone });
        t.mock.timers.setTime(Date.parse(`${day}T00:00:00Z`));
        await h.coordinator.rebuildScheduleIfNeeded();
        h.coordinator.env.SCHEDULE_EXCEPTIONS_LOCAL_TZ = local;
        h.coordinator.env.SCHEDULE_EXCEPTIONS_UTC = utc;
        h.reload();
        const data = await h.coordinator.rebuildScheduleIfNeeded();
        assert.deepEqual(data.schedule.forecastTimesUtc, expected);
        assert.deepEqual(data.schedule.actualsTimesUtc, []);
        const headers = (await h.request("/schedule")).headers;
        assert.equal(headers.get("x-proxy-forecast-times-utc"), expected.join(","));
    });
}

for (const { name, timezone, exceptions, error } of [
    { name: "missing timezone", timezone: "", exceptions: '["18:40"]', error: /TIMEZONE is required when SCHEDULE_EXCEPTIONS_LOCAL_TZ is configured/ },
    { name: "invalid timezone", timezone: "Invalid/Timezone", exceptions: '["18:40"]', error: RangeError },
]) {
    test(`local timezone exceptions reject ${name}`, async (t) => {
        await assert.rejects(harness(t, { TIMEZONE: timezone, SCHEDULE_EXCEPTIONS_LOCAL_TZ: exceptions }), error);
    });
}

test("empty local timezone exceptions do not require a timezone in cron mode", async (t) => {
    const h = await harness(t, { FORECAST_CRONS: "0 0 * * *", SCHEDULE_EXCEPTIONS_LOCAL_TZ: "[]" });
    assert.deepEqual((await h.coordinator.load()).schedule.forecastTimesUtc, ["00:00"]);
});

for (const mode of ["daylight", "all_day"]) {
    test(`${mode} actuals collect in the advertised minute before the proxy-follow read`, async (t) => {
        const h = await harness(t, {
            SCHEDULE_MODE: mode, LATITUDE: "-37.8136", LONGITUDE: "144.9631",
            TIMEZONE: "Australia/Melbourne", UPDATE_DIVISIONS: "8",
            ENABLE_ESTIMATED_ACTUALS: "true", ACTUALS_DELAY: "0",
        });
        t.mock.timers.setTime(Date.parse("2026-11-22T13:00:00Z"));
        const data = await h.coordinator.rebuildScheduleIfNeeded();
        assert.equal(data.schedule.actualsTimesSecondOfDay.length, 1);
        const [actualsSecond] = data.schedule.actualsTimesSecondOfDay;
        assert.equal(actualsSecond % 60, 0);
        const midnight = Date.parse(`${data.schedule.dayUtc}T00:00:00Z`);
        const advertisedAt = Date.parse(`${data.schedule.dayUtc}T${data.schedule.actualsTimesUtc[0]}:00Z`);
        assert.equal(advertisedAt, midnight + actualsSecond * 1000);

        h.replies.push({ status: 200, payload: DISCOVERY });
        assert.equal((await h.request("/rooftop_sites")).status, 200);
        t.mock.timers.setTime(advertisedAt + 13000);
        h.replies.push({ status: 200, payload: payloadFor("estimated_actuals") });
        await h.tick();
        assert.equal(data.resources[`1|${SITE}|estimated_actuals`].last_success_at, new Date().toISOString());

        const headers = (await h.request("/schedule")).headers;
        assert.equal(headers.get("x-proxy-estimated-actuals-times-utc"), data.schedule.actualsTimesUtc[0]);
        assert.equal(headers.get("x-proxy-poll-delay-seconds"), "28");
        t.mock.timers.setTime(advertisedAt + 28000);
        assert.equal((await h.request(`/rooftop_sites/${SITE}/estimated_actuals`, "&hours=168")).status, 200);
        assert.equal(h.upstream.mock.callCount(), 2);
    });
}

test("forecast exception triggers collection without changing the actuals schedule", async (t) => {
    const h = await harness(t, {
        FORECAST_CRONS: "0 13 * * *", ACTUALS_CRONS: "0 14 * * *",
        ENABLE_ESTIMATED_ACTUALS: "true", SCHEDULE_EXCEPTIONS_UTC: '["12:01"]',
    });
    h.replies.push({ status: 200, payload: DISCOVERY });
    assert.equal((await h.request("/rooftop_sites")).status, 200);
    t.mock.timers.tick(60000);
    h.replies.push({ status: 200, payload: payloadFor("forecasts") });
    await h.tick();
    const data = await h.coordinator.load();
    assert.deepEqual(data.schedule.forecastTimesUtc, ["12:01", "13:00"]);
    assert.deepEqual(data.schedule.actualsTimesUtc, ["14:00"]);
    assert.equal(data.resources[`1|${SITE}|forecasts`].last_success_at, new Date().toISOString());
    assert.equal(data.resources[`1|${SITE}|estimated_actuals`].last_success_at, null);
    assert.equal(h.upstream.mock.callCount(), 2);
});

test("daylight schedule rolls over and collects via cron without daily client requests", async (t) => {
    const h = await harness(t, {
        SCHEDULE_MODE: "daylight", LATITUDE: "-33.856784", LONGITUDE: "151.215297",
        TIMEZONE: "Australia/Sydney", UPDATE_DIVISIONS: "9",
    });
    await h.register();
    const previous = structuredClone((await h.coordinator.load()).schedule);
    t.mock.timers.tick(12 * 3600000 + 46000);
    h.reload();
    await h.tick();
    const rebuilt = structuredClone((await h.coordinator.load()).schedule);
    assert.equal(rebuilt.dayUtc, "2026-11-13");
    assert.equal(rebuilt.builtAt, "2026-11-13T00:00:46.000Z");
    assert.notEqual(rebuilt.builtAt, previous.builtAt);
    assert.equal(rebuilt.forecastTimesUtc.length, 9);
    assert.equal(h.upstream.mock.callCount(), 1);
    assert.equal((await h.request("/proxy_schedule")).status, 204);
    assert.deepEqual((await h.coordinator.load()).schedule, rebuilt);
    const collectionAt = Date.parse(rebuilt.nextForecastAt) + 46000;
    assert.ok(collectionAt > Date.now());
    t.mock.timers.tick(collectionAt - Date.now());
    h.replies.push({ status: 200, payload: payloadFor("forecasts") });
    await h.tick();
    assert.equal(h.upstream.mock.callCount(), 2);
    assert.equal((await h.coordinator.load()).resources[`1|${SITE}|forecasts`].last_success_at, new Date().toISOString());
});

for (const { mode, kind } of [
    { mode: "cron", kind: "forecasts" },
    { mode: "all_day", kind: "forecasts" },
    { mode: "cron", kind: "estimated_actuals" },
]) {
    for (const scenario of ["rollover", "configuration change"]) {
        for (const second of [0, 13, 59]) {
            test(`${mode} ${kind} rebuild at ${scenario} second ${second} collects the current minute once`, async (t) => {
                const h = await harness(t, {
                    SCHEDULE_MODE: mode, TIMEZONE: "UTC", UPDATE_DIVISIONS: "3",
                    FORECAST_CRONS: kind === "forecasts" ? "0 0,12 * * *" : "0 13 * * *",
                    ACTUALS_CRONS: "0 0,12 * * *",
                    ENABLE_ESTIMATED_ACTUALS: String(kind === "estimated_actuals"),
                });
                await h.register();
                const at = scenario === "rollover" ? NOW + 12 * 3600000 : NOW;
                t.mock.timers.setTime(at + second * 1000);
                h.coordinator.env.POLL_DELAY_SECONDS = "31";
                h.replies.push({ status: 200, payload: payloadFor(kind) });
                await h.tick();
                assert.equal(h.upstream.mock.callCount(), 2);
                const data = await h.coordinator.load();
                const doneField = kind === "forecasts" ? "forecastDone" : "actualsDone";
                const slot = `${data.schedule.dayUtc}:${scenario === "rollover" ? 0 : 43200}`;
                assert.ok(data.schedule[doneField].includes(slot));
                assert.equal(data.resources[`1|${SITE}|${kind}`].last_success_at, new Date().toISOString());

                h.coordinator.env.POLL_DELAY_SECONDS = "32";
                h.reload();
                await h.tick();
                assert.equal(h.upstream.mock.callCount(), 2);
                assert.ok((await h.coordinator.load()).schedule[doneField].includes(slot));
            });
        }
    }
}

test("schedule rebuilds after poll delay configuration changes", async (t) => {
    const h = await harness(t, { POLL_DELAY_SECONDS: "30", POLL_DELAY_MIN_SECONDS: "15" });
    const previous = structuredClone((await h.coordinator.load()).schedule);

    h.coordinator.env.POLL_DELAY_SECONDS = "45";
    h.coordinator.env.POLL_DELAY_MIN_SECONDS = "20";
    h.reload();
    t.mock.timers.tick(1000);
    await h.tick();

    const rebuilt = (await h.coordinator.load()).schedule;
    assert.notEqual(rebuilt.configKey, previous.configKey);
    assert.notEqual(rebuilt.builtAt, previous.builtAt);
    assert.equal((await h.request("/proxy_schedule")).headers.get("x-proxy-poll-delay-seconds"), "45");
});

for (const { enabled, kinds } of [
    { enabled: "false", kinds: ["forecasts"] },
    { enabled: "true", kinds: ["forecasts", "estimated_actuals"] },
]) {
    test(`discovery alone activates scheduled resource collection (actuals ${enabled})`, async (t) => {
        const h = await harness(t, {
            FORECAST_CRONS: "1 12 * * *", ACTUALS_CRONS: "1 12 * * *", ENABLE_ESTIMATED_ACTUALS: enabled,
        });
        h.replies.push({ status: 200, payload: DISCOVERY });
        assert.equal((await h.request("/rooftop_sites")).status, 200);
        const resources = (await h.coordinator.load()).resources;
        assert.deepEqual(Object.keys(resources), [`1|${SITE}|forecasts`, `1|${SITE}|estimated_actuals`]);
        assert.equal(resources[`1|${SITE}|forecasts`].registered_at, new Date(NOW).toISOString());
        assert.equal(Object.hasOwn(resources[`1|${SITE}|forecasts`], "last_requested_at"), false);
        assert.equal(h.upstream.mock.callCount(), 1);
        h.reload();
        t.mock.timers.tick(60000);
        for (const kind of kinds) {
            h.replies.push({ status: 200, payload: payloadFor(kind) });
        }
        await h.tick();
        assert.equal(h.upstream.mock.callCount(), 1 + kinds.length);
        for (const kind of kinds) {
            assert.equal((await h.coordinator.load()).resources[`1|${SITE}|${kind}`].last_success_at, new Date().toISOString());
        }
        assert.equal(h.replies.length, 0);
    });
}

for (const activity of ["downstream", "upstream"]) {
    test(`${activity} activity preserves only the active key/site pair`, async (t) => {
        const h = await harness(t);
        const peer = "2222-2222-2222-2222";
        await h.register({ sites: [...DISCOVERY.sites, { resource_id: peer }] });
        t.mock.timers.tick(23 * 3600000);
        if (activity === "downstream") {
            await h.request(`/rooftop_sites/${SITE}/estimated_actuals`, "&hours=24");
        } else {
            h.replies.push(
                { status: 200, payload: payloadFor("forecasts") },
                { status: 403, payload: {} },
            );
            await h.coordinator.collectKind("forecasts");
        }
        h.reload();
        t.mock.timers.tick(3600000);
        await h.coordinator.rebuildScheduleIfNeeded();
        const data = await h.coordinator.load();
        assert.deepEqual(Object.values(data.resources).map((resource) => resource.site), [SITE, SITE]);
        assert.deepEqual(data.accounts["1"], [SITE, peer]);
        assert.equal(h.replies.length, 0);
    });
}

test("expired key/site caches and retry alarms are removed at 24 hours", async (t) => {
    const h = await harness(t);
    h.replies.push({ status: 200, payload: DISCOVERY });
    assert.equal((await h.request("/rooftop_sites")).status, 200);
    h.replies.push({ status: 500, payload: {} });
    await h.coordinator.collectKind("forecasts");
    assert.notEqual(h.storage.alarm, null);
    t.mock.timers.tick(86400000 - 1);
    await h.coordinator.rebuildScheduleIfNeeded();
    assert.equal(Object.keys((await h.coordinator.load()).resources).length, 2);
    t.mock.timers.tick(1);
    await h.coordinator.alarm();
    const data = await h.coordinator.load();
    assert.deepEqual(data.resources, {});
    assert.deepEqual(data.accounts, {});
    assert.deepEqual(data.discovery_payloads, {});
    assert.deepEqual(data.account_last_requested_at, {});
    assert.equal(data.retry.active, false);
    assert.equal(h.storage.alarm, null);
    assert.equal(h.upstream.mock.callCount(), 2);
});

test("a new key and site ID remain independent of an expired site's metadata", async (t) => {
    const h = await harness(t);
    const metadata = { name: "Home", latitude: -33.8, longitude: 151.2, tilt: 20, capacity_dc: 6 };
    await h.register({ sites: [{ ...metadata, resource_id: SITE }] });
    t.mock.timers.tick(23 * 3600000);
    const newSite = "2222-2222-2222-2222";
    const discovery = { sites: [{ ...metadata, resource_id: newSite }] };
    h.replies.push({ status: 200, payload: discovery });
    await h.coordinator.discoveryResponse("https://proxy.test/rooftop_sites?api_key=2");
    await h.coordinator.resourceResponse(
        `https://proxy.test/rooftop_sites/${newSite}/forecasts?api_key=2&hours=24`, newSite, "forecasts",
    );
    t.mock.timers.tick(3600000);
    await h.coordinator.rebuildScheduleIfNeeded();
    const data = await h.coordinator.load();
    assert.deepEqual(Object.keys(data.accounts), ["2"]);
    assert.deepEqual(data.discovery_payloads["2"], discovery);
    assert.deepEqual(Object.keys(data.resources), [`2|${newSite}|forecasts`, `2|${newSite}|estimated_actuals`]);
});

test("discovery and invalid resource requests do not refresh site activity", async (t) => {
    const h = await harness(t);
    await h.register();
    t.mock.timers.tick(23 * 3600000);
    h.replies.push({ status: 200, payload: DISCOVERY });
    await h.request("/rooftop_sites");
    assert.equal((await h.request(`/rooftop_sites/${SITE}/forecasts`, "&hours=0")).status, 400);
    t.mock.timers.tick(3600000);
    await h.coordinator.runTick();
    const data = await h.coordinator.load();
    assert.deepEqual(data.resources, {});
    assert.deepEqual(data.discovery_payloads["1"], DISCOVERY);
    assert.equal(h.upstream.mock.callCount(), 2);
});

for (const kind of ["forecasts", "estimated_actuals"]) {
    for (const { name, failure } of [
        { name: "connection", failure: () => new TypeError("fetch failed") },
        {
            name: "response body", failure: () => new Response(new ReadableStream({
                start(controller) { controller.error(new Error("Body read failed")); },
            })),
        },
    ]) {
        test(`${kind} ${name} failures follow coordinated retry, recovery and give-up`, async (t) => {
            const h = await harness(t, { MAX_ATTEMPTS: "3" });
            await h.register();
            h.replies.push({ status: 200, payload: payloadFor(kind) });
            await h.coordinator.collectKind(kind);
            const lastSuccess = new Date().toISOString();

            for (const attempt of [1, 2]) {
                h.replies.push(failure());
                await h.coordinator.collectKind(kind);
                h.reload();
                const data = await h.coordinator.load();
                const resource = data.resources[`1|${SITE}|${kind}`];
                assert.equal(data.retry.active, true);
                assert.equal(data.retry.attempts, attempt);
                assert.deepEqual(data.retry.kinds, [kind]);
                assert.ok(h.storage.alarm > Date.now());
                assert.equal(resource.status, 502);
                assert.equal(resource.attempt_result, "retrying");
                assert.equal(resource.consecutive_failures, attempt);
                assert.equal(resource.in_flight, false);
                assert.equal(resource.halted, false);
                assert.equal(resource.payload, null);
                assert.equal(resource.last_success_at, lastSuccess);
                assert.equal((await h.request(`/rooftop_sites/${SITE}/${kind}`, "&hours=24")).status, 503);
                assert.deepEqual(await (await h.request(`/rooftop_sites/${SITE}/${kind}`, "&hours=24&force=true")).json(), payloadFor(kind));
                t.mock.timers.setTime(h.storage.alarm);
            }

            h.replies.push({ status: 200, payload: payloadFor(kind, 4) });
            await h.coordinator.alarm();
            const recovered = await h.coordinator.load();
            assert.equal(recovered.retry.active, false);
            assert.equal(h.storage.alarm, null);
            assert.equal(recovered.resources[`1|${SITE}|${kind}`].attempt_result, "retry_success");
            assert.deepEqual(await (await h.request(`/rooftop_sites/${SITE}/${kind}`, "&hours=24")).json(), payloadFor(kind, 4));

            h.coordinator.env.MAX_ATTEMPTS = "2";
            h.replies.push(failure());
            await h.coordinator.collectKind(kind);
            t.mock.timers.setTime(h.storage.alarm);
            h.replies.push(failure());
            await h.coordinator.alarm();
            h.reload();
            const exhausted = await h.coordinator.load();
            assert.equal(exhausted.retry.active, false);
            assert.equal(h.storage.alarm, null);
            assert.equal(exhausted.resources[`1|${SITE}|${kind}`].attempt_result, "give_up");
            assert.equal(exhausted.resources[`1|${SITE}|${kind}`].give_up, true);
            assert.equal(exhausted.resources[`1|${SITE}|${kind}`].in_flight, false);
        });
    }
}

test("retry-after header is honoured over local backoff", async (t) => {
    t.mock.method(Math, "random", () => 0);
    const h = await harness(t, { RETRY_BACKOFF_SECONDS: "1", MAX_ATTEMPTS: "5" });
    await h.register();
    h.replies.push({
        status: 429,
        payload: { error: "Throttled" },
        headers: { "retry-after": "120" },
    });
    await h.coordinator.collectKind("forecasts");

    const data = await h.coordinator.load();
    assert.equal(data.retry.active, true);
    assert.equal(data.retry.attempts, 1);
    assert.ok(h.storage.alarm !== null);
    assert.ok(h.storage.alarm >= NOW + 120000);
    assert.deepEqual(
        console.log.mock.calls.find((entry) => entry.arguments[0] === "[proxy-js] retry scheduled")?.arguments[1],
        {
            nextAttemptAt: new Date(h.storage.alarm).toISOString(),
            inSeconds: (h.storage.alarm - NOW) / 1000,
            attempt: 2,
            maxAttempts: 5,
            kinds: ["forecasts"],
        },
    );
});

test("max attempts boundary transitions to give_up and clears alarm", async (t) => {
    t.mock.method(Math, "random", () => 0);
    const h = await harness(t, { RETRY_BACKOFF_SECONDS: "1", MAX_ATTEMPTS: "2" });
    await h.register();

    h.replies.push({ status: 500, payload: { error: "Unavailable" } });
    await h.coordinator.collectKind("forecasts");
    let data = await h.coordinator.load();
    let forecast = data.resources[`1|${SITE}|forecasts`];
    assert.equal(data.retry.active, true);
    assert.equal(data.retry.attempts, 1);
    assert.equal(forecast.retrying, true);
    assert.equal(forecast.give_up, false);
    assert.ok(h.storage.alarm !== null);

    h.replies.push({ status: 500, payload: { error: "Unavailable" } });
    await h.coordinator.collectKind("forecasts");
    data = await h.coordinator.load();
    forecast = data.resources[`1|${SITE}|forecasts`];
    assert.equal(data.retry.active, false);
    assert.equal(data.retry.attempts, 0);
    assert.equal(forecast.attempt_result, "give_up");
    assert.equal(forecast.retrying, false);
    assert.equal(forecast.give_up, true);
    assert.equal(h.storage.alarm, null);
});

test("alarm only runs active retry kinds and preserves other kind state", async (t) => {
    const h = await harness(t);
    await h.register();

    h.replies.push({ status: 200, payload: payloadFor("estimated_actuals", 4) });
    await h.coordinator.collectKind("estimated_actuals");
    const before = structuredClone((await h.coordinator.load()).resources[`1|${SITE}|estimated_actuals`]);

    h.replies.push({ status: 500, payload: { error: "Unavailable" } });
    await h.coordinator.collectKind("forecasts");

    const scheduledAt = h.storage.alarm;
    t.mock.timers.tick(scheduledAt - Date.now() + 1250);
    h.replies.push({ status: 200, payload: payloadFor("forecasts", 7) });
    await h.coordinator.alarm();

    assert.deepEqual(
        console.log.mock.calls.find((entry) => entry.arguments[0] === "[proxy-js] retry alarm")?.arguments[1],
        {
            at: new Date(scheduledAt + 1250).toISOString(),
            scheduledAt: new Date(scheduledAt).toISOString(),
            lateByMs: 1250,
            attempt: 2,
            kinds: ["forecasts"],
        },
    );
    const data = await h.coordinator.load();
    const forecast = data.resources[`1|${SITE}|forecasts`];
    const actuals = data.resources[`1|${SITE}|estimated_actuals`];
    assert.equal(data.retry.active, false);
    assert.equal(forecast.attempt_result, "retry_success");
    assert.deepEqual(actuals, before);
});

test("runTick suppresses scheduled collection while retry is active", async (t) => {
    const h = await harness(t);
    await h.register();

    h.replies.push({ status: 500, payload: { error: "Unavailable" } });
    await h.coordinator.collectKind("forecasts");

    const calls = h.upstream.mock.callCount();
    await h.coordinator.runTick(new Date(NOW));
    assert.equal(h.upstream.mock.callCount(), calls);
});

test("forecast and estimated_actuals slicing keeps strict boundary semantics", async (t) => {
    const h = await harness(t);
    await h.register();

    const forecastPayload = {
        forecasts: [
            { id: "boundary-excluded", period_end: "2026-11-12T13:30:00Z", period: "PT30M" },
            { id: "included", period_end: "2026-11-12T12:30:00Z", period: "PT30M" },
        ],
    };
    h.replies.push({ status: 200, payload: forecastPayload });
    await h.coordinator.collectKind("forecasts");
    const forecastResp = await h.request(`/rooftop_sites/${SITE}/forecasts`, "&hours=1");
    const forecastRows = (await forecastResp.json()).forecasts;
    assert.deepEqual(forecastRows.map((row) => row.id), ["included"]);

    const actualsPayload = {
        estimated_actuals: [
            { id: "boundary-excluded", period_end: "2026-11-12T11:00:00Z", period: "PT30M" },
            { id: "included-now", period_end: "2026-11-12T12:00:00Z", period: "PT30M" },
            { id: "included-mid", period_end: "2026-11-12T11:30:00Z", period: "PT30M" },
        ],
    };
    h.replies.push({ status: 200, payload: actualsPayload });
    await h.coordinator.collectKind("estimated_actuals");
    const actualsResp = await h.request(`/rooftop_sites/${SITE}/estimated_actuals`, "&hours=1");
    const actualRows = (await actualsResp.json()).estimated_actuals;
    assert.deepEqual(actualRows.map((row) => row.id), ["included-now", "included-mid"]);
});

test("discovery preserves upstream failures when force is disabled or invalid", async (t) => {
    for (const force of ["", "&force=false", "&force=0", "&force=off", "&force=no", "&force=invalid"]) {
        await t.test(force || "no force", async (tt) => {
            const h = await harness(tt);
            await h.register();
            h.replies.push({ status: 429, payload: { error: "Throttled" } });
            assert.equal((await h.request("/rooftop_sites", force)).status, 429);
        });
    }
});

test("forced discovery semantics are consolidated", async (t) => {
    await t.test("falls back to latest cached payload across upstream failures and reload", async (tt) => {
        const h = await harness(tt);
        await h.register();
        const latest = { sites: [{ ...DISCOVERY.sites[0], name: "Renamed home" }] };
        await h.register(latest);
        for (const reply of [
            { status: 429, payload: { error: "Throttled" } },
            { status: 500, payload: { error: "Unavailable" } },
            { status: 200, payload: { sites: [{}] } },
            { status: 200, payload: {} },
        ]) {
            h.replies.push(reply);
            assert.notEqual((await h.request("/rooftop_sites")).status, 200);
            h.reload();
            await h.coordinator.load();
            h.replies.push(reply);
            const response = await assertReadOnly(h, () => h.request("/rooftop_sites", "&force=true"), 1);
            assert.equal(response.status, 200);
            assert.equal(response.headers.get("cache-control"), "no-store");
            assert.deepEqual(await response.json(), latest);
        }
        h.replies.push(new Error("Connection failed"));
        await assert.rejects(h.request("/rooftop_sites"), /Connection failed/);
        h.replies.push(new Error("Connection failed"));
        const response = await assertReadOnly(h, () => h.request("/rooftop_sites", "&force=true"), 1);
        assert.deepEqual(await response.json(), latest);
    });

    await t.test("returns live updates, persists them, and then falls back", async (tt) => {
        const h = await harness(tt);
        const peer = "2222-2222-2222-2222";
        for (const payload of [DISCOVERY, { sites: [{ resource_id: peer, name: "New site" }] }, { sites: [] }]) {
            h.replies.push({ status: 200, payload });
            const calls = h.upstream.mock.callCount();
            const response = await h.request("/rooftop_sites", "&force=true");
            assert.equal(response.status, 200);
            assert.equal(h.upstream.mock.callCount(), calls + 1);
            assert.deepEqual(await response.json(), payload);
            const data = await h.coordinator.load();
            assert.deepEqual(data.discovery_payloads["1"], payload);
            assert.deepEqual(data.accounts["1"], payload.sites.map((site) => site.resource_id));
            assert.deepEqual(Object.keys(data.resources), payload.sites.flatMap((site) => [
                `1|${site.resource_id}|forecasts`, `1|${site.resource_id}|estimated_actuals`,
            ]));
            h.reload();
            await h.coordinator.load();
            h.replies.push({ status: 502, payload: {} });
            const fallback = await assertReadOnly(h, () => h.request("/rooftop_sites", "&force=true"), 1);
            assert.equal(fallback.status, 200);
            assert.deepEqual(await fallback.json(), payload);
        }
    });

    await t.test("is account-isolated and supports empty successful site list", async (tt) => {
        const h = await harness(tt);
        await h.register({ sites: [] });
        h.replies.push({ status: 429, payload: { error: "Throttled" } });
        const response = await assertReadOnly(h, () => h.request("/rooftop_sites", "&force"), 1);
        assert.equal(response.status, 200);
        assert.deepEqual(await response.json(), { sites: [] });
        h.replies.push({ status: 403, payload: { error: "Forbidden" } });
        const missing = await assertReadOnly(h, () => h.coordinator.discoveryResponse(
            "https://proxy.test/rooftop_sites?api_key=2&force=true",
        ), 1);
        assert.equal(missing.status, 403);
        assert.deepEqual(await missing.json(), { error: "Forbidden" });
    });

    await t.test("without cache preserves connection errors", async (tt) => {
        const h = await harness(tt);
        h.replies.push(new Error("Connection failed"));
        await assert.rejects(h.request("/rooftop_sites", "&force=true"), /Connection failed/);
        assert.equal(h.upstream.mock.callCount(), 1);
    });
});

for (const kind of ["forecasts", "estimated_actuals"]) {
    test(`forced ${kind} semantics are consolidated`, async (t) => {
        const failures = [
            { name: "retrying", status: 502, payload: { error: "Unavailable" } },
            { name: "throttled", status: 429, payload: { error: "Throttled" } },
            { name: "budget_exhausted", status: 429, payload: { response_status: { error_code: "TooManyRequests" } } },
            { name: "permanent_error", status: 404, payload: { error: "Not found" } },
            { name: "give_up", status: 500, payload: { error: "Unavailable" }, maxAttempts: "1" },
            { name: "invalid_success", status: 200, payload: {} },
        ];

        await t.test("retains cached success across collection failure states", async (tt) => {
            for (const failure of failures) {
                await tt.test(failure.name, async (ttt) => {
                    const h = await harness(ttt, { MAX_ATTEMPTS: failure.maxAttempts || "5" });
                    await h.register();
                    const payload = payloadFor(kind);
                    h.replies.push({ status: 200, payload });
                    await h.coordinator.collectKind(kind);
                    h.replies.push(failure);
                    await h.coordinator.collectKind(kind);
                    const path = `/rooftop_sites/${SITE}/${kind}`;
                    assert.notEqual((await h.request(path, "&hours=24")).status, 200);
                    h.reload();
                    await h.coordinator.load();
                    const response = await assertReadOnly(h, () => h.request(path, "&hours=24&force=true"));
                    assert.equal(response.status, 200);
                    assert.deepEqual(await response.json(), payload);
                    assert.equal(response.headers.get("x-proxy-upstream-status"), String(failure.status === 200 ? 502 : failure.status));
                    assert.equal(response.headers.get("x-proxy-last-success-at"), new Date(NOW).toISOString());
                    assert.equal(response.headers.get("x-proxy-hours-truncated"), "true");
                    assert.notEqual(response.headers.get("x-proxy-cache-hours"), "0");
                });
            }
        });

        await t.test("uses latest success and preserves hours slicing", async (tt) => {
            const h = await harness(tt);
            await h.register();
            for (const power of [1, 3]) {
                h.replies.push({ status: 200, payload: payloadFor(kind, power) });
                await h.coordinator.collectKind(kind);
                h.replies.push({ status: 502, payload: {} });
                await h.coordinator.collectKind(kind);
            }
            const path = `/rooftop_sites/${SITE}/${kind}`;
            const response = await assertReadOnly(h, () => h.request(path, "&hours=24&force=1"));
            assert.deepEqual(await response.json(), payloadFor(kind, 3));
            const narrow = await h.request(path, "&hours=0.1&force=yes");
            const expected = kind === "forecasts" ? payloadFor(kind, 3) : { [kind]: [] };
            assert.deepEqual(await narrow.json(), expected);
        });

        await t.test("without prior success returns 503 and keeps account isolation", async (tt) => {
            const h = await harness(tt);
            const path = `/rooftop_sites/${SITE}/${kind}`;
            assert.equal((await assertReadOnly(h, () => h.request(path, "&hours=24&force=true"))).status, 503);
            await h.register();
            h.replies.push({ status: 429, payload: {} });
            await h.coordinator.collectKind(kind);
            assert.equal((await assertReadOnly(h, () => h.request(path, "&hours=24&force=true"))).status, 503);
            assert.equal((await h.request(path, "&hours=24")).status, 429);
            const other = await assertReadOnly(h, () => h.coordinator.resourceResponse(
                `https://proxy.test${path}?api_key=2&hours=24&force=true`, SITE, kind,
            ));
            assert.equal(other.status, 503);
        });

        await t.test("supports in-flight and pre-upgrade success fallback", async (tt) => {
            const h = await harness(tt);
            await h.register();
            h.replies.push({ status: 200, payload: payloadFor(kind) });
            await h.coordinator.collectKind(kind);
            const data = await h.coordinator.load();
            const resource = data.resources[`1|${SITE}|${kind}`];
            delete resource.last_success_cache;
            resource.in_flight = true;
            const path = `/rooftop_sites/${SITE}/${kind}`;
            const response = await assertReadOnly(h, () => h.request(path, "&hours=24&force=on"));
            assert.equal(response.headers.get("x-proxy-fetch-in-progress"), "true");
            assert.deepEqual(await response.json(), payloadFor(kind));
            h.replies.push({ status: 502, payload: {} });
            await h.coordinator.collectKind(kind);
            assert.deepEqual(await (await h.request(path, "&hours=24&force=true")).json(), payloadFor(kind));
        });
    });
}

test("forced reads preserve query validation and old discovery-state compatibility", async (t) => {
    const h = await harness(t);
    const data = await h.coordinator.load();
    delete data.discovery_payloads;
    await h.coordinator.save(data);
    h.reload();
    h.replies.push({ status: 503, payload: { error: "Unavailable" } });
    assert.equal((await h.request("/rooftop_sites", "&force=true")).status, 503);
    assert.equal((await h.coordinator.discoveryResponse("https://proxy.test/rooftop_sites?force=true")).status, 400);
    assert.equal((await h.coordinator.discoveryResponse("https://proxy.test/rooftop_sites?api_key=1&format=csv&force=true")).status, 400);
    const path = `/rooftop_sites/${SITE}/forecasts`;
    assert.equal((await h.request(path, "&hours=0&force=true")).status, 400);
    assert.equal((await h.request(path, "&hours=abc&force=true")).status, 400);
});

test("coordinated failure retains successful peer responses", async (t) => {
    const h = await harness(t);
    const peer = "2222-2222-2222-2222";
    await h.register({ sites: [...DISCOVERY.sites, { resource_id: peer }] });
    h.replies.push({ status: 200, payload: payloadFor("forecasts") }, { status: 429, payload: {} });
    await h.coordinator.collectKind("forecasts");
    const response = await assertReadOnly(h, () => h.request(`/rooftop_sites/${SITE}/forecasts`, "&hours=24&force=true"));
    assert.equal(response.status, 200);
    assert.equal(response.headers.get("x-proxy-last-fetch-status"), "retrying");
    assert.equal(response.headers.get("x-proxy-upstream-status"), "429");
    assert.deepEqual(await response.json(), payloadFor("forecasts"));
});
