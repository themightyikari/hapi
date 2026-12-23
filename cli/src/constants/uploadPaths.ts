import { join, resolve } from 'path'
import { homedir } from 'os'

export const HAPI_BLOBS_DIR_NAME = 'hapi-blobs'

export function uploadHome(): string {
    return resolve(process.env.HAPI_HOME?.replace(/^~/, homedir()) || join(homedir(), '.hapi'))
}

export function getHapiBlobsDir(): string {
    return join(uploadHome(), HAPI_BLOBS_DIR_NAME)
}
