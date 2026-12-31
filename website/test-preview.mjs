import {createRequire} from "node:module";
import {resolve,dirname,join} from "node:path";
import {pathToFileURL,fileURLToPath} from "node:url";
import {mkdirSync,existsSync,readFileSync} from "node:fs";
import assert from "node:assert/strict";
const require=createRequire(import.meta.url);
const {chromium}=require(process.env.PLAYWRIGHT_DIR||"playwright");
const root=dirname(fileURLToPath(import.meta.url));
const {version}=JSON.parse(readFileSync(join(root,"../chrome/extension/manifest.json"),"utf8"));
const links=new Set(["https://github.com/timbataos/auditor",`https://github.com/timbataos/auditor/releases/download/v${version}/auditor-chrome-${version}.zip`,`https://github.com/timbataos/auditor/releases/download/v${version}/auditor-transcription-${version}.zip`,"mailto:rock@ctrlrock.com"]);
const out=resolve(root,"../chrome/test-output/website");mkdirSync(out,{recursive:true});
const b=await chromium.launch({headless:true,channel:"chromium"});
try{
 const page=await b.newPage();
 for(const w of [375,768,1440]){
  await page.setViewportSize({width:w,height:900});
  for(const name of ["index","guide","privacy"]){
   await page.goto(pathToFileURL(join(root,name+".html")).href);
   assert.ok(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth+1),name+" overflow "+w);
   for(const a of await page.locator("a[href],img[src]").evaluateAll(es=>es.map(e=>e.getAttribute("href")||e.getAttribute("src")))){
    if(a.startsWith("#"))continue;
    if(a.startsWith("https://")||a.startsWith("mailto:")){assert.ok(links.has(a), "unexpected external link: "+a);continue;}
    assert.ok(existsSync(join(root,a)),a+" missing");
   }
   assert.equal(await page.locator("h1").count(),1);
   await page.screenshot({path:join(out,name+"-"+w+".png"),fullPage:true});
   console.log("PASS",name,w);
  }
 }
}finally{await b.close()}
