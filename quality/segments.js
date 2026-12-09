import { createHash } from 'node:crypto';
import {
  obligations, getCheck, ensure, text, amount, identifier,
  normalizeSerialRange, rangeCount, rangeText, rangesOverlap, overlapRange, mergeRanges,
} from './catalog.js';
import { currentReport, reportReference, locateReport, resultOf } from './reports.js';

// 编号段业务：同一成衣批按合成连续编号划分箱段；检测覆盖、分段处置、返工与交接
// 都以闭区间 [start,end]（批内整数序号）为最小单位，任何编号最多属于一张交接单。

function hashEvidence(parts) {
  return createHash('sha256').update(JSON.stringify(parts)).digest('hex');
}

// 某编号段应检的全部项目；成衣项目可带段内报告，物料项目沿用批号当前报告。
function requirementsFor(batch, range) {
  return obligations(batch).map(need =>
    need.target === 'garment' && range ? { ...need, range } : need);
}

// 段内优先采用精确编号段报告；没有段报告时回退到整批当前报告（兼容基线档案）。
function reportForNeed(data, need) {
  if (need.range) {
    const scoped = currentReport(data, need);
    if (scoped) return scoped;
    return currentReport(data, { ...need, range: null });
  }
  return currentReport(data, need);
}

export function evaluateRange(data, batch, rangeInput) {
  const range = normalizeSerialRange(rangeInput, batch, '核验编号段');
  const items = requirementsFor(batch, range).map(need => {
    const report = reportForNeed(data, need);
    const result = report ? resultOf(report) : 'missing';
    return { ...need, title: getCheck(need.code).title, result,
      report: report ? structuredClone(report) : null };
  });
  const failed = items.filter(item => item.result === 'failed');
  const missing = items.filter(item => item.result === 'missing');
  const fingerprint = segmentFingerprint(data, batch, [range]);
  return {
    batch: batch.id, range, count: rangeCount(range), items,
    failed: failed.length, missing: missing.length,
    result: failed.length ? 'failed' : missing.length ? 'incomplete' : 'passed',
    fingerprint,
  };
}

// 分段处置单指纹覆盖其全部编号段上的证据引用（含段报告版本）。
export function segmentFingerprint(data, batch, ranges) {
  const parts = ranges.map(range => requirementsFor(batch, range).map(need => {
    const report = reportForNeed(data, need);
    return {
      role: need.role, target: need.target, lot: need.lot, code: need.code,
      range: need.range ?? null, report: reportReference(report),
    };
  }));
  return hashEvidence(parts);
}

export function coverageCovers(coverage, range) {
  return coverage.some(record => {
    const hit = overlapRange(record.range, range);
    return hit && hit.start === range.start && hit.end === range.end;
  });
}

export function shippedRanges(batch) {
  return batch.movements.flatMap(move => Array.isArray(move.ranges) ? move.ranges : []);
}

// 返回与目标段重叠的已交接区间及交接单；整批范围内任何编号都不得二次交接。
export function findHandoverOverlap(batch, range, exceptReference = null) {
  for (const move of batch.movements) {
    if (move.reference === exceptReference || !Array.isArray(move.ranges)) continue;
    for (const occupied of move.ranges) {
      const hit = overlapRange(occupied, range);
      if (hit) return { reference: move.reference, destination: move.destination, range: hit };
    }
  }
  return null;
}

export function occupiedIntervals(batch) {
  const byReference = new Map();
  for (const move of batch.movements) {
    if (!Array.isArray(move.ranges)) continue;
    for (const range of move.ranges) {
      if (!byReference.has(move.reference)) {
        byReference.set(move.reference, { reference: move.reference, destination: move.destination, ranges: [] });
      }
      byReference.get(move.reference).ranges.push({ ...range });
    }
  }
  return mergeRanges(shippedRanges(batch)).map(range => ({
    ...range, count: rangeCount(range),
    references: [...byReference.values()].filter(row =>
      row.ranges.some(item => rangesOverlap(item, range))).map(row => row.reference),
  }));
}

export function registerCoverage(data, batch, body, time) {
  const range = normalizeSerialRange(body.range, batch, '覆盖编号段');
  const note = text(body.note || '生产员指认实际检测覆盖的连续编号范围', '覆盖说明', 240);
  const record = { version: batch.coverage.length + 1, range, count: rangeCount(range),
    actor: body.actor, timestamp: time, note };
  batch.coverage.push(record);
  return record;
}

export function registerSegmentDecision(data, batch, body, time) {
  const expectedVersion = amount(body.expectedVersion, '当前分段处置单编号', 0, 10000);
  const latest = batch.segmentDecisions.at(-1) ?? null;
  ensure((latest?.version ?? 0) === expectedVersion, 'decision-changed', '分段处置单已有新版', 409);
  const range = normalizeSerialRange(body.range, batch, '处置编号段');
  ensure(coverageCovers(batch.coverage, range), 'coverage',
    '该编号段没有实际检测覆盖记录，不能办理分段处置', 409);
  const handed = findHandoverOverlap(batch, range);
  ensure(!handed, 'range-handed',
    handed
      ? '编号段 ' + rangeText(handed.range) + ' 已在交接单 ' + handed.reference +
        ' 中交接，本次新签范围必须避开已交接编号'
      : '编号段已在历史交接中', 409, handed ? { overlap: handed } : undefined);
  const evaluation = evaluateRange(data, batch, range);
  const fingerprint = segmentFingerprint(data, batch, [range]);
  ensure(typeof body.fingerprint === 'string' && body.fingerprint === fingerprint,
    'evidence-changed', '分段检测证据已变动，请重新核验后再签发', 409, { fingerprint });
  ensure(['released', 'held'].includes(body.outcome), 'outcome', '处置类别不合法');
  const note = text(body.note, '处置说明', 240);
  if (body.outcome === 'released') {
    ensure(evaluation.result === 'passed', 'not-passed',
      '该编号段仍有未完成或不合格项目，不能分段放行', 409,
      { result: evaluation.result, failed: evaluation.failed, missing: evaluation.missing });
  }
  ensure(!latest || latest.fingerprint !== fingerprint || latest.outcome !== body.outcome,
    'same-decision', '该编号段相同依据已有正式分段处置', 409);
  const decision = {
    version: expectedVersion + 1, kind: 'segment', outcome: body.outcome,
    actor: body.actor, timestamp: time, note, fingerprint, ranges: [range],
    evidence: evaluation.items.map(({ role, target, lot, code, result, range: itemRange, report }) => ({
      role, target, lot, code, result, range: itemRange ?? null,
      reference: reportReference(report),
    })),
  };
  batch.segmentDecisions.push(decision);
  return decision;
}

export function segmentCertificate(data, batch, version) {
  const selected = amount(version, '分段处置版本', 1, 10000);
  const decision = batch.segmentDecisions.find(item => item.version === selected);
  ensure(decision, 'segment-certificate', '分段处置凭证不存在', 404);
  const evidence = decision.evidence.map(item => ({
    ...item, report: item.reference ? locateReport(data, item.reference) : null,
  }));
  return { batch: batch.id, manufactured: batch.manufactured, ...decision, evidence };
}

export function registerRework(data, batch, body, time) {
  const id = identifier(body.id, '返工单');
  ensure(!batch.reworks.some(item => item.id === id), 'rework-exists', '返工单号已登记', 409);
  const range = normalizeSerialRange(body.range, batch, '返工编号段');
  const note = text(body.note, '返工说明', 240);
  const hold = batch.segmentDecisions
    .filter(decision => decision.outcome === 'held' &&
      decision.ranges.some(item => rangesOverlap(item, range)))
    .at(-1) ?? null;
  const record = { id, range, count: rangeCount(range), actor: body.actor, timestamp: time,
    note, holdVersion: hold?.version ?? null };
  batch.reworks.push(record);
  return record;
}

// 当前仍可作为交接依据的分段放行：已签发且其冻结指纹与当前证据一致（未被新报告推翻）。
export function currentSegmentReleases(data, batch) {
  return batch.segmentDecisions
    .filter(decision => decision.outcome === 'released')
    .map(decision => {
      const current = segmentFingerprint(data, batch, decision.ranges);
      return { ...decision, currentFingerprint: current, eligible: current === decision.fingerprint };
    })
    .filter(decision => decision.eligible);
}

export function segmentBoard(data, batch) {
  const rangeReports = Object.values(data.reports).flat()
    .filter(report => report.range && report.target === 'garment' && report.lot === batch.id)
    .map(report => ({ ...report, title: getCheck(report.code).title, result: resultOf(report) }))
    .sort((a, b) => a.code.localeCompare(b.code) || a.range.start - b.range.start || a.revision - b.revision);
  return {
    batch: batch.id, quantity: batch.quantity,
    coverage: batch.coverage,
    decisions: batch.segmentDecisions,
    reworks: batch.reworks,
    rangeReports,
    occupancy: occupiedIntervals(batch),
    releases: currentSegmentReleases(data, batch).map(decision => ({
      version: decision.version, fingerprint: decision.fingerprint, ranges: decision.ranges,
      note: decision.note, timestamp: decision.timestamp,
    })),
  };
}
