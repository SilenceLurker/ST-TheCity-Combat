export const POSES = Object.freeze({
    portrait: '立绘', idle: '待机', attack: '出招', guard: '防守', hurt: '受击',
    stagger: '混乱', defeat: '倒下', victory: '胜利', background: '背景',
});
export const LOOPS = ['idle', 'background', 'portrait'];

export function uid() {
    return Array.from(crypto.getRandomValues(new Uint8Array(10)), n => n.toString(16).padStart(2, '0')).join('');
}

export function check(condition, message) {
    if (!condition) throw new Error(message);
}

export function integer(value, label, min, max) {
    if (typeof value === 'string' && /^-?\d+$/.test(value.trim())) value = Number(value);
    check(Number.isSafeInteger(value) && value >= min && value <= max,
        label + '需要是 ' + min + ' 到 ' + max + ' 之间的整数');
    return value;
}

export function line(value, label, max = 64, required = true) {
    check(typeof value === 'string', label + '需要是文本');
    const s = value.trim();
    check(!required || s, '请填写' + label);
    check(s.length <= max && !/[\u0000-\u001f\u007f]/.test(s), label + '过长或含控制字符');
    return s;
}

export function safeId(value) {
    check(typeof value === 'string' && /^[a-f0-9]{20}$/.test(value), '工程编号无效');
    return value;
}

export function choice(value, choices, label) {
    check(choices.includes(value), label + '不在可用范围内');
    return value;
}

export function aborted(signal) {
    if (signal?.aborted) throw signal.reason || new DOMException('操作已取消', 'AbortError');
}

export function download(blob, name) {
    const link = document.createElement('a');
    const url = URL.createObjectURL(blob);
    link.href = url;
    link.download = name.replace(/[\\/:*?"<>|\u0000-\u001f]/g, '_');
    link.click();
    setTimeout(() => URL.revokeObjectURL(url), 10000);
}

export function saveJson(data, name) {
    download(new Blob([JSON.stringify(data, null, 2)], { type: 'application/json' }), name + '.json');
}
