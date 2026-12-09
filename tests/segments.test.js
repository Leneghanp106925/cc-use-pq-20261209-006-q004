import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtempSync, rmSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Desk } from '../plant/desk.js';
import { Register } from '../plant/store.js';
import { sample, makeReport } from '../plant/demo.js';

const clock = () => '2026-12-09T02:00:00.000Z';

function fixture(t) {
  const folder = mkdtempSync(join(tmpdir(), 'segments-tests-'));
  t.after(() => rmSync(folder, { recursive: true, force: true }));
  const file = join(folder, 'desk.json');
  const register = new Register(file, sample);
  const desk = new Desk(register, clock);
  return { desk, file, folder };
}

const pullNeed = { target: 'garment', lot: 'G-101', role: 'finished', code: 'pull' };

function pullReport(desk, { range, value, revision = 1, document, actor = 'wei', request }) {
  const report = makeReport(pullNeed, revision, value);
  return desk.submitReport({ ...report, range, document, actor, request });
}

function coverage(desk, range = { start: 1, end: 90 }, request = 'coverage-1', actor = 'sheng') {
  return desk.recordCoverage('G-101', { actor, request, range, note: '生产员指认连续覆盖', });
}

function segmentDecision(desk, { range, outcome, fingerprint, expectedVersion, request, actor = 'han', note = '分段处置' }) {
  return desk.segmentDecide('G-101', { actor, request, expectedVersion, outcome, range, fingerprint, note });
}

function rangeShip(desk, { reference, ranges, segmentDecision: version, fingerprint, request, destination = '合成门店', quantity }) {
  const stock = desk.inventory('G-101');
  return desk.ship('G-101', {
    actor: 'lin', request, reference, destination, ranges,
    quantity: quantity ?? ranges.reduce((sum, r) => sum + r.end - r.start + 1, 0),
    expectedRemaining: stock.remaining, segmentDecision: version, segmentFingerprint: fingerprint,
  });
}

// 完整业务链：覆盖 → 合格段放行 → 部分交接 → 失败段暂扣 → 返工登记 → 新报告 → 补发 → 历史凭证
test('编号段部分放行、返工补发与历史凭证形成完整闭环', t => {
  const { desk, file } = fixture(t);
  coverage(desk);

  pullReport(desk, { range: { start: 1, end: 60 }, value: 52, document: 'LAB-G101-PULL-R1', request: 'report-r1-pass' });
  pullReport(desk, { range: { start: 61, end: 90 }, value: 38, document: 'LAB-G101-PULL-R2', request: 'report-r2-fail' });

  const ok = desk.evaluateRange('G-101', 1, 60);
  assert.equal(ok.result, 'passed');
  assert.equal(ok.count, 60);
  const bad = desk.evaluateRange('G-101', 61, 90);
  assert.equal(bad.result, 'failed');
  assert.equal(bad.failed, 1);
  assert.equal(bad.items.find(item => item.code === 'pull').report.value, 38);

  const v1 = segmentDecision(desk, { range: { start: 1, end: 60 }, outcome: 'released',
    fingerprint: ok.fingerprint, expectedVersion: 0, request: 'sd-v1', note: '合格箱段先放行' });
  assert.equal(v1.version, 1);

  const ship1 = rangeShip(desk, { reference: 'SH-0401', ranges: [{ start: 1, end: 40 }],
    segmentDecision: 1, fingerprint: v1.fingerprint, request: 'ship-0401' });
  assert.equal(ship1.move.quantity, 40);
  assert.equal(ship1.stock.remaining, 80);

  // 与已交接编号重叠的发货必须被拒绝，且不产生记录。
  assert.throws(() => rangeShip(desk, { reference: 'SH-BAD', ranges: [{ start: 31, end: 50 }],
    segmentDecision: 1, fingerprint: v1.fingerprint, request: 'ship-bad' }), { code: 'range-overlap' });
  assert.equal(desk.inventory('G-101').shipments.length, 1);

  const v2 = segmentDecision(desk, { range: { start: 61, end: 90 }, outcome: 'held',
    fingerprint: bad.fingerprint, expectedVersion: 1, request: 'sd-v2-hold', note: '拉力38N低于45N，暂扣返工' });
  assert.equal(v2.version, 2);
  const rework = desk.recordRework('G-101', { actor: 'sheng', request: 'rework-004',
    id: 'RW-004', range: { start: 61, end: 90 }, note: '重新压装按扣，30件全部返工' });
  assert.equal(rework.holdVersion, 2);
  assert.equal(rework.count, 30);

  pullReport(desk, { range: { start: 61, end: 90 }, value: 51, revision: 2,
    document: 'LAB-G101-PULL-R2-V2', request: 'report-r2-recheck' });
  const fixed = desk.evaluateRange('G-101', 61, 90);
  assert.equal(fixed.result, 'passed');
  assert.equal(fixed.items.find(item => item.code === 'pull').report.revision, 2);

  // 新签范围不得包含已经交接的编号。
  assert.throws(() => segmentDecision(desk, { range: { start: 1, end: 40 }, outcome: 'released',
    fingerprint: 'deadbeef', expectedVersion: 2, request: 'sd-overlap' }), { code: 'range-handed' });

  const v3 = segmentDecision(desk, { range: { start: 61, end: 90 }, outcome: 'released',
    fingerprint: fixed.fingerprint, expectedVersion: 2, request: 'sd-v3', note: '返工复检51N合格，补发' });
  assert.equal(v3.version, 3);
  const ship2 = rangeShip(desk, { reference: 'SH-0402', ranges: [{ start: 61, end: 90 }],
    segmentDecision: 3, fingerprint: v3.fingerprint, request: 'ship-0402', destination: '合成补发门店' });
  assert.equal(ship2.move.quantity, 30);

  // 同一编号段不能再次进入另一张交接单。
  assert.throws(() => rangeShip(desk, { reference: 'SH-0403', ranges: [{ start: 61, end: 90 }],
    segmentDecision: 3, fingerprint: v3.fingerprint, request: 'ship-0403' }), { code: 'range-overlap' });

  const stock = desk.inventory('G-101');
  assert.equal(stock.shipped, 70);
  assert.equal(stock.remaining, 50);
  assert.equal(stock.rangeShipped, 70);
  assert.deepEqual(stock.occupied.map(item => [item.start, item.end, item.references]),
    [[1, 40, ['SH-0401']], [61, 90, ['SH-0402']]]);

  const board = desk.segmentBoard('G-101');
  assert.equal(board.decisions.map(item => item.version).join(','), '1,2,3');
  assert.equal(board.reworks.length, 1);
  assert.deepEqual(board.releases.map(item => item.version), [1, 3]);

  // 历史凭证冻结当时证据：v2 暂扣凭证仍记录失败的 38N v1，不受新报告影响。
  const cert1 = desk.segmentCertificate('G-101', 1);
  assert.equal(cert1.outcome, 'released');
  const pull1 = cert1.evidence.find(item => item.code === 'pull');
  assert.equal(pull1.range.start, 1);
  assert.equal(pull1.report.value, 52);
  assert.equal(pull1.report.revision, 1);
  const cert2 = desk.segmentCertificate('G-101', 2);
  assert.equal(cert2.outcome, 'held');
  const pull2 = cert2.evidence.find(item => item.code === 'pull');
  assert.equal(pull2.result, 'failed');
  assert.equal(pull2.report.value, 38);
  assert.equal(pull2.report.revision, 1);
  const cert3 = desk.segmentCertificate('G-101', 3);
  assert.equal(cert3.outcome, 'released');
  assert.equal(cert3.evidence.find(item => item.code === 'pull').report.value, 51);

  // 重新打开档案后状态与凭证一致，同流水重放取得原回执。
  const reopened = new Desk(new Register(file), clock);
  const again = reopened.ship('G-101', {
    actor: 'lin', request: 'ship-0401', reference: 'SH-0401', destination: '合成门店',
    ranges: [{ start: 1, end: 40 }], quantity: 40, expectedRemaining: 120,
    segmentDecision: 1, segmentFingerprint: v1.fingerprint,
  });
  assert.equal(again.replayed, true);
  assert.deepEqual(again.move, ship1.move);
  assert.equal(reopened.inventory('G-101').shipped, 70);
  const reopenedCert2 = reopened.segmentCertificate('G-101', 2);
  assert.equal(reopenedCert2.outcome, 'held');
  assert.equal(reopenedCert2.evidence.find(item => item.code === 'pull').report.value, 38);
  assert.ok(readFileSync(file, 'utf8').includes('RW-004'));
});

test('分段处置的覆盖、证据、版本与岗位边界分别校验', t => {
  const { desk } = fixture(t);
  // 没有覆盖记录不能处置。
  assert.throws(() => segmentDecision(desk, { range: { start: 1, end: 10 }, outcome: 'released',
    fingerprint: 'x', expectedVersion: 0, request: 'no-cover' }), { code: 'coverage' });
  coverage(desk, { start: 1, end: 120 });
  // 编号越界。
  assert.throws(() => coverage(desk, { start: 1, end: 121 }, 'bad-range'), { code: 'range' });
  assert.throws(() => coverage(desk, { start: 0, end: 10 }, 'bad-range-2'), { code: 'range' });
  // 岗位：生产员不能签发处置，主管不能登记覆盖/返工，检验员不能登记覆盖。
  assert.throws(() => segmentDecision(desk, { range: { start: 1, end: 10 }, outcome: 'held',
    fingerprint: 'x', expectedVersion: 0, request: 'role-han?', actor: 'sheng' }), { code: 'role' });
  assert.throws(() => desk.recordCoverage('G-101', { actor: 'han', request: 'role-cv',
    range: { start: 1, end: 10 }, note: 'x' }), { code: 'role' });
  assert.throws(() => desk.recordRework('G-101', { actor: 'wei', request: 'role-rw',
    id: 'RW-X', range: { start: 1, end: 10 }, note: 'x' }), { code: 'role' });

  const eval10 = desk.evaluateRange('G-101', 1, 10);
  // 样例整批报告全部合格（pull 边界值 45），小段回退整批证据后通过。
  assert.equal(eval10.result, 'passed');
  // 指纹不一致拒绝签发。
  assert.throws(() => segmentDecision(desk, { range: { start: 1, end: 10 }, outcome: 'released',
    fingerprint: 'wrong', expectedVersion: 0, request: 'fp' }), { code: 'evidence-changed' });
  const first = segmentDecision(desk, { range: { start: 1, end: 10 }, outcome: 'released',
    fingerprint: eval10.fingerprint, expectedVersion: 0, request: 'sd-ok' });
  // 版本冲突与同依据重复处置。
  assert.throws(() => segmentDecision(desk, { range: { start: 1, end: 10 }, outcome: 'released',
    fingerprint: eval10.fingerprint, expectedVersion: 0, request: 'ver' }), { code: 'decision-changed' });
  assert.throws(() => segmentDecision(desk, { range: { start: 1, end: 10 }, outcome: 'released',
    fingerprint: first.fingerprint, expectedVersion: 1, request: 'same' }), { code: 'same-decision' });
  // 返工单号唯一。
  desk.recordRework('G-101', { actor: 'sheng', request: 'rw1', id: 'RW-DUP',
    range: { start: 1, end: 10 }, note: '返工' });
  assert.throws(() => desk.recordRework('G-101', { actor: 'sheng', request: 'rw2', id: 'RW-DUP',
    range: { start: 11, end: 20 }, note: '再返工' }), { code: 'rework-exists' });
});

test('编号段交接必须落在放行范围、数量与段数一致且依据为当前指纹', t => {
  const { desk } = fixture(t);
  coverage(desk, { start: 1, end: 120 });
  pullReport(desk, { range: { start: 1, end: 60 }, value: 50, document: 'LAB-SEG-A', request: 'rp-a' });
  const evaluation = desk.evaluateRange('G-101', 1, 60);
  const decision = segmentDecision(desk, { range: { start: 1, end: 60 }, outcome: 'released',
    fingerprint: evaluation.fingerprint, expectedVersion: 0, request: 'sd-a' });

  // 超出放行段范围。
  assert.throws(() => rangeShip(desk, { reference: 'SH-X1', ranges: [{ start: 1, end: 61 }],
    segmentDecision: 1, fingerprint: decision.fingerprint, request: 'ship-x1' }), { code: 'range-out-of-scope' });
  // 数量与编号段件数不符。
  assert.throws(() => rangeShip(desk, { reference: 'SH-X2', ranges: [{ start: 1, end: 10 }],
    segmentDecision: 1, fingerprint: decision.fingerprint, quantity: 9, request: 'ship-x2' }), { code: 'quantity' });
  // 伪造/过期指纹。
  assert.throws(() => rangeShip(desk, { reference: 'SH-X3', ranges: [{ start: 1, end: 10 }],
    segmentDecision: 1, fingerprint: 'nope', request: 'ship-x3' }), { code: 'release-moved' });
  // 交接单号全局唯一（与其他批共享编号空间）。
  rangeShip(desk, { reference: 'SHARED-SEG', ranges: [{ start: 1, end: 10 }],
    segmentDecision: 1, fingerprint: decision.fingerprint, request: 'ship-ok1' });
  assert.throws(() => desk.ship('G-102', { actor: 'lin', request: 'ship-other', reference: 'SHARED-SEG',
    destination: '店', quantity: 1, expectedRemaining: 80, decision: 0, fingerprint: 'x' }),
    { code: 'duplicate-shipment' });
  // 放行段剩余编号仍可凭同一处置单继续交接，且与已交段不重叠。
  const rest = rangeShip(desk, { reference: 'SH-REST', ranges: [{ start: 11, end: 60 }],
    segmentDecision: 1, fingerprint: decision.fingerprint, request: 'ship-rest' });
  assert.equal(rest.move.quantity, 50);
  assert.equal(desk.inventory('G-101').shipped, 60);
});

test('快照恢复拒绝让同一编号落入两张交接单的篡改档案', t => {
  const { desk, file } = fixture(t);
  coverage(desk, { start: 1, end: 90 });
  pullReport(desk, { range: { start: 1, end: 60 }, value: 52, document: 'LAB-SEG-1', request: 'r1' });
  const ok = desk.evaluateRange('G-101', 1, 60);
  const v1 = segmentDecision(desk, { range: { start: 1, end: 60 }, outcome: 'released',
    fingerprint: ok.fingerprint, expectedVersion: 0, request: 'sd1' });
  rangeShip(desk, { reference: 'SH-0401', ranges: [{ start: 1, end: 40 }],
    segmentDecision: 1, fingerprint: v1.fingerprint, request: 's1' });
  const tampered = JSON.parse(readFileSync(file, 'utf8'));
  tampered.batches['G-101'].movements[0].ranges = [{ start: 40, end: 70 }];
  tampered.batches['G-101'].movements[0].quantity = 31;
  writeFileSync(file, JSON.stringify(tampered));
  assert.throws(() => new Register(file), { code: 'snapshot' });
});

test('同一办理流水重放返回原结果且不重复记账', t => {
  const { desk } = fixture(t);
  const first = coverage(desk, { start: 1, end: 30 }, 'cv-idem');
  const replay = desk.recordCoverage('G-101', { actor: 'sheng', request: 'cv-idem',
    range: { start: 1, end: 30 }, note: '生产员指认连续覆盖' });
  assert.equal(replay.replayed, true);
  assert.deepEqual(replay, { ...first, revision: replay.revision, replayed: true });
  assert.equal(desk.segmentBoard('G-101').coverage.length, 1);
});
