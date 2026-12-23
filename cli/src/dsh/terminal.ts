import { spawn } from 'node:child_process'
import { access, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises'
import { homedir, tmpdir } from 'node:os'
import { isAbsolute, join } from 'node:path'
import { createInterface } from 'node:readline'

// Compose a one-turn driver on the ACP profile. This keeps the original
// provider, store and project without copying credentials into a new profile.
export async function terminalProfile(home = process.env.DSH_HOME || join(homedir(), '.dsh'),
    runtime = process.env.HAPI_DSH_RUNTIME || join(process.env.HAPI_HOME || join(homedir(), '.hapi'), 'dsh-steer', 'runtime')) {
    if (![home, runtime].every(s => isAbsolute(s) && !/[\x00-\x1f]/.test(s))) throw Error('Invalid DSH profile')
    await access(join(home, 'profiles', 'acp', 'package.json'))
    const lib = join(runtime, 'node_modules', '@deepseek-ai', 'dsh-headless', 'lib')
    await Promise.all(['startup.js', 'index.js'].map(f => access(join(lib, f))))
    return { home, runtime, lib }
}

export function terminalPatch(lib: string) {
    return `- id: acp
  disabled: true
- id: acp-app-startup
  disabled: true
- insert:
    - id: headless-startup
      name: ${JSON.stringify(join(lib, 'startup.js'))}
    - id: headless-runner
      name: ${JSON.stringify(join(lib, 'index.js'))}
      inject: [headlessStartup]
      config:
        task: !!js ctx.headlessStartup.task
        sessionId: !!js ctx.headlessStartup.sessionId
        json: !!js ctx.headlessStartup.json
`
}

export async function runDshTerminal([id, home, runtime, executable = 'dsh']: string[]) {
    if (!id || !/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(id)) throw Error('Invalid DSH session ID')
    const profile = await terminalProfile(home, runtime)
    process.env.DSH_HOME = profile.home
    process.env.HAPI_NATIVE_HANDOFF = '1'
    process.env.HAPI_DSH_SHARED_PROFILE = '1'
    const { dshLocalSessionSource } = await import('../modules/common/localSessions/sources/dsh')
    const cwd = await realpath(process.cwd())
    async function verify() {
        const rows = await dshLocalSessionSource.list({ cwd, sessionIds: [id] })
        if (rows.length !== 1 || rows[0]?.id !== id || !rows[0].cwd || await realpath(rows[0].cwd) !== cwd) {
            throw Error('This DSH session is busy, incomplete or belongs to another project.')
        }
    }
    await verify()
    const dir = await mkdtemp(join(tmpdir(), 'hapi-dsh-'))
    const patch = join(dir, 'terminal.yml')
    try {
        await writeFile(patch, terminalPatch(profile.lib), { flag: 'wx', mode: 0o600 })
        const input = createInterface({ input: process.stdin, output: process.stdout, crlfDelay: Infinity })
        try {
            console.log('DSH · ' + id + '\n' + cwd + '\nEnter a message or /exit to release this chat. Native DSH permissions apply.')
            input.setPrompt('You > ')
            input.prompt()
            for await (const line of input) {
                if (line.trim() === '/exit') break
                if (line.trim()) {
                    await verify()
                    const code = await new Promise<number | null>((resolve, reject) => {
                        const child = spawn(executable, ['--profile', 'acp', '--patch', patch, '--session-id', id, '-'],
                            { cwd, stdio: ['pipe', 'inherit', 'inherit'] })
                        child.once('error', reject)
                        child.once('close', resolve)
                        child.stdin.on('error', error => { if ((error as NodeJS.ErrnoException).code !== 'EPIPE') reject(error) })
                        child.stdin.end(line + '\n')
                    })
                    if (code !== 0) throw Error('DSH could not complete the turn. Check the original session before retrying.')
                }
                input.prompt()
            }
        } finally { input.close() }
    } finally { await rm(dir, { recursive: true, force: true }) }
}
