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
let url
const now = Date.now()
const sessionRows = [
    ['demo-release', 'Release checklist', 'orion'],
    ['demo-atlas-api', 'Atlas API migration', 'atlas'],
    ['demo-atlas-tests', 'Atlas browser tests', 'atlas'],
    ['demo-atlas-log', 'Atlas changelog draft', 'atlas'],
    ['demo-docs', 'Documentation cleanup', 'docs'],
]
const questions = {
    'question-rollout': {
        tool: 'request_user_input', toolCallId: 'tool-rollout', createdAt: now - 1200,
        arguments: { isBlocking: false, questions: [{ id: 'rollout', question: 'Which region should we use for the first rollout?', options: [{ label: 'Europe' }, { label: 'Asia' }], prefill: 'Existing draft note' }] }
    },
    'question-window': {
        tool: 'request_user_input', toolCallId: 'tool-window', createdAt: now - 1000,
        arguments: { isBlocking: false, questions: [{ id: 'window', question: 'What is the rollout window?', options: [] }] }
    }
}
const sessions = sessionRows.map(([id, name, project], index) => ({
    id, namespace: 'default', seq: index + 1, createdAt: now - 60_000 * (index + 6),
    updatedAt: now - 60_000 * index, active: id !== 'demo-docs', activeAt: now,
    thinking: false, thinkingAt: 0, hasConversationContent: true, contentRevision: 2,
    metadata: {
        path: `/workspaces/${project}`, host: 'demo-workstation', name,
        machineId: id === 'demo-docs' ? 'demo-doc-runner' : 'demo-runner',
        flavor: 'codex', lifecycleState: 'running', startingMode: 'pty',
    },
    readState: {
        readRevision: 2,
        manualUnread: false,
        version: 1,
    },
    metadataVersion: 1, agentState: null, agentStateVersion: 0, model: 'gpt-5.3-codex',
    modelReasoningEffort: null, effort: null, todosUpdatedAt: 0, todoProgress: null,
    pendingRequests: [], pendingRequestsCount: 0, pendingRequestKinds: [],
    backgroundTaskCount: 0, futureScheduledMessageCount: 0, nextScheduledAt: null,
    attachedJob: null, attachedJobUpdatedAt: 0,
}))
const questionSession = sessions.find(row => row.id === 'demo-atlas-log')
function patchSession(sessionId, data) {
    const event = JSON.stringify({ type: 'session-updated', sessionId, data })
    for (const stream of streams) stream.write(`data: ${event}\n\n`)
}
function setQuestions(requests) {
    questionSession.agentState = { requests }
    questionSession.agentStateVersion += 1
    questionSession.pendingRequestsCount = Object.keys(requests).length
    questionSession.pendingRequestKinds = questionSession.pendingRequestsCount ? ['input'] : []
    questionSession.pendingRequestRefs = Object.entries(requests).map(([id, request]) => ({
        id, kind: 'input', tool: request.tool, since: request.createdAt, nonBlocking: request.arguments.isBlocking === false,
    }))
    patchSession(questionSession.id, {
        agentState: { version: questionSession.agentStateVersion, value: questionSession.agentState }
    })
}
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
const docsMachine = {
    ...machine, id: 'demo-doc-runner', seq: 2,
    metadata: { ...machine.metadata, host: 'demo-docs', displayName: 'Docs workstation' },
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
const contentSession = questionSession
const searchHit = { messageId: 'demo-atlas-log-agent', role: 'assistant', seq: 2, createdAt: contentSession.updatedAt,
    snippet: conversations[contentSession.id][1], truncated: false }
const seen = new Set()
const streams = new Set()
const json = (response, value, status = 200) => {
    response.writeHead(status, { 'content-type': 'application/json' })
    response.end(JSON.stringify(value))
}
const dist = process.argv[2]
const mime = { html: 'text/html', css: 'text/css', js: 'text/javascript', json: 'application/json',
    woff2: 'font/woff2', svg: 'image/svg+xml', wasm: 'application/wasm' }
const fixture = createServer(async (request, response) => {
    const { pathname } = new URL(request.url, url)
    seen.add(`${request.method} ${pathname}`)
    if (!pathname.startsWith('/api/')) {
        const file = pathname.startsWith('/assets/') || pathname === '/sw.js' ? pathname.slice(1) : 'index.html'
        try {
            const bytes = await readFile(join(dist, file))
            response.writeHead(200, { 'content-type': mime[file.split('.').at(-1)] || 'application/octet-stream' })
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
    if (pathname === '/api/auth') return json(response, { token: 'fixture-token', user: { id: 1, username: 'demo' } })
    if (pathname === '/api/sessions') return json(response, { sessions, serverTime: now })
    if (pathname === '/api/sessions/content-search') {
        let body = ''
        request.on('data', chunk => { body += chunk })
        request.on('end', () => {
            const { query, sessionIds } = JSON.parse(body)
            const matches = query.toLowerCase() === 'draft' && sessionIds.includes(contentSession.id)
            json(response, { results: matches ? [{ session: contentSession, match: searchHit }] : [], hasPotentiallyIncompleteResults: false })
        })
        return
    }
    if (pathname === '/api/sessions/scratchlist-status') return json(response, { sessionIds: [] })
    if (pathname === '/api/machines') return json(response, { machines: [machine, docsMachine] })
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
    if (pathname === '/api/voice/backend') return json(response, { backend: null, backends: [] })
    if (pathname === '/api/config') return json(response, {})
    if (pathname === '/api/push/vapid-public-key') return json(response, { publicKey: null })
    const match = pathname.match(/^\/api\/sessions\/(demo-[^/]+)(?:\/(.+))?$/)
    const session = sessions.find(row => row.id === match?.[1])
    if (session) {
        const action = match[2]
        if (!action) return json(response, { session })
        if (action === 'archive' && request.method === 'POST') {
            session.active = false
            session.metadata.lifecycleState = 'archived'
            return json(response, { ok: true })
        }
        if (action === 'reopen' && request.method === 'POST') {
            return json(response, { ok: true, sessionId: 'demo-atlas-api' })
        }
        if (session.id === contentSession.id && action === `messages/${searchHit.messageId}/context`) {
            return json(response, { messages: messagesFor(session), targetMessageId: searchHit.messageId,
                page: { epoch: 1, nextBeforeSeq: null, nextBeforeAt: null, snapshotHeadSeq: 2,
                    snapshotHeadAt: session.updatedAt, hasMore: false } })
        }
        if (session.id === contentSession.id && action === 'content-search') {
            return json(response, { matches: [searchHit], total: 1, hasPotentiallyIncompleteResults: false })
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
    await mkdir(join(folder, 'screenshots'), { recursive: true })
    await page.evaluate(() => document.fonts.ready)
    await page.screenshot({ path: join(folder, 'screenshots', `${name}.png`), animations: 'disabled', caret: 'initial' })
}
try {
    browser = await chromium.launch({
        executablePath: process.env.HAPI_TEST_CHROMIUM,
        args: ['--no-sandbox', '--disable-dev-shm-usage', '--disable-gpu', '--renderer-process-limit=1'],
    })
    page = await browser.newPage({ viewport: { width: 1232, height: 768 }, reducedMotion: 'reduce', serviceWorkers: 'block' })
    await page.route('**/*', route => route.request().url().startsWith(url + '/') ? route.continue() : route.abort())
    page.on('pageerror', error => console.error('Page error:', error.message))
    await page.addInitScript(base => {
        localStorage.setItem(`hapi_access_token::${base}`, 'fixture-access-token')
        localStorage.setItem('hapi-lang', 'en')
        localStorage.setItem('hapi-appearance', 'light')
        sessionStorage.setItem('hapi:composer-drafts', JSON.stringify({ 'demo-atlas-log': 'Keep this draft unsent.' }))
        for (const feature of ['rich-composer-mentions', 'scratchlist-toggle',
            'composer-terminal-to-agent', 'session-list-view-menu', 'session-title-lock']) {
            localStorage.setItem('hapi.fue.v1.' + feature, '1')
        }
    }, url)
    await page.goto(`${url}/sessions/demo-release`, { waitUntil: 'domcontentloaded' })
    await expect(page.getByText(conversations['demo-release'][0], { exact: true })).toBeVisible({ timeout: 55_000 })
    await expect(page.locator('.session-list-item').filter({ hasText: 'Release checklist' })).toBeVisible()
    await expect(page.getByTestId('runner-version-skew-banner')).toHaveCount(0)
    await expect(page.getByText(/Not part of the demo fixture|Something went wrong/)).toHaveCount(0)

    const composer = page.locator('[data-composer-shortcut-input]').getByRole('textbox')
    await expect(composer).toBeFocused()

    await page.keyboard.press('Control+g')
    await expect(page).toHaveURL(/\/sessions\/demo-atlas-api$/)
    await expect(composer).toBeFocused()

    await expect.poll(() => streams.size).toBeGreaterThan(0)
    const unread = sessions.find(row => row.id === 'demo-atlas-tests')
    unread.readState = { readRevision: 2, manualUnread: true, version: 3 }
    patchSession(unread.id, { readState: unread.readState })
    setQuestions(questions)
    await expect(page.locator('.session-list-item').filter({ hasText: 'Atlas changelog draft' })).toContainText('pending')

    await page.keyboard.press('Control+g')
    await expect(page).toHaveURL(/\/sessions\/demo-atlas-log(?:\?|$)/)
    const firstAnswer = page.locator('[data-pending-request-id="question-rollout"]').getByRole('radio', { name: 'Europe' })
    const secondAnswer = page.locator('[data-pending-request-id="question-window"] textarea')
    await expect(firstAnswer).toBeFocused()
    await expect(firstAnswer).not.toBeChecked()
    await snapshot('ctrl-g-first-option')
    await page.keyboard.press('Control+g')
    await expect(secondAnswer).toBeFocused()
    await page.keyboard.type('Start at 09:00.')
    await snapshot('ctrl-g-text-answer')
    await page.keyboard.press('Control+g')
    await expect(firstAnswer).toBeFocused()
    await expect(secondAnswer).toHaveValue('Start at 09:00.')

    setQuestions({
        'blocking-question': {
            tool: 'request_user_input', toolCallId: 'blocking-tool-id', createdAt: now + 1000,
            arguments: { isBlocking: true, questions: [{ id: 'confirm', question: 'Choose a release channel', options: [{ label: 'Stable' }, { label: 'Beta' }] }] },
        },
    })
    await expect(firstAnswer).toHaveCount(0)
    await page.keyboard.press('Control+k')
    await page.keyboard.press('Control+k')
    const contentDialog = page.getByRole('dialog', { name: 'Search sessions' })
    await contentDialog.getByRole('searchbox').fill('draft')
    const contentHit = contentDialog.getByRole('button', { name: /Atlas changelog draft.*draft groups changes/i })
    await expect(contentHit).toBeVisible()
    await contentHit.click({ button: 'right' })
    await expect(contentDialog.getByRole('menu')).toBeVisible()
    await page.keyboard.press('Escape')
    await expect(contentHit).toBeFocused()
    await page.keyboard.press('Enter')
    await expect(contentDialog).toHaveCount(0)
    await expect(page.locator('[data-hapi-source-search-match]')).toHaveCount(1)
    const terminal = page.getByRole('button', { name: 'Terminal', exact: true }).and(page.locator('[aria-pressed="false"]'))
    await terminal.click()
    await expect(terminal).toHaveCount(0)
    const terminalInput = page.locator('[data-agent-terminal] .xterm-helper-textarea')
    await terminalInput.focus()
    await expect(terminalInput).toBeFocused()
    const delivery = await terminalInput.evaluate(input => {
        let repeatedEvents = 0
        const countRepeat = event => { if (event.repeat) repeatedEvents++ }
        input.addEventListener('keydown', countRepeat)
        const key = { key: 'g', code: 'KeyG', ctrlKey: true, bubbles: true, cancelable: true }
        const pressed = input.dispatchEvent(new KeyboardEvent('keydown', key))
        const repeated = input.dispatchEvent(new KeyboardEvent('keydown', { ...key, repeat: true }))
        input.dispatchEvent(new KeyboardEvent('keyup', key))
        input.removeEventListener('keydown', countRepeat)
        return { pressed, repeated, repeatedEvents }
    })
    expect(delivery).toEqual({ pressed: false, repeated: false, repeatedEvents: 0 })
    const blockingAnswer = page.locator('[data-question-request-id="blocking-question"]').getByRole('radio', { name: 'Stable' })
    await expect(blockingAnswer).toBeFocused()
    await expect(terminal).toHaveCount(1)
    await expect(page.locator('[data-hapi-source-search-match]')).toHaveCount(0)
    await expect(blockingAnswer).not.toBeChecked()
    await snapshot('ctrl-g-blocking-option')
    setQuestions({
        'text-only-question': {
            tool: 'AskUserQuestion', toolCallId: 'text-only-tool-id', createdAt: now + 2000,
            arguments: { questions: [{ question: 'What should the release note say?', options: [], allowFreeText: true }] },
        },
    })
    await expect(blockingAnswer).toHaveCount(0)
    const textOnly = page.locator('[data-question-request-id="text-only-question"] textarea')
    await expect(textOnly).toBeVisible()
    await page.keyboard.press('Control+g')
    await expect(textOnly).toBeFocused()
    await page.keyboard.type('The release is ready.')
    await snapshot('ctrl-g-text-only-opencode')
    setQuestions({})
    await expect(textOnly).toHaveCount(0)
    await page.keyboard.press('Control+g')
    await expect(page).toHaveURL(/\/sessions\/demo-atlas-tests$/)
    await expect(composer).toBeFocused()

    unread.readState = { readRevision: 2, manualUnread: false, version: 10 }
    patchSession(unread.id, { readState: unread.readState })
    await page.keyboard.press('Control+g')
    await expect(page).toHaveURL(/\/sessions\/demo-atlas-log$/)
    await expect(composer).toBeFocused()
    await page.keyboard.press('Control+k')
    const dialog = page.getByRole('dialog', { name: 'Search sessions' })
    const search = dialog.getByRole('searchbox')
    await search.fill('Atlas')
    await page.keyboard.press('ArrowDown')
    await expect(dialog.getByTestId('search-result-announcement')).toContainText('Atlas')
    await expect(search).toBeFocused()
    await snapshot('ctrl-k-announced-search-result')
    const menuRow = dialog.getByRole('button', { name: 'Atlas changelog draft' }).first()
    const rowBox = await menuRow.boundingBox()
    await menuRow.click({ button: 'right', position: { x: rowBox.width - 5, y: rowBox.height / 2 } })
    const rename = dialog.getByRole('menuitem', { name: 'Rename', exact: true })
    await rename.click({ trial: true })
    const menuBox = await dialog.getByRole('menu').boundingBox()
    expect(Math.abs(menuBox.x + menuBox.width / 2 - (rowBox.x + rowBox.width - 5))).toBeLessThan(12)
    await snapshot('ctrl-k-result-context-menu')
    await page.keyboard.press('Escape')
    await expect(dialog.getByRole('menu')).toHaveCount(0)
    await expect(menuRow).toBeFocused()
    await expect(search).toHaveValue('Atlas')
    const projectTrigger = dialog.getByTitle('/workspaces/atlas', { exact: true })
    await projectTrigger.focus()
    await page.keyboard.press('Shift+F10')
    await expect(dialog.getByRole('menu')).toBeVisible()
    await page.keyboard.press('Escape')
    await expect(dialog.getByRole('menu')).toHaveCount(0)
    await expect(projectTrigger).toBeFocused()
    await expect(search).toHaveValue('Atlas')
    await search.focus()
    const scope = dialog.getByTestId('session-list-search-scope')
    for (let i = 0; i < 3 && !await scope.evaluate(button => button.matches(':focus')); i++) {
        await page.keyboard.press('Shift+Tab')
    }
    await expect(scope).toBeFocused()
    await page.keyboard.press('Enter')
    await expect(scope).toHaveAttribute('data-search-scope', 'content')
    await expect(page.getByRole('button', { name: 'Got it', exact: true })).toHaveCount(0)
    await page.keyboard.press('Tab')
    await expect(dialog.locator(':focus')).toHaveCount(1)
    await snapshot('ctrl-k-scope-keyboard')
    await page.addInitScript(() => {
        localStorage.setItem('hapi-session-list-machine-filter', 'demo-runner')
        localStorage.setItem('hapi-session-list-status', 'active')
        localStorage.setItem('hapi-session-list-unread-only', 'true')
    })
    await page.setViewportSize({ width: 390, height: 720 })
    await page.reload({ waitUntil: 'domcontentloaded' })
    await expect(page.getByText(conversations['demo-atlas-log'][0], { exact: true })).toBeVisible({ timeout: 55_000 })
    const mobileSearch = page.getByRole('dialog', { name: 'Search sessions' })
    await expect(async () => {
        if (!await mobileSearch.count()) await page.keyboard.press('Control+k')
        expect(await mobileSearch.count()).toBe(1)
    }).toPass({ timeout: 10000 })
    const mobileInput = mobileSearch.getByRole('searchbox')
    const machineFilter = mobileSearch.getByRole('group', { name: 'Filter sessions by machine' })
    await expect(machineFilter).toBeVisible()
    await expect(machineFilter.getByRole('button', { name: /Demo workstation/ })).toHaveAttribute('aria-pressed', 'true')
    await mobileInput.fill('Documentation')
    await expect(mobileSearch.getByRole('button', { name: /Documentation cleanup/ })).toHaveCount(0)
    await machineFilter.getByRole('button', { name: /All/ }).click()
    await expect(mobileInput).toHaveValue('Documentation')
    await expect(mobileSearch.getByRole('button', { name: /Documentation cleanup/ })).toBeVisible()
    await expect.poll(() => page.evaluate(() => localStorage.getItem('hapi-session-list-machine-filter'))).toBe('demo-runner')
    expect(await page.evaluate(() => localStorage.getItem('hapi-session-list-status'))).toBe('active')
    expect(await page.evaluate(() => localStorage.getItem('hapi-session-list-unread-only'))).toBe('true')
    await snapshot('ctrl-k-mobile-machine-scope')
    await page.setViewportSize({ width: 1232, height: 768 })
    await mobileInput.fill('Release checklist')
    const archiveRow = mobileSearch.locator('[data-session-row-id="demo-release"]')
    await archiveRow.getByRole('button', { name: 'Release checklist' }).hover()
    await archiveRow.getByRole('button', { name: 'Archive', exact: true }).click()
    await page.keyboard.press('Escape')
    await expect(mobileSearch).toHaveCount(0)
    await page.getByRole('button', { name: 'Reopen', exact: true }).click()
    await expect(page).toHaveURL(/\/sessions\/demo-atlas-api(?:\?|$)/)
    await page.keyboard.press('Control+k')
    const releaseDialog = page.getByRole('dialog', { name: 'Search sessions' })
    await releaseDialog.getByRole('searchbox').fill('Atlas changelog draft')
    const result = releaseDialog.getByRole('button', { name: /Atlas changelog draft/ })
    await result.click({ button: 'right' })
    await expect(releaseDialog.getByRole('menu')).toBeVisible()
    await page.keyboard.press('Escape')
    await expect(releaseDialog.getByRole('menu')).toHaveCount(0)
    await releaseDialog.getByRole('searchbox').focus()
    await page.keyboard.press('ArrowDown')
    await page.keyboard.down('Enter')
    await page.keyboard.down('Enter')
    await expect(releaseDialog).toBeVisible()
    await page.keyboard.up('Enter')
    await expect(page).toHaveURL(/\/sessions\/demo-atlas-log(?:\?|$)/)
    await expect(composer).toBeFocused()
    await expect.poll(() => composer.evaluate(element => element.value ?? element.textContent)).toContain('Keep this draft unsent.')
    expect(seen.has('POST /api/sessions/demo-atlas-log/messages')).toBe(false)
    setQuestions(questions)
    await page.goto(`${url}/sessions/demo-atlas-log/files`, { waitUntil: 'domcontentloaded' })
    await expect(page).toHaveURL(/\/sessions\/demo-atlas-log\/files(?:\?|$)/)
    await expect(page.locator('.session-list-item').filter({ hasText: 'Atlas changelog draft' })).toBeVisible()
    await page.keyboard.press('Control+g')
    await expect(page).toHaveURL(/\/sessions\/demo-atlas-log(?:\?|$)/)
    await expect(page.locator('[data-pending-request-id="question-rollout"]').getByRole('radio', { name: 'Europe' })).toBeFocused()
    await page.goBack()
    await expect(page).toHaveURL(/\/sessions\/demo-atlas-log\/files(?:\?|$)/)
    await page.addInitScript(() => Object.defineProperty(navigator, 'userAgent', { value: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)' }))
    await page.goto(`${url}/sessions/demo-atlas-log`, { waitUntil: 'domcontentloaded' })
    await expect(composer).toBeFocused()
    expect(await page.evaluate(() => navigator.userAgent)).toContain('Macintosh')
    const mobileKey = (input, metaKey) => input.dispatchEvent(new KeyboardEvent('keydown', {
        key: 'k', code: 'KeyK', ctrlKey: !metaKey, metaKey, bubbles: true, cancelable: true,
    }))
    expect(await composer.evaluate(mobileKey, false)).toBe(true)
    const macSearch = page.getByRole('dialog', { name: 'Search sessions' })
    await expect(macSearch).toHaveCount(0)
    expect(await composer.evaluate(mobileKey, true)).toBe(false)
    await expect(macSearch.getByRole('searchbox')).toBeFocused()
    await expect(macSearch.getByTestId('session-list-search-scope')).toHaveAttribute('data-search-scope', 'metadata')
    expect(await macSearch.getByRole('searchbox').evaluate(mobileKey, true)).toBe(false)
    await expect(macSearch.getByTestId('session-list-search-scope')).toHaveAttribute('data-search-scope', 'content')
    console.log('Verified first choice, free-text focus, blocking inline choice, draft preservation and Ctrl+G priority.')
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
