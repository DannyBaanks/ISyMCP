import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { MediaCatalog, digest } from '../../src/media/catalog';
import { fixture } from './fixture';

const root=join(import.meta.dir,'../../.test-tmp');
mkdirSync(root,{recursive:true});
const dir=mkdtempSync(join(root,'video2-'));
const home=join(dir,'state');
const source=join(dir,'sample.mkv');
await fixture(source);
const asset=await new MediaCatalog(home).add(source);
const client=new Client({name:'local-evidence-demo',version:'2'});
const transport=new StdioClientTransport({command:process.execPath,args:[join(import.meta.dir,'../../src/mcp/media.ts')],
 env:{...process.env,ISYMCP_MEDIA_HOME:home,CODEX_WEB_HTTP_HOME:home} as Record<string,string>});
const save=(name:string,bytes:string|Buffer)=>writeFileSync(join(dir,name),bytes,{flag:'wx',mode:0o600});
try {
 await client.connect(transport);
 async function request(name:string,params={}) {
  const r=await client.callTool({name,arguments:{asset_id:asset.id,...params}});
  if(!Array.isArray(r.content)||r.content[0]?.type!=='text'||r.isError)throw Error(name+' failed');
  const metadata=JSON.parse(r.content[0].text);
  if(metadata.sha256!==asset.sha256)throw Error('Asset mismatch');
  return {metadata,images:r.content.slice(1)};
 }
 const {metadata}=await request('video_evidence');
 save('timeline.json',JSON.stringify(metadata,null,2));
 console.log(metadata.version,metadata.coverage.frames_scanned,'frames');
 for(const item of metadata.items){
  if(item.kind==='quiet')continue;
  console.log(item.kind,item.seconds,item.end_seconds);
  if(!item.inspect)continue;
  const slice=await request('video_inspect',{frames:item.inspect});
  save('inspect-'+item.frame+'.json',JSON.stringify(slice.metadata,null,2));
  for(const [i,image] of slice.images.entries()) {
   const jpg=Buffer.from(image.data,'base64'), info=slice.metadata.artifacts[i];
   if(digest(jpg)!==info.sha256)throw Error('Image digest mismatch');
   save('frame-'+info.frame+'.jpg',jpg);
  }
 }
 const sheet=await request('video_contact_sheet',{start_seconds:0,end_seconds:2,columns:4});
 save('baseline.jpg',Buffer.from(sheet.images[0].data,'base64'));
 console.log('Evidence:',dir);
} finally {await client.close();}
