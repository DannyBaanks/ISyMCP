// Refresh only the iPhone tool definitions from the local hub. No device actions.
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { hubBinaryPath } from '../src/hub/paths';
const root=fileURLToPath(new URL('..',import.meta.url));
const client=new Client({name:'isymcp-iphone-catalog',version:'1'});
const payload=(r:any)=>r.structuredContent||JSON.parse(r.content.find((c:any)=>c.type==='text').text);
try{
 await client.connect(new StdioClientTransport({command:hubBinaryPath(root),args:['connect'],env:{...process.env,ISYMCP_HUB_NO_AUTOSTART:'1',ISYMCP_HUB_CONNECT_WAIT_MS:'0'} as Record<string,string>,stderr:'ignore'}),{timeout:5000});
 const inventory=payload(await client.callTool({name:'hub_discover',arguments:{server:'iphone',limit:100}}));
 const definitions=await Promise.all(inventory.tools.map(async(t:any)=>payload(await client.callTool({name:'hub_describe',arguments:{server:'iphone',tool:t.name}})).tool));
 if(!definitions.length||definitions.some((t:any)=>!t.name.startsWith('iphone_')||t.inputSchema?.type!=='object'))throw new Error('Unexpected iPhone catalogue');
 await Bun.write(new URL('../src/iphone/catalog.json',import.meta.url),JSON.stringify({server:'iphone',version:inventory.server_info?.version,instructions:inventory.instructions,tools:definitions},null,2)+'\n');
 console.log(JSON.stringify({server:'iphone',tools:definitions.length,deviceActions:0}));
}finally{await client.close();}
