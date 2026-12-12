// Measurements on presentation-ordered thumbnails. Keep ordinal and PTS distinct.
export const pixels = 64 * 36 * 3;
export type Stamp = {frame:number; pts:number|null; seconds:number; end_seconds:number; timestamp_source:string};
export type Event = {kind:string; seconds:number; end_seconds:number; [key:string]:unknown};
export const round = (x:number) => Number(x.toFixed(6));

// Code-value luma proxy, not calibrated luminance or an HDR measurement.
function meanLuma(rgb:Buffer) {
 let sum=0;
 for(let i=0;i<pixels;i+=3) sum+=0.2126*rgb[i]+0.7152*rgb[i+1]+0.0722*rgb[i+2];
 return round(sum*3/pixels);
}

function difference(a:Buffer,b:Buffer) {
 let total=0, changed=0;
 for(let i=0;i<pixels;i+=3){
  const d=(Math.abs(a[i]-b[i])+Math.abs(a[i+1]-b[i+1])+Math.abs(a[i+2]-b[i+2]))/3;
  total+=d;
  if(d>=32) changed++;
 }
 return {mean_delta:round(total*3/pixels), fraction_changed:round(changed*3/pixels)};
}

export function scanVideo(raw:Buffer, stamps:Stamp[]) {
 if(raw.length!==pixels*stamps.length) throw Error('frame_count_mismatch');
 const at=(i:number)=>raw.subarray(i*pixels,(i+1)*pixels);
 const frames=stamps.map((stamp,i)=>({...stamp,mean_luma_8bit:meanLuma(at(i)),...difference(at(i),at(Math.max(0,i-1)))}));
 const events:Event[]=[];
 for(let i=1;i<frames.length;i++) {
  const f=frames[i];
  if(f.mean_delta<9 && f.fraction_changed<0.012) continue;
  // A short excursion must return close to the *same* pre-event image.
  let back=0;
  for(let k=i+1;k<=i+3 && k<frames.length;k++) {
   const d=difference(at(i-1),at(k));
   if(d.mean_delta<=f.mean_delta*0.25 && d.fraction_changed<=f.fraction_changed*0.25) {
    back=k;break;
   }
  }
  const inspect=[i-1,i,...(back?[back]:i+1<frames.length?[i+1]:[])];
  events.push({...f,kind:back?'brief_change':f.mean_delta>=32?'cut_candidate':'change',
    end_seconds:back?frames[back].seconds:f.end_seconds,
    last_frame:back?back-1:i, frame_count:back?back-i:1, inspect,
    context_luma_8bit:inspect.map(n=>frames[n].mean_luma_8bit)});
  if(back) i=back;
 }
 return {events,frames};
}

const rate=16000, block=320;
export function scanAudio(pcm:Buffer, channels:number, start:number) {
 const count=pcm.length/(4*channels);
 if(!count||!Number.isInteger(count)) throw Error('audio_decode');
 const events:Event[]=[];
 const time=(n:number)=>round(start+n/rate);
 for(let channel=0;channel<channels;channel++) {
  let begin=0, sum=0, peak=0, crossings=0, state='';
  function flush(end:number) {
   if(end<=begin)return;
   events.push({kind:state.split('/')[0],channel,seconds:time(begin),end_seconds:time(end),
    rms:round(Math.sqrt(sum/(end-begin))),peak:round(peak),possible_clipping:peak>=0.999,
    zero_crossings_per_second:round(crossings*rate/(end-begin))});
   begin=end; sum=peak=crossings=0;
  }
  for(let i=0;i<count;i+=block) {
   const end=Math.min(i+block,count);
   let energy=0, max=0, changes=0, previous=0;
   for(let n=i;n<end;n++) {
    const v=pcm.readFloatLE((n*channels+channel)*4);
    if(!Number.isFinite(v)) throw Error('audio_decode');
    energy+=v*v; max=Math.max(max,Math.abs(v));
    if(n>i && (v<0)!==(previous<0)) changes++;
    previous=v;
   }
   const rms=Math.sqrt(energy/(end-i));
   const next=rms<0.00316228?'quiet':'activity/'+Math.round(changes/8)+'/'+(max>=0.999);
   if(next!==state) {flush(i);state=next;}
   sum+=energy;peak=Math.max(peak,max);crossings+=changes;
  }
  flush(count);
 }
 return {events,decoded_seconds:round(count/rate)};
}
