import assert from "node:assert/strict";
import { test } from "node:test";
import {
    formatBytes,
    formatStorageBreakdownLine,
    formatStorageIndicator,
    formatStorageReport,
    formatStorageUsageLine,
    parseStorageSummary,
} from "../web/storage-format.js";
import { shareUrl } from "../web/endpoints.js";
import { parseShareFilename } from "../web/share-download.js";
import {
    createWatchState,
    isActiveLoopLifecycle,
    reduceWatchNotification,
    watchSessionKey,
} from "../web/watch-store.js";
import { applyWorkbenchNotification } from "../web/workspace-workbench-state.js";

test("{§web-search} {§web-session-directory} watch-store classifies active lifecycles, materializes woken omitted sessions from loop/started.session, and flags resync on unknown omitted deltas", () => {
    assert.equal(isActiveLoopLifecycle("running"), true);
    assert.equal(isActiveLoopLifecycle("parked"), true);
    assert.equal(isActiveLoopLifecycle("queued"), true);
    assert.equal(isActiveLoopLifecycle("idle"), false);
    assert.equal(isActiveLoopLifecycle("completed"), false);
    assert.equal(isActiveLoopLifecycle("cancelled"), false);
    assert.equal(isActiveLoopLifecycle("failed"), false);

    let state = createWatchState();
    const snapshot = reduceWatchNotification(state, {
        specversion: "1.0",
        id: "5",
        source: "plurnk:///workspaces/1",
        type: "xyz.plurnk.notifications.snapshot",
        time: "2026-11-22T00:00:00.000Z",
        datacontenttype: "application/json",
        workspaceid: 1,
        data: {
            reason: "initial",
            epoch: "e1",
            latestId: 5,
            workspaces: [{ id: 1, name: "alpha", projectRoot: null, projectLabel: null }],
            sessions: [
                {
                    workspaceId: 1,
                    id: 2,
                    name: "recent",
                    parentSessionId: null,
                    parentName: null,
                    parentOrigin: null,
                    kind: "root",
                    lifecycle: "completed",
                    gates: 0,
                    reply: { id: 20, coordinate: "1/1/1", completion: 200, at: 2000, excerpt: "done", continued: false },
                },
            ],
            proposals: [],
            interactions: [],
            omitted: 1,
        },
    });
    assert.equal(snapshot.resyncRequired, false);
    state = snapshot.state;
    assert.equal(state.omitted, 1);

    const woke = reduceWatchNotification(state, {
        specversion: "1.0",
        id: "6",
        source: "plurnk:///workspaces/1/sessions/1",
        type: "xyz.plurnk.loop.started",
        time: "2026-11-22T00:00:00.000Z",
        datacontenttype: "application/json",
        workspaceid: 1,
        sessionid: 1,
        data: {
            sessionId: 1,
            loopId: 3,
            loopSeq: 2,
            opening: "Follow-up",
            session: {
                workspaceId: 1,
                id: 1,
                name: "older",
                parentSessionId: null,
                parentName: null,
                parentOrigin: null,
                kind: "root",
                lifecycle: "running",
                gates: 0,
                opening: "Initial prompt",
                title: "Older Thread",
                reply: { id: 10, coordinate: "1/1/1", completion: 200, at: 1000, excerpt: "prev", continued: false },
            },
        },
    });
    assert.equal(woke.resyncRequired, false);
    assert.equal(woke.changed, true);
    state = woke.state;
    assert.equal(state.omitted, 0);
    const materialized = state.sessions.get(watchSessionKey(1, 1));
    assert.equal(materialized?.name, "older");
    assert.equal(materialized?.lifecycle, "running");
    assert.equal(materialized?.opening, "Initial prompt");
    assert.equal(materialized?.title, "Older Thread");

    const unarchive = reduceWatchNotification(state, {
        specversion: "1.0",
        id: "7",
        source: "plurnk:///workspaces/1/sessions/9",
        type: "xyz.plurnk.session.archived",
        time: "2026-11-22T00:00:00.000Z",
        datacontenttype: "application/json",
        workspaceid: 1,
        sessionid: 9,
        data: { id: 9, archivedAt: null, sessionIds: [9] },
    });
    assert.equal(unarchive.resyncRequired, true);
});

test("{§web-search} {§web-workspace-settings} {§web-page-shell} watch-store handles workspace/deleted and storage/changed transitions and storage-format projects quiet header badges", () => {
    let state = reduceWatchNotification(createWatchState(), {
        specversion: "1.0",
        id: "1",
        source: "plurnk:///",
        type: "xyz.plurnk.notifications.snapshot",
        time: "2026-11-22T00:00:00.000Z",
        datacontenttype: "application/json",
        data: {
            reason: "initial",
            epoch: "e2",
            latestId: 1,
            workspaces: [
                { id: 1, name: "alpha", projectRoot: null, projectLabel: null },
                { id: 2, name: "beta", projectRoot: "/srv/beta", projectLabel: "~/beta" },
            ],
            sessions: [
                { workspaceId: 1, id: 10, name: "s1", parentSessionId: null, parentName: null, parentOrigin: null, kind: "root", lifecycle: "running", gates: 1, reply: null },
                { workspaceId: 2, id: 20, name: "s2", parentSessionId: null, parentName: null, parentOrigin: null, kind: "root", lifecycle: "idle", gates: 0, reply: null },
            ],
            proposals: [{ logEntryId: 99, sessionId: 10, disposition: { decision: "review" } }],
            interactions: [],
            omitted: 0,
        },
    }).state;
    assert.equal(state.workspaces.size, 2);
    assert.equal(state.sessions.size, 2);
    assert.equal(state.proposals.size, 1);
    assert.equal(state.storage, null);

    // storage/changed transitions state.storage and deduplicates identical repeats
    const pressure = reduceWatchNotification(state, {
        specversion: "1.0",
        id: "2",
        source: "plurnk:///",
        type: "xyz.plurnk.storage.changed",
        time: "2026-11-22T00:00:00.000Z",
        datacontenttype: "application/json",
        data: {
            state: "pressure",
            usedBytes: 85 * 1024 * 1024,
            quotaBytes: 100 * 1024 * 1024,
            percent: 85,
            reclaimableBytes: 4 * 1024 * 1024,
        },
    });
    assert.equal(pressure.changed, true);
    assert.equal(pressure.state.storage?.state, "pressure");
    assert.equal(pressure.state.storage?.percent, 85);
    const repeat = reduceWatchNotification(pressure.state, {
        specversion: "1.0",
        id: "3",
        source: "plurnk:///",
        type: "xyz.plurnk.storage.changed",
        time: "2026-11-22T00:00:00.000Z",
        datacontenttype: "application/json",
        data: {
            state: "pressure",
            usedBytes: 85 * 1024 * 1024,
            quotaBytes: 100 * 1024 * 1024,
            percent: 85,
            reclaimableBytes: 4 * 1024 * 1024,
        },
    });
    assert.equal(repeat.changed, false);

    // workspace/deleted prunes workspace, sessions, and gates cleanly
    const deleted = reduceWatchNotification(repeat.state, {
        specversion: "1.0",
        id: "4",
        source: "plurnk:///workspaces/1",
        type: "xyz.plurnk.workspace.deleted",
        time: "2026-11-22T00:00:00.000Z",
        datacontenttype: "application/json",
        workspaceid: 1,
        data: { id: 1, name: "alpha", deletedFiles: false, reclaimedBytes: 2048 },
    });
    state = deleted.state;
    assert.equal(deleted.changed, true);
    assert.equal(state.workspaces.has(1), false);
    assert.equal(state.workspaces.has(2), true);
    assert.equal(state.sessions.has(watchSessionKey(1, 10)), false);
    assert.equal(state.sessions.has(watchSessionKey(2, 20)), true);
    assert.equal(state.proposals.size, 0);

    // Formatting and quiet indicator visibility matrix
    assert.equal(formatBytes(0), "0 B");
    assert.equal(formatBytes(1536), "1.5 KiB");
    assert.equal(formatBytes(10 * 1024 * 1024), "10.0 MiB");
    assert.equal(formatBytes(2 * 1024 * 1024 * 1024), "2.0 GiB");
    assert.deepEqual(formatStorageIndicator(parseStorageSummary({ state: "unlimited", usedBytes: 1024, quotaBytes: null, percent: null, reclaimableBytes: 0 })), { visible: false });
    assert.deepEqual(formatStorageIndicator(parseStorageSummary({ state: "normal", usedBytes: 1024, quotaBytes: 4096, percent: 25, reclaimableBytes: 0 })), { visible: false });
    const warn = formatStorageIndicator(state.storage);
    assert.equal(warn.visible, true);
    if (warn.visible) {
        assert.equal(warn.tone, "warn");
        assert.equal(warn.label, "Storage 85%");
    }
    const full = formatStorageIndicator(parseStorageSummary({ state: "exceeded", usedBytes: 100 * 1024 * 1024, quotaBytes: 100 * 1024 * 1024, percent: 100, reclaimableBytes: 0 }));
    assert.equal(full.visible, true);
    if (full.visible) {
        assert.equal(full.tone, "danger");
        assert.equal(full.label, "Storage full");
    }
    assert.equal(formatStorageUsageLine(state.storage), "85.0 MiB / 100.0 MiB (85%)");
    const statusRaw = {
        state: "pressure",
        usedBytes: 85 * 1024 * 1024,
        quotaBytes: 100 * 1024 * 1024,
        percent: 85,
        reclaimableBytes: 4 * 1024 * 1024,
        breakdown: { filesBytes: 62 * 1024 * 1024, extendedBytes: 12 * 1024 * 1024, sessionsBytes: 8 * 1024 * 1024, otherBytes: 3 * 1024 * 1024 },
        workspaces: [{ name: "beta", archived: false, totalBytes: 62 * 1024 * 1024, quotaBytes: null, percent: null }],
    };
    assert.match(formatStorageBreakdownLine(statusRaw), /Files 62\.0 MiB · Extended 12\.0 MiB · Sessions 8\.0 MiB · Other 3\.0 MiB · Reclaimable 4\.0 MiB/u);
    assert.match(formatStorageReport(statusRaw), /Storage: 85\.0 MiB \/ 100\.0 MiB \(85%\) \[pressure\]/u);
    assert.match(formatStorageReport(statusRaw), /beta: 62\.0 MiB/u);

    // shareUrl and Content-Disposition filename parsing
    assert.equal(shareUrl({ format: "sqlite" }), "http://127.0.0.1/share?format=sqlite");
    assert.equal(
        shareUrl({ format: "digest-tar", workspaceId: 7 }),
        "http://127.0.0.1/share?format=digest-tar&workspaceId=7",
    );
    assert.equal(
        shareUrl({ format: "digest-tar", workspace: "alpha" }),
        "http://127.0.0.1/share?format=digest-tar&workspace=alpha",
    );
    assert.equal(
        parseShareFilename('attachment; filename="plurnk-20261206T030000Z.db"', "fallback.db"),
        "plurnk-20261206T030000Z.db",
    );
    assert.equal(parseShareFilename(null, "plurnk.db"), "plurnk.db");
});

test("{§web-workspace-tabs} {§web-session-observer} applyWorkbenchNotification propagates workspace name changes across both workspace/renamed and reconnect notifications/snapshot", () => {
    const sessionsById = new Map();
    /** @type {string[]} */
    const renamed = [];
    /** @type {Array<{ workspaceName?: string, projectRoot?: string | null, projectLabel?: string | null }>} */
    const metas = [];
    let reconciled = 0;
    let synced = 0;
    let resynced = 0;
    const ctx = {
        workspaceId: 7,
        sessionsById,
        onWorkspaceRenamed: (/** @type {string} */ name) => { renamed.push(name); },
        onWorkspaceMetaFromSession: (/** @type {{ workspaceName?: string, projectRoot?: string | null, projectLabel?: string | null }} */ meta) => { metas.push(meta); },
        onSessionDeleted: () => {},
        onReconcileTabs: () => { reconciled += 1; },
        onSyncHeaderControls: () => { synced += 1; },
        onResync: () => { resynced += 1; },
    };

    applyWorkbenchNotification({
        specversion: "1.0",
        id: "10",
        source: "plurnk:///",
        type: "xyz.plurnk.notifications.snapshot",
        time: "2026-11-22T00:00:00.000Z",
        datacontenttype: "application/json",
        data: {
            reason: "initial",
            workspaces: [{ id: 7, name: "renamed-after-oidc", projectRoot: null, projectLabel: null }],
            sessions: [],
            proposals: [],
            interactions: [],
        },
    }, ctx);
    assert.deepEqual(metas, [{ workspaceName: "renamed-after-oidc", projectRoot: null, projectLabel: null }]);

    applyWorkbenchNotification({
        specversion: "1.0",
        id: "11",
        source: "plurnk:///workspaces/7",
        type: "xyz.plurnk.workspace.renamed",
        time: "2026-11-22T00:00:00.000Z",
        datacontenttype: "application/json",
        workspaceid: 7,
        data: { id: 7, name: "renamed-live" },
    }, ctx);
    assert.deepEqual(renamed, ["renamed-live"]);
    assert.equal(reconciled, 1);

    applyWorkbenchNotification({
        specversion: "1.0",
        id: "12",
        source: "plurnk:///",
        type: "xyz.plurnk.notifications.snapshot",
        time: "2026-11-22T00:00:00.000Z",
        datacontenttype: "application/json",
        data: { reason: "overflow" },
    }, ctx);
    assert.equal(resynced, 1);
    assert.equal(synced, 0);
});
