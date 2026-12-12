import { expect,test } from 'bun:test';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';

test('follow-up pilot serializes simultaneous calls in a synthetic-only MCP',async()=>{
 const client=new Client({name:'pilot-test',version:'1'});
 const transport=new StdioClientTransport({command:process.execPath,cwd:mkdtempSync(join(tmpdir(),'video-pilot-')),
  args:[join(import.meta.dir,'../scripts/video2/pilot-server.ts'),'B','--serialize']});
 try {
  await client.connect(transport);
  expect((await client.listTools()).tools.map(t=>t.name).sort()).toEqual(['audio','inspect','visual']);
  const replies=await Promise.all(['audio','visual','inspect'].map(name=>client.callTool({
   name,arguments:name==='inspect'?{frames:[5]}:{}
  })));
  for(const r of replies)expect(r.isError).not.toBe(true);
  expect((replies[2].content as any[])[1].type).toBe('image');
  for(let i=0;i<5;i++) expect((await client.callTool({name:'visual',arguments:{}})).isError).not.toBe(true);
  expect((await client.callTool({name:'visual',arguments:{}})).isError).toBe(true);
 } finally {await client.close();}
},15000);
