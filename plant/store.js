import { mkdirSync, readFileSync, writeFileSync, renameSync, rmSync } from 'node:fs';
import { dirname } from 'node:path';
import { randomUUID } from 'node:crypto';
import { ensure, identifier, normalizeSerialRange, rangeCount, rangesOverlap } from '../quality/catalog.js';
import { locateReport } from '../quality/reports.js';

export function empty() {
  return { schema: 1, revision: 0, batches: {}, reports: {}, receipts: {} };
}

export function validateSnapshot(data) {
  ensure(data && data.schema === 1 && Number.isSafeInteger(data.revision) && data.revision >= 0,
    'snapshot', '档案版本不合法', 500);
  ensure(data.batches && data.reports && data.receipts, 'snapshot', '档案缺少栏目', 500);
  const shipmentIds = new Set();
  for (const [id, batch] of Object.entries(data.batches)) {
    ensure(batch.id === id && Number.isSafeInteger(batch.quantity) && batch.quantity > 0,
      'snapshot', '成衣批档案无效', 500);
    batch.coverage ??= [];
    batch.segmentDecisions ??= [];
    batch.reworks ??= [];
    let number = 0;
    for (const decision of batch.decisions) {
      ensure(decision.version === ++number, 'snapshot', '处置单次序不合法', 500);
      for (const item of decision.requirements) {
        if (item.reference) locateReport(data, item.reference);
      }
    }
    let segmentNumber = 0;
    for (const decision of batch.segmentDecisions) {
      ensure(decision.version === ++segmentNumber, 'snapshot', '分段处置单次序不合法', 500);
      ensure(['released', 'held'].includes(decision.outcome), 'snapshot', '分段处置类别无效', 500);
      ensure(Array.isArray(decision.ranges) && decision.ranges.length > 0,
        'snapshot', '分段处置缺少编号段', 500);
      for (const range of decision.ranges) normalizeSerialRange(range, batch, '分段处置编号段');
      for (const item of decision.evidence ?? []) {
        if (item.reference) locateReport(data, item.reference);
      }
    }
    const reworkIds = new Set();
    for (const rework of batch.reworks) {
      ensure(typeof rework.id === 'string' && !reworkIds.has(rework.id), 'snapshot', '返工单编号重复', 500);
      reworkIds.add(rework.id);
      normalizeSerialRange(rework.range, batch, '返工编号段');
    }
    for (const coverage of batch.coverage) {
      normalizeSerialRange(coverage.range, batch, '覆盖编号段');
    }
    let dispatched = 0;
    const occupied = [];
    for (const shipment of batch.movements) {
      ensure(!shipmentIds.has(shipment.reference), 'snapshot', '交接单重复', 500);
      shipmentIds.add(shipment.reference);
      ensure(Number.isSafeInteger(shipment.quantity) && shipment.quantity > 0,
        'snapshot', '出货量无效', 500);
      if (Array.isArray(shipment.ranges)) {
        // 编号段交接：数量等于段内件数，段必须出自原分段放行单，且编号全局不重复交接。
        let counted = 0;
        for (const rawRange of shipment.ranges) {
          const range = normalizeSerialRange(rawRange, batch, '交接编号段');
          counted += rangeCount(range);
          for (const prior of occupied) {
            ensure(!rangesOverlap(prior, range), 'snapshot', '同一成衣编号进入两张交接单', 500);
          }
          occupied.push(range);
        }
        ensure(counted === shipment.quantity, 'snapshot', '交接数量与编号段件数不符', 500);
        const decision = batch.segmentDecisions.find(item => item.version === shipment.segmentDecision);
        ensure(decision?.outcome === 'released' && decision.fingerprint === shipment.segmentFingerprint,
          'snapshot', '编号段交接缺少原分段放行依据', 500);
        for (const range of shipment.ranges) {
          ensure(decision.ranges.some(scope => scope.start <= range.start && range.end <= scope.end),
            'snapshot', '交接编号段超出放行范围', 500);
        }
      } else {
        const decision = batch.decisions.find(item => item.version === shipment.decision);
        ensure(decision?.outcome === 'released' && decision.fingerprint === shipment.fingerprint,
          'snapshot', '交接单缺少原放行依据', 500);
      }
      dispatched += shipment.quantity;
    }
    ensure(dispatched <= batch.quantity, 'snapshot', '出货超量', 500);
  }
  for (const rows of Object.values(data.reports)) {
    ensure(Array.isArray(rows) && rows.length > 0, 'snapshot', '报告历史为空', 500);
    for (let i = 1; i < rows.length; i++) {
      ensure(rows[i - 1].revision < rows[i].revision, 'snapshot', '报告历史顺序不合法', 500);
    }
  }
  for (const entry of Object.values(data.receipts)) {
    ensure(entry.revision <= data.revision && Number.isSafeInteger(entry.revision),
      'snapshot', '办理回执无效', 500);
  }
}

export function saveSnapshot(path, value) {
  mkdirSync(dirname(path), { recursive: true });
  const temporary = path + '.' + randomUUID() + '.tmp';
  try {
    writeFileSync(temporary, JSON.stringify(value) + '\n', { flag: 'wx', mode: 0o600, flush: true });
    renameSync(temporary, path);
  } catch (error) {
    rmSync(temporary, { force: true });
    throw error;
  }
}

function canonical(value) {
  if (Array.isArray(value)) return value.map(canonical);
  if (!value || typeof value !== 'object') return value;
  return Object.fromEntries(Object.keys(value).sort().map(key => [key, canonical(value[key])]));
}

export class Register {
  #state;
  constructor(path, initial = empty, save = saveSnapshot) {
    this.path = path;
    this.save = save;
    try {
      this.#state = JSON.parse(readFileSync(path, 'utf8'));
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
      this.#state = initial();
      validateSnapshot(this.#state);
      save(path, this.#state);
    }
    validateSnapshot(this.#state);
  }

  read(project) {
    return structuredClone(project(this.#state));
  }

  commit(actor, request, operation, fields, change) {
    const key = identifier(actor, '办理者') + '/' + identifier(request, '办理流水');
    const signature = JSON.stringify(canonical([operation, fields]));
    const previous = this.#state.receipts[key];
    if (previous) {
      ensure(previous.signature === signature, 'request-conflict', '该流水已对应另一项办理', 409);
      return structuredClone({ ...previous.result, revision: previous.revision, replayed: true });
    }
    const next = structuredClone(this.#state);
    const result = structuredClone(change(next));
    next.revision++;
    next.receipts[key] = { signature, revision: next.revision, result };
    validateSnapshot(next);
    this.save(this.path, next);
    this.#state = next;
    return structuredClone({ ...result, revision: next.revision, replayed: false });
  }
}
