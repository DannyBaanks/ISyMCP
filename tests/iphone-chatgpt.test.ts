import {afterEach,expect,it} from 'bun:test';
import {McpServer} from '@modelcontextprotocol/sdk/server/mcp.js';
import {Client} from '@modelcontextprotocol/sdk/client/index.js';
import {InMemoryTransport} from '@modelcontextprotocol/sdk/inMemory.js';
import {registerIphoneTools} from '../src/iphone/register';
const close: Array<()=>Promise<void>>=[];
afterEach(async()=>{for(const f of close.splice(0))await f();});
async function connect(call:any){const server=new McpServer({name:'iphone-proxy-test',version:'1'});registerIphoneTools(server,{call});const client=new Client({name:'test',version:'1'});const [a,b]=InMemoryTransport.createLinkedPair();await Promise.all([client.connect(a),server.connect(b)]);close.push(()=>client.close(),()=>server.close());return client;}
it('advertises the real phone tools and keeps launch_app parameters validated',async()=>{
 const calls:any[]=[];const client=await connect(async(name:string,args:any)=>{calls.push({name,args});return {content:[{type:'text',text:'accepted'}]};});
 const names=(await client.listTools()).tools.map(t=>t.name);
 expect(names).toContain('iphone_screenshot');expect(names).toContain('iphone_tap_element');expect(names).toContain('iphone_batch');expect(names).not.toContain('hub_execute');expect(names.length).toBe(17);
 const bad=await client.callTool({name:'iphone_launch_app',arguments:{bundle_id:'example.app'}});expect(bad.isError).toBe(true);expect(calls.length).toBe(0);
 await client.callTool({name:'iphone_launch_app',arguments:{app:'example.app',then:'elements'}});
 expect(calls).toHaveLength(1);
 expect(calls[0].name).toBe('iphone_launch_app');
 expect(calls[0].args).toMatchObject({app:'example.app',then:'elements'});
 expect(calls[0].args.then_settle).toBe(1.5);
});
it('preserves screenshot images and upstream provenance instead of JSON-encoding them',async()=>{
 const result={content:[{type:'text',text:'captura de prueba'},{type:'image',data:'aGVsbG8=',mimeType:'image/jpeg'}],_meta:{provenance:{untrusted_content:true}}};
 const client=await connect(async()=>result);const output=await client.callTool({name:'iphone_screenshot',arguments:{}});
 expect(output.content).toEqual(result.content);expect(output._meta).toEqual(result._meta);
});
it('preserves disconnected-phone errors without inventing success',async()=>{
 const client=await connect(async()=>({isError:true,content:[{type:'text',text:'Phone not connected'}]}));
 const r=await client.callTool({name:'iphone_status',arguments:{}});expect(r.isError).toBe(true);expect(r.content).toEqual([{type:'text',text:'Phone not connected'}]);
});
it('can disable phone exposure without connecting to the hub',()=>{
 const server=new McpServer({name:'disabled',version:'1'});
 expect(registerIphoneTools(server,{env:{ISYMCP_DISABLE_IPHONE:'1'},call:async()=>{throw new Error('must not connect');}})).toEqual([]);
});
it('does not retry an action after losing the upstream response',async()=>{
 let attempts=0;const client=await connect(async()=>{attempts++;throw new Error('connection closed');});
 const result=await client.callTool({name:'iphone_tap',arguments:{x:10,y:20}});
 expect(attempts).toBe(1);expect(result.isError).toBe(true);
 expect(JSON.stringify(result.content)).toContain('resultado puede ser desconocido');
});
