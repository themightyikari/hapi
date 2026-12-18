import { expect, it, vi } from 'vitest';
import { WebSocketServer } from 'ws';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { CodexAppServerClient } from '../codexAppServerClient';
import { CodexAccountSync, savedCodexIdentity } from './accountSync';
import { startCodexGateway } from './gateway';

// Entirely local mock engine + real RPC clients/gateway; no user credentials or model traffic.
it('switches an isolated chat over real WebSockets, preserves history, and gates concurrent input', async () => {
    const home = await mkdtemp(join(tmpdir(), 'hapi-account-transport-'));
    const engine = new WebSocketServer({ host: '127.0.0.1', port: 0 });
    await new Promise<void>(r => engine.once('listening', r));
    const endpoint = `ws://127.0.0.1:${(engine.address() as {port:number}).port}`;
    const history = ['existing test message'];
    let email = 'old@example.test';
    let status = 'idle';
    let refreshes = 0;
    let release!: () => void;
    let refreshed!: () => void;
    const refreshStarted = new Promise<void>(r => { refreshed = r; });
    const refreshGate = new Promise<void>(r => { release = r; });
    const handled: string[] = [];
    engine.on('connection', socket => socket.on('message', raw => { void (async () => {
        const req = JSON.parse(raw.toString());
        if (req.id === undefined) return;
        handled.push(req.method);
        let result: unknown = {};
        switch (req.method) {
            case 'account/read':
                if (req.params.refreshToken) {
                    refreshes++; refreshed(); await refreshGate;
                    email = (await savedCodexIdentity(home))!.email;
                }
                result = { account: { type: 'chatgpt', email } }; break;
            case 'thread/loaded/list': result = { data: ['isolated-new-chat'], nextCursor: null }; break;
            case 'thread/read': result = { thread: { id: 'isolated-new-chat', status: { type: status } } }; break;
            case 'thread/queue/list': result = { data: [] }; break;
            case 'turn/start': history.push(req.params.input); result = { accountEmail: email, threadId: req.params.threadId }; break;
        }
        socket.send(JSON.stringify({ id: req.id, result }));
    })(); }));
    const control = new CodexAppServerClient({ endpoint });
    let gateway: Awaited<ReturnType<typeof startCodexGateway>> | undefined;
    const notices: string[] = [];
    const sync = new CodexAccountSync({ home, client: control, canRefresh: () => !gateway?.hasConnections(), notify: s => notices.push(s) });
    const root = new CodexAppServerClient({ endpoint, requestActivity: work => sync.activity(work) });
    let terminal: CodexAppServerClient | undefined;
    try {
        await control.connect(); await root.connect();
        const init = { clientInfo: { name: 'isolated-account-test', version: '1' }, capabilities: null };
        await control.initialize(init); await root.initialize(init);
        await writeFile(join(home, 'auth.json'), JSON.stringify({ auth_mode: 'chatgpt', tokens: {
            account_id: 'test-workspace', access_token: 'fake-access', refresh_token: 'fake-refresh',
            id_token: `header.${Buffer.from(JSON.stringify({sub:'new-user',email:'new@example.test'})).toString('base64url')}.signature`
        } }));
        gateway = await startCodexGateway({ upstream: endpoint, token: 'local-test', hooks: {
            before: req => sync.activity(async () => req), after: async () => {}, control: async () => ({})
        } });
        terminal = new CodexAppServerClient({ endpoint: gateway.endpoint, token: 'local-test' });
        await terminal.connect();
        await terminal.initialize(init);
        await sync.check(); await sync.check(); expect(refreshes).toBe(0);
        expect(gateway.hasConnections()).toBe(true);
        await terminal.disconnect(); await gateway.close(); gateway = undefined;
        status = 'active'; await sync.check(); expect(refreshes).toBe(0);
        status = 'idle'; const checking = sync.check();
        await vi.waitFor(() => expect(refreshes).toBe(1)); await refreshStarted;
        const input = root.request<{ accountEmail: string; threadId: string }>('turn/start', { threadId:'isolated-new-chat', input:'new test message' });
        await new Promise(r => setTimeout(r, 20));
        expect(handled).not.toContain('turn/start');
        release(); await checking;
        expect(await input).toEqual({ accountEmail:'new@example.test', threadId:'isolated-new-chat' });
        expect(history).toEqual(['existing test message','new test message']);
        expect(notices).toEqual(['deferred','updated']); expect(refreshes).toBe(1);
        expect(handled).not.toContain('thread/resume'); expect(handled).not.toContain('turn/interrupt');
    } finally {
        sync.stop(); release?.(); await terminal?.disconnect(); await gateway?.close();
        await root.disconnect(); await control.disconnect();
        for (const socket of engine.clients) socket.terminate();
        await new Promise<void>(r => engine.close(() => r()));
        await rm(home, {recursive:true,force:true});
    }
});
