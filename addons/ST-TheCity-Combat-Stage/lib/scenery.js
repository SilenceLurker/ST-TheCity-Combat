// Original fallback scenery. Draw once at stage resolution and reuse the raster.
export const W = 1280, H = 720;

function line(c, color, width, ...points) {
    c.strokeStyle = color;
    c.lineWidth = width;
    c.beginPath();
    c.moveTo(points[0], points[1]);
    for (let i = 2; i < points.length; i += 2) c.lineTo(points[i], points[i+1]);
    c.stroke();
}

function polygon(c, fill, ...points) {
    c.fillStyle = fill;
    c.beginPath();
    c.moveTo(points[0], points[1]);
    for (let i = 2; i < points.length; i += 2) c.lineTo(points[i], points[i+1]);
    c.closePath();
    c.fill();
}

export function backdrop() {
    const canvas = document.createElement('canvas');
    canvas.width = W;
    canvas.height = H;
    const c = canvas.getContext('2d');
    let seed = 834;
    const random = () => ((seed = Math.imul(16807, seed) >>> 0) / 4294967296);
    const sky = c.createLinearGradient(0, 0, 0, 560);
    for (const [t, color] of [[0, '#171b2a'], [.38, '#774552'], [.74, '#e27d60'], [1, '#ffc176']]) sky.addColorStop(t, color);
    c.fillStyle = sky;
    c.fillRect(0, 0, W, H);
    const halo = c.createRadialGradient(696, 286, 30, 696, 286, 370);
    halo.addColorStop(0, '#ffb774c0');
    halo.addColorStop(1, '#ff956200');
    c.fillStyle = halo;
    c.fillRect(0, 0, W, 580);
    c.fillStyle = '#ffda9c';
    c.beginPath();
    c.arc(696, 286, 108, 0, Math.PI * 2);
    c.fill();
    for (let i = 0; i < 95; i++) {
        const x = random() * 1500, y = 50 + random() * 330;
        polygon(c, i % 3 ? '#3728361d' : '#ffa26820', x-300, y+10, x, y, x+56, y+random()*12, x-42, y+9);
    }
    for (let i = 0; i < 4; i++) {
        const color = ['#ac6060', '#744353', '#462e40', '#241f2c'][i];
        for (let x = -50; x < W;) {
            const width = Math.floor(20 + random() * (28 + i * 13));
            const base = 370 + i * 53 - Math.pow(Math.abs(x - 635) / 650, 2) * (110 + 20 * i);
            const y = Math.floor(base - random() * (80 + i * 12));
            c.fillStyle = color;
            c.fillRect(x, y, width, H-y);
            c.fillRect(x+7, y-10, width*.6, 30);
            if (random() < .38) {
                c.fillRect(x+width*.5, y-38, 2, 42);
                c.fillRect(x+width*.35, y-18, width*.3, 40);
            }
            for (let a = x+5; a < x+width-4; a += 9) {
                for (let b = y+7; b < 533; b += 12) {
                    if (random() > .22) continue;
                    c.fillStyle = random() < .25 ? '#ffbb70a1' : '#ffca713c';
                    c.fillRect(a, b, 4, random() > .6 ? 6 : 3);
                }
            }
            x += width + Math.floor(random() * 7);
        }
    }
    // Elevated track and two opposing steel pylons frame the actors.
    for (const side of [1, -1]) {
        c.save();
        if (side < 0) { c.translate(W, -38); c.scale(-1, 1); }
        for (const x of [76, 154]) line(c, '#201d2a', 14, x, 590, x, 92);
        for (let y = 104; y < 555; y += 76) {
            line(c, '#201d2a', 6, 84, y, 148, y+70, 84, y+70, 148, y);
        }
        line(c, '#201d2a', 13, 22, 117, 229, 117);
        line(c, '#201d2a', 5, 22, 92, 229, 92);
        for (let k = 0; k < 4; k++) {
            c.strokeStyle = '#1d1b28';
            c.lineWidth = k ? 2 : 4;
            c.beginPath();
            c.moveTo(42+k*22, 105+k);
            c.quadraticCurveTo(286, 245+k*17, 635+k*58, -10);
            c.stroke();
        }
        c.fillStyle = '#ff9260';
        c.fillRect(95, 85, 10, 4);
        c.restore();
    }
    c.fillStyle = '#151724';
    c.fillRect(0, 496, W, 17);
    for (let x = 0; x < W; x += 72) c.fillRect(x, 486, 5, 95);
    const floor = c.createLinearGradient(0, 526, 0, H);
    floor.addColorStop(0, '#633f44');
    floor.addColorStop(.33, '#302430');
    floor.addColorStop(1, '#12141e');
    c.fillStyle = floor;
    c.fillRect(0, 526, W, 194);
    for (let x = -700; x < W+700; x += 190) {
        line(c, '#191623a6', 3, W/2+(x-W/2)*.25, 528, x, H);
    }
    for (const y of [534, 556, 600, 686]) line(c, '#ed9e6729', 2, 0, y, W, y);
    line(c, '#d98b55a1', 2, 0, 526, W, 526);
    for (let i = 0; i < 270; i++) {
        c.fillStyle = i % 3 ? '#f8ab6721' : '#ffcb8655';
        c.fillRect(random()*W, random()*615, random()*4, 2);
    }
    const vignette = c.createRadialGradient(W/2, 390, 200, W/2, 390, 750);
    vignette.addColorStop(0, '#14101d00');
    vignette.addColorStop(1, '#080b14c9');
    c.fillStyle = vignette;
    c.fillRect(0, 0, W, H);
    return canvas;
}

export function platform(c, x, y, width, enemy) {
    c.save();
    c.translate(x, y);
    if (enemy) c.scale(-1, 1);
    const half = width / 2;
    polygon(c, '#372937', -half, -15, half - 22, -15, half, 14, -half, 14);
    polygon(c, '#141521', -half, 14, half, 14, half - 14, 38, -half, 38);
    line(c, '#dca270', 3, -half, 14, half, 14);
    for (let i = -half + 15; i < half - 40; i += 58) {
        line(c, '#59414b', 4, i, 17, i+28, 35, i+56, 17);
    }
    for (const dx of [-half + 35, half - 70]) {
        c.fillStyle = '#181825';
        c.fillRect(dx, 38, 15, 110);
        line(c, '#261e2e', 8, dx+7, 103, dx + (dx < 0 ? 65 : -51), 39);
    }
    c.restore();
}

// A neutral paper stand-in for an unbound combatant, scaled around the feet.
export function standIn(c, x, y, height, enemy, pose) {
    const accent = enemy ? '#ff926c' : '#8ed9cf';
    c.save();
    c.translate(x, y);
    c.scale((enemy ? -1 : 1) * height / 260, height / 260);
    const lean = pose === 'attack' ? .15 : pose === 'hurt' ? -.15 : pose === 'stagger' ? .06 : 0;
    c.rotate(lean);
    polygon(c, '#0d111c', -32, 0, -22, -99, 16, -99, 40, 0, 15, 0, 0, -62, -11, 0);
    polygon(c, '#141622', -26, -213, 27, -210, 35, -151, 50, -57, 2, -82, -69, -47, -37, -148, -48, -163);
    polygon(c, '#363343', -26, -212, 25, -210, 19, -179, 1, -111, -10, -174);
    polygon(c, '#171825', -20, -216, -18, -244, 0, -260, 25, -251, 27, -225, 14, -206);
    polygon(c, '#c3aa94', 6, -237, 29, -242, 24, -217, 16, -212);
    line(c, accent, 4, 8, -232, 28, -235);
    polygon(c, accent, -32, -216, 24, -209, 10, -196, -48, -209, -82, -190, -96, -195);
    line(c, accent, 3, -49, -160, -27, -145, -55, -62);
    const reach = pose === 'attack' ? 45 : 0;
    line(c, '#141622', 23, 20, -199, 37, -139, 45+reach, -122);
    line(c, '#766679', 9, 31+reach, -108, 55+reach, -142);
    line(c, '#fae1ba', 5, 55+reach, -142, (pose === 'guard' ? 65 : 132)+reach, -230);
    c.restore();
}
