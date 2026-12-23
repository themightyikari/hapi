#!/usr/bin/env bun

import { handleDisclaimExecEntry, takeDisclaimFallbackNote } from './runtime/disclaimExec'

async function main(): Promise<void> {
    // Before the CLI module graph loads: the macOS responsibility re-exec must
    // happen before any module side effects.
    await handleDisclaimExecEntry()
    if (process.argv[2] === 'dsh-terminal') {
        const { runDshTerminal } = await import('./dsh/terminal')
        await runDshTerminal(process.argv.slice(3))
        return
    }
    const fallbackNote = takeDisclaimFallbackNote()
    // Dependency-free, so `--help` and `--version` work even when HAPI_HOME cannot be created.
    const { captureLauncherPid } = await import('./runtime/launcherPid')
    captureLauncherPid()
    const { runCli } = await import('./commands/runCli')
    if (fallbackNote) {
        try {
            // The logger creates HAPI_HOME; the note is best effort.
            const { logger } = await import('./ui/logger')
            logger.debug(`[WARN] [DISCLAIM] ${fallbackNote}`)
        } catch {
            // The note already went to stderr when the disclaim failed.
        }
    }
    await runCli()
}

void main()
