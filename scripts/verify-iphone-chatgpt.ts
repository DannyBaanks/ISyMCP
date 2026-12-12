// Explicit live check: status first, then a screenshot only when requested.
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';
const client=new Client({name:'isymcp-iphone-verification',version:'1'});
try {
 await client.connect(new StdioClientTransport({command:process.execPath,args:[fileURLToPath(new URL('../src/mcp/main.ts',import.meta.url)),'--contract','native'],env:process.env as Record<string,string>,stderr:'ignore'}),{timeout:10000});
 const tools=(await client.listTools()).tools;
 const phone=tools.filter(t=>t.name.startsWith('iphone_'));
 if(phone.length!==17)throw new Error(`Expected 17 phone tools, got ${phone.length}`);
 console.log(JSON.stringify({phoneTools:phone.map(t=>t.name),totalTools:tools.length}));
 const status=await client.callTool({name:'iphone_status',arguments:{}});
 console.log(JSON.stringify({status}));
 if(status.isError)throw new Error('Phone status failed');
 if(process.argv.includes('--screenshot')) {
  const result=await client.callTool({name:'iphone_screenshot',arguments:{}},undefined,{timeout:120000});
  const images=(result.content as any[]).filter(c=>c.type==='image');
  console.log(JSON.stringify({screenshot:{isError:result.isError||false,images:images.map(c=>({mimeType:c.mimeType,bytes:Buffer.from(c.data,'base64').length,sha256:createHash('sha256').update(Buffer.from(c.data,'base64')).digest('hex')})),text:(result.content as any[]).filter(c=>c.type==='text').map(c=>c.text)}}));
  if(result.isError||!images.length)throw new Error('No real screenshot returned');
  // Image contents stay in memory; logs contain only format, size and digest.
 }
} finally {await client.close();}
