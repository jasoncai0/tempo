import test from 'node:test'
import assert from 'node:assert/strict'
import {createServer} from 'node:http'
import {mkdir, mkdtemp, readFile, rm, writeFile} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {createProjectFiles} from '../server/project-files.ts'
import {createTempoHttp} from '../server/tempo-api.ts'

async function fixture(t: any) {
  const root = await mkdtemp(join(tmpdir(), 'tempo-project-'))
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
  await writeFile(join(root, 'node_modules', 'ignored.js'), 'ignored')
  await writeFile(join(root, 'data', 'ignored.md'), 'ignored')
  await writeFile(join(outside, 'outside.md'), 'outside')
  return {root, outside, files: createProjectFiles(root)}
}

test('project files list real documents and exclude ignored paths', async t => {
  const {root, outside, files} = await fixture(t)
  const list = await files.list()
  assert.equal(list.root, root)
  assert.equal(list.truncated, false)
  const paths = list.items.map(item => item.path)
  assert.ok(paths.includes('notes/plan.md'))
  assert.ok(paths.includes('notes/todo.txt'))
  assert.ok(paths.includes('server-code.js'))
  assert.ok(paths.includes('.env.example'))
  assert.ok(paths.includes('image.bin'))
  assert.ok(!paths.includes('.env'))
  assert.ok(!paths.some(path => path.startsWith('node_modules/')))
  assert.ok(!paths.some(path => path.startsWith('data/')))
  assert.ok(!paths.some(path => path.includes('outside')))

  const plan = await files.read('notes/plan.md')
  assert.equal(plan.file.kind, 'document')
  assert.match(plan.text || '', /护照/)
  assert.equal(plan.truncated, false)
  const code = await files.read('server-code.js')
  assert.equal(code.file.kind, 'text')
  assert.match(code.text || '', /answer = 42/)
  const binary = await files.read('image.bin')
  assert.equal(binary.file.kind, 'binary')
  assert.equal(binary.text, null)
  assert.equal(binary.binary, true)

  await assert.rejects(files.read('.env'), (error: any) => error.status === 400)
  await assert.rejects(files.read('../outside.md'), (error: any) => error.status === 400)
  await assert.rejects(files.read(join('..', 'outside.md')), (error: any) => error.status === 400)
  await assert.rejects(createProjectFiles(join(root, 'missing')).list(), (error: any) => error.status === 404)
})

test('project files HTTP API returns previews and rejects hidden paths', async t => {
  const {root, files} = await fixture(t)
  const tempo = createTempoHttp({store: {}} as any, {describe: () => []} as any, {projectFiles: files})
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

  const list = await fetch(base + '/api/tempo/project-files')
  assert.equal(list.status, 200)
  const listing = await list.json()
  assert.equal(listing.root, root)
  assert.ok(listing.items.some((item: any) => item.path === 'notes/plan.md'))
  const content = await fetch(base + '/api/tempo/project-files/content?path=' + encodeURIComponent('notes/plan.md'))
  assert.equal(content.status, 200)
  assert.match((await content.json()).text, /护照/)
  const hidden = await fetch(base + '/api/tempo/project-files/content?path=' + encodeURIComponent('.env'))
  assert.equal(hidden.status, 400)
  const missing = await fetch(base + '/api/tempo/project-files/content')
  assert.equal(missing.status, 400)
})
