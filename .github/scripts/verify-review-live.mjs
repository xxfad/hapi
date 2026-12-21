import { createServer } from 'node:http'
import { mkdir, readFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const folder = dirname(fileURLToPath(import.meta.url))
const repo = process.cwd()
const web = join(repo, 'web')
const require = createRequire(join(web, 'package.json'))
const { chromium, expect } = require('@playwright/test')
const fixtureToken = 'fixture.' + Buffer.from(JSON.stringify({ ns: 'default' })).toString('base64url') + '.test'
let url
let fixtureKeyChanged = false
let fixtureModel = 'gpt-live-1.1'
const now = Date.now()
const sessionRows = [
    ['demo-release', 'Release checklist', 'orion'],
    ['demo-atlas-api', 'Atlas API migration', 'atlas'],
    ['demo-atlas-tests', 'Atlas browser tests', 'atlas'],
    ['demo-atlas-log', 'Atlas changelog draft', 'atlas'],
    ['demo-docs', 'Documentation cleanup', 'docs'],
]
const sessions = sessionRows.map(([id, name, project], index) => ({
    id, namespace: 'default', seq: index + 1, createdAt: now - 60_000 * (index + 6),
    updatedAt: now - 60_000 * index, active: true, activeAt: now,
    thinking: false, thinkingAt: 0, hasConversationContent: true, contentRevision: 2,
    metadata: {
        path: `/workspaces/${project}`, host: 'demo-workstation', name,
        machineId: 'demo-runner', flavor: 'codex', lifecycleState: 'running',
    },
    readState: {
        readRevision: id === 'demo-atlas-tests' ? 1 : 2,
        manualUnread: id === 'demo-docs',
        version: 1,
    },
    metadataVersion: 1, agentState: null, agentStateVersion: 0, model: 'gpt-5.3-codex',
    modelReasoningEffort: null, effort: null, todosUpdatedAt: 0, todoProgress: null,
    pendingRequests: [], pendingRequestsCount: 0, pendingRequestKinds: [],
    backgroundTaskCount: 0, futureScheduledMessageCount: 0, nextScheduledAt: null,
    attachedJob: null, attachedJobUpdatedAt: 0,
}))
const releaseSession = sessions.find(session => session.id === 'demo-release')
releaseSession.agentState = { requests: {
    'fixture-permission-pending': { tool: 'Read', arguments: { path: '/workspace/release-notes.txt' }, createdAt: now - 1000 },
    'fixture-second-permission': { tool: 'Read', arguments: { path: '/workspace/smoke-results.txt' }, createdAt: now - 500 },
} }
releaseSession.agentStateVersion = 1
const approvedPermissions = []
let permissionAttempts = 0
const conversations = {
    'demo-release': [
        'What is left on the Orion release checklist?',
        'The release notes are ready and the smoke checks passed. The final step is to review the rollout plan before tagging the release.',
    ],
    'demo-atlas-api': [
        'What is the plan for the Atlas API migration?',
        'Move read-only endpoints first. Verify the responses match the current API, then migrate write endpoints behind a feature flag.',
    ],
    'demo-atlas-tests': [
        'Which Atlas browser tests should we run before the release?',
        'Start with sign-in, workspace selection and the report export flow. These cover the main paths for the Atlas web app.',
    ],
    'demo-atlas-log': ['Draft the Atlas changelog.', 'The draft groups changes by feature, fixes and compatibility.'],
    'demo-docs': ['Update the quickstart.', 'The local setup instructions now include a single command to run the examples.'],
}
const machine = {
    id: 'demo-runner', namespace: 'default', seq: 1, createdAt: now, updatedAt: now,
    active: true, activeAt: now, metadata: { host: 'demo-workstation', displayName: 'Demo workstation', platform: 'linux', version: '0.37.3',
        capabilities: ['agent-availability', 'cursor-chat-store-status'] },
    metadataVersion: 1, runnerState: null, runnerStateVersion: 0,
}
function messagesFor(session) {
    const [prompt, answer] = conversations[session.id]
    return [
        { id: `${session.id}-user`, seq: 1, createdAt: session.updatedAt - 1000,
          content: { role: 'user', content: { type: 'text', text: prompt } } },
        { id: `${session.id}-agent`, seq: 2, createdAt: session.updatedAt,
          content: { role: 'agent', content: { type: 'codex', data: { type: 'message', message: answer } } } },
    ]
}
const contentSession = sessions[0]
const searchHit = { messageId: 'demo-release-agent', role: 'assistant', seq: 2, createdAt: contentSession.updatedAt,
    snippet: conversations['demo-release'][1], truncated: false }
const seen = new Set()
const sentMessages = []
const streams = new Set()
const json = (response, value, status = 200) => {
    response.writeHead(status, { 'content-type': 'application/json' })
    response.end(JSON.stringify(value))
}
const dist=process.argv[2]
const mimes={html:'text/html', css:'text/css', js:'text/javascript', woff2:'font/woff2', svg:'image/svg+xml'}
const fixture = createServer(async (request, response) => {
    const { pathname, searchParams } = new URL(request.url, url)
    seen.add(`${request.method} ${pathname}`)
    if (!pathname.startsWith('/api/')) {
        const file = pathname.startsWith('/assets/') ? pathname.slice(1) : 'index.html'
        try {
            const bytes=await readFile(join(dist,file))
            response.writeHead(200, { 'content-type': mimes[file.split('.').at(-1)] || 'application/octet-stream' })
            response.end(bytes)
        } catch {
            response.writeHead(404)
            response.end()
        }
        return
    }
    if (pathname === '/api/events') {
        response.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' })
        response.write(': demo fixture stream\n\n')
        streams.add(response)
        response.on('close', () => streams.delete(response))
        return
    }
    if (pathname === '/api/auth') return json(response, { token: fixtureToken, user: { id: 1, username: 'demo' } })
    if (pathname === '/api/sessions') return json(response, { sessions, serverTime: now })
    if (pathname === '/api/sessions/content-search') {
        let body = ''
        request.on('data', chunk => { body += chunk })
        request.on('end', () => {
            const { query, sessionIds } = JSON.parse(body)
            const matches = query.toLowerCase() === 'rollout' && sessionIds.includes(contentSession.id)
            json(response, { results: matches ? [{ session: contentSession, match: searchHit }] : [], hasPotentiallyIncompleteResults: false })
        })
        return
    }
    if (pathname === '/api/sessions/scratchlist-status') return json(response, { sessionIds: [] })
    if (pathname === '/api/machines') return json(response, { machines: [machine] })
    if (pathname === '/api/hub-settings') return json(response, { title: 'HAPI' })
    if (pathname === '/api/visibility') return json(response, { ok: true })
    if (pathname === '/api/features') return json(response, { githubPrAwareness: { enabled: false, source: 'default' } })
    if (pathname.endsWith('/agent-quotas')) return json(response, { accounts: [], fetchedAt: now })
    if (pathname.endsWith('/codex-models')) return json(response, { success: true, models: [
        { id: 'gpt-5.3-codex', displayName: 'GPT-5.3-Codex', isDefault: true, defaultReasoningEffort: 'high' },
    ] })
    if (pathname.endsWith('/slash-commands')) return json(response, { success: true, commands: [] })
    if (pathname.endsWith('/skills')) return json(response, { success: true, skills: [] })
    if (pathname === '/api/voice/transcription/providers') return json(response, { providers: [] })
    if (pathname === '/api/voice/backend') return json(response, { backend: 'gemini-live', backends: ['gemini-live', 'openai-live'] })
    if (pathname === '/api/voice/openai-live-model-preference') {
        if (request.method === 'PUT') {
            let body = ''
            for await (const chunk of request) body += chunk
            fixtureModel = JSON.parse(body).model
        }
        return json(response, { model: fixtureModel })
    }
    if (pathname === '/api/voice/openai-live-models') {
        const models = ['gpt-live-1.1', 'gpt-live-1.2']
        if (searchParams.get('refresh') === '1') models.push('gpt-live-1.3-preview')
        if (fixtureKeyChanged) models.push('gpt-live-1.4-preview')
        return json(response, { models })
    }
    if (pathname === '/api/voice/transcription/credentials') {
        if (request.method === 'PUT') {
            let body = ''
            for await (const chunk of request) body += chunk
            fixtureKeyChanged = JSON.parse(body).openai === 'fixture-new-openai-key'
        }
        return json(response, {
            openai: { configured: true, editable: true, source: 'settings' },
            openaiCompatible: { baseUrlEditable: true, modelEditable: true, apiKey: { editable: true } },
        })
    }
    if (pathname === '/api/voice/openai-live-connection') return json(response, { wsUrl: '/api/voice/openai-live-ws' })
    if (pathname === '/api/config') return json(response, {})
    if (pathname === '/api/push/vapid-public-key') return json(response, { publicKey: null })
    const match = pathname.match(/^\/api\/sessions\/(demo-[^/]+)(?:\/(.+))?$/)
    const session = sessions.find(row => row.id === match?.[1])
    if (session) {
        const action = match[2]
        if (!action) return json(response, { session })
        const permission = action?.match(/^permissions\/([^/]+)\/approve$/)
        if (permission && request.method === 'POST') {
            permissionAttempts++
            if (permissionAttempts === 1) return json(response, { error: 'Synthetic request failed before applying' }, 503)
            approvedPermissions.push(permission[1])
            return json(response, { ok: true })
        }
        if (session.id === contentSession.id && action === `messages/${searchHit.messageId}/context`) {
            return json(response, { messages: messagesFor(session), targetMessageId: searchHit.messageId,
                page: { epoch: 1, nextBeforeSeq: null, nextBeforeAt: null, snapshotHeadSeq: 2,
                    snapshotHeadAt: session.updatedAt, hasMore: false } })
        }
        if (session.id === contentSession.id && action === 'content-search') {
            return json(response, { matches: [searchHit], total: 1, hasPotentiallyIncompleteResults: false })
        }
        if (action === 'messages' && request.method === 'POST') {
            let body = ''
            request.on('data', chunk => { body += chunk })
            request.on('end', () => {
                sentMessages.push(JSON.parse(body).text)
                json(response, { ok: true })
            })
            return
        }
        if (action === 'messages') {
            const messages = messagesFor(session)
            return json(response, { messages, page: { direction: 'latest', readThroughRevision: 2,
                limit: 50, epoch: 1, reset: false, nextBeforeSeq: null, nextBeforeAt: null,
                nextAfterSeq: null, nextAfterAt: null, snapshotHeadSeq: 2, snapshotHeadAt: session.updatedAt,
                hasMore: false } })
        }
        if (action === 'read-state') {
            session.readState = { readRevision: 2, manualUnread: false, version: session.readState.version + 1 }
            return json(response, { readState: session.readState })
        }
        if (action === 'scratchlist') return json(response, { entries: [] })
        if (action === 'git-status') return json(response, { isGitRepo: false })
    }
    return json(response, { error: 'Not part of the demo fixture' }, 404)
})
await new Promise((resolve, reject) => fixture.once('error', reject).listen(0, '127.0.0.1', resolve))
url = `http://127.0.0.1:${fixture.address().port}`
let browser
let page
const snapshot = async name => {
    await mkdir(join(folder,'screenshots'), {recursive:true})
    await page.screenshot({ path: join(folder, 'screenshots', `${name}.png`), animations: 'disabled' })
}
try {
    browser = await chromium.launch({
        args: ['--no-sandbox', '--disable-dev-shm-usage', '--use-fake-device-for-media-stream', '--use-fake-ui-for-media-stream'],
    })
    page = await browser.newPage({ viewport: { width: 1232, height: 768 }, reducedMotion: 'reduce', serviceWorkers: 'block' })
    await page.route('**/*', route => route.request().url().startsWith(url + '/') ? route.continue() : route.abort())
    page.on('pageerror', error => console.error('Page error:', error.message))
    await page.addInitScript(({ base, token }) => {
        if (navigator.mediaDevices) {
            const acquire = navigator.mediaDevices.getUserMedia.bind(navigator.mediaDevices)
            let granted = false
            navigator.mediaDevices.getUserMedia = async (constraints) => {
                if (!granted) await new Promise(resolve => { window.releaseVoicePermission = resolve })
                granted = true
                return acquire(constraints)
            }
        }
        localStorage.setItem(`hapi_access_token::${base}`, token)
        localStorage.setItem('hapi-lang', 'en')
        localStorage.setItem('hapi-voice-mode', 'assistant')
        localStorage.setItem('hapi-voice-proactive', 'true')
        localStorage.setItem('hapi-voice-personality', JSON.stringify({ character: 'Sample voice guidance. '.repeat(330) }))
        localStorage.setItem('hapi-appearance', 'light')
        for (const feature of ['rich-composer-mentions', 'session-list-search-scope', 'scratchlist-toggle',
            'composer-terminal-to-agent', 'session-list-view-menu', 'session-title-lock']) {
            localStorage.setItem('hapi.fue.v1.' + feature, '1')
        }
    }, { base: url, token: fixtureToken })
    const messages = []
    const upgradeUrls = []
    let liveConnection
    await page.routeWebSocket('**/api/voice/openai-live-ws?*', ws => {
        liveConnection = ws
        upgradeUrls.push(ws.url())
        ws.onMessage(message => {
            const event = JSON.parse(message)
            messages.push(event)
            if (event.type === 'hapi.openai-live.setup') {
                ws.send(JSON.stringify({ type: 'session.started', session: { id: 'demo-live' } }))
            }
            if (event.type === 'session.commentary.append') {
                ws.send(JSON.stringify({ type: 'session.commentary.appended', client_event_id: event.event_id }))
            }
        })
    })
    await page.goto(`${url}/settings/voice`, { waitUntil: 'domcontentloaded' })
    await page.getByText('OpenAI GPT-Live', { exact: true }).click({ timeout: 55_000 })
    await expect.poll(() => page.evaluate(() => localStorage.getItem('hapi-voice-backend'))).toBe('openai-live')
    const model = page.getByRole('combobox', { name: 'GPT-Live model' })
    await expect(model).toHaveValue('gpt-live-1.1')
    await model.selectOption('gpt-live-1.2')
    await page.getByRole('button', { name: 'Refresh models' }).click()
    await expect(model.getByRole('option', { name: 'gpt-live-1.3-preview' })).toHaveCount(1)
    await expect(model).toHaveValue('gpt-live-1.2')
    await page.getByRole('button', { name: /Add or manage providers/ }).click()
    await page.getByRole('combobox', { name: 'Provider', exact: true }).selectOption('openai-live')
    await page.getByLabel('OpenAI API key for GPT-Live and dictation').fill('fixture-new-openai-key')
    await page.getByRole('button', { name: 'Save on hub', exact: true }).click()
    await expect(model.getByRole('option', { name: 'gpt-live-1.4-preview' })).toHaveCount(1)
    await expect(model.getByRole('option', { name: 'gpt-live-1.3-preview' })).toHaveCount(0)
    await expect(model).toHaveValue('gpt-live-1.2')
    await snapshot('openai-live-model-selection')
    await model.selectOption('')
    const modelInput = page.getByRole('textbox', { name: 'Enter a model ID' })
    const saveModel = page.getByRole('button', { name: 'Save model' })
    await modelInput.fill('gpt-live-transcribe')
    await expect(saveModel).toBeDisabled()
    const customLiveModel = 'gpt-live-1.2-2026-12-18'
    await modelInput.fill(customLiveModel)
    await snapshot('openai-live-custom-model')
    await saveModel.click()
    await page.reload({ waitUntil: 'domcontentloaded' })
    await expect(model).toHaveValue(customLiveModel)
    await snapshot('openai-live-settings')
    await page.goto(`${url}/settings/voice/advanced`, { waitUntil: 'domcontentloaded' })
    await expect(page.getByText('Persona & instructions', { exact: true }).first()).toBeVisible()
    await expect(page.getByText('How It Sounds', { exact: true })).toHaveCount(0)
    await page.goto(`${url}/sessions/demo-release`, { waitUntil: 'domcontentloaded' })
    await expect(page.getByText(conversations['demo-release'][0], { exact: true })).toBeVisible({ timeout: 55_000 })
    await page.getByRole('button', { name: 'Voice assistant', exact: true }).first().click()
    await expect.poll(() => page.evaluate(() => typeof window.releaseVoicePermission)).toBe('function')
    expect(liveConnection).toBeUndefined()
    await page.evaluate(() => window.releaseVoicePermission())
    await expect.poll(() => messages.some(frame => frame.type === 'session.input_audio.append'), { timeout: 16000 }).toBe(true)
    expect(upgradeUrls[0].length).toBeLessThan(1024)
    expect(new URL(upgradeUrls[0]).searchParams.get('model')).toBeNull()
    expect(Buffer.byteLength(messages[0].instructions)).toBeGreaterThan(8192)
    await expect.poll(() => messages.filter(frame => frame.type === 'session.commentary.append'
        && frame.content.includes('fixture-permission-pending')).length).toBe(1)
    await expect.poll(() => messages.filter(frame => frame.type === 'session.commentary.append')
        .map(frame => frame.content).filter(content => content.includes('fixture-second-permission')
            || content.includes('Give a brief spoken summary'))
        .map(content => content.includes('fixture-second-permission') ? 'permission' : 'briefing')).toEqual(['permission', 'briefing'])
    liveConnection.send(JSON.stringify({ type: 'session.output_audio.delta', delta: Buffer.alloc(2400).toString('base64') }))
    for (const [i, text] of ['Run the test suite', 'Tell me when it is done'].entries()) {
        const responseId = `fixture-response-${i}`
        const callId = `fixture-call-${i}`
        const send = (event) => liveConnection.send(JSON.stringify({ type: 'response.event', delegation_id: `fixture-delegation-${i}`, event }))
        send({ type: 'response.created', response: { id: responseId } })
        send({ type: 'response.output_item.done', item: { type: 'function_call', call_id: callId, name: 'messageCodingAgent',
            arguments: JSON.stringify({ message: text }) } })
        send({ type: 'response.completed', response: { id: responseId } })
        await expect.poll(() => sentMessages).toContain(text)
        await expect.poll(() => messages.some(frame => frame.type === 'response.item.create' && frame.item.call_id === callId)).toBe(true)
        await expect.poll(() => messages.filter(frame => frame.type === 'response.create').length).toBe(i + 1)
        if (i === 0) {
            const count = messages.filter(frame => frame.type === 'session.input_audio.append').length
            liveConnection.send(JSON.stringify({ type: 'error', error: { message: 'Speech interrupted' } }))
            await expect.poll(() => messages.filter(frame => frame.type === 'session.input_audio.append').length).toBeGreaterThan(count)
        }
    }
    for (const attempt of ['first', 'retry']) {
        const id = `fixture-permission-${attempt}`
        const sendPermission = event => liveConnection.send(JSON.stringify({ type: 'response.event', delegation_id: id, event }))
        sendPermission({ type: 'response.created', response: { id } })
        sendPermission({ type: 'response.output_item.done', item: { type: 'function_call', call_id: id,
            name: 'processPermissionRequest', arguments: JSON.stringify({ decision: 'allow', request_id: 'fixture-second-permission' }) } })
        sendPermission({ type: 'response.completed', response: { id } })
        await expect.poll(() => messages.some(frame => frame.type === 'response.item.create' && frame.item.call_id === id)).toBe(true)
    }
    await expect.poll(() => approvedPermissions).toEqual(['fixture-second-permission'])
    await snapshot('openai-live-two-turns')
    await page.getByRole('button', { name: 'Atlas API migration' }).first().click()
    await expect(page.getByRole('button', { name: 'Voice assistant', exact: true }).first()).toBeVisible()
    await expect.poll(() => messages.some(frame => frame.type === 'session.close')).toBe(true)
    const audioCount = messages.filter(frame => frame.type === 'session.input_audio.append').length
    await page.getByRole('button', { name: 'Voice assistant', exact: true }).first().click()
    await expect.poll(() => messages.filter(frame => frame.type === 'session.input_audio.append').length).toBeGreaterThan(audioCount)
    liveConnection.send(JSON.stringify({ type: 'error', error: { code: 'responses_validation_failed' } }))
    await expect(page.getByText(/Verify that your OpenAI project has access to gpt-6-luna/)).toBeVisible()
    await snapshot('openai-live-setup-error')
    console.log('Verified two delegated turns, microphone streaming and returned tool results in one browser voice session.')
} catch (error) {
    if (page) {
        console.error('Page URL:', page.url())
        console.error((await page.locator('body').innerText({ timeout: 3000 }).catch(() => '')).slice(0, 1300))
        await page.screenshot({ path: join(folder, 'failed.png'), timeout: 3000 }).catch(() => {})
    }
    console.error('Fixture requests:', Array.from(seen).join(', '))
    throw error
} finally {
    await browser?.close()
    for (const stream of streams) stream.end()
    fixture.closeAllConnections()
    fixture.close()
}
