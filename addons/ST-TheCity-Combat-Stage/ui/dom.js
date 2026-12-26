const icons = {
    film: 'M3 4H21V20H3ZM7 4V20M17 4V20M3 9H7M3 15H7M17 9H21M17 15H21M7 12H17',
    import: 'M4 15V20H20V15M12 16V3M7 8L12 3L17 8',
    export: 'M4 15V20H20V15M12 3V16M7 11L12 16L17 11',
    mini: 'M3 4H21V20H3ZM11 12H18V17H11Z',
    close: 'M5 5L19 19M19 5L5 19',
    save: 'M4 3H17L21 7V21H4ZM8 3V10H16V3M8 21V15H16V21',
    refresh: 'M20 10A8 8 0 0 0 6 6L3 9M3 4V9H8M4 14A8 8 0 0 0 18 18L21 15M21 20V15H16',
    replay: 'M3 10A9 9 0 1 1 5 18M3 4V10H9M11 9L15 12L11 15Z',
    play: 'M7 4L20 12L7 20Z', pause: 'M8 5V19M16 5V19',
    star: 'M10 3L12.5 10L19 12L12.5 14L10 21L7.5 14L1 12L7.5 10ZM19 2V8M16 5H22M20 16V20M18 18H22',
    photo: 'M3 4H21V20H3ZM3 17L9 11L13 15L16 12L21 17M15 8A1.5 1.5 0 1 0 18 8A1.5 1.5 0 1 0 15 8',
    role: 'M7 7A5 5 0 1 0 17 7A5 5 0 1 0 7 7M3 21Q3 14 12 14T21 21Z',
    add: 'M12 4V20M4 12H20', left: 'M14 5L7 12L14 19', right: 'M10 5L17 12L10 19',
    trash: 'M3 5H21M9 5V2H15V5M5 5L6 21H18L19 5M10 9V17M14 9V17',
};

export function icon(name) {
    const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    const path = document.createElementNS(svg.namespaceURI, 'path');
    svg.setAttribute('viewBox', '0 0 24 24');
    svg.setAttribute('fill', name === 'play' ? 'currentColor' : 'none');
    svg.setAttribute('aria-hidden', 'true');
    path.setAttribute('d', icons[name]);
    path.setAttribute('stroke', 'currentColor');
    path.setAttribute('stroke-linecap', 'round');
    path.setAttribute('stroke-linejoin', 'round');
    path.setAttribute('stroke-width', name === 'pause' ? 4 : 1.7);
    svg.append(path);
    return svg;
}

export function el(tag, text, cls) {
    const node = document.createElement(tag);
    if (text != null) node.textContent = text;
    if (cls) node.className = cls;
    return node;
}

export function options(node, pairs, selected) {
    node.replaceChildren(...pairs.map(([value, title]) => new Option(title, value)));
    if (selected != null) node.value = selected;
}

export function pressed(button, active) {
    button.setAttribute('aria-pressed', String(active));
}

export function dragWindow(dialog, grip) {
    let start;
    const clamp = (v, max) => Math.max(0, Math.min(v, max));
    const position = (x, y) => {
        dialog.style.inset = clamp(y, innerHeight-dialog.offsetHeight) + 'px auto auto ' +
            clamp(x, innerWidth-dialog.offsetWidth) + 'px';
    };
    grip.onpointerdown = e => {
        if (!dialog.classList.contains('mini') || e.button !== 0) return;
        start = { x: e.clientX-dialog.offsetLeft, y: e.clientY-dialog.offsetTop };
        grip.setPointerCapture(e.pointerId);
    };
    grip.onpointermove = e => {
        if (start && grip.hasPointerCapture(e.pointerId)) position(e.clientX-start.x, e.clientY-start.y);
    };
    grip.onlostpointercapture = () => { start = null; };
    return () => {
        if (dialog.open && dialog.style.inset && dialog.classList.contains('mini')) position(dialog.offsetLeft, dialog.offsetTop);
    };
}
