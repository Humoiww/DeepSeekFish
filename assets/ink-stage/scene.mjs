// Original cut-paper sea theatre. All geometry is in a 960 x 540 stage.
import sharp from 'sharp';
import {fileURLToPath} from 'node:url';
import {portraitAtlas} from '../../src/web/public/portrait-motion.js';
import {lips,lines} from './score.mjs';

const {sin,cos,PI}=Math;
const clamp=x=>Math.max(0,Math.min(1,x));
const ease=x=>clamp(x)**2*(3-2*clamp(x));
const fade=(t,a,b)=>ease((t-a)/(b-a));
const pulse=(t,center,span)=>Math.exp(-(((t-center)/span)**2));
function track(t,keys){
  for(let i=1;i<keys.length;i++){
    const [a,x]=keys[i-1],[b,y]=keys[i];
    if(t<=b)return x+(y-x)*fade(t,a,b);
  }
  return keys.at(-1)[1];
}
const repeat=(n,fn)=>Array.from({length:n},(_,i)=>fn(i)).join('');
const group=(transform,body,opacity=1)=>`<g opacity="${opacity}" transform="${transform}">${body}</g>`;
const place=(x,y,body,scale=1,angle=0)=>group(`translate(${x} ${y}) rotate(${angle}) scale(${scale})`,body);
const pivot=(x,y,angle,body,sx=1,sy=1)=>group(`translate(${x} ${y}) rotate(${angle}) scale(${sx} ${sy}) translate(${-x} ${-y})`,body);
const path=(d,fill,stroke='none',w=1)=>`<path d="${d}" fill="${fill}" stroke="${stroke}" stroke-width="${w}" stroke-linecap="round" stroke-linejoin="round"/>`;
const line=(d,color,w=1)=>path(d,'none',color,w);
const oval=(x,y,rx,ry,color,opacity=1)=>`<ellipse cx="${x}" cy="${y}" rx="${rx}" ry="${ry}" fill="${color}" opacity="${opacity}"/>`;
const dot=(x,y,r,color,opacity=1)=>oval(x,y,r,r,color,opacity);
const rect=(x,y,w,h,color,rx=0)=>`<rect x="${x}" y="${y}" width="${w}" height="${h}" rx="${rx}" fill="${color}"/>`;
const text=(x,y,s,size,color,weight=500)=>`<text x="${x}" y="${y}" font-family="Noto Sans CJK SC, sans-serif" font-size="${size}" font-weight="${weight}" fill="${color}">${s}</text>`;
const cream='#fcf8ee';
const svg=(w,h,body)=>`<svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink" width="${w}" height="${h}" viewBox="0 0 960 540">${body}</svg>`;

// Repeat a small raster grain tile to keep the physical paper texture cheap.
const grainSize=64,grain=Buffer.alloc(grainSize*grainSize*4);
let grainSeed=349;
for(let i=0;i<grain.length;i+=4){
  grainSeed=(grainSeed*16807)%2147483647;
  const warm=grainSeed%2?1:0;
  grain[i]=warm?255:77;grain[i+1]=warm?247:53;grain[i+2]=warm?222:42;
  grain[i+3]=3+grainSeed%9;
}
const grainTile=await sharp(grain,{raw:{width:grainSize,height:grainSize,channels:4}}).png().toBuffer();
const defs=`<defs>
 <clipPath id="opening"><rect x="65" y="50" width="830" height="435"/></clipPath>
 <clipPath id="floorClip"><path d="M65 365H895L1080 495H-120Z"/></clipPath>
 <linearGradient id="wood" x2="0" y2="1"><stop stop-color="#b68a5a"/><stop offset=".5" stop-color="#d3a775"/><stop offset="1" stop-color="#b6804f"/></linearGradient>
 <linearGradient id="apron" x2="0" y2="1"><stop stop-color="#b6814a"/><stop offset=".15" stop-color="#f2c897"/><stop offset=".28" stop-color="#99603b"/><stop offset=".55" stop-color="#71412a"/><stop offset=".85" stop-color="#9f6743"/><stop offset="1" stop-color="#533025"/></linearGradient>
 <linearGradient id="velvet"><stop stop-color="#42152a"/><stop offset=".37" stop-color="#943e47"/><stop offset=".56" stop-color="#ae5055"/><stop offset=".81" stop-color="#74303c"/><stop offset="1" stop-color="#41182d"/></linearGradient>
 <linearGradient id="fold" x2="1" y2="0"><stop stop-color="#3e1628" stop-opacity=".5"/><stop offset=".3" stop-color="#ad5960" stop-opacity=".08"/><stop offset=".56" stop-color="#f2a399" stop-opacity=".19"/><stop offset=".8" stop-color="#7b283d" stop-opacity=".06"/><stop offset="1" stop-color="#3b1528" stop-opacity=".45"/></linearGradient>
 <linearGradient id="valance" x2="0" y2="1"><stop stop-color="#421b2b"/><stop offset=".5" stop-color="#8f3b4b"/><stop offset=".92" stop-color="#a6585b"/><stop offset="1" stop-color="#713043"/></linearGradient>
 <linearGradient id="brass"><stop stop-color="#745032"/><stop offset=".38" stop-color="#dfbf80"/><stop offset=".66" stop-color="#aa7849"/><stop offset="1" stop-color="#69452d"/></linearGradient>
 <linearGradient id="cone" x2="0" y2="1"><stop stop-color="#fff0c8" stop-opacity=".42"/><stop offset="1" stop-color="#ffe3b3" stop-opacity="0"/></linearGradient>
 <radialGradient id="pool"><stop stop-color="#fff0cb" stop-opacity=".58"/><stop offset=".64" stop-color="#ffdd9d" stop-opacity=".23"/><stop offset="1" stop-color="#ffd8a0" stop-opacity="0"/></radialGradient>
 <radialGradient id="contact"><stop stop-color="#583824" stop-opacity=".47"/><stop offset=".5" stop-color="#684530" stop-opacity=".26"/><stop offset="1" stop-color="#684530" stop-opacity="0"/></radialGradient>
 <radialGradient id="vignette"><stop offset=".61" stop-color="#34252a" stop-opacity="0"/><stop offset="1" stop-color="#281725" stop-opacity=".27"/></radialGradient>
 <linearGradient id="pufferBody" x2=".25" y2="1"><stop stop-color="#f9e4a5"/><stop offset=".5" stop-color="#eac17d"/><stop offset="1" stop-color="#d9a76b"/></linearGradient>
 <linearGradient id="belly" x2=".2" y2="1"><stop stop-color="#fff4d4"/><stop offset="1" stop-color="#f0d6ac"/></linearGradient>
 <linearGradient id="fin" x2=".35" y2="1"><stop stop-color="#efc99a"/><stop offset="1" stop-color="#d3946f"/></linearGradient>
 <linearGradient id="card" x2="0" y2="1"><stop stop-color="#fffbf0"/><stop offset="1" stop-color="#fff5e1"/></linearGradient>

</defs>`;

// Watercolour washes on the distant painted muslin drop. The raster blur is
// baked once so the scenery moves like a defocused physical backdrop.
const backdrop=await sharp(Buffer.from(svg(960,540,`
 <defs><linearGradient id="water" x2="0" y2="1"><stop stop-color="#4e889b"/><stop offset=".62" stop-color="#2a5670"/><stop offset="1" stop-color="#1c3b54"/></linearGradient>
 <radialGradient id="wash"><stop stop-color="#b5c3b5" stop-opacity=".37"/><stop offset="1" stop-color="#b5c3b5" stop-opacity="0"/></radialGradient></defs>
 <rect width="960" height="540" fill="url(#water)"/>
 ${oval(390,85,450,190,'url(#wash)')}
 ${repeat(30,i=>oval(480+420*sin(i*3.19),30+i*16,80+(i*51)%160,23+(i*17)%55,i%2?'#a3b3b1':'#234e69',.025+(i%4)*.014))}
 ${group('',repeat(8,i=>path(`M${120+i*116} 0l${26+i%3*9} 0 -130 335 -65 0Z`,'#d5e4c6')),.075)}
 `)),{failOn:'error'}).blur(3).jpeg({quality:85}).toBuffer();
const paintedDrop=`<image x="-28" y="-12" width="1016" height="574" xlink:href="data:image/jpeg;base64,${backdrop.toString('base64')}"/>`;

const atlas=await sharp(fileURLToPath(new URL('../../src/web/public/portrait-parts.webp',import.meta.url))).png().toBuffer();
const mattes={
  'back-hair-right':'M201 150L229 167L259 146V260H137L153 215L165 218Q168 245 181 246Q191 245 188 230Q196 235 207 226Q183 230 186 209Q183 185 198 164Z',
  tail:'M128 32L141 13Q124 66 165 83L157 93H125Z',
};
const parts={};
for(const [name,[x,y,width,height,left,top]] of Object.entries(portraitAtlas)){
  if(name==='mouth'||name==='shadow')continue;
  let art=sharp(atlas).extract({left:x,top:y,width,height});
  if(mattes[name]){
    const mask=`<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}"><path d="${mattes[name]}"/></svg>`;
    art=art.composite([{input:Buffer.from(mask),blend:'dest-out'}]);
  }
  if(name==='face'){
    // Remove the baked lip line by interpolating the original skin colours.
    // Feather into the surrounding painted blush without a separate patch.
    const {data,info}=await art.ensureAlpha().raw().toBuffer({resolveWithObject:true});
    const original=Buffer.from(data);
    const pixel=(px,py,c)=>original[(py*width+px)*4+c];
    for(let py=99;py<135;py++)for(let px=64;px<120;px++){
      const weight=ease((px-64)/10)*ease((120-px)/10)*ease((py-99)/7)*ease((135-py)/8);
      const mix=(py-99)/36;
      for(let c=0;c<3;c++){
        const target=pixel(px,99,c)*(1-mix)+pixel(px,135,c)*mix;
        const pos=(py*width+px)*4+c;
        data[pos]=Math.round(original[pos]*(1-weight)+target*weight);
      }
    }
    art=sharp(data,{raw:info});
  }
  const bytes=await art.png().toBuffer();
  parts[name]=`<image x="${left}" y="${top}" width="${width}" height="${height}" xlink:href="data:image/png;base64,${bytes.toString('base64')}"/>`;
}

function cardboard(d,color,edge='#e4dcc4'){
  return group('translate(2 3)',path(d,'#304957'))+path(d,color,edge,1.35);
}
function wave(y,amplitude,phase,color,t,depth){
  let d=`M-150 ${y}`;
  for(let i=0;i<9;i++){
    const x=-150+i*150,a=amplitude*(.86+.13*sin(i+phase));
    d+=` Q${x+37} ${y+a*sin(i+phase)-a} ${x+75} ${y+a*sin(i+phase)} T${x+150} ${y}`;
  }
  d+=' L1200 420H-150Z';
  return group(`translate(${sin(t*.46+phase)*depth} 0)`,cardboard(d,color,'#bfc7bc'));
}
function coral(x,y,scale,color,kind){
  const branches=kind==='kelp'?
    'M-14 0Q-32-31-20-60Q-10-88-28-111Q-2-103-5-72Q-17-42-3-14Q9-44 4-78Q0-113 18-136Q9-106 17-83Q27-45 9-12Q29-48 47-73Q49-45 26-18L15 0Z':
    'M-13 0Q-15-24-34-38Q-56-53-49-67Q-40-75-32-61L-17-46Q-24-82-13-100Q1-108 2-90L0-59Q15-70 18-97Q24-110 33-99Q37-84 23-64L14-46Q31-51 43-69Q56-75 58-62Q53-39 31-31Q12-22 12 0Z';
  const veins=kind==='kelp'?'M-10-6Q-25-48-14-88 M6-12Q16-51 12-90 M13-8Q26-35 41-57':
    'M0-4Q-5-42-12-85M-4-42Q-29-53-43-61M3-30Q25-44 48-58M0-53Q23-73 28-94';
  return place(x,y,cardboard(branches,color)+line(veins,'#f0d5ad',.85)+rect(-23,-3,47,7,'#9a7551',2)+line('M-18-2H19','#d6ad7d',1.4),scale);
}
function floor(){
  let planks='';
  const horizon=238,center=480;
  const xs=Array.from({length:20},(_,i)=>-114+i*66);
  const ys=[364,379,397,420,449,485];
  for(let i=0;i<ys.length-1;i++)for(let j=0;j<xs.length-1;j++){
    const a=ys[i],b=ys[i+1],x=xs[j],nx=xs[j+1];
    const at=(p,y)=>center+(p-center)*(y-horizon)/(485-horizon);
    const d=`M${at(x,a)} ${a}L${at(nx,a)} ${a}L${at(nx,b)} ${b}L${at(x,b)} ${b}Z`;
    planks+=path(d,['#d3a474','#c69767','#d8ae7e','#b88a5d','#d0a371'][(j*7+i*3)%5],'#8f684a',.55);
    const k=(j*13+i*5)%11;
    planks+=group('',line(`M${at(x+12,a+3)} ${a+3}Q${at(x+26,(a+b)/2)} ${(a+b)/2} ${at(x+14,b-2)} ${b-2}`,'#855c40',.38)+
      line(`M${at(x+42,a+2)} ${a+2}L${at(x+45+k,b-3)} ${b-3}`,'#f2cb9b',.58),.34);
  }
  return path('M65 365H895L1080 495H-120Z','url(#wood)')+`<g clip-path="url(#floorClip)">${planks}${rect(0,360,960,8,'#8a634c')}</g>`;
}
function scenery(t){
  const drift=sin(t*.5);
  return group(`translate(${drift*4} 0)`,paintedDrop)+
    wave(248,18,.5,'#668f99',t,5)+wave(303,23,2.4,'#507984',t,9)+
    group('',line('M151 42L157 238 M781 43L774 217','#c0ad83',.8)+
      coral(157,360,.87,'#b68e88','coral')+coral(774,358,1.02,'#80948a','kelp'),.86)+
    wave(360,22,4.1,'#37617a',t,14)+floor()+
    group(`translate(${drift*8} 0)`,coral(124,416,.95,'#bd8c7d','coral')+coral(169,409,.52,'#829b87','kelp')+
      coral(837,410,.84,'#788b77','kelp')+coral(795,415,.67,'#c09a7d','coral'));
}

function fins(t,side){
  const sign=side==='left'?-1:1,x=side==='left'?166:342;
  const angle=sign*(2.8*sin(t*3)-18*pulse(t,3.72,.38)-27*pulse(t,5.6,.24)-14*pulse(t,9.36,.32));
  return pivot(x,391,angle,parts['hand-'+side]+parts['sleeve-'+side]);
}
function actor(t,tailAngle){
  const p=parts;
  const glance=track(t,[[0,1],[1.9,1],[2.42,-.45],[3.4,.55],[4.7,1],[6.6,1],[8.7,0],[12,.6]]);
  const panic=pulse(t,5.54,.62),worry=fade(t,2.05,2.55),guilty=fade(t,8.17,9.1);
  const tilt=-2*glance+sin(t*2.55)*1.1+3*pulse(t,3.08,.16)-5*pulse(t,8.95,.35);
  const blink=[.72,2.32,4.47,5.8,7.48,8.91,10.61,11.39].reduce((o,b)=>Math.min(o,1-fade(Math.abs(t-b),.095,.009)),1);
  function eye(side,x,y){
    const art=p['eye-white-'+side]+place(4.2*glance,1.4*guilty,p['iris-'+side])+p['lash-'+side];
    return blink<.15?line(`M${x-20} ${y}q20 -9 42 -2`,'#493344',3.6):
      pivot(x,y,0,art,1,blink*(1+.05*panic));
  }
  const open=lips(t,'fish');
  const mouth=open>.035?path(`M240 291 Q248 ${288-2*open} 259 291 Q261 ${296+15*open} 250 ${296+14*open} Q239 ${295+10*open} 240 291Z`,'#ad6668','#6b3b42',2.3)+
    (open>.45?path('M245 299Q250 294 255 299Q251 305 245 299Z','#e8a19b'): ''):
    line(guilty>.5||panic>.25?'M240 295Q244 290 249 294Q255 289 260 294':'M239 292Q249 299 259 292','#6b3b42',2.4);
  const sweat=fade(t,2.4,2.65)*(1-fade(t,4.14,4.55))+fade(t,8.52,9.05);
  const drop=path('M0-15C-2-7-10 0-8 6C-4 15 9 12 10 5C10-1 5-8 0-15Z','#97ccd5','#3d6a87',1.6)+line('M-4 0Q-7 7-2 8','#eaf5ed',2.4);
  const face=p['head-base']+pivot(107,219,4*sin(t*3)+panic*7,p['fin-left'])+
    pivot(378,220,-3*sin(t*3)-panic*8,p['fin-right'])+p['front-hair']+p.face+p.bonnet+
    pivot(256,71,4*sin(t*4)+8*panic*sin(t*11),p.ahoge)+pivot(160,305,3*sin(t*2.1),p['lock-left'])+
    pivot(322,303,3*sin(t*2.1-.8),p['lock-right'])+p['bow-left']+p['bow-right']+
    pivot(190,205,-9*worry,p['brow-left'])+pivot(275,191,10*worry,p['brow-right'])+
    eye('left',196,260)+eye('right',295,248)+mouth+group('',place(331,225+8*sin(t*2),drop,.88,13),Math.min(1,sweat));
  return pivot(151,261,1.8*sin(t*2),p['back-hair-left'])+pivot(358,280,-1.7*sin(t*2-.3),p['back-hair-right'])+
    pivot(358,532,tailAngle,p.tail)+pivot(210,533,2*sin(t*3),p['leg-left'])+pivot(295,535,-2*sin(t*3),p['leg-right'])+
    fins(t,'left')+fins(t,'right')+p.bodice+pivot(248,402,1.3*sin(t*2.7),p.skirt)+pivot(249,322,tilt,place(glance*2,-panic*4,face));
}
const pufferContour='M-81-76Q-96-88-87-104L-94-120Q-95-125-88-124L-74-117Q-65-135-47-142L-51-158Q-48-162-42-157L-30-149Q-13-157 2-155L8-171Q13-174 16-167L22-151Q40-150 54-139L68-149Q74-150 74-144L70-127Q86-116 90-100L106-99Q112-95 104-90L92-84Q95-65 83-51L93-34Q94-29 86-32L72-39Q57-23 37-18L39-5Q37 0 30-8L21-15Q-3-7-22-15L-34-4Q-39-1-40-8L-38-22Q-58-26-68-42L-84-37Q-92-38-87-44L-78-56Q-84-66-81-76Z';
const splatShape='M-28-2C-21-12-32-26-17-27C-8-21-6-17 0-23C8-42 16-30 14-17C19-13 28-23 34-17C39-10 25-3 22 5C21 12 41 19 29 25C19 30 13 12 4 14C-3 17-2 36-10 32C-16 27-15 14-24 13C-35 16-43 6-35 3Z';
function puffer(t){
  const open=lips(t,'puffer'),hit=fade(t,6.05,6.24),worry=pulse(t,6.35,.42);
  const edge='#986344';
  const tail=path('M70-90C91-117 122-130 127-110Q128-94 119-83Q137-66 122-48Q101-49 73-77Z','url(#fin)',edge,2.1)+
    line('M87-85Q108-104 119-108 M89-80Q109-81 124-71 M89-77Q106-66 117-55','#b67d5b',1.7);
  const sideFin=path('M29-65C50-85 72-63 67-48Q55-36 39-47L29-58Z','url(#fin)',edge,1.8)+line('M41-60Q55-64 62-53M44-55Q56-56 60-48','#b67d5b',1.2);
  const belly=path('M-74-80Q-64-49-34-54Q-6-63 14-50Q45-60 80-72C76-38 42-18 10-17Q-45-15-66-50Z','url(#belly)');
  const ink=group('',place(29,-91,path(splatShape,'#242344')+place(4,5,path(splatShape,'#39334f'),.52),1.23,-17)+place(-48,-55,path(splatShape,'#1b1f44'),.39,23)+dot(-40,-110,3.3,'#34314e')+dot(53,-40,4.1,'#282641'),hit);
  const eyes=oval(-48,-91,16,22,'#fff8e5')+oval(1,-94,21,25,'#fff8e5')+
    oval(-54,-91,8,12,'#493a37')+oval(-6+5*worry,-94,10,14,'#493a37')+
    dot(-57,-95,3.4,'#fffdf0')+dot(-9+5*worry,-99,4,'#fffdf0')+
    line('M-63-122Q-55-130-42-125M-15-129Q0-136 14-124',edge,2.9);
  const mouth=open>.05?path(`M-43-59Q-32-63-22-59Q-19 ${-51+open*12} -32 ${-49+open*12}Q-43 ${-51+open*8} -43-59Z`,'#8a5148',edge,1.9):
    line('M-42-58Q-32-53-24-59','#744b3d',2.1);
  return pivot(78,-82,6*sin(7*t)+12*worry,tail)+path(pufferContour,'url(#pufferBody)',edge,2.1)+belly+
    group('',repeat(32,i=>oval(-62+(i*43)%132,-135+(i*19)%30,1.2+i%3*.38,.9,'#b78356',.32))+
      repeat(21,i=>dot(-58+(i*47)%113,-42+i%4*5,.65,'#cfa77c',.55)),.75)+sideFin+ink+
    oval(-68,-68,9,4,'#dd9c7e',.66)+oval(20,-66,12,5,'#dd9c7e',.66)+eyes+mouth+
    group('',path('M-59-155Q-40-149-29-146','#f6e4b7')+line('M-63-134Q-49-142-35-141','#ffecc7',1.6),.8);
}
function hop(t,start,duration,height){
  const p=(t-start)/duration;
  return p>0&&p<1?height*4*p*(1-p):0;
}
function splat(x,y,scale,angle,color='#1b1f44',opacity=1){
  return group(`translate(${x} ${y}) rotate(${angle}) scale(${scale})`,
    path(splatShape,color)+line('M-20-8Q-5-15 4-7','#777087',1.3),opacity);
}

// Compute the die-cut from the fully composited character alpha in libvips.
// Native dilation avoids re-running a large SVG morphology filter at 1080p.
async function cutout(body,bounds,density,radius,dx,dy){
  const [x,y,w,h]=bounds,width=Math.round(w*density),height=Math.round(h*density);
  const source=`<svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink" width="${width}" height="${height}" viewBox="${bounds.join(' ')}">${defs}${body}</svg>`;
  const {data}=await sharp(Buffer.from(source)).ensureAlpha().raw().toBuffer({resolveWithObject:true});
  const originalAlpha=Buffer.alloc(width*height);
  for(let i=0;i<originalAlpha.length;i++)originalAlpha[i]=data[i*4+3];
  // libvips' erosion expands the white foreground in this alpha mask.
  const alpha=await sharp(originalAlpha,{raw:{width,height,channels:1}})
    .erode(Math.round(radius*density)).toColourspace('b-w').raw().toBuffer();
  const output=Buffer.alloc(data.length);
  const shiftX=Math.round(dx*density),shiftY=Math.round(dy*density);
  for(let yy=0;yy<height;yy++)for(let xx=0;xx<width;xx++){
    const i=yy*width+xx,p=i*4;
    const fg=data[p+3]/255,edge=Math.max(0,(alpha[i]??0)/255);
    const shifted=xx>=shiftX&&yy>=shiftY?(alpha[(yy-shiftY)*width+xx-shiftX]??0)/255*.78:0;
    const paper=edge*(1-fg),shadow=shifted*(1-fg)*(1-edge),opacity=fg+paper+shadow;
    if(opacity===0)continue;
    output[p]=Math.round((data[p]*fg+252*paper+121*shadow)/opacity);
    output[p+1]=Math.round((data[p+1]*fg+248*paper+89*shadow)/opacity);
    output[p+2]=Math.round((data[p+2]*fg+238*paper+66*shadow)/opacity);
    output[p+3]=Math.round(opacity*255);
  }
  const png=await sharp(output,{raw:{width,height,channels:4}}).png({compressionLevel:2}).toBuffer();
  return `<image x="${x}" y="${y}" width="${w}" height="${h}" xlink:href="data:image/png;base64,${png.toString('base64')}"/>`;
}
async function softLight(body){
  const bytes=await sharp(Buffer.from(svg(960,540,defs+body))).blur(5).png({compressionLevel:2}).toBuffer();
  return `<image width="960" height="540" xlink:href="data:image/png;base64,${bytes.toString('base64')}"/>`;
}
const theatreLights=await softLight([222,479,736].map((x,i)=>{
  const end=228+i*247;
  return group('',path(`M${x-7} 64L${end-118} 453L${end+118} 453L${x+7} 64Z`,'url(#cone)')+
    oval(end,429,128,49,'url(#pool)'),i===1?.48:.39);
}).join(''));
const spotlight=await softLight(path('M329 57L201 454H477L344 57Z','url(#cone)')+oval(335,436,144,51,'url(#pool)'));
async function performance(t){

  const toss=track(t,[[0,0],[4.64,0],[5.13,13],[5.49,-23],[5.74,12],[6.03,-8],[6.44,3],[7,0]]);
  const jump=hop(t,2.17,.53,18)+hop(t,5.23,.54,32)+hop(t,8.38,.46,14);
  const squash=.085*pulse(t,5.12,.19)+.07*pulse(t,5.8,.12)+.05*pulse(t,2.7,.08);
  const stretch=.075*pulse(t,5.36,.17);
  const wx=330+12*fade(t,5.2,5.77),wy=445-jump,ws=.52,sy=1-squash+stretch,sx=1+squash-stretch;
  const whaleTilt=-3*pulse(t,5.19,.2)+4*pulse(t,5.61,.25);
  const flip=track(t,[[0,0],[6.06,0],[6.24,PI/2],[6.43,PI],[6.73,PI],[6.95,PI*1.5],[7.22,PI*2],[12,PI*2]]);
  const px=630+36*pulse(t,6.54,.45),py=437-hop(t,1.88,.41,10)-hop(t,6.08,.92,64)-hop(t,7.11,.33,12);
  const pScale=1+.085*pulse(t,6.99,.12)-.08*pulse(t,7.25,.12);
  const edge=Math.abs(cos(flip))<.045?.045*Math.sign(cos(flip)||1):cos(flip);
  const pTilt=track(t,[[0,-2],[1.9,2],[6.03,0],[6.38,22],[6.68,-13],[7.2,4],[7.45,0]]);
  const inked=fade(t,6.06,6.42);
  const shadow=oval(wx+7,445,117+jump*.22,15+jump*.1,'url(#contact)',1-jump/105)+
    oval(px+5,438,91+(437-py)*.4,11+(437-py)*.1,'url(#contact)',1-(437-py)/125);
  const puddle=group(`translate(${px-9} 433) scale(1.42 .29)`,path(splatShape,'#302942')+place(-29,12,path(splatShape,'#494057'),.38),inked*.78);
  const [whaleArt,pufferArt]=await Promise.all([
    cutout(actor(t,toss),[-48,-26,640,680],1.2,5.4,2,5),
    cutout(puffer(t),[-124,-194,270,220],2,2.9,2,3),
  ]);
  const whale=group(`translate(${wx} ${wy}) rotate(${whaleTilt}) scale(${ws*sx} ${ws*sy}) translate(-269 -615)`,whaleArt);
  const puppet=group(`translate(${px} ${py}) rotate(${pTilt}) scale(${edge*1.02*pScale} ${1.02/pScale})`,pufferArt);
  const theta=toss*PI/180;
  const tailX=wx+ws*sx*(89+174*cos(theta)+110*sin(theta)),tailY=wy+ws*sy*(-83+174*sin(theta)-110*cos(theta));
  let flying='';
  for(let i=0;i<8;i++){
    const start=5.4+i*.043,p=(t-start)/(.57+i*.023);
    if(p<0||p>=1)continue;
    const x=tailX+(px-26-tailX)*p,y=tailY+(py-94-tailY)*p-35*sin(p*PI)+(i%3-1)*17*sin(p*PI);
    flying+=splat(x,y,(.21+(i%3)*.19)*(1+.42*sin(p*PI)),i*49+p*70,i%3?'#1b1f44':'#50475d',fade(p,0,.12)*(1-fade(p,.87,1)));
  }
  const impact=repeat(9,i=>{
    const p=clamp((t-6.08-i%3*.035)/.52);
    if(p<=0||p>=1)return '';
    const a=i*2.4;
    return splat(px+cos(a)*p*(78+i%3*11),py-94+sin(a)*p*55+40*p*p,.09+i%3*.055,i*58,'#242441',1-p);
  });
  const rope=line(`M630 54Q${px+5} ${(py-171+54)/2} ${px+4} ${py-176}`,'#c9b99b',.75);
  return shadow+puddle+rope+whale+puppet+flying+impact;
}
function lamp(x,angle){
  return place(x,56,rect(-10,-11,20,6,'#63462e',2)+path('M-9-6H9L13 7Q0 14-13 7Z','url(#brass)','#784f34',1)+
    oval(0,7,11,4,'#f8e2a6')+line('M-10 6Q0 10 10 6','#fdf1c9',1.5),1,angle);
}
function curtainPanel(width){
  const d=`M0 0H${width}V482Q${width*.78} 488 ${width*.57} 479Q${width*.34} 494 0 485Z`;
  let folds='';
  for(let i=0;i<10;i++){
    const x=i*width/10,w=width/10;
    folds+=path(`M${x} 0Q${x+w*.4} 180 ${x+w*.10} 286Q${x+w*.55} 398 ${x} 485L${x+w} 485Q${x+w*1.17} 340 ${x+w} 190L${x+w} 0Z`,'url(#fold)');
  }
  return path(d,'url(#velvet)')+folds+line(`M${width-3} 0V479`,'#c69a62',2.2)+line(`M${width-7} 0V477`,'#d9b37f',.8)+
    line(`M1 482Q${width*.45} 490 ${width-2} 480`,'#b78b5b',1.5);
}
function frame(t){
  const closed=1-fade(t,0,.55)+fade(t,11.35,11.98);
  const width=74+407*closed;
  const top=path('M0 0H960V43Q887 68 797 41Q707 70 605 40Q480 74 355 40Q253 70 163 41Q73 68 0 43Z','url(#valance)')+
    repeat(22,i=>path(`M${i*44} 0Q${i*44+16} 19 ${i*44+4} 43L${i*44+44} 37Q${i*44+31} 14 ${i*44+44} 0Z`,'url(#fold)'))+
    line('M0 43Q73 68 163 41Q253 70 355 40Q480 74 605 40Q707 70 797 41Q887 68 960 43','#d2a773',2.1);
  const apron=rect(0,475,960,65,'url(#apron)')+rect(0,475,960,3,'#f3d0a1')+rect(0,481,960,5,'#704c36')+
    rect(0,496,960,26,'#996845')+repeat(8,i=>rect(17+120*i,500,102,18,'#815337',2)+rect(19+120*i,501,98,13,'#b58157',2))+
    rect(0,524,960,3,'#d6a87a')+rect(0,534,960,6,'#51322a');
  return apron+lamp(222,-15)+lamp(480,0)+lamp(737,15)+curtainPanel(width)+group('translate(960 0) scale(-1 1)',curtainPanel(width))+top;
}
function dialogue(t){
  const l=lines.find(l=>t>=l.show[0]&&t<l.show[1]);
  if(!l)return '';
  const fish=l.who==='fish',w=fish?297:264,x=fish?452:555,y=fish?89:93;
  const progress=clamp((t-l.show[0])/.23);
  const scale=progress<.7?.76+.28*ease(progress/.7):1.04-.04*ease((progress-.7)/.3);
  const pointer=fish?'L48 77L-22 105L22 77':'L153 77L180 111L185 77';
  const d=`M16 0H${w-16}Q${w} 0 ${w} 16V61Q${w} 77 ${w-16} 77${pointer}H16Q0 77 0 61V16Q0 0 16 0Z`;
  return group(`translate(${x} ${y}) translate(20 77) scale(${scale}) translate(-20 -77)`,
    group('translate(3 5)',path(d,'#3f2e28'),.27)+path(d,'url(#card)','#4a332a',1.25)+
    rect(15,8,44,19,fish?'#788fa7':'#b88050',5)+text(25,22,fish?'肥鱼':'河豚',12,'#fff9eb',600)+
    text(18,57,l.text,24,'#4a332a',600)+rect(15,70,w-30,1,'#e8d4b4'),fade(t,l.show[0],l.show[0]+.06)*(1-fade(t,l.show[1]-.10,l.show[1])));
}
export async function scene(t,width=1920){
  const zoom=track(t,[[0,1],[1.9,1.025],[3.1,1.09],[4.36,1.09],[5.27,1.18],[6.24,1.12],[7.3,1],[8.65,1],[10.8,1.105],[12,1.015]]);
  const cx=track(t,[[0,480],[1.8,495],[3.1,410],[4.35,420],[5.3,506],[6.7,560],[7.6,480],[9.2,425],[12,480]]);
  const focus=pulse(t,5.61,.78)*.72+fade(t,8.5,9.05)*.75;
  const lights=theatreLights;
  // The camera moves the scenery and performers together, the proscenium stays fixed.
  const stage=group(`translate(480 270) scale(${zoom}) translate(${-cx} -270)`,
    scenery(t)+group('',rect(-200,-100,1360,720,'#302637'),focus*.40)+lights+group('',spotlight,focus*.86)+await performance(t));
  const body=defs+rect(0,0,960,540,'#382632')+`<g clip-path="url(#opening)">${stage}${dialogue(t)}${rect(0,0,960,540,'url(#vignette)')}</g>`+
    frame(t);
  return sharp(Buffer.from(svg(width,width*9/16,body))).composite([{input:grainTile,tile:true}]).removeAlpha();
}
