// Optional original clockwork keeper and quay for offline acceptance. No model requests.
import { template, validateDraft } from '../lib/drafts.js';
import { LOOPS } from '../lib/common.js';
import { frameOrder, prepareClip } from '../lib/media.js';
import { fromBase64 } from '../lib/library.js';

const outline = '#111425', brass = '#d99846', light = '#ffe9a7';
const tau = Math.PI*2;

function poly(c, fill, path, stroke = outline, width = 2.5) {
    const shape = new Path2D(path);
    if (fill) { c.fillStyle = fill; c.fill(shape); }
    if (stroke) { c.strokeStyle = stroke; c.lineWidth = width; c.stroke(shape); }
}

function disc(c, x, y, r, fill, stroke = null, lineWidth = 1) {
    c.beginPath();
    c.arc(x, y, r, 0, tau);
    c.fillStyle = fill;
    c.fill();
    if (stroke) { c.strokeStyle = stroke; c.lineWidth = lineWidth; c.stroke(); }
}

function glow(c, x, y, size, tint) {
    const grad = c.createRadialGradient(x,y,0,x,y,size);
    grad.addColorStop(0,tint);
    grad.addColorStop(1,'#ffb45300');
    disc(c,x,y,size,grad);
}

function paint(w, h, draw) {
    const canvas = Object.assign(document.createElement('canvas'), { width:w, height:h });
    const ctx = canvas.getContext('2d');
    ctx.lineCap = ctx.lineJoin = 'round';
    draw(ctx);
    return canvas.toDataURL('image/png').split(',')[1];
}

function lamp(c, glowScale) {
    c.save();
    c.translate(0,-77);
    glow(c,1,0,55*glowScale,'#ffcc6680');
    poly(c,brass,'M-24 -17 L24 -17 L18 18 L-17 18Z');
    poly(c,'#fff3bc','M-16 -14 L6 -14 L6 13 L-11 13Z');
    poly(c,'#ffb94b','M10 -14 L20 -14 L15 13 L10 13Z');
    poly(c,'#3d2940','M-25 -16 L-14 -29 L9 -29 L25 -16Z');
    poly(c,brass,'M-17 -26 L-9 -32 L4 -32 L13 -26Z');
    disc(c,-3,-36,5,'#633c31',brass,2);
    poly(c,'#44334a','M-29 -20 L28 -20 L26 -15 L-28 -15Z');
    poly(c,'#b65f34','M-21 13 L19 13 L16 21 L-17 21Z');
    poly(c,'#ffd37f','M-7 -10 L2 -2 L-3 9 L-11 -1 Z',null);
    disc(c,-4,-1,3.7,'#fffde4');
    c.restore();
}

function arm(c, x, y, a, length, foreground = true) {
    c.save();
    c.translate(x,y);
    c.rotate(a);
    poly(c,foreground?'#244054':'#192739','M-7 0 L-9 18 L-7 26 L7 25 L7 0Z');
    poly(c,brass,'M-8 18 L7 18 L7 23 L-8 24Z');
    disc(c,0,27,6,'#694239',brass,1.5);
    poly(c,'#442f39','M-5 28L5 28L7 '+length+'L-6 '+length+'Z');
    disc(c,0,length,7,'#442b33',brass,2);
    c.restore();
}

function keeper(c, pose, i, n) {
    const t=i/n, phase=t*tau, k=i/Math.max(n-1,1);
    const hit = pose==='hurt'?Math.sin(Math.PI*k):0;
    const fall=pose==='defeat'?k*k:0;
    const daze=pose==='stagger'?1:0;
    const guard=pose==='guard'?Math.sin(Math.PI*k):0;
    const victory=pose==='victory'?Math.sin(Math.PI*k):0;
    const thrust=pose==='attack'?[0,-.15,-.36,.39,1,.77,.41,0][i]:0;
    const idle=pose==='idle'?1:0;
    const bob=idle*3*Math.sin(phase) + 12*hit + 7*guard + 18*daze + 28*fall;
    const cx=110+thrust*17-hit*18+fall*5;
    const cy=159+bob;
    const rotation=.24*thrust-.36*hit+.22*guard+.3*daze+.92*fall-.09*victory;
    // Brass boots stay planted while the knees, hips and torso move.
    for (const side of [-1,1]) {
        const footX=110+side*(24+guard*9+fall*13)+(side===1?thrust*23:0);
        const kneeX=footX+13+bob*.45;
        const kneeY=196+bob*.38;
        const path='M'+(cx+side*11)+' '+cy+'L'+kneeX+' '+kneeY+' L'+footX+' 233';
        poly(c,null,path,outline,20);
        poly(c,null,path,'#53404b',12);
        disc(c,kneeX,kneeY,8,'#303042',brass,2);
        c.save();
        c.translate(footX,231);
        poly(c,'#2a2230','M-9 -11 L10 -10 L12 -3 L23 2 L24 10 L-12 10Z');
        poly(c,brass,'M-9 -8 L10 -8 L10 -4L-9 -4Z',null);
        poly(c,'#855036','M-11 6 L24 6 L23 10 L-11 10Z',outline,1.5);
        c.restore();
    }
    c.save();
    c.translate(cx,cy);
    c.rotate(rotation);
    const scarf=6*Math.sin(phase)+thrust*17+victory*15;
    poly(c,'#b23232','M-9 -48Q-45 '+(-58-scarf)+' -68 '+(-37-scarf)+'L-96 '+(-42-scarf)+
        ' L-80 '+(-25-scarf)+' L-91 '+(-19-scarf)+' Q-45 '+(-37-scarf)+' -9 -35Z');
    arm(c,16,-43,-.54-.55*hit+.45*thrust-.32*guard,55,false);
    poly(c,'#183046','M-20 -55L11 -55L26 -34 L17 -7 L35 38 L18 31 L3 8 L-22 39 L-55 45 L-31 7 L-28 -35Z');
    poly(c,'#29526a','M-22 -51 L1 -40L-5 -3L-34 31 L-22 -3Z',null);
    poly(c,'#36475d','M6 -45 L20 -39 L11 -7 L24 24 L4 8Z',null);
    poly(c,null,'M-44 36 L-18 24 L1 -6 L10 -42',brass,2);
    poly(c,'#402a30','M-24 -10 L18 -14 L22 -6 L-26 -1Z');
    poly(c,brass,'M-2 -13 L11 -14 L12 -5 L0 -4Z');
    disc(c,-14,5,9,'#171828',brass,2);
    poly(c,null,'M-14 0L-14 6L-9 8',light,1.5);
    lamp(c,1+.12*Math.sin(phase)+.25*thrust);
    poly(c,'#b54337','M-25 -60 Q-4 -53 22 -59 L19 -46 L5 -42 L-21 -49Z');
    poly(c,null,'M-20 -54Q-3 -48 19 -52','#ff9361',2.5);
    disc(c,-16,-48,5,'#f5b752',outline,2);
    const angle=-.8-.62*thrust-1.1*guard-1.35*victory+.6*hit+.48*fall;
    const reach=57;
    const hx=-17-Math.sin(angle)*reach, hy=-35+Math.cos(angle)*reach;
    c.save();
    c.translate(hx,hy);
    // A wind-up, overhead sweep and return with an independently articulated polearm.
    const weapon=pose==='attack'?[.42,-.21,-.95,.12,1.14,1.64,1.1,.42][i]:.42-.37*guard-.6*hit-.37*victory+.34*daze+.14*fall;
    c.rotate(weapon);
    poly(c,null,'M0 30L0 -75',outline,8);
    poly(c,null,'M0 30L0 -75',brass,3);
    poly(c,'#e4bd73','M0 -95 L8 -72 L3 -65 L-3 -65 L-8 -72Z');
    poly(c,'#ffe9a7','M0 -93L6 -73L0 -71Z',null);
    poly(c,'#bf7642','M-14 -71 L14 -71 L8 -65 L-9 -65Z');
    disc(c,0,32,5,'#f2c87c',outline,1.5);
    c.restore();
    arm(c,-17,-35,angle,reach);
    disc(c,-17,-35,11,'#b5793c',outline,2.5);
    disc(c,-17,-35,6,'#ffdd89','#715238',2);
    if (pose==='attack' && i>=3 && i<=5) {
        c.save();
        c.translate(hx,hy);
        c.rotate(weapon-.2);
        poly(c,'#ffd56b92','M-107 -19Q-82 -100 22 -97 L8 -90Q-61 -90 -107 -19Z',null);
        poly(c,null,'M-72 -67Q-46 -92 16 -95','#fff6cb',2.7);
        c.restore();
    }
    c.restore();
}

function quay(c, i) {
    const sky = c.createLinearGradient(0,0,0,340);
    sky.addColorStop(0,'#12152e');
    sky.addColorStop(.68,'#335985');
    sky.addColorStop(1,'#f49c82');
    c.fillStyle=sky;
    c.fillRect(0,0,960,540);
    let seed=71;
    const rnd=()=>((seed=(Math.imul(seed,1664525)+1013904223)>>>0)/4294967296);
    for(let j=0;j<110;j++)disc(c,rnd()*960,rnd()*260,rnd()*1.45,'#f6f4d576');
    glow(c,480,158,155,'#a9e1edab');
    disc(c,480,158,72,'#e2f6f1');
    for(let j=0;j<18;j++) {
        const x=rnd()*1100-70,y=100+rnd()*145;
        poly(c,'#86b5cd25','M'+x+' '+y+' l200 -4 65 14 -180 2Z',null);
    }
    for(let layer=0;layer<3;layer++) {
        const color=['#475a7f','#303d68','#222d53'][layer];
        for(let x=-20;x<960;) {
            const w=rnd()*36+15, y=253+layer*31-80*rnd()+Math.sin(x/290)*17;
            c.fillStyle=color;
            c.fillRect(x,y,w,340-y);
            c.fillRect(x+w*.4,y-17,w*.27,17);
            for(let sy=y+6;sy<315;sy+=10)for(let sx=x+3;sx<x+w-4;sx+=8) {
                if (rnd()<.27) {c.fillStyle='#ffd6948a';c.fillRect(sx,sy,3,4);}
            }
            x+=w+3;
        }
    }
    c.fillStyle='#163551';c.fillRect(0,328,960,83);
    for(let l=0;l<165;l++){
        const dx=rnd()*960,dy=329+rnd()*77;
        c.fillStyle=Math.abs(dx-480)<80?'#b5f4ff61':'#88a5d548';
        c.fillRect(dx+Math.sin(i*Math.PI/2+l)*4,dy,rnd()*40+6,rnd()*2.5+1);
    }
    poly(c,'#151d32','M716 330 L733 155 L764 155 L781 330Z');
    poly(c,'#294059','M720 306L735 171L748 171L744 306Z',null);
    poly(c,'#e5b470','M729 156L729 123L766 123L766 156Z');
    poly(c,'#22213b','M716 125L748 98L777 125Z');
    poly(c,'#ffe9ba3a','M745 139 L55 '+(145+i*6)+' L128 '+(233+i*6)+'Z',null);
    glow(c,747,140,45,'#ffe890ee');
    disc(c,747,140,8,'#ffefd3');
    c.fillStyle='#11182a';c.fillRect(0,392,960,6);
    for(let x=0;x<960;x+=96) c.fillRect(x,376,7,64);
    c.fillStyle='#192338';c.fillRect(0,410,960,130);
    for(let y=410;y<540;y+=17) {
        c.fillStyle='#101525';c.fillRect(0,y,960,3);
        c.fillStyle='#9cb1c650';c.fillRect(0,y+4,960,1);
    }
    for(const x of [80,882]) {
        poly(c,null,'M'+x+' 411v-234','#101426',10);
        disc(c,x,173,22,'#fce0a0','#14182d',6);
        glow(c,x,173,100,'#ffc268c9');
        poly(c,null,'M'+(x-19)+' 174h38M'+x+' 152v43','#22263b',3);
    }
    const v=c.createLinearGradient(0,433,0,540);
    v.addColorStop(0,'#06092200');v.addColorStop(1,'#050815bb');
    c.fillStyle=v;c.fillRect(0,433,960,107);
}

export async function example() {
    const name='雾港提灯人';
    const clips=[];
    async function add(pose,n,cols,fps) {
        const bg=pose==='background';
        const rows=Math.ceil(n/cols), w=bg?960:256, h=bg?540:256;
        const draw=(c,i)=>{
            if (bg) return quay(c,i);
            c.translate(10,28);
            c.scale(.88,.88);
            keeper(c,pose,i,n);
        };
        const sheet=cols>1;
        const png=sheet?[paint(w*cols,h*rows,c=>{
            for(let i=0;i<n;i++) {
                c.save();
                c.translate((i%cols)*w,Math.floor(i/cols)*h);
                c.beginPath(); c.rect(0,0,w,h); c.clip();
                draw(c,i);
                c.restore();
            }
        })]:frameOrder(n).map(i=>paint(w,h,c=>draw(c,i)));
        const id='1aa0000000000000000'+clips.length;
        const {meta}=await prepareClip({id,name:bg?'雾港 · 灯塔码头':name,pose,sheet,cols,rows,order:frameOrder(n),
            loop:LOOPS.includes(pose)||pose==='stagger',fps,scale:100},png.map(fromBase64));
        clips.push({meta,png});
        return id;
    }
    const background=await add('background',4,2,3);
    await add('portrait',1,1,1);
    await add('idle',6,1,5);
    await add('attack',8,4,9);
    await add('guard',5,5,8);
    await add('hurt',5,1,9);
    await add('stagger',6,3,5);
    await add('defeat',6,3,7);
    await add('victory',6,3,5);
    const drafts=['lor','lc'].map((mode,i)=>{
        const d=template(mode,name);
        d.id='1aa0000000000000010'+i;
        d.description='在旧码头守夜的黄铜发条人。头部是一盏暖黄气灯，身穿靛蓝长衣，系朱红围巾，腰悬怀表，持一柄黄铜探路矛。';
        ['拨雾','巡灯','潮汐将至'].forEach((title,j)=>{d.skills[j].name=title});
        return validateDraft(d);
    });
    return { format:'thecity.combat.stage/1',clips,drafts,background };
}
