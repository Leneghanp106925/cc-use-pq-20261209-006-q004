import { el, field, input, panel, select, submit, errorBox } from './widgets.js';

export function rangeTextOf(ranges) {
  return Array.isArray(ranges) ? ranges.map(range => range.start + '–' + range.end).join('、') : '—';
}

// 分段编号交接表单：仅在该批存在当前可依据的分段放行时由 stock 视图动态加载，
// 使“进入库存 → 交接表可操作”的关键脚本保持在 13 KiB 预算内。
export function segmentHandover(context, record) {
  const releases = record.segmentReleases ?? [];
  const basis = new Map(releases.map(item => [String(item.version), item]));
  const basisSelect = select('分段放行依据', releases.map(item => ({
    value: String(item.version),
    label: '分段处置 v' + item.version + ' · ' + rangeTextOf(item.ranges) + ' · ' + item.note,
  })), releases.length ? String(releases[0].version) : '');
  const segRef = input('分段交接凭证号', { maxlength: 64, placeholder: '例如 SH-0401' });
  const segDest = input('分段接收单位', { maxlength: 100, placeholder: '模拟交接单位' });
  const rangeStart = input('分段起始编号', { type: 'number', min: 1, max: record.initial, value: 1 });
  const rangeEnd = input('分段结束编号', { type: 'number', min: 1, max: record.initial, value: record.initial });
  const output = errorBox();
  const send = submit('办理分段交接', output, () => {
    const start = Number(rangeStart.value);
    const end = Number(rangeEnd.value);
    const version = Number(basisSelect.value);
    const chosen = basis.get(String(version));
    return [
      '/api/batches/' + encodeURIComponent(record.batch) + '/ship',
      { actor: 'lin', reference: segRef.value, destination: segDest.value,
        ranges: [{ start, end }], quantity: Number.isInteger(start) && Number.isInteger(end) ? end - start + 1 : 0,
        expectedRemaining: record.remaining,
        segmentDecision: version, segmentFingerprint: chosen?.fingerprint ?? '' },
      () => context.current() && context.refresh(),
    ];
  });
  if (!releases.length) send.disabled = true;
  return panel('分段编号交接（一件成衣只进一张交接单）',
    el('p', {}, '林工 · 仓储 · 按合成连续编号段办理；系统校验编号段属于当前分段放行且与历史交接不重叠。'),
    field('分段放行依据', basisSelect),
    field('交接凭证号', segRef), field('接收单位', segDest),
    el('div', { class: 'range-row' }, field('起始编号', rangeStart), field('结束编号', rangeEnd)),
    send, output,
    releases.length ? null : el('p', { class: 'problem' }, '当前没有可依据的分段放行，请先在分段检验台签发。'));
}
