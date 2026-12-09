import { ensure, amount, identifier, text, normalizeSerialRange, rangeCount, rangeText } from '../quality/catalog.js';
import { inspectEvidence, releaseStatus } from '../quality/review.js';
import {
  evaluateRange, segmentFingerprint, findHandoverOverlap, occupiedIntervals,
  currentSegmentReleases,
} from '../quality/segments.js';

export function stock(batch) {
  const shipped = batch.movements.reduce((sum, move) => sum + move.quantity, 0);
  return { initial: batch.quantity, shipped, remaining: batch.quantity - shipped };
}

function assertReferenceFree(data, reference) {
  ensure(!Object.values(data.batches).some(lot => lot.movements.some(move => move.reference === reference)),
    'duplicate-shipment', '交接单已用于出货', 409);
}

export function dispatch(data, batch, body, timestamp) {
  const quantity = amount(body.quantity, '出库数量');
  const expected = amount(body.expectedRemaining, '可用库存', 0);
  const destination = text(body.destination, '交接方', 100);
  const reference = identifier(body.reference, '交接单');
  assertReferenceFree(data, reference);
  const current = stock(batch);
  ensure(expected === current.remaining, 'stock-changed', '库存已变动，请重新查看',
    409, current);
  ensure(quantity <= current.remaining, 'insufficient', '库存不足', 409, current);
  const inspection = inspectEvidence(data, batch);
  const release = releaseStatus(data, batch, inspection);
  ensure(release.eligible, 'not-released', '当前证据或处置不允许出库', 409, { status: release.status });
  ensure(body.decision === release.decision.version && body.fingerprint === inspection.fingerprint,
    'release-moved', '当前放行凭证已变动', 409);
  const move = {
    reference, destination, quantity, timestamp, actor: body.actor,
    decision: release.decision.version, fingerprint: inspection.fingerprint,
  };
  batch.movements.push(move);
  return { batch: batch.id, move, stock: stock(batch) };
}

// 编号段交接：数量由编号段件数推导；每段必须落在所依据分段放行单范围内，
// 且与本批全部历史交接编号互不相交——一件成衣只能进入一张交接单。
export function dispatchRange(data, batch, body, timestamp) {
  const rawRanges = Array.isArray(body.ranges) ? body.ranges : [body.range];
  ensure(rawRanges.length > 0, 'range', '请提供交接编号段', 400);
  const ranges = rawRanges.map(range => normalizeSerialRange(range, batch, '交接编号段'));
  for (let i = 0; i < ranges.length; i++) {
    for (let j = i + 1; j < ranges.length; j++) {
      ensure(!(ranges[i].start <= ranges[j].end && ranges[j].start <= ranges[i].end),
        'range', '同一次交接的编号段互相重叠', 409);
    }
  }
  const count = ranges.reduce((sum, range) => sum + rangeCount(range), 0);
  if (body.quantity !== undefined && body.quantity !== null) {
    ensure(Number.isSafeInteger(body.quantity) && body.quantity === count,
      'quantity', '交接数量必须等于编号段内件数（' + count + '）', 409);
  }
  const expected = body.expectedRemaining === undefined ? null
    : amount(body.expectedRemaining, '可用库存', 0);
  const destination = text(body.destination, '交接方', 100);
  const reference = identifier(body.reference, '交接单');
  assertReferenceFree(data, reference);
  const current = stock(batch);
  if (expected !== null) ensure(expected === current.remaining, 'stock-changed', '库存已变动，请重新查看',
    409, current);
  ensure(count <= current.remaining, 'insufficient', '编号段超出当前在库数量', 409, current);

  const decisionVersion = amount(body.segmentDecision, '分段放行单', 1, 10000);
  const decision = batch.segmentDecisions.find(item => item.version === decisionVersion);
  ensure(decision && decision.outcome === 'released', 'not-released',
    '所选分段处置单不是有效放行', 409);
  ensure(typeof body.segmentFingerprint === 'string' && body.segmentFingerprint === decision.fingerprint,
    'release-moved', '分段放行凭证已变动，请重新选择依据', 409);
  const liveFingerprint = segmentFingerprint(data, batch, decision.ranges);
  ensure(liveFingerprint === decision.fingerprint, 'release-moved',
    '分段证据已有新报告，原放行依据需重新核验', 409);
  for (const range of ranges) {
    const inside = decision.ranges.some(scope =>
      scope.start <= range.start && range.end <= scope.end);
    ensure(inside, 'range-out-of-scope',
      '交接段 ' + rangeText(range) + ' 不在分段放行 v' + decision.version + ' 范围 ' +
      decision.ranges.map(rangeText).join(',') + ' 内', 409);
    const handed = findHandoverOverlap(batch, range);
    ensure(!handed, 'range-overlap',
      handed
        ? '编号 ' + rangeText(handed.range) + ' 已由交接单 ' + handed.reference + ' 交接，不能重复计入'
        : '编号段与历史交接重叠', 409, handed ? { overlap: handed } : undefined);
  }
  const move = {
    reference, destination, quantity: count, timestamp, actor: body.actor,
    segmentDecision: decision.version, segmentFingerprint: decision.fingerprint, ranges,
  };
  batch.movements.push(move);
  return { batch: batch.id, move, stock: stock(batch), occupancy: occupiedIntervals(batch) };
}

export function shippingHistory(batch) {
  return batch.movements.slice().reverse();
}

export function inventorySnapshot(data, batch) {
  const inspection = inspectEvidence(data, batch);
  const review = releaseStatus(data, batch, inspection);
  const quantities = stock(batch);
  const occupied = occupiedIntervals(batch);
  const rangeShipped = occupied.reduce((sum, item) => sum + item.count, 0);
  return {
    batch: batch.id, ...quantities, decision: review.decision?.version ?? 0,
    release: review.status, fingerprint: inspection.fingerprint,
    available: review.eligible ? quantities.remaining : 0,
    shipments: shippingHistory(batch),
    serialMode: batch.segmentDecisions.length > 0 || batch.coverage.length > 0,
    rangeShipped, rangeRemaining: batch.quantity - rangeShipped,
    occupied, segmentReleases: currentSegmentReleases(data, batch),
  };
}

// 供工作台在不提交处置时即时核验某个编号段。
export function evaluateSegment(data, batch, start, end) {
  const range = normalizeSerialRange({ start, end }, batch, '核验编号段');
  return evaluateRange(data, batch, range);
}
