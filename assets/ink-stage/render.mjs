// Offline Node/sharp renderer. MP4 contains independently decodable AV1
// samples and FLAC mono audio, with a fast-start ISO BMFF sample table.
import {once} from 'node:events';
import {readFile,writeFile} from 'node:fs/promises';
import {createHash} from 'node:crypto';
import sharp from 'sharp';
import {fps,rate,seconds,soundtrack} from './score.mjs';
import {scene} from './scene.mjs';

sharp.cache(false);
sharp.concurrency(1);
const width=1920,height=1080,frames=fps*seconds,step=rate/fps;
const times=[.9,1.63,3.35,4.93,5.57,5.91,6.24,6.48,7.28,9.32,10.56,11.65];
// Keep the sample within the existing default QQ artifact allowance.
const sampleSizeLimit=10*1024*1024;
const boardFrames=new Set(times.map(t=>Math.round(t*fps)));
const bytes=(...values)=>Buffer.from(values);
const ascii=text=>Buffer.from(text,'ascii');
const zeros=n=>Buffer.alloc(n);
const cat=(...parts)=>Buffer.concat(parts.flat());
function u16(value){const b=Buffer.alloc(2);b.writeUInt16BE(value);return b;}
function u24(value){const b=Buffer.alloc(3);b.writeUIntBE(value,0,3);return b;}
function u32(value){const b=Buffer.alloc(4);b.writeUInt32BE(value);return b;}
function u64(value){const b=Buffer.alloc(8);b.writeBigUInt64BE(value);return b;}
const words=values=>cat(values.map(u32));
const box=(type,...parts)=>{const data=cat(...parts);return cat(u32(8+data.length),ascii(type),data);};
const full=(type,flags,...parts)=>box(type,u32(flags),...parts);
const matrix=words([65536,0,0,0,65536,0,0,0,0x40000000]);

function boxes(buffer,start=0,end=buffer.length){
  const entries=[];
  while(start+8<=end){
    const length=buffer.readUInt32BE(start),type=buffer.toString('ascii',start+4,start+8);
    if(length<8||start+length>end)throw new Error('Invalid ISO BMFF box '+type);
    entries.push({type,start:start+8,end:start+length});
    start+=length;
  }
  if(start!==end)throw new Error('Trailing box data');
  return entries;
}
function child(buffer,entries,type){
  const found=entries.find(entry=>entry.type===type);
  if(!found)throw new Error('Missing '+type);
  return found;
}
function av1Sample(avif){
  const root=boxes(avif),media=child(avif,root,'mdat'),meta=child(avif,root,'meta');
  const properties=child(avif,boxes(avif,meta.start+4,meta.end),'iprp');
  const container=child(avif,boxes(avif,properties.start,properties.end),'ipco');
  const entries=boxes(avif,container.start,container.end);
  const config=child(avif,entries,'av1C');
  const sample=avif.subarray(media.start,media.end);
  const color=entries.find(entry=>entry.type==='colr');
  return {sample,config:avif.subarray(config.start,config.end),color:color&&avif.subarray(color.start,color.end)};
}
function sequenceHeader(sample){
  let offset=0;
  while(offset<sample.length){
    const start=offset,header=sample[offset++];
    const type=(header>>3)&15;
    if(header&4)offset++;
    if(!(header&2))throw new Error('AV1 OBU lacks size');
    let size=0,shift=0;
    for(;;){
      if(offset>=sample.length||shift>28)throw new Error('Invalid AV1 OBU');
      const b=sample[offset++];
      size+=(b&127)*2**shift;
      if(!(b&128))break;
      shift+=7;
    }
    offset+=size;
    if(offset>sample.length)throw new Error('Incomplete AV1 OBU');
    if(type===1)return sample.subarray(start,offset);
  }
  throw new Error('AV1 sequence header missing');
}
function crc(data,bits,polynomial){
  const mask=bits===8?255:65535,high=1<<(bits-1);
  let value=0;
  for(const byte of data){
    value^=byte<<(bits-8);
    for(let i=0;i<8;i++)value=((value<<1)^((value&high)?polynomial:0))&mask;
  }
  return value;
}
function flacSubframe(values){
  const residuals=[];
  for(let i=2;i<step;i++){
    const residual=values.readInt16BE(i*2)-2*values.readInt16BE((i-1)*2)+values.readInt16BE((i-2)*2);
    residuals.push(residual>=0?2*residual:-2*residual-1);
  }
  let parameter=0,best=Infinity;
  for(let k=0;k<=14;k++){
    const bits=residuals.reduce((sum,value)=>sum+(value>>k)+1+k,0);
    if(bits<best){best=bits;parameter=k;}
  }
  if(best+42>=values.length*8)return cat(bytes(0x02),values);
  const packed=[];
  let byte=0,used=0;
  const write=(value,count)=>{
    for(let i=count-1;i>=0;i--){
      byte=(byte<<1)|((value>>i)&1);
      if(++used===8){packed.push(byte);byte=0;used=0;}
    }
  };
  // Residual coding method 0, partition order 0, one Rice parameter.
  write(0,6);write(parameter,4);
  for(const value of residuals){
    for(let q=value>>parameter;q>0;q--)write(0,1);
    write(1,1);write(value&((1<<parameter)-1),parameter);
  }
  if(used)packed.push(byte<<(8-used));
  return cat(bytes(0x14),values.subarray(0,4),Buffer.from(packed));
}
function flac(pcm){
  const samples=[];
  for(let n=0;n<frames;n++){
    // Fixed 1600-sample blocks with lossless prediction and Rice residuals.
    const first=cat(bytes(0xff,0xf8,0x70,0x08),Buffer.from(String.fromCodePoint(n),'utf8'),u16(step-1));
    const values=Buffer.from(pcm.subarray(n*step*2,(n+1)*step*2)).swap16();
    const frame=cat(first,bytes(crc(first,8,0x07)),flacSubframe(values));
    samples.push(cat(frame,u16(crc(frame,16,0x8005))));
  }
  const total=BigInt(rate*seconds),streamInfo=cat(u16(step),u16(step),
    u24(Math.min(...samples.map(s=>s.length))),u24(Math.max(...samples.map(s=>s.length))),
    u64((BigInt(rate)<<44n)|(15n<<36n)|total),createHash('md5').update(pcm).digest());
  // dfLa is the FLAC metadata in a full box, including its last-block marker.
  return {samples,config:full('dfLa',0,bytes(0x80),u24(streamInfo.length),streamInfo)};
}
function visualEntry(config,color){
  const name=zeros(32),label=ascii('AV1');label.copy(name,1);name[0]=label.length;
  return box('av01',zeros(6),u16(1),zeros(16),u16(width),u16(height),
    words([0x00480000,0x00480000,0]),u16(1),name,u16(24),u16(65535),box('av1C',config),
    box('colr',color??cat(ascii('nclx'),u16(6),u16(6),u16(6),bytes(0))));
}
const audioEntry=config=>box('fLaC',zeros(6),u16(1),zeros(8),u16(1),u16(16),zeros(4),u32(rate*65536),config);
function sampleTable(entry,samples,offsets){
  return box('stbl',full('stsd',0,u32(1),entry),
    full('stts',0,words([1,samples.length,step])),
    // One sample per chunk. All AV1 frames are independent random-access points.
    full('stsc',0,words([1,1,1,1])),
    full('stsz',0,words([0,samples.length,...samples.map(sample=>sample.length)])),
    full('stco',0,words([offsets.length,...offsets])));
}
function track(id,video,entry,samples,offsets){
  const duration=rate*seconds;
  const header=full('tkhd',7,words([0,0,id,0,duration]),zeros(8),u16(0),u16(0),u16(video?0:256),u16(0),matrix,
    words([video?width*65536:0,video?height*65536:0]));
  const mediaHeader=full('mdhd',0,words([0,0,rate,duration]),u16(0x55c4),u16(0));
  const handler=full('hdlr',0,u32(0),ascii(video?'vide':'soun'),zeros(12),ascii(video?'VideoHandler\0':'SoundHandler\0'));
  const dataInfo=box('dinf',full('dref',0,u32(1),full('url ',1)));
  const mediaInfo=box('minf',video?full('vmhd',1,zeros(8)):full('smhd',0,zeros(4)),dataInfo,sampleTable(entry,samples,offsets));
  return box('trak',header,box('mdia',mediaHeader,handler,mediaInfo));
}
function mp4(video,audio,videoEntry){
  const ftyp=box('ftyp',ascii('isom'),u32(512),ascii('isomiso2av01mp41'));
  const movieHeader=full('mvhd',0,words([0,0,rate,rate*seconds,65536]),u16(256),zeros(10),matrix,zeros(24),u32(3));
  const offsetsVideo=Array(frames).fill(0),offsetsAudio=Array(frames).fill(0);
  const movie=()=>box('moov',movieHeader,track(1,true,videoEntry,video,offsetsVideo),track(2,false,audioEntry(audio.config),audio.samples,offsetsAudio));
  let offset=ftyp.length+movie().length+8;
  const media=[];
  for(let i=0;i<frames;i++){
    offsetsVideo[i]=offset;media.push(video[i]);offset+=video[i].length;
    offsetsAudio[i]=offset;media.push(audio.samples[i]);offset+=audio.samples[i].length;
  }
  return cat(ftyp,movie(),box('mdat',media));
}
async function board(tiles){
  const cellWidth=640,cellHeight=360,gutter=8;
  const input=tiles.map((image,i)=>({input:image,top:gutter+Math.floor(i/3)*(cellHeight+gutter),left:gutter+i%3*(cellWidth+gutter)}));
  return sharp({create:{width:cellWidth*3+gutter*4,height:cellHeight*4+gutter*5,channels:3,background:'#5e4036'}})
    .composite(input).png({compressionLevel:6,palette:false}).toBuffer();
}
async function receipt(){
  const outputs=[];
  for(const name of ['preview.mp4','storyboard.png']){
    const data=await readFile(new URL(name,import.meta.url));
    outputs.push({path:'out/'+name,bytes:data.length,sha256:createHash('sha256').update(data).digest('hex')});
  }
  const manifest={project:'样片·墨水口供',width,height,durationMs:seconds*1000,frameCount:frames,fps,rate,outputs};
  await writeFile(new URL('receipt.json',import.meta.url),JSON.stringify(manifest,null,2)+'\n');
}
async function renderFrame(index,budget){
  const raw=await (await scene(index/fps)).raw().toBuffer();
  const input={raw:{width,height,channels:3}};
  let quality=25,avif,encoded;
  // Target a per-frame byte ceiling so the complete film stays within 12 MiB.
  // Complex frames are retried at slightly lower quality before muxing.
  for(;;){
    avif=await sharp(raw,input).avif({quality,effort:0,chromaSubsampling:'4:2:0'}).toBuffer();
    encoded=av1Sample(avif);
    if(encoded.sample.length<=budget)break;
    if(quality===1)throw new Error('AV1 sample exceeds budget');
    quality=Math.max(1,quality-Math.max(1,Math.ceil((encoded.sample.length-budget)/2200)));
  }
  const tile=boardFrames.has(index)?await sharp(avif).resize(640,360).removeAlpha().png().toBuffer():undefined;
  return {...encoded,tile};
}
async function renderMovie(){
  const audio=flac(soundtrack());
  const audioBytes=audio.samples.reduce((sum,sample)=>sum+sample.length,0);
  const budget=Math.floor((sampleSizeLimit-audioBytes-64*1024)/frames);
  const video=[],tiles=new Map();
  let config,color;
  for(let index=0;index<frames;index+=2){
    const batch=await Promise.all(Array.from({length:Math.min(2,frames-index)},(_,j)=>renderFrame(index+j,budget)));
    for(const [j,frame] of batch.entries()){
      if(!config){
        config=cat(frame.config.subarray(0,4),sequenceHeader(frame.sample));
        color=frame.color;
      }else if(!frame.config.subarray(0,4).equals(config.subarray(0,4)))throw new Error('Inconsistent AV1 configuration');
      video.push(frame.sample);
      if(frame.tile)tiles.set(index+j,frame.tile);
    }
    if((index+2)%30===0)console.error(`Rendered ${index+2}/${frames}`);
  }
  const movie=mp4(video,audio,visualEntry(config,color));
  if(movie.length>sampleSizeLimit)throw new Error('MP4 exceeds 12 MiB');
  const storyboard=await board(times.map(t=>tiles.get(Math.round(t*fps))));
  await writeFile(new URL('preview.mp4',import.meta.url),movie);
  await writeFile(new URL('storyboard.png',import.meta.url),storyboard);
  await receipt();
  console.error(`MP4 ${movie.length} bytes. Storyboard ${storyboard.length} bytes.`);
}
const mode=process.argv[2];
if(mode==='mp4')await renderMovie();
else if(mode==='board'){
  const tiles=[];
  for(const time of times)tiles.push(await (await scene(Math.round(time*fps)/fps,640)).png().toBuffer());
  await writeFile(new URL('storyboard.png',import.meta.url),await board(tiles));
}else if(mode==='receipt')await receipt();
else if(mode==='audio')process.stdout.write(soundtrack());
else if(mode==='frame')process.stdout.write(await (await scene(Number(process.argv[3]))).png().toBuffer());
else if(mode==='rgb'){
  for(let i=0;i<frames;i++){
    const rgb=await (await scene(i/fps)).raw().toBuffer();
    if(!process.stdout.write(rgb))await once(process.stdout,'drain');
  }
}else throw new Error('Choose mp4 | board | receipt | frame <seconds> | rgb | audio');
