import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { test, after, before } from 'node:test';

const { chromium } = createRequire(new URL('../server/package.json', import.meta.url))('playwright');
let browser;
before(async () => {
  const executablePath = process.env.PEGAS_TEST_CHROMIUM;
  browser = await chromium.launch(executablePath ? { executablePath } : { channel: 'chrome' });
});
after(async () => { await browser?.close(); });

function scenario(name, check) {
  test(name, async () => {
    const page = await browser.newPage({ viewport: { width: 1440, height: 1000 } });
    try {
      await page.context().setOffline(true);
      await page.goto(new URL('../docs/assets/ui-ux-v7-prototype.html', import.meta.url).href);
      await check(page);
    } finally { await page.close(); }
  });
}
const pay = '[data-open-task="task-pay"]';
const ota = '[data-open-task="task-ota"]';
const dock = '#pending-dock';
const feed = '#chat-feed';
const session = '#session-scroll';
async function send(page, selector, text) {
  await page.fill(selector, text);
  await page.press(selector, 'Enter');
}
const simulate = (page, value) => page.selectOption('#sim-case', value);

scenario('急停保留已中断 Run、外部复核与暂停队列', async p => {
  await simulate(p, 'stop');
  await p.locator(ota).first().click();
  assert.match(await p.innerText(session), /核对外部动作/);
  assert.match(await p.innerText(feed), /已中止/);
  assert.match(await p.innerText(dock), /队列已暂停/);
  assert.doesNotMatch(await p.innerText(dock), /重试/);
  await send(p, '#composer-input', '暂停期间的任务');
  assert.equal(await p.locator('#rail-list .dot-matrix').count(), 0);
  await p.getByRole('button', { name: '模拟桌面恢复队列' }).click();
  assert.doesNotMatch(await p.innerText(dock), /队列已暂停/);
  assert.match(await p.innerText(session), /核对外部动作/);
});
scenario('Session 与明确指向任务的主对话共用改向确认', async p => {
  await p.locator(pay).first().click();
  await send(p, '#session-composer-input', '先别推送，只看差异');
  assert.match(await p.innerText(dock), /批准/);
  await p.getByRole('button', { name: '保留原审批' }).first().click();
  await send(p, '#composer-input', '#支付模块重构 只看差异');
  await p.getByRole('button', { name: '按新指令继续' }).first().click();
  assert.doesNotMatch(await p.innerText(dock), /git push/);
  assert.match(await p.innerText(session), /只看差异/);
});
scenario('推送仅本次批准，安全本地命令可确认精确范围并撤销', async p => {
  assert.doesNotMatch(await p.innerText(dock), /始终允许/);
  await simulate(p, 'local-command');
  await p.locator('[data-dock-action="approve-always"]').click();
  const preview = await p.innerText('dialog[open]');
  assert.match(preview, /toy-srv.*project_check.*pnpm test/u);
  assert.ok(preview.includes('["/usr/local/bin/pnpm","test"]'));
  assert.match(preview, /sha256:[a-f0-9]{64}/u);
  await p.keyboard.press('Escape');
  assert.match(await p.innerText(dock), /始终允许/);
  await p.locator('[data-dock-action="approve-always"]').click();
  await p.getByRole('button', { name: '保存并批准本次' }).click();
  await simulate(p, 'local-command');
  assert.doesNotMatch(await p.innerText(dock), /需要批准执行 pnpm test/);
  await simulate(p, 'tainted-command');
  assert.match(await p.innerText(dock), /外部污点/);
  assert.doesNotMatch(await p.innerText(dock), /始终允许/);
  await p.locator('[data-open-modal="settings"]').click();
  assert.match(await p.innerText('#modal-body'), /toy-srv · pnpm test/);
  await p.locator('[data-revoke-rule]').first().click();
  assert.doesNotMatch(await p.innerText('#modal-body'), /toy-srv · pnpm test/);
  await p.click('#close-modal');
  await simulate(p, 'local-command');
  assert.match(await p.innerText(dock), /本项目始终允许/);
});
scenario('按交付 Run 撤销，拒绝漂移并支持重复确认', async p => {
  await p.click('#sim-ota-done');
  await p.locator(ota).first().click();
  await p.click('#session-diff-btn');
  const publish = p.locator('[data-diff-action="pr"]');
  await publish.click();
  assert.match(await p.innerText('#pr-scope'), /example\/toy-srv → main · Run /);
  await p.click('#pr-confirm [value="cancel"]');
  assert.equal(await publish.isEnabled(), true);
  await publish.click();
  await p.click('#pr-confirm [value="create"]');
  assert.match(await p.innerText('#preview-action-banner'), /原型中创建草稿 PR/);
  assert.equal(await publish.isDisabled(), true);
  await p.click('#diff-revert-btn');
  await p.click('[data-diff-action="drift"]');
  await p.click('#diff-revert-btn');
  assert.match(await p.innerText('#preview-action-banner'), /冲突.*保留/);
  await p.click('#sim-reset');
  await p.click('#sim-ota-done');
  await p.locator(ota).first().click();
  await p.click('#session-diff-btn');
  await p.click('#diff-revert-btn');
  await p.click('#diff-revert-btn');
  assert.match(await p.innerText('#preview-action-banner'), /已撤销/);
  assert.equal(await p.locator('#diff-revert-btn').isDisabled(), true);
});
scenario('第二轮保留首轮结果、面包屑和锚点', async p => {
  await p.click('#sim-ota-done');
  const first = p.locator('#chat-feed article').last();
  const before = await first.innerText();
  const oldId = await first.getAttribute('id');
  await p.locator(ota).first().click();
  await send(p, '#session-composer-input', '复核第二轮');
  await p.waitForFunction(() => document.querySelectorAll('#chat-feed article').length >= 2);
  assert.equal(await p.locator('#' + oldId).innerText(), before);
  assert.match(await first.innerText(), /回复.*复核第二轮/);
  assert.equal(await p.locator('[data-jump-to="' + oldId + '"]').count(), 1);
});
scenario('文字验收只回读结果，已验收旧任务派生后续事项', async p => {
  await p.locator('[data-open-task="task-bubble"]').first().click();
  await send(p, '#session-composer-input', '验收通过');
  assert.match(await p.innerText(feed), /已验收/);
  await send(p, '#session-composer-input', '增加重试验证');
  assert.match(await p.innerText('#rail-list'), /增加重试验证/);
  assert.doesNotMatch(await p.innerText(session), /增加重试验证/);
  await p.click('#sim-ota-done');
  await send(p, '#composer-input', '#智能玩具 OTA 签名校验单测 验收通过');
  assert.match(await p.innerText(feed), /本轮已完成。OTA/);
  assert.doesNotMatch(await p.innerText(feed), /点击「验收」/);
});
scenario('静默、缺快照、陈旧快照及本轮 stalled', async p => {
  for (const value of ['quiet', 'missing', 'stale', 'stalled']) {
    await simulate(p, value);
    const row = p.locator('#rail-list ' + ota);
    assert.equal(await row.locator('.dot-matrix').count(), value === 'stalled' ? 0 : 1);
  }
  assert.doesNotMatch(await p.innerText(dock), /重试/);
  await p.click('#sim-ota-fail');
  assert.match(await p.innerText(dock), /重试/);
});
scenario('空备注拒绝显示灰色已中止', async p => {
  await p.locator('[data-dock-action="toggle-reject"]').click();
  await p.locator('[data-dock-action="reject-confirm"]').click();
  assert.match(await p.innerText('#chat-feed article:last-child'), /已中止/);
  assert.doesNotMatch(await p.innerText('#chat-feed article:last-child'), /已完成/);
});
scenario('计划按钮支持鼠标和键盘，单次进入执行', async p => {
  for (const key of ['click', 'Enter', 'Space']) {
    await p.click('#sim-reset');
    await p.click('#plan-mode-toggle');
    await send(p, '#composer-input', '计划验证');
    const run = p.getByRole('button', { name: '按此方案执行' });
    if (key === 'click') await run.click(); else await run.press(key);
    assert.equal(await run.count(), 0);
    assert.equal(await p.locator('#right-session').isVisible(), false);
    await p.waitForFunction(() => document.querySelector('#chat-feed').innerText.includes('已按确认方案完成实施'));
  }
});
scenario('独立页面的警告、完成和运行点均有颜色', async p => {
  await p.click('#sim-ota-done');
  for (const selector of ['#pending-dock [style*="--warning"]', '#chat-feed article [style*="background: var(--success)"]']) {
    const color = await p.locator(selector).first().evaluate(el => getComputedStyle(el).backgroundColor);
    assert.notEqual(color, 'rgba(0, 0, 0, 0)');
  }
  await p.click('#sim-reset');
  const dot = p.locator('#rail-list .dot-matrix span').first();
  assert.notEqual(await dot.evaluate(el => getComputedStyle(el).backgroundColor), 'rgba(0, 0, 0, 0)');
});
