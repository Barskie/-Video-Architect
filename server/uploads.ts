/**
 * Upload links: a chat assistant (Grok, Claude, ChatGPT…) can't hand a file
 * from the user's computer to a remote MCP server, so it creates a link, the
 * user opens it and drops their footage/B-roll there, and the assistant
 * reads back the media ids. Links are unguessable and expire.
 */
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

export interface UploadLink {
  id: string;
  label: string;
  createdAt: string;
  expiresAt: string;
  mediaIds: string[];
}

const ID_RE = /^upl_[a-f0-9]{32}$/;
const MAX_LINKS = 500;

export class UploadLinks {
  private links = new Map<string, UploadLink>();
  private readonly file: string;

  constructor(dir: string) {
    fs.mkdirSync(dir, { recursive: true });
    this.file = path.join(dir, "upload-links.json");
    try {
      for (const l of JSON.parse(fs.readFileSync(this.file, "utf8")) as UploadLink[]) this.links.set(l.id, l);
    } catch {
      /* first run */
    }
  }

  static isValidId(id: string): boolean {
    return ID_RE.test(id);
  }

  create(label = "", ttlHours = 24): UploadLink {
    this.prune();
    const now = Date.now();
    const link: UploadLink = {
      id: `upl_${crypto.randomBytes(16).toString("hex")}`,
      label: label.slice(0, 200),
      createdAt: new Date(now).toISOString(),
      expiresAt: new Date(now + Math.max(1, Math.min(168, ttlHours)) * 3_600_000).toISOString(),
      mediaIds: [],
    };
    this.links.set(link.id, link);
    this.save();
    return link;
  }

  /** The link if it exists and hasn't expired. */
  get(id: string): UploadLink | undefined {
    const l = UploadLinks.isValidId(id) ? this.links.get(id) : undefined;
    return l && Date.parse(l.expiresAt) > Date.now() ? l : undefined;
  }

  /** Even expired links can be read back (so the assistant still finds the files). */
  peek(id: string): UploadLink | undefined {
    return UploadLinks.isValidId(id) ? this.links.get(id) : undefined;
  }

  addMedia(id: string, mediaId: string) {
    const l = this.links.get(id);
    if (!l) return;
    l.mediaIds.push(mediaId);
    this.save();
  }

  private prune() {
    const week = Date.now() - 7 * 86_400_000;
    for (const [id, l] of this.links) if (Date.parse(l.expiresAt) < week) this.links.delete(id);
    while (this.links.size >= MAX_LINKS) this.links.delete(this.links.keys().next().value!);
  }

  private save() {
    const tmp = `${this.file}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify([...this.links.values()], null, 2));
    fs.renameSync(tmp, this.file);
  }
}

/** The page the user opens. Uploads each file as a raw POST to the same URL. */
export function uploadPage(link: UploadLink, maxMb: number): string {
  const esc = (s: string) => s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Upload to Video Architect</title><meta name="robots" content="noindex">
<style>
:root{color-scheme:light dark;--bg:#0b0d10;--fg:#e8eaed;--muted:#9aa0a6;--line:#2a2f36;--acc:#facc15}
@media (prefers-color-scheme:light){:root{--bg:#fafafa;--fg:#111;--muted:#555;--line:#ddd;--acc:#ca8a04}}
body{margin:0;background:var(--bg);color:var(--fg);font:16px/1.5 system-ui,sans-serif;display:flex;justify-content:center}
main{width:min(560px,100% - 32px);padding:40px 0}
h1{font-size:22px;margin:0 0 4px}p{color:var(--muted);margin:0 0 20px}
label.drop{display:block;border:2px dashed var(--line);border-radius:14px;padding:36px 16px;text-align:center;cursor:pointer}
label.drop.on{border-color:var(--acc)}input{display:none}
ul{list-style:none;padding:0;margin:20px 0 0}li{display:flex;justify-content:space-between;gap:12px;padding:10px 0;border-bottom:1px solid var(--line);font-size:14px}
li span:last-child{color:var(--muted);white-space:nowrap}.ok{color:#22c55e!important}.err{color:#ef4444!important}
.done{margin-top:20px;padding:12px 14px;border-radius:10px;border:1px solid var(--line);display:none}
</style></head><body><main>
<h1>Upload your files</h1>
<p>${link.label ? esc(link.label) + " · " : ""}Footage, B-roll images/clips or music, up to ${maxMb} MB each. Link expires ${esc(new Date(link.expiresAt).toUTCString())}.</p>
<label class="drop" id="drop">Tap to choose files, or drop them here<input id="f" type="file" multiple accept="video/*,image/*,audio/*"></label>
<ul id="list"></ul>
<div class="done" id="done">Uploaded. Go back to your assistant and say <b>“done”</b>, and it will pick the files up.</div>
<script>
const list=document.getElementById('list'),drop=document.getElementById('drop'),done=document.getElementById('done');
function up(file){const li=document.createElement('li');li.innerHTML='<span></span><span>0%</span>';li.firstChild.textContent=file.name;list.appendChild(li);
const st=li.lastChild;return new Promise(r=>{const x=new XMLHttpRequest();x.open('POST',location.pathname+'?name='+encodeURIComponent(file.name));
x.setRequestHeader('Content-Type',file.type||'application/octet-stream');
x.upload.onprogress=e=>{if(e.lengthComputable)st.textContent=Math.round(e.loaded/e.total*100)+'%'};
x.onload=()=>{if(x.status<300){st.textContent='uploaded';st.className='ok'}else{let m='failed';try{m=JSON.parse(x.responseText).error.message}catch(e){}st.textContent=m;st.className='err'}r()};
x.onerror=()=>{st.textContent='network error';st.className='err';r()};x.send(file)})}
async function many(files){for(const f of files)await up(f);done.style.display='block'}
document.getElementById('f').onchange=e=>many(e.target.files);
drop.ondragover=e=>{e.preventDefault();drop.classList.add('on')};drop.ondragleave=()=>drop.classList.remove('on');
drop.ondrop=e=>{e.preventDefault();drop.classList.remove('on');many(e.dataTransfer.files)};
</script></main></body></html>`;
}
