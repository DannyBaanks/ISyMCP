// The public ChatGPT bridge exposes only the iPhone catalogue, not the whole hub.
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { z } from 'zod';
import { fileURLToPath } from 'node:url';
import { hubBinaryPath } from '../hub/paths';
import catalog from './catalog.json';

export const IPHONE_INSTRUCTIONS = `iPhone real conectado a la computadora: usa iphone_status antes de empezar. Mira la pantalla con iphone_screenshot o iphone_list_elements antes de actuar y comprueba el resultado después; prefiere iphone_tap_element si hay texto. Las coordenadas son puntos. iphone_launch_app usa app (bundle ID real de iphone_list_apps), no bundle_id. Las acciones admiten then=elements o then=screenshot. Pide confirmación antes de pagar, borrar, enviar mensajes o cambiar cuentas o privacidad. Son herramientas directas sin turn_token. Si no hay dispositivo conectado, informa el estado real y pide conectarlo; no simules acciones.`;

type PhoneCall = (name: string, args: Record<string, unknown>) => Promise<CallToolResult>;
class IphoneHubConnection {
  private connection?: Promise<Client>;
  private async client(): Promise<Client> {
    if (!this.connection) {
      this.connection = (async () => {
        const client = new Client({ name:'isymcp-chatgpt-iphone',version:'1' });
        const root = fileURLToPath(new URL('../../',import.meta.url));
        const transport = new StdioClientTransport({ command:hubBinaryPath(root),args:['connect'],
          env:{...process.env,ISYMCP_HUB_NO_AUTOSTART:'1',ISYMCP_HUB_CONNECT_WAIT_MS:'0'} as Record<string,string>,stderr:'ignore' });
        client.onclose=()=>{this.connection=undefined;};
        try { await client.connect(transport,{timeout:5000}); return client; }
        catch(error) { await transport.close(); throw error; }
      })();
    }
    try{return await this.connection;}catch(error){this.connection=undefined;throw error;}
  }
  async call(name:string,args:Record<string,unknown>):Promise<CallToolResult> {
    const client=await this.client();
    // Never retry a phone action: a lost response does not prove it didn't run.
    return await client.callTool({name:'hub_execute',arguments:{server:'iphone',tool:name,arguments:args}},undefined,{timeout:120000}) as CallToolResult;
  }
  async close():Promise<void>{const pending=this.connection;this.connection=undefined;if(pending)try{await(await pending).close();}catch{}}
}

export function registerIphoneTools(server:McpServer,options:{call?:PhoneCall;env?:Record<string,string|undefined>}={}):string[] {
  const env=options.env||process.env;
  if(env.ISYMCP_DISABLE_IPHONE==='1')return [];
  const hub=new IphoneHubConnection();
  const call=options.call||((name,args)=>hub.call(name,args));
  const previous=server.server.onclose;
  server.server.onclose=()=>{previous?.();void hub.close();};
  const names:string[]=[];
  for(const tool of catalog.tools) {
    const schema=z.fromJSONSchema(tool.inputSchema as Parameters<typeof z.fromJSONSchema>[0]) as z.ZodObject<any>;
    server.registerTool(tool.name,{
      title:tool.annotations?.title||tool.name,
      description:tool.description+'\n\n'+(tool.name==='iphone_status'?IPHONE_INSTRUCTIONS:'iPhone real. Mira la pantalla antes de actuar y comprueba el resultado. Pide confirmación antes de pagar, borrar, enviar mensajes o cambiar cuentas/privacidad.'),
      inputSchema:schema,
    },async(input)=>{
      try{return await call(tool.name,input);}
      catch(error){return {isError:true,content:[{type:'text',text:'No se pudo completar la comunicación con el iPhone: '+(error instanceof Error?error.message:String(error))+'. Comprueba iphone_status antes de repetir una acción; su resultado puede ser desconocido.'}]};}
    });
    names.push(tool.name);
  }
  return names;
}
