import * as fs from 'fs'
import * as path from 'path'
import { EventEmitter } from 'events'
import type { IncomingMessage, ServerResponse } from 'http'
import { getUserSourcePath } from '@/user'
import { handleUpdate, handleImport } from './customSourceHandlers'

const LOG = '[SourceAutoUpdater]'

type JsonResponse = { status: number; body: any }

interface InternalContext {
    req: IncomingMessage
    res: ServerResponse
    fire: () => void
    getResponse: () => JsonResponse | undefined
}

// 构造内部调用所需的 req/res，复用已验证的 handleUpdate / handleImport 逻辑
// （自动备份、失败回滚、身份校验全都走原流程），而不是自己重写一遍更新逻辑
const createInternalContext = (payload: object): InternalContext => {
    const req: any = new EventEmitter()
    req.headers = { 'x-frontend-auth': String(global.lx.config['frontend.password'] || '') }
    req.method = 'POST'

    let response: JsonResponse | undefined
    const res: any = {
        writeHead(status: number) {
            response = { status, body: undefined }
            return res
        },
        end(data?: string) {
            if (!response) response = { status: 200, body: undefined }
            if (typeof data === 'string') {
                try { response.body = JSON.parse(data) } catch { response.body = data }
            }
        },
    }

    return {
        req: req as IncomingMessage,
        res: res as ServerResponse,
        fire: () => {
            req.emit('data', Buffer.from(JSON.stringify(payload)))
            req.emit('end')
        },
        getResponse: () => response,
    }
}

const readEnabledSourceIds = (username: string): string[] => {
    const metaPath = path.join(getUserSourcePath(username), 'sources.json')
    if (!fs.existsSync(metaPath)) return []
    try {
        const parsed = JSON.parse(fs.readFileSync(metaPath, 'utf-8'))
        if (!Array.isArray(parsed)) return []
        return parsed.filter(item => item && item.enabled && typeof item.id === 'string').map(item => item.id as string)
    } catch (error: any) {
        console.warn(`${LOG} 读取 ${username} 的音源清单失败:`, error.message)
        return []
    }
}

const configuredUsers = (): string[] => {
    const users = global.lx.config?.users
    if (!Array.isArray(users)) return []
    return users.map(user => user?.name).filter((name): name is string => typeof name === 'string' && !!name)
}

const isAlreadyExists = (body: any): boolean => {
    const message = String(body?.error || body?.message || '')
    return /already exists|已存在/i.test(message)
}

// 检查并更新所有启用音源：每个源独立 try/catch，单个失败不影响其他源
export const runCheckUpdates = async (): Promise<void> => {
    if (global.lx.config['customSource.autoUpdate.enabled'] !== true) return
    console.log(`${LOG} 开始检查更新...`)
    let updated = 0
    let skipped = 0
    let failed = 0
    for (const username of configuredUsers()) {
        const ids = readEnabledSourceIds(username)
        for (const id of ids) {
            try {
                const ctx = createInternalContext({ id, allowUnsafeVM: true })
                const task = handleUpdate(ctx.req, ctx.res, username)
                ctx.fire()
                await task
                const resp = ctx.getResponse()
                if (resp?.body?.updated) {
                    updated++
                    console.log(`${LOG} [${username}] ${id} 已更新到 v${resp.body.version}`)
                } else if (resp?.body?.success === false) {
                    failed++
                    console.warn(`${LOG} [${username}] ${id} 更新失败: ${resp.body.error || resp.body.message || '未知原因'}`)
                } else {
                    skipped++
                }
            } catch (error: any) {
                failed++
                console.warn(`${LOG} [${username}] ${id} 更新异常:`, error.message)
            }
        }
    }
    console.log(`${LOG} 检查完成: 更新 ${updated} / 跳过 ${skipped} / 失败 ${failed}`)
}

// 从 GitHub raw 清单拉取音源：重复导入会被 saveSource 拒绝，视为已存在跳过
export const runGithubFetch = async (): Promise<void> => {
    if (global.lx.config['customSource.autoUpdate.githubFetchEnabled'] !== true) return
    const urls = global.lx.config['customSource.autoUpdate.githubSources']
    if (!Array.isArray(urls) || urls.length === 0) return
    console.log(`${LOG} 开始从 GitHub 拉取 ${urls.length} 个音源...`)
    let added = 0
    let skipped = 0
    let failed = 0
    for (const username of configuredUsers()) {
        for (const url of urls) {
            if (typeof url !== 'string' || !/^https?:\/\//i.test(url)) continue
            try {
                const ctx = createInternalContext({ url, allowUnsafeVM: true })
                const task = handleImport(ctx.req, ctx.res, username)
                ctx.fire()
                await task
                const resp = ctx.getResponse()
                if (resp?.body?.success) {
                    added++
                    console.log(`${LOG} [${username}] 已导入 ${resp.body.filename || url}`)
                } else if (isAlreadyExists(resp?.body)) {
                    skipped++
                } else {
                    failed++
                    console.warn(`${LOG} [${username}] 导入失败 ${url}: ${resp?.body?.error || '未知原因'}`)
                }
            } catch (error: any) {
                failed++
                console.warn(`${LOG} [${username}] 导入异常 ${url}:`, error.message)
            }
        }
    }
    console.log(`${LOG} 拉取完成: 新增 ${added} / 已存在 ${skipped} / 失败 ${failed}`)
}

let checkTimer: NodeJS.Timeout | undefined
let fetchTimer: NodeJS.Timeout | undefined
let running = false

const safeRun = async (task: () => Promise<void>, label: string) => {
    if (running) {
        console.warn(`${LOG} ${label} 与上一轮重叠，跳过本轮`)
        return
    }
    running = true
    try {
        await task()
    } catch (error: any) {
        console.error(`${LOG} ${label} 未捕获异常:`, error)
    } finally {
        running = false
    }
}

export const startSourceAutoUpdater = (): void => {
    if (checkTimer || fetchTimer) return

    const hoursToMs = (value: unknown, fallback: number): number => {
        const hours = typeof value === 'number' && value > 0 ? value : fallback
        return hours * 60 * 60 * 1000
    }

    const checkInterval = hoursToMs(global.lx.config['customSource.autoUpdate.checkIntervalHours'], 6)
    const fetchInterval = hoursToMs(global.lx.config['customSource.autoUpdate.githubFetchIntervalHours'], 24)

    // 启动后延迟 2 分钟首次执行，避免与服务初始化/音源加载抢资源
    setTimeout(() => {
        void safeRun(runCheckUpdates, '检查更新')
    }, 2 * 60 * 1000).unref()

    checkTimer = setInterval(() => {
        void safeRun(runCheckUpdates, '检查更新')
    }, checkInterval)
    checkTimer.unref()

    if (global.lx.config['customSource.autoUpdate.githubFetchEnabled'] === true) {
        setTimeout(() => {
            void safeRun(runGithubFetch, 'GitHub 拉取')
        }, 3 * 60 * 1000).unref()

        fetchTimer = setInterval(() => {
            void safeRun(runGithubFetch, 'GitHub 拉取')
        }, fetchInterval)
        fetchTimer.unref()
    }

    console.log(`${LOG} 已启动: 检查间隔 ${checkInterval / 3600000}h${fetchTimer ? `, GitHub 拉取间隔 ${fetchInterval / 3600000}h` : ''}`)
}
