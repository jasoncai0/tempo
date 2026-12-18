import test from 'node:test'
import assert from 'node:assert/strict'
import {createServer} from 'node:http'
import {DatabaseSync} from 'node:sqlite'
import {access, mkdir, mkdtemp, readFile, rm, symlink, writeFile} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {createWorkspaceFiles, WORKSPACE_DRAFT_DIR} from '../server/workspace-files.ts'
import {createWorkspaceDrafts} from '../server/workspace-drafts.ts'
import {createTempoHttp} from '../server/tempo-api.ts'

async function fixture(t: any) {
  const root = await mkdtemp(join(tmpdir(), 'tempo-workspace-'))
  const outside = await mkdtemp(join(tmpdir(), 'tempo-outside-'))
  t.after(async () => {
    await rm(root, {recursive: true, force: true})
    await rm(outside, {recursive: true, force: true})
  })
  await mkdir(join(root, 'notes'))
  await mkdir(join(root, 'node_modules'))
  await mkdir(join(root, 'data'))
  await writeFile(join(root, 'notes', 'plan.md'), '# 出行计划\n带上护照和转换插头。')
  await writeFile(join(root, 'notes', 'todo.txt'), '整理会议纪要')
  await writeFile(join(root, 'server-code.js'), 'export const answer = 42')
  await writeFile(join(root, '.env.example'), 'OPENAI_API_KEY=')
  await writeFile(join(root, '.env'), 'OPENAI_API_KEY=should-not-leak')
  await writeFile(join(root, 'image.bin'), Buffer.from([0, 1, 2, 3, 0]))
  await writeFile(join(root, 'node_modules', 'ignored.md'), 'ignored')
  await writeFile(join(root, 'data', 'ignored.md'), 'ignored')
  await writeFile(join(outside, 'outside.md'), 'outside')
  await symlink(join(outside, 'outside.md'), join(root, 'notes', 'outside.md'))
  return {root, outside, files: createWorkspaceFiles(root)}
}

test('workspace files list only user documents and reject hidden paths', async t => {
  const {root, outside, files} = await fixture(t)
  const list = await files.list()
  assert.equal(list.root, root)
  assert.equal(list.truncated, false)
  const paths = list.items.map(item => item.path)
  assert.ok(paths.includes('notes/plan.md'))
  assert.ok(paths.includes('notes/todo.txt'))
  assert.ok(!paths.includes('server-code.js'))
  assert.ok(!paths.includes('.env.example'))
  assert.ok(!paths.includes('.env'))
  assert.ok(!paths.includes('image.bin'))
  assert.ok(!paths.some(path => path.startsWith('node_modules/')))
  assert.ok(!paths.some(path => path.startsWith('data/')))
  assert.ok(!paths.some(path => path.includes('outside')))

  const plan = await files.read('notes/plan.md')
  assert.equal(plan.file.kind, 'document')
  assert.match(plan.text, /护照/)
  assert.equal(plan.truncated, false)

  await assert.rejects(files.read('.env'), (error: any) => error.status === 400)
  await assert.rejects(files.read('server-code.js'), (error: any) => error.status === 400)
  await assert.rejects(files.read('../outside.md'), (error: any) => error.status === 400)
  await assert.rejects(files.read(join('..', 'outside.md')), (error: any) => error.status === 400)
  await assert.rejects(files.read('notes/outside.md'), (error: any) => error.status === 400)
  await assert.rejects(files.read('notes/missing.md'), (error: any) => error.status === 404)
  assert.equal(await files.exists('notes/plan.md'), true)

  const missing = createWorkspaceFiles(join(root, 'new-workspace'))
  const created = await missing.list()
  assert.equal(created.root, join(root, 'new-workspace'))
  assert.deepEqual(created.items, [])
})

test('workspace drafts mirror engine and Tempo records into user markdown files', async t => {
  const root = await mkdtemp(join(tmpdir(), 'tempo-drafts-'))
  t.after(() => rm(root, {recursive: true, force: true}))
  const userDoc = join(root, 'notes', 'my-plan.md')
  await mkdir(join(root, 'notes'))
  await writeFile(userDoc, '# 用户文档')
  const db = new DatabaseSync(':memory:')
  db.exec('CREATE TABLE viki_records (kind TEXT NOT NULL, id TEXT NOT NULL, data TEXT NOT NULL, PRIMARY KEY(kind,id))')
  const put = db.prepare('INSERT OR REPLACE INTO viki_records (kind,id,data) VALUES (?,?,?)')
  const remove = db.prepare('DELETE FROM viki_records WHERE kind=? AND id=?')
  const now = '2026-12-18T02:00:00.000Z'
  put.run('task', 'task-1', JSON.stringify({id: 'task-1', subject: '周会邀请', recipient: 'Maya', recipientEmail: 'maya@example.test', status: 'draft', body: '请参加周会。', createdAt: now, updatedAt: now}))
  put.run('calendarEvent', 'calendar-1', JSON.stringify({id: 'calendar-1', title: '项目评审', startAt: '2026-12-19T02:00:00.000Z', endAt: '2026-12-19T03:00:00.000Z', timeZone: 'Asia/Shanghai', createdAt: now}))
  const tasks = [
    {id: 't1', kind: 'general', title: '整理文档', description: '完成发布说明', status: 'open', priority: 2, dueAt: '2026-12-20T09:00:00.000Z', createdAt: now, updatedAt: now,
      reminders: [{remindAt: '2026-12-20T08:00:00.000Z', status: 'pending', message: '记得整理文档'}]},
    {id: 't2', kind: 'calendar_event', title: '团队同步', description: '每周例会', status: 'open', priority: 3, createdAt: now, updatedAt: now,
      calendar: {startAt: '2026-12-21T06:00:00.000Z', endAt: '2026-12-21T06:30:00.000Z', timeZone: 'Asia/Shanghai', location: '线上', allDay: false}}
  ]
  const files = createWorkspaceFiles(root)
  const drafts = createWorkspaceDrafts({
    files, db,
    tempo: {tasks: {list: () => tasks}}
  })
  await drafts.sync()
  const first = await files.list()
  const paths = first.items.map(item => item.path)
  assert.ok(paths.includes('notes/my-plan.md'))
  assert.ok(paths.some(path => path.startsWith(`${WORKSPACE_DRAFT_DIR}/邮件-`)))
  assert.ok(paths.some(path => path.startsWith(`${WORKSPACE_DRAFT_DIR}/日程-项目评审-`)))
  assert.ok(paths.some(path => path.startsWith(`${WORKSPACE_DRAFT_DIR}/任务-整理文档-`)))
  assert.ok(paths.some(path => path.startsWith(`${WORKSPACE_DRAFT_DIR}/日程-团队同步-`)))
  assert.ok(!paths.some(path => path.includes('manifest')))

  const emailPath = paths.find(path => path.startsWith(`${WORKSPACE_DRAFT_DIR}/邮件-`))!
  assert.match((await files.read(emailPath)).text, /请参加周会/)
  const reminderPath = paths.find(path => path.startsWith(`${WORKSPACE_DRAFT_DIR}/任务-整理文档-`))!
  assert.match((await files.read(reminderPath)).text, /记得整理文档/)

  put.run('task', 'task-1', JSON.stringify({id: 'task-1', subject: '周会邀请（更新）', recipient: 'Maya', status: 'draft', body: '请参加周会。', createdAt: now, updatedAt: now}))
  tasks[0] = {...tasks[0], title: '整理文档（新版）'}
  remove.run('calendarEvent', 'calendar-1')
  await drafts.sync()
  const second = (await files.list()).items.map(item => item.path)
  assert.ok(!second.includes(emailPath))
  assert.ok(second.some(path => path.includes('邮件-周会邀请（更新）-')))
  assert.ok(!second.includes(reminderPath))
  assert.ok(second.some(path => path.includes('任务-整理文档（新版）-')))
  assert.ok(!second.some(path => path.includes('日程-项目评审-')))
  assert.ok(await files.exists('notes/my-plan.md'))
  assert.equal(await readFile(userDoc, 'utf8'), '# 用户文档')
  await access(join(root, WORKSPACE_DRAFT_DIR, '.tempo-workspace-manifest.json'))
  await drafts.stop()
  db.close()
})

test('workspace HTTP API lists synced documents and rejects hidden paths', async t => {
  const {root, files} = await fixture(t)
  let syncCount = 0
  const tempo = createTempoHttp({store: {}} as any, {describe: () => []} as any, {
    workspace: {...files, sync: async () => { await files.ensure(); syncCount += 1 } }
  })
  const server = createServer(async (req, res) => {
    const url = new URL(req.url || '/', 'http://127.0.0.1')
    try {
      if (await tempo.handle(req, res, url.pathname, url)) return
      res.statusCode = 404
      res.end()
    } catch (error: any) {
      res.statusCode = 500
      res.end(String(error?.message || error))
    }
  })
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  t.after(() => { server.closeAllConnections(); server.close() })
  const base = `http://127.0.0.1:${(server.address() as any).port}`

  const list = await fetch(base + '/api/tempo/workspace-files')
  assert.equal(list.status, 200)
  assert.equal(syncCount, 1)
  const listing = await list.json()
  assert.equal(listing.root, root)
  assert.ok(listing.items.some((item: any) => item.path === 'notes/plan.md'))
  const content = await fetch(base + '/api/tempo/workspace-files/content?path=' + encodeURIComponent('notes/plan.md'))
  assert.equal(content.status, 200)
  assert.match((await content.json()).text, /护照/)
  const hidden = await fetch(base + '/api/tempo/workspace-files/content?path=' + encodeURIComponent('.env'))
  assert.equal(hidden.status, 400)
  const missing = await fetch(base + '/api/tempo/workspace-files/content')
  assert.equal(missing.status, 400)
  const old = await fetch(base + '/api/tempo/project-files')
  assert.equal(old.status, 404)
})
