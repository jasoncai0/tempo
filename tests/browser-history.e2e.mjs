// Opt-in Chrome acceptance run for the shared conversation, drafts and simulated mailbox.
import assert from 'node:assert/strict';
import {createRequire} from 'node:module';
import {mkdtemp, mkdir, writeFile, readdir, readFile, rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {startDemo} from '../server/main.ts';

const require = createRequire(import.meta.url);
const {chromium} = require(process.env.VIKI_PLAYWRIGHT || 'playwright');
const workspace = await mkdtemp(join(tmpdir(), 'tempo-history-workspace-'));
await mkdir(join(workspace, 'notes'), {recursive:true});
await writeFile(join(workspace, 'notes', '我的计划.md'), '# 我的计划\n周五前完成项目评审。');
Object.assign(process.env, {VIKI_DB:':memory:', PORT:'0', VIKI_STEP_MS:'30', OPENAI_API_KEY:'', TEMPO_WORKSPACE_DIR:workspace});

const app = await startDemo();
let browser;
try {
  browser = await chromium.launch({executablePath:process.env.CHROME_PATH || undefined, headless:true});
  const page = await browser.newPage({viewport:{width:1350, height:930}});
  page.setDefaultTimeout(10000);
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  const button = (name, root = page) => root.getByRole('button', {name, exact:true});
  const card = name => page.getByRole('dialog', {name, exact:true});
  const reply = page.locator('#chat-feed .message:not(.user) .message-text');
  const clickPanel = kind => page.locator('[data-panel="' + kind + '"]').click();
  const openHistory = () => page.locator('#history-list').getByRole('button', {name:/在窗口中查看|查看全部工作区文档/}).first().click();
  const closePanel = () => button('关闭窗口').click();
  const online = () => page.locator('#service-status').getByText('工作台在线').waitFor();
  const row = (name, subject) => page.locator('#task-list .task-item')
    .filter({has:button(subject)}).filter({hasText:name});
  async function say(text) {
    await page.getByRole('textbox', {name:'输入文字发言'}).fill(text);
    const response = page.waitForResponse(r => r.url().endsWith('/api/message') && r.request().method() === 'POST');
    await button('提交文字发言').click();
    assert.equal((await response).status(), 200);
    await page.waitForFunction(() => document.querySelector('#message-input').value === '');
  }
  async function bodyOf(task) {
    const summary = task.getByText('查看草稿正文', {exact:true});
    const body = task.locator('.mail-body');
    if (!await body.isVisible()) await summary.click();
    return body.innerText();
  }
  async function waitForDraftCount(count) {
    const dir = join(workspace, '时伴草稿');
    for (let tries = 0; tries < 100; tries += 1) {
      const names = await readdir(dir).catch(() => []);
      if (names.filter(name => name.startsWith('邮件-') && name.endsWith('.md')).length >= count) return names;
      await new Promise(resolve => setTimeout(resolve, 100));
    }
    throw new Error('时伴草稿未自动写入用户工作区');
  }
  function setTaskDate(taskId, iso) {
    const rows = app.db.prepare("SELECT id,data FROM viki_records WHERE kind='task'").all();
    for (const row of rows) {
      if (row.id !== taskId) continue;
      const data = JSON.parse(row.data);
      data.createdAt = iso;
      app.db.prepare("UPDATE viki_records SET data=? WHERE kind='task' AND id=?").run(JSON.stringify(data), taskId);
      return;
    }
    throw new Error('task not found: ' + taskId);
  }
  const progress = '项目进展邮件', invite = '项目邀请';
  const maya = row('Maya', invite), leo = row('Leo', progress);
  const risk = '翻译审校可能推迟两天。';
  await page.goto('http://127.0.0.1:' + app.server.address().port);
  await online();
  await page.locator('#history-root').getByText('用户工作区').waitFor();
  assert.equal(await page.locator('#history-list').getByText('Atlas 周报').count(),0);
  await openHistory();
  await card('历史草稿').locator('.history-row').filter({hasText:'我的计划.md'}).click();
  const projectPreview = await card('历史草稿').locator('.file-preview').innerText();
  assert.match(projectPreview, /周五前完成项目评审/);
  await closePanel();
  await say('给 Maya 写一封邀请邮件，正文写：邀请你周五参加评审。');
  await maya.getByText('草稿就绪').waitFor();
  await waitForDraftCount(1);
  const originalMaya = await bodyOf(maya);
  const mayaId = await maya.locator('.mail-body').locator('..').getAttribute('data-item');
  assert.ok(mayaId);
  assert.ok(!originalMaya.includes(risk));
  await say('另外给 Leo 写一封进展邮件，请使用示例项目资料');
  await leo.getByText('草稿就绪').waitFor();
  const draftFiles = await waitForDraftCount(2);
  const draftText = (await Promise.all(
    draftFiles.filter(name => name.startsWith('邮件-') && name.endsWith('.md'))
      .map(name => readFile(join(workspace, '时伴草稿', name), 'utf8'))
  )).join('\n');
  assert.match(draftText, /邀请/);
  assert.match(draftText, /进展/);
  const originalLeo = await bodyOf(leo);
  const leoId = await leo.locator('.mail-body').locator('..').getAttribute('data-item');
  assert.ok(leoId);
  setTaskDate(leoId, new Date(Date.now()-86400000).toISOString());
  await say('Maya 和 Leo 的邮件都准备好了吗？');
  await say('发出去');
  const question = card('待澄清的问题'), approval = card('发送确认');
  const choices = async () => {
    await button('Maya · ' + invite, question).waitFor();
    await button('Leo · ' + progress, question).waitFor();
    assert.equal(await approval.count(), 0);
    assert.equal(await page.locator('#mail-count').textContent(), '0');
  };
  await choices();
  await page.reload();
  await online();
  await choices();
  await button('Leo · ' + progress, question).click();
  await approval.waitFor();
  assert.match(await approval.innerText(), /leo@example\.test/);
  assert.equal(await approval.locator('.mail-body').innerText(), originalLeo);
  assert.equal(await question.count(), 0);
  assert.equal(await page.locator('#mail-count').textContent(), '0');
  await button('确认发送邮件', approval).click();
  await leo.getByText('已发送', {exact:true}).waitFor();
  await clickPanel('mail');
  const mail = card('模拟邮箱').locator('.entry-card');
  assert.equal(await mail.count(), 1);
  assert.match(await mail.innerText(), /leo@example\.test[\s\S]+回执/);
  await mail.getByText('查看邮件正文').click();
  assert.equal(await mail.locator('.mail-body').innerText(), originalLeo);
  await closePanel();

  await button(invite, maya).click();
  await maya.getByText('当前对象').waitFor();
  await page.reload();
  await online();
  await maya.getByText('当前对象').waitFor();
  assert.equal(await page.locator('#task-list .task-item').count(), 2);
  assert.equal(await bodyOf(maya), originalMaya);
  assert.equal(await maya.locator('.mail-body').locator('..').getAttribute('data-item'), mayaId);
  await say('把昨天给 Leo 那封里的延期风险也加进去');
  await maya.getByText(/Maya · v2/).waitFor();
  await maya.getByText('草稿就绪').waitFor();
  const revised = await bodyOf(maya);
  assert.ok(revised.includes(risk));
  assert.ok(revised.includes('邀请'));
  await leo.getByText(/Leo · v1/).waitFor();
  assert.equal(await bodyOf(leo), originalLeo);
  await clickPanel('trace');
  const editEvent = card('执行记录').locator('.trace-item').filter({hasText:'task.edited'});
  await editEvent.getByText('查看关联记录').click();
  const editRefs = await editEvent.locator('.mail-body').innerText();
  assert.ok(editRefs.includes('taskId = ' + mayaId));
  const sourcesLine = editRefs.split('\n').find(line => line.startsWith('sourceRefs = '));
  assert.ok(sourcesLine);
  assert.deepEqual(JSON.parse(sourcesLine.slice('sourceRefs = '.length)), [{id:leoId, revision:1}]);
  await closePanel();

  await say('上次我选了哪封？');
  assert.match(await reply.last().innerText(), /当时选择了 Leo · 项目进展邮件 v1/);
  await clickPanel('memory');
  const choiceMemory = card('用户记忆').locator('.entry-card').filter({hasText:'当时选择了 Leo · 项目进展邮件 v1'});
  await button('忘记', choiceMemory).click();
  await button('确认忘记', choiceMemory).click();
  await choiceMemory.waitFor({state:'detached'});
  await closePanel();
  await page.reload();
  await online();
  await openHistory();
  await card('历史草稿').locator('.history-row').filter({hasText:'我的计划.md'}).click();
  assert.equal(await card('历史草稿').locator('.file-preview').innerText(), projectPreview);
  await closePanel();
  await say('上次我选了哪封？');
  assert.match(await reply.last().innerText(), /目前没有可查的已确认选择/);
  assert.doesNotMatch(await reply.last().innerText(), /项目进展邮件/);

  await clickPanel('trace');
  await button('模拟下次发送失败', card('执行记录')).click();
  await card('执行记录').getByText('已设置下一次模拟发送失败。').waitFor();
  await closePanel();
  await page.reload();
  await online();
  await clickPanel('trace');
  await card('执行记录').getByText('已预设故障：模拟邮箱将拒绝下一次投递。').waitFor();
  await button('取消模拟失败', card('执行记录')).click();
  await card('执行记录').getByText('下一次模拟邮箱投递未预设拒绝。').waitFor();
  await button('模拟下次发送失败', card('执行记录')).click();
  await card('执行记录').getByText('已预设故障：模拟邮箱将拒绝下一次投递。').waitFor();
  await closePanel();
  await say('发给 Maya');
  await approval.waitFor();
  assert.match(await approval.innerText(), /maya@example\.test[\s\S]+草稿版本 v2/);
  assert.equal(await approval.locator('.mail-body').innerText(), revised);
  const beforeSubmit = await reply.count();
  await button('确认发送邮件', approval).click();
  await maya.getByText('发送失败', {exact:true}).waitFor();
  const reports = (await reply.allTextContents()).slice(beforeSubmit).join('\n');
  assert.match(reports, /发送失败.*拒绝/);
  assert.doesNotMatch(reports, /已发送|发送成功|已送达/);
  await clickPanel('trace');
  await card('执行记录').getByText('下一次模拟邮箱投递未预设拒绝。').waitFor();
  await closePanel();
  await clickPanel('mail');
  assert.equal(await mail.count(), 1);
  assert.match(await mail.innerText(), /leo@example\.test/);
  assert.deepEqual(errors, []);
  console.log('浏览器通过：用户工作区历史面板与自动保存、两封草稿消歧、独立审批、昨日来源只读、刷新续接、澄清记忆遗忘、发送失败；已发箱仅有给 Leo 的一封。');
} finally {
  try { await browser?.close(); } finally {
    try { await app.stop(); } finally { await rm(workspace, {recursive:true, force:true}); }
  }
}
