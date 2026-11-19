// Isolated browser layout fixture using the actual shipped CSS and Modal body.
// This is not a replacement DSH GUI and never reads or deletes a real note.
import http from 'node:http'
import fs from 'node:fs'
import { fileURLToPath } from 'node:url'

export function layoutFixture() {
  const source = fs.readFileSync(new URL('../client.js', import.meta.url), 'utf8')
  const begin = source.indexOf('const CSS = `') + 'const CSS = `'.length
  const css = source.slice(begin, source.indexOf('`', begin))
  const modal = source.match(/    function Modal\([\s\S]+?\n    }/)[0]
  return `<!doctype html><html><head><meta charset="utf-8"><style>html,body,#fixture{margin:0;width:100%;height:100%;overflow:hidden} :root{--dsw-alias-bg-overlay:white;--dsw-alias-bg-base:white;--dsw-alias-label-primary:black;--dsw-alias-border-l1:#ddd;--dsw-alias-border-l2:#aaa}${css}</style></head><body><div id="fixture"></div><script>
const useEffect=()=>{}; const cls=(...a)=>a.filter(Boolean).join(' ');
const h=(tag,props,...children)=>{const e=document.createElement(tag);for(const [k,v] of Object.entries(props||{})){if(k==='className')e.className=v;else if(k.startsWith('on')&&typeof v==='function')e.addEventListener(k.slice(2).toLowerCase(),v);else if(v!==undefined&&v!==null)e.setAttribute(k,String(v))}for(const c of children.flat(Infinity)){if(c!==null&&c!==undefined)e.append(c instanceof Node?c:document.createTextNode(String(c)))}return e};
${modal}
window.runLayoutTests=async()=>{
 const out=[];
 for(const scale of [1,1.25,1.5,1.75,2])for(const height of [300,4000])for(const scroll of [0,600]){
  const fixture=document.getElementById('fixture');fixture.replaceChildren();
  const app=h('div',{className:'dsan'});app.style.zoom=String(scale);app.style.setProperty('--dsan-zoom',String(scale));
  const area=h('div',{className:'dsan-content-area'}),body=h('div',{className:'dsan-body'}),page=h('div',{className:'dsan-page dsan-note-page'});
  const long=h('article');long.style.height=height+'px';long.textContent='真实 Modal/CSS 的隔离滚动布局回归';page.append(long);body.append(page);area.append(body);app.append(area);fixture.append(app);
  body.scrollTop=scroll;
  page.append(Modal({title:'删除这篇笔记？',children:'会移到隐藏的废纸篓，可以撤销。',footer:[h('button',{},'取消'),h('button',{},'删除')],onClose:()=>{}}));
  await new Promise(requestAnimationFrame);
  const rect=document.querySelector('[role=dialog]').getBoundingClientRect(),overlay=document.querySelector('.dsan-overlay').getBoundingClientRect();
  const dx=Math.abs(rect.left+rect.width/2-innerWidth/2),dy=Math.abs(rect.top+rect.height/2-innerHeight/2);
  out.push({scale,height,scroll:body.scrollTop,dx,dy,overlayHeight:overlay.height,viewportHeight:innerHeight,pass:dx<2&&dy<2&&rect.top>=0&&rect.bottom<=innerHeight+1});
 }
 window.layoutResults=out;return out;
};
</script></body></html>`
}
if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const server = http.createServer((req, res) => { res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' }); res.end(layoutFixture()) })
  server.listen(0, '127.0.0.1', () => console.log(`LAYOUT_FIXTURE_URL=http://127.0.0.1:${server.address().port}`))
}
