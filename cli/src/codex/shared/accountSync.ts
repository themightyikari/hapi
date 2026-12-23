import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { createHash } from 'node:crypto';

type Rpc = { request<T = unknown>(method: string, params?: unknown): Promise<T> };
type Identity = { key: string; email: string; workspace: string };
type Notice = 'deferred' | 'updated' | 'unconfirmed';
const object = (v: unknown): Record<string, unknown> =>
    v !== null && typeof v === 'object' && !Array.isArray(v) ? v as Record<string, unknown> : {};

/** Identity only: tokens never leave this function, enter logs, or go into HAPI metadata. */
export async function savedCodexIdentity(home: string): Promise<Identity | null> {
    try {
        const auth = object(JSON.parse(await readFile(join(home, 'auth.json'), 'utf8')));
        if (auth.auth_mode !== 'chatgpt' || auth.OPENAI_API_KEY) return null;
        const tokens = object(auth.tokens);
        if (typeof tokens.id_token !== 'string' || typeof tokens.access_token !== 'string'
            || typeof tokens.refresh_token !== 'string' || !tokens.access_token || !tokens.refresh_token) return null;
        const claims = object(JSON.parse(Buffer.from(tokens.id_token.split('.')[1], 'base64url').toString('utf8')));
        const email = typeof claims.email === 'string' ? claims.email : '';
        const workspace = typeof tokens.account_id === 'string' ? tokens.account_id : '';
        if (!email || !workspace || typeof claims.sub !== 'string') return null;
        return { email, workspace, key: createHash('sha256').update(JSON.stringify([claims.sub, email, workspace])).digest('hex') };
    } catch { return null; } // Logout, partial atomic replacement, keyring-only auth, or unreadable file.
}

/** Owned engines only. Never logs out, restarts an engine, rewrites auth, or sends model input. */
export class CodexAccountSync {
    private timer?: ReturnType<typeof setInterval>;
    private checking?: Promise<void>;
    private activityCount = 0;
    private stopped = false;
    private candidate?: string;
    private applied?: string;
    private retryAt = 0;
    private noticeKey?: string;

    constructor(private readonly options: {
        home: string; client: Rpc; canRefresh: () => boolean;
        notify: (notice: Notice) => void;
        now?: () => number;
    }) {}

    start(): void {
        if (this.timer || this.stopped) return;
        this.timer = setInterval(() => { void this.check(); }, 5_000);
        this.timer.unref();
        void this.check();
    }

    stop(): void { this.stopped = true; clearInterval(this.timer); }

    /** HAPI dispatch and refresh cannot overlap; ordinary requests remain concurrent. */
    async activity<T>(work: () => Promise<T>): Promise<T> {
        while (this.checking) await this.checking;
        this.activityCount++;
        try { return await work(); } finally { this.activityCount--; }
    }

    check(): Promise<void> {
        if (this.checking) return this.checking;
        if (this.stopped || this.activityCount) return Promise.resolve();
        const next = this.poll().catch(() => {
            // RPC errors may contain credentials or URLs; publish only a fixed message.
            this.retryAt = this.now() + 60_000;
            this.notice('unconfirmed');
        });
        this.checking = next.finally(() => { this.checking = undefined; });
        return this.checking;
    }

    private now(): number { return this.options.now?.() ?? Date.now(); }
    private notice(value: Notice): void {
        const key = `${this.candidate}:${value}`;
        if (key === this.noticeKey || this.stopped) return;
        this.noticeKey = key;
        this.options.notify(value);
    }

    // Native handoff needs the same idle check even when sign-in polling is disabled.
    static async allIdle(client: Rpc, required?: string): Promise<boolean> {
        let found = !required;
        const seen = new Set<string>();
        let cursor: string | undefined;
        do {
            const page = object(await client.request('thread/loaded/list', { cursor }));
            if (!Array.isArray(page.data) || page.data.some(id => typeof id !== 'string')) return false;
            for (const threadId of page.data as string[]) {
                if (threadId === required) found = true;
                const thread = object(object(await client.request('thread/read', { threadId, includeTurns: false })).thread);
                if (object(thread.status).type !== 'idle') return false;
                const queue = object(await client.request('thread/queue/list', { threadId }));
                if (!Array.isArray(queue.data) || queue.data.length) return false;
            }
            if (page.nextCursor != null && typeof page.nextCursor !== 'string') return false;
            cursor = typeof page.nextCursor === 'string' && page.nextCursor ? page.nextCursor : undefined;
            if (cursor && (seen.has(cursor) || seen.size >= 100)) return false;
            if (cursor) seen.add(cursor);
        } while (cursor);
        return found;
    }

    private matches(response: unknown, identity: Identity): boolean {
        const r = object(response); const account = object(r.account);
        const workspace = object(r.workspaceRouting).chatgptAccountId;
        return account.type === 'chatgpt' && account.email === identity.email
            && (workspace == null || workspace === identity.workspace);
    }

    private async poll(): Promise<void> {
        const identity = await savedCodexIdentity(this.options.home);
        if (!identity) { this.candidate = undefined; return; }
        if (identity.key !== this.candidate) {
            this.candidate = identity.key; this.retryAt = 0; this.noticeKey = undefined;
            return; // Require the same complete login on two observations, including after logout.
        }
        if (identity.key === this.applied || this.now() < this.retryAt) return;
        const current = await this.options.client.request('account/read', { refreshToken: false });
        const mode = object(object(current).account).type;
        if (mode !== 'chatgpt') return; // Never take over API-key/external-token/host-owned auth.
        if (this.matches(current, identity)) { this.applied = identity.key; return; }
        if (!this.options.canRefresh() || !await CodexAccountSync.allIdle(this.options.client)) { this.notice('deferred'); return; }
        if (this.stopped || !this.options.canRefresh()
            || (await savedCodexIdentity(this.options.home))?.key !== identity.key) return;
        this.retryAt = this.now() + 60_000;
        // Codex owns the guarded reload. A workspace mismatch is not a reason to bypass its guard.
        await this.options.client.request('account/read', { refreshToken: true });
        const verified = await this.options.client.request('account/read', { refreshToken: false });
        if ((await savedCodexIdentity(this.options.home))?.key !== identity.key) return;
        if (!this.matches(verified, identity)) { this.notice('unconfirmed'); return; }
        this.applied = identity.key;
        this.notice('updated');
    }
}
