// Local, opt-in live acceptance. No browser account automation or stored images as input.
import { chromium } from '@playwright/test';
import { spawn } from 'node:child_process';
import { mkdir, mkdtemp, readFile, writeFile, lstat, copyFile, readdir } from 'node:fs/promises';
import { resolve, join, dirname } from 'node:path';
import { randomUUID, createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { once } from 'node:events';
import { setTimeout as delay } from 'node:timers/promises';
import assert from 'node:assert/strict';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '../../..');
const instruction = "画一页横版中文自然笔记，题名《一片叶子的光合作用》。用一株向日葵和放大的叶片剖面说明物质的来去，米白纸面，水彩与钢笔，文字少而清晰。";
const material = "叶绿体吸收光能。根吸收水，叶片通过气孔吸收二氧化碳。光合作用制造糖类，释放氧气。";
let prompt;
const sha = b => createHash('sha256').update(b).digest('hex');
const limit = 32 * 1024 * 1024;
const resume=process.argv.length===4 && process.argv[2]==='--resume' && /^live-image-[a-zA-Z0-9]{6}$/.test(process.argv[3]);
if (!resume && (process.argv.length !== 3 || process.argv[2] !== '--generate-once')) {
  console.error('Run with --generate-once or --resume live-image-XXXXXX inside a Codex session. Deliver the live image_gen result in the request directory.');
  process.exit(2);
}
process.umask(0o077);
await mkdir(join(root, 'artifacts'), {recursive:true});
assert.ok((await lstat(join(root,'artifacts'))).isDirectory());
const out = resume ? join(root,'artifacts',process.argv[3]) : await mkdtemp(join(root,'artifacts/live-image-'));
const work = join(out,'request');
if(!resume) await mkdir(work);
for(const path of [out,work]) assert.ok((await lstat(path)).isDirectory());
console.log('Output',out);
if (resume) prompt=await readFile(join(out,'prompt.txt'),'utf8');

// The local Codex session receives this run's prompt and delivers the built-in
// image_gen tool output. No API secret, fixture, browser session or model fallback.
async function generateImage(run) {
  assert.equal(run.prompt,prompt);
  const reply = join(work,'response.json');
  console.log('Waiting for image_gen in local Codex session',run.run_id);
  const deadline = Date.now()+60*60*1000;
  while(Date.now()<deadline){
    const exists=await lstat(reply).catch(err=>{if(err.code!=='ENOENT')throw err;});
    if(!exists){await delay(600);continue;}
    assert.ok(exists.isFile() && exists.size < 2048);
    const response=JSON.parse(await readFile(reply,'utf8'));
    assert.equal(response.provider,'codex_image_gen');
    assert.equal(response.runId,run.run_id);
    assert.equal(response.promptSha256,run.prompt_sha256);
    const file=join(work,'generated.png');
    const st=await lstat(file);
    assert.ok(st.isFile() && st.size>0 && st.size<=limit);
    const bytes=await readFile(file);
    assert.equal(bytes.subarray(0,8).toString('hex'),'89504e470d0a1a0a');
    assert.equal(sha(bytes),response.sha256);
    await copyFile(file,join(out,'original.png'));
    return bytes;
  }
  throw Error('Timed out waiting for a new image from the local Codex session.');
}

const backend=spawn(join(root,'target/debug/entwurf-web'),['--data-dir',join(out,'store'),'--frontend',join(root,'apps/desktop/dist'),'--port','0'],{cwd:root,stdio:['ignore','pipe','inherit']});
let socket, browser, heartbeat;
try {
  const first=await Promise.race([once(backend.stdout,'data'),once(backend,'close')]);
  const base=String(first[0]).match(/http:\/\/127\.0\.0\.1:\d+/)?.[0];
  assert.ok(base,'Start the local HTTP binary first via cargo build --locked -p entwurf-web');
  const client=randomUUID();
  const headers={'X-Entwurf-Client':client};
  const bootstrap=await fetch(base+'/api/bootstrap',{headers});
  assert.ok(bootstrap.ok);
  headers['X-Entwurf-Session']=(await bootstrap.json()).session_token;
  const pairing=await fetch(base+'/api/automation/pairing',{headers});
  assert.ok(pairing.ok);
  const access=await pairing.json();
  assert.equal(new URL(access.websocket_url).host,new URL(base).host);
  socket=new WebSocket(access.websocket_url);
  const send=value=>socket.send(JSON.stringify(value));
  const ready=Promise.withResolvers(),start=Promise.withResolvers(),ack=Promise.withResolvers(),failure=Promise.withResolvers();
  failure.promise.catch(()=>{});
  let count=0,acks=0;
  const wait=(promise,ms)=>Promise.race([promise,failure.promise,delay(ms,null,{ref:false}).then(()=>{throw Error('Local phase timeout')})]);
  socket.onopen=()=>send({type:'authenticate',token:access.extension_token});
  socket.onerror=()=>failure.reject(Error('Local generation bridge closed'));
  socket.onmessage=ev=>{
    const m=JSON.parse(String(ev.data));
    if(m.type==='error')failure.reject(Error('Entwurf '+m.code));
    if(m.type==='authenticated'){
      send({type:'probe',available:true,reason:'codex_image_gen'});
      heartbeat=setInterval(()=>send({type:'keepalive'}),10000);
      ready.resolve();
    }
    if(m.type==='start'){count++;start.resolve(m.run)}
    if(m.type==='artifact_accepted'){acks++;ack.resolve(m.run_id)}
  };
  await wait(ready.promise,10000);
  browser=await chromium.launch({headless:true});
  const page=await browser.newPage({viewport:{width:1400,height:1060}});
  page.setDefaultTimeout(18000);
  const tasks=()=>page.getByRole('navigation').getByRole('button',{name:/^任务/}).click();
  let run;
  if (resume) {
    const projects=await readdir(join(out,'store/projects'));
    assert.equal(projects.length,1);
    assert.match(projects[0],/^[0-9a-f-]{36}$/);
    run=JSON.parse(await readFile(join(out,'run.json'),'utf8'));
    assert.equal(run.prompt_sha256,sha(prompt));
    await page.addInitScript(selection=>sessionStorage.setItem('entwurf.http-selection.v1',JSON.stringify(selection)),
      {root:'/projects/'+projects[0],taskId:run.task_id});
    await page.goto(base+'/');
    await tasks();
  } else {
    await page.goto(base+'/');
    await page.getByLabel('笔记内容',{exact:true}).waitFor();
    await page.evaluate(()=>localStorage.setItem('entwurf.theme','light'));
    await page.reload();
    await page.getByRole('button',{name:'添加资料',exact:true}).waitFor();
    await page.screenshot({path:join(out,'home.png')});
    await page.getByRole('button',{name:'添加资料',exact:true}).click();
    const chooser=page.waitForEvent('filechooser');
    await page.getByRole('button',{name:'添加本地文件'}).click();
    await (await chooser).setFiles({name:'向日葵.md',mimeType:'text/markdown',buffer:Buffer.from('# 光合作用\n\n'+material)});
    await page.getByText('向日葵.md',{exact:true}).waitFor();
    await page.getByLabel('笔记内容',{exact:true}).fill(instruction);
    await page.screenshot({path:join(out,'composer.png')});
    await page.getByRole('button',{name:'生成图片',exact:true}).click();
    run=await wait(start.promise,18000).catch(async error=>{
      await page.screenshot({path:join(out,'error.png')});
      console.error(await page.getByRole('alert').allTextContents());
      throw error;
    });
    prompt=run.prompt;
    assert.ok(prompt.includes(instruction) && prompt.includes('叶绿体吸收光能'));
    assert.equal(run.prompt_sha256,sha(prompt));
    await writeFile(join(out,'prompt.txt'),prompt);
    const selection=JSON.parse(await page.evaluate(()=>sessionStorage.getItem('entwurf.http-selection.v1')));
    assert.equal(selection.taskId,run.task_id);
    await writeFile(join(out,'selection.json'),JSON.stringify(selection));
    console.log('Entwurf request',run.run_id,run.prompt_sha256);
    await writeFile(join(out,'run.json'),JSON.stringify(run,null,2));
  }
  send({type:'status',run_id:run.run_id,phase:'generating',detail:'codex_image_gen'});
  const bytes=await generateImage(run);
  const sha256=sha(bytes);
  console.log('Generated',bytes.length,sha256);
  send({type:'artifact',run_id:run.run_id,task_id:run.task_id,base_version_id:run.base_version_id,mime_type:'image/png',sha256,bytes_base64:bytes.toString('base64')});
  assert.equal(await wait(ack.promise,55000),run.run_id);
  const image=page.getByRole('img',{name:/ChatGPT 生成图片/}).first();
  if(!resume) {
    await page.locator('.note-result img').first().waitFor();
    await page.screenshot({path:join(out,'result.png')});
  } else {
    await image.waitFor();
  }
  await page.reload();await tasks();await image.waitFor();
  await image.scrollIntoViewIfNeeded();
  await image.evaluate(img=>img.decode());
  const [width,height]=await image.evaluate(img=>[img.naturalWidth,img.naturalHeight]);
  assert.ok(width>0 && height>0);
  await page.screenshot({path:join(out,'webui.png')});
  const download=page.waitForEvent('download');
  await page.getByRole('button',{name:'下载原始图片'}).click();
  const saved=join(out,'download.png');
  await (await download).saveAs(saved);
  assert.equal(sha(await readFile(saved)),sha256);
  assert.equal(count,resume?0:1);assert.equal(acks,1);
  const record={provider:'codex_image_gen',transport:'entwurf local extension protocol',runId:run.run_id,taskId:run.task_id,version:run.base_version_id,promptSha256:run.prompt_sha256,sha256,width,height,bytes:bytes.length,resumed:resume,starts:count,acks,afterReload:true,downloadMatches:true};
  await writeFile(join(out,'receipt.json'),JSON.stringify(record,null,2));
  console.log('Verified',JSON.stringify(record));
} finally {
  clearInterval(heartbeat);
  socket?.close();
  await browser?.close();
  backend.kill('SIGINT');
}
