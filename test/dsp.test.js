const D=require('../js/dsp.js');
for (const sr of [44100,48000]) for (const f of [82.4,110,196,261.6,440,880]) {
  const A=D.createAnalyzer(sr); let ph=0,last;
  for(let k=0;k<20;k++){const s=new Float32Array(512);for(let i=0;i<512;i++){ph+=2*Math.PI*f/sr;s[i]=0.5*Math.sin(ph)+0.25*Math.sin(2*ph)+0.15*Math.sin(3*ph);}A.push(s);last=A.frame();}
  const pk=last.spec.indexOf(Math.max(...last.spec));
  console.log(sr,f,'->',last.f0&&last.f0.toFixed(2),'rms',last.rmsDb.toFixed(2),'peak',(pk*last.binHz).toFixed(1),last.spec[pk].toFixed(2),'ap',last.aperiodicity.toFixed(3));
}
// noise + silence
const A=D.createAnalyzer(48000);let r;for(let k=0;k<10;k++){const s=new Float32Array(512).map(()=>Math.random()*0.2-0.1);A.push(s);r=A.frame();}console.log('noise',r.f0,r.voiced,r.rmsDb.toFixed(1));
const B=D.createAnalyzer(48000);for(let k=0;k<10;k++){B.push(new Float32Array(512));r=B.frame();}console.log('silence',r.f0,r.rmsDb);
const t=Date.now();for(let k=0;k<200;k++){A.push(new Float32Array(512).map(()=>Math.random()*0.2-0.1));A.frame();}console.log('ms/frame',(Date.now()-t)/200);
// centroid: pure sine → centroid ≈ its frequency; white noise → ≈ middle of band
{const A=D.createAnalyzer(48000);let ph=0,r;for(let k=0;k<12;k++){const s=new Float32Array(512);for(let i=0;i<512;i++){ph+=2*Math.PI*1000/48000;s[i]=0.5*Math.sin(ph);}A.push(s);r=A.frame();}console.log('centroid sine1k',r.centroid.toFixed(0));}
{const A=D.createAnalyzer(48000);let r;for(let k=0;k<12;k++){A.push(new Float32Array(512).map(()=>Math.random()-0.5));r=A.frame();}console.log('centroid noise',r.centroid.toFixed(0),'(expect ~4025)');}
{const A=D.createAnalyzer(48000);let r;for(let k=0;k<12;k++){A.push(new Float32Array(512));r=A.frame();}console.log('centroid silence',r.centroid);}
