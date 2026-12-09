import { el, field, input, panel, select, table, submit, errorBox, label, details, button } from './widgets.js';
import { action, request } from './router.js';

const enc = id => encodeURIComponent(id);
const rangeText = range => range.start + '–' + range.end;
const rangesText = ranges => (ranges ?? []).map(rangeText).join('、') || '—';

function certificateViewer(context, id) {
  const output = el('div', { class: 'history-detail' });
  return {
    output,
    async show(version) {
      try {
        const cert = await request('/api/batches/' + enc(id) + '/segment-certificate?version=' + version);
        if (!context.current()) return;
        output.replaceChildren(
          details('分段处置 v' + version + ' · 冻结凭证', [
            ['结果', label(cert.outcome)], ['编号段', rangesText(cert.ranges)],
            ['说明', cert.note], ['时间', cert.timestamp],
          ]),
          table(['部件 / 项目', '编号段', '原结果', '报告版本', '实测'], cert.evidence.map(item => [
            item.role + ' · ' + item.code, item.range ? rangeText(item.range) : '整批',
            label(item.result), item.report ? 'v' + item.report.revision : '—',
            item.report ? item.report.value + ' ' + item.report.unit : '—',
          ])),
        );
      } catch (error) {
        output.textContent = error.message;
      }
    },
  };
}

function coveragePanel(context, board) {
  const start = input('覆盖起始编号', { type: 'number', min: 1, max: board.quantity, value: 1 });
  const end = input('覆盖结束编号', { type: 'number', min: 1, max: board.quantity, value: board.quantity });
  const note = el('textarea', { 'aria-label': '覆盖说明', rows: 2, maxlength: 240,
    placeholder: '生产员指认：实际检测覆盖的连续编号范围' });
  const output = errorBox();
  const send = submit('登记覆盖范围', output, () => [
    '/api/batches/' + enc(board.batch) + '/coverage',
    { actor: 'sheng', range: { start: Number(start.value), end: Number(end.value) }, note: note.value },
    () => context.current() && context.refresh(),
  ]);
  const rows = board.coverage.slice().reverse().map(record => [
    'CV-' + record.version, rangeText(record.range), record.count, record.timestamp,
    record.actor, record.note,
  ]);
  return panel('实际检测覆盖（生产员指认连续编号）',
    el('p', {}, '程工 · 生产员。只有登记在覆盖范围内的编号段才能进入分段处置；未覆盖编号不得出货。'),
    el('div', { class: 'range-row' }, field('起始编号', start), field('结束编号', end)),
    field('覆盖说明', note), send, output,
    table(['覆盖记录', '编号段', '件数', '时间', '办理', '说明'], rows,
      rows.length ? '已登记覆盖' : '尚未登记检测覆盖范围'));
}

function reportPanel(context, board, catalog) {
  const garmentChecks = Object.entries(catalog.checks).filter(([, spec]) => spec.scope === 'garment');
  const codeSelect = select('分段检验项目', garmentChecks.map(([code, spec]) =>
    ({ value: code, label: spec.title + '（' + code + '）' })));
  const specOf = code => catalog.checks[code];
  const value = input('分段实测值', { type: 'number', step: String(1 / 10 ** specOf(codeSelect.value).digits) });
  codeSelect.addEventListener('change', () => {
    value.step = String(1 / 10 ** specOf(codeSelect.value).digits);
  });
  const start = input('报告段起始编号', { type: 'number', min: 1, max: board.quantity, value: 1 });
  const end = input('报告段结束编号', { type: 'number', min: 1, max: board.quantity, value: board.quantity });
  const revision = input('分段报告版本', { type: 'number', min: 1, max: 10000, value: 1 });
  const documentId = input('分段报告号', { maxlength: 64, placeholder: '例如 LAB-G101-PULL-S2' });
  const note = el('textarea', { 'aria-label': '分段报告说明', rows: 2, maxlength: 240 });
  const output = errorBox();
  const send = submit('收录分段报告', output, () => {
    const rubric = specOf(codeSelect.value);
    return [
      '/api/reports',
      { actor: 'wei', target: 'garment', lot: board.batch, code: codeSelect.value,
        method: rubric.method, unit: rubric.unit, revision: Number(revision.value),
        value: Number(value.value), document: documentId.value,
        laboratory: '合成实验室', tested: '2026-12-09', note: note.value,
        range: { start: Number(start.value), end: Number(end.value) } },
      () => context.current() && context.refresh(),
    ];
  });
  const rows = board.rangeReports.map(report => [
    report.title + ' · ' + report.code, rangeText(report.range), 'v' + report.revision,
    report.document, report.value + ' ' + report.unit, label(report.result), report.tested,
  ]);
  return panel('分段成衣报告（附件装配等）',
    el('p', {}, '魏工 · 检验员。同一编号段同一项目可有多版报告，最新版本参与当前判断；旧版随处置凭证冻结。'),
    field('检验项目', codeSelect),
    el('div', { class: 'range-row' }, field('段起始', start), field('段结束', end)),
    el('div', { class: 'range-row' }, field('实测值', value), field('报告版本', revision)),
    field('报告号', documentId), field('检验说明', note), send, output,
    table(['项目', '编号段', '版本', '报告号', '实测', '结果', '检测日'], rows,
      rows.length ? '已收录的分段报告' : '尚未收录编号段报告（整批报告仍按全批适用）'));
}

function decisionPanel(context, board) {
  const start = input('处置段起始编号', { type: 'number', min: 1, max: board.quantity, value: 1 });
  const end = input('处置段结束编号', { type: 'number', min: 1, max: board.quantity, value: board.quantity });
  const outcome = select('分段处置结果', [
    { value: 'released', label: '正式分段放行' },
    { value: 'held', label: '暂扣该段并返工' },
  ], 'released');
  const note = el('textarea', { 'aria-label': '分段处置说明', rows: 3, maxlength: 240 });
  const evaluationBox = el('div', { class: 'seg-eval', 'aria-live': 'polite' });
  const output = errorBox();
  let verified = null;
  const invalidate = () => {
    verified = null;
    evaluationBox.replaceChildren(el('p', { class: 'caption' }, '编号或证据变动后请重新核验。'));
  };
  start.addEventListener('input', invalidate);
  end.addEventListener('input', invalidate);
  const verify = button('核验该段证据', async () => {
    verify.disabled = true;
    try {
      const data = await request('/api/batches/' + enc(board.batch) +
        '/segment-evaluate?start=' + Number(start.value) + '&end=' + Number(end.value));
      if (!context.current()) return;
      verified = data;
      if (data.result === 'passed') {
        outcome.value = 'released';
        outcome.options[0].disabled = false;
        outcome.options[1].disabled = false;
      } else {
        outcome.value = 'held';
        outcome.options[0].disabled = true;
      }
      evaluationBox.replaceChildren(
        el('p', {}, '核验结果：', label(data.result),
          '（' + data.count + ' 件；指纹 ' + data.fingerprint.slice(0, 12) + '…）'),
        table(['应检项目', '编号段', '结果', '测量'], data.items.map(item => [
          item.title + ' · ' + item.code, item.range ? rangeText(item.range) : '整批',
          label(item.result), item.report ? item.report.value + ' ' + item.report.unit + ' v' + item.report.revision : '待收录',
        ])),
      );
    } catch (error) {
      evaluationBox.textContent = error.message;
    } finally {
      verify.disabled = false;
    }
  });
  const send = submit('签发分段处置单', output, () => {
    if (!verified) throw new Error('请先核验该段证据，再签发分段处置单');
    return [
      '/api/batches/' + enc(board.batch) + '/segment-decision',
      { actor: 'han', expectedVersion: board.decisions.length, outcome: outcome.value,
        range: { start: Number(start.value), end: Number(end.value) },
        fingerprint: verified.fingerprint, note: note.value },
      () => context.current() && context.refresh(),
    ];
  });
  return panel('主管分段处置',
    el('p', {}, '韩工 · 放行主管。合格段可先放行，不必等返工段完成；新签范围自动避开已交接编号。'),
    el('div', { class: 'range-row' }, field('处置起始', start), field('处置结束', end)),
    el('div', { class: 'form-actions' }, verify), evaluationBox,
    field('处置结果', outcome), field('处置说明', note), send, output);
}

function historyPanel(context, board) {
  const viewer = certificateViewer(context, board.batch);
  const rows = board.decisions.slice().reverse().map(decision => [
    'v' + decision.version, label(decision.outcome), rangesText(decision.ranges),
    decision.ranges.reduce((sum, range) => sum + range.end - range.start + 1, 0),
    decision.timestamp, decision.note,
    el('div', {},
      button('查看凭证 v' + decision.version, () => viewer.show(decision.version)),
      el('a', { href: '/api/batches/' + enc(board.batch) +
        '/segment-certificate?version=' + decision.version + '&download=1' }, '下载 JSON')),
  ]);
  return panel('分段处置档案与历史凭证',
    table(['版次', '结果', '编号段', '件数', '时间', '说明', '凭证'], rows,
      rows.length ? '凭证冻结签发当时的报告版本，后续新报告不改写旧凭证' : '尚未签发分段处置'),
    viewer.output);
}

function reworkPanel(context, board) {
  const id = input('返工单号', { maxlength: 64, placeholder: '例如 RW-004' });
  const start = input('返工段起始编号', { type: 'number', min: 1, max: board.quantity, value: 1 });
  const end = input('返工段结束编号', { type: 'number', min: 1, max: board.quantity, value: board.quantity });
  const note = el('textarea', { 'aria-label': '返工说明', rows: 2, maxlength: 240,
    placeholder: '实际返工了哪些编号、做了什么' });
  const output = errorBox();
  const send = submit('登记返工', output, () => [
    '/api/batches/' + enc(board.batch) + '/rework',
    { actor: 'sheng', id: id.value, range: { start: Number(start.value), end: Number(end.value) }, note: note.value },
    () => context.current() && context.refresh(),
  ]);
  const rows = board.reworks.slice().reverse().map(item => [
    item.id, rangeText(item.range), item.count,
    item.holdVersion ? '暂扣 v' + item.holdVersion : '—', item.timestamp, item.note,
  ]);
  return panel('返工记录（实际返工货物）',
    el('p', {}, '程工 · 生产员登记返工单；主管可据此与暂扣凭证核对返工范围。'),
    field('返工单号', id),
    el('div', { class: 'range-row' }, field('返工起始', start), field('返工结束', end)),
    field('返工说明', note), send, output,
    table(['返工单', '编号段', '件数', '对应暂扣', '时间', '返工内容'], rows,
      rows.length ? '返工台账' : '暂无返工记录'));
}

function occupancyPanel(board) {
  const rows = board.occupancy.map(item => [
    rangeText(item), item.count, item.references.join('、') || '—',
  ]);
  const shipped = board.occupancy.reduce((sum, item) => sum + item.count, 0);
  return panel('编号交接占用',
    details('编号账', [['成衣总数', board.quantity], ['已进入交接单', shipped],
      ['尚未交接', board.quantity - shipped]]),
    table(['已交接编号段', '件数', '交接单'], rows,
      rows.length ? '同一编号不会出现在两张交接单' : '尚无编号段交接'));
}

export async function render(context) {
  const id = context.id;
  const [board, catalog] = await Promise.all([
    request('/api/batches/' + enc(id) + '/segments'),
    request('/api/catalog'),
  ]);
  if (!context.current()) return;
  const covered = board.coverage.reduce((sum, record) => sum + record.count, 0);
  context.root.replaceChildren(
    el('div', { class: 'page-title' }, el('h2', {}, '分段检验 ' + board.batch),
      action('返回总览', 'queue', '', context),
      action('原检验矩阵', 'inspection', board.batch, context),
      action('库存交接', 'stock', board.batch, context)),
    details('分段办理概览', [
      ['合成编号', '1–' + board.quantity],
      ['已指认覆盖', covered + ' 件（' + board.coverage.map(record => rangeText(record.range)).join('、') + '）'],
      ['分段处置', board.decisions.length + ' 版'],
      ['返工单', board.reworks.length + ' 张'],
    ]),
    coveragePanel(context, board),
    reportPanel(context, board, catalog),
    decisionPanel(context, board),
    historyPanel(context, board),
    reworkPanel(context, board),
    occupancyPanel(board),
  );
}
