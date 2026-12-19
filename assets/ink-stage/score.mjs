// Original theatre Foley, marimba and two animal-like voices at 48 kHz.
export const seconds=12,fps=30,rate=48000;
export const lines=[
  {who:'puffer',text:'谁把海水染黑了？',show:[.57,2.21],start:.61,
   notes:[[-3,.19,'e'],[0,.16,'a'],[2,.19,'a'],[0,.17,'i'],[-2,.17,'a'],[3,.22,'e'],[7,.22,'e']]},
  {who:'fish',text:'不、不知道呀！',show:[2.92,4.70],start:2.95,
   notes:[[3,.16,'u'],[null,.21],[1,.13,'u'],[6,.14,'i'],[4,.18,'o'],[9,.32,'a']]},
  {who:'fish',text:'……这段能剪掉吗？',show:[9.05,11.46],start:9.40,
   notes:[[0,.18,'e'],[-3,.18,'a'],[-5,.23,'e'],[null,.12],[0,.17,'i'],[-2,.21,'o'],[5,.37,'a']]},
];
const syllables=lines.flatMap(({who,start,notes},phrase)=>{
  let at=start;
  return notes.map(([note,beat,vowel],index)=>{
    const cue={who,phrase,index,at,len:beat*.88,vowel,hz:(who==='fish'?376:217)*2**(note/12)};
    at+=beat;
    return cue;
  }).filter(c=>c.vowel);
});
const tau=Math.PI*2;
const cap=x=>Math.max(0,Math.min(1,x));
const ease=x=>cap(x)**2*(3-2*cap(x));
const envelope=(s,len,attack,release)=>ease(s/attack)*ease((len-s)/release);
export function lips(t,who){
  const cue=syllables.find(c=>c.who===who&&t>=c.at&&t<c.at+c.len);
  if(!cue)return 0;
  return Math.sin(Math.PI*(t-cue.at)/cue.len)**.56*(cue.vowel==='i'?.65:cue.vowel==='u'?.75:1);
}
export function soundtrack(){
  const out=new Float64Array(rate*seconds),voice=new Float64Array(out.length);
  let seed=777;
  const noise=()=>((seed=seed*16807%2147483647)/1073741824-1);
  function play(target,time,len,fn){
    const first=Math.round(time*rate),n=Math.round(len*rate);
    for(let i=0;i<n&&first+i<target.length;i++)if(first+i>=0)target[first+i]+=fn(i/rate,i/n);
  }
  const vowels={a:[820,1330],i:[410,2230],o:[510,940],u:[340,820],e:[610,1740]};
  // Short voiced notes with a rounded source spectrum and formant coloration.
  for(const {at,len,hz,vowel,who,phrase,index} of syllables){
    const [f1,f2]=vowels[vowel];
    const weights=Array.from({length:10},(_,i)=>{
      const f=hz*(i+1);
      const body=.65*Math.exp(-(((f-f1)/335)**2))+.23*Math.exp(-(((f-f2)/430)**2))+.56/(i+1);
      return body/(1+(f/3200)**4)/(1+i*.25);
    });
    let phase=0,filtered=0,second=0;
    const lowpass=1-Math.exp(-tau*3800/rate);
    play(voice,at,len,(s,x)=>{
      const slide=phrase===0?(index>4?.12:.035)*(x-.25):phrase===1?
        .034*Math.sin(51*s)+.08*x: index>=5?.14*x:-.07*x;
      phase+=tau*hz/rate*(1+slide+.019*Math.sin(x*5));
      let signal=0;
      for(let h=1;h<=weights.length;h++)signal+=weights[h-1]*Math.sin(h*phase);
      filtered+=lowpass*(signal-filtered);second+=lowpass*(filtered-second);
      return .31*second*envelope(s,len,.019,.04)*(1-.23*x)*(who==='puffer'?1.03:1);
    });
  }
  // Small wood-panel reflections keep the dialogue close to the stage.
  for(let i=0;i<voice.length;i++){
    const reflected=(voice[i-816]??0)*.075+(voice[i-1680]??0)*.039+(voice[i-2832]??0)*.021;
    out[i]+=voice[i]+reflected;
  }
  const duck=t=>{
    let factor=1;
    for(const line of lines){
      const [a,b]=line.show;
      if(t>a-.12&&t<b+.14)factor=Math.min(factor,1-.72*ease((t-a+.12)/.12)*ease((b+.14-t)/.14));
    }
    return factor;
  };
  const note=(t,f,amp=.115,len=.47)=>play(out,t,len,(s,x)=>amp*duck(t+s)*envelope(s,len,.008,.075)*
    (Math.sin(tau*f*s)*Math.exp(-4.3*x)+.21*Math.sin(tau*f*3.99*s)*Math.exp(-15*x)+.08*Math.sin(tau*f*9.05*s)*Math.exp(-29*x)));
  // Sparse marimba phrases, with room for the question and guilty pause.
  for(const [t,f,amp] of [[.09,523,.12],[.24,659,.12],[.42,784,.1],[1.98,652,.085],[2.15,587,.1],[2.37,440,.105],
    [4.35,392,.09],[4.55,440,.12],[4.82,523,.11],[5.09,349,.075],
    [6.73,262,.11],[7.03,392,.09],[7.4,440,.1],[7.69,523,.12],[8.06,392,.11],[8.34,330,.085],
    [10.96,392,.1],[11.15,523,.13],[11.34,659,.12],[11.54,523,.09]])note(t,f,amp);
  function brush(time,len,amp,cutoff){
    let smooth=0,slow=0;
    const a=1-Math.exp(-tau*cutoff/rate);
    play(out,time,len,(s,x)=>{
      smooth+=a*(noise()-smooth);slow+=.018*(smooth-slow);
      return amp*envelope(s,len,.065,.085)*(smooth*.65+slow*.35)*(.78+.22*Math.sin(tau*5.2*s));
    });
  }
  function wood(t,frequency,amp=.11){
    let smooth=0;
    play(out,t,.13,(s,x)=>{
      smooth+=.21*(noise()-smooth);
      return amp*envelope(s,.13,.003,.065)*Math.exp(-5.8*x)*
        (.72*Math.sin(tau*frequency*s)+.25*Math.sin(tau*frequency*1.74*s)+.25*smooth);
    });
  }
  function spring(t){
    let phase=0;
    play(out,t,.34,(s,x)=>{
      phase+=tau*(232+390*(1-x)*Math.sin(Math.PI*x))/rate;
      return .17*envelope(s,.34,.018,.09)*Math.exp(-2.2*x)*(Math.sin(phase)+.16*Math.sin(phase*2));
    });
  }
  function inkPop(t,amp){
    let water=0,phase=0;
    play(out,t,.20,(s,x)=>{
      water+=.14*(noise()-water);phase+=tau*(185+280*(1-x)**2)/rate;
      return amp*envelope(s,.20,.008,.08)*Math.exp(-3*x)*(water*.6+Math.sin(phase)*.6);
    });
  }
  brush(0,.60,.13,1200);brush(11.33,.64,.14,1050);
  brush(5.25,.35,.12,2300);
  brush(6.10,.27,.17,2000);brush(6.75,.25,.12,1800);
  for(const t of [2.13,2.69,5.20,5.79,7.02,7.44,8.35,8.85])wood(t,200+(t%1)*95,.115);
  wood(5.02,610,.11);wood(8.84,520,.1);
  for(const [t,a] of [[5.43,.13],[5.59,.10],[5.80,.15],[6.06,.24],[6.19,.19],[6.34,.10],[6.63,.08]])inkPop(t,a);
  spring(6.22);spring(7.04);
  // A quiet stage-room bed. The whole mix is softly limited and faded out.
  let air=0;
  play(out,0,seconds,(s,x)=>{
    air+=.0045*(noise()-air);
    return (.045*air+.012*Math.sin(tau*130.81*s)*(.6+.4*Math.cos(s*1.1)))*envelope(s,seconds,.12,.25);
  });
  const limited=new Float64Array(out.length);
  let peak=.01;
  for(let i=0;i<out.length;i++){
    limited[i]=Math.tanh(out[i]*1.45)*envelope(i/rate,seconds,.015,.075);
    peak=Math.max(peak,Math.abs(limited[i]));
  }
  const pcm=Buffer.alloc(out.length*2);
  const gain=Math.min(1.22,.88/peak);
  limited.forEach((v,i)=>pcm.writeInt16LE(Math.round(32767*v*gain),i*2));
  return pcm;
}
