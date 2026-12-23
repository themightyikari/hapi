import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtemp, writeFile, rm, unlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { CodexAccountSync, savedCodexIdentity } from './accountSync';

let home: string;
const monitors: CodexAccountSync[] = [];
const login = (email: string, workspace = 'workspace', extra = {}) => ({
    auth_mode: 'chatgpt', tokens: { account_id: workspace, access_token: 'SECRET_ACCESS', refresh_token: 'SECRET_REFRESH',
        id_token: `header.${Buffer.from(JSON.stringify({ sub: email, email })).toString('base64url')}.signature` }, ...extra
});
async function save(email = 'new@example.test', workspace = 'workspace') {
    await writeFile(join(home, 'auth.json'), JSON.stringify(login(email, workspace)));
}
function deferred() { let resolve!: () => void; const promise = new Promise<void>(r => { resolve = r; }); return { promise, resolve }; }
function setup() {
    let email = 'old@example.test'; let clock = 0;
    let status = 'idle'; let queued = false; let allowed = true; let refuse = false;
    let refreshGate: ReturnType<typeof deferred> | undefined;
    const notify = vi.fn();
    const request = vi.fn(async (method: string, params?: unknown): Promise<unknown> => {
        const p = params as Record<string, unknown>;
        if (method === 'account/read') {
            if (p.refreshToken) {
                if (refreshGate) await refreshGate.promise;
                if (!refuse) email = (await savedCodexIdentity(home))!.email;
            }
            return { account: { type: 'chatgpt', email }, workspaceRouting: { chatgptAccountId: 'workspace' } };
        }
        if (method === 'thread/loaded/list') return { data: ['new-test-chat'], nextCursor: null };
        if (method === 'thread/read') return { thread: { id: 'new-test-chat', status: { type: status } } };
        if (method === 'thread/queue/list') return { data: queued ? [{}] : [] };
        throw new Error(`Unexpected RPC ${method}`);
    });
    const monitor = new CodexAccountSync({ home, client: { request: request as never }, notify,
        canRefresh: () => allowed, now: () => clock });
    monitors.push(monitor);
    return { monitor, request, notify,
        refreshes: () => request.mock.calls.filter(([m, p]) => m === 'account/read' && (p as { refreshToken: boolean }).refreshToken),
        busy: () => { status = 'active'; }, idle: () => { status = 'idle'; }, queue: (v: boolean) => { queued = v; },
        allow: (v: boolean) => { allowed = v; }, refuse: () => { refuse = true; },
        advance: () => { clock += 60_001; }, gate: (g: ReturnType<typeof deferred>) => { refreshGate = g; }
    };
}
beforeEach(async () => { home = await mkdtemp(join(tmpdir(), 'hapi-account-sync-')); });
afterEach(async () => { monitors.splice(0).forEach(m => m.stop()); vi.useRealTimers(); await rm(home, { recursive: true, force: true }); });

it('checks native release without reading an account and requires a loaded idle thread and empty queue', async () => {
    const s = setup();
    const idle = (id = 'new-test-chat') => CodexAccountSync.allIdle({ request: s.request as never }, id);
    expect(await idle()).toBe(true);
    expect(await idle('missing')).toBe(false);
    s.busy();
    expect(await idle()).toBe(false);
    s.idle();
    s.queue(true);
    expect(await idle()).toBe(false);
    expect(s.request.mock.calls.every(([method]) => method.startsWith('thread/'))).toBe(true);
});

describe('saved Codex identity', () => {
    it('returns only identity, ignoring token rotation and never exposing credentials', async () => {
        await save(); const first = await savedCodexIdentity(home);
        await writeFile(join(home, 'auth.json'), JSON.stringify({ ...login('new@example.test'), last_refresh: 'later' }));
        expect(await savedCodexIdentity(home)).toEqual(first);
        expect(JSON.stringify(first)).not.toContain('SECRET');
        await save('next@example.test'); expect((await savedCodexIdentity(home))?.key).not.toBe(first?.key);
    });
    it('ignores missing, partial, malformed, external-token and API-key auth', async () => {
        expect(await savedCodexIdentity(home)).toBeNull();
        for (const raw of ['{', '{}', JSON.stringify(login('a', 'w', { auth_mode: 'chatgptAuthTokens' })),
            JSON.stringify(login('a', 'w', { OPENAI_API_KEY: 'SECRET_KEY' })), JSON.stringify({ auth_mode: 'chatgpt', tokens: {} })]) {
            await writeFile(join(home, 'auth.json'), raw); expect(await savedCodexIdentity(home)).toBeNull();
        }
    });
});

describe('automatic account sync', () => {
    it('adopts a stable saved login once, verifies it, and never mutates chat/history', async () => {
        await save(); const s = setup();
        await s.monitor.check(); expect(s.request).not.toHaveBeenCalled();
        await s.monitor.check(); await s.monitor.check();
        expect(s.refreshes()).toHaveLength(1); expect(s.notify).toHaveBeenCalledExactlyOnceWith('updated');
        expect(s.request.mock.calls.map(([m]) => m)).toEqual(['account/read','thread/loaded/list','thread/read','thread/queue/list','account/read','account/read']);
    });
    it('defers an active turn and queued input until both are idle, without interrupting', async () => {
        await save(); const s = setup(); s.busy();
        await s.monitor.check(); await s.monitor.check(); expect(s.refreshes()).toHaveLength(0);
        s.idle(); s.queue(true); await s.monitor.check(); expect(s.refreshes()).toHaveLength(0);
        s.queue(false); await s.monitor.check(); expect(s.refreshes()).toHaveLength(1);
        expect(s.notify.mock.calls).toEqual([['deferred'], ['updated']]);
    });
    it('checks children across loaded-thread pages and fails closed on unknown state', async () => {
        await save(); const s = setup(); const original = s.request.getMockImplementation()!;
        s.request.mockImplementation(async (m,p) => {
            if (m === 'thread/loaded/list') return (p as { cursor?: string }).cursor
                ? { data: ['child'], nextCursor: null } : { data: ['parent'], nextCursor: 'page2' };
            if (m === 'thread/read' && (p as { threadId: string }).threadId === 'child') return { thread: { status: { type: 'unknown' } } };
            return original(m,p);
        });
        await s.monitor.check(); await s.monitor.check(); expect(s.refreshes()).toHaveLength(0);
    });
    it('defers while a terminal is connected or startup/reconnect is in progress', async () => {
        await save(); const s = setup(); s.allow(false);
        await s.monitor.check(); await s.monitor.check(); expect(s.refreshes()).toHaveLength(0);
        s.allow(true); await s.monitor.check(); expect(s.refreshes()).toHaveLength(1);
    });
    it('does not refresh while HAPI dispatch is in flight', async () => {
        await save(); const s = setup(); await s.monitor.check();
        const g = deferred(); const work = s.monitor.activity(() => g.promise);
        await s.monitor.check(); expect(s.request).not.toHaveBeenCalled();
        g.resolve(); await work; await s.monitor.check(); expect(s.refreshes()).toHaveLength(1);
    });
    it('blocks new HAPI dispatch until a single refresh completes', async () => {
        await save(); const s = setup(); const g = deferred(); s.gate(g); await s.monitor.check();
        const checking = s.monitor.check(); expect(s.monitor.check()).toBe(checking);
        await vi.waitFor(() => expect(s.refreshes()).toHaveLength(1));
        const send = vi.fn(async () => 'sent'); const pending = s.monitor.activity(send);
        expect(send).not.toHaveBeenCalled(); g.resolve(); await checking;
        expect(await pending).toBe('sent'); expect(s.refreshes()).toHaveLength(1);
    });
    it('never reports success on guarded refusal; retries with a bounded backoff', async () => {
        await save(); const s = setup(); s.refuse();
        await s.monitor.check(); await s.monitor.check(); await s.monitor.check();
        expect(s.refreshes()).toHaveLength(1); expect(s.notify.mock.calls).toEqual([['unconfirmed']]);
        s.advance(); await s.monitor.check(); expect(s.refreshes()).toHaveLength(2);
        expect(s.notify).toHaveBeenCalledTimes(1);
    });
    it('does not bypass a workspace mismatch or log RPC errors', async () => {
        await save('new@example.test', 'another-workspace'); const s = setup();
        const original = s.request.getMockImplementation()!;
        s.request.mockImplementation(async (m,p) => {
            if (m === 'account/read' && (p as {refreshToken:boolean}).refreshToken) throw new Error('SECRET_REFRESH');
            return original(m,p);
        });
        await s.monitor.check(); await s.monitor.check();
        expect(s.notify.mock.calls).toEqual([['unconfirmed']]);
        expect(JSON.stringify(s.notify.mock.calls)).not.toContain('SECRET');
    });
    it('does not confirm a switch if the server still reports a different workspace', async () => {
        await save('new@example.test', 'another-workspace'); const s = setup();
        await s.monitor.check(); await s.monitor.check();
        expect(s.refreshes()).toHaveLength(1);
        expect(s.notify.mock.calls).toEqual([['unconfirmed']]);
    });
    it('fails closed on malformed queue data and ignores non-ChatGPT engine auth', async () => {
        await save(); const s = setup(); const original = s.request.getMockImplementation()!;
        s.request.mockImplementation(async (m,p) => m === 'thread/queue/list' ? {} : original(m,p));
        await s.monitor.check(); await s.monitor.check(); expect(s.refreshes()).toHaveLength(0);
        s.request.mockImplementation(async (m,p) => m === 'account/read' ? {account:{type:'apiKey'}} : original(m,p));
        await s.monitor.check(); expect(s.refreshes()).toHaveLength(0);
    });
    it('does not refresh if shutdown happens during the native idle probe', async () => {
        await save(); const s = setup(); const original = s.request.getMockImplementation()!;
        s.request.mockImplementation(async (m,p) => {
            if (m === 'thread/queue/list') s.monitor.stop();
            return original(m,p);
        });
        await s.monitor.check(); await s.monitor.check(); expect(s.refreshes()).toHaveLength(0);
    });
    it('leaves logout untouched and requires stable identity again after replacement', async () => {
        await save(); const s = setup(); await s.monitor.check();
        await unlink(join(home,'auth.json')); await s.monitor.check();
        await save(); await s.monitor.check(); expect(s.refreshes()).toHaveLength(0);
        await s.monitor.check(); expect(s.refreshes()).toHaveLength(1);
    });
    it('does not report an outdated account if the saved login changes mid-refresh', async () => {
        await save(); const s = setup(); const g=deferred(); s.gate(g); await s.monitor.check();
        const pending=s.monitor.check(); await vi.waitFor(() => expect(s.refreshes()).toHaveLength(1));
        await save('third@example.test'); g.resolve(); await pending;
        expect(s.notify).not.toHaveBeenCalledWith('updated');
        await s.monitor.check(); await s.monitor.check(); // Recognize the already adopted third login.
        expect(s.refreshes()).toHaveLength(1);
    });
    it('polls automatically, and stop prevents subsequent refreshes', async () => {
        await save(); const s=setup(); vi.useFakeTimers(); s.monitor.start(); await s.monitor.check();
        await vi.advanceTimersByTimeAsync(5_000); await s.monitor.check(); expect(s.refreshes()).toHaveLength(1);
        s.monitor.stop(); await save('third@example.test'); await vi.advanceTimersByTimeAsync(60_000);
        await s.monitor.check(); expect(s.refreshes()).toHaveLength(1);
    });
});
