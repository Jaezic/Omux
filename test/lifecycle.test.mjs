// Tab lifecycle against a fake Orca runtime and fake tmux: the only path that kills a tmux
// window/pane is the user closing exactly one tab while the session's other tabs live on.
import assert from 'node:assert/strict'
import { beforeEach, mock, test } from 'node:test'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

process.env.ORCA_TMUX_HOME = mkdtempSync(join(tmpdir(), 'omux-test-'))
const { createSyncEngine, hookScript } = await import('../lib/sync.mjs')

function fakeOrca() {
  const orca = { groups: [], workspaces: [], terminals: [], repos: [], meta: new Map(), seq: 0, runtimeId: 'run-1', views: new Map(), lanes: [{ id: 'todo', label: 'Todo' }] }
  const id = (p) => `${p}-${++orca.seq}`
  orca.calls = []
  orca.sent = []
  orca.bridge = {
    async call(_env, method, params) {
      orca.calls.push(method)
      switch (method) {
        case 'projectGroup.list':
          return { groups: orca.groups }
        case 'projectGroup.create': {
          const group = { id: id('g'), ...params }
          orca.groups.push(group)
          return { group }
        }
        case 'projectGroup.update':
          Object.assign(orca.groups.find((g) => g.id === params.groupId) ?? {}, params.updates)
          return {}
        case 'projectGroup.delete':
          orca.groups = orca.groups.filter((g) => g.id !== params.groupId)
          return {}
        case 'folderWorkspace.list':
          return { folderWorkspaces: orca.workspaces }
        case 'folderWorkspace.create': {
          const fw = { id: id('fw'), createdAt: Date.now(), ...params }
          orca.workspaces.push(fw)
          return { folderWorkspace: fw }
        }
        case 'folderWorkspace.update':
          Object.assign(orca.workspaces.find((f) => f.id === params.folderWorkspaceId) ?? {}, params.updates)
          return {}
        case 'folderWorkspace.delete':
          orca.workspaces = orca.workspaces.filter((f) => f.id !== params.folderWorkspaceId)
          return {}
        case 'terminal.list':
          return { terminals: [...orca.terminals] } // a snapshot, like Orca's
        case 'repo.list':
          return { repos: orca.repos }
        case 'repo.add': {
          const repo = { id: id('repo'), path: params.path, kind: params.kind, projectGroupId: null }
          orca.repos.push(repo)
          return { repo }
        }
        case 'repo.rm':
          orca.repos = orca.repos.filter((r) => `id:${r.id}` !== params.repo)
          return {}
        case 'projectGroup.moveProject':
          orca.repos.find((r) => `id:${r.id}` === params.repo).projectGroupId = params.groupId
          return {}
        case 'worktree.list':
          return { worktrees: orca.repos.map((r) => ({ id: `${r.id}::${r.path}`, path: r.path, ...orca.meta.get(`${r.id}::${r.path}`) })) }
        case 'worktree.set': {
          const { worktree, ...updates } = params
          const key = worktree.replace(/^id:/, '')
          orca.meta.set(key, { ...orca.meta.get(key), ...updates })
          return {}
        }
        case 'terminal.create': {
          const handle = id('term')
          orca.terminals.push({ handle, worktreeId: params.worktree.replace(/^id:/, ''), title: params.title })
          // The attach command ends with: _ '<session>' '<window>' '<pane>'
          const [, , windowId, paneId] = params.command.match(/_ '([^']*)' '([^']*)' '([^']*)'$/)
          orca.views.set(paneId ? `orca-p${paneId.slice(1)}` : `orca-w${windowId.slice(1)}`, { attached: true, tty: `/dev/ttys0${paneId?.slice(1) ?? 0}` })
          return { terminal: { handle } }
        }
        case 'terminal.closeTab':
        case 'terminal.close':
          orca.terminals = orca.terminals.filter((t) => t.handle !== params.terminal)
          return {}
        case 'terminal.rename':
          return {}
        case 'terminal.focus':
          orca.focused = [...(orca.focused ?? []), params.terminal]
          return {}
        case 'terminal.send': {
          // Typed into a tab's shell: an attach command makes that tab the window's view.
          orca.sent.push(params)
          const [, , windowId, paneId] = params.text.match(/_ '([^']*)' '([^']*)' '([^']*)'$/) ?? []
          if (windowId) {
            orca.views.set(paneId ? `orca-p${paneId.slice(1)}` : `orca-w${windowId.slice(1)}`, { attached: true, tty: '/dev/ttys099' })
          }
          return {}
        }
        case 'terminal.isRunningAgent':
          return { isRunningAgent: Boolean(orca.terminals.find((t) => t.handle === params.terminal)?.screen) }
        case 'terminal.read':
          return { terminal: { tail: orca.terminals.find((t) => t.handle === params.terminal)?.screen ?? [] } }
        case 'linear.status':
          return { connected: orca.linear !== undefined }
        case 'linear.getIssue':
          if (!orca.linear?.includes(params.id)) {
            throw new Error('not found')
          }
          return { issue: { identifier: params.id } }
        case 'ui.get':
          return { ui: { workspaceStatuses: orca.lanes } }
        default:
          throw new Error(`unexpected ${method}`)
      }
    }
  }
  orca.cli = {
    status: async () => ({ runtime: { runtimeId: orca.runtimeId } }),
    listHosts: async () => [],
    listEnvironments: async () => []
  }
  return orca
}

// tmux: session "0" with window @1 (claude %1 + codex %2) and window @2 (no agent).
function fakeTmux(orca) {
  const tmux = { commands: [], windows: null }
  tmux.windows = [
    {
      id: '@1', index: 1, name: 'work', path: '/repo',
      panes: [
        { id: '%1', index: 1, agent: 'claude', state: 'idle', title: '✳ a' },
        { id: '%2', index: 2, agent: 'codex', state: 'idle', title: 'b' }
      ]
    },
    { id: '@2', index: 2, name: 'shell', path: '/tmp', panes: [{ id: '%3', index: 1, agent: null, state: null, title: 'zsh' }] }
  ]
  tmux.extraSessions = [] // sessions created through new-session
  tmux.sessionName = '0'
  tmux.scan = async (host) => ({
    host,
    home: '/home/me',
    views: orca.views,
    sessions: [{ name: tmux.sessionName, id: '$0', windows: structuredClone(tmux.windows) }, ...structuredClone(tmux.extraSessions)]
  })
  tmux.nested = [] // "<window folder>\t<changed repo>" lines the nested scan reports
  tmux.run = async (_host, script) => {
    tmux.commands.push(script)
    const session = script.match(/rename-session -t '=([^']*)' '([^']*)'$/)
    if (session && session[1] === tmux.sessionName) {
      tmux.sessionName = session[2]
    }
    const renamed = script.match(/^tmux rename-window -t '(@\d+)' '([^']*)'$/)
    if (renamed) {
      tmux.windows.find((w) => w.id === renamed[1]).name = renamed[2]
    }
    const created = script.match(/new-session -d -s '([^']+)'/)
    if (created) {
      tmux.extraSessions.push({
        name: created[1],
        windows: [{ id: '@50', index: 1, name: 'zsh', path: '/home/me', panes: [{ id: '%50', index: 1, agent: null, state: null, title: 'zsh' }] }]
      })
    }
    if (script.startsWith('ps -eo')) {
      return tmux.ps ?? ''
    }
    if (script.includes('-name .git -print')) {
      return tmux.nested.join('\n') + '\n'
    }
    return script.includes('new-window') ? '@99 3 zsh\n' : ''
  }
  tmux.kills = () => tmux.commands.filter((c) => /kill-(window|pane)/.test(c))
  return tmux
}

let orca, tmux, engine
const tabFor = (paneOrWindow) => {
  const view = paneOrWindow.startsWith('%') ? `orca-p${paneOrWindow.slice(1)}` : `orca-w${paneOrWindow.slice(1)}`
  return { view }
}
// A window that cd'd into or out of a repo moves card only after staying there a minute.
async function settleMove() {
  await settle()
  mock.timers.tick(61_000)
  await settle()
}
async function settle() {
  await engine.tick()
  mock.timers.tick(5_000)
  await engine.tick()
}
// The user closes a tab in Orca: its terminal disappears and its tmux view detaches.
function userCloses(paneOrWindow, handle) {
  orca.terminals = orca.terminals.filter((t) => t.handle !== handle)
  orca.views.set(tabFor(paneOrWindow).view, { attached: false })
}
// Agent tabs are titled by their task: the fake claude pane's is "a", the codex pane's "b".
const TASK = { claude: 'a', codex: 'b' }
const handleOf = (name) =>
  (TASK[name] ? orca.terminals.find((t) => t.title === TASK[name]) : orca.terminals.find((t) => t.title.includes(name)))?.handle

beforeEach(async () => {
  rmSync(join(process.env.ORCA_TMUX_HOME, 'state.json'), { force: true })
  mock.timers.reset()
  mock.timers.enable({ apis: ['Date'], now: Date.UTC(2026, 9, 26, 5, 0) })
  orca = fakeOrca()
  tmux = fakeTmux(orca)
  engine = createSyncEngine({ cli: orca.cli, bridge: orca.bridge, env: {}, scan: (...args) => tmux.scan(...args), runTmux: tmux.run, log: process.env.OMUX_TEST_LOG ? console.log : undefined })
  await engine.tick()
})

test('first pass: one group, a workspace per window, a tab per agent pane (or per window)', () => {
  assert.equal(orca.groups.length, 1)
  assert.equal(orca.groups[0].parentPath, '/home/me', 'the sidebar hides groups without parentPath')
  assert.deepEqual(orca.workspaces.map((f) => [f.name, f.folderPath]).sort(), [
    ['1 work', '/repo'],
    ['2 shell', '/tmp']
  ])
  assert.equal(orca.terminals.length, 3, 'claude tab + codex tab + shell window tab')
  assert.deepEqual(tmux.kills(), [])
})

test('closing one tab kills only that pane', async () => {
  await settle()
  userCloses('%2', handleOf('codex'))
  await settle()
  assert.deepEqual(tmux.kills(), [`tmux kill-pane -t '%2'`])
})

test('closing a window tab kills that window', async () => {
  await settle()
  userCloses('@2', handleOf('shell'))
  await settle()
  assert.deepEqual(tmux.kills(), [`tmux kill-window -t '@2'`])
})

test('several tabs disappearing at once (sleep, restart) kills nothing and keeps them closed', async () => {
  await settle()
  userCloses('%1', handleOf('claude'))
  userCloses('%2', handleOf('codex'))
  await settle()
  assert.deepEqual(tmux.kills(), [])
  await settle()
  assert.equal(orca.terminals.length, 1, 'dismissed tabs are not reopened')
})

test('a closed tab lingering in Orca listings for a moment does not count as a detach', async () => {
  await settle()
  const handle = handleOf('codex')
  orca.views.set('orca-p2', { attached: false }) // view gone, terminal still listed (Orca lags ~2s)
  await engine.tick()
  orca.terminals = orca.terminals.filter((t) => t.handle !== handle)
  mock.timers.tick(5_000)
  await engine.tick()
  assert.deepEqual(tmux.kills(), [`tmux kill-pane -t '%2'`])
})

test('a detach (tab still open, view gone) reopens the tab and kills nothing', async () => {
  await settle()
  const before = handleOf('codex')
  orca.views.set('orca-p2', { attached: false })
  await settle()
  assert.deepEqual(tmux.kills(), [])
  assert.ok(!orca.terminals.some((t) => t.handle === before), 'the detached tab is closed')
  assert.ok(handleOf('codex'), 'and a fresh one attached')
})

test('tabs gone after an Orca restart are recreated, never killed', async () => {
  await settle()
  orca.terminals = []
  for (const v of orca.views.keys()) {
    orca.views.set(v, { attached: false })
  }
  orca.runtimeId = 'run-2'
  mock.timers.tick(31_000) // Orca facts refresh every 30s
  await settle()
  await settle()
  assert.deepEqual(tmux.kills(), [])
  assert.equal(orca.terminals.length, 3)
})

test('a stale untracked workspace is cleaned up, a fresh one becomes one new window', async () => {
  const group = orca.groups[0].id
  orca.workspaces.push({ id: 'old', projectGroupId: group, name: 'debris', folderPath: '/x', createdAt: Date.now() - 600_000 })
  orca.workspaces.push({ id: 'new1', projectGroupId: group, name: 'mine', folderPath: '/y', createdAt: Date.now() })
  orca.workspaces.push({ id: 'new2', projectGroupId: group, name: 'mine2', folderPath: '/z', createdAt: Date.now() })
  await engine.tick()
  assert.ok(!orca.workspaces.some((f) => f.id === 'old'), 'debris removed')
  assert.equal(tmux.commands.filter((c) => c.includes('new-window')).length, 1, 'at most one adoption per pass')
})

// The user removes a window's workspace in Orca: the workspace and its tabs go away.
function userRemovesWorkspace(name) {
  const fw = orca.workspaces.find((f) => f.name === name)
  orca.workspaces = orca.workspaces.filter((f) => f !== fw)
  for (const t of orca.terminals.filter((t) => t.worktreeId === `folder:${fw.id}`)) {
    orca.terminals = orca.terminals.filter((x) => x !== t)
  }
  for (const v of orca.views.keys()) {
    if ((name === '1 work' && /^orca-p[12]$/.test(v)) || (name === '2 shell' && v === 'orca-w2')) {
      orca.views.set(v, { attached: false })
    }
  }
}

test('removing a workspace kills its tmux window', async () => {
  await settle()
  userRemovesWorkspace('1 work')
  await settle()
  assert.deepEqual(tmux.kills(), [`tmux kill-window -t '@1'`])
})

test('removing every workspace at once kills nothing and does not bring them back', async () => {
  await settle()
  userRemovesWorkspace('1 work')
  userRemovesWorkspace('2 shell')
  await settle()
  await settle()
  assert.deepEqual(tmux.kills(), [])
  assert.equal(orca.workspaces.length, 0, 'kept windows stay without a workspace')
  engine.reopenDismissed()
  await settle()
  assert.equal(orca.workspaces.length, 2, '"Reopen Closed Windows" brings them back')
})

// --- git project cards (window folder inside a repo, like VS Code) --------------------------

function gitWindows() {
  tmux.windows = [
    { id: '@1', index: 1, name: 'api', path: '/src/app/api', gitRoot: '/src/app', panes: [{ id: '%1', index: 1, agent: 'claude', state: 'idle', title: '✳ a' }] },
    { id: '@2', index: 2, name: 'web', path: '/src/app/web', gitRoot: '/src/app', panes: [{ id: '%2', index: 1, agent: 'codex', state: 'idle', title: 'b' }] },
    { id: '@3', index: 3, name: 'notes', path: '/notes', gitRoot: null, panes: [{ id: '%3', index: 1, agent: null, state: null, title: 'zsh' }] }
  ]
}

test('a window inside a git repo gets the repo as a git card in its session group', async () => {
  gitWindows()
  await settleMove()
  assert.equal(orca.repos.length, 1, 'one card for the shared repo')
  assert.equal(orca.repos[0].path, '/src/app')
  assert.equal(orca.repos[0].projectGroupId, orca.groups[0].id)
  assert.deepEqual(orca.workspaces.map((f) => f.name), ['3 notes'], 'non-git window keeps a folder workspace')
  const onRepo = orca.terminals.filter((t) => t.worktreeId === `${orca.repos[0].id}::/src/app`)
  assert.equal(onRepo.length, 2, 'both windows\' agent tabs live on the shared card')
  assert.equal(orca.meta.get(`${orca.repos[0].id}::/src/app`).displayName, '1 api', 'a shared card is named after its first window')
  tmux.windows[0].autoName = true
  tmux.windows[0].name = 'zsh'
  await engine.tick()
  assert.equal(orca.meta.get(`${orca.repos[0].id}::/src/app`).displayName, '2 web', 'a window someone named comes before a shell')
})

test('tabs of two windows on one git card are never mistaken for "+" tabs', async () => {
  gitWindows()
  await settleMove()
  await settle()
  await settle()
  assert.equal(tmux.commands.filter((c) => c.includes('new-window')).length, 0)
  assert.deepEqual(tmux.kills(), [])
})

test('Orca\'s default shell in a just-added git card is closed, not turned into a window', async () => {
  gitWindows()
  await engine.tick()
  mock.timers.tick(61_000) // the windows moved into the repo a minute ago
  await engine.tick()
  const card = `${orca.repos[0].id}::/src/app`
  orca.terminals.push({ handle: 'default-shell', worktreeId: card, title: 'Terminal 1' })
  await settle()
  assert.ok(!orca.terminals.some((t) => t.handle === 'default-shell'))
  assert.equal(tmux.commands.filter((c) => c.includes('new-window')).length, 0)
})

test('removing a git card used by one window kills that window', async () => {
  tmux.windows[0].gitRoot = '/repo' // "1 work" is in a repo, "2 shell" is not
  await settleMove()
  await settle()
  const repo = orca.repos[0]
  orca.repos = []
  orca.terminals = orca.terminals.filter((t) => !t.worktreeId.startsWith(repo.id))
  orca.views.set('orca-p1', { attached: false })
  orca.views.set('orca-p2', { attached: false })
  await settle()
  assert.deepEqual(tmux.kills(), [`tmux kill-window -t '@1'`])
})

test('cd into or out of a repo moves the window card only after a minute there', async () => {
  tmux.windows[0].gitRoot = '/repo'
  await settle()
  assert.equal(orca.repos.length, 0, 'a quick cd into a repo does not pull the tab away')
  tmux.windows[0].gitRoot = null // and back out
  await settle()
  mock.timers.tick(61_000)
  await settle()
  assert.equal(orca.repos.length, 0)
  tmux.windows[0].gitRoot = '/repo'
  await settleMove()
  assert.equal(orca.repos.length, 1, 'stayed a minute: on the git card')
})

test('cd out of a repo moves the window to a folder workspace and drops the unused git card', async () => {
  tmux.windows[0].gitRoot = '/repo'
  await settleMove()
  assert.equal(orca.repos.length, 1)
  tmux.windows[0].gitRoot = null
  tmux.windows[0].path = '/elsewhere'
  await settleMove()
  await settle()
  assert.deepEqual(tmux.kills(), [], 'moving cards never kills')
  assert.ok(orca.workspaces.some((f) => f.name === '1 work' && f.folderPath === '/elsewhere'))
  mock.timers.tick(121_000)
  const calls = []
  const call = orca.bridge.call
  orca.bridge.call = (env, method, params) => (calls.push([method, params]), call(env, method, params))
  await engine.tick()
  assert.equal(orca.repos.length, 0, 'the card this tool added is unregistered once unused')
  // Archived first: Orca's sidebar keeps a project removed through the runtime as a dead row.
  const archive = calls.findIndex(([m, p]) => m === 'worktree.set' && p.isArchived === true && p.worktree.endsWith('::/repo'))
  assert.ok(archive >= 0 && archive < calls.findIndex(([m]) => m === 'repo.rm'))
})

// --- changed repos nested in a non-git window's folder -----------------------------------

const nestedCard = () => orca.repos.find((r) => r.path === '/repo/va-vault')
const withLane = () => orca.lanes.push({ id: 'repos-lane', label: '저장소' })

test('a changed repo inside a window folder gets a card in the 저장소 lane, without tabs', async () => {
  withLane()
  tmux.nested = ['/repo\t/repo/va-vault']
  mock.timers.tick(61_000)
  await settle()
  const repo = nestedCard()
  assert.ok(repo, 'card added')
  assert.equal(repo.projectGroupId, orca.groups[0].id)
  const meta = orca.meta.get(`${repo.id}::/repo/va-vault`)
  assert.equal(meta.workspaceStatus, 'repos-lane')
  assert.equal(meta.displayName, 'work/va-vault')
  assert.equal(orca.terminals.filter((t) => t.worktreeId.startsWith(repo.id)).length, 0, 'no agent tabs on it')
  await settle()
  assert.equal(orca.repos.filter((r) => r.path === '/repo/va-vault').length, 1, 'not added twice')
  assert.deepEqual(tmux.kills(), [])
})

test('without a 저장소 lane, no nested cards are added', async () => {
  tmux.nested = ['/repo\t/repo/va-vault']
  mock.timers.tick(61_000)
  await settle()
  assert.equal(nestedCard(), undefined)
})

test('a nested card leaves 10 minutes after its repo is clean again', async () => {
  withLane()
  tmux.nested = ['/repo\t/repo/va-vault']
  mock.timers.tick(61_000)
  await settle()
  assert.ok(nestedCard())
  tmux.nested = []
  mock.timers.tick(61_000)
  await settle()
  assert.ok(nestedCard(), 'kept during the grace period')
  mock.timers.tick(600_000)
  await settle()
  assert.equal(nestedCard(), undefined)
})

test('a nested card the user removed is not added back', async () => {
  withLane()
  tmux.nested = ['/repo\t/repo/va-vault']
  mock.timers.tick(61_000)
  await settle()
  orca.repos = orca.repos.filter((r) => r.path !== '/repo/va-vault')
  mock.timers.tick(61_000)
  await settle()
  await settle()
  assert.equal(nestedCard(), undefined)
  assert.deepEqual(tmux.kills(), [], 'removing a nested card never touches tmux')
})

test('a removed nested card is remembered in the state file, so a restart does not add it back', async () => {
  withLane()
  tmux.nested = ['/repo\t/repo/va-vault']
  mock.timers.tick(61_000)
  await settle()
  orca.repos = orca.repos.filter((r) => r.path !== '/repo/va-vault')
  mock.timers.tick(61_000)
  await settle()
  const saved = JSON.parse(readFileSync(join(process.env.ORCA_TMUX_HOME, 'state.json'), 'utf8'))
  assert.deepEqual(saved.nestedDismissed, ['local//repo/va-vault'])
})

test('a nested card deleted in Orca but left archived is removed and not added back', async () => {
  withLane()
  tmux.nested = ['/repo\t/repo/va-vault']
  mock.timers.tick(61_000)
  await settle()
  const repo = nestedCard()
  orca.meta.set(`${repo.id}::/repo/va-vault`, { ...orca.meta.get(`${repo.id}::/repo/va-vault`), isArchived: true })
  mock.timers.tick(61_000)
  await settle()
  await settle()
  assert.equal(nestedCard(), undefined)
})

// --- creating from Orca ----------------------------------------------------------------------

test('a group added in Orca as "local · <name>" becomes a tmux session, kept as its group', async () => {
  const group = { id: 'user-group', name: 'local · api: v2', parentPath: '/src', createdAt: Date.now() }
  orca.groups.push(group)
  await engine.tick()
  assert.ok(tmux.commands.some((c) => c.includes(`new-session -d -s 'api_ v2' -c '/src'`)), 'tmux-safe session name')
  assert.equal(group.name, 'local · api_ v2', 'the group is renamed to the real session name')
  await settle()
  assert.ok(orca.groups.some((g) => g.id === 'user-group'), 'the group is kept, not treated as a leftover')
  assert.ok(orca.workspaces.some((f) => f.projectGroupId === 'user-group'), 'and gets the new session\'s window')
})

test('an old untracked group named like ours is still cleaned up as a leftover', async () => {
  orca.groups.push({ id: 'stale', name: 'local · gone', parentPath: '/x', createdAt: Date.now() - 600_000 })
  await engine.tick()
  assert.ok(!orca.groups.some((g) => g.id === 'stale'))
  assert.ok(!tmux.commands.some((c) => c.includes('new-session')))
})

test('a workspace added as "claude <name>" opens a window running claude, named <name>', async () => {
  const group = orca.groups[0].id
  orca.workspaces.push({ id: 'ws-claude', projectGroupId: group, name: 'claude fix login', folderPath: '/repo/web', createdAt: Date.now() })
  await engine.tick()
  const cmd = tmux.commands.find((c) => c.includes('send-keys'))
  assert.ok(tmux.commands.some((c) => c.includes(`new-window -d -P -F '#{window_id} #{window_index} #{window_name}' -c '/repo/web'`)))
  assert.match(cmd, /send-keys -t '@99' -l 'claude'/)
  assert.match(cmd, /rename-window -t '@99' 'fix login'/)
})

test('a plain workspace name opens a plain shell window', async () => {
  orca.workspaces.push({ id: 'ws-plain', projectGroupId: orca.groups[0].id, name: 'notes', folderPath: '/notes', createdAt: Date.now() })
  await engine.tick()
  assert.ok(tmux.commands.some((c) => c.includes('new-window')))
  assert.ok(!tmux.commands.some((c) => c.includes('send-keys')))
})

test('a workspace created with an agent picked in Orca runs it in tmux and closes Orca\'s agent tab', async () => {
  orca.workspaces.push({ id: 'ws-pick', projectGroupId: orca.groups[0].id, name: 'fix login', folderPath: '/notes', createdAt: Date.now(), createdWithAgent: 'codex' })
  orca.terminals.push({ handle: 'orca-agent', worktreeId: 'folder:ws-pick', title: 'codex' })
  await engine.tick()
  const cmd = tmux.commands.find((c) => c.includes('send-keys'))
  assert.match(cmd, /send-keys -t '@99' -l 'codex'/)
  assert.match(cmd, /rename-window -t '@99' 'fix login'/)
  assert.ok(cmd.includes(` \\; send-keys -t '@99' Enter \\; rename-window`), 'one shell command: tmux gets the ; itself')
  tmux.windows.push({ id: '@99', index: 3, name: 'fix login', path: '/notes', panes: [{ id: '%99', index: 1, agent: 'codex', state: 'idle', title: 'x' }] })
  await engine.tick()
  assert.ok(!orca.terminals.some((t) => t.handle === 'orca-agent'), 'the agent runs once, inside tmux')
  assert.equal(tmux.commands.filter((c) => c.includes('new-window')).length, 1, 'Orca\'s agent tab is not a "+" tab')
})

test('the dialog\'s default name does not rename the window', async () => {
  orca.workspaces.push({ id: 'ws-def', projectGroupId: orca.groups[0].id, name: 'local · 0 workspace', folderPath: '/notes', createdAt: Date.now(), createdWithAgent: 'claude' })
  await engine.tick()
  const cmd = tmux.commands.find((c) => c.includes('send-keys'))
  assert.match(cmd, /-l 'claude'/)
  assert.doesNotMatch(cmd, /rename-window/)
})

// The user presses "+" in the tab bar of window @2's card: Orca opens a tab there.
function plusTab(screen, handle = 'plus') {
  const fw = orca.workspaces.find((f) => f.name.includes('shell'))
  orca.terminals.push({ handle, worktreeId: `folder:${fw.id}`, title: 'Terminal 9', screen })
}

test('a plain "+" opens a new window with its own card and focused tab at once, then closes', async () => {
  const cards = orca.workspaces.length
  plusTab(undefined)
  await engine.tick()
  assert.ok(tmux.commands.some((c) => c.includes(`new-window -d -P -F '#{window_id} #{window_index} #{window_name}' -c '/tmp'`)), 'the window opens on first sight')
  assert.equal(orca.workspaces.length, cards + 1, 'a card of its own, in the same pass')
  const tab = orca.terminals.find((t) => t.worktreeId === `folder:${orca.workspaces.at(-1).id}`)
  assert.ok(tab, 'with its tab')
  assert.ok(orca.focused?.includes(tab.handle), 'which gets focus')
  assert.ok(!orca.sent.some((p) => p.terminal === 'plus'), 'nothing is typed into the "+" tab')
  // When the window shows up in tmux, nothing more is created for it.
  tmux.windows.push({ id: '@99', index: 3, name: 'zsh', path: '/tmp', panes: [{ id: '%99', index: 1, agent: null, state: null, title: 'zsh' }] })
  const created = orca.calls.filter((m) => m === 'terminal.create').length
  await engine.tick()
  assert.equal(orca.workspaces.length, cards + 1)
  assert.equal(orca.calls.filter((m) => m === 'terminal.create').length, created)
  assert.ok(orca.terminals.some((t) => t.handle === 'plus'), 'the "+" tab is not closed yet')
  mock.timers.tick(1_600)
  await engine.tick()
  assert.ok(!orca.terminals.some((t) => t.handle === 'plus'), 'then it closes')
  assert.equal(tmux.commands.filter((c) => c.includes('new-window')).length, 1)
})


test('the default shell Orca opens in the card a "+" made is closed, not taken for another "+"', async () => {
  plusTab(undefined)
  await engine.tick()
  const card = orca.workspaces.at(-1)
  tmux.windows.push({ id: '@99', index: 3, name: 'zsh', path: '/tmp', panes: [{ id: '%99', index: 1, agent: null, state: null, title: 'zsh' }] })
  orca.terminals.push({ handle: 'default-shell', worktreeId: `folder:${card.id}`, title: '~/tmp' })
  for (let i = 0; i < 3; i++) {
    mock.timers.tick(1_600)
    await engine.tick()
  }
  assert.equal(tmux.commands.filter((c) => c.includes('new-window')).length, 1, 'one window for one "+"')
  assert.ok(!orca.terminals.some((t) => t.handle === 'default-shell'), 'the default shell is closed')
})

test('Claude or Codex picked in the "+" menu runs in the new tmux window, not in the Orca tab', async () => {
  plusTab(['  Update available · 0.163.0 → 0.164.0', '  Release notes: https://github.com/openai/codex/releases/latest'])
  await settle()
  assert.match(tmux.commands.find((c) => c.includes('send-keys')), /send-keys -t '@99' -l 'codex'/)
  assert.ok(!orca.terminals.some((t) => t.handle === 'plus'), 'the agent runs once, inside tmux')
  tmux.commands = []
  plusTab([' ▐▛███▛█   Claude Code v2.1.310'], 'plus2')
  await settle()
  assert.match(tmux.commands.find((c) => c.includes('send-keys')), /-l 'claude'/)
})

test('renaming a workspace in Orca renames its tmux window', async () => {
  const fw = orca.workspaces.find((f) => f.name === '2 shell')
  fw.name = 'notes'
  await engine.tick()
  assert.ok(tmux.commands.some((c) => c === `tmux rename-window -t '@2' 'notes'`))
  assert.equal(fw.name, '2 notes', 'the workspace keeps the index prefix')
  tmux.commands = []
  await engine.tick()
  assert.ok(!tmux.commands.some((c) => c.includes('rename-window')), 'renamed once')
  assert.equal(fw.name, '2 notes')
})

test('a rename in tmux updates the workspace without renaming back', async () => {
  tmux.windows[1].name = 'logs'
  await engine.tick()
  assert.ok(!tmux.commands.some((c) => c.includes('rename-window')))
  assert.equal(orca.workspaces.find((f) => f.folderPath === '/tmp').name, '2 logs')
})

test('each agent tab gets Orca\'s in-band status, resent only on change', async () => {
  const sends = () => tmux.commands.filter((c) => c.includes(']9999;'))
  await engine.tick()
  const first = sends().join('\n')
  assert.match(first, /"state":"done","agentType":"claude".*> \/dev\/ttys01/)
  assert.match(first, /"agentType":"codex".*> \/dev\/ttys02/)
  assert.ok(!first.includes('\\007'), 'ST-terminated: no BEL that could ring as a terminal bell')
  tmux.commands = []
  await engine.tick()
  assert.equal(sends().length, 0, 'unchanged: nothing resent')
  tmux.windows[0].panes[0].state = 'waiting'
  tmux.windows[0].panes[0].ask = 'npm publish'
  await engine.tick()
  assert.equal(sends().length, 1)
  assert.match(sends()[0], /"state":"waiting".*"toolName":"Bash","toolInput":"npm publish"/)
})

test('a turn that finishes between two scans still counts as a new completion', async () => {
  const sends = () => tmux.commands.filter((c) => c.includes(']9999;'))
  const pane = tmux.windows[0].panes[0]
  pane.message = 'first answer'
  await engine.tick()
  mock.timers.tick(2 * 3600_000)
  tmux.commands = []
  pane.message = 'quick answer' // never seen "working"
  await engine.tick()
  assert.equal(sends().length, 1)
  assert.match(sends()[0], new RegExp(`"state":"done".*"turnCompletedAt":${Date.now()}.*"lastAssistantMessage":"quick answer"`))
})

test('a conversation Orca resumed in a new tab continues in the tmux window', async () => {
  tmux.ps = [
    '10 1 3-00:00:00 /x/Orca Terminal Host.app/Contents/MacOS/Orca Terminal Host',
    '11 10 00:09 -zsh',
    '12 11 00:08 claude --resume 0b5d7a2e-1111-4222-8333-944455556666'
  ].join('\n')
  plusTab([' ▐▛███▛█   Claude Code v2.1.310'], 'resumed')
  await settle()
  assert.match(tmux.commands.find((c) => c.includes('send-keys')), /-l 'claude --resume 0b5d7a2e-1111-4222-8333-944455556666'/)
})

// --- light checks between full passes ------------------------------------------------------

const fullPasses = () => orca.calls.filter((m) => m === 'worktree.list').length

test('an unchanged host is not fully synced again until 30s have passed', async () => {
  await engine.tick()
  const before = fullPasses()
  await engine.tick()
  await engine.tick()
  assert.equal(fullPasses(), before, 'nothing changed: only the light check ran')
  mock.timers.tick(31_000)
  await engine.tick()
  assert.equal(fullPasses(), before + 1, 'one full pass every 30s regardless')
})

test('a change in tmux or Orca gets a full pass at once', async () => {
  await engine.tick()
  const before = fullPasses()
  tmux.windows[0].panes[0].state = 'working'
  await engine.tick()
  assert.equal(fullPasses(), before + 1)
  orca.workspaces.find((f) => f.name === '2 shell').name = 'renamed'
  await engine.tick()
  assert.equal(fullPasses(), before + 2)
})

test('a new "+" tab asks for a quick follow-up and becomes a window within 1.5s', async () => {
  await engine.tick()
  plusTab(undefined, 'quick')
  const first = await engine.tick()
  assert.equal(first.soon, true, 'the tab is settling: look again in a second')
  mock.timers.tick(1_600)
  await engine.tick()
  assert.ok(tmux.commands.some((c) => c.includes(`new-window -d -P -F '#{window_id} #{window_index} #{window_name}' -c '/tmp'`)))
})

test('hookScript installs idempotent hooks that touch the trigger file', () => {
  const script = hookScript('/home/me/.orca-tmux/trigger')
  assert.match(script, /set-hook -g 'after-new-window\[77\]' "run-shell -b 'touch \/home\/me\/\.orca-tmux\/trigger'"/)
  assert.match(script, /'window-unlinked\[77\]'/)
  assert.match(script, /'session-created\[77\]'/)
})

test('probe notices a tab opened in Orca between passes', async () => {
  await engine.tick()
  assert.equal(await engine.probe(), false)
  assert.equal(await engine.probe(), false, 'nothing new')
  plusTab(undefined, 'probe-me')
  assert.equal(await engine.probe(), true)
})

test('a slow probe (nobody at the keyboard) still notices a new tab', async () => {
  await engine.tick()
  assert.equal(await engine.probe({ slow: true }), false)
  plusTab(undefined, 'probe-me')
  assert.equal(await engine.probe({ slow: true }), true)
})

// --- session names ---------------------------------------------------------------------------

test('renaming a tmux session renames its group (same group, same cards)', async () => {
  const group = orca.groups[0].id
  const cards = orca.workspaces.map((w) => w.id)
  tmux.sessionName = 'work'
  await engine.tick()
  assert.deepEqual(orca.groups.map((g) => [g.id, g.name]), [[group, 'local · work']])
  assert.deepEqual(orca.workspaces.map((w) => w.id), cards, 'no card was recreated')
})

test('renaming a group in Orca renames its tmux session', async () => {
  orca.groups[0].name = 'api' // the "<host> · " prefix may be left out
  await engine.tick()
  assert.ok(tmux.commands.some((c) => c.endsWith(`rename-session -t '=0' 'api'`)))
  assert.equal(tmux.sessionName, 'api')
  assert.equal(orca.groups[0].name, 'local · api')
  tmux.commands = []
  await engine.tick()
  assert.ok(!tmux.commands.some((c) => c.includes('rename-session')), 'renamed once')
  assert.equal(orca.groups.length, 1)
})


test('agent tabs read their task, without time, agent name or state glyph', async () => {
  assert.deepEqual(orca.terminals.map((t) => t.title).filter((t) => !/^\d /.test(t)).sort(), ['a', 'b'])
  const before = orca.calls.filter((m) => m === 'terminal.rename').length
  mock.timers.tick(3 * 60_000)
  await engine.tick()
  assert.equal(orca.calls.filter((m) => m === 'terminal.rename').length, before, 'time passing renames nothing')
})

// --- card metadata from Orca integrations ---------------------------------------------------

test('a git card shared by windows lists them in its note; a note someone wrote stays', async () => {
  gitWindows()
  await settleMove()
  const card = [...orca.meta.entries()].find(([, m]) => m.comment)
  assert.equal(card?.[1].comment, '1 api · 2 web')
  card[1].comment = 'my own note'
  tmux.windows[1].name = 'frontend'
  await settle()
  assert.equal(card[1].comment, 'my own note')
})

test('a Linear key in the branch name links the issue once, if Orca is connected to Linear', async () => {
  gitWindows()
  await settleMove()
  const [key, meta] = [...orca.meta.entries()].find(([k]) => k.endsWith('::/src/app'))
  meta.branch = 'refs/heads/me/sva-1593-fix'
  orca.linear = ['SVA-1593']
  mock.timers.tick(31_000)
  await settle()
  assert.equal(orca.meta.get(key).linkedLinearIssue, 'SVA-1593')
  orca.meta.get(key).linkedLinearIssue = null // the user unlinks it
  mock.timers.tick(31_000)
  await settle()
  assert.equal(orca.meta.get(key).linkedLinearIssue, null, 'not linked again')
})

test('a failed local scan is retried on the next pass, not minutes later', async () => {
  const scan = tmux.scan
  tmux.scan = async () => {
    throw new Error('timed out')
  }
  await engine.tick()
  tmux.scan = scan
  tmux.windows[0].panes[0].state = 'working'
  await engine.tick()
  assert.ok(tmux.commands.some((c) => c.includes('@orca_title') && c.includes('⠋')), 'scanned and synced again at once')
})

// --- removing the card of a session's only window ---------------------------------------------

function soloSession(state) {
  tmux.windows = [{ id: '@5', index: 1, name: 'solo', path: '/solo', panes: [{ id: '%5', index: 1, agent: 'claude', state, title: '✳ solo task' }] }]
}

test('removing the card of a session\'s only window closes the window (and with it the session)', async () => {
  soloSession('idle')
  await settle()
  await settle()
  userRemovesWorkspace(orca.workspaces.find((w) => w.folderPath === '/solo').name)
  await settle()
  assert.deepEqual(tmux.kills(), [`tmux kill-window -t '@5'`])
})

test('a removed card over a working agent only hides it, and stays hidden after a restart', async () => {
  soloSession('working')
  await settle()
  await settle()
  userRemovesWorkspace(orca.workspaces.find((w) => w.folderPath === '/solo').name)
  await settle()
  assert.deepEqual(tmux.kills(), [], 'never under a working agent')
  assert.ok(!orca.workspaces.some((w) => w.folderPath === '/solo'))
  // The runner restarts: a new engine on the saved state.
  engine = createSyncEngine({ cli: orca.cli, bridge: orca.bridge, env: {}, scan: (...args) => tmux.scan(...args), runTmux: tmux.run, log: process.env.OMUX_TEST_LOG ? console.log : undefined })
  await settle()
  assert.ok(!orca.workspaces.some((w) => w.folderPath === '/solo'), 'the card does not come back')
})

test('a "+" tab closed before it settled does not keep asking for passes every second', async () => {
  plusTab(undefined)
  assert.equal((await engine.tick()).soon, true)
  orca.terminals = orca.terminals.filter((t) => t.handle !== 'plus')
  await engine.tick()
  mock.timers.tick(5_000)
  assert.equal((await engine.tick()).soon, false)
})

test('bookkeeping of gone panes and cards is dropped from the state file', async () => {
  await settle()
  const saved = () => JSON.parse(readFileSync(join(process.env.ORCA_TMUX_HOME, 'state.json'), 'utf8'))
  assert.ok(Object.keys(saved().panes).some((k) => k.endsWith('/%2')))
  const cards = Object.keys(saved().cards).length
  tmux.windows[0].panes.pop() // codex %2 exits
  tmux.windows = tmux.windows.slice(0, 1) // window @2 closed
  await settle()
  assert.ok(!Object.keys(saved().panes).some((k) => k.endsWith('/%2')), 'pane gone')
  assert.equal(Object.keys(saved().cards).length, cards - 1, 'the card of the closed window is gone')
})

test('one empty scan (a tmux hiccup) removes nothing; a second one in a row does', async () => {
  await settle()
  const cards = orca.workspaces.length
  const windows = tmux.windows
  tmux.windows = []
  await engine.tick()
  assert.equal(orca.workspaces.length, cards, 'kept after one empty scan')
  tmux.windows = windows
  await engine.tick()
  tmux.windows = []
  await engine.tick()
  assert.equal(orca.workspaces.length, cards, 'a hiccup between good scans is still ignored')
  await engine.tick()
  assert.ok(orca.workspaces.length < cards, 'removed once two scans in a row agree')
})

test('a "+" card is created under its window\'s name (next number, the shell), not renamed after', async () => {
  const shell = process.env.SHELL
  process.env.SHELL = '/bin/zsh'
  const calls = []
  const call = orca.bridge.call
  orca.bridge.call = (env, method, params) => (calls.push([method, params]), call(env, method, params))
  plusTab(undefined)
  await engine.tick()
  process.env.SHELL = shell
  assert.ok(tmux.commands.some((c) => c.includes("-t '=0:3'")), 'opened at the number the card was named for')
  assert.equal(calls.find(([m]) => m === 'folderWorkspace.create')[1].name, '3 zsh')
  assert.ok(!calls.some(([m, p]) => m === 'folderWorkspace.update' && p.updates.name), 'no rename')
})

test('after an Orca restart the tabs are recreated all at once, not one after another', async () => {
  await settle()
  orca.terminals = []
  for (const v of orca.views.keys()) {
    orca.views.set(v, { attached: false })
  }
  orca.runtimeId = 'run-2'
  mock.timers.tick(31_000)
  let inFlight = 0
  let most = 0
  const call = orca.bridge.call
  orca.bridge.call = async (env, method, params) => {
    if (method !== 'terminal.create') {
      return call(env, method, params)
    }
    most = Math.max(most, ++inFlight)
    await new Promise((r) => setImmediate(r))
    inFlight--
    return call(env, method, params)
  }
  await settle()
  await settle()
  assert.equal(orca.terminals.length, 3)
  assert.ok(most > 1, `created concurrently (at most ${most} at once)`)
})

test('a finished turn reaches Orca before the pass\'s slower card work is done', async () => {
  await settle()
  let release
  const gate = new Promise((r) => (release = r))
  const call = orca.bridge.call
  orca.bridge.call = async (env, method, params) => {
    if (method === 'folderWorkspace.update' || method === 'worktree.set') {
      await gate // card work stuck behind a slow Orca
    }
    return call(env, method, params)
  }
  tmux.commands = []
  tmux.windows[0].panes[0].message = 'all done'
  mock.timers.tick(2 * 3600_000) // idle ages and lanes change: card updates are due
  const pass = engine.tick()
  for (let i = 0; i < 20; i++) await new Promise((r) => setImmediate(r))
  assert.ok(tmux.commands.some((c) => c.includes('"lastAssistantMessage":"all done"')), 'status already written')
  release()
  await pass
})

test('folder cards get lastActivityAt too, so Orca\'s Recent sort follows agent activity', async () => {
  await settle()
  const fw = orca.workspaces.find((f) => f.folderPath === '/repo')
  assert.ok(fw?.lastActivityAt > 0)
})

test('a host that stops syncing is reported once after 3 minutes, again only after recovering', async () => {
  const notes = []
  engine = createSyncEngine({ cli: orca.cli, bridge: orca.bridge, env: {}, scan: (...args) => tmux.scan(...args), runTmux: tmux.run, notify: async (title, body) => notes.push(body) })
  await engine.tick()
  const scan = tmux.scan
  tmux.scan = async () => {
    throw new Error('no server running')
  }
  for (let i = 0; i < 5; i++) {
    mock.timers.tick(60_000)
    await engine.tick()
  }
  assert.equal(notes.length, 1)
  assert.match(notes[0], /로컬 tmux 동기화가 멈췄어요: no server running/)
  assert.equal(engine.health().local.error, 'no server running')
  tmux.scan = scan
  await engine.tick()
  assert.equal(engine.health().local.error, null)
})

test('minutes the Mac slept do not count as a host being stuck', async () => {
  const notes = []
  engine = createSyncEngine({ cli: orca.cli, bridge: orca.bridge, env: {}, scan: (...args) => tmux.scan(...args), runTmux: tmux.run, notify: async (title, body) => notes.push(body) })
  await engine.tick()
  const scan = tmux.scan
  tmux.scan = async () => {
    throw new Error('not yet')
  }
  mock.timers.tick(20 * 60_000) // lid closed: no pass for 20 minutes
  await engine.tick()
  assert.equal(notes.length, 0, 'no alert right after waking')
  for (let i = 0; i < 4; i++) {
    mock.timers.tick(60_000)
    await engine.tick()
  }
  assert.equal(notes.length, 1, 'still stuck 3 minutes after waking: reported')
  tmux.scan = scan
})

test('focus hooks are off unless focusSync is set; then each view gets one once', async () => {
  const { writeFileSync, rmSync: rm } = await import('node:fs')
  await settle()
  assert.equal(tmux.commands.filter((c) => c.includes('client-focus-in')).length, 0, 'off by default')
  const config = join(process.env.ORCA_TMUX_HOME, 'config.json')
  writeFileSync(config, JSON.stringify({ focusSync: true }))
  try {
  engine.reopenDismissed() // a full pass (nothing else changed)
  await engine.tick()
  const hooks = () => tmux.commands.filter((c) => c.includes('client-focus-in'))
  const all = hooks().join('\n')
  assert.match(all, /set-hook -t 'orca-p1' client-focus-in 'select-pane -t %1 ; run-shell -b '\\''tmux select-window -t =0:@1'\\'' ; run-shell -b '\\''tmux select-pane -t %1'\\'''/)
  assert.match(all, /set-hook -t 'orca-w2' client-focus-in/)
  tmux.commands = []
  await engine.tick()
  assert.equal(hooks().length, 0, 'not again for the same view')
  } finally {
    rm(config, { force: true })
  }
})

test('starting an agent in a one-pane window keeps the tab being typed in; its status goes there', async () => {
  await settle()
  const tabs = () => orca.terminals.filter((t) => t.worktreeId === `folder:${orca.workspaces.find((w) => w.folderPath === '/tmp').id}`)
  assert.equal(tabs().length, 1, 'the shell window has its window tab')
  const shellTab = tabs()[0].handle
  const pane = tmux.windows[1].panes[0]
  Object.assign(pane, { agent: 'claude', state: 'idle', title: '✳ hi' })
  tmux.commands = []
  await settle()
  assert.deepEqual(tabs().map((t) => t.handle), [shellTab], 'the same tab, and no pane tab beside it')
  assert.ok(tmux.commands.some((c) => c.includes(']9999;') && c.includes('"agentType":"claude"') && /> \/dev\/ttys0(\D|$)/.test(c)), 'status written to the window tab')
  Object.assign(pane, { agent: null, state: null, title: 'zsh' })
  await settle()
  assert.deepEqual(tabs().map((t) => t.handle), [shellTab], 'the agent exiting keeps it too')
})

test('an agent exiting in a one-pane window that has its pane tab keeps that tab', async () => {
  await settle()
  const win = tmux.windows[0] // claude and codex, each with its pane tab
  const claudeTab = handleOf('claude')
  const codexPane = win.panes.pop() // codex's pane closed: one pane, with its pane tab
  await settle()
  assert.ok(orca.terminals.some((t) => t.handle === claudeTab), 'kept')
  Object.assign(win.panes[0], { agent: null, state: null, title: 'zsh' })
  await settle()
  assert.ok(orca.terminals.some((t) => t.handle === claudeTab), 'the agent exiting keeps the tab')
  win.panes.push(codexPane)
})

test('splitting a window while its window tab is open keeps that tab; only the new pane gets a tab', async () => {
  await settle()
  const tabs = () => orca.terminals.filter((t) => t.worktreeId === `folder:${orca.workspaces.find((w) => w.folderPath === '/tmp').id}`)
  const win = tmux.windows[1]
  const pane = win.panes[0]
  Object.assign(pane, { agent: 'claude', state: 'idle', title: '✳ hi' })
  await settle()
  const [windowTab] = tabs().map((t) => t.handle)
  tmux.commands = []
  win.panes.push({ ...pane, id: '%97', index: 1, agent: null, state: null, path: '/tmp/web', title: 'zsh' }) // prefix + "
  await settle()
  assert.equal(tabs().length, 2)
  assert.ok(tabs().some((t) => t.handle === windowTab), 'the tab being typed in stays')
  assert.ok(tabs().some((t) => t.title === 'web'), 'the new pane has its own tab')
  assert.ok(!tmux.commands.some((c) => c.includes(']9999;') && !/> \/dev\/ttys0(\D|$)/.test(c) && c.includes('"agentType":"claude"')), "claude's status stays on the window tab")
})

test('a split window with an agent gives its shell pane a tab too, and keeps both when the agent exits', async () => {
  await settle()
  const tabs = () => orca.terminals.filter((t) => t.worktreeId === `folder:${orca.workspaces.find((w) => w.folderPath === '/tmp').id}`)
  const win = tmux.windows[1]
  const pane = win.panes[0]
  win.panes.push({ ...pane, id: '%98', index: 1, agent: null, state: null, path: '/tmp/web', title: 'zsh' })
  Object.assign(pane, { agent: 'claude', state: 'idle', title: '✳ hi' })
  await settle()
  const before = tabs().map((t) => [t.handle, t.title]).sort()
  assert.equal(before.length, 2, 'one tab per pane')
  assert.ok(before.some(([, title]) => title === 'web'), 'the shell tab is named after its folder')
  Object.assign(pane, { agent: null, state: null, title: 'zsh' })
  await settle()
  assert.deepEqual(tabs().map((t) => t.handle).sort(), before.map(([h]) => h), 'the agent exiting swaps nothing')
})

test('an agent that did work and exited leaves its card in done, then later like an idle agent', async () => {
  await settle()
  const pane = tmux.windows[1].panes[0]
  const card = () => orca.workspaces.find((w) => w.folderPath === '/tmp')
  Object.assign(pane, { agent: 'claude', state: 'working', title: '⠋ fix it' })
  await settle()
  Object.assign(pane, { state: 'idle', title: '✳ fix it', message: 'Fixed.' })
  await settle()
  assert.equal(card().workspaceStatus, 'completed')
  Object.assign(pane, { agent: null, state: null, title: 'zsh', message: null })
  await settle()
  assert.equal(card().workspaceStatus, 'completed', 'exiting does not send it back to todo')
  Object.assign(pane, { agent: 'claude', state: 'idle', title: '✳ Claude Code' })
  await settle()
  assert.equal(card().workspaceStatus, 'completed', 'nor does starting a fresh agent there')
  mock.timers.tick(2 * 3600_000)
  await settle()
  assert.equal(card().workspaceStatus, 'todo', 'an hour on: later')
})

test('an agent just started (nothing done yet) leaves its card in todo; a finished turn moves it to done', async () => {
  await settle()
  const pane = tmux.windows[1].panes[0]
  const card = () => orca.workspaces.find((w) => w.folderPath === '/tmp')
  Object.assign(pane, { agent: 'claude', state: 'idle', title: '✳ Claude Code' })
  await settle()
  assert.equal(card().workspaceStatus, 'todo')
  Object.assign(pane, { state: 'working', title: '⠋ fix it' })
  await settle()
  assert.equal(card().workspaceStatus, 'in-progress')
  Object.assign(pane, { state: 'idle', title: '✳ fix it', message: 'Fixed.' })
  await settle()
  assert.equal(card().workspaceStatus, 'completed')
})

test('an agent turning to wait for approval is notified once, with what it asks; finishing says done', async () => {
  const notes = []
  engine = createSyncEngine({ cli: orca.cli, bridge: orca.bridge, env: {}, scan: (...args) => tmux.scan(...args), runTmux: tmux.run, notify: async (title, body) => notes.push(`${title}: ${body}`) })
  const pane = tmux.windows[0].panes[0]
  pane.state = 'waiting'
  pane.ask = 'rm -rf build'
  await engine.tick()
  assert.deepEqual(notes, [], 'already waiting when the runner started: not news')
  pane.state = 'working'
  pane.ask = null
  await engine.tick()
  pane.state = 'waiting'
  pane.ask = 'git push'
  await engine.tick()
  await engine.tick()
  assert.equal(notes.length, 1, 'once per wait')
  assert.match(notes[0], /^claude 승인 필요: .*git push$/)
  pane.state = 'working' // the same prompt read as working for a moment
  await engine.tick()
  pane.state = 'waiting'
  await engine.tick()
  assert.equal(notes.length, 1, 'the same wait flickering is not news')
  pane.state = 'working'
  await engine.tick()
  pane.state = 'idle'
  await engine.tick()
  assert.match(notes[1], /^claude 완료: /)
})

test('an agent whose last answer was unknown (empty) is not taken as having finished a turn', async () => {
  const pane = tmux.windows[0].panes[0]
  pane.message = ''
  await engine.tick()
  mock.timers.tick(2 * 3600_000)
  tmux.commands = []
  pane.message = 'an old answer, now readable'
  await engine.tick()
  assert.ok(!tmux.commands.some((c) => c.includes(`"turnCompletedAt":${Date.now()}`)), 'not a turn finished now')
})

test('a pane picked inside an Orca pane tab brings that pane\'s tab forward', async () => {
  await settle()
  const { writeFileSync } = await import('node:fs')
  writeFileSync(join(process.env.ORCA_TMUX_HOME, 'focus'), 'orca-p1 %2\n')
  await engine.focusFromTmux()
  assert.deepEqual(orca.focused, [handleOf('codex')])
  writeFileSync(join(process.env.ORCA_TMUX_HOME, 'focus'), 'orca-p1 %1\n')
  await engine.focusFromTmux()
  assert.equal(orca.focused.length, 1, 'its own pane: nothing to switch')
})

test('terminal listings leave out the visual layouts (a third of the payload, unused here)', async () => {
  const params = []
  const call = orca.bridge.call
  orca.bridge.call = (env, method, p) => (method === 'terminal.list' && params.push(p), call(env, method, p))
  await settle()
  await engine.probe()
  assert.ok(params.length > 1)
  assert.ok(params.every((p) => p.includeVisualLayouts === false))
})

test('a card moved by hand gets its lane back when its window returns after tmux restarts', async () => {
  await settle()
  const card = () => orca.workspaces.find((w) => w.folderPath === '/tmp')
  card().workspaceStatus = 'in-review' // moved by hand
  mock.timers.tick(31_000) // seen by the next full pass
  await settle()
  assert.equal(card().workspaceStatus, 'in-review')
  const before = structuredClone(tmux.windows)
  tmux.windows = [] // tmux server gone (reboot)
  await settle()
  await settle()
  assert.equal(card(), undefined, 'its card went with the window')
  tmux.windows = before.map((w, i) => ({ ...w, id: `@${11 + i}`, panes: w.panes.map((p, j) => ({ ...p, id: `%${11 + i * 2 + j}` })) }))
  await settle()
  await settle()
  assert.equal(card().workspaceStatus, 'in-review', 'not back in todo')
})

test('windows rebuilt after a reboot keep their cards, lanes and tabs when their new ids are given', async () => {
  await settle()
  const card = () => orca.workspaces.find((w) => w.folderPath === '/tmp')
  card().workspaceStatus = 'in-review'
  mock.timers.tick(31_000)
  await settle()
  const cardsBefore = orca.workspaces.map((w) => w.id).sort()
  const tabsBefore = orca.terminals.map((t) => t.handle).sort()
  const ids = { '@1': '@11', '%1': '%11', '%2': '%12', '@2': '@12', '%3': '%13' }
  tmux.windows = tmux.windows.map((w) => ({ ...w, id: ids[w.id], panes: w.panes.map((p) => ({ ...p, id: ids[p.id] })) }))
  orca.views = new Map([...orca.views].map(([v, x]) => [v.replace(/\d+$/, (n) => String(Number(n) + 10)), x]))
  engine = createSyncEngine({ cli: orca.cli, bridge: orca.bridge, env: {}, scan: (...args) => tmux.scan(...args), runTmux: tmux.run })
  engine.remapLocal(ids)
  await settle()
  await settle()
  assert.deepEqual(orca.workspaces.map((w) => w.id).sort(), cardsBefore, 'same cards')
  assert.equal(card().workspaceStatus, 'in-review')
  assert.deepEqual(orca.terminals.map((t) => t.handle).sort(), tabsBefore, 'same tabs')
  assert.deepEqual(tmux.kills(), [])
})
