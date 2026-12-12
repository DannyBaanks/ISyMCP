import { run } from '../../src/media/process';

export const truth={visual:[[.20,.24],[.68,.76],[1.36,1.48]],audio:[[.40,.80],[1.20,1.60]]};
export async function fixture(path:string) {
 const light="drawbox=c=white:t=fill:enable='eq(n,5)+between(n,17,18)+between(n,34,36)'";
 const tone="aevalsrc='0.35*sin(2*PI*440*t)*(between(n,6400,12799)+between(n,19200,25599))':s=16000:d=2";
 await run('ffmpeg',['-nostdin','-v','error','-f','lavfi','-i','color=black:s=320x180:r=25:d=2,'+light,
  '-f','lavfi','-i',tone,'-threads','1','-c:v','libx264','-bf','2','-g','50','-sc_threshold','0',
  '-c:a','pcm_s16le','-fflags','+bitexact',path]);
}
