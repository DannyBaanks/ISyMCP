// A closed synthetic instrument. No path, URL or catalog identifier from the model.
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { join } from 'node:path';
import { appendFileSync, mkdtempSync } from 'node:fs';
import { z } from 'zod';
import { fixture } from './fixture';
import { MediaCatalog } from '../../src/media/catalog';
import { MediaService } from '../../src/media/service';

const lane=process.argv[2];
if(!['B','C'].includes(lane))throw Error('Use B or C');
const root=mkdtempSync(join(process.cwd(),'synthetic-'));
process.env.CODEX_WEB_HTTP_HOME=root;
const path=join(root,'sample.mkv');
await fixture(path);
const service=new MediaService(new MediaCatalog(root));
const asset=await service.catalog.add(path);
const server=new McpServer({name:'observation',version:'1.0.0'});
const annotations={readOnlyHint:true,destructiveHint:false,openWorldHint:false,idempotentHint:true};
let calls=0,bytes=0;
let pending=Promise.resolve();
function call(tool:string,params:Record<string,unknown>):Promise<any> {
 if(process.argv[3]!=='--serialize')return measure(tool,params);
 const next=pending.then(()=>measure(tool,params));
 pending=next.then(()=>{},()=>{});
 return next;
}
async function measure(tool:string,params:Record<string,unknown>):Promise<any> {
 if(++calls>8)throw Error('Call budget');
 const start=performance.now();
 const reply=await service.call(tool,{asset_id:asset.id,...params});
 const size=Buffer.byteLength(JSON.stringify(reply));
 bytes+=size;
 const images=reply.content.filter(c=>c.type==='image').map(c=>Buffer.byteLength(c.data!,'base64'));
 const record={tool,params,sha256:asset.sha256,size,images,ms:Math.round(performance.now()-start),ok:!reply.isError};
 appendFileSync(join(process.cwd(),'calls.jsonl'),JSON.stringify(record)+'\n',{mode:0o600});
 if(bytes>6*1024*1024)throw Error('Byte budget');
 return reply;
}
server.registerTool('visual',{annotations,description:'Evidencia visual del clip completo de 2 s. Los tiempos de muestreo pueden ser aproximados.',
 inputSchema:{}},async()=>lane==='B'?call('video_evidence',{}):call('video_contact_sheet',{start_seconds:0,end_seconds:2,columns:4}));
server.registerTool('audio',{annotations,description:'Actividad acústica del clip completo, sin reconocimiento de voz.',
 inputSchema:{}},async()=>call('audio_segments',{start_seconds:0,end_seconds:2}));
if(lane==='B')server.registerTool('inspect',{annotations,description:'Obtén JPEG exactos con los números de cuadro devueltos por visual, hasta tres por llamada.',
 inputSchema:{frames:z.array(z.number().int().min(0).max(49)).min(1).max(3)}},async({frames})=>call('video_inspect',{frames}));
await server.connect(new StdioServerTransport());
