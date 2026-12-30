import { spawn, execSync } from 'node:child_process';
import { createServer } from 'node:http';
import { readFileSync, writeFileSync, existsSync, mkdirSync } from 'node:fs';
import { extname } from 'node:path';
const T={'.html':'text/html','.js':'text/javascript'};
createServer((q,r)=>{const f='gestos'+(q.url.split('?')[0]==='/'?'/index.html':q.url.split('?')[0]);if(!existsSync(f))return r.writeHead(404).end();r.writeHead(200,{'content-type':T[extname(f)]??'text/plain'});r.end(readFileSync(f));}).listen(8080);
mkdirSync('capturas',{recursive:true});
spawn('safaridriver',['-p','4444'],{stdio:'inherit'});
const dormir=(m)=>new Promise(r=>setTimeout(r,m));await dormir(2000);
const w=async(m,ruta,cuerpo)=>{const r=await fetch('http://127.0.0.1:4444'+ruta,{method:m,body:cuerpo?JSON.stringify(cuerpo):undefined,headers:{'content-type':'application/json'}});const j=await r.json();if(j.value?.error)throw new Error(`${ruta}: ${j.value.error} ${j.value.message}`);return j.value;};
const s=await w('POST','/session',{capabilities:{alwaysMatch:{browserName:'safari',platformName:'iOS','safari:useSimulator':true,'safari:deviceType':'iPhone'}}});
console.log(JSON.stringify(s.capabilities));const b=`/session/${s.sessionId}`;
const js=(script,...args)=>w('POST',b+'/execute/sync',{script,args});
const foto=async(n)=>writeFileSync(`capturas/${n}.png`,Buffer.from(await w('GET',b+'/screenshot'),'base64'));
const dedos=async(desde,hasta,pasos=10)=>w('POST',b+'/actions',{actions:desde.map((d,n)=>({type:'pointer',id:'d'+n,parameters:{pointerType:'touch'},actions:[{type:'pointerMove',duration:0,x:d[0],y:d[1]},{type:'pointerDown',button:0},...Array.from({length:pasos},(_,i)=>({type:'pointerMove',duration:40,x:Math.round(d[0]+(hasta[n][0]-d[0])*(i+1)/pasos),y:Math.round(d[1]+(hasta[n][1]-d[1])*(i+1)/pasos)})),{type:'pointerUp',button:0}]}))});
let mal=0;
for(const v of ['actual','nueva'].filter(v=>existsSync(`gestos/${v}.js`))){
  await w('POST',b+'/url',{url:`http://127.0.0.1:8080/?v=${v}`});await dormir(3000);
  console.log(`\n== ${v}`,JSON.stringify(await js('return [globalThis.lista, document.querySelector("video").videoWidth, innerWidth, innerHeight, visualViewport.scale, registro.slice(0,5)]')));
  const probar=async(n,a,z)=>{await js('registro.length=0;ordenes.length=0');try{await dedos(a,z);}catch(e){console.log('  acciones:',e.message);}await dormir(400);
    const r=await js('return {t:document.querySelector("video").style.transform,z:visualViewport.scale,o:ordenes,r:registro}');console.log(`-- ${n}: transform="${r.t}" zoomPagina=${r.z} ordenes=${JSON.stringify(r.o).slice(0,300)}`);console.log(r.r.slice(0,14).join('\n'));console.log(`   ... ${r.r.length} avisos`);await foto(`${v}-${n}`);return r;};
  const cx=195,cy=380;
  const a=await probar('ampliar',[[cx,cy-60],[cx,cy+60]],[[cx,cy-200],[cx,cy+200]]);
  await probar('mover',[[cx-40,cy],[cx+40,cy]],[[cx+20,cy+30],[cx+100,cy+30]]);
  await probar('tocar',[[150,cy]],[[150,cy]]);
  await probar('juntar',[[cx,cy-200],[cx,cy+200]],[[cx,cy-40],[cx,cy+40]]);
  if(!/scale\((1\.[5-9]|[2-9])/.test(a.t)){console.log(`${v}: NO AMPLIA`);mal++;}
}
await w('DELETE',b).catch(()=>{});process.exit(mal?1:0);
