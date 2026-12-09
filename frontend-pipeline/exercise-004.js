import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { openDesk } from '../launch.js';
import { browserProcess, instrument } from './measure.js';
import { bundle } from './bundle.js';

// 练习 004：同一成衣批按合成连续编号分段检验、部分放行、返工补发与历史凭证。
// 约束：冷开默认样例档案；400px 视口；从进入库存到交接表可操作期间加载的脚本总量 ≤ 13 KiB。
const BUDGET_BYTES = 13 * 1024;

async function jsEntries(page) {
  return page.evaluate(() => performance.getEntriesByType('resource')
    .filter(entry => new URL(entry.name).pathname.endsWith('.js'))
    .map(entry => ({ url: new URL(entry.name).pathname,
      transfer: entry.transferSize, body: entry.encodedBodySize })));
}

async function legBudget(page, baselineUrls) {
  const entries = await jsEntries(page);
  const fresh = entries.filter(row => !baselineUrls.has(row.url));
  return {
    transferBytes: fresh.reduce((sum, row) => sum + row.transfer, 0),
    bodyBytes: fresh.reduce((sum, row) => sum + row.body, 0),
    scripts: fresh,
  };
}

async function run(browser) {
  const temp = await mkdtemp(join(tmpdir(), 'quality-ex004-'));
  const dist = join(temp, 'dist');
  await bundle(dist);
  const station = await openDesk({ port: 0, file: join(temp, 'desk.json'), dist,
    clock: () => '2026-12-09T02:00:00.000Z' });
  const monitor = await instrument(browser);
  const { page, ready } = monitor;
  const report = { viewport: 400, budgetBytes: BUDGET_BYTES, phases: {}, chain: {} };
  const spin = name => page.getByRole('spinbutton', { name });
  const textbox = name => page.getByRole('textbox', { name });
  const combo = name => page.getByRole('combobox', { name });
  const button = name => page.getByRole('button', { name, exact: true });
  const historyTable = () => page.locator('.panel')
    .filter({ hasText: '分段处置档案与历史凭证' }).locator('table');
  const decisionRow = version => historyTable().locator('tr').filter({ has: page.getByRole('cell', { name: 'v' + version, exact: true }) });
  const archiveTable = () => page.locator('.panel')
    .filter({ hasText: '实际出库档案' }).locator('table');
  try {
    // 0) 冷开直接进入默认普通批次 G-101 的库存页：交接表可操作时的脚本总量。
    await page.goto(station.origin + '/?view=stock&id=G-101');
    await ready('stock');
    await textbox('交接单').waitFor();
    await button('确认出库').waitFor();
    const coldEntries = await jsEntries(page);
    report.phases.coldStock = {
      transferBytes: coldEntries.reduce((sum, row) => sum + row.transfer, 0),
      bodyBytes: coldEntries.reduce((sum, row) => sum + row.body, 0),
      scripts: coldEntries.map(row => ({ url: row.url, transfer: row.transfer, body: row.body })),
      viewportOverflow: await page.evaluate(() => document.documentElement.scrollWidth > innerWidth),
      viewportWidth: page.viewportSize().width,
    };
    assert.equal(report.phases.coldStock.viewportWidth, 400);
    assert.equal(report.phases.coldStock.viewportOverflow, false);
    assert.ok(report.phases.coldStock.bodyBytes <= BUDGET_BYTES,
      '冷开库存页脚本体总量 ' + report.phases.coldStock.bodyBytes + ' 超过 13 KiB');

    // 1) 冷开默认普通批次总览（默认样例：G-101/G-102/G-201）。
    await page.goto(station.origin + '/');
    await ready('queue');
    assert.equal(await page.locator('tbody tr').count(), 3);
    report.phases.queue = await monitor.measure();
    assert.equal(report.phases.queue.viewportOverflow, false);

    // 2) 原工作台进入 G-101，再打开分段检验台。
    await page.getByRole('link', { name: 'G-101', exact: true }).click();
    await ready('inspection');
    await page.getByRole('link', { name: '分段检验', exact: true }).click();
    await ready('segments');
    report.phases.segments = await monitor.measure();
    assert.equal(report.phases.segments.viewportOverflow, false);

    // 3) 生产员指认实际检测覆盖的连续编号范围 1–90（共 120 件，91–120 未覆盖）。
    await spin('覆盖起始编号').fill('1');
    await spin('覆盖结束编号').fill('90');
    await textbox('覆盖说明').fill('生产员指认：实际检测覆盖 1–90 号连续编号，分属多个箱段');
    await button('登记覆盖范围').click();
    await page.getByText('CV-1', { exact: true }).waitFor();
    await page.getByText('1–90').first().waitFor();

    // 4) 合格箱段 1–60：附件拉力（按扣装配）52 N，达标（下限 45 N）。
    await combo('分段检验项目').selectOption('pull');
    await spin('报告段起始编号').fill('1');
    await spin('报告段结束编号').fill('60');
    await spin('分段实测值').fill('52');
    await spin('分段报告版本').fill('1');
    await textbox('分段报告号').fill('LAB-G101-PULL-R1');
    await textbox('分段报告说明').fill('箱段1-3附件装配拉力合格');
    await button('收录分段报告').click();
    await page.getByText('LAB-G101-PULL-R1').waitFor();

    // 5) 返工箱段 61–90：附件拉力 38 N，低于 45 N，装配失败。
    await spin('报告段起始编号').fill('61');
    await spin('报告段结束编号').fill('90');
    await spin('分段实测值').fill('38');
    await spin('分段报告版本').fill('1');
    await textbox('分段报告号').fill('LAB-G101-PULL-R2');
    await textbox('分段报告说明').fill('箱段4-5按扣装配拉力不足');
    await button('收录分段报告').click();
    await page.getByText('LAB-G101-PULL-R2').waitFor();

    // 6) 主管核验 1–60 并签发分段处置 v1：部分放行，不必等整批返工。
    await spin('处置段起始编号').fill('1');
    await spin('处置段结束编号').fill('60');
    await button('核验该段证据').click();
    await page.locator('.seg-eval .status.passed').first().waitFor();
    await combo('分段处置结果').selectOption('released');
    await textbox('分段处置说明').fill('合格区段1-60号证据完整，分段放行，不等返工段完成');
    await button('签发分段处置单').click();
    await decisionRow(1).locator('.status.released').waitFor();

    // 7) 进入库存：度量“进入库存 → 交接表可操作”窗口脚本总量。
    const baseline = new Set((await jsEntries(page)).map(row => row.url));
    await page.getByRole('link', { name: '库存交接', exact: true }).click();
    await ready('stock');
    await page.getByRole('spinbutton', { name: '分段起始编号' }).waitFor();
    await page.getByRole('combobox', { name: '分段放行依据' }).waitFor();
    const segmentSubmit = button('办理分段交接');
    await segmentSubmit.waitFor({ state: 'visible' });
    assert.equal(await segmentSubmit.isEnabled(), true);
    report.phases.stockLeg = await legBudget(page, baseline);
    report.phases.stock = await monitor.measure();
    assert.ok(report.phases.stockLeg.transferBytes <= BUDGET_BYTES,
      '库存至交接表窗口脚本 ' + report.phases.stockLeg.transferBytes + ' 字节超过 13 KiB');
    assert.equal(report.phases.stock.viewportOverflow, false);
    // 基线按件数的整批交接表单仍在（旧业务链不被破坏）。
    await textbox('交接单').waitFor();
    await spin('出库数量').waitFor();
    await button('确认出库').waitFor();

    // 8) 仓库发出合格区段的一部分：SH-0401 交接 1–40 号（40 件），依据分段处置 v1。
    await combo('分段放行依据').selectOption({ value: '1' });
    await textbox('分段交接凭证号').fill('SH-0401');
    await textbox('分段接收单位').fill('合成验收门店');
    await spin('分段起始编号').fill('1');
    await spin('分段结束编号').fill('40');
    await button('办理分段交接').click();
    await archiveTable().getByRole('cell', { name: 'SH-0401', exact: true }).waitFor();
    await archiveTable().getByText('1–40', { exact: true }).waitFor();

    // 9) UI 上尝试把已交接的 31–50 号再次交接：必须被拒绝，且不新增交接单。
    await textbox('分段交接凭证号').fill('SH-OVL');
    await textbox('分段接收单位').fill('重叠尝试门店');
    await spin('分段起始编号').fill('31');
    await spin('分段结束编号').fill('50');
    await combo('分段放行依据').selectOption({ value: '1' });
    await button('办理分段交接').click();
    const problem = page.locator('.message.problem');
    await problem.first().waitFor();
    const overlapMessage = (await problem.first().textContent()) ?? '';
    assert.match(overlapMessage, /已由交接单 SH-0401|重叠|重复计入/);
    assert.equal(await page.getByText('SH-OVL').count(), 0);

    // 10) 回到分段台：主管对失败段 61–90 签发暂扣 v2，并查看冻结的历史凭证。
    await page.getByRole('link', { name: '分段检验', exact: true }).click();
    await ready('segments');
    await spin('处置段起始编号').fill('61');
    await spin('处置段结束编号').fill('90');
    await button('核验该段证据').click();
    await page.locator('.seg-eval .status.failed').first().waitFor();
    assert.match((await page.locator('.seg-eval').textContent()) ?? '', /38/);
    await combo('分段处置结果').selectOption('held');
    await textbox('分段处置说明').fill('箱段4-5共30件附件拉力38N低于45N，暂扣返工');
    await button('签发分段处置单').click();
    await decisionRow(2).locator('.status.held').waitFor();
    await button('查看凭证 v2').click();
    await page.locator('.history-detail').getByText('38 N').waitFor();
    await page.locator('.history-detail').getByText('存在不合格').first().waitFor();

    // 11) 生产员登记实际返工货物 RW-004：61–90 号共 30 件，关联暂扣 v2。
    await textbox('返工单号').fill('RW-004');
    await spin('返工段起始编号').fill('61');
    await spin('返工段结束编号').fill('90');
    await textbox('返工说明').fill('重新压装按扣并全检附件装配，61-90号共30件已返工');
    await button('登记返工').click();
    await page.getByText('RW-004', { exact: true }).waitFor();

    // 12) 返工范围收到新检测报告：pull v2 = 51 N（同段旧版 38 N 归档冻结）。
    await combo('分段检验项目').selectOption('pull');
    await spin('报告段起始编号').fill('61');
    await spin('报告段结束编号').fill('90');
    await spin('分段实测值').fill('51');
    await spin('分段报告版本').fill('2');
    await textbox('分段报告号').fill('LAB-G101-PULL-R2-V2');
    await textbox('分段报告说明').fill('返工后复检拉力51N合格');
    await button('收录分段报告').click();
    await page.getByText('LAB-G101-PULL-R2-V2').waitFor();

    // 13) 重新核验并签发 v3 放行；新签范围 61–90 已避开交接 1–40。
    await spin('处置段起始编号').fill('61');
    await spin('处置段结束编号').fill('90');
    await button('核验该段证据').click();
    await page.locator('.seg-eval .status.passed').first().waitFor();
    assert.match((await page.locator('.seg-eval').textContent()) ?? '', /51/);
    await combo('分段处置结果').selectOption('released');
    await textbox('分段处置说明').fill('返工复检51N合格，61-90号补发；新签范围避开已交接1-40号');
    await button('签发分段处置单').click();
    await decisionRow(3).locator('.status.released').waitFor();
    report.phases.segmentsFinal = await monitor.measure();
    assert.equal(report.phases.segmentsFinal.viewportOverflow, false);

    // 14) 再次进入库存，凭 v3 办理返工补发 SH-0402：61–90 号 30 件。
    await page.getByRole('link', { name: '库存交接', exact: true }).click();
    await ready('stock');
    await page.getByRole('spinbutton', { name: '分段起始编号' }).waitFor();
    await combo('分段放行依据').selectOption({ value: '3' });
    await textbox('分段交接凭证号').fill('SH-0402');
    await textbox('分段接收单位').fill('合成补发门店');
    await spin('分段起始编号').fill('61');
    await spin('分段结束编号').fill('90');
    await button('办理分段交接').click();
    await archiveTable().getByRole('cell', { name: 'SH-0402', exact: true }).waitFor();
    await archiveTable().getByText('61–90', { exact: true }).waitFor();
    report.phases.stockFinal = await monitor.measure();
    assert.equal(report.phases.stockFinal.viewportOverflow, false);

    // 15) 在真实 Chromium 页面内调用 HTTP 复核全部业务不变量与历史凭证。
    const api = await page.evaluate(async () => {
      const get = async path => (await fetch(path)).json();
      const post = async (path, body) => {
        const response = await fetch(path, { method: 'POST',
          headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
        return { status: response.status, body: await response.json() };
      };
      const board = await get('/api/batches/G-101/segments');
      const stock = await get('/api/batches/G-101/stock');
      const cert1 = await get('/api/batches/G-101/segment-certificate?version=1');
      const cert2 = await get('/api/batches/G-101/segment-certificate?version=2');
      const cert3 = await get('/api/batches/G-101/segment-certificate?version=3');
      const download2 = await fetch('/api/batches/G-101/segment-certificate?version=2&download=1');
      const overlapSign = await post('/api/batches/G-101/segment-decision', {
        actor: 'han', request: 'chromium-overlap-sign', expectedVersion: 3, outcome: 'released',
        range: { start: 1, end: 40 }, fingerprint: '0'.repeat(64), note: '试图把已交接段再签一次' });
      const v3fingerprint = stock.segmentReleases.find(item => item.version === 3)?.fingerprint;
      const overlapShip = await post('/api/batches/G-101/ship', {
        actor: 'lin', request: 'chromium-overlap-ship', reference: 'SH-0403', destination: '重复交接',
        ranges: [{ start: 61, end: 90 }], quantity: 30, expectedRemaining: stock.remaining,
        segmentDecision: 3, segmentFingerprint: v3fingerprint });
      // 编号唯一性：展开全部交接段，任何合成编号只能出现一次。
      const owners = new Map();
      const duplicates = [];
      for (const move of stock.shipments) {
        for (const range of move.ranges ?? []) {
          for (let serial = range.start; serial <= range.end; serial++) {
            if (owners.has(serial)) duplicates.push({ serial, orders: [owners.get(serial), move.reference] });
            owners.set(serial, move.reference);
          }
        }
      }
      return { board, stock, cert1, cert2, cert3,
        download2: { status: download2.status, type: download2.headers.get('content-type'),
          disposition: download2.headers.get('content-disposition'), body: await download2.json() },
        overlapSign, overlapShip, uniqueSerials: owners.size, duplicates };
    });

    // 覆盖与分段处置链。
    assert.deepEqual(api.board.coverage.map(item => [item.version, item.range.start, item.range.end]),
      [[1, 1, 90]]);
    assert.deepEqual(api.board.decisions.map(item => [item.version, item.outcome, item.ranges[0].start, item.ranges[0].end]),
      [[1, 'released', 1, 60], [2, 'held', 61, 90], [3, 'released', 61, 90]]);
    assert.deepEqual(api.board.reworks.map(item => [item.id, item.range.start, item.range.end, item.count, item.holdVersion]),
      [['RW-004', 61, 90, 30, 2]]);
    assert.deepEqual(api.board.occupancy.map(item => [item.start, item.end, item.count, item.references]),
      [[1, 40, 40, ['SH-0401']], [61, 90, 30, ['SH-0402']]]);
    // 库存数量与编号账：发出 70，在库 50（41–60 合格余量 20 + 91–120 未覆盖 30）。
    assert.equal(api.stock.shipped, 70);
    assert.equal(api.stock.remaining, 50);
    assert.equal(api.stock.rangeShipped, 70);
    assert.equal(api.uniqueSerials, 70);
    assert.deepEqual(api.duplicates, []);
    // 历史凭证冻结原证据。
    assert.equal(api.cert1.outcome, 'released');
    assert.equal(api.cert1.evidence.find(item => item.code === 'pull').report.value, 52);
    assert.equal(api.cert1.evidence.find(item => item.code === 'pull').report.revision, 1);
    assert.equal(api.cert2.outcome, 'held');
    const frozenPull2 = api.cert2.evidence.find(item => item.code === 'pull');
    assert.equal(frozenPull2.result, 'failed');
    assert.equal(frozenPull2.report.value, 38);
    assert.equal(frozenPull2.report.revision, 1);
    assert.equal(api.cert3.outcome, 'released');
    assert.equal(api.cert3.evidence.find(item => item.code === 'pull').report.value, 51);
    assert.equal(api.download2.status, 200);
    assert.match(api.download2.disposition ?? '', /G-101-segment-v2\.json/);
    assert.equal(api.download2.body.outcome, 'held');
    // 新签范围避开已交接编号；再次出货不得重复计入。
    assert.equal(api.overlapSign.status, 409);
    assert.equal(api.overlapSign.body.code, 'range-handed');
    assert.equal(api.overlapShip.status, 409);
    assert.equal(api.overlapShip.body.code, 'range-overlap');
    // 浏览器无脚本错误。
    assert.equal(monitor.errors.length, 0, monitor.errors.join(' / '));

    report.chain = {
      coverage: '1–90',
      partialRelease: { decision: 'v1', range: '1–60', certificatePullValue: 52 },
      firstHandover: { reference: 'SH-0401', range: '1–40', quantity: 40 },
      hold: { decision: 'v2', range: '61–90', reasonValue: 38 },
      rework: { id: 'RW-004', range: '61–90', count: 30, holdVersion: 2 },
      reworkReport: { revision: 2, value: 51 },
      reworkRelease: { decision: 'v3', range: '61–90' },
      reshipment: { reference: 'SH-0402', range: '61–90', quantity: 30 },
      totals: { shipped: api.stock.shipped, remaining: api.stock.remaining, uniqueSerials: api.uniqueSerials },
      rejected: { overlapSign: api.overlapSign.body.code, overlapShip: api.overlapShip.body.code, uiOverlapMessage: overlapMessage },
      historicalCertificateV2: { outcome: api.cert2.outcome, frozenPull: frozenPull2.report.value, revision: frozenPull2.report.revision },
      errors: monitor.errors,
    };
    console.log(JSON.stringify(report, null, 2));
    return report;
  } finally {
    await monitor.context.close();
    await new Promise(resolve => station.service.close(resolve));
    await rm(temp, { recursive: true, force: true });
  }
}

const browser = await browserProcess();
try {
  const result = await run(browser);
  console.log('ACCEPTANCE-004 PASS', JSON.stringify({
    browser: browser.version(),
    stockLegTransferBytes: result.phases.stockLeg.transferBytes,
    budgetBytes: BUDGET_BYTES,
    coldStockBodyBytes: result.phases.coldStock.bodyBytes,
    totals: result.chain.totals,
  }));
} finally {
  await browser.close();
}
